# deskview, the desktop client of scadbuddy-fleet-desktop. tools/go/fleet/Dockerfile builds it for
# the image; by hand it needs freerdp3-dev, libvncserver-dev and libturbojpeg0-dev.
PKGS = freerdp3 freerdp-client3 winpr3 libvncclient libturbojpeg
CFLAGS ?= -O2
OUT ?= deskview

$(OUT): deskview.c
	mkdir -p $(dir $(OUT))
	$(CC) -std=gnu11 -Wall -Wextra -Werror $(CFLAGS) -fstack-protector-strong -D_FORTIFY_SOURCE=2 -fPIE -pie \
		-Wl,-z,relro,-z,now $$(pkg-config --cflags $(PKGS) | sed 's/-I/-isystem /g') -o $@ $< $$(pkg-config --libs $(PKGS))
