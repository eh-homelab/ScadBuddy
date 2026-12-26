# syntax=docker/dockerfile:1

# scadbuddy-fleet: the agent fleet chat's MCP server (spec 2026-11-25-agent-fleet-messaging-design
# §6.6). Built with the repo root as context:
#   docker build -f tools/go/fleet/Dockerfile .
# Published by .github/workflows/build-go-image.yml as ghcr.io/eh-homelab/scadbuddy-fleet.
# The golang tag is go.work's `toolchain`; tools/go/CLAUDE.md lists the pins that move together.
#
# The image also holds the remote desktops' program, scadbuddy-fleet-desktop, and its client deskview
# (tools/go/fleetdesktop, #11897), so that the deploy's one fleet pin moves both. A pod is meant to run
# one of the two programs, not both: the chat server needs none of deskview's libraries.
FROM --platform=$BUILDPLATFORM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY go.work* ./
COPY vendor/ vendor/
COPY tools/go/ tools/go/
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH GOFLAGS=-mod=vendor \
    go build -trimpath -ldflags="-s -w" -o /out/scadbuddy-fleet ./tools/go/fleet \
    && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH GOFLAGS=-mod=vendor \
    go build -trimpath -ldflags="-s -w" -o /out/scadbuddy-fleet-desktop ./tools/go/fleetdesktop/cmd/scadbuddy-fleet-desktop

# Ubuntu 24.04 for its FreeRDP 3, which Ubuntu keeps patched. The same base below: deskview runs on
# the libraries it was built against.
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391 AS deskview
RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev make pkg-config freerdp3-dev libvncserver-dev libturbojpeg0-dev
COPY tools/go/fleetdesktop/helper/ /src/
RUN make -C /src OUT=/out/deskview --always-make

FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
        libfreerdp3-3 libfreerdp-client3-3 libwinpr3-3 libvncclient1 libturbojpeg \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 10003 --user-group --no-create-home --shell /usr/sbin/nologin fleet
COPY --from=build /out/scadbuddy-fleet /out/scadbuddy-fleet-desktop /usr/local/bin/
COPY --from=deskview /out/deskview /usr/local/bin/deskview
# deskview starts, so every library it needs is here: with no socket, it says so and ends.
RUN ! deskview 3<&- 2>/tmp/said && grep -q 'fd 3 is no connected socket' /tmp/said && rm /tmp/said
# Not the Python API's uid (10001) nor core's (10002).
USER 10003
EXPOSE 8080 8085
ENTRYPOINT ["scadbuddy-fleet"]
