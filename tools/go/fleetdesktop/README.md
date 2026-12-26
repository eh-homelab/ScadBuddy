# fleetdesktop: remote desktops for the Fleet

`scadbuddy-fleet-desktop` opens a remote desktop at a host and a port, over RDP or VNC, and gives
its picture to a browser as MJPEG in an `<img>`
([#11896](https://github.com/eh-homelab/ScadBuddy/issues/11896),
[#11897](https://github.com/eh-homelab/ScadBuddy/issues/11897)). A car's browser plays no `<video>` in Drive, which is
why the printer cameras have MJPEG too (`tools/go/camera-mjpeg`). Keys, the pointer and typed text
come over a WebSocket.

```mermaid
flowchart LR
    B[browser] -->|picture: img, input: WebSocket| C[scadbuddy-core<br/>checks the person]
    C -->|mutual TLS, X-ScadBuddy-Principal| D[scadbuddy-fleet-desktop]
    D -->|starts one per desktop:<br/>stdin, stdout, the socket| V[deskview<br/>FreeRDP, libvncclient]
    V -->|RDP or VNC| M[the machine]
```

## The two programs

- **`scadbuddy-fleet-desktop`** (this module, `cmd/scadbuddy-fleet-desktop`) holds the desktops:
  it looks the host up, checks every address, dials, starts `deskview` on the connected socket,
  passes the newest frame to who watches, and ends a desktop nobody uses.
- **`deskview`** (`helper/deskview.c`) is one desktop. It parses what the remote machine sends, in
  C, so it is a process of its own with an empty environment and no secret but that desktop's
  login. The messages between the two are described in `helper.go`.

`tools/go/fleet/Dockerfile` builds both into the fleet image, so the deploy's one fleet pin moves
them. They are meant to run in a pod of their own, apart from the chat server (#11896).

## Who may use it, and what it reaches

- Its caller is core, by mutual TLS (`tls.go`): only a client certificate of the CA in
  `FLEETDESKTOP_TLS_DIR` reaches a desktop, and any other caller gets a 401, `/healthz` aside
  (`tls_test.go`). Core checks the person and names them in `X-ScadBuddy-Principal`, and another person's
  desktop is a 404. Its network policy should admit core's pods only, too.
- A desktop may be at any unicast address but this machine, a link-local one (a cloud's metadata
  service) and the networks in `FLEETDESKTOP_DENY_NETWORKS` (`target.go` `Policy`). It dials the
  addresses it checked, so a name that changes its answer reaches nothing else, and `deskview` can
  only connect again to that same address.
- A password comes in the body of the open, goes to `deskview` on its stdin, and is in no log,
  answer, argument, environment variable or file (`desktop_test.go`). A log line names a desktop by
  the first 8 characters of its id.
- An RDP machine's certificate is mostly self-signed. The first open accepts it and answers its
  SHA-256; an open that names a `certificate` fails with `certificate-changed` when the machine has
  another. A machine that offers only RDP's standard security, which shows no certificate, does not open
  (`security-unsupported`). VNC's own password check has no certificate, and plain VNC is not encrypted.

## Settings

| Variable | Default | |
|---|---|---|
| `FLEETDESKTOP_DENY_NETWORKS` | required | the cluster's pod and Service networks, a comma list |
| `FLEETDESKTOP_TLS_DIR` | required | a directory with `tls.crt` and `tls.key`, its own, and `ca.crt`, the CA of core's client certificate, as cert-manager writes them. They are read again at each handshake |
| `FLEETDESKTOP_LISTEN` | `:8085` | |
| `FLEETDESKTOP_HELPER` | `/usr/local/bin/deskview` | |
| `OTEL_*` | off | `tools/go/telemetry` |

The limits are `desktop.go` `Defaults`.

## Routes

`server.go` `Handler` lists them. A refusal is `{"reason", "certificate"?}`, with the reasons of
`target.go`. The input messages are `input.go` `event`.

- **Frames.** The server asks `deskview` for a frame only while somebody watches, and for the next
  one after the last one came. So a slow connection skips frames and never falls behind, and a
  desktop that stands still sends nothing but its last frame every `Limits.Repeat`.
- **Each frame goes out with the start of the next part.** Chromium shows a part of a multipart
  stream once the next part's headers have come, so without them a desktop that then stands still
  would show the frame before (`frontend/e2e/fleet-desktops.spec.ts` holds a browser to it).
- **Keys.** RDP takes a US keyboard's keys, whatever keyboard the person has: a character that a
  US keyboard has is typed as that key, and any other as a Unicode character where the machine
  takes those (`keys.go`). A text with a character that cannot be typed is refused whole.
- **A desktop outlives its page** for `Limits.Idle`, so a person can open it on one device and go on
  with it on another without typing the password there.

## Not there

Sound, the remote machine's clipboard, files, and a second monitor. Kerberos logins: RDP uses NTLM.

## Tests

`go test ./...` runs the server against a stand-in for `deskview`. The tests in `real_test.go` run
the real one against TigerVNC and FreeRDP's shadow server, with a login, and skip without it:

```bash
sudo apt-get install -y gcc make pkg-config freerdp3-dev libvncserver-dev libturbojpeg0-dev \
  tigervnc-standalone-server tigervnc-tools freerdp3-shadow-x11 winpr3-utils xterm
make -C helper OUT=/tmp/deskview && DESKVIEW=/tmp/deskview go test -run Real -v .
```

Measured on 2026-12-26 on Ubuntu 24.04 (FreeRDP 3.33.1, libvncclient 0.9.14, 4 cores): the image,
read-only and with no capabilities, showed desktops of TigerVNC 1.13.1, FreeRDP's shadow server with
a network-level login, and xrdp 0.9.24. A 1920 by 1080 xrdp desktop with text that scrolled without
a pause sent 12 frames a second at the quality `sharp`, 1.2 MB a second, and used a quarter of a
core. A desktop took 20 to 90 MB of memory. Windows was not tried.
