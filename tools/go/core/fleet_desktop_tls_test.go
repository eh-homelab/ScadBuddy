package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// serviceFiles are the TLS files of one side of core and the desktop service, from one CA, as
// cert-manager writes them.
type serviceFiles struct {
	t   testing.TB
	ca  *x509.Certificate
	key *ecdsa.PrivateKey
}

func newServiceFiles(t testing.TB) *serviceFiles {
	t.Helper()
	f := &serviceFiles{t: t}
	f.key, _ = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	self := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test CA"}, NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	der, err := x509.CreateCertificate(rand.Reader, self, self, &f.key.PublicKey, f.key)
	if err != nil {
		t.Fatal(err)
	}
	f.ca, _ = x509.ParseCertificate(der)
	return f
}

// dir is a directory with a certificate for usage, its key and the CA.
func (f *serviceFiles) dir(usage x509.ExtKeyUsage) string {
	f.t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	leaf := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "leaf"}, NotAfter: time.Now().Add(time.Hour),
		ExtKeyUsage: []x509.ExtKeyUsage{usage}, IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)}}
	der, err := x509.CreateCertificate(rand.Reader, leaf, f.ca, &key.PublicKey, f.key)
	if err != nil {
		f.t.Fatal(err)
	}
	private, _ := x509.MarshalPKCS8PrivateKey(key)
	dir := f.t.TempDir()
	for name, block := range map[string]*pem.Block{"tls.crt": {Type: "CERTIFICATE", Bytes: der}, "tls.key": {Type: "PRIVATE KEY", Bytes: private},
		"ca.crt": {Type: "CERTIFICATE", Bytes: f.ca.Raw}} {
		if err := os.WriteFile(filepath.Join(dir, name), pem.EncodeToMemory(block), 0o600); err != nil {
			f.t.Fatal(err)
		}
	}
	return dir
}

// serve is handler as the desktop service serves it: over TLS, to a client certificate of the CA only.
func (f *serviceFiles) serve(handler http.Handler) *httptest.Server {
	f.t.Helper()
	dir := f.dir(x509.ExtKeyUsageServerAuth)
	own, err := tls.LoadX509KeyPair(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
	if err != nil {
		f.t.Fatal(err)
	}
	callers := x509.NewCertPool()
	callers.AddCert(f.ca)
	srv := httptest.NewUnstartedServer(handler)
	srv.Listener = tls.NewListener(srv.Listener, &tls.Config{Certificates: []tls.Certificate{own}, ClientCAs: callers,
		ClientAuth: tls.RequireAndVerifyClientCert})
	srv.Start()
	srv.URL = "https://" + srv.Listener.Addr().String()
	f.t.Cleanup(srv.Close)
	return srv
}

func TestCoreSendsAPasswordOnlyToItsOwnDesktopService(t *testing.T) {
	files, other := newServiceFiles(t), newServiceFiles(t)
	pod := newDesktopPod(t, files)
	late := t.TempDir()
	at := func(dir string) *desktops {
		d := &desktops{logins: newLogins(t, withDesktopURLs(pod.URL, dir)), pod: pod}
		d.settingOn(fleet.DesktopsSetting)
		return d
	}
	refused := func(d *desktops, reason string) {
		t.Helper()
		expect(t, []any{d.as(d.cookie, "POST", "", rdpTo()).body["reason"], len(pod.opens)}, []any{reason, 0})
	}
	refused(at(""), "desktops-unset")
	refused(at(other.dir(x509.ExtKeyUsageClientAuth)), "desktops-unreachable")
	d := at(late)
	refused(d, "desktops-unreachable")
	// Files that come after the start count.
	from := files.dir(x509.ExtKeyUsageClientAuth)
	for _, name := range []string{"tls.crt", "tls.key", "ca.crt"} {
		data, _ := os.ReadFile(filepath.Join(from, name))
		if err := os.WriteFile(filepath.Join(late, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	d.opened()
}
