package fleet

import (
	"bytes"
	"crypto/x509"
	"sync/atomic"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// kekKeys are the KEKs of 32 bytes of current and, when not 0, of previous.
func kekKeys(current, previous byte) *seal.Keys {
	keys := &seal.Keys{Current: seal.NewKEK(bytes.Repeat([]byte{current}, 32))}
	if previous != 0 {
		keys.Previous = seal.NewKEK(bytes.Repeat([]byte{previous}, 32))
	}
	return keys
}

func newTestRelayTLS(t *testing.T, keys *seal.Keys, host string, now func() time.Time) *relayTLS {
	t.Helper()
	r, err := newRelayTLS(keys, host, now)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// verifies says leaf of r verifies for host, as a server and as a client, under trusted's CAs.
func verifies(t *testing.T, r *relayTLS, trusted *relayTLS, host string) bool {
	t.Helper()
	leaf, err := r.certificate()
	if err != nil {
		t.Fatal(err)
	}
	_, err = leaf.Leaf.Verify(x509.VerifyOptions{Roots: trusted.trusted, DNSName: host,
		KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth}})
	return err == nil
}

func TestRelayLeafVerifiesUnderTheKEKsCA(t *testing.T) {
	pod := newTestRelayTLS(t, kekKeys(1, 0), "10.0.0.7", time.Now)
	if !verifies(t, pod, pod, "10.0.0.7") {
		t.Fatal("a pod's leaf does not verify under its own CA")
	}
	other := newTestRelayTLS(t, kekKeys(1, 0), "10.0.0.8", time.Now)
	if !verifies(t, pod, other, "10.0.0.7") || !verifies(t, other, pod, "10.0.0.8") {
		t.Fatal("two pods of one KEK do not trust each other's leaves")
	}
	if verifies(t, pod, other, "10.0.0.9") {
		t.Fatal("a leaf verifies for another pod's address")
	}
	// During a rotation, a pod on the new KEK trusts a leaf of the previous KEK's CA, and issues its
	// own under that CA, which a pod that holds only the previous KEK trusts.
	rotated := newTestRelayTLS(t, kekKeys(2, 1), "10.0.0.9", time.Now)
	if !verifies(t, pod, rotated, "10.0.0.7") || !verifies(t, rotated, rotated, "10.0.0.9") ||
		!verifies(t, rotated, pod, "10.0.0.9") {
		t.Fatal("a rotated pod and a pod of the previous KEK do not trust each other's leaves")
	}
	// A pod on the new KEK alone trusts a leaf of the new KEK's CA, but not the old one's.
	after := newTestRelayTLS(t, kekKeys(2, 0), "10.0.0.10", time.Now)
	if !verifies(t, after, after, "10.0.0.10") || verifies(t, pod, after, "10.0.0.7") {
		t.Fatal("a pod after the rotation trusts the wrong CAs")
	}
	stranger := newTestRelayTLS(t, kekKeys(3, 0), "10.0.0.7", time.Now)
	if verifies(t, pod, stranger, "10.0.0.7") || verifies(t, stranger, pod, "10.0.0.7") {
		t.Fatal("a CA of another KEK is trusted")
	}
	if _, err := newRelayTLS(&seal.Keys{}, "10.0.0.7", time.Now); err == nil {
		t.Fatal("a relay CA without a KEK")
	}
}

func TestRelayLeafIsRenewedBeforeItExpires(t *testing.T) {
	var ahead atomic.Int64
	now := func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }
	pod := newTestRelayTLS(t, kekKeys(1, 0), "core-0.test", now)
	first, _ := pod.certificate()
	if again, _ := pod.certificate(); again != first {
		t.Fatal("a fresh leaf was issued again")
	}
	if !verifies(t, pod, pod, "core-0.test") {
		t.Fatal("a leaf for a host name does not verify")
	}
	ahead.Store(int64(relayLeafLife - relayLeafRenew + time.Hour))
	renewed, _ := pod.certificate()
	if renewed == first || !renewed.Leaf.NotAfter.After(first.Leaf.NotAfter) {
		t.Fatal("the leaf was not issued again before its expiry")
	}
}
