// deskview is one remote desktop: it speaks RDP (FreeRDP) or VNC (libvncclient) on a socket that
// scadbuddy-fleet-desktop already connected (fd 3), and talks to it over stdin and stdout. The
// messages are in ../helper.go, which is their one description.
//
// It parses what a remote server sends, in C, so it holds nothing worth taking: one process per
// desktop, an empty environment, no file it needs, and the login of that one desktop, which
// comes on stdin and never in an argument. Its stderr says what failed, never what was typed.

#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include <turbojpeg.h>

#include <freerdp/addin.h>
#include <freerdp/channels/channels.h>
#include <freerdp/client.h>
#include <freerdp/client/channels.h>
#include <freerdp/client/cmdline.h>
#include <freerdp/crypto/certificate.h>
#include <freerdp/freerdp.h>
#include <freerdp/gdi/gdi.h>
#include <freerdp/transport_io.h>
#include <winpr/synch.h>

#include <rfb/rfbclient.h>

enum {
	SOCKET_FD = 3,
	MESSAGE_MAX = 64 << 10,
	SIDE_MAX = 8192,                 // the most pixels on one side of a desktop
	PIXELS_MAX = 7680 * 4320,        // and in all
	IDLE_MS = 1000,
};

// ---------------------------------------------------------------- the two pipes

_Noreturn static void die(const char *fmt, ...)
{
	va_list ap;
	va_start(ap, fmt);
	fputs("deskview: ", stderr);
	vfprintf(stderr, fmt, ap);
	fputc('\n', stderr);
	va_end(ap);
	exit(1);
}

static void write_all(const void *data, size_t n)
{
	const uint8_t *p = data;
	while (n > 0) {
		ssize_t w = write(STDOUT_FILENO, p, n);
		if (w < 0 && errno == EINTR)
			continue;
		if (w <= 0)
			exit(0); // the server is gone
		p += w;
		n -= (size_t)w;
	}
}

static void send_message(uint8_t type, const void *head, size_t head_len, const void *body, size_t body_len)
{
	uint8_t frame[5] = { type };
	uint32_t n = htonl((uint32_t)(head_len + body_len));
	memcpy(frame + 1, &n, 4);
	write_all(frame, sizeof frame);
	if (head_len)
		write_all(head, head_len);
	if (body_len)
		write_all(body, body_len);
}

// fail says why the desktop could not open or ended, as a code helper.go knows, and exits.
_Noreturn static void fail(const char *code)
{
	send_message('E', code, strlen(code), NULL, 0);
	exit(0);
}

static struct {
	char *protocol, *host, *username, *domain, *password, *certificate;
	int port, width, height;
} config;

// The state that the frame request and the painter share.
static struct {
	bool wanted, dirty, visible;
	int quality, max_width;
} view = { .visible = true };

typedef struct {
	void (*pointer)(int x, int y, int buttons);
	void (*key)(int kind, bool down, uint32_t code);
	void (*visible)(bool on);
} input_handler;

static input_handler handler;

static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
static int be16(const uint8_t *p) { return p[0] << 8 | p[1]; }

static void take_config(const uint8_t *p, size_t n)
{
	// name\0value\0 pairs.
	const char *at = (const char *)p, *end = at + n;
	while (at < end) {
		const char *name = at;
		size_t len = strnlen(name, (size_t)(end - name));
		if (name + len >= end)
			die("a broken configuration");
		const char *value = name + len + 1;
		size_t vlen = strnlen(value, (size_t)(end - value));
		if (value + vlen >= end)
			die("a broken configuration");
		at = value + vlen + 1;
		if (!strcmp(name, "protocol")) config.protocol = strdup(value);
		else if (!strcmp(name, "host")) config.host = strdup(value);
		else if (!strcmp(name, "port")) config.port = atoi(value);
		else if (!strcmp(name, "username")) config.username = strdup(value);
		else if (!strcmp(name, "domain")) config.domain = strdup(value);
		else if (!strcmp(name, "password")) config.password = strdup(value);
		else if (!strcmp(name, "certificate")) config.certificate = strdup(value);
		else if (!strcmp(name, "width")) config.width = atoi(value);
		else if (!strcmp(name, "height")) config.height = atoi(value);
		else die("an unknown setting");
	}
}

