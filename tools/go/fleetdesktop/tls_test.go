package desktop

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

// client has the certificate of dir, or none, and knows the server by the CA.
func (f *serviceFiles) client(dir string) *http.Client {
	f.t.Helper()
	known := x509.NewCertPool()
	known.AddCert(f.ca)
	config := &tls.Config{RootCAs: known}
	if dir != "" {
		own, err := tls.LoadX509KeyPair(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
		if err != nil {
			f.t.Fatal(err)
		}
		config.Certificates = []tls.Certificate{own}
	}
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: config}}
	f.t.Cleanup(client.CloseIdleConnections)
	return client
}

// serve is s over ServerTLS, and core's client of it.
func serve(t *testing.T, s *Server) (*httptest.Server, *http.Client) {
	t.Helper()
	files := newServiceFiles(t)
	config, err := ServerTLS(files.dir(x509.ExtKeyUsageServerAuth))
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(s.Handler())
	srv.Listener = tls.NewListener(srv.Listener, config)
	srv.Start()
	srv.URL = "https://" + srv.Listener.Addr().String()
	return srv, files.client(files.dir(x509.ExtKeyUsageClientAuth))
}

func TestOnlyCoresCertificateOpensDesktops(t *testing.T) {
	files, other := newServiceFiles(t), newServiceFiles(t)
	dir := files.dir(x509.ExtKeyUsageServerAuth)
	config, err := ServerTLS(dir)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer((&Server{Hub: &Hub{}}).Handler())
	srv.Listener = tls.NewListener(srv.Listener, config)
	srv.Start()
	defer srv.Close()
	ask := func(client *http.Client, path string) int {
		req, _ := http.NewRequest("GET", "https://"+srv.Listener.Addr().String()+path, nil)
		req.Header.Set(PrincipalHeader, "ann")
		res, err := client.Do(req)
		if err != nil {
			return 0
		}
		_ = res.Body.Close()
		return res.StatusCode
	}
	stranger := files.client("")
	for name, c := range map[string]struct {
		client *http.Client
		path   string
		want   int
	}{
		"core":                              {files.client(files.dir(x509.ExtKeyUsageClientAuth)), "/desktops", 200},
		"no certificate":                    {stranger, "/desktops", 401},
		"a probe":                           {stranger, "/healthz", 200},
		"the server's own certificate":      {files.client(dir), "/desktops", 0},
		"another CA's certificate for core": {files.client(other.dir(x509.ExtKeyUsageClientAuth)), "/desktops", 0},
	} {
		if got := ask(c.client, c.path); got != c.want {
			t.Errorf("%s: %d, want %d", name, got, c.want)
		}
	}
	// A renewed CA counts at the next handshake.
	fresh := other.dir(x509.ExtKeyUsageServerAuth)
	for _, name := range []string{"tls.crt", "tls.key", "ca.crt"} {
		data, _ := os.ReadFile(filepath.Join(fresh, name))
		if err := os.WriteFile(filepath.Join(dir, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if got := ask(other.client(other.dir(x509.ExtKeyUsageClientAuth)), "/desktops"); got != 200 {
		t.Errorf("after the renewal: %d", got)
	}
	if _, err := ServerTLS(t.TempDir()); err == nil {
		t.Error("it starts with no TLS files")
	}
}
