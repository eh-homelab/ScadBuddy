package fleet

// The relay's mutual TLS (#11247). Each pod derives the relay's CA from the KEK, so every pod
// that holds the KEK makes the same CA key and no CA is stored or shipped. During a rotation a
// pod trusts the previous KEK's CA too, and issues its leaf under that one: a pod that holds only
// the previous KEK then trusts it as well. Each pod issues itself a fresh leaf for its relay
// address, and both ends of a relay call verify the other's leaf.

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"math/big"
	"net"
	"sync"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// RelayCAInfo is the HKDF info of the seed of the relay CA's ed25519 key, derived from the KEK.
	RelayCAInfo = "scadbuddy fleet terminal relay ca v1"
	// relayLeafLife is how long a pod's leaf is valid. A pod may live longer than that, so it
	// issues itself a new leaf once less than relayLeafRenew of it is left.
	relayLeafLife  = 30 * 24 * time.Hour
	relayLeafRenew = 24 * time.Hour
)

// The relay CA's fixed fields: two pods with one KEK make CAs that verify each other's leaves.
var (
	relayCASubject   = pkix.Name{CommonName: "ScadBuddy fleet terminal relay CA"}
	relayCANotBefore = time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)
	relayCANotAfter  = time.Date(2126, time.January, 1, 0, 0, 0, 0, time.UTC)
)

// relayCA is the relay's self-signed CA whose ed25519 key the 32-byte seed makes.
func relayCA(seed []byte) (*x509.Certificate, ed25519.PrivateKey, error) {
	if len(seed) != ed25519.SeedSize {
		return nil, nil, errors.New("the relay CA needs the KEK")
	}
	key := ed25519.NewKeyFromSeed(seed)
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: relayCASubject,
		NotBefore: relayCANotBefore, NotAfter: relayCANotAfter,
		IsCA: true, BasicConstraintsValid: true, MaxPathLenZero: true,
		KeyUsage: x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, key.Public(), key)
	if err != nil {
		return nil, nil, err
	}
	ca, err := x509.ParseCertificate(der)
	return ca, key, err
}

// relayTLS is one pod's side of the relay's TLS: the CAs it trusts, and its leaf for host.
type relayTLS struct {
	host    string
	ca      *x509.Certificate
	caKey   ed25519.PrivateKey
	trusted *x509.CertPool
	now     func() time.Time

	mu   sync.Mutex
	leaf *tls.Certificate
}

// newRelayTLS is the relay's TLS for the pod at host: it trusts the CAs of keys' current and
// previous KEKs, and issues its leaf under the previous KEK's CA while one is set, else under the
// current one's.
func newRelayTLS(keys *seal.Keys, host string, now func() time.Time) (*relayTLS, error) {
	ca, caKey, err := relayCA(keys.Derive(RelayCAInfo))
	if err != nil {
		return nil, err
	}
	r := &relayTLS{host: host, ca: ca, caKey: caKey, trusted: x509.NewCertPool(), now: now}
	r.trusted.AddCert(ca)
	if seed := keys.DerivePrevious(RelayCAInfo); seed != nil {
		if r.ca, r.caKey, err = relayCA(seed); err != nil {
			return nil, err
		}
		r.trusted.AddCert(r.ca)
	}
	if _, err := r.certificate(); err != nil {
		return nil, err
	}
	return r, nil
}

// certificate is the pod's leaf, issued again once less than relayLeafRenew of it is left.
func (r *relayTLS) certificate() (*tls.Certificate, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	if r.leaf != nil && now.Add(relayLeafRenew).Before(r.leaf.Leaf.NotAfter) {
		return r.leaf, nil
	}
	leaf, err := r.issue(now)
	if err != nil {
		return nil, err
	}
	r.leaf = leaf
	return leaf, nil
}

// issue is a new leaf for host under the issuing CA (newRelayTLS), with a fresh ed25519 key, for
// a server and a client both.
func (r *relayTLS) issue(now time.Time) (*tls.Certificate, error) {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, err
	}
	template := &x509.Certificate{
		SerialNumber: serial, Subject: pkix.Name{CommonName: r.host},
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(relayLeafLife),
		KeyUsage:    x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
	}
	if ip := net.ParseIP(r.host); ip != nil {
		template.IPAddresses = []net.IP{ip}
	} else {
		template.DNSNames = []string{r.host}
	}
	der, err := x509.CreateCertificate(rand.Reader, template, r.ca, public, r.caKey)
	if err != nil {
		return nil, err
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	return &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: private, Leaf: leaf}, nil
}

// relayCurves is the relay's key exchange: both ends are core, so only the hybrid post-quantum
// one.
var relayCurves = []tls.CurveID{tls.X25519MLKEM768}

// server is the relay listener's TLS: TLS 1.3, HTTP/1.1, and a client leaf the trusted CAs signed.
func (r *relayTLS) server() *tls.Config {
	return &tls.Config{
		MinVersion:       tls.VersionTLS13,
		CurvePreferences: relayCurves,
		NextProtos:       []string{"http/1.1"},
		ClientAuth:       tls.RequireAndVerifyClientCert,
		ClientCAs:        r.trusted,
		GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
			return r.certificate()
		},
	}
}

// client is a relay call's TLS: TLS 1.3, this pod's leaf, and a server leaf the trusted CAs
// signed. ServerName is left empty: the transport sets it to each call's destination host.
func (r *relayTLS) client() *tls.Config {
	return &tls.Config{
		MinVersion:       tls.VersionTLS13,
		CurvePreferences: relayCurves,
		RootCAs:          r.trusted,
		GetClientCertificate: func(*tls.CertificateRequestInfo) (*tls.Certificate, error) {
			return r.certificate()
		},
	}
}
