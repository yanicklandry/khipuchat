package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-meta/pkg/messagix"
	"go.mau.fi/mautrix-meta/pkg/messagix/cookies"
	"go.mau.fi/mautrix-meta/pkg/messagix/httpclient"
	"go.mau.fi/mautrix-meta/pkg/messagix/table"
	metatypes "go.mau.fi/mautrix-meta/pkg/messagix/types"
	"go.mau.fi/mautrix-meta/pkg/messagix/useragent"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
)

// State directory layout. Everything is 0600/0700: it holds a live session.
type Paths struct{ Dir string }

func (p Paths) Cookies() string  { return filepath.Join(p.Dir, "cookies.json") }
func (p Paths) Device() string   { return filepath.Join(p.Dir, "e2ee-device.db") }
func (p Paths) Contacts() string { return filepath.Join(p.Dir, "contacts.json") }
func (p Paths) Status() string   { return filepath.Join(p.Dir, "status.json") }
func (p Paths) Media() string    { return filepath.Join(p.Dir, "media") }

// SpoolDir holds the spool segments (00000001.ndjson, ...). LegacySpool is the
// single file versions before segments wrote; khipuchat still reads it (as
// segment 0) and deletes it once read. The bridge never writes to it again.
func (p Paths) SpoolDir() string    { return filepath.Join(p.Dir, "spool") }
func (p Paths) LegacySpool() string { return filepath.Join(p.Dir, "spool.ndjson") }

// HeartbeatInterval is how often a running bridge rewrites status.json.
const HeartbeatInterval = 10 * time.Minute

// Status is what khipuchat (khipu doctor, the adapter) reads about the bridge.
type Status struct {
	State     string `json:"state"` // logged_in, running, stopped, logged_out, checkpoint, error
	Message   string `json:"message,omitempty"`
	UpdatedAt string `json:"updated_at"`
	E2EE      bool   `json:"e2ee"`
}

// statusMu serialises status writes: the run loop, the E2EE goroutine and the
// heartbeat all write the same file through the same temporary name.
var statusMu sync.Mutex

func writeStatus(p Paths, s Status) {
	statusMu.Lock()
	defer statusMu.Unlock()
	s.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	data, _ := json.Marshal(s)
	tmp := p.Status() + ".tmp"
	if os.WriteFile(tmp, data, 0o600) == nil {
		_ = os.Rename(tmp, p.Status())
	}
}

// classify turns a messagix error into a status state. A checkpoint, challenge,
// consent or suspension needs the owner in a browser: the bridge stops and
// never retries on its own.
func classify(err error) (state string, permanent bool) {
	switch {
	case errors.Is(err, httpclient.ErrCheckpointRequired), errors.Is(err, httpclient.ErrChallengeRequired),
		errors.Is(err, httpclient.ErrConsentRequired), errors.Is(err, httpclient.ErrAccountSuspended):
		return "checkpoint", true
	case errors.Is(err, httpclient.ErrTokenInvalidated):
		return "logged_out", true
	}
	return "error", false
}

// newCookies builds a facebook.com session. Meta closed messenger.com to web
// chat in April 2026; facebook.com/messages needs the same three cookies.
func newCookies(values map[string]string) *cookies.Cookies {
	c := &cookies.Cookies{Platform: metatypes.Facebook}
	m := map[cookies.MetaCookieName]string{}
	for k, v := range values {
		m[cookies.MetaCookieName(k)] = v
	}
	c.UpdateValues(m)
	return c
}

func openDeviceStore(ctx context.Context, p Paths) (*sqlstore.Container, error) {
	return sqlstore.New(ctx, "sqlite3", "file:"+p.Device()+"?_foreign_keys=on", waLog.Noop)
}

// errNoSession means the jar lacks a required cookie: Meta ended the session.
var errNoSession = errors.New("the session has no complete set of cookies")

// CookieFile keeps the stored session current, so a restart continues with the
// values Meta last set instead of the ones copied at sign-in.
type CookieFile struct {
	path string
	last []byte // what this process last read or wrote; nil = always write (login)
}

