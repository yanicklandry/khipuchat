package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/rs/zerolog"
)

// All ids and texts below are synthetic.

// readSegment parses every line of one segment file; a line that is not JSON fails the test.
func readSegment(t *testing.T, path string) []Record {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var out []Record
	for _, line := range bytes.Split(data, []byte("\n")) {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var r Record
		if err := json.Unmarshal(line, &r); err != nil || r.V != SpoolVersion {
			t.Fatalf("bad line %q in %s", line, path)
		}
		out = append(out, r)
	}
	return out
}

// readAll reads every segment in order, as khipuchat does, and returns the message ids.
func readAll(t *testing.T, dir string) []string {
	t.Helper()
	segs, err := Segments(dir)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, n := range segs {
		for _, r := range readSegment(t, SegmentPath(dir, n)) {
			ids = append(ids, r.MessageID)
		}
	}
	return ids
}

func msg(i int) Record {
	return Record{Kind: "message", ThreadID: "200", MessageID: fmt.Sprintf("mid.%03d", i), Text: "synthetic text", TimestampMs: 1700000000000 + int64(i)}
}

func wantIDs(t *testing.T, got []string, n int) {
	t.Helper()
	if len(got) != n {
		t.Fatalf("want %d records, got %d: %v", n, len(got), got)
	}
	for i, id := range got {
		if id != msg(i).MessageID {
			t.Fatalf("record %d is %s: lost, duplicated or out of order (%v)", i, id, got)
		}
	}
}

func TestSpoolRotatesPastTheLimit(t *testing.T) {
	dir := t.TempDir()
	const limit = 400
	s, err := OpenSpool(dir, limit)
	if err != nil {
		t.Fatal(err)
	}
	sizes := map[int]int64{}
	for i := range 30 {
		if err := s.Write(msg(i)); err != nil {
			t.Fatal(err)
		}
		// An older segment never changes once a newer one exists.
		for n, size := range sizes {
			if n < s.Segment() {
				if info, _ := os.Stat(SegmentPath(dir, n)); info.Size() != size {
					t.Fatalf("segment %d changed after rotation", n)
				}
			}
		}
		info, _ := os.Stat(SegmentPath(dir, s.Segment()))
		sizes[s.Segment()] = info.Size()
	}
	s.Close()
	segs, _ := Segments(dir)
	if len(segs) < 3 {
		t.Fatalf("want several segments, got %v", segs)
	}
	for _, n := range segs {
		data, _ := os.ReadFile(SegmentPath(dir, n))
		if len(data) > limit || data[len(data)-1] != '\n' {
			t.Fatalf("segment %d: %d bytes, ends with %q", n, len(data), data[len(data)-1])
		}
	}
	wantIDs(t, readAll(t, dir), 30)
}

