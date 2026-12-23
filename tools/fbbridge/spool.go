package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"sync"
	"syscall"
)

// SpoolVersion is the version of the NDJSON line format. khipuchat skips lines
// with a version it does not know, so a change old readers would misread needs
// a new number. Additive fields and kinds that old readers skip keep version 1.
const SpoolVersion = 1

// SegmentMaxBytes is the size past which the spool rolls to a new segment.
const SegmentMaxBytes = 8 << 20

// Record is one line of the spool. Kind is "thread", "contact", "message" or
// "media" (the images of a message written earlier, once downloaded).
type Record struct {
	V    int    `json:"v"`
	Kind string `json:"kind"`

	// thread, message and media
	ThreadID   string `json:"thread_id,omitempty"`
	ThreadType string `json:"thread_type,omitempty"` // "private" or "group"
	Name       string `json:"name,omitempty"`        // thread name or contact name

	// contact
	ContactID string `json:"contact_id,omitempty"`

	// message and media
	MessageID   string  `json:"message_id,omitempty"`
	SenderID    string  `json:"sender_id,omitempty"`
	SenderName  string  `json:"sender_name,omitempty"`
	IsFromMe    bool    `json:"is_from_me,omitempty"`
	Text        string  `json:"text,omitempty"`
	TimestampMs int64   `json:"timestamp_ms,omitempty"`
	ReplyTo     string  `json:"reply_to,omitempty"`
	E2EE        bool    `json:"e2ee,omitempty"`
	Images      []Image `json:"images,omitempty"`
	// ImagesPending is how many images are being downloaded for this message:
	// a "media" record with the same thread_id and message_id follows when they are ready.
	ImagesPending int `json:"images_pending,omitempty"`
	// Other content the bridge saw but does not archive (video, audio, file, sticker).
	Other string `json:"other,omitempty"`
}

// Image is a downloaded image: Path is absolute, on this machine.
type Image struct {
	Path   string `json:"path"`
	Mime   string `json:"mime,omitempty"`
	Width  int64  `json:"width,omitempty"`
	Height int64  `json:"height,omitempty"`
}

var segmentName = regexp.MustCompile(`^(\d{8})\.ndjson$`)

// SegmentPath is the file of segment n (n >= 1) in a spool directory.
func SegmentPath(dir string, n int) string {
	return filepath.Join(dir, fmt.Sprintf("%08d.ndjson", n))
}

// Segments lists the segment numbers in dir, lowest first.
func Segments(dir string) ([]int, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var out []int
	for _, e := range entries {
		m := segmentName.FindStringSubmatch(e.Name())
		if m == nil || !e.Type().IsRegular() {
			continue
		}
		if n, err := strconv.Atoi(m[1]); err == nil && n > 0 {
			out = append(out, n)
		}
	}
	sort.Ints(out)
	return out, nil
}

// Spool appends records to numbered segment files in a directory, one JSON
// object per line. Each batch is written with a single write call, so a reader
// never sees half a line except at the end of the newest segment while a write
// is in progress.
//
// Rotation: before a batch that would push the current segment past maxBytes,
// the next segment is created (O_EXCL) and all later writes go there. The
// bridge never writes to a segment again once a newer one exists, and never
// deletes one: khipuchat deletes a segment after its committed read position
// has moved past it. So "a newer segment exists" tells a reader a segment is
// complete.
type Spool struct {
	mu       sync.Mutex
	dir      string
	maxBytes int64
	n        int // current segment number
	f        *os.File
	size     int64
	unsealed bool // the current segment may end without a newline (failed write)
	lock     *os.File
}

// ErrWrittenRotateFailed wraps a failed rotation after the records were
// written (to the current segment): the caller must treat them as written.
var ErrWrittenRotateFailed = errors.New("records written, but starting a new spool segment failed")

// ErrSpoolLocked: another fbbridge already writes this spool.
var ErrSpoolLocked = errors.New("another fbbridge is already running on this state folder")

