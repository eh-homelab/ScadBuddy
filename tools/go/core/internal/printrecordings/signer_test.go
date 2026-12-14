package printrecordings

import (
	"context"
	"fmt"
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