// Save stores the jar's cookies. It never stores an incomplete session, and
// never replaces a file another process changed: that is a newer login.
func (f *CookieFile) Save(c *cookies.Cookies) error {
	if len(c.GetMissingCookieNames()) > 0 {
		return errNoSession
	}
	data, err := c.MarshalJSON()
	if err != nil {
		return err
	}
	if f.last != nil {
		if bytes.Equal(f.last, data) {
			return nil
		}
		if disk, err := os.ReadFile(f.path); err != nil || !bytes.Equal(disk, f.last) {
			return nil
		}
	}
	if err := writeFileAtomic(f.path, data); err != nil {
		return err
	}
	f.last = data
	return nil
}

// Login checks the cookies against facebook.com, stores them, and registers
// one E2EE device (once; later logins reuse it).
func Login(ctx context.Context, p Paths, cookieFile string, log zerolog.Logger) error {
	if err := os.MkdirAll(p.Dir, 0o700); err != nil {
		return err
	}
	raw, err := os.ReadFile(cookieFile)
	if err != nil {
		return fmt.Errorf("cannot read the cookie file: %w", err)
	}
	values, err := ParseCookies(raw)
	if err != nil {
		return err
	}
	c := newCookies(values)
	cli := messagix.NewClient(c, log, &messagix.Config{})
	user, _, err := cli.LoadMessagesPage(ctx)
	if err != nil {
		state, _ := classify(err)
		writeStatus(p, Status{State: state, Message: "login failed: " + err.Error()})
		return fmt.Errorf("facebook.com refused the session (%s): %w", state, err)
	}
	if err := (&CookieFile{path: p.Cookies()}).Save(c); err != nil {
		return fmt.Errorf("cannot store the session: %w", err)
	}
	container, err := openDeviceStore(ctx, p)
	if err != nil {
		return fmt.Errorf("cannot open the E2EE device store: %w", err)
	}
	dev, err := container.GetFirstDevice(ctx)
	if err != nil {
		return err
	}
	if dev.ID == nil {
		cli.SetDevice(dev)
		if err := cli.RegisterE2EE(ctx, user.GetFBID()); err != nil {
			writeStatus(p, Status{State: "logged_in", Message: "E2EE registration failed: " + err.Error()})
			return fmt.Errorf("signed in, but registering the E2EE device failed: %w", err)
		}
		if err := dev.Save(ctx); err != nil {
			return err
		}
	}
	writeStatus(p, Status{State: "logged_in", E2EE: true})
	fmt.Printf("Signed in to Messenger. E2EE device registered. Next: fbbridge run --state-dir %s\n", p.Dir)
	return nil
}

// Bridge is one running session: it only reads. It never sends messages,
// typing, read receipts or presence.
type Bridge struct {
	p        Paths
	session  CookieFile
	log      zerolog.Logger
	spool    *Spool
	contacts *Contacts
	selfID   int64
	cli      *messagix.Client
	wa       atomic.Pointer[whatsmeow.Client] // set once by connectE2EE, read by handlers
	http     *http.Client
	stop     context.CancelCauseFunc
	e2eeOnce sync.Once
	media    *MediaQueue

	typesMu     sync.Mutex
	threadTypes map[string]string // thread id => "private" | "group", from thread records
}

