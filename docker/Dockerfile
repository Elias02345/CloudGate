# syntax=docker/dockerfile:1.7
# =============================================================================
# CloudGate — single multi-stage image.
#
# Stage 1 (builder): pnpm + node, builds backend + frontend + recovery-ui.
# Stage 2 (runtime): debian-slim with cloudflared + nginx + s6-overlay + gpg.
#
# Zero-config: docker run -p 80:80 -p 443:443 -v cloudgate-data:/data
# Everything bootstraps itself on first start.
# =============================================================================

# -----------------------------------------------------------------------------
# Stage 1: builder
# -----------------------------------------------------------------------------
# Base images are pinned by digest (multi-arch index), not just by tag: a tag
# can be repointed under us. Dependabot's docker ecosystem bumps tag + digest
# together.
FROM node:26-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS builder

WORKDIR /build

# pnpm + build tools for native modules (better-sqlite3, argon2)
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Node 25+ no longer ships corepack. Keep in step with "packageManager".
RUN npm install -g pnpm@11.29.0

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml* tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/backend/package.json ./packages/backend/
COPY packages/frontend/package.json ./packages/frontend/
COPY packages/recovery-ui/package.json ./packages/recovery-ui/

RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

COPY packages/ ./packages/

RUN pnpm -r run build

# Prune to production-only deps for runtime image
RUN pnpm --filter @cloudgate/backend deploy --legacy --prod /deploy/backend && \
    pnpm --filter @cloudgate/recovery-ui deploy --legacy --prod /deploy/recovery-ui

# -----------------------------------------------------------------------------
# Stage 2: runtime
# -----------------------------------------------------------------------------
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS runtime


ARG S6_OVERLAY_VERSION=3.2.3.2
ARG CLOUDFLARED_VERSION=2026.11.2
ARG TARGETARCH

