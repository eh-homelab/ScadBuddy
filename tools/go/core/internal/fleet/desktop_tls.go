package fleet

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// DesktopsTLSVariable names the directory with core's side of the mutual TLS with the desktop service:
// tls.crt and tls.key, by which the service knows core, and ca.crt, by which core knows the service
// before it sends a password (cert-manager's names).
const DesktopsTLSVariable = "SCADBUDDY_FLEET_DESKTOP_TLS_DIR"

// Reach sets where the desktop service is: urls as DesktopsVariable has them, and dir as
// DesktopsTLSVariable. With no dir there is no service to reach. Files that are not in it yet may still
// come: a connection reads them.
func (d *Desktops) Reach(urls, dir string) {
	if d.Pods = DesktopPods(urls); len(d.Pods) == 0 {
		return
	}
	if dir == "" {
		slog.Error("the remote desktops are off: " + DesktopsTLSVariable + " names no directory")
		d.Pods = nil
		return
	}
	if _, err := desktopProof(dir); err != nil {
		slog.Error("no remote desktop opens: "+DesktopsTLSVariable, "error", err.Error())
	}
	d.Client = desktopClient(dir)
}

// desktopProof reads dir's files.
func desktopProof(dir string) (*tls.Config, error) {
	own, err := tls.LoadX509KeyPair(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
	if err != nil {
		return nil, err
	}
	pem, err := os.ReadFile(filepath.Join(dir, "ca.crt"))
	if err != nil {
		return nil, err
	}
	service := x509.NewCertPool()
	if !service.AppendCertsFromPEM(pem) {
		return nil, errors.New("ca.crt holds no certificate")
	}
	return &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{own}, RootCAs: service}, nil
}

// desktopClient reaches the desktop service with dir's files, which it reads again for each connection,
// so a renewed certificate needs no restart. It follows no redirect, which could carry a password
// elsewhere, and uses no proxy.
func desktopClient(dir string) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DialContext: func(context.Context, string, string) (net.Conn, error) {
				return nil, errors.New("the desktop service is reached over TLS only")
			},
			DialTLSContext: func(ctx context.Context, network, address string) (net.Conn, error) {
				proof, err := desktopProof(dir)
				if err != nil {
					return nil, err
				}
				return (&tls.Dialer{NetDialer: &net.Dialer{Timeout: desktopConnect}, Config: proof}).DialContext(ctx, network, address)
			},
			ResponseHeaderTimeout: desktopOpening,
			MaxIdleConnsPerHost:   4,
			IdleConnTimeout:       90 * time.Second,
			DisableCompression:    true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}