static void take_message(uint8_t type, const uint8_t *p, size_t n)
{
	switch (type) {
	case 'C':
		take_config(p, n);
		return;
	case 'P':
		if (n == 5 && handler.pointer)
			handler.pointer(be16(p), be16(p + 2), p[4]);
		return;
	case 'K':
		if (n == 6 && handler.key)
			handler.key(p[0], p[1] != 0, be32(p + 2));
		return;
	case 'F':
		if (n == 3) {
			view.wanted = true;
			view.quality = p[0] < 10 ? 10 : p[0] > 95 ? 95 : p[0];
			view.max_width = be16(p + 1);
		}
		return;
	case 'V':
		if (n == 1) {
			view.visible = p[0] != 0;
			if (handler.visible)
				handler.visible(view.visible);
		}
		return;
	default:
		die("an unknown message");
	}
}

// read_input takes what stdin has, and answers whether a configuration has come. It ends the
// process when stdin ends: that is how the server closes a desktop.
static void read_input(void)
{
	static uint8_t buf[MESSAGE_MAX + 5];
	static size_t have;
	ssize_t r = read(STDIN_FILENO, buf + have, sizeof buf - have);
	if (r < 0 && (errno == EINTR || errno == EAGAIN))
		return;
	if (r <= 0)
		exit(0);
	have += (size_t)r;
	size_t at = 0;
	while (have - at >= 5) {
		uint32_t n = be32(buf + at + 1);
		if (n > MESSAGE_MAX)
			die("a message is too long");
		if (have - at - 5 < n)
			break;
		take_message(buf[at], buf + at + 5, n);
		at += 5 + n;
	}
	explicit_bzero(buf, at);
	memmove(buf, buf + at, have - at);
	have -= at;
}

// ---------------------------------------------------------------- the picture

// shrink averages src (BGRX) over the area of each pixel of a w by h picture.
static void shrink(const uint8_t *src, int sw, int sh, size_t stride, uint8_t *dst, int w, int h)
{
	float *row = malloc((size_t)w * 3 * sizeof *row), *sum = malloc((size_t)w * 3 * sizeof *sum);
	if (!row || !sum)
		die("out of memory");
	const float kx = (float)sw / (float)w, ky = (float)sh / (float)h, area = 1.0f / (kx * ky);
	int have = -1;
	for (int y = 0; y < h; y++) {
		const float top = (float)y * ky, bottom = (float)(y + 1) * ky;
		memset(sum, 0, (size_t)w * 3 * sizeof *sum);
		for (int sy = (int)top; sy < sh && (float)sy < bottom; sy++) {
			float a = (float)sy < top ? top : (float)sy, b = (float)(sy + 1) > bottom ? bottom : (float)(sy + 1);
			if (b <= a)
				continue;
			if (have != sy) {
				const uint8_t *line = src + (size_t)sy * stride;
				for (int x = 0; x < w; x++) {
					const float left = (float)x * kx, right = (float)(x + 1) * kx;
					float c0 = 0, c1 = 0, c2 = 0;
					for (int sx = (int)left; sx < sw && (float)sx < right; sx++) {
						float l = (float)sx < left ? left : (float)sx, r = (float)(sx + 1) > right ? right : (float)(sx + 1);
						float part = r - l;
						c0 += part * line[sx * 4];
						c1 += part * line[sx * 4 + 1];
						c2 += part * line[sx * 4 + 2];
					}
					row[x * 3] = c0, row[x * 3 + 1] = c1, row[x * 3 + 2] = c2;
				}
				have = sy;
			}
			const float part = b - a;
			for (int x = 0; x < w * 3; x++)
				sum[x] += part * row[x];
		}
		uint8_t *out = dst + (size_t)y * (size_t)w * 4;
		for (int x = 0; x < w; x++)
			for (int c = 0; c < 3; c++) {
				float v = sum[x * 3 + c] * area + 0.5f;
				out[x * 4 + c] = v > 255 ? 255 : (uint8_t)v;
			}
	}
	free(row);
	free(sum);
}

