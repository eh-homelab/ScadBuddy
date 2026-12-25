# syntax=docker/dockerfile:1

# ScadBuddy ships as ONE image. The design spec's verified facts (the
# customizer-schema JSON shape, the per-triangle material index in the 3MF
# Manifold emits) were all measured against `openscad/openscad:dev`, so the
# runtime is that exact image with a Python backend layered on — not a Python
# base with OpenSCAD installed beside it.
#
# Stage order is deliberate: `runtime` is LAST so a bare `docker build .`
# produces the shippable image. `test` sits before it and is reached with
# `--target test`; it is the same tree plus the dev dependency group, which is
# the only place `pytest -m requires_openscad` can run, since a real `openscad`
# binary only exists inside this image.
#
# The one exception is `--target agent`: the AI agent service, a separate
# Node image deployed as a sidecar container beside this one (see its stage).

# The library pins the `libraries` stage bakes in (#169), global so that stage and
# the `app` stage's catalogue check read one value. See that stage.
# Moving BOSL2_REF/BOSL2_COMMIT or baking in another library: update THIRD_PARTY_NOTICES.md.
ARG BOSL2_REF=v2.0.761
ARG BOSL2_COMMIT=f47030c41d88d0676bca73be1c6b7ba58564f9dd

# The Bambu Studio release `slicer-dist` downloads (#3821), global so the `slicer`
# stage's BAMBU_STUDIO_VERSION, which the worker checks the CLI against, is the same
# value. See `slicer-dist` for how to bump it. BAMBU_STUDIO_ASSET_ID is the same
# asset's id in the REST API, the fallback when the release URL fails (#5706); a bump
# changes it too.
ARG BAMBU_STUDIO_VERSION=02.09.02.65
ARG BAMBU_STUDIO_ASSET=BambuStudio_ubuntu24.04-v02.09.02.65-20261208142859.AppImage
ARG BAMBU_STUDIO_ASSET_ID=849596308
ARG BAMBU_STUDIO_SHA256_AMD64=7a94fed5e851157dd6ec18877a7657dd6d6407284c592736d3144555ed5bc04c

# ── uv ────────────────────────────────────────────────────────────────────────
# A FROM line, not `COPY --from=ghcr.io/astral-sh/uv:...`, so Dependabot's
# docker ecosystem sees the version and can bump it. The image is scratch-based
# and holds nothing but the two static binaries.
FROM ghcr.io/astral-sh/uv:0.14.0 AS uv

# ── base: OS packages, fonts, users ───────────────────────────────────────────
# Pinned to a dated nightly by tag AND index digest (amd64 + arm64), so the base
# cannot move under a build. OpenSCAD's only stable release (2021.01) has no
# Manifold backend, so a nightly it has to be. Bump deliberately: tag, digest and
# OPENSCAD_VERSION below together, after re-verifying §3 of the design spec.
FROM openscad/openscad:dev.2026-12-21@sha256:cefe05250dab26e8669984e044eae7bbd401dd89abafc60c4111a59d4b90f15e AS base

