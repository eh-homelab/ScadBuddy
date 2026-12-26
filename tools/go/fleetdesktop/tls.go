package desktop

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// ServerTLS is the server's side of the mutual TLS with core, out of dir: tls.crt and tls.key, its own,
// and ca.crt, whose client certificates it takes (cert-manager's names). It reads them again at each
// handshake, so a renewed certificate needs no restart.
//
// A client may come with no certificate, as a kubelet's probe does, and gets /healthz only (Server.person).
func ServerTLS(dir string) (*tls.Config, error) {
	load := func() (*tls.Config, error) {
		own, err := tls.LoadX509KeyPair(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
		if err != nil {
			return nil, err
		}
		pem, err := os.ReadFile(filepath.Join(dir, "ca.crt"))
		if err != nil {
			return nil, err
		}
		callers := x509.NewCertPool()
		if !callers.AppendCertsFromPEM(pem) {
			return nil, errors.New("ca.crt holds no certificate")
		}
		// HTTP/1.1 only: the input is a WebSocket.
		return &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{own}, ClientCAs: callers,
			ClientAuth: tls.VerifyClientCertIfGiven, NextProtos: []string{"http/1.1"}}, nil
	}
	if _, err := load(); err != nil {
		return nil, fmt.Errorf("the TLS files in %q: %w", dir, err)
	}
	return &tls.Config{MinVersion: tls.VersionTLS13,
		GetConfigForClient: func(*tls.ClientHelloInfo) (*tls.Config, error) { return load() }}, nil
}