// send_frame sends the picture as a JPEG when one is wanted and something changed.
static void send_frame(const uint8_t *pixels, int width, int height, size_t stride)
{
	static tjhandle jpeg;
	static uint8_t *small, *out;
	static size_t small_size;
	static unsigned long out_size;
	if (!view.wanted || !view.dirty || !pixels || width <= 0 || height <= 0)
		return;
	view.wanted = view.dirty = false;
	if (!jpeg && !(jpeg = tjInitCompress()))
		die("no JPEG compressor");
	int w = width, h = height;
	const uint8_t *from = pixels;
	size_t pitch = stride;
	if (view.max_width >= 160 && w > view.max_width) {
		w = view.max_width;
		h = (int)((int64_t)height * w / width);
		if (h < 1)
			h = 1;
		size_t need = (size_t)w * (size_t)h * 4;
		if (need > small_size) {
			free(small);
			if (!(small = malloc(need)))
				die("out of memory");
			small_size = need;
		}
		shrink(pixels, width, height, stride, small, w, h);
		from = small;
		pitch = (size_t)w * 4;
	}
	// Coloured text needs whole colours; a low quality has no use for them.
	const int sub = view.quality >= 75 ? TJSAMP_444 : TJSAMP_420;
	unsigned long need = tjBufSize(w, h, sub);
	if (need > out_size) {
		free(out);
		if (!(out = malloc(need)))
			die("out of memory");
		out_size = need;
	}
	unsigned long n = out_size;
	if (tjCompress2(jpeg, from, w, (int)pitch, h, TJPF_BGRX, &out, &n, sub, view.quality, TJFLAG_NOREALLOC | TJFLAG_FASTDCT) != 0)
		die("the JPEG compressor failed");
	uint8_t size[4] = { (uint8_t)(width >> 8), (uint8_t)width, (uint8_t)(height >> 8), (uint8_t)height };
	send_message('J', size, sizeof size, out, n);
}

static bool size_ok(int64_t w, int64_t h) { return w > 0 && h > 0 && w <= SIDE_MAX && h <= SIDE_MAX && w * h <= PIXELS_MAX; }

// connected says that the desktop is open: its size, whether it takes Unicode input, and the
// SHA-256 of its certificate ("" when it has none).
static void connected(int width, int height, bool unicode, const char *certificate)
{
	uint8_t head[5] = { (uint8_t)(width >> 8), (uint8_t)width, (uint8_t)(height >> 8), (uint8_t)height, unicode };
	send_message('S', head, sizeof head, certificate, strlen(certificate));
}

static bool nothing(const char *s) { return !s || !*s; }

// ---------------------------------------------------------------- RDP

// first_peer is the address that fd 3 is connected to.
static struct sockaddr_storage first_peer;
static socklen_t first_peer_len = sizeof first_peer;

static struct {
	freerdp *instance;
	pthread_mutex_t lock; // the frame buffer, between a resize and send_frame
	char certificate[65];
	bool socket_used, certificate_changed, credentials_missing;
	int buttons;
} rdp = { .lock = PTHREAD_MUTEX_INITIALIZER };

static int rdp_connect_socket(rdpContext *context, rdpSettings *settings, const char *hostname, int port, DWORD timeout)
{
	(void)context, (void)settings, (void)hostname, (void)port, (void)timeout;
	if (!rdp.socket_used) {
		rdp.socket_used = true;
		return SOCKET_FD;
	}
	// FreeRDP connects again when the security negotiation needs another try and when the server
	// sends it on (GNOME's remote login does, to itself). Only ever to the address that the
	// server checked: the one fd 3 was connected to.
	int fd = socket(first_peer.ss_family, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (fd < 0)
		return -1;
	struct timeval wait = { .tv_sec = 10 };
	setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &wait, sizeof wait); // bounds connect
	if (connect(fd, (struct sockaddr *)&first_peer, first_peer_len) != 0) {
		close(fd);
		return -1;
	}
	wait.tv_sec = 0;
	setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &wait, sizeof wait);
	return fd;
}

static BOOL rdp_begin_paint(rdpContext *context)
{
	context->gdi->primary->hdc->hwnd->invalid->null = TRUE;
	return TRUE;
}

static BOOL rdp_end_paint(rdpContext *context)
{
	if (!context->gdi->primary->hdc->hwnd->invalid->null)
		view.dirty = true;
	return TRUE;
}