# DL3008 (pin apt versions) is disabled repo-wide in .hadolint.yaml: the base is
# a nightly on Debian trixie, so a pinned version here would break the
# build the first time trixie moves, which is the opposite of reproducibility.
#
# Fonts are runtime dependencies, not niceties — `text()` in a .scad silently
# falls back to a substitute face when the requested family is missing, so a
# keychain renders with the wrong glyph widths and the bounding box the
# acceptance test asserts moves. All four packages verified present on trixie
# (fonts-dejavu 2.37-8, fonts-noto-core 20201225-2, fonts-lobster 2.0-2.1,
# fonts-lobstertwo 2.0-2.1).
#
# `libpq5` is the Postgres client library the render queue's store talks through
# (backend/scadbuddy/render/pg_store.py, SCADBUDDY_DATABASE_URL). The runtime
# installs plain `psycopg`, which loads it from here, rather than psycopg's
# binary wheel with its own bundled libpq and OpenSSL, so their security fixes
# come with this layer's apt packages. It is loaded at import, so it is needed
# even when no database is configured.
#
# `git` is a runtime dependency too, not tooling: the models directory on the data
# volume IS a git repository (backend/scadbuddy/library/history.py), and every
# upload, edit, restore and delete is a commit in it. Without the binary the app
# still serves models, but the history API answers 503 and nothing is versioned.
# A build-time FLOOR is asserted below — deliberately a floor and not a pin like
# OPENSCAD_VERSION, for the opposite reason that one exists.
#
# TRAP, measured in this image: there is NO family called "Lobster". Debian's
# `fonts-lobster` ships /usr/share/fonts/opentype/lobster/lobster.otf, whose
# internal family name is "Lobster Two" (style "Bold Italic"), so `fc-list`
# reports exactly two script family names — "Lobster Two" and nothing else. A
# .scad asking for font="Lobster" gets a silent DejaVu substitution, which
# changes glyph widths and therefore the bounding box. Script text must ask for
# "Lobster Two".
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        fontconfig \
        fonts-dejavu \
        fonts-lobster \
        fonts-lobstertwo \
        fonts-noto-core \
        git \
        git-lfs \
        libpq5 \
        python3 \
        python3-venv \
        tini \
    && rm -rf /var/lib/apt/lists/*

COPY --from=uv /uv /uvx /usr/local/bin/

# Non-root, with a real writable HOME. OpenSCAD and fontconfig both want one:
# fontconfig writes its cache under $HOME/.cache when the system cache misses,
# and a read-only HOME turns that into a per-render warning storm.
RUN groupadd --gid 10001 scadbuddy \
    && useradd --uid 10001 --gid 10001 --create-home --home-dir /home/scadbuddy --shell /usr/sbin/nologin scadbuddy \
    && install -d -o scadbuddy -g scadbuddy /data /app

# Build the system font cache as root so the runtime user never has to, and so
# `fc-list` (the font dropdown in the customizer) answers immediately.
RUN fc-cache --force --system-only

# ── api-spec: the OpenAPI spec the clients are typed against ──────────────────
# backend/openapi.json and both schema.d.ts files are not committed (#492). The
# spec is exported here, off `base`, with the backend's own interpreter and
# locked dependencies, and the `frontend` and `agent-build` stages copy it in to
# generate their clients (their `pnpm gen:api` reads SCADBUDDY_OPENAPI_JSON).
# That is why `uv` and `base` sit above the Node stages: a stage can only copy
# from one defined before it.
FROM base AS api-spec

ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_PYTHON_INSTALL_DIR=/opt/uv-python \
    UV_LINK_MODE=copy

WORKDIR /src/backend
COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

# The venv's python, not `uv run`: that would sync the dev group too.
COPY backend/ ./
RUN uv sync --frozen --no-dev \
    && /opt/venv/bin/python -m scadbuddy.tools.export_openapi /src/openapi.json \
    && /opt/venv/bin/python -m scadbuddy.tools.export_openapi --storefront /src/storefront-openapi.json

# ── the Gooey pages, a program for the browser (#11784) ───────────────────────
# `tools/go/gooeypages` as WebAssembly, and the runner of the Go release that built it, for
# the frontend stage below. frontend/scripts/gen-gooey.mjs has the same command. The golang
# tag is go.work's `toolchain`; tools/go/CLAUDE.md lists the pins that move together.
FROM --platform=$BUILDPLATFORM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS gooey-pages
WORKDIR /src
COPY go.work* ./
COPY vendor/ vendor/
COPY tools/go/ tools/go/
RUN mkdir /out \
    && GOOS=js GOARCH=wasm GOFLAGS=-mod=vendor go build -trimpath -buildvcs=false -ldflags="-s -w" \
      -o /out/pages.wasm ./tools/go/gooeypages/cmd/gooeypages \
    && cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" /out/

# ── frontend bundle ───────────────────────────────────────────────────────────
# Built here rather than copied from the host so a stale local `frontend/dist`
# can never reach the image (.dockerignore drops it from the context too).
# Node MAJORS here are LTS-only, and that is a constraint rather than a
# preference. Odd-numbered releases (25, 27, ...) never become LTS, and they do
# not ship corepack -- which the next line depends on. Installing it from npm
# does not rescue them either: corepack 0.36 declares
# `node: ^22.22.2 || ^24.15.0 || >=26.0.0`, so npm refuses node 25 outright.
# Dependabot bumped this 24 -> 25 in #55 and broke every build on main; that is
# now excluded in .github/dependabot.yml. Move it deliberately, to the next
# EVEN major, together with ci.yml's `node-version` (they must not diverge --
# a mismatch passes the frontend job and fails only in the image).
FROM node:24-bookworm-slim AS frontend

WORKDIR /src/frontend

# corepack reads the `packageManager` field in package.json, so the pnpm
# version is pinned by the frontend's own lockfile rather than by this file.
RUN corepack enable

# Manifest + lockfile + workspace config first: `pnpm install` is the expensive
# layer and only these can invalidate it.
#
# pnpm-workspace.yaml is NOT optional and is easy to leave out. pnpm 10+ refuses
# to silently skip a dependency's build scripts — it hard-errors with
# ERR_PNPM_IGNORED_BUILDS — and the approvals live in that file
# (`allowBuilds: {esbuild, msw}`), not in package.json. Copying only the
# manifest and lockfile produced an install that worked in the `frontend` CI job
# (whole tree checked out) and failed only here, which is the worst shape for
# this class of bug. Verified on CI run 35820566117.
# frontend/patches holds the dependency patches pnpm-workspace.yaml names
# (patchedDependencies); the frozen install fails without them.
COPY frontend/package.json frontend/pnpm-lock.yaml frontend/pnpm-workspace.yaml ./
COPY frontend/patches ./patches
RUN pnpm install --frozen-lockfile

# After the install, so an API change does not re-download node_modules. The storefront
# edge's spec types the public page (src/storefront/api/schema.d.ts, #5282).
COPY --from=api-spec /src/openapi.json /src/storefront-openapi.json /src/
COPY --from=gooey-pages /out/ /src/gooey-pages/
ENV SCADBUDDY_OPENAPI_JSON=/src/openapi.json \
    SCADBUDDY_STOREFRONT_OPENAPI_JSON=/src/storefront-openapi.json \
    SCADBUDDY_GOOEY_PAGES=/src/gooey-pages

COPY frontend/ ./
# gen-api.mjs imports the request-body defaults it shares with the agent (#6660).
COPY scripts/gen-api-request-defaults.mjs /src/scripts/
# The browser's `service.version` (tracing spec 2026-10-01 §3): the same label the
# runtime stage gets. Declared here, after the copy, so a new version reruns only this
# build step. build-image.yml passes it; ci.yml's builds keep the default.
ARG SCADBUDDY_VERSION=dev
RUN VITE_SCADBUDDY_VERSION="${SCADBUDDY_VERSION}" pnpm build

# ── agent: the AI sidecar (#261) ──────────────────────────────────────────────
# A SEPARATE image, reached with `--target agent` and deployed as a second
# container in the ScadBuddy pod — the sidecar layout the AI design spec picks
# in §4.1 (docs/superpowers/specs/2026-09-27-ai-integration-design.md): one
# process per container, no supervisor under tini, independent restarts. It
# shares nothing with the OpenSCAD stages except the exported spec (`api-spec`),
# and it sits above `app` so `runtime` stays the last stage and a bare
# `docker build .` still produces the backend image.
#
# Same Node major as the `frontend` stage and ci.yml, for the same reasons
# (see the comment on that stage); move all three together.
FROM node:24-bookworm-slim AS agent-build

WORKDIR /src/agent
RUN corepack enable

# agent/pnpm-workspace.yaml holds `allowBuilds` (msw, a test dependency, has an
# install script that is declined there); without it the frozen install fails
# with ERR_PNPM_IGNORED_BUILDS, so copy it with the lockfile, as the frontend
# stage does. agent/patches holds the dependency patches pnpm-workspace.yaml names
# (patchedDependencies, #3294); the frozen install fails without them.
COPY agent/package.json agent/pnpm-lock.yaml agent/pnpm-workspace.yaml ./
COPY agent/patches ./patches
RUN pnpm install --frozen-lockfile

COPY --from=api-spec /src/openapi.json /src/openapi.json
ENV SCADBUDDY_OPENAPI_JSON=/src/openapi.json

COPY agent/ ./
# gen-api.mjs imports the request-body defaults it shares with the frontend (#6660).
COPY scripts/gen-api-request-defaults.mjs /src/scripts/
# ScadBuddy's own plugin's skills and subagents (#896): agent/plugins/scadbuddy
# links to them, and `pnpm build` copies the authoring skill into dist/docs for
# `scadbuddy://docs/authoring` (#252, agent/src/tools/guide.ts).
COPY plugins/scadbuddy/skills /src/plugins/scadbuddy/skills
COPY plugins/scadbuddy/agents /src/plugins/scadbuddy/agents
RUN pnpm build
# COPY keeps a symlink as a link, which would dangle in the agent stage:
# replace the links with the files (agent/src/harness/ownPlugin.ts), readable
# by the agent's non-root user whatever modes the build context had.
RUN cp -rL plugins/scadbuddy /tmp/own-plugin \
    && rm -r plugins/scadbuddy \
    && mv /tmp/own-plugin plugins/scadbuddy \
    && chmod -R a+rX plugins/scadbuddy \
    && test -z "$(find plugins -type l)" \
    && test -f plugins/scadbuddy/skills/customize/SKILL.md

# Production dependencies only, installed from the same lockfile in a stage of
# their own so the shipped node_modules carries no eslint/vitest/typescript.
FROM node:24-bookworm-slim AS agent-deps

WORKDIR /src/agent
RUN corepack enable
COPY agent/package.json agent/pnpm-lock.yaml agent/pnpm-workspace.yaml ./
COPY agent/patches ./patches
RUN pnpm install --frozen-lockfile --prod

FROM node:24-bookworm-slim AS agent

# tini for the same reason as the backend image: the Agent SDK spawns the
# Claude Code binary as a child process per query, and node as PID 1 does not
# reap orphans. git (and ca-certificates for its https) fetches plugin
# packages at their pinned commit (#297, agent/src/plugins/packages/git.ts).
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Numeric uid 10001, the same as the backend image, so one pod
# securityContext covers both containers. The state directory is the only
# writable tree the service needs (agent/src/harness/options.ts
# DEFAULT_STATE_DIR): `claude/` is CLAUDE_CONFIG_DIR, `work/` the scratch cwd.
# Mount an emptyDir (or the data volume) there and the root filesystem can be
# read-only (spec §4.4).
RUN groupadd --gid 10001 scadbuddy \
    && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /var/lib/scadbuddy-agent --shell /usr/sbin/nologin scadbuddy \
    && install -d -o 10001 -g 10001 /var/lib/scadbuddy-agent /var/lib/scadbuddy-agent/claude /var/lib/scadbuddy-agent/work

WORKDIR /app/agent
COPY --from=agent-deps /src/agent/node_modules ./node_modules

COPY --from=agent-build /src/agent/package.json ./
COPY --from=agent-build /src/agent/dist ./dist
# ScadBuddy's own plugin (agent/plugins/scadbuddy, harness/ownPlugin.ts).
COPY --from=agent-build /src/agent/plugins ./plugins

# The Agent SDK "runs the Claude Code binary"
# (https://code.claude.com/docs/en/agent-sdk/overview), a per-platform optional
# dependency. agent/package.json pins the SDK exactly and the lockfile pins each
# platform's binary by integrity hash, so the version is not repeated here
# (#1540; it was a CLAUDE_CODE_VERSION ARG, edited by hand on every SDK bump).
# This fails the build when no binary installed for the platform being built,
# or its own `--version` differs from the `claudeCodeVersion` the SDK declares.
# It runs against the node_modules that ship.
RUN node dist/check-cli-version.js
ENV NODE_ENV=production \
    HOME=/var/lib/scadbuddy-agent \
    CLAUDE_CONFIG_DIR=/var/lib/scadbuddy-agent/claude

# Build provenance for the trace resource (service.version, scadbuddy.revision;
# agent/src/telemetry/setup.ts), passed by build-image.yml like the runtime
# image's.
ARG SCADBUDDY_REVISION=unknown
ARG SCADBUDDY_VERSION=dev
ENV SCADBUDDY_REVISION=${SCADBUDDY_REVISION} \
    SCADBUDDY_VERSION=${SCADBUDDY_VERSION}

USER 10001:10001
EXPOSE 8081

ENTRYPOINT ["/usr/bin/tini", "--"]
# --import loads OpenTelemetry before the app (agent/src/telemetry.ts, #988):
# the ESM loader hook must be registered before node:http is imported.
CMD ["node", "--import", "./dist/telemetry.js", "dist/main.js"]

# No curl in this image; node's fetch is the probe. Exec form, like the
# backend's, so the exit status is the signal.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:8081/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# ── sandbox: a session's Bash and PowerShell, and their egress proxy (#5864) ───
# One image, two roles (agent/src/sandbox/main.ts): SCADBUDDY_SANDBOX_ROLE=exec is a
# session's sandbox pod, which the agent worker creates in its own namespace with no
# secret, no service-account token and no DNS (agent/src/sandbox/pods.ts); `egress` is the
# sandbox pods' CONNECT proxy, which checks each target as WebFetch does and refuses
# private addresses (agent/src/sandbox/egressProxy.ts). Only Node's built-ins run here:
# the sandbox files and http/egress.ts, compiled in `agent-build`, and no node_modules.
#
# PowerShell is Microsoft's release tarball, pinned by version, sha256 and REST asset id
# (the fallback when the release URL fails, #5706; release-asset-pins.sh checks it weekly).
# amd64 only: no CI job builds arm64. Bump the three ARGs together.
FROM node:24-bookworm-slim AS sandbox

ARG POWERSHELL_VERSION=7.6.9
ARG POWERSHELL_SHA256_AMD64=1da6d6d6035d651f20e70ddee7c4c15ac6ab8b9fb40ee92240d91263f28a884b
ARG POWERSHELL_ASSET_AMD64=675638183

# What a command is likely to need: a shell's tools, git and curl (through the proxy),
# python3, jq, and PowerShell's own libraries (libicu, libssl).
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       tini bash ca-certificates curl git jq less procps python3 python3-venv unzip xz-utils zip \
       libicu72 libssl3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /tmp/pwsh
# The single quotes are PowerShell's: `$PSVersionTable` is its variable, not the shell's.
# hadolint ignore=SC2016
RUN { curl --fail --silent --show-error --location --retry 3 --retry-all-errors \
        --output pwsh.tar.gz \
        "https://github.com/PowerShell/PowerShell/releases/download/v${POWERSHELL_VERSION}/powershell-${POWERSHELL_VERSION}-linux-x64.tar.gz" \
      || curl --fail --silent --show-error --location --retry 3 --retry-all-errors \
        --header "Accept: application/octet-stream" --output pwsh.tar.gz \
        "https://api.github.com/repos/PowerShell/PowerShell/releases/assets/${POWERSHELL_ASSET_AMD64}"; } \
    && printf '%s  pwsh.tar.gz\n' "$POWERSHELL_SHA256_AMD64" > pwsh.sha256 \
    && sha256sum --check --strict pwsh.sha256 \
    && mkdir -p /opt/microsoft/powershell/7 \
    && tar -xzf pwsh.tar.gz -C /opt/microsoft/powershell/7 \
    && chmod 0755 /opt/microsoft/powershell/7/pwsh \
    && ln -s /opt/microsoft/powershell/7/pwsh /usr/local/bin/pwsh \
    && rm -rf /tmp/pwsh \
    && HOME=/tmp POWERSHELL_TELEMETRY_OPTOUT=1 pwsh -NoLogo -NoProfile -NonInteractive -Command '$PSVersionTable.PSVersion.ToString()'

# uid 10001 like every ScadBuddy image. /work (the session's files) and /tmp are the pod's
# emptyDirs; the root filesystem is read-only.
RUN groupadd --gid 10001 sandbox \
    && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /tmp/home --shell /bin/bash sandbox \
    && install -d -o 10001 -g 10001 /work

WORKDIR /app
COPY --from=agent-build /src/agent/dist/sandbox ./dist/sandbox
COPY --from=agent-build /src/agent/dist/http/egress.js /src/agent/dist/http/origins.js ./dist/http/
# ESM: dist/*.js are modules, as agent/package.json's "type" says.
RUN printf '{"type":"module"}\n' > package.json

ENV NODE_ENV=production \
    SCADBUDDY_SANDBOX_WORK=/work \
    SCADBUDDY_SANDBOX_HOME=/tmp/home \
    POWERSHELL_TELEMETRY_OPTOUT=1 \
    DOTNET_CLI_TELEMETRY_OPTOUT=1

ARG SCADBUDDY_REVISION=unknown
ARG SCADBUDDY_VERSION=dev
ENV SCADBUDDY_REVISION=${SCADBUDDY_REVISION} \
    SCADBUDDY_VERSION=${SCADBUDDY_VERSION}

USER 10001:10001
EXPOSE 8090 3128
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/sandbox/main.js"]

# ── playwright-mcp: the agent's browser, one context per MCP session (#7027) ───
# Microsoft's @playwright/mcp image, with our server (workers/playwright-mcp/server.mjs)
# in place of its cli.js: each MCP session's context takes its user agent, viewport and
# locale from the X-ScadBuddy-Browser header. The base image has Chromium
# (/ms-playwright) and the CLI, but no index.js, so the package is installed here at
# the same version. The tag, its digest and package.json's `@playwright/mcp` move
# together: the check below fails the build when the base image's /app/package.json
# version is not the installed package's, or its Chromium is not the installed
# playwright-core's revision. Dependabot's docker update moves this FROM alone, so that
# check fails its PR on purpose: whoever finishes the PR bumps
# workers/playwright-mcp/package.json's `@playwright/mcp` to the same version and
# regenerates its package-lock.json (`npm install --package-lock-only --ignore-scripts`)
# in the same PR. Same args as the CLI's Deployment (parseArgs in options.mjs);
# options.test.mjs is copied so CI runs it in the image.
# DL3026: Microsoft publishes this image on mcr.microsoft.com, not Docker Hub or GHCR;
# it is pinned here by digest, and CI's hosted runners pull it directly.
# hadolint ignore=DL3026
FROM mcr.microsoft.com/playwright/mcp:v0.0.88@sha256:e2b408bd18452f9fcdbdda0d00c8377c430aaa6525cdc647e06557e4ec240fd3 AS playwright-mcp

# Root while installing, so node (1000) cannot change the server's files.
USER 0
WORKDIR /opt/scadbuddy-playwright-mcp
COPY workers/playwright-mcp/package.json workers/playwright-mcp/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force \
    && node -e " \
      const fs = require('fs'); \
      const base = require('/app/package.json').version; \
      const ours = require('@playwright/mcp/package.json').version; \
      if (base !== ours) throw new Error('base image @playwright/mcp ' + base + ' != installed ' + ours); \
      const browsers = require(require.resolve('playwright-core/package.json').replace('package.json', 'browsers.json')).browsers; \
      const dir = '/ms-playwright/chromium-' + browsers.find((b) => b.name === 'chromium').revision; \
      if (!fs.existsSync(dir)) throw new Error(dir + ' is not in the base image'); \
      console.log('@playwright/mcp ' + ours + ', ' + dir); \
    "
COPY workers/playwright-mcp/options.mjs workers/playwright-mcp/server.mjs workers/playwright-mcp/options.test.mjs workers/playwright-mcp/browser-vectors.json ./

ARG SCADBUDDY_REVISION=unknown
ARG SCADBUDDY_VERSION=dev
ENV SCADBUDDY_REVISION=${SCADBUDDY_REVISION} \
    SCADBUDDY_VERSION=${SCADBUDDY_VERSION}

# The base image's user `node`, by number so runAsNonRoot can check it.
USER 1000:1000
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "node", "/opt/scadbuddy-playwright-mcp/server.mjs"]

# ── agent-durable: ScadBuddy's Python agent parts (spec 2026-10-13 §14.4) ─────
# Its Deployment of its own, trusted like `agent` (#1030). The Python turn is retired
# (plan 2026-10-13 Step 8.1): the process serves /healthz and runs no worker until a
# Python workload exists; the codec, secrets and gate ports stay tested. Plain psycopg
# against apt's libpq5, as the backend image does, so libpq fixes arrive with the OS.
FROM python:3.14-slim-bookworm AS agent-durable

# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini libpq5 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=uv /uv /usr/local/bin/
# The stdlib's bytecode (#4161). The python image ships none, and the worker (user
# 10001) cannot write it, so every start compiled what it imported (~0.6 s). A
# checked-hash .pyc names its source's hash, not its mtime, and every file and
# directory this writes gets a fixed mtime: the layer is the same on each rebuild of
# the same base (#4140). The stdlib's path is the interpreter's own, so a new Python
# minor compiles its own tree rather than nothing.
RUN stdlib="$(python -c 'import sysconfig; print(sysconfig.get_path("stdlib"))')" \
    && python -m compileall -q -j 0 --invalidation-mode checked-hash "$stdlib" \
    && find "$stdlib" \( -type d -o -name '*.pyc' \) -exec touch -h -d @0 {} +

RUN groupadd --gid 10001 scadbuddy \
    && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /srv/agent --shell /usr/sbin/nologin scadbuddy \
    && install -d -o 10001 -g 10001 /srv/agent

WORKDIR /app/agent-durable
ENV UV_PROJECT_ENVIRONMENT=/app/agent-durable/.venv \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never
COPY agent-durable/pyproject.toml agent-durable/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY agent-durable/src ./src
# src/'s bytecode, checked-hash for the reason the stdlib's is (#4161): uv compiles the
# venv's packages (UV_COMPILE_BYTECODE), not the project installed from src/.
RUN uv sync --frozen --no-dev \
    && .venv/bin/python -m compileall -q -j 0 --invalidation-mode checked-hash src \
    && find src \( -type d -o -name '*.pyc' \) -exec touch -h -d @0 {} +

# Fails the build when a module the worker imports at start has no .pyc beside it
# (#4316 review): a move of the stdlib, of src/, or of the compile steps above would
# otherwise bring the per-start compile back unnoticed. `-B`, so it writes none itself.
# It imports the entry point, `python -m scadbuddy_durable`'s module, whose server runs
# only under `__name__ == "__main__"`: everything it imports is checked, nothing starts.
RUN .venv/bin/python -B - <<'CHECK'
import importlib.util, os, sys
import scadbuddy_durable.__main__
missing = sorted(
    m.__file__ for m in list(sys.modules.values())
    if (getattr(m, "__file__", None) or "").endswith(".py")
    and not os.path.exists(importlib.util.cache_from_source(m.__file__))
)
if missing:
    sys.exit(f"ERROR: {len(missing)} start-up modules ship no .pyc, e.g. {missing[:5]}")
CHECK

ARG SCADBUDDY_REVISION=unknown
ARG SCADBUDDY_VERSION=dev
ENV PATH=/app/agent-durable/.venv/bin:$PATH \
    HOME=/srv/agent \
    SCADBUDDY_REVISION=${SCADBUDDY_REVISION} \
    SCADBUDDY_VERSION=${SCADBUDDY_VERSION}

USER 10001:10001
EXPOSE 8082
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["python", "-m", "scadbuddy_durable"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8082/healthz', timeout=4).status == 200 else 1)"]

# ── slicer-build / slicer: the `slicer` queue's worker (#3821) ────────────────
# The Rust worker (workers/rust/bins/scadbuddy-slicer) and the Bambu Studio CLI it
# runs, published as ghcr.io/eh-homelab/scadbuddy-slicer (spec 2026-10-16 §7). No
# volume, no credentials: its whole configuration is its environment (README.md,
# "Slicer worker").
#
# The build image is the toolchain workers/rust/rust-toolchain.toml pins (1.100.1);
# bump the two together, tag and digest. The Temporal Core SDK's build runs protoc,
# and imports protobuf's well-known types (google/protobuf/field_mask.proto …), which
# Debian ships in libprotobuf-dev, not protobuf-compiler: without it temporalio-protos'
# build script fails with "google/protobuf/field_mask.proto: File not found".
#
# The dependencies build in a layer of their own (#4059): cargo-chef writes a recipe
# (the manifests and Cargo.lock, with no source code), `cargo chef cook` builds the
# dependencies from it, and only then is the source copied. A change to the crates'
# own code keeps the recipe, so the cook layer comes from the cache and only the
# workspace crates compile. A change to a Cargo.toml or Cargo.lock cooks again.
# build-image.yml keeps these layers in a GHCR registry cache at mode=max.
FROM rust:1.100.1-bookworm@sha256:e8e9a26557403bec5a37ba8b0c3f57ec0992f984ade7dee820071ab418a86b85 AS slicer-chef

# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends protobuf-compiler libprotobuf-dev \
    && rm -rf /var/lib/apt/lists/*
# Pinned exactly; bump it deliberately.
RUN cargo install cargo-chef --locked --version 0.1.78
WORKDIR /src

FROM slicer-chef AS slicer-plan
COPY workers/rust /src
RUN cargo chef prepare --recipe-path recipe.json

FROM slicer-chef AS slicer-build
COPY --from=slicer-plan /src/recipe.json recipe.json
RUN cargo chef cook --release --locked -p scadbuddy-slicer --recipe-path recipe.json
COPY workers/rust /src
RUN cargo build --release --locked -p scadbuddy-slicer

# ── slicer-dist: Bambu Studio itself, downloaded and checked once ─────────────
# The CLI the slicer worker runs, and the BBL profiles the API builds a slice's preset
# files from (#3822, backend/scadbuddy/slicing/profiles.py). A stage of its own so the
# app and test images take the profiles without compiling the worker. It runs
# nothing it extracts, so any base would do; it shares `slicer`'s base, tag and
# digest, so the two cannot drift apart.
#
# Bambu Studio is pinned by version and the AppImage's sha256, bumped
# deliberately as OPENSCAD_VERSION is: change BAMBU_STUDIO_VERSION, the release
# asset's name, its REST API asset id (BAMBU_STUDIO_ASSET_ID, from
# `gh api repos/bambulab/BambuStudio/releases/tags/v<version>`, the fallback's URL,
# #5706) and the sha256 (the global ARGs at the top) together, and re-measure
# what backend/scadbuddy/slicing/profiles.py says of the profiles. The weekly
# `.github/workflows/bambu-studio-bump.yml` (`.github/scripts/bambu-studio-bump.sh`)
# opens that PR when a newer stable release exists (#8325), taking the sha256 from the
# `digest` GitHub lists for the asset, or from a download when there is none. For
# v02.09.02.62 the digest equals `curl -sL <asset URL> | sha256sum` (measured
# 2026-11-27). The AppImage was named `BambuStudio_ubuntu24.04-…` up to v02.08.02.61,
# `BambuStudio_ubu24-…` from v02.09.01.70 to v02.09.02.62, and
# `BambuStudio_ubuntu24.04-…` again at v02.09.02.65.
# Upstream publishes no arm64 AppImage, so this stage always takes the amd64 one,
# whatever TARGETARCH is: the profiles are JSON and serve every app image, and only
# `slicer`, which runs the CLI, refuses another architecture.
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391 AS slicer-dist

ARG BAMBU_STUDIO_VERSION
ARG BAMBU_STUDIO_ASSET
ARG BAMBU_STUDIO_ASSET_ID
ARG BAMBU_STUDIO_SHA256_AMD64

# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl squashfs-tools \
    && rm -rf /var/lib/apt/lists/*

# Extracted, never run: the AppImage is an x86-64 ELF runtime followed by a squashfs
# image, which starts where the ELF's section header table ends (e_shoff at byte 40 plus
# e_shnum at 60 times e_shentsize at 58, little-endian, ELF64 only: EI_CLASS, byte 4, is
# checked to be 2), so unsquashfs reads it on any
# build host, where `--appimage-extract` would have to execute the runtime. AppRun
# sets LD_LIBRARY_PATH to the bundled bin/ and LC_ALL=C, then execs
# bin/bambu-studio. `profiles` is the vendor profile tree (profiles/BBL/),
# linked where the worker's contract names it. VERSION is what a native slice's
# preset key carries (backend/scadbuddy/slicing/presets.py `native_preset_key`).
#
# The chmod: v02.09.02.62's squashfs stores its directories as 0700, so without it the
# slicer's user (10001) cannot reach bin/ (`--help` exits 126, CI run 46054526262), and the
# copies made from them for the API would keep that mode. Measured 2026-11-27 with
# `unsquashfs` of that AppImage (#8325).
#
# /opt/slicer-profiles is what the API reads (settings.slicer_profiles_dir): the
# vendor file BBL.json beside the machine, process and filament presets, laid out
# as resources/profiles/ is, without the tree's cover images and bed models; and
# the English HMS tables, resources/hms/hms_en_<printer type>.json, in hms/ (#9457).
WORKDIR /opt
RUN { curl --fail --silent --show-error --location --retry 3 --retry-all-errors \
           --output bambu-studio.AppImage \
           "https://github.com/bambulab/BambuStudio/releases/download/v${BAMBU_STUDIO_VERSION}/${BAMBU_STUDIO_ASSET}" \
         || curl --fail --silent --show-error --location --retry 3 --retry-all-errors \
           --header "Accept: application/octet-stream" --output bambu-studio.AppImage \
           "https://api.github.com/repos/bambulab/BambuStudio/releases/assets/${BAMBU_STUDIO_ASSET_ID}"; } \
    && printf '%s  bambu-studio.AppImage\n' "$BAMBU_STUDIO_SHA256_AMD64" > bambu-studio.sha256 \
    && sha256sum --check --strict bambu-studio.sha256 \
    && le() { od -An -t "u$2" -j "$1" -N "$2" --endian=little bambu-studio.AppImage; } \
    && { [ $(( $(le 4 1) )) -eq 2 ] \
         || { echo "ERROR: the AppImage runtime is not a 64-bit ELF; re-measure the squashfs offset." >&2; exit 1; }; } \
    && offset=$(( $(le 40 8) + $(le 60 2) * $(le 58 2) )) \
    && unsquashfs -quiet -no-progress -offset "$offset" -dest bambu-studio bambu-studio.AppImage \
    && chmod -R a+rX,go-w bambu-studio \
    && ln -s resources/profiles bambu-studio/profiles \
    && test -d bambu-studio/profiles/BBL \
    && rm bambu-studio.AppImage bambu-studio.sha256 \
    && printf '%s\n' "$BAMBU_STUDIO_VERSION" > bambu-studio/VERSION \
    && mkdir -p slicer-profiles/BBL \
    && cp bambu-studio/resources/profiles/BBL.json bambu-studio/VERSION slicer-profiles/ \
    && cp -r bambu-studio/resources/profiles/BBL/machine bambu-studio/resources/profiles/BBL/process \
         bambu-studio/resources/profiles/BBL/filament slicer-profiles/BBL/ \
    && mkdir -p slicer-profiles/hms \
    && cp bambu-studio/resources/hms/hms_en_*.json slicer-profiles/hms/

# ── slicer: the worker image ───────────────────────────────────────────────────
# Ubuntu 24.04, not debian:bookworm-slim: the AppImage is Bambu Studio's
# ubuntu24.04 build and needs GLIBC_2.38 and GLIBCXX_3.4.32, which bookworm
# (glibc 2.36) lacks: `ldd /opt/bambu-studio/bin/bambu-studio` there reports
# "version `GLIBC_2.38' not found" (measured 2026-10-17 on bookworm-slim). Pinned
# by tag and index digest, as `base` is, so the glibc the CLI was checked
# against cannot move under a build. The worker built on bookworm (glibc 2.36)
# runs on 24.04's 2.39.
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391 AS slicer

ARG TARGETARCH
ARG BAMBU_STUDIO_VERSION

# `slicer-dist` holds the amd64 CLI only: upstream publishes no other AppImage.
RUN [ "$TARGETARCH" = amd64 ] \
    || { echo "ERROR: Bambu Studio publishes no AppImage for '${TARGETARCH}'." >&2; exit 1; }

# The CLI's runtime libraries. The AppImage bundles only ffmpeg's (in bin/, which
# AppRun puts on LD_LIBRARY_PATH); the rest are the binary's NEEDED entries
# (`readelf -d bin/bambu-studio`). Of the starting list (libgl1 libglu1-mesa
# libgtk-3-0t64 libwebkit2gtk-4.1-0 libgstreamer1.0-0
# libgstreamer-plugins-base1.0-0 libegl1 libosmesa6), these six leave
# `LD_LIBRARY_PATH=/opt/bambu-studio/bin ldd /opt/bambu-studio/bin/bambu-studio
# | grep 'not found'` empty and slice a MakerWorld 3MF headless. The headless CLI
# draws no plate thumbnail (its GLFW is Wayland-only); it copies the input's (#6170).
# libegl1 is load-bearing although ldd does not name it:
# with libEGL.so* removed the CLI exits 127. Dropped: libglu1-mesa (nothing
# names libGLU) and libosmesa6 (the binary only dlopens libOSMesa, and the same
# slice with libOSMesa.so* removed still wrote plate_1.png, the copied one). Measured 2026-10-17
# on this base. For v02.09.02.62 the ldd check is still empty with these six, and
# `--help` runs headless (measured 2026-11-27 on this base, no slice run, #8325).
# tini reaps what a killed slice leaves behind, as in `runtime`.
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
         ca-certificates curl tini \
         libgl1 libgtk-3-0t64 libwebkit2gtk-4.1-0 libgstreamer1.0-0 \
         libgstreamer-plugins-base1.0-0 libegl1 \
    && rm -rf /var/lib/apt/lists/*

COPY --from=slicer-dist /opt/bambu-studio /opt/bambu-studio
COPY --from=slicer-build /src/target/release/scadbuddy-slicer /usr/local/bin/

# --help runs headless (no DISPLAY, no xvfb: the CLI path starts no GUI). HOME is
# /tmp so whatever the CLI writes under ~ lands in the one writable directory,
# which a read-only root filesystem with an emptyDir /tmp keeps working.
ENV BAMBU_STUDIO_VERSION=${BAMBU_STUDIO_VERSION} \
    HOME=/tmp
RUN scadbuddy-slicer --check-cli

RUN groupadd --gid 10001 slicer \
    && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /tmp --shell /usr/sbin/nologin slicer

ARG SCADBUDDY_REVISION=unknown
ARG SCADBUDDY_VERSION=dev
ENV SCADBUDDY_REVISION=${SCADBUDDY_REVISION} \
    SCADBUDDY_VERSION=${SCADBUDDY_VERSION}

WORKDIR /tmp
# Numeric, as the other stages: Kubernetes' runAsNonRoot cannot check a name (DL3066).
USER 10001:10001
# /healthz and /metrics (sb-temporal, METRICS_PORT).
EXPOSE 9090
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["scadbuddy-slicer"]

# ── profile-fetch: the 3DFP profile-fetch worker and browser service (#6625, #6780)
# One image, two Deployments (README.md, "Profile-fetch worker"). Its default command,
# `xvfb-run -a python -m scadbuddy.profile_fetch.browser`, is the browser service: a
# headed Chromium under Xvfb on 3dfilamentprofiles.com (plan
# 2026-11-18-profile-fetch-worker.md, Decisions 4 to 6), with the 3DFP login from the
# pod's env and no route to Temporal or the API. The worker's Deployment runs
# `python -m scadbuddy.profile_fetch`: the Temporal worker, which holds the CRUD
# credential, runs no browser and drives the service over its RPC (#6780). Neither holds
# a database secret or database client config. Published as
# ghcr.io/eh-homelab/scadbuddy-profile-fetch. The browser runs untrusted web content, so
# the image carries nothing else.
#
# `profile-fetch-venv` builds the venv with the backend's dependencies: the
# `profile-fetch` group (Playwright, pinned exactly) and not the dev group. It needs git,
# for the git-pinned temporal-agent-harness, which the runtime does not.
# `profile-fetch-deps` adds scadbuddy without the editable install (`--no-editable`), so
# the venv alone holds it and no source tree is copied on. `profile-fetch` is the image;
# `profile-fetch-test` adds the dev group and backend/tests, for ci.yml's
# `profile-fetch-image` job, and is never published.
# The base is python:3.12, the backend's `requires-python`, by tag and index digest
# (Docker Hub through the buildx mirror; Dependabot moves it).
FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS profile-fetch-venv

# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
COPY --from=uv /uv /usr/local/bin/
ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never
WORKDIR /app/backend
COPY backend/pyproject.toml backend/uv.lock ./
# Without psycopg: the worker has no database (#5295), so no database client library
# ships in its image. Every psycopg package in uv.lock is named; uv skips a name that
# the resolution does not install (psycopg-binary is the dev group's).
RUN uv sync --frozen --no-dev --group profile-fetch --no-install-project \
    --no-install-package psycopg --no-install-package psycopg-binary --no-install-package psycopg-pool
# Playwright and what it needs, by hash, for the browser install below. This file changes
# only when one of those packages does, not with every change of uv.lock.
RUN uv export --frozen --only-group profile-fetch --no-emit-project --no-header \
    --output-file /opt/playwright.txt > /dev/null

# scadbuddy itself in the venv, and a copy of only its own files: `profile-fetch` takes
# those in a small layer of their own.
FROM profile-fetch-venv AS profile-fetch-deps
COPY backend/scadbuddy ./scadbuddy
RUN uv sync --frozen --no-dev --group profile-fetch --no-editable \
    --no-install-package psycopg --no-install-package psycopg-binary --no-install-package psycopg-pool \
    && mkdir /opt/project \
    && cp -a /opt/venv/lib/python3.12/site-packages/scadbuddy \
        /opt/venv/lib/python3.12/site-packages/scadbuddy-*.dist-info /opt/project/

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS profile-fetch

ARG TARGETARCH
# Playwright publishes Chromium for amd64 and arm64, but no CI job builds arm64 and the
# image has only been measured on amd64.
RUN [ "$TARGETARCH" = amd64 ] \
    || { echo "ERROR: the profile-fetch image is built for amd64 only, not '${TARGETARCH}'." >&2; exit 1; }

# xvfb and xauth for `xvfb-run` (headed Chromium, Decision 5), tini to reap what a
# crashed browser leaves behind, as in the other stages. libatomic1 because the Node
# driver bundled with Playwright 1.65 links it, and `playwright install` runs that driver
# before `--with-deps` installs anything (measured on PR #7117's profile-fetch build:
# "libatomic.so.1: cannot open shared object file", exit 127).
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tini xvfb xauth libatomic1 \
    && rm -rf /var/lib/apt/lists/*

# The layers go from the least to the most often changed: Chromium, the Python packages,
# then scadbuddy. A node pulls and unpacks every layer after the first changed one, and
# with the code before Chromium each backend change moved 584 of the image's 708 MB
# (compressed, sha-60b325f against sha-afdf7b2 on GHCR, 2026-12-23).
#
# The browsers in a fixed, root-owned, world-readable directory, not under a user's
# cache: uid 10001 reads them, and a read-only root file system cannot change them.
# Playwright's own installer, at the version the lockfile pins: `chromium` is the FULL
# build (the worker runs it headed, and the env test wraps its binary with
# --renderer-cmd-prefix, build Decision 60) plus the headless shell the other driver
# tests launch; `--with-deps` apt-installs the OS libraries and fonts it needs. The
# installer runs from a venv of its own, which the layer does not keep; the check below
# fails when the worker's Playwright looks for another Chromium.
ENV PATH=/opt/venv/bin:$PATH \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1
COPY --from=profile-fetch-venv /opt/playwright.txt /opt/playwright.txt
RUN python -m venv /tmp/playwright \
    && /tmp/playwright/bin/pip install --no-cache-dir --require-hashes -r /opt/playwright.txt \
    && /tmp/playwright/bin/playwright install --with-deps chromium \
    && rm -rf /tmp/playwright /var/lib/apt/lists/* \
    && chmod -R a+rX /ms-playwright

COPY --from=profile-fetch-venv /opt/venv /opt/venv
COPY --from=profile-fetch-deps /opt/project /opt/venv/lib/python3.12/site-packages

# Fails the build when a psycopg package is installed, when the worker's or the browser
# service's start imports Postgres code (#5295: neither has a database), when the browser
# service's start imports the Temporal SDK (#6780: it has no route to Temporal), or when
# Playwright's full Chromium is not where the driver looks. `-B`, so it writes no bytecode.
RUN python -B - <<'CHECK'
import importlib.util, os, sys
for name in ("psycopg", "psycopg_binary", "psycopg_pool", "psycopg_c"):
    if importlib.util.find_spec(name) is not None:
        sys.exit(f"ERROR: {name} is installed in the profile-fetch image")
import scadbuddy.profile_fetch.browser
if any(m.split(".")[0] in ("psycopg", "temporalio") for m in sys.modules):
    sys.exit("ERROR: importing scadbuddy.profile_fetch.browser imported psycopg or temporalio")
import scadbuddy.profile_fetch.worker
if any(m == "psycopg" or m.startswith("psycopg.") for m in sys.modules):
    sys.exit("ERROR: importing scadbuddy.profile_fetch.worker imported psycopg")
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    path = p.chromium.executable_path
if not os.access(path, os.X_OK) or "headless_shell" in path:
    sys.exit(f"ERROR: Playwright's full Chromium is not installed at {path}")
CHECK

RUN groupadd --gid 10001 profilefetch \
    && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /tmp --shell /usr/sbin/nologin profilefetch

ARG SCADBUDDY_REVISION=unknown
ARG SCADBUDDY_VERSION=dev
# HOME is /tmp, as the slicer's: Chromium writes under ~, and a read-only root file
# system with an emptyDir /tmp keeps that working. The browser's profile goes under
# SCADBUDDY_PROFILE_FETCH_WORK_DIR (default /tmp).
ENV HOME=/tmp \
    SCADBUDDY_REVISION=${SCADBUDDY_REVISION} \
    SCADBUDDY_VERSION=${SCADBUDDY_VERSION}

WORKDIR /tmp
# Numeric, as the other stages: Kubernetes' runAsNonRoot cannot check a name (DL3066).
USER 10001:10001
# The worker's /healthz (`profile_fetch.settings.HEALTH_PORT`), and the
# browser service's RPC and /healthz (`profile_fetch.remote.BROWSER_PORT`).
EXPOSE 9090 8091
# Decision 4's `tini -- xvfb-run -a python -m …`, with xvfb-run in the command, so a
# one-off `docker run <image> python …` needs no display. The default is the browser
# service; the worker's Deployment sets `args: [python, -m, scadbuddy.profile_fetch]`,
# which keeps `tini` as the entrypoint.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["xvfb-run", "-a", "python", "-m", "scadbuddy.profile_fetch.browser"]

# ── profile-fetch-test: the driver tests in the profile-fetch image ───────────
# Never published. ci.yml's `profile-fetch-image` job runs
# tests/profile_fetch/test_site.py here with `--network none` and
# SCADBUDDY_TEST_CHROMIUM_REQUIRED=1, so the image's own Chromium, OS libraries and
# Xvfb are what the driver tests drive. The venv gains the dev group (pytest; and
# psycopg with its binary wheel, which tests/conftest.py imports and the published
# stage leaves out).
FROM profile-fetch-deps AS profile-fetch-test-deps
RUN uv sync --frozen --group profile-fetch --no-editable

FROM profile-fetch AS profile-fetch-test
COPY --from=profile-fetch-test-deps /opt/venv /opt/venv
WORKDIR /app/backend
COPY backend/pyproject.toml ./
COPY backend/tests ./tests
# The test run writes its cache and temporary files under /tmp.
ENV PYTEST_ADDOPTS="-p no:cacheprovider"
CMD ["xvfb-run", "-a", "python", "-m", "pytest", "tests/profile_fetch/test_site.py"]

# ── cups: the label print server ──────────────────────────────────────────────
# CUPS with the Zebra ZPL driver, for the network label printer (deploy/cups/README.md).
# Debian's own packages: `cups` holds the `rastertolabel` filter, `cups-common` the
# `sample.drv` that makes the "Zebra ZPL Label Printer" PPD, and `cups-filters` (with its
# core drivers) the PDF and image to raster filters (`dpkg -S` in debian 13.7, 2026-11-25).
# start.sh declares one queue per label size from CUPS_QUEUES and runs cupsd in the
# foreground, without root.
# /var/lib/cups may be a volume (deploy/cups/README.md, "State").
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS cups

# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends cups cups-filters ghostscript libpam-pwdfile openssl tini \
    && rm -rf /var/lib/apt/lists/* \
    && test -x /usr/lib/cups/filter/rastertolabel \
    && test -f /usr/share/cups/drv/sample.drv \
    && test -f /usr/lib/x86_64-linux-gnu/security/pam_pwdfile.so

RUN groupadd --gid 10001 cups \
    && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /tmp --shell /usr/sbin/nologin cups \
    && rm -f /etc/cups/printers.conf /etc/cups/ppd/* \
    && mkdir -p /usr/local/share/scadbuddy-cups \
    && cp -a /etc/cups /usr/local/share/scadbuddy-cups/server-root \
    && rm -f /usr/local/share/scadbuddy-cups/server-root/cupsd.conf /usr/local/share/scadbuddy-cups/server-root/cups-files.conf \
    && printf 'User cups\nGroup cups\nSystemGroup cups\nServerRoot /var/lib/cups/etc\nRequestRoot /var/lib/cups/spool\nCacheDir /var/lib/cups/cache\nErrorLog stderr\nAccessLog stderr\nPageLog stderr\n' > /etc/cups/cups-files.conf \
    && mkdir -p /run/cups /var/log/cups /var/lib/cups \
    && chown -R 10001:10001 /run/cups /var/log/cups /var/lib/cups \
    && printf 'auth required pam_pwdfile.so pwdfile=/var/lib/cups/etc/admin.passwd\naccount required pam_permit.so\n' > /etc/pam.d/cups
# The admin login (cupsd.conf): cupsd runs without root, so PAM checks the password
# against a file start.sh writes from CUPS_ADMIN_PASSWORD_FILE, not against /etc/shadow.
# The configuration (cupsd.conf, cups-files.conf) stays in /etc/cups, the image's or
# mounted over it. The state (queues, PPDs, jobs) lives in subdirectories of
# /var/lib/cups that start.sh creates, so a volume there (its root owned by root, as a
# PVC's is) still gives cupsd directories it owns and may chmod.
COPY deploy/cups/cupsd.conf /etc/cups/cupsd.conf
COPY deploy/cups/start.sh /usr/local/bin/cups-start
COPY --chmod=0755 deploy/cups/zebra /usr/lib/cups/backend/zebra

ARG SCADBUDDY_REVISION=unknown
ARG SCADBUDDY_VERSION=dev
ENV SCADBUDDY_REVISION=${SCADBUDDY_REVISION} \
    SCADBUDDY_VERSION=${SCADBUDDY_VERSION}

WORKDIR /tmp
USER 10001:10001
EXPOSE 8631
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/cups-start"]

# ── mediamtx: the pinned MediaMTX release binary ──────────────────────────────
# Printer camera recording (#7328, docs/features/printer-cameras.md). One place for the
# version and the per-arch digests: the camera images and the `test` stage copy the
# binary from here. The official image (bluenviron/mediamtx:1.21.4) is one layer with no
# shell and no curl (measured 2026-11-24, camera spec §2), and MediaMTX's hooks run curl; so
# the camera stages take the static release binary instead. The digests are the release's own checksums.sha256
# (https://github.com/bluenviron/mediamtx/releases/tag/v1.21.4), equal to `sha256sum` of
# each tarball on 2026-11-23, and the same pins as tests/camera/conftest.py
# `MEDIAMTX_VERSION` and `MEDIAMTX_SHA256`. Move the three ARGs and those two together,
# and re-measure the MediaMTX facts in the camera spec §2
# (docs/superpowers/specs/2026-11-23-printer-camera-recording-design.md).
FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS mediamtx

ARG TARGETARCH
ARG MEDIAMTX_VERSION=v1.21.4
ARG MEDIAMTX_SHA256_AMD64=be0c05d9c8af8338116977e7f1c3fcb409fbf882075e5ab075cf8baad76a59d2
ARG MEDIAMTX_SHA256_ARM64=47784081da54c0608ea4dc359f5cfb19880209434769c532b3ed3a67ea99c29d
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
RUN case "$TARGETARCH" in \
      amd64) sha="$MEDIAMTX_SHA256_AMD64" ;; \
      arm64) sha="$MEDIAMTX_SHA256_ARM64" ;; \
      *) echo "ERROR: no pinned MediaMTX for '${TARGETARCH}'." >&2; exit 1 ;; \
    esac \
    && curl --fail --silent --show-error --location --retry 3 --retry-all-errors \
         --output /tmp/mediamtx.tar.gz \
         "https://github.com/bluenviron/mediamtx/releases/download/${MEDIAMTX_VERSION}/mediamtx_${MEDIAMTX_VERSION}_linux_${TARGETARCH}.tar.gz" \
    && printf '%s  /tmp/mediamtx.tar.gz\n' "$sha" > /tmp/mediamtx.sha256 \
    && sha256sum --check --strict /tmp/mediamtx.sha256 \
    && tar -xzf /tmp/mediamtx.tar.gz -C /usr/local/bin mediamtx \
    && rm -f /tmp/mediamtx.tar.gz /tmp/mediamtx.sha256 \
    && test "$(mediamtx --version)" = "$MEDIAMTX_VERSION"

# ── camera-relay, camera-recorder, camera-edge: printer camera recording and live view (#7328, #7330) ──
# Three images, one per process (README.md, "Printer cameras (#7328)"). Each pod
# runs two containers of its image: MediaMTX (`args: [mediamtx, /etc/mediamtx/mediamtx.yml]`)
# and the controller (the default command). The controller drives MediaMTX's control API
# on 127.0.0.1:9997, and MediaMTX's hooks run curl against the controller's hook server on
# 127.0.0.1:9091, so both share the pod's network. The recorder's two containers also
# share /segments. No process holds a database secret or client (#5295).
#
# `camera-deps` builds the venv as `profile-fetch-deps` does: no dev group, no editable
# install, and no psycopg package. It needs git for the git-pinned
# temporal-agent-harness. `camera` is the common runtime.
FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS camera-deps

# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
COPY --from=uv /uv /usr/local/bin/
ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never
WORKDIR /app/backend
COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project \
    --no-install-package psycopg --no-install-package psycopg-binary --no-install-package psycopg-pool
COPY backend/scadbuddy ./scadbuddy
RUN uv sync --frozen --no-dev --no-editable \
    --no-install-package psycopg --no-install-package psycopg-binary --no-install-package psycopg-pool

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS camera

# CI builds and publishes amd64 only. Nothing here is arch-specific beyond the `mediamtx`
# stage's per-arch pin, so arm64 builds too (both targets built and run on an arm64 host,
# 2026-11-24, `docker build --target camera-relay` and `--target camera-recorder`).
# curl for MediaMTX's hook commands, tini to reap them, as in the other stages.
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl tini \
    && rm -rf /var/lib/apt/lists/* \
    && curl --version

COPY --from=camera-deps /opt/venv /opt/venv
COPY --from=mediamtx /usr/local/bin/mediamtx /usr/local/bin/mediamtx
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

# Fails the build when a psycopg package is installed, or when any camera process's start
# imports Postgres code (#5295: none has a database). `-B`, so it writes no bytecode.
RUN python -B - <<'CHECK'
import importlib.util, sys
for name in ("psycopg", "psycopg_binary", "psycopg_pool", "psycopg_c"):
    if importlib.util.find_spec(name) is not None:
        sys.exit(f"ERROR: {name} is installed in the camera image")
import scadbuddy.camera.relay, scadbuddy.camera.recorder, scadbuddy.camera.edge
if any(m == "psycopg" or m.startswith("psycopg.") for m in sys.modules):
    sys.exit("ERROR: importing scadbuddy.camera.relay, .recorder or .edge imported psycopg")
CHECK

RUN groupadd --gid 10001 camera \
    && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /tmp --shell /usr/sbin/nologin camera

ARG SCADBUDDY_REVISION=unknown
ARG SCADBUDDY_VERSION=dev
ENV HOME=/tmp \
    SCADBUDDY_REVISION=${SCADBUDDY_REVISION} \
    SCADBUDDY_VERSION=${SCADBUDDY_VERSION}

WORKDIR /tmp
# Numeric, as the other stages: Kubernetes' runAsNonRoot cannot check a name (DL3066).
USER 10001:10001
ENTRYPOINT ["/usr/bin/tini", "--"]

FROM camera AS camera-relay
COPY deploy/camera/mediamtx-relay.yml /etc/mediamtx/mediamtx.yml
# MediaMTX's RTSP for the recorders; the controller's /healthz
# (`camera.process.HEALTH_PORT`).
EXPOSE 8554 9090
CMD ["python", "-m", "scadbuddy.camera.relay"]

FROM camera AS camera-recorder
COPY deploy/camera/mediamtx-recorder.yml /etc/mediamtx/mediamtx.yml
# MediaMTX names segment files in local time, and the recorder reads them as UTC: it
# refuses any other TZ (`RecorderSettings.check_environment`). Both containers of the pod
# run this image, so both get it.
ENV TZ=UTC
# ffmpeg for the activities `camera_export` (#10490, `camera/export.py`): a print video's
# segments remuxed with `-c copy` into one MP4, and `camera_timelapse` (#7331,
# `camera/timelapse.py`): frames decoded and encoded with libx264. It runs here, not in a
# worker image of its own, because only the recorders hold the camera bucket's keys (spec
# D10) and already serve the `camera` queue. The relay image does not get it; the edge
# image gets its own, for MJPEG.
USER root
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -hide_banner -version
USER 10001:10001
# The controller's /healthz (`camera.process.HEALTH_PORT`).
EXPOSE 9090
CMD ["python", "-m", "scadbuddy.camera.recorder"]

# The edge's MJPEG server (`tools/go/camera-mjpeg`, #10736), built as core's Dockerfile
# builds core. The golang tag is go.work's `toolchain`; tools/go/CLAUDE.md lists the pins
# that move together.
FROM --platform=$BUILDPLATFORM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS camera-mjpeg-build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY go.work* ./
COPY vendor/ vendor/
COPY tools/go/ tools/go/
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH GOFLAGS=-mod=vendor \
    go build -trimpath -ldflags="-s -w" -o /out/scadbuddy-camera-mjpeg ./tools/go/camera-mjpeg/cmd/scadbuddy-camera-mjpeg

FROM camera AS camera-edge
COPY deploy/camera/mediamtx-edge.yml /etc/mediamtx/mediamtx.yml
# ffmpeg for the MJPEG server: one process per watched printer decodes the edge's RTSP and
# writes JPEGs (#10736). Debian's package, as the recorder's; it adds about 171 MB
# (compressed) to the image: the recorder's ffmpeg layer at tag `main`, read from GHCR's
# manifest 2026-12-19.
USER root
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -hide_banner -version
USER 10001:10001
COPY --from=camera-mjpeg-build /out/scadbuddy-camera-mjpeg /usr/local/bin/scadbuddy-camera-mjpeg
# MediaMTX's LL-HLS and WebRTC (WHEP) for the API, WebRTC's ICE over UDP; the MJPEG server
# for core (`scadbuddy-camera-mjpeg`, its own container in the pod); the controller's
# /healthz (`camera.process.HEALTH_PORT`).
EXPOSE 8888 8889 8890 8189/udp 9090
CMD ["python", "-m", "scadbuddy.camera.edge"]

# ── openscad-lsp: the editor's language server ────────────────────────────────
# Completion, hover and go-to-definition in the source editor (#95), bridged to
# the browser by backend/scadbuddy/library/lsp.py. Upstream publishes prebuilt
# linux-gnu binaries for both architectures build-image.yml targets, so nothing
# is compiled here. The checksums are pinned in this file rather than read off
# the release, so a replaced asset fails the build instead of shipping; bump all
# five ARGs together. The two asset ids are each tarball's id in the REST API, the
# fallback when the release URL fails (#5706). The build calls that API with no token,
# and an anonymous caller gets 60 requests an hour per IP
# (https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api);
# hosted runners share IPs, so in a broad outage the fallback itself can answer 403. A
# 403 there does not mean the asset id is wrong: the weekly `release-asset-pins` job
# (link-check.yml) checks the ids.
#
# Its own stage, off `base`, so xz-utils (to unpack the .tar.xz) never reaches
# the runtime, and so `--version` below runs against the same glibc the runtime
# has — a binary linked against a newer one fails HERE, not on the first editor.
FROM base AS openscad-lsp

ARG TARGETARCH
ARG OPENSCAD_LSP_VERSION=2.0.1
ARG OPENSCAD_LSP_SHA256_AMD64=e51b7f84180d93a65387d3bbd00bb47ea1953af27d637c3698800f1b671005ea
ARG OPENSCAD_LSP_SHA256_ARM64=6e5f572bbbd193a5a1b7f538b4fea0ef5f082a9cafb3f8e978dd86905e3bfb9d
ARG OPENSCAD_LSP_ASSET_AMD64=258706878
ARG OPENSCAD_LSP_ASSET_ARM64=258706865

# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends xz-utils \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /tmp/openscad-lsp
# The checksum goes through a file, not `echo | sha256sum`, for the same DL4006
# reason the version checks further down avoid pipes.
RUN case "$TARGETARCH" in \
      amd64) triple=x86_64-unknown-linux-gnu; sha="$OPENSCAD_LSP_SHA256_AMD64" \
             asset="$OPENSCAD_LSP_ASSET_AMD64" ;; \
      arm64) triple=aarch64-unknown-linux-gnu; sha="$OPENSCAD_LSP_SHA256_ARM64" \
             asset="$OPENSCAD_LSP_ASSET_ARM64" ;; \
      *) echo "ERROR: openscad-lsp publishes no build for '${TARGETARCH}'." >&2; exit 1 ;; \
    esac \
    && { curl --fail --silent --show-error --location --retry 3 --retry-all-errors \
           --output openscad-lsp.tar.xz \
           "https://github.com/Leathong/openscad-LSP/releases/download/v${OPENSCAD_LSP_VERSION}/openscad-lsp-${triple}.tar.xz" \
         || curl --fail --silent --show-error --location --retry 3 --retry-all-errors \
           --header "Accept: application/octet-stream" --output openscad-lsp.tar.xz \
           "https://api.github.com/repos/Leathong/openscad-LSP/releases/assets/${asset}"; } \
    && printf '%s  openscad-lsp.tar.xz\n' "$sha" > openscad-lsp.sha256 \
    && sha256sum --check --strict openscad-lsp.sha256 \
    && tar -xJf openscad-lsp.tar.xz --strip-components=1 \
    && install -p -m 0755 openscad-lsp /usr/local/bin/openscad-lsp \
    && openscad-lsp --version

# ── libraries: the catalogue's common libraries, baked in (#169) ──────────────
# A fresh install renders a BOSL2 model offline: at boot the backend copies each
# checkout here onto the volume if it is not there yet
# (backend/scadbuddy/library/library_seed.py). Laid out as the volume lays out
# checkouts, `<name>/<commit>/<name>/`, without `.git`.
#
# The ref is the curated catalogue's (CURATED in
# backend/scadbuddy/library/libraries.py; the `app` stage fails the build when
# they differ), and the commit it resolves to is pinned here the way
# OPENSCAD_VERSION is: a tag moved upstream fails the build rather than shipping a
# different tree under the same commit's name. Bump the pair together with the
# catalogue's ref.
#
# Only BOSL2, by size: its checkout is ~12 MB. dotSCAD (~17 MB) and NopSCADlib
# (~44 MB) are left to be cloned when pinned; Round-Anything's ~8 MB is almost all
# a demo STL; MCAD already ships in the base image
# (/usr/local/share/openscad/libraries) and its catalogue ref is a branch, which
# would fail this check on every upstream commit. Each seeded library costs its
# size twice: once in the image, once on each volume.
#
# The stage lays out the image's /app as the `app` stage's one linked copy writes it
# (#4140): `app/libraries/` and `app/THIRD_PARTY_NOTICES.md`, under /opt/seed. That
# copy carries /opt/seed/app's owner and mode onto /app: scadbuddy, 0755, set by
# this stage's chown and chmod and checked in the app stage. Every mtime is set to
# the pinned commit's time, so a re-run of this stage (a cold cache) produces the
# same files, and the same layer, as the last.
FROM base AS libraries

ARG BOSL2_REF
ARG BOSL2_COMMIT

WORKDIR /opt/seed/app/libraries
RUN git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$BOSL2_REF" \
        https://github.com/BelfrySCAD/BOSL2.git "BOSL2/${BOSL2_COMMIT}/BOSL2" \
    && actual="$(git -C "BOSL2/${BOSL2_COMMIT}/BOSL2" rev-parse HEAD)" \
    && if [ "$actual" != "$BOSL2_COMMIT" ]; then \
         echo "ERROR: BOSL2 '${BOSL2_REF}' now resolves to '${actual}', this build pins '${BOSL2_COMMIT}'." >&2; \
         echo "       Check what moved the tag upstream, then bump BOSL2_COMMIT." >&2; \
         exit 1; \
       fi \
    && committed="$(git -C "BOSL2/${BOSL2_COMMIT}/BOSL2" log -1 --format=%ct)" \
    && echo "$committed" > /opt/bosl2-committed \
    && rm -rf "BOSL2/${BOSL2_COMMIT}/BOSL2/.git" \
    && chown scadbuddy:scadbuddy /opt/seed/app \
    && chmod 0755 /opt/seed/app \
    && find /opt/seed -exec touch -h -d "@${committed}" {} +
# After the clone (#4160), so an edit to the notices re-clones nothing. Adding it moves
# /opt/seed/app's mtime, so both are set back to the pinned commit's time, read from
# the file the clone left outside /opt/seed (only /opt/seed is copied on).
COPY THIRD_PARTY_NOTICES.md /opt/seed/app/THIRD_PARTY_NOTICES.md
RUN touch -h -d "@$(cat /opt/bosl2-committed)" /opt/seed/app /opt/seed/app/THIRD_PARTY_NOTICES.md

# ── app: dependencies, backend, models, frontend bundle ───────────────────────
FROM base AS app

# `--version` goes to STDERR, not stdout — `$(openscad --version)` captures an
# empty string, which is how a version check silently passes against nothing.
#
# The assertion is deliberate and it is meant to break the build. Every
# structural fact the render pipeline depends on (the .param schema fields, the
# basematerials + per-triangle `p1` index, the `displaycolor` alpha quirk) was
# measured against one nightly. The base is pinned by digest, so this should
# never fire; it stays as the check that the tag, digest and version agree. When
# bumping the base, re-verify §3 of the design spec against the new build and
# change the FROM line and the default below in the same commit.
ARG OPENSCAD_VERSION=2026.12.21
# Written to a file rather than piped into sed: every `run:`-style pipe here
# trips hadolint's DL4006, and `SHELL -o pipefail` for one command is a worse
# trade than a temp file.
RUN openscad --version > /tmp/openscad-version 2>&1 \
    && actual="$(sed -n 's/^OpenSCAD version //p' /tmp/openscad-version)" \
    && rm -f /tmp/openscad-version \
    && if [ "$actual" != "$OPENSCAD_VERSION" ]; then \
         echo "ERROR: base image carries OpenSCAD '${actual}', this build declares '${OPENSCAD_VERSION}'." >&2; \
         echo "       Re-verify the render pipeline against the new build, then bump OPENSCAD_VERSION." >&2; \
         exit 1; \
       fi
ENV OPENSCAD_VERSION=${OPENSCAD_VERSION}

# git, unlike OpenSCAD, is asserted as a MINIMUM and not pinned to an exact
# build. The OpenSCAD assertion exists because every structural fact the render
# pipeline depends on was MEASURED against one nightly, so any drift has to
# break the build. Nothing here was measured off a git build: `history.py`
# depends on three dated, documented CLI contracts, and a floor is what actually
# states them — while a pin would break this image on every ordinary trixie git
# bump, which is noise rather than signal.
#
#   2.9     core.hooksPath          (hooks disabled on every invocation)
#   2.28    --initial-branch        (`init.defaultBranch` lives in the global
#                                    config this module refuses to read)
#   2.35.2  safe.directory as PROTECTED command-line scope — the one that makes
#           a PVC whose ownership does not match uid 10001 usable at all
#   2.37    http.curloptResolve     (libraries.py holds a library clone to the
#                                    addresses it vetted; older git ignores the
#                                    key and would resolve the host again)
#   2.43    show-ref --exists       (GitRepo.empty: the asset sweep tells an
#                                    empty history from one git cannot read)
#
# No pipes, for the same reason the OpenSCAD check above uses a temp file: every
# pipe in a RUN trips hadolint's DL4006, and `SHELL -o pipefail` for one command
# is the worse trade. `sort -V` reads and writes files here instead.
ARG MIN_GIT_VERSION=2.43
# The models repository's meshes (#7314): without it every mesh commit and export fails.
RUN git lfs version
RUN git --version > /tmp/git-version \
    && actual="$(sed -n 's/^git version //p' /tmp/git-version)" \
    && actual="${actual%% *}" \
    && printf '%s\n%s\n' "$MIN_GIT_VERSION" "$actual" > /tmp/git-versions \
    && sort -V /tmp/git-versions > /tmp/git-sorted \
    && lowest="$(sed -n 1p /tmp/git-sorted)" \
    && rm -f /tmp/git-version /tmp/git-versions /tmp/git-sorted \
    && if [ "$lowest" != "$MIN_GIT_VERSION" ]; then \
         echo "ERROR: base image carries git '${actual}'; history.py, libraries.py and gitrepo.py need >= ${MIN_GIT_VERSION}." >&2; \
         echo "       See the version floors listed above this check." >&2; \
         exit 1; \
       fi

# UV_LINK_MODE=copy: the cache and the venv are on different layers, so uv's
# default hardlink strategy warns on every package.
# UV_PYTHON_INSTALL_DIR is set because UV_PYTHON_DOWNLOADS is left at its
# default (`automatic`) on purpose: trixie ships Python 3.13 and the backend
# targets 3.12, so if its `requires-python` excludes 3.13, uv fetches a
# matching interpreter rather than failing the build. Pointing the install dir
# at a fixed path keeps whatever it fetched inside the image.
# UV_CACHE_DIR is pinned outside $HOME on purpose. uv defaults it to
# ~/.cache/uv; the lockfile sync below runs as root, so that cache would be
# created root-owned under the runtime user's HOME, and the first `uv run` as
# uid 10001 then dies with "failed to open file ... Permission denied" — a failure that
# only appears when something invokes uv at RUNTIME, i.e. in the test stage,
# never in a plain image build.
ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_PYTHON_INSTALL_DIR=/opt/uv-python \
    UV_CACHE_DIR=/opt/uv-cache \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    PATH=/opt/venv/bin:$PATH

# The venv, the cache and /app's own files are owned by scadbuddy as they are
# written, never by a recursive chown afterwards: changing a file's owner copies it into
# a new layer, so a `chown -R` below `COPY backend/` re-shipped the whole venv
# (~249 MB compressed) on every commit even though its own layer was cached.
RUN install -d -o scadbuddy -g scadbuddy /app/backend
WORKDIR /app/backend

# Lockfile layer: dependencies resolve from pyproject.toml + uv.lock alone, so
# editing backend source does not re-download the dependency tree. This one
# sync runs as root so the interpreter uv fetches into UV_PYTHON_INSTALL_DIR
# stays root-owned; the chown is in the same RUN, over files this layer itself
# created, so it adds nothing to the layer.
COPY --chown=scadbuddy:scadbuddy backend/pyproject.toml backend/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project \
    && chown -R scadbuddy:scadbuddy /opt/venv /opt/uv-cache

USER scadbuddy
COPY --chown=scadbuddy:scadbuddy backend/ ./
RUN uv sync --frozen --no-dev

# The seed catalogue and the bundle the backend serves. Models live in the
# image (read-only, versioned with the repo); user uploads live on the PVC
# under SCADBUDDY_DATA_DIR.
COPY --chown=scadbuddy:scadbuddy models/ /app/models/
COPY --chown=scadbuddy:scadbuddy --from=frontend /src/frontend/dist /app/frontend/dist

# Last of the app layers but the slicer profiles below, after the dependency sync:
# bumping the openscad-lsp ARGs then rebuilds these two copies and nothing above them.
# Root-owned (a COPY without --chown is, whatever the USER), outside /app; `test` and
# `runtime` both inherit them from here.
#
# `--link` (#4140): the frontend bundle above changes on every build (it carries
# SCADBUDDY_VERSION), so a plain COPY here re-ran on every build and recorded that
# moment as /usr/local/bin's mtime: a new 2 MB layer on each publish. A linked copy
# is made on an empty directory and reused whatever changed above it
# (https://docs.docker.com/reference/dockerfile/#copy---link); `install -p` in the
# stage keeps the binary's mtime the release tarball's, so a cold cache makes the
# same layer too.
COPY --link --from=openscad-lsp /usr/local/bin/openscad-lsp /usr/local/bin/openscad-lsp

# Bambu Studio's BBL presets and its VERSION, which the native slicer's preset files
# are built from (settings.slicer_profiles_dir, #3822), and its English HMS tables
# (`hms/`, `printers/hms_text.py`, #9457). From `slicer-dist`, not
# `slicer`, so this build never compiles the slicer worker.
COPY --link --from=slicer-dist /opt/slicer-profiles /opt/slicer-profiles

ENV SCADBUDDY_DATA_DIR=/data \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HOME=/home/scadbuddy

# The baked-in libraries (see the `libraries` stage), after everything above so a
# bump rebuilds only this layer. Root-owned and read-only: the boot copies
# them onto the volume and never writes here. The check fails the build when a
# seeded ref is not the catalogue's, the seed holds anything not listed, or
# THIRD_PARTY_NOTICES.md does not name each seeded library's ref and commit.
# `--link` for the reason the openscad-lsp copy has it (#4140). It copies to `/`,
# not to /app/libraries: a linked copy writes every parent directory into its layer,
# and one it creates itself is root's, which would take /app from scadbuddy. Copied
# from the stage, /app keeps the owner, mode and mtime the stage gave /opt/seed/app.
ARG BOSL2_REF
COPY --link --from=libraries /opt/seed/ /
# /app's owner and mode come from the libraries stage now, not from base (#4160): the
# check fails the build if the two drift apart.
RUN python -m scadbuddy.library.library_seed verify /app/libraries \
        /app/THIRD_PARTY_NOTICES.md "BOSL2=${BOSL2_REF}" \
    && { test "$(stat -c '%U %a' /app)" = "scadbuddy 755" \
         || { echo "ERROR: /app is $(stat -c '%U %a' /app), want scadbuddy 755" >&2; exit 1; }; }

# ── test: the same tree plus dev dependencies ─────────────────────────────────
# `pytest -m requires_openscad` can only run here — a real openscad binary is
# what those tests are marked for, and it exists nowhere else in CI.
FROM app AS test

# As scadbuddy (`app` ends as it), which owns the venv and the cache, so
# nothing needs a chown afterwards. Root again for the CLI's install.
RUN uv sync --frozen
USER root

# The Temporal CLI's dev server backs the `requires_temporal` tests
# (tests/support/temporal.py). Pinned by version and per-arch digest like openscad-lsp
# above (the release's checksums.txt). ci.yml's `agent` and `rust` jobs and
# go-module-ci.yml's `build-and-test` job install the same version and amd64 digest for
# their Temporal tests (#1055, #8256); bump them together, with TEMPORAL_CLI_ASSET_ARM64
# below.
# When the GitHub release URL still fails after its retries, a second URL serves the
# same tarball (#5706); the sha256 check is the same for both. For amd64 it is
# Temporal's own download site. For arm64 it is the release asset through the REST API
# (TEMPORAL_CLI_ASSET_ARM64, the asset id of that tarball: a version bump changes it
# too), because on 2026-11-08 temporal.download answered arm64 with HTTP 618
# "jwt:expired" four times out of four, while the API asset URL answered 200 to an
# anonymous `curl -H "Accept: application/octet-stream"` with the pinned sha256
# (measured with curl and sha256sum).
ARG TARGETARCH
ARG TEMPORAL_CLI_VERSION=1.10.1
ARG TEMPORAL_CLI_SHA256_AMD64=4c1500e2ce2d4de136e5fe8852d9b7f82eb62f19b6b383b3e0c040519a9d20b1
ARG TEMPORAL_CLI_SHA256_ARM64=2f748e9411b37c9cabb57f1f08e37765388c12b5534432c7aea28b593df9145d
ARG TEMPORAL_CLI_ASSET_ARM64=744972367
RUN case "$TARGETARCH" in \
      amd64) sha="$TEMPORAL_CLI_SHA256_AMD64" \
             fallback="https://temporal.download/cli/archive/v${TEMPORAL_CLI_VERSION}?platform=linux&arch=amd64" ;; \
      arm64) sha="$TEMPORAL_CLI_SHA256_ARM64" \
             fallback="https://api.github.com/repos/temporalio/cli/releases/assets/${TEMPORAL_CLI_ASSET_ARM64}" ;; \
      *) echo "ERROR: no pinned Temporal CLI for '${TARGETARCH}'." >&2; exit 1 ;; \
    esac \
    && { curl --fail --silent --show-error --location --retry 3 --retry-all-errors \
           --output /tmp/temporal-cli.tar.gz \
           "https://github.com/temporalio/cli/releases/download/v${TEMPORAL_CLI_VERSION}/temporal_cli_${TEMPORAL_CLI_VERSION}_linux_${TARGETARCH}.tar.gz" \
         || curl --fail --silent --show-error --location --retry 3 --retry-all-errors \
           --header "Accept: application/octet-stream" --output /tmp/temporal-cli.tar.gz \
           "$fallback"; } \
    && printf '%s  /tmp/temporal-cli.tar.gz\n' "$sha" > /tmp/temporal-cli.sha256 \
    && sha256sum --check --strict /tmp/temporal-cli.sha256 \
    && tar -xzf /tmp/temporal-cli.tar.gz -C /usr/local/bin temporal \
    && rm -f /tmp/temporal-cli.tar.gz /tmp/temporal-cli.sha256 \
    && temporal --version
ENV SCADBUDDY_TEST_TEMPORAL_DEV_SERVER=/usr/local/bin/temporal

# The fake LAN printer's broker (#4541): tests/support/fake_lan.py runs
# e2e-stack/fake-printer/printer.py in-process, which starts a mosquitto 2, so the
# native-run tests (tests/test_print_native_workflow.py, tests/api/test_hot_path_native.py,
# tests/printers/test_fake_printer.py) run in every backend-pytest shard rather than skip.
# Unpinned like the base stage's packages; named by path, since /usr/sbin is not on
# every PATH a test runner sets.
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends mosquitto \
    && rm -rf /var/lib/apt/lists/* \
    && test -x /usr/sbin/mosquitto
# With both here, a fake-printer test that would skip fails instead
# (tests/support/fake_lan.py `skip_unless`), so no shard passes with them skipped.
ENV SCADBUDDY_TEST_MQTT=/usr/sbin/mosquitto \
    SCADBUDDY_TEST_FAKES_REQUIRED=1

# The camera e2e (tests/camera/test_e2e_mediamtx.py): ffmpeg publishes a test stream, and
# MediaMTX stands in for the printer, the relay and both recorders. ffmpeg is unpinned
# like the packages above. MediaMTX is the `mediamtx` stage's pinned binary, the one the
# camera images ship. With both here, the test fails instead of skipping
# (SCADBUDDY_TEST_MEDIA_REQUIRED).
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -hide_banner -version
COPY --from=mediamtx /usr/local/bin/mediamtx /usr/local/bin/mediamtx
ENV SCADBUDDY_TEST_MEDIA_REQUIRED=1

# Bambu Studio's CLI (#10227): tests/api/test_printer_export.py
# `test_bambu_studio_slices_every_plate_of_an_export` slices "Download for printer"
# exports with it where SCADBUDDY_TEST_BAMBU_STUDIO names it, which ci.yml's
# `backend-pytest` sets to /opt/bambu-studio/AppRun. The same CLI and runtime libraries
# as the `slicer` stage, which says why each library is there. The AppImage needs
# GLIBC_2.38; this base is Debian trixie, whose glibc is 2.41
# (https://packages.debian.org/trixie/libc6). Upstream publishes the CLI for amd64 only
# (`slicer-dist`), so the check below runs it on amd64 only; on another architecture the
# files are copied and never run.
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
         libgl1 libgtk-3-0t64 libwebkit2gtk-4.1-0 libgstreamer1.0-0 \
         libgstreamer-plugins-base1.0-0 libegl1 \
    && rm -rf /var/lib/apt/lists/*
COPY --link --from=slicer-dist /opt/bambu-studio /opt/bambu-studio
RUN [ "$TARGETARCH" != amd64 ] \
    || { HOME=/tmp /opt/bambu-studio/AppRun --help > /tmp/bambu-studio-help.txt 2>&1 \
         && count="$(grep -c -- '--slice' /tmp/bambu-studio-help.txt)" \
         && rm /tmp/bambu-studio-help.txt \
         && echo "AppRun --help names --slice on ${count} line(s)" \
         && test "$count" -ge 1; }
# The MediaMTX configs the camera e2e runs (tests/camera/test_e2e_mediamtx.py `DEPLOY`).
COPY deploy/camera /app/deploy/camera

# The slice_plate vectors the Rust workers test against too (workers/rust/vectors,
# #3821): tests/slicing reads them from the repo layout, so they sit beside the backend.
COPY workers/rust/vectors /app/workers/rust/vectors
# The session browser options' vectors (#7027), which the playwright-mcp wrapper tests
# against too: tests/crud reads them from the repo layout.
COPY workers/playwright-mcp/browser-vectors.json /app/workers/playwright-mcp/browser-vectors.json
# The history kinds' payloads as Go publishes them (#6949): test_pg_event_bus.py
# `HISTORY_GOLDEN` reads them from the repo layout.
COPY tools/go/core/internal/bus/testdata/history /app/tools/go/core/internal/bus/testdata/history
# The inventory vectors Go writes and the backend tests read from the repo layout (#6949
# K1): Go's activity answers and the Python input it reads (tests/inventory,
# tests/api/test_inventory*.py), the store's activity ids, actors, property values and
# special requires (test_core_client.py, test_shared_sql.py, test_property_vectors.py,
# test_kinds_required.py), and the operation notice (test_go_answers.py).
COPY tools/go/core/internal/inventory/activities/testdata /app/tools/go/core/internal/inventory/activities/testdata
COPY tools/go/core/internal/inventory/store/testdata /app/tools/go/core/internal/inventory/store/testdata
COPY tools/go/core/internal/publish/testdata /app/tools/go/core/internal/publish/testdata

# The fakes the tests load from the repo layout (fake_lan.py's PRINTER_PY,
# test_bambuddy_recorder.py's RECORDER_PY, test_e2e_seed_trays.py's seed.sh), beside
# the backend. Last, so a change to a fake rebuilds no other layer.
COPY e2e-stack/fake-printer /app/e2e-stack/fake-printer
COPY e2e-stack/bambuddy-recorder /app/e2e-stack/bambuddy-recorder
COPY e2e-stack/seed.sh /app/e2e-stack/seed.sh
# The dashboards whose operation panels name the workers' kinds
# (test_dashboard_operation_kinds.py, #5298).
COPY deploy/grafana /app/deploy/grafana

# Numeric, not `scadbuddy`: a name is unresolvable to anything outside this
# image, and Kubernetes' `runAsNonRoot` admission check can only read a uid.
USER 10001:10001
CMD ["uv", "run", "--frozen", "pytest"]

# ── runtime: what ships ───────────────────────────────────────────────────────
FROM app AS runtime

# Build provenance, passed by build-image.yml. /healthz reports both; the
# deploy pipeline (see README.md, "Deploying") proves a rollout by reading
# `revision` back from the running pod, so it has to be the exact commit.
ARG SCADBUDDY_REVISION=unknown
ARG SCADBUDDY_VERSION=dev
ENV SCADBUDDY_REVISION=${SCADBUDDY_REVISION} \
    SCADBUDDY_VERSION=${SCADBUDDY_VERSION}

USER 10001:10001
# 8082 is the CRUD port (SCADBUDDY_CRUD_PORT, #5298) the lifespan opens beside 8080.
EXPOSE 8080 8082
VOLUME ["/data"]

# tini reaps the openscad children the render runner forks. Without it PID 1 is
# uvicorn, which does not reap, and a killed-on-timeout openscad stays a zombie
# for the life of the pod.
ENTRYPOINT ["/usr/bin/tini", "--"]
# --ws-max-size bounds one inbound WebSocket message before the app sees it (uvicorn's
# default is 16 MiB: https://www.uvicorn.org/settings/#implementation). It is the same
# 8 MiB ceiling `api/limits.py` puts on a text body, because the LSP bridge carries a
# whole source (up to MAX_SOURCE_CHARS) in one message; `/api/v1/ws` caps its own
# frames far lower in the app (`api/realtime.py` MAX_FRAME_CHARS).
# A factory, not a module-level app: building one reads Settings, which refuses to
# start without SCADBUDDY_DATABASE_URL (#401) or SCADBUDDY_TEMPORAL_ADDRESS (#546),
# and importing the module must not.
# The render worker (#424) is this same image run as `python -m scadbuddy.worker`: it
# serves /healthz on 9090 (probe that, not the HEALTHCHECK below, which
# is the API's 8080). It holds no database and runs only on a remote store (bambuddy or
# s3, #5298 plan D11), with a /data of its own (an emptyDir is enough).
# SIGTERM starts its drain (tini forwards it; no preStop needed): it polls until no
# workflow pinned to its build is running (or, after 30 s, until it sees its build is
# still current: a restart of the same build), for at most 2 x (SCADBUDDY_RENDER_TIMEOUT
# + 60) + 120 s, then gives its running activities SCADBUDDY_RENDER_TIMEOUT + 60 s.
# terminationGracePeriodSeconds must cover both: 3 x (RENDER_TIMEOUT + 60) + 120,
# plus a little slack for teardown (e.g. 30 s): 690 s at the default.
# A new build must become current before the old pod drains, so roll it out with
# RollingUpdate and maxSurge >= 1: under Recreate the old build stays current while it
# drains, and runs submitted then are pinned to a build no pod serves afterwards.
# --no-proxy-headers: uvicorn would otherwise believe X-Forwarded-For/-Proto from
# 127.0.0.1 (its default FORWARDED_ALLOW_IPS) and rewrite the request's client before the
# app sees it, so an in-pod caller (kubectl port-forward, a sidecar) could name any
# client. SCADBUDDY_TRUSTED_PROXIES (`core/proxies.py`) is the only trust decision.
CMD ["uvicorn", "--factory", "scadbuddy.main:create_app", "--host", "0.0.0.0", "--port", "8080", "--ws-max-size", "8388608", "--no-proxy-headers"]

# start-period covers uv's first import of the app; the interval is short
# because a wedged render worker is the failure this is meant to catch.
# JSON form, so this is an exec and not a shell: `curl --fail` already exits
# non-zero on a non-2xx, which is exactly the signal HEALTHCHECK reads.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["curl", "--fail", "--silent", "--show-error", "http://127.0.0.1:8080/healthz"]
