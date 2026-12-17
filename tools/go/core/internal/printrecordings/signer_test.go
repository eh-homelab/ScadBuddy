package printrecordings

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestTheSignerSignsInBatchesAndReusesFreshURLs(t *testing.T) {
	var asked [][]string
	life := urlLife
	s := &CameraSigner{signBatch: func(_ context.Context, keys []string) (signed, error) {
		asked = append(asked, keys)
		sigs := make([]string, len(keys))
		for i := range keys {
			sigs[i] = fmt.Sprintf("s%d", len(asked))
		}
		return signed{Base: "https://b/", Query: "q", Signatures: sigs, ExpiresAt: time.Now().Add(life)}, nil
	}}
	keys := make([]string, batch+1)
	for i := range keys {
		keys[i] = fmt.Sprintf("k%d", i)
	}
	urls, err := s.Sign(t.Context(), keys)
	if err != nil || len(asked) != 2 || len(asked[1]) != 1 || urls[0] != "https://b/k0?q&X-Amz-Signature=s1" ||
		urls[batch] != "https://b/k4000?q&X-Amz-Signature=s2" {
		t.Fatalf("%v %d %v", err, len(asked), urls[0])
	}
	// Fresh URLs come from the cache; only the new key is signed.
	if _, err := s.Sign(t.Context(), []string{"k0", "new"}); err != nil || len(asked) != 3 || len(asked[2]) != 1 ||
		asked[2][0] != "new" {
		t.Fatalf("%v %v", err, asked[2:])
	}
	// A URL with less than reuseFor left is signed again.
	life = reuseFor - time.Minute
	if _, err := s.Sign(t.Context(), []string{"late"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Sign(t.Context(), []string{"late"}); err != nil || len(asked) != 5 {
		t.Fatalf("%v %d", err, len(asked))
	}
}

func TestTwoLoadsOfOneUncachedRangeShareOneSigning(t *testing.T) {
	var calls atomic.Int32
	release := make(chan struct{})
	s := &CameraSigner{signBatch: func(_ context.Context, keys []string) (signed, error) {
		calls.Add(1)
		<-release
		return signed{Base: "https://b/", Query: "q", Signatures: make([]string, len(keys)),
			ExpiresAt: time.Now().Add(urlLife)}, nil
	}}
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i := range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = s.Sign(t.Context(), []string{"a", "b"})
		}()
	}
	// The second load joins the first one's flight before the signing answers.
	joinedOnce(t, s)
	close(release)
	wg.Wait()
	if errs[0] != nil || errs[1] != nil || calls.Load() != 1 {
		t.Fatalf("%v %v, %d signings", errs[0], errs[1], calls.Load())
	}
}

func TestACallerThatGoesAwayFailsOnlyItself(t *testing.T) {
	release := make(chan struct{})
	started := make(chan struct{})
	s := &CameraSigner{signBatch: func(ctx context.Context, keys []string) (signed, error) {
		close(started)
		select {
		case <-release:
		case <-ctx.Done():
			return signed{}, ctx.Err()
		}
		return signed{Base: "https://b/", Query: "q", Signatures: make([]string, len(keys)),
			ExpiresAt: time.Now().Add(urlLife)}, nil
	}}
	first, cancel := context.WithCancel(t.Context())
	firstErr := make(chan error, 1)
	go func() {
		_, err := s.Sign(first, []string{"a"})
		firstErr <- err
	}()
	<-started
	secondErr := make(chan error, 1)
	go func() {
		_, err := s.Sign(t.Context(), []string{"a"})
		secondErr <- err
	}()
	cancel()
	if err := <-firstErr; !errors.Is(err, context.Canceled) {
		t.Fatalf("the caller that went away: %v", err)
	}
	close(release)
	if err := <-secondErr; err != nil {
		t.Fatalf("the caller that stayed: %v", err)
	}
}

func TestAFailedSigningReachesEveryWaiterAndLeavesNothing(t *testing.T) {
	for name, answer := range map[string]func(context.Context, []string) (signed, error){
		"an error": func(context.Context, []string) (signed, error) {
			return signed{}, errors.New("camera_presign: timeout")
		},
		"another number of signatures": func(context.Context, []string) (signed, error) {
			return signed{Base: "https://b/", Signatures: []string{"only one"}, ExpiresAt: time.Now().Add(urlLife)}, nil
		},
	} {
		t.Run(name, func(t *testing.T) {
			release := make(chan struct{})
			var calls atomic.Int32
			s := &CameraSigner{signBatch: func(ctx context.Context, keys []string) (signed, error) {
				calls.Add(1)
				<-release
				return answer(ctx, keys)
			}}
			errs := make(chan error, 2)
			for range 2 {
				go func() {
					_, err := s.Sign(t.Context(), []string{"a", "b"})
					errs <- err
				}()
			}
			joinedOnce(t, s)
			close(release)
			for range 2 {
				if err := <-errs; err == nil {
					t.Fatal("a waiter got no error")
				}
			}
			s.mu.Lock()
			defer s.mu.Unlock()
			if len(s.inflight) != 0 || len(s.cache) != 0 || calls.Load() != 1 {
				t.Fatalf("inflight %d, cache %d, %d signings", len(s.inflight), len(s.cache), calls.Load())
			}
		})
	}
}

// joinedOnce waits until a second caller has joined the signer's one flight.
func joinedOnce(t *testing.T, s *CameraSigner) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); ; {
		s.mu.Lock()
		joined := 0
		for _, f := range s.inflight {
			joined += f.joined
		}
		s.mu.Unlock()
		if joined == 1 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("no second caller joined the flight")
		}
		time.Sleep(time.Millisecond)
	}
}