static BOOL rdp_resize(rdpContext *context)
{
	UINT32 w = freerdp_settings_get_uint32(context->settings, FreeRDP_DesktopWidth);
	UINT32 h = freerdp_settings_get_uint32(context->settings, FreeRDP_DesktopHeight);
	if (!size_ok(w, h))
		return FALSE;
	pthread_mutex_lock(&rdp.lock);
	BOOL ok = gdi_resize(context->gdi, w, h);
	pthread_mutex_unlock(&rdp.lock);
	view.dirty = true;
	return ok;
}

static BOOL rdp_pre_connect(freerdp *instance)
{
	PubSub_SubscribeChannelConnected(instance->context->pubSub, freerdp_client_OnChannelConnectedEventHandler);
	PubSub_SubscribeChannelDisconnected(instance->context->pubSub, freerdp_client_OnChannelDisconnectedEventHandler);
	return TRUE;
}

static BOOL rdp_post_connect(freerdp *instance)
{
	rdpSettings *s = instance->context->settings;
	if (!size_ok(freerdp_settings_get_uint32(s, FreeRDP_DesktopWidth), freerdp_settings_get_uint32(s, FreeRDP_DesktopHeight)))
		return FALSE;
	if (!gdi_init(instance, PIXEL_FORMAT_BGRX32))
		return FALSE;
	rdpUpdate *update = instance->context->update;
	update->BeginPaint = rdp_begin_paint;
	update->EndPaint = rdp_end_paint;
	update->DesktopResize = rdp_resize;
	return TRUE;
}

static void rdp_post_disconnect(freerdp *instance)
{
	PubSub_UnsubscribeChannelConnected(instance->context->pubSub, freerdp_client_OnChannelConnectedEventHandler);
	PubSub_UnsubscribeChannelDisconnected(instance->context->pubSub, freerdp_client_OnChannelDisconnectedEventHandler);
	gdi_free(instance);
}

// rdp_certificate trusts the certificate the person saw before, or any on a first connection,
// whose fingerprint they then see.
static int rdp_certificate(freerdp *instance, const BYTE *data, size_t length, const char *hostname, UINT16 port, DWORD flags)
{
	(void)instance, (void)hostname, (void)port, (void)flags;
	char *pem = strndup((const char *)data, length), *print = NULL;
	rdpCertificate *cert = pem ? freerdp_certificate_new_from_pem(pem) : NULL;
	if (cert)
		print = freerdp_certificate_get_fingerprint(cert);
	size_t n = 0;
	for (const char *p = print; p && *p && n < sizeof rdp.certificate - 1; p++)
		if (*p != ':')
			rdp.certificate[n++] = (char)(*p | 0x20);
	rdp.certificate[n] = 0;
	free(print);
	free(pem);
	freerdp_certificate_free(cert);
	if (n != 64)
		return 0;
	if (!nothing(config.certificate) && strcasecmp(config.certificate, rdp.certificate) != 0) {
		rdp.certificate_changed = true;
		return 0;
	}
	return 1;
}

static BOOL rdp_credentials(freerdp *instance, char **username, char **password, char **domain, rdp_auth_reason reason)
{
	(void)instance, (void)username, (void)password, (void)domain, (void)reason;
	rdp.credentials_missing = true;
	return FALSE;
}

static BOOL rdp_new(freerdp *instance, rdpContext *context)
{
	(void)context;
	instance->PreConnect = rdp_pre_connect;
	instance->PostConnect = rdp_post_connect;
	instance->PostDisconnect = rdp_post_disconnect;
	instance->VerifyX509Certificate = rdp_certificate;
	instance->AuthenticateEx = rdp_credentials;
	return TRUE;
}

