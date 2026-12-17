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
	// flightTimeout bounds one batch's signing apart from its callers: the activity's
	// timeout, plus its start and its answer.
	flightTimeout = signTimeout + 10*time.Second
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
	urls []string
	err  error
	// joined counts the callers that found the flight running, under CameraSigner.mu.
	joined int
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
		for j, i := range part {
			urls[i] = got[j]
		}
	}
	return urls, nil
}

// shared gives a batch's URLs, signing it once while it is being signed: a second load of the
// same uncached range waits for the first one's activity rather than start its own. The
// signing runs under a context of its own, bounded by flightTimeout, and caches its URLs before
// it ends, so a caller that goes away fails only itself.
func (s *CameraSigner) shared(
	ctx context.Context, keys []string, sign func(context.Context, []string) (signed, error),
) ([]string, error) {
	h := sha256.New()
	for _, k := range keys {
		h.Write([]byte(k))
		h.Write([]byte{0})
	}
	id := hex.EncodeToString(h.Sum(nil))
	s.mu.Lock()
	f, ok := s.inflight[id]
	if ok {
		f.joined++
	} else {
		if urls := s.cachedLocked(keys, time.Now()); urls != nil {
			s.mu.Unlock()
			return urls, nil
		}
		f = &flight{done: make(chan struct{})}
		if s.inflight == nil {
			s.inflight = map[string]*flight{}
		}
		s.inflight[id] = f
		go s.fly(context.WithoutCancel(ctx), id, f, keys, sign)
	}
	s.mu.Unlock()
	select {
	case <-f.done:
		return f.urls, f.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// cachedLocked gives every key's cached URL that holds reuseFor, or nil when one has none: a
// flight that ended after Sign's own look at the cache left them there.
func (s *CameraSigner) cachedLocked(keys []string, now time.Time) []string {
	urls := make([]string, len(keys))
	for i, k := range keys {
		c, ok := s.cache[k]
		if !ok || c.expires.Sub(now) <= reuseFor {
			return nil
		}
		urls[i] = c.url
	}
	return urls
}

// fly signs one batch, caches its URLs and ends its flight, under one lock, so a later caller
// finds either the flight or the cached URLs.
func (s *CameraSigner) fly(
	ctx context.Context, id string, f *flight, keys []string, sign func(context.Context, []string) (signed, error),
) {
	own, cancel := context.WithTimeout(ctx, flightTimeout)
	defer cancel()
	got, err := sign(own, keys)
	if err == nil && len(got.Signatures) != len(keys) {
		err = errors.New("camera_presign answered another number of signatures")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	defer close(f.done)
	delete(s.inflight, id)
	if err != nil {
		f.err = err
		return
	}
	if s.cache == nil || len(s.cache)+len(keys) > cacheMax {
		s.cache = map[string]cached{}
	}
	f.urls = make([]string, len(keys))
	for j, k := range keys {
		u := got.Base + k + "?" + got.Query + "&X-Amz-Signature=" + got.Signatures[j]
		f.urls[j] = u
		s.cache[k] = cached{url: u, expires: got.ExpiresAt}
	}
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