# Install runtime deps
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
    libatomic1 \
    nginx \
    sqlite3 \
    tini \
    xz-utils \
    procps \
 && rm -rf /var/lib/apt/lists/*

# Node runtime: the binary from the same official image the build used, so no
# third-party apt repository and no second Node version to keep in step.
# libatomic1 (installed above) is its only extra system dependency.
COPY --from=builder /usr/local/bin/node /usr/local/bin/node
RUN node --version

# Install cloudflared (official .deb), pinned to an exact release tag (not
# "latest", which is a moving target that makes the image unreproducible) and
# verified against a SHA256 computed ourselves — Cloudflare does not publish a
# checksum file alongside these .deb release assets, so there is nothing to
# fetch-and-compare here; the hash was obtained by downloading each arch's .deb
# and hashing it directly:
#   curl -fsSL -o cloudflared-linux-amd64.deb \
#     https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-linux-amd64.deb
#   sha256sum cloudflared-linux-amd64.deb
# (repeated for cloudflared-linux-arm64.deb). Re-derive and update both hashes
# whenever CLOUDFLARED_VERSION is bumped.
RUN set -eux; \
    case "$TARGETARCH" in \
      amd64) cf_arch="amd64"; cf_sha256="420c785222100e1e6bf9f692aca24ce0971d7918f642c52cf8ad8b6af5b41d2d" ;; \
      arm64) cf_arch="arm64"; cf_sha256="85bb532501cadec4bcbca2468004afbd0428f7c40d91b6065ad293ab73db6f91" ;; \
      *) echo "Unsupported arch $TARGETARCH"; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/cloudflared.deb \
      "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-${cf_arch}.deb"; \
    echo "${cf_sha256}  /tmp/cloudflared.deb" | sha256sum -c -; \
    dpkg -i /tmp/cloudflared.deb; \
    rm /tmp/cloudflared.deb

# Install s6-overlay. The release also publishes a .sha256 file next to each
# tarball, but fetching that checksum from the same GitHub release as the
# tarball itself only protects against transport corruption, not against a
# compromised release — both files share one distribution point, so whoever
# could tamper with the tarball could tamper with its checksum file too. The
# hashes below are hard-coded, computed independently with `sha256sum` on the
# downloaded tarballs (and cross-checked against the published .sha256 files,
# which matched):
#   curl -fsSL -o s6-overlay-noarch.tar.xz \
#     https://github.com/just-containers/s6-overlay/releases/download/v3.2.3.2/s6-overlay-noarch.tar.xz
#   sha256sum s6-overlay-noarch.tar.xz
# (repeated for s6-overlay-x86_64.tar.xz and s6-overlay-aarch64.tar.xz). Update
# these hashes whenever S6_OVERLAY_VERSION is bumped.
RUN set -eux; \
    case "$TARGETARCH" in \
      amd64) s6_arch="x86_64"; s6_arch_sha256="e6befcc96a437a3831386ecfc51808c5d3e939dc5fe3c02ae9284599e8aa2408" ;; \
      arm64) s6_arch="aarch64"; s6_arch_sha256="b17f17a82e7a515c682a91edaf2ffdabb73f891981b6c1fd712115693a2f8b4c" ;; \
      *) echo "Unsupported arch $TARGETARCH"; exit 1 ;; \
    esac; \
    s6_noarch_sha256="5379750ed30a84bbd2e2dd74847ba6b5bd29cd0b2e3ea2ec58049b57eb2eda12"; \
    curl -fsSL -o /tmp/s6-noarch.tar.xz \
      "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-noarch.tar.xz"; \
    curl -fsSL -o /tmp/s6-arch.tar.xz \
      "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-${s6_arch}.tar.xz"; \
    echo "${s6_noarch_sha256}  /tmp/s6-noarch.tar.xz" | sha256sum -c -; \
    echo "${s6_arch_sha256}  /tmp/s6-arch.tar.xz" | sha256sum -c -; \
    tar -C / -Jxpf /tmp/s6-noarch.tar.xz; \
    tar -C / -Jxpf /tmp/s6-arch.tar.xz; \
    rm /tmp/s6-noarch.tar.xz /tmp/s6-arch.tar.xz

# Copy build artifacts
WORKDIR /app
COPY --from=builder /deploy/backend /app/backend
COPY --from=builder /deploy/recovery-ui /app/recovery-ui
COPY --from=builder /build/packages/frontend/dist /app/frontend
COPY --from=builder /build/packages/backend/.version /app/.version

# Container-internal files
COPY docker/bootstrap.sh /app/bin/bootstrap.sh
COPY docker/apply-update.sh /app/bin/apply-update.sh
COPY docker/s6/ /etc/s6-overlay/s6-rc.d/
COPY docker/nginx/ /etc/nginx-cloudgate/
COPY docker/keys/ /app/keys/

RUN chmod +x /app/bin/bootstrap.sh /app/bin/apply-update.sh

# nginx user/perms
RUN mkdir -p /var/log/nginx /var/lib/nginx /run/nginx \
 && chown -R www-data:www-data /var/log/nginx /var/lib/nginx /run/nginx

# Unprivileged account for the recovery UI.
#
# The recovery UI cannot use the backend's login — it has to work when the
# backend, and therefore auth, is broken; a startup token printed to the
# container log is its only credential — and it can move /data aside or
# restore a database over the live one. That is the service where an
# unexpected bug is least acceptable as root, and the only one that can drop
# privileges cheaply: it touches nothing but /data.
#
# The backend deliberately stays root for now. It runs `nginx -s reload` after
# rendering host configs, and apply-update.sh (which it spawns) swaps /app and
# drives `s6-svc` — three privileged operations that each need a root-side
# broker before it can give up root. That is its own change, with its own test.
#
# 1000:1000 matches the default PUID/PGID convention; bootstrap re-points the
# runtime account at whatever PUID/PGID the operator actually set.
RUN groupadd -g 1000 cloudgate \
 && useradd -u 1000 -g 1000 -M -s /usr/sbin/nologin cloudgate

# Data volume
VOLUME ["/data"]

EXPOSE 80 443 8080

ENV S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
    S6_KEEP_ENV=1 \
    S6_SERVICES_GRACETIME=10000 \
    CLOUDGATE_DATA_DIR=/data \
    NODE_ENV=production \
    PATH=/app/backend/node_modules/.bin:$PATH

# Docker-native healthcheck. Probes the management port (8080), which nginx
# serves identically to :80 (see docker/nginx/cloudgate.conf and
# recovery.conf) — this keeps the healthcheck working for app-store
# platforms that publish only 8080 and leave 80/443 unmapped. Recovery UI
# also answers there, so a 200 from either /api/health or /api/status means
# the container is alive.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8080/api/health > /dev/null 2>&1 \
        || curl -fsS http://127.0.0.1:8080/api/status > /dev/null 2>&1 \
        || exit 1

# Standard OCI annotations. Deliberately last: the version changes on every
# release, and a layer whose digest changes invalidates every layer after
# it. Placed before the apt/Node/cloudflared/s6 installs, this made each
# release re-download and re-verify all of them.
# Standard OCI annotations. Container app stores and management UIs (Unraid,
# CasaOS, Portainer, Komodo …) read these off the image to show a name, a
# description and a link back to the source, rather than a bare repository
# path. `version` is filled from the build arg so a pulled image can say which
# release it is without starting it.
ARG CLOUDGATE_VERSION=dev
LABEL org.opencontainers.image.title="CloudGate" \
      org.opencontainers.image.description="Self-hosted web UI for Cloudflare Tunnels and playit.gg — publish services from behind CGNAT without port forwarding." \
      org.opencontainers.image.source="https://github.com/Elias02345/CloudGate" \
      org.opencontainers.image.documentation="https://github.com/Elias02345/CloudGate#readme" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.vendor="Elias Kanakidis" \
      org.opencontainers.image.version="${CLOUDGATE_VERSION}"

ENTRYPOINT ["/init"]