static void rdp_pointer(int x, int y, int buttons)
{
	static const struct { int bit; UINT16 flag; bool extended; } map[] = {
		{ 1, PTR_FLAGS_BUTTON1, false }, { 2, PTR_FLAGS_BUTTON3, false }, { 4, PTR_FLAGS_BUTTON2, false },
	};
	rdpInput *input = rdp.instance->context->input;
	freerdp_input_send_mouse_event(input, PTR_FLAGS_MOVE, (UINT16)x, (UINT16)y);
	const int changed = buttons ^ rdp.buttons;
	for (size_t i = 0; i < sizeof map / sizeof *map; i++)
		if (changed & map[i].bit)
			freerdp_input_send_mouse_event(input, (UINT16)(map[i].flag | (buttons & map[i].bit ? PTR_FLAGS_DOWN : 0)), (UINT16)x, (UINT16)y);
	// The wheel is four buttons in the message, as in VNC: a turn is a press.
	if (changed & buttons & 8)
		freerdp_input_send_mouse_event(input, PTR_FLAGS_WHEEL | 0x78, (UINT16)x, (UINT16)y);
	if (changed & buttons & 16)
		freerdp_input_send_mouse_event(input, PTR_FLAGS_WHEEL | PTR_FLAGS_WHEEL_NEGATIVE | 0x88, (UINT16)x, (UINT16)y);
	if (changed & buttons & 32)
		freerdp_input_send_mouse_event(input, PTR_FLAGS_HWHEEL | PTR_FLAGS_WHEEL_NEGATIVE | 0x88, (UINT16)x, (UINT16)y);
	if (changed & buttons & 64)
		freerdp_input_send_mouse_event(input, PTR_FLAGS_HWHEEL | 0x78, (UINT16)x, (UINT16)y);
	rdp.buttons = buttons;
}

static void rdp_key(int kind, bool down, uint32_t code)
{
	rdpInput *input = rdp.instance->context->input;
	if (kind == 's') {
		UINT16 flags = down ? KBD_FLAGS_DOWN : KBD_FLAGS_RELEASE;
		if (code & 0x100)
			flags |= KBD_FLAGS_EXTENDED;
		freerdp_input_send_keyboard_event(input, flags, (UINT8)code);
	} else if (kind == 'u') {
		UINT16 flags = down ? 0 : KBD_FLAGS_RELEASE;
		if (code > 0xffff) {
			code -= 0x10000;
			freerdp_input_send_unicode_keyboard_event(input, flags, (UINT16)(0xd800 | code >> 10));
			freerdp_input_send_unicode_keyboard_event(input, flags, (UINT16)(0xdc00 | (code & 0x3ff)));
		} else {
			freerdp_input_send_unicode_keyboard_event(input, flags, (UINT16)code);
		}
	}
}

static void rdp_visible(bool on) { gdi_send_suppress_output(rdp.instance->context->gdi, !on); }

static const char *rdp_failure(rdpContext *context)
{
	if (rdp.certificate_changed)
		return "certificate-changed";
	switch (freerdp_get_last_error(context)) {
	case FREERDP_ERROR_AUTHENTICATION_FAILED:
	case FREERDP_ERROR_CONNECT_LOGON_FAILURE:
	case FREERDP_ERROR_CONNECT_WRONG_PASSWORD:
		return rdp.credentials_missing ? "login-needed" : "login-failed";
	case FREERDP_ERROR_CONNECT_CANCELLED:
	case FREERDP_ERROR_CONNECT_NO_OR_MISSING_CREDENTIALS:
		return rdp.credentials_missing ? "login-needed" : "login-failed";
	case FREERDP_ERROR_CONNECT_PASSWORD_EXPIRED:
	case FREERDP_ERROR_CONNECT_PASSWORD_CERTAINLY_EXPIRED:
	case FREERDP_ERROR_CONNECT_PASSWORD_MUST_CHANGE:
		return "password-expired";
	case FREERDP_ERROR_CONNECT_ACCOUNT_DISABLED:
	case FREERDP_ERROR_CONNECT_ACCOUNT_LOCKED_OUT:
	case FREERDP_ERROR_CONNECT_ACCOUNT_EXPIRED:
	case FREERDP_ERROR_CONNECT_ACCOUNT_RESTRICTION:
	case FREERDP_ERROR_CONNECT_ACCESS_DENIED:
		return "account-refused";
	case FREERDP_ERROR_SECURITY_NEGO_CONNECT_FAILED: // only standard RDP security (rdp_set)
		return "security-unsupported";
	default:
		return rdp.credentials_missing ? "login-needed" : "protocol-failed";
	}
}

