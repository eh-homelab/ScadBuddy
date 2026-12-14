package printrecordings

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
	"time"

	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
)

// Signer gives a presigned GET URL for each camera object key, in order. The camera bucket's
// keys stay in the recorder pods (spec D10), so core never signs one itself.
type Signer interface {
	Sign(ctx context.Context, keys []string) ([]string, error)
}

const (
	// PresignActivity is the recorders' activity (backend/scadbuddy/camera/activities.py).
	PresignActivity = "camera_presign"
	// urlLife is how long a signed URL holds: longer than a viewing, and a playlist is built
	// on each request, so a reload after it mends an expired one (spec §6.4).
	urlLife = 6 * time.Hour
	// reuseFor is how long a cached URL must still hold to go into a playlist.
	reuseFor = 2 * time.Hour
	// batch is the most keys one activity signs; a 10-hour print is about 9000 segments.
	batch = 4000
	// cacheMax bounds the cache; past it, the cache starts over.
	cacheMax = 200000
	// signTimeout bounds one activity, from its schedule to its close.
	signTimeout = 20 * time.Second
)

// signed is camera_presign's answer: base + key + "?" + query + "&X-Amz-Signature=" + sig.
type signed struct {
	Base       string    `json:"base"`
	Query      string    `json:"query"`
	Signatures []string  `json:"signatures"`
	ExpiresAt  time.Time `json:"expires_at"`
}

// flight is one batch's signing, which the same batch asked for meanwhile waits on.
type flight struct {
	done chan struct{}
	got  signed
	err  error
}

type cached struct {
	url     string
	expires time.Time
}

// CameraSigner signs through a standalone activity on the recorders' camera queue, one
// activity per batch of keys it has no fresh URL for, and keeps each URL while it holds. The
// request and the answer are sealed under Key (seal.go).
type CameraSigner struct {
	Client client.Client
	Queue  string
	Key    []byte
	// WorkflowQueue is core's library-run queue, where PrintTimelapse runs, and LibraryQueue
	// the API's library queue, where its attach step runs (timelapse.go). Empty, no
	// timelapse starts.
	WorkflowQueue string
	LibraryQueue  string

	// signBatch replaces the sealed activity, for a test.
	signBatch func(ctx context.Context, keys []string) (signed, error)
	// execute replaces the activity's run on Temporal, for a test.
	execute func(ctx context.Context, input map[string]any, out any) error

	mu       sync.Mutex
	cache    map[string]cached
	inflight map[string]*flight
}

// Sign gives each key's URL, signing only the keys with no cached URL that holds reuseFor.
func (s *CameraSigner) Sign(ctx context.Context, keys []string) ([]string, error) {
	now := time.Now()
	urls := make([]string, len(keys))
	var missing []int
	s.mu.Lock()
	for i, k := range keys {
		if c, ok := s.cache[k]; ok && c.expires.Sub(now) > reuseFor {
			urls[i] = c.url
		} else {
			missing = append(missing, i)
		}
	}
	s.mu.Unlock()
	for start := 0; start < len(missing); start += batch {
		part := missing[start:min(start+batch, len(missing))]
		ask := make([]string, len(part))
		for j, i := range part {
			ask[j] = keys[i]
		}
		sign := s.signBatch
		if sign == nil {
			sign = s.sign
		}
		got, err := s.shared(ctx, ask, sign)
		if err != nil {
			return nil, err
		}
		if len(got.Signatures) != len(ask) {
			return nil, errors.New("camera_presign answered another number of signatures")
		}
		s.mu.Lock()
		if s.cache == nil || len(s.cache)+len(ask) > cacheMax {
			s.cache = map[string]cached{}
		}
		for j, i := range part {
			u := got.Base + ask[j] + "?" + got.Query + "&X-Amz-Signature=" + got.Signatures[j]
			urls[i] = u
			s.cache[ask[j]] = cached{url: u, expires: got.ExpiresAt}
		}
		s.mu.Unlock()
	}
	return urls, nil
}

// shared signs a batch once while it is being signed: a second load of the same uncached range
// waits for the first one's activity rather than start its own.
func (s *CameraSigner) shared(
	ctx context.Context, keys []string, sign func(context.Context, []string) (signed, error),
) (signed, error) {
	h := sha256.New()
	for _, k := range keys {
		h.Write([]byte(k))
		h.Write([]byte{0})
	}
	id := hex.EncodeToString(h.Sum(nil))
	s.mu.Lock()
	if f, ok := s.inflight[id]; ok {
		s.mu.Unlock()
		select {
		case <-f.done:
			return f.got, f.err
		case <-ctx.Done():
			return signed{}, ctx.Err()
		}
	}
	f := &flight{done: make(chan struct{})}
	if s.inflight == nil {
		s.inflight = map[string]*flight{}
	}
	s.inflight[id] = f
	s.mu.Unlock()
	f.got, f.err = sign(ctx, keys)
	s.mu.Lock()
	delete(s.inflight, id)
	s.mu.Unlock()
	close(f.done)
	return f.got, f.err
}

func (s *CameraSigner) sign(ctx context.Context, keys []string) (signed, error) {
	plain := map[string]any{"keys": keys, "expires_s": int(urlLife / time.Second), "issued_at": time.Now().Unix()}
	sealed, nonce, err := sealRequest(s.Key, plain)
	if err != nil {
		return signed{}, fmt.Errorf("seal camera_presign: %w", err)
	}
	var envelope struct {
		V      int    `json:"v"`
		Sealed string `json:"sealed"`
	}
	run := s.execute
	if run == nil {
		run = s.runActivity
	}
	if err := run(ctx, map[string]any{"v": 1, "sealed": sealed}, &envelope); err != nil {
		return signed{}, err
	}
	var out signed
	if err := openAnswer(s.Key, nonce, envelope.Sealed, &out); err != nil {
		return signed{}, fmt.Errorf("camera_presign's answer: %w", err)
	}
	return out, nil
}

func (s *CameraSigner) runActivity(ctx context.Context, input map[string]any, out any) error {
	id := make([]byte, 8)
	_, _ = rand.Read(id)
	handle, err := s.Client.ExecuteActivity(ctx, client.StartActivityOptions{
		ID:                     "camera-presign-" + hex.EncodeToString(id),
		TaskQueue:              s.Queue,
		ScheduleToCloseTimeout: signTimeout,
		StartToCloseTimeout:    signTimeout,
		RetryPolicy:            &temporal.RetryPolicy{MaximumAttempts: 2},
	}, PresignActivity, input)
	if err != nil {
		return fmt.Errorf("start camera_presign: %w", err)
	}
	if err := handle.Get(ctx, out); err != nil {
		return fmt.Errorf("camera_presign: %w", err)
	}
	return nil
}