// Run keeps one long-lived connection, like an open Messenger tab, until ctx
// ends, maxDuration passes (0 = forever) or Meta ends the session.
func Run(ctx context.Context, p Paths, maxDuration time.Duration, log zerolog.Logger) error {
	raw, err := os.ReadFile(p.Cookies())
	if err != nil {
		return errors.New("not signed in: run fbbridge login first")
	}
	values := map[string]string{}
	if err := json.Unmarshal(raw, &values); err != nil {
		return errors.New("cookies.json is damaged: run fbbridge login again")
	}
	if err := os.MkdirAll(p.Media(), 0o700); err != nil {
		return err
	}
	spool, err := OpenSpool(p.SpoolDir(), 0)
	if err != nil {
		return err
	}
	defer spool.Close()
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	if maxDuration > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, maxDuration)
		defer cancel()
	}
	b := &Bridge{p: p, session: CookieFile{path: p.Cookies(), last: raw}, log: log, spool: spool, contacts: NewContacts(p.Contacts()), http: &http.Client{Timeout: 60 * time.Second}, stop: stop}
	b.media = NewMediaQueue(MediaWorkers, MediaQueueSize, b.download, spool.Write, log)
	defer b.media.Close(MediaGrace) // early returns; idempotent. Runs before spool.Close: queued images still reach the spool
	defer b.contacts.Save()
	b.cli = messagix.NewClient(newCookies(values), log, &messagix.Config{})
	b.cli.SetEventHandler(b.onMetaEvent)

	user, tbl, err := b.cli.LoadMessagesPage(ctx)
	if err != nil {
		state, _ := classify(err)
		writeStatus(p, Status{State: state, Message: err.Error()})
		return fmt.Errorf("loading the inbox failed (%s): %w", state, err)
	}
	b.selfID = user.GetFBID()
	b.keepCookies()
	b.handleTable(ctx, tbl)
	if err := b.cli.Connect(ctx); err != nil {
		writeStatus(p, Status{State: "error", Message: err.Error()})
		return err
	}
	writeStatus(p, Status{State: "running", E2EE: b.wa.Load() != nil})
	// Heartbeat: khipu doctor warns when a running bridge stops refreshing its status.
	heartbeat := time.NewTicker(HeartbeatInterval)
	defer heartbeat.Stop()
	for running := true; running; {
		select {
		case <-ctx.Done():
			running = false
		case <-heartbeat.C:
			b.keepCookies()
			writeStatus(p, Status{State: "running", E2EE: b.wa.Load() != nil})
		}
	}
	b.cli.Disconnect()
	// Let queued downloads finish while the E2EE client can still fetch encrypted media.
	b.media.Close(MediaGrace)
	wa := b.wa.Load()
	if wa != nil {
		wa.Disconnect()
	}
	if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.Canceled) && !errors.Is(cause, context.DeadlineExceeded) {
		state, _ := classify(cause)
		writeStatus(p, Status{State: state, Message: cause.Error(), E2EE: wa != nil})
		return cause
	}
	b.keepCookies()
	writeStatus(p, Status{State: "stopped", E2EE: wa != nil})
	return nil
}

// keepCookies runs only on Run's goroutine.
func (b *Bridge) keepCookies() {
	if err := b.session.Save(b.cli.GetCookies()); err != nil && !errors.Is(err, errNoSession) {
		b.log.Warn().Err(err).Msg("cannot save the refreshed session cookies")
	}
}

func (b *Bridge) onMetaEvent(ctx context.Context, evt any) {
	switch e := evt.(type) {
	case *table.LSTable:
		b.handleTable(ctx, e)
	case *messagix.ConnectedEvent:
		b.e2eeOnce.Do(func() { go b.connectE2EE(ctx) })
	case *messagix.PermanentErrorEvent:
		b.stop(fmt.Errorf("%w: %w", httpclient.ErrTokenInvalidated, e.Err))
	}
}

func (b *Bridge) connectE2EE(ctx context.Context) {
	container, err := openDeviceStore(ctx, b.p)
	if err != nil {
		b.log.Err(err).Msg("E2EE device store unavailable; encrypted chats are not synced")
		return
	}
	dev, err := container.GetFirstDevice(ctx)
	if err != nil || dev.ID == nil {
		b.log.Warn().Msg("no registered E2EE device; run fbbridge login again to sync encrypted chats")
		return
	}
	b.cli.SetDevice(dev)
	wa, err := b.cli.PrepareE2EEClient()
	if err != nil {
		b.log.Err(err).Msg("cannot prepare the E2EE client")
		return
	}
	wa.AddEventHandler(func(evt any) { b.onE2EEEvent(ctx, evt) })
	if err := wa.Connect(); err != nil {
		b.log.Err(err).Msg("cannot connect the E2EE socket")
		return
	}
	if ctx.Err() != nil { // shutting down while connecting: Run will not see this client
		wa.Disconnect()
		return
	}
	b.wa.Store(wa)
	writeStatus(b.p, Status{State: "running", E2EE: true})
}