static bool rdp_set(rdpSettings *s)
{
	const char *user = nothing(config.username) ? NULL : config.username;
	const char *domain = nothing(config.domain) ? NULL : config.domain;
	const char *password = nothing(config.password) ? NULL : config.password;
	return freerdp_settings_set_string(s, FreeRDP_ServerHostname, config.host) &&
	       freerdp_settings_set_uint32(s, FreeRDP_ServerPort, (UINT32)config.port) &&
	       freerdp_settings_set_string(s, FreeRDP_Username, user) &&
	       freerdp_settings_set_string(s, FreeRDP_Domain, domain) &&
	       freerdp_settings_set_string(s, FreeRDP_Password, password) &&
	       freerdp_settings_set_bool(s, FreeRDP_AutoLogonEnabled, user && password) &&
	       freerdp_settings_set_uint32(s, FreeRDP_DesktopWidth, (UINT32)config.width) &&
	       freerdp_settings_set_uint32(s, FreeRDP_DesktopHeight, (UINT32)config.height) &&
	       freerdp_settings_set_uint32(s, FreeRDP_ColorDepth, 32) &&
	       freerdp_settings_set_uint32(s, FreeRDP_KeyboardLayout, 0x409) &&
	       freerdp_settings_set_bool(s, FreeRDP_UnicodeInput, TRUE) &&
	       // The certificate is rdp_certificate's to judge; FreeRDP keeps no file of them.
	       freerdp_settings_set_bool(s, FreeRDP_ExternalCertificateManagement, TRUE) &&
	       freerdp_settings_set_bool(s, FreeRDP_CertificateCallbackPreferPEM, TRUE) &&
	       // Standard RDP security shows no certificate, so the password would go to whoever answers.
	       freerdp_settings_set_bool(s, FreeRDP_RdpSecurity, FALSE) &&
	       // Old machines still ask for no more than TLS 1.0.
	       freerdp_settings_set_uint32(s, FreeRDP_TlsSecLevel, 1) &&
	       // NTLM only: Kerberos would look for a realm over DNS, which this process has no use for.
	       freerdp_settings_set_string(s, FreeRDP_AuthenticationPackageList, "!kerberos") &&
	       freerdp_settings_set_bool(s, FreeRDP_SoftwareGdi, TRUE) &&
	       freerdp_settings_set_bool(s, FreeRDP_SupportGraphicsPipeline, TRUE) &&
	       freerdp_settings_set_bool(s, FreeRDP_GfxH264, FALSE) &&
	       freerdp_settings_set_bool(s, FreeRDP_RemoteFxCodec, TRUE) &&
	       freerdp_settings_set_bool(s, FreeRDP_SynchronousDynamicChannels, TRUE) &&
	       freerdp_settings_set_bool(s, FreeRDP_NetworkAutoDetect, TRUE) &&
	       freerdp_settings_set_bool(s, FreeRDP_AutoReconnectionEnabled, FALSE) &&
	       // Nothing of this machine goes to the remote one, and nothing plays here.
	       freerdp_settings_set_bool(s, FreeRDP_AudioPlayback, FALSE) &&
	       freerdp_settings_set_bool(s, FreeRDP_AudioCapture, FALSE) &&
	       freerdp_settings_set_bool(s, FreeRDP_RedirectClipboard, FALSE) &&
	       freerdp_settings_set_bool(s, FreeRDP_DeviceRedirection, FALSE);
}