func TestSpoolCrashBetweenRotateAndIngest(t *testing.T) {
	dir := t.TempDir()
	s, _ := OpenSpool(dir, 400)
	i := 0
	for s.Segment() < 3 {
		if err := s.Write(msg(i)); err != nil {
			t.Fatal(err)
		}
		i++
	}
	s.Close()
	// Crash right after a rotation created the next segment, before any write to it,
	// and before khipuchat ingested anything.
	if err := os.WriteFile(SegmentPath(dir, 4), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	before := map[int][]byte{}
	for n := 1; n <= 3; n++ {
		before[n], _ = os.ReadFile(SegmentPath(dir, n))
	}
	s, err := OpenSpool(dir, 400)
	if err != nil {
		t.Fatal(err)
	}
	if s.Segment() != 4 {
		t.Fatalf("restart should continue the empty newest segment, got %d", s.Segment())
	}
	if err := s.Write(msg(i)); err != nil {
		t.Fatal(err)
	}
	i++
	s.Close()
	for n := 1; n <= 3; n++ {
		if data, _ := os.ReadFile(SegmentPath(dir, n)); !bytes.Equal(data, before[n]) {
			t.Fatalf("restart changed or deleted segment %d", n)
		}
	}
	if segs, _ := Segments(dir); len(segs) != 4 {
		t.Fatalf("restart created or removed segments: %v", segs)
	}
	wantIDs(t, readAll(t, dir), i)
}

func TestSpoolSealsHalfALineAfterACrash(t *testing.T) {
	dir := t.TempDir()
	s, _ := OpenSpool(dir, 0)
	_ = s.Write(msg(0))
	s.Close()
	f, _ := os.OpenFile(SegmentPath(dir, 1), os.O_APPEND|os.O_WRONLY, 0o600)
	_, _ = f.WriteString(`{"v":1,"kind":"message","thread_id":"20`) // the write a crash cut short
	f.Close()

	s, _ = OpenSpool(dir, 0)
	if err := s.Write(msg(1)); err != nil {
		t.Fatal(err)
	}
	s.Close()
	data, _ := os.ReadFile(SegmentPath(dir, 1))
	lines := bytes.Split(bytes.TrimRight(data, "\n"), []byte("\n"))
	if len(lines) != 3 {
		t.Fatalf("want 3 lines (record, half line, record), got %q", data)
	}
	var r Record
	if err := json.Unmarshal(lines[2], &r); err != nil || r.MessageID != "mid.001" {
		t.Fatalf("the record after a half line must stay whole: %q", lines[2])
	}
}

func TestSpoolRotationSkipsTheSealWhenTheHalfLineStaysBehind(t *testing.T) {
	dir := t.TempDir()
	s, _ := OpenSpool(dir, 100)
	_ = s.Write(msg(0))
	s.Close()
	f, _ := os.OpenFile(SegmentPath(dir, 1), os.O_APPEND|os.O_WRONLY, 0o600)
	_, _ = f.WriteString(`{"v":1,"kind`)
	f.Close()
	s, _ = OpenSpool(dir, 100)
	_ = s.Write(msg(1))
	s.Close()
	if s.Segment() != 2 {
		t.Fatalf("want a rotation, got segment %d", s.Segment())
	}
	if data, _ := os.ReadFile(SegmentPath(dir, 2)); data[0] == '\n' {
		t.Fatal("a new segment starts with an empty line")
	}
}

func TestSpoolLeavesTheLegacyFileAlone(t *testing.T) {
	p := Paths{Dir: t.TempDir()}
	legacy := []byte(`{"v":1,"kind":"message","thread_id":"200","message_id":"old","timestamp_ms":1}` + "\n")
	if err := os.WriteFile(p.LegacySpool(), legacy, 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := OpenSpool(p.SpoolDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Write(msg(0))
	s.Close()
	if data, _ := os.ReadFile(p.LegacySpool()); !bytes.Equal(data, legacy) {
		t.Fatal("the legacy spool file changed")
	}
	wantIDs(t, readAll(t, p.SpoolDir()), 1)
}

func TestSegmentsIgnoresOtherFiles(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"00000002.ndjson", "00000010.ndjson", "00000000.ndjson", "1.ndjson", "notes.txt", "00000003.ndjson.tmp"} {
		_ = os.WriteFile(filepath.Join(dir, name), nil, 0o600)
	}
	_ = os.Mkdir(filepath.Join(dir, "00000005.ndjson"), 0o700)
	got, err := Segments(dir)
	if err != nil || fmt.Sprint(got) != "[2 10]" {
		t.Fatalf("segments %v, %v", got, err)
	}
	if got, err := Segments(filepath.Join(dir, "missing")); err != nil || len(got) != 0 {
		t.Fatalf("missing dir: %v %v", got, err)
	}
}

// testBridge is a Bridge with a real spool and a media queue whose downloads the test controls.
func testBridge(t *testing.T, download func(context.Context, PendingImage) (string, error)) (*Bridge, string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "spool")
	s, err := OpenSpool(dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	b := &Bridge{log: zerolog.Nop(), spool: s}
	b.media = NewMediaQueue(2, 16, download, s.Write, zerolog.Nop())
	return b, dir
}

func imageMsg(id string) Pending {
	return Pending{
		Rec:    Record{Kind: "message", ThreadID: "200", MessageID: id, TimestampMs: 1700000000000},
		Images: []PendingImage{{Key: id + "_0", Mime: "image/jpeg", Width: 4, Height: 3, URL: "https://cdn.example.test/a.jpg"}},
	}
}

func TestSlowDownloadDoesNotBlockTheNextMessage(t *testing.T) {
	release := make(chan struct{})
	started := make(chan struct{}, 1)
	b, dir := testBridge(t, func(ctx context.Context, img PendingImage) (string, error) {
		started <- struct{}{}
		select {
		case <-release:
			return "/state/media/" + img.Key + ".jpg", nil
		case <-ctx.Done():
			return "", ctx.Err()
		}
	})
	done := make(chan struct{})
	go func() {
		b.emit(context.Background(), []Pending{imageMsg("mid.slow")}, nil)
		<-started // the download is now in progress and stuck
		b.emit(context.Background(), []Pending{{Rec: Record{Kind: "message", ThreadID: "200", MessageID: "mid.next", Text: "next", TimestampMs: 1700000001000}}}, nil)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("a slow image download blocked the next message event")
	}
	recs := readSegment(t, SegmentPath(dir, 1))
	if len(recs) != 2 || recs[0].MessageID != "mid.slow" || recs[0].ImagesPending != 1 || recs[1].MessageID != "mid.next" {
		t.Fatalf("both messages must be in the spool, in event order, before the image: %+v", recs)
	}
	close(release)
	b.media.Close(5 * time.Second)
	recs = readSegment(t, SegmentPath(dir, 1))
	if len(recs) != 3 {
		t.Fatalf("want the media record after the messages: %+v", recs)
	}
	m := recs[2]
	if m.Kind != "media" || m.ThreadID != "200" || m.MessageID != "mid.slow" || len(m.Images) != 1 || m.Images[0].Path != "/state/media/mid.slow_0.jpg" || m.Images[0].Width != 4 {
		t.Fatalf("media record: %+v", m)
	}
}

func TestFailedDownloadWritesNoMediaRecord(t *testing.T) {
	b, dir := testBridge(t, func(context.Context, PendingImage) (string, error) { return "", errors.New("cdn says no") })
	b.emit(context.Background(), []Pending{imageMsg("mid.fail")}, nil)
	b.media.Close(5 * time.Second)
	recs := readSegment(t, SegmentPath(dir, 1))
	if len(recs) != 1 || recs[0].Kind != "message" || recs[0].ImagesPending != 1 {
		t.Fatalf("the message stays, with no media record: %+v", recs)
	}
}

func TestMediaQueueIsBoundedAndCloses(t *testing.T) {
	release := make(chan struct{})
	started := make(chan struct{}, 1)
	var writes []Record
	q := NewMediaQueue(1, 1, func(ctx context.Context, img PendingImage) (string, error) {
		started <- struct{}{}
		select {
		case <-release:
			return "/p/" + img.Key, nil
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}, func(r ...Record) error { writes = append(writes, r...); return nil }, zerolog.Nop())
	img := []PendingImage{{Key: "k"}}
	if !q.Enqueue("1", "a", img) {
		t.Fatal("first job refused")
	}
	<-started // the only worker is busy
	if !q.Enqueue("1", "b", img) {
		t.Fatal("second job should wait in the queue")
	}
	if q.Enqueue("1", "c", img) {
		t.Fatal("a full queue must drop, not block")
	}
	start := time.Now()
	q.Close(50 * time.Millisecond) // grace runs out: the stuck download is cancelled
	if time.Since(start) > 5*time.Second {
		t.Fatal("Close did not cancel a stuck download")
	}
	if q.Enqueue("1", "d", img) {
		t.Fatal("a closed queue took a job")
	}
	if len(writes) != 0 {
		t.Fatalf("cancelled downloads wrote media records: %+v", writes)
	}
	close(release)
}

func TestSecondBridgeOnTheSameSpoolIsRefused(t *testing.T) {
	dir := t.TempDir()
	a, err := OpenSpool(dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := OpenSpool(dir, 0); !errors.Is(err, ErrSpoolLocked) {
		t.Fatalf("want ErrSpoolLocked, got %v", err)
	}
	a.Close()
	b, err := OpenSpool(dir, 0)
	if err != nil {
		t.Fatalf("the lock must be released on Close: %v", err)
	}
	b.Close()
	if segs, _ := Segments(dir); len(segs) != 1 {
		t.Fatalf("the lock file is not a segment: %v", segs)
	}
}

func TestImagesAreWrittenWhole(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "mid_0.jpg")
	if err := writeFileAtomic(path, []byte("fake-jpeg")); err != nil {
		t.Fatal(err)
	}
	if err := writeFileAtomic(path, []byte("fake-jpeg-2")); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(path)
	info, _ := os.Stat(path)
	entries, _ := os.ReadDir(dir)
	if string(data) != "fake-jpeg-2" || info.Mode().Perm() != 0o600 || len(entries) != 1 {
		t.Fatalf("data %q, mode %v, %d files (temporary files left?)", data, info.Mode().Perm(), len(entries))
	}
	if err := writeFileAtomic(filepath.Join(dir, "missing", "x.jpg"), []byte("x")); err == nil {
		t.Fatal("write into a missing folder succeeded")
	}
}

func TestFailedRotationStillCountsAsWritten(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores folder permissions")
	}
	dir := t.TempDir()
	s, err := OpenSpool(dir, 100)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	_ = s.Write(msg(0))
	if err := os.Chmod(dir, 0o500); err != nil { // no new segment can be created
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0o700)
	err = s.Write(msg(1))
	if !errors.Is(err, ErrWrittenRotateFailed) {
		t.Fatalf("want ErrWrittenRotateFailed, got %v", err)
	}
	wantIDs(t, readAll(t, dir), 2)
}

func TestImagesStillQueuedWhenTheWriteLandedButRotationFailed(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores folder permissions")
	}
	got := make(chan string, 1)
	dir := filepath.Join(t.TempDir(), "spool")
	s, _ := OpenSpool(dir, 100)
	defer s.Close()
	_ = s.Write(msg(0))
	var media []Record
	b := &Bridge{log: zerolog.Nop(), spool: s}
	b.media = NewMediaQueue(1, 4, func(_ context.Context, img PendingImage) (string, error) {
		got <- img.Key
		return "/state/media/" + img.Key + ".jpg", nil
	}, func(r ...Record) error { media = append(media, r...); return nil }, zerolog.Nop())
	_ = os.Chmod(dir, 0o500)
	defer os.Chmod(dir, 0o700)
	b.emit(context.Background(), []Pending{imageMsg("mid.img")}, nil)
	b.media.Close(5 * time.Second)
	if len(media) != 1 || media[0].MessageID != "mid.img" {
		t.Fatalf("the image of a written message must still be downloaded: %+v", media)
	}
}
