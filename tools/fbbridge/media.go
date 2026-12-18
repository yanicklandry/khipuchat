package main

import (
	"context"
	"sync"
	"time"

	"github.com/rs/zerolog"
)

const (
	// MediaWorkers is how many images download at once.
	MediaWorkers = 4
	// MediaQueueSize bounds the jobs waiting for a worker. A job that does not
	// fit is dropped with a warning: its message is already in the spool and
	// keeps no image, as after a failed download.
	MediaQueueSize = 4096
	// MediaTimeout bounds one image download.
	MediaTimeout = 2 * time.Minute
	// MediaGrace is how long Close lets queued downloads finish.
	MediaGrace = 15 * time.Second
)

// mediaJob is the images of one message whose record is already in the spool.
type mediaJob struct {
	threadID  string
	messageID string
	images    []PendingImage
}

// MediaQueue downloads images off the event handlers. The handler writes the
// message record first (with images_pending) and then enqueues the job, so the
// media record always follows its message in the spool. A slow download only
// holds one worker; message events keep flowing.
type MediaQueue struct {
	jobs     chan mediaJob
	wg       sync.WaitGroup
	ctx      context.Context
	cancel   context.CancelFunc
	download func(context.Context, PendingImage) (string, error)
	write    func(...Record) error
	log      zerolog.Logger
	timeout  time.Duration

	closeMu sync.RWMutex
	closed  bool
}

func NewMediaQueue(workers, size int, download func(context.Context, PendingImage) (string, error), write func(...Record) error, log zerolog.Logger) *MediaQueue {
	ctx, cancel := context.WithCancel(context.Background())
	q := &MediaQueue{
		jobs: make(chan mediaJob, size), ctx: ctx, cancel: cancel,
		download: download, write: write, log: log, timeout: MediaTimeout,
	}
	for range workers {
		q.wg.Add(1)
		go q.work()
	}
	return q
}

// Enqueue never blocks. It reports false when the job was dropped (queue full or closed).
func (q *MediaQueue) Enqueue(threadID, messageID string, images []PendingImage) bool {
	if len(images) == 0 {
		return true
	}
	q.closeMu.RLock()
	defer q.closeMu.RUnlock()
	if q.closed {
		q.log.Warn().Str("message", messageID).Msg("bridge stopping; message kept without its image")
		return false
	}
	select {
	case q.jobs <- mediaJob{threadID: threadID, messageID: messageID, images: images}:
		return true
	default:
		q.log.Warn().Str("message", messageID).Msg("image queue full; message kept without its image")
		return false
	}
}

func (q *MediaQueue) work() {
	defer q.wg.Done()
	for job := range q.jobs {
		q.run(job)
	}
}

// run downloads one message's images and writes one media record with those
// that succeeded (none written when all failed).
func (q *MediaQueue) run(job mediaJob) {
	var got []Image
	for _, img := range job.images {
		if q.ctx.Err() != nil {
			break
		}
		ctx, cancel := context.WithTimeout(q.ctx, q.timeout)
		path, err := q.download(ctx, img)
		cancel()
		if err != nil {
			q.log.Warn().Err(err).Msg("image download failed")
			continue
		}
		got = append(got, Image{Path: path, Mime: img.Mime, Width: img.Width, Height: img.Height})
	}
	if len(got) == 0 {
		return
	}
	rec := Record{Kind: "media", ThreadID: job.threadID, MessageID: job.messageID, Images: got}
	if err := q.write(rec); err != nil {
		q.log.Err(err).Msg("cannot write the spool file")
	}
}

// Close stops taking jobs, lets queued downloads finish for up to grace, then
// cancels the rest and waits for the workers. Call it before closing the spool.
func (q *MediaQueue) Close(grace time.Duration) {
	q.closeMu.Lock()
	if q.closed {
		q.closeMu.Unlock()
		return
	}
	q.closed = true
	close(q.jobs)
	q.closeMu.Unlock()
	done := make(chan struct{})
	go func() { q.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(grace):
		q.cancel()
		<-done
	}
	q.cancel()
}