static void run_rdp(void)
{
	RDP_CLIENT_ENTRY_POINTS entry = { .Size = sizeof(RDP_CLIENT_ENTRY_POINTS_V1), .Version = RDP_CLIENT_INTERFACE_VERSION,
		.ContextSize = sizeof(rdpClientContext), .ClientNew = rdp_new };
	rdpContext *context = freerdp_client_context_new(&entry);
	if (!context)
		die("FreeRDP did not start");
	rdp.instance = context->instance;
	rdpTransportIo io = *freerdp_get_io_callbacks(context);
	io.TCPConnect = rdp_connect_socket;
	if (!freerdp_set_io_callbacks(context, &io) || !rdp_set(context->settings))
		die("FreeRDP refused its settings");
	if (!freerdp_connect(rdp.instance)) {
		const UINT32 error = freerdp_get_last_error(context);
		fprintf(stderr, "deskview: RDP did not connect: %s\n", freerdp_get_last_error_name(error));
		if (rdp.certificate_changed)
			send_message('H', rdp.certificate, strlen(rdp.certificate), NULL, 0);
		fail(rdp_failure(context));
	}
	rdpGdi *gdi = context->gdi;
	connected(gdi->width, gdi->height, freerdp_settings_get_bool(context->settings, FreeRDP_UnicodeInput), rdp.certificate);
	handler = (input_handler){ rdp_pointer, rdp_key, rdp_visible };
	HANDLE in = CreateFileDescriptorEvent(NULL, FALSE, FALSE, STDIN_FILENO, WINPR_FD_READ);
	if (!in)
		die("no event for stdin");
	while (!freerdp_shall_disconnect_context(context)) {
		HANDLE handles[MAXIMUM_WAIT_OBJECTS] = { in };
		DWORD n = freerdp_get_event_handles(context, handles + 1, MAXIMUM_WAIT_OBJECTS - 1);
		if (n == 0)
			break;
		if (WaitForMultipleObjects(n + 1, handles, FALSE, IDLE_MS) == WAIT_FAILED)
			break;
		if (WaitForSingleObject(in, 0) == WAIT_OBJECT_0)
			read_input();
		if (!freerdp_check_event_handles(context))
			break;
		pthread_mutex_lock(&rdp.lock);
		gdi = context->gdi;
		if (gdi)
			send_frame(gdi->primary_buffer, gdi->width, gdi->height, gdi->stride);
		pthread_mutex_unlock(&rdp.lock);
	}
	const UINT32 info = freerdp_error_info(rdp.instance);
	fprintf(stderr, "deskview: RDP ended: %s\n", freerdp_get_error_info_name(info));
	switch (info) {
	case ERRINFO_DISCONNECTED_BY_OTHER_CONNECTION:
		fail("taken-over");
	case ERRINFO_LOGOFF_BY_USER:
	case ERRINFO_RPC_INITIATED_LOGOFF:
	case ERRINFO_RPC_INITIATED_DISCONNECT:
	case ERRINFO_RPC_INITIATED_DISCONNECT_BY_USER:
		fail("signed-off");
	case ERRINFO_IDLE_TIMEOUT:
	case ERRINFO_LOGON_TIMEOUT:
		fail("remote-timeout");
	case ERRINFO_SERVER_INSUFFICIENT_PRIVILEGES:
	case ERRINFO_SERVER_DENIED_CONNECTION:
		fail("account-refused");
	default:
		fail("remote-closed");
	}
}

// ---------------------------------------------------------------- VNC

static struct {
	rfbClient *client;
	bool asked, no_login, unsupported;
	bool painted; // the update that comes in holds pixels
	int width, height;
} vnc;

static void vnc_log(const char *format, ...)
{
	char line[512];
	va_list ap;
	va_start(ap, format);
	vsnprintf(line, sizeof line, format, ap);
	va_end(ap);
	if (strcasestr(line, "unknown authentication scheme") || strcasestr(line, "unknown sub authentication") ||
	    strcasestr(line, "not support"))
		vnc.unsupported = true;
}

static char *vnc_password(rfbClient *client)
{
	(void)client;
	vnc.asked = true;
	if (nothing(config.password))
		vnc.no_login = true;
	// VNC's own password check reads 8 characters.
	return strdup(config.password ? config.password : "");
}

static rfbCredential *vnc_credential(rfbClient *client, int type)
{
	(void)client;
	rfbCredential *c = calloc(1, sizeof *c);
	if (!c || type != rfbCredentialTypeUser)
		return c; // an X.509 login with no authority: any certificate
	vnc.asked = true;
	if (nothing(config.username) || nothing(config.password))
		vnc.no_login = true;
	c->userCredential.username = strdup(config.username ? config.username : "");
	c->userCredential.password = strdup(config.password ? config.password : "");
	return c;
}

static rfbBool vnc_buffer(rfbClient *client)
{
	if (!size_ok(client->width, client->height))
		return FALSE;
	uint8_t *fresh = calloc((size_t)client->width * (size_t)client->height, 4);
	if (!fresh)
		return FALSE;
	free(client->frameBuffer);
	client->frameBuffer = fresh;
	vnc.width = client->width;
	vnc.height = client->height;
	view.dirty = false; // until its first pixels the buffer is black
	return TRUE;
}

