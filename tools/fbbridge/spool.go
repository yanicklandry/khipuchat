package main

import (
	"encoding/json"
	"os"
	"sync"
)

// SpoolVersion is the version of the NDJSON line format. khipuchat skips lines
// with a version it does not know, so a format change needs a new number.
const SpoolVersion = 1

// Record is one line of the spool file. Kind is "thread", "contact" or "message".
type Record struct {
	V    int    `json:"v"`
	Kind string `json:"kind"`

	// thread and message
	ThreadID   string `json:"thread_id,omitempty"`
	ThreadType string `json:"thread_type,omitempty"` // "private" or "group"
	Name       string `json:"name,omitempty"`        // thread name or contact name

	// contact
	ContactID string `json:"contact_id,omitempty"`

	// message
	MessageID   string  `json:"message_id,omitempty"`
	SenderID    string  `json:"sender_id,omitempty"`
	SenderName  string  `json:"sender_name,omitempty"`
	IsFromMe    bool    `json:"is_from_me,omitempty"`
	Text        string  `json:"text,omitempty"`
	TimestampMs int64   `json:"timestamp_ms,omitempty"`
	ReplyTo     string  `json:"reply_to,omitempty"`
	E2EE        bool    `json:"e2ee,omitempty"`
	Images      []Image `json:"images,omitempty"`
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

// Spool appends records to a file, one JSON object per line. Each record is
// written with a single write call, so a reader never sees half a line except
// at the very end of the file while a write is in progress.
type Spool struct {
	mu sync.Mutex
	f  *os.File
}

func OpenSpool(path string) (*Spool, error) {
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	return &Spool{f: f}, nil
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
	if _, err := s.f.Write(buf); err != nil {
		return err
	}
	return s.f.Sync()
}

func (s *Spool) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.f.Close()
}