// lockDir takes an exclusive lock on dir/.lock for the life of the process:
// two bridges on one spool would rotate past each other's segments.
func lockDir(dir string) (*os.File, error) {
	f, err := os.OpenFile(filepath.Join(dir, ".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrSpoolLocked
		}
		return nil, err
	}
	return f, nil
}

// OpenSpool opens the newest segment in dir (creating dir and segment 1 if
// needed). maxBytes <= 0 means SegmentMaxBytes. A newest segment that ends in
// half a line (a crash during a write) is sealed with a newline first, so the
// next record starts on its own line.
func OpenSpool(dir string, maxBytes int64) (*Spool, error) {
	if maxBytes <= 0 {
		maxBytes = SegmentMaxBytes
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	// Lock before listing: another bridge may rotate until it lets go.
	lock, err := lockDir(dir)
	if err != nil {
		return nil, err
	}
	segs, err := Segments(dir)
	if err != nil {
		lock.Close()
		return nil, err
	}
	n := 1
	if len(segs) > 0 {
		n = segs[len(segs)-1]
	}
	s := &Spool{dir: dir, maxBytes: maxBytes, lock: lock}
	if err := s.open(n, len(segs) == 0); err != nil {
		lock.Close()
		return nil, err
	}
	if s.size > 0 {
		last := make([]byte, 1)
		if _, err := s.f.ReadAt(last, s.size-1); err != nil && err != io.EOF {
			s.f.Close()
			lock.Close()
			return nil, err
		}
		s.unsealed = last[0] != '\n'
	}
	return s, nil
}

// open makes segment n current. create requires the file to be new.
func (s *Spool) open(n int, create bool) error {
	flags := os.O_APPEND | os.O_CREATE | os.O_RDWR
	if create {
		flags |= os.O_EXCL
	}
	f, err := os.OpenFile(SegmentPath(s.dir, n), flags, 0o600)
	if err != nil {
		return err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	if create {
		syncDir(s.dir)
	}
	s.n, s.f, s.size = n, f, info.Size()
	return nil
}

// syncDir makes a new file's directory entry durable (best effort).
func syncDir(dir string) {
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		d.Close()
	}
}

// rotate starts the next segment. Called with mu held, between batches.
func (s *Spool) rotate() error {
	old := s.f
	if err := s.open(s.n+1, true); err != nil {
		return err
	}
	s.unsealed = false
	return old.Close()
}

func (s *Spool) Write(records ...Record) error {
	if len(records) == 0 {
		return nil
	}
	buf := make([]byte, 0, 256*len(records))
	for _, r := range records {
		r.V = SpoolVersion
		line, err := json.Marshal(r)
		if err != nil {
			return err
		}
		buf = append(buf, line...)
		buf = append(buf, '\n')
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.unsealed {
		// The segment ends in half a line: end it, so it is skipped alone.
		buf = append([]byte{'\n'}, buf...)
	}
	var rotateErr error
	if s.size > 0 && s.size+int64(len(buf)) > s.maxBytes {
		// A failed rotation keeps writing to the current segment: it grows, nothing is lost.
		if rotateErr = s.rotate(); rotateErr == nil && buf[0] == '\n' {
			buf = buf[1:]
		}
	}
	n, err := s.f.Write(buf)
	s.size += int64(n)
	if err != nil {
		s.unsealed = n > 0 || s.unsealed
		return err
	}
	s.unsealed = false
	if err := s.f.Sync(); err != nil {
		// The bytes are in the file; only durability is in doubt.
		return fmt.Errorf("%w (sync: %w)", ErrWrittenRotateFailed, err)
	}
	if rotateErr != nil {
		return fmt.Errorf("%w: %w", ErrWrittenRotateFailed, rotateErr)
	}
	return nil
}

// Segment is the current segment number (for tests and logs).
func (s *Spool) Segment() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.n
}

func (s *Spool) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	err := s.f.Close()
	if s.lock != nil {
		s.lock.Close() // releases the flock
		s.lock = nil
	}
	return err
}