static void vnc_pixels(rfbClient *client, int x, int y, int w, int h)
{
	(void)client, (void)x, (void)y, (void)w, (void)h;
	vnc.painted = true;
}

// vnc_updated ends an update. A server's first ones may hold no pixels, only what it can do.
static void vnc_updated(rfbClient *client)
{
	(void)client;
	view.dirty = view.dirty || vnc.painted;
	vnc.painted = false;
}

static void vnc_pointer(int x, int y, int buttons)
{
	if (!SendPointerEvent(vnc.client, x, y, buttons))
		fail("remote-closed");
}

static void vnc_key(int kind, bool down, uint32_t code)
{
	if (kind == 'k' && !SendKeyEvent(vnc.client, code, down))
		fail("remote-closed");
}

static void run_vnc(void)
{
	rfbClientLog = rfbClientErr = vnc_log;
	rfbClient *c = vnc.client = rfbGetClient(8, 3, 4);
	if (!c)
		die("libvncclient did not start");
	c->format.redShift = 16, c->format.greenShift = 8, c->format.blueShift = 0;
	c->GetPassword = vnc_password;
	c->GetCredential = vnc_credential;
	c->MallocFrameBuffer = vnc_buffer;
	c->GotFrameBufferUpdate = vnc_pixels;
	c->FinishedFrameBufferUpdate = vnc_updated;
	c->canHandleNewFBSize = TRUE;
	c->appData.shareDesktop = TRUE;
	c->appData.useRemoteCursor = FALSE; // the server draws the pointer into the picture
	c->appData.encodingsString = "tight zrle zlib hextile copyrect raw";
	c->appData.compressLevel = 4;
	c->appData.qualityLevel = 8;
	c->appData.enableJPEG = TRUE;
	c->readTimeout = 20;
	free(c->serverHost);
	c->serverHost = strdup(config.host);
	c->serverPort = config.port;
	// The socket is connected already, as one that a server opened to a listening viewer.
	c->listenSpecified = TRUE;
	c->sock = SOCKET_FD;
	if (!rfbInitClient(c, NULL, NULL)) {
		fail(vnc.unsupported ? "security-unsupported" : vnc.no_login ? "login-needed" : vnc.asked ? "login-failed" : "protocol-failed");
	}
	connected(vnc.width, vnc.height, true, "");
	handler = (input_handler){ vnc_pointer, vnc_key, NULL };
	for (;;) {
		// While a picture waits to be asked for, the server's next update waits too: that slows a
		// busy screen down to what is watched.
		const bool hold = view.dirty && !view.wanted;
		struct pollfd fds[2] = { { .fd = STDIN_FILENO, .events = POLLIN }, { .fd = hold ? -1 : c->sock, .events = POLLIN } };
		int n = c->buffered > 0 && !hold ? 1 : poll(fds, 2, IDLE_MS);
		if (n < 0 && errno != EINTR)
			die("poll: %s", strerror(errno));
		if (fds[0].revents)
			read_input();
		int ready = c->buffered > 0 || fds[1].revents ? 1 : WaitForMessage(c, 0);
		if (ready < 0)
			fail("remote-closed");
		if (ready > 0 && (!hold || n == 0) && !HandleRFBServerMessage(c))
			fail("remote-closed");
		send_frame(c->frameBuffer, vnc.width, vnc.height, (size_t)vnc.width * 4);
	}
}

int main(void)
{
	prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
	prctl(PR_SET_DUMPABLE, 0); // no core file, and no other process reads its memory
	setrlimit(RLIMIT_CORE, &(struct rlimit){ 0, 0 });
	signal(SIGPIPE, SIG_IGN);
	if (getpeername(SOCKET_FD, (struct sockaddr *)&first_peer, &first_peer_len) != 0)
		die("fd 3 is no connected socket");
	while (!config.protocol)
		read_input();
	if (nothing(config.host) || config.port < 1 || config.port > 65535 || !size_ok(config.width, config.height))
		die("the configuration is not complete");
	if (!strcmp(config.protocol, "rdp"))
		run_rdp();
	else if (!strcmp(config.protocol, "vnc"))
		run_vnc();
	else
		die("an unknown protocol");
	return 0;
}