func (b *Bridge) onE2EEEvent(ctx context.Context, evt any) {
	switch e := evt.(type) {
	case *events.FBMessage:
		if p, ok := FBMessageRecord(e, b.contacts); ok {
			b.emit(ctx, []Pending{p}, nil)
		}
	case *events.LoggedOut:
		b.stop(fmt.Errorf("%w: E2EE device logged out", httpclient.ErrTokenInvalidated))
	}
}

func (b *Bridge) handleTable(ctx context.Context, tbl *table.LSTable) {
	if tbl == nil {
		return
	}
	head := ContactRecords(tbl, b.contacts)
	threads := ThreadRecords(tbl, b.contacts)
	head = append(head, threads...)
	msgs := TableMessages(tbl, b.selfID, b.contacts)
	b.fillThreadTypes(threads, msgs)
	b.emit(ctx, msgs, head)
	_ = b.contacts.Save()
}

// fillThreadTypes remembers each thread's type and sets it on messages that
// lack one, so a group's message never creates a private chat in khipuchat.
func (b *Bridge) fillThreadTypes(threads []Record, msgs []Pending) {
	b.typesMu.Lock()
	defer b.typesMu.Unlock()
	if b.threadTypes == nil {
		b.threadTypes = map[string]string{}
	}
	for _, t := range threads {
		if t.ThreadType != "" {
			b.threadTypes[t.ThreadID] = t.ThreadType
		}
	}
	for i := range msgs {
		if msgs[i].Rec.ThreadType == "" {
			msgs[i].Rec.ThreadType = b.threadTypes[msgs[i].Rec.ThreadID]
		}
	}
}

// emit writes thread/contact records and messages at once, in event order,
// then hands images to the media queue: a download never holds up the event
// handler. A message with images says how many are pending; a "media" record
// follows when they are downloaded. A failed download keeps the message,
// without the image.
func (b *Bridge) emit(_ context.Context, msgs []Pending, head []Record) {
	out := head
	for _, m := range msgs {
		m.Rec.ImagesPending = len(m.Images)
		out = append(out, m.Rec)
	}
	if err := b.spool.Write(out...); err != nil {
		b.log.Err(err).Msg("cannot write the spool file")
		if !errors.Is(err, ErrWrittenRotateFailed) {
			return // no media record for messages that are not in the spool
		}
	}
	for _, m := range msgs {
		b.media.Enqueue(m.Rec.ThreadID, m.Rec.MessageID, m.Images)
	}
}

func (b *Bridge) download(ctx context.Context, img PendingImage) (string, error) {
	path := filepath.Join(b.p.Media(), img.Key+"."+ExtFromMime(img.Mime))
	if _, err := os.Stat(path); err == nil {
		return path, nil
	}
	var data []byte
	var err error
	switch {
	case img.FB != nil && b.wa.Load() != nil:
		data, err = b.wa.Load().DownloadFB(ctx, img.FB, whatsmeow.MediaImage)
	case img.URL != "":
		data, err = b.fetch(ctx, img.URL)
	default:
		return "", errors.New("no source for image")
	}
	if err != nil {
		return "", err
	}
	if len(data) == 0 {
		return "", errors.New("empty image")
	}
	return path, writeFileAtomic(path, data)
}

// writeFileAtomic writes to a temporary file and renames it into place, so a
// file at path is always complete: two jobs for the same image, or a crash
// during the write, never leave a truncated image that a later Stat accepts.
func writeFileAtomic(path string, data []byte) (err error) {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			tmp.Close()
			_ = os.Remove(tmp.Name())
		}
	}()
	if _, err = tmp.Write(data); err != nil {
		return err
	}
	if err = tmp.Sync(); err != nil {
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	if err = os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	syncDir(filepath.Dir(path)) // the media record that names this file is fsynced too
	return nil
}

func (b *Bridge) fetch(ctx context.Context, url string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", useragent.UserAgent)
	resp, err := b.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("image CDN returned %d", resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 50<<20))
}
