# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| Latest release (currently `v0.10.2`) on `main` | ✅ |
| `dev` / nightly builds (`:nightly`) | ⚠️ best-effort |
| anything older | ❌ |

## Reporting a Vulnerability

**Please do NOT open a public GitHub issue for security vulnerabilities.**

Instead, use GitHub's private vulnerability reporting: open a
[**new security advisory**](https://github.com/Elias02345/CloudGate/security/advisories/new)
("Report a vulnerability" on the repo's Security tab).

Include:
- Affected version (`docker inspect` or `/api/health` output)
- Steps to reproduce
- Impact assessment
- Any proposed mitigation

You'll get an acknowledgement within 7 days. Critical issues will be patched on `main` and a CVE published if applicable.

## Release Signing

Releases from v0.10.2 on are GPG-signed in CI (`release.yml`) with the CloudGate
release key:

    ed25519  873B C0DF 0EF1 2215 C94B  4AE1 A6AF B506 3C4A 1E83

The public key is in the repository at `docker/keys/release.pub` and in every
image at `/app/keys/release.pub`. An image that ships it **requires** a valid
signature on every self-update and refuses unsigned or wrongly signed ones,
on top of the mandatory SHA256 checksum. You can verify a release yourself:

    gpg --import docker/keys/release.pub
    gpg --verify cloudgate-vX.Y.Z.tar.gz.asc cloudgate-vX.Y.Z.tar.gz

Release images additionally carry SLSA build provenance and an SBOM as registry
attestations.

## Threat Model (overview)

CloudGate is designed for self-hosted homelab use. We assume:
- The host machine is trusted by its owner.
- Network exposure is the user's choice (UI on LAN, services via Cloudflare Tunnel).
- The Cloudflare API token is the most sensitive secret — stored encrypted at rest.

We protect against:
- ✅ Stolen DB without keys (token encryption AES-256-GCM)
- ✅ Brute-force login (rate limiting + Argon2id + optional 2FA)
- ✅ Container brick-state (Recovery UI + rollback)
- ✅ Tampered or forged release downloads (mandatory SHA256 + GPG signature, from v0.10.2)
- ✅ Unauthenticated admin takeover of a fresh install — first-run setup (`POST /api/setup`) is usable exactly once, only from the local network, and only for a short window after process start (`CLOUDGATE_SETUP_WINDOW_MINUTES`, default 30 minutes); a restart reopens the window. There is no unauthenticated restore.
- ✅ Hostile backup archives — restore authenticates the whole file (AES-256-GCM) before extracting anything and rejects links, devices, absolute paths, `..` and anything outside the paths a backup contains
- ✅ Recovery mode as an open door — the Recovery UI needs a startup token from the container log, answers only LAN sources and never tunnel traffic

We do NOT yet protect against:
- ❌ A backend compromise being a container-root compromise — the backend still runs as root (it reloads nginx and drives the updater). The container drops every capability it does not need and forbids privilege escalation; a root-side broker is planned.

We do NOT protect against:
- ❌ Compromised host OS (root access bypasses everything)
- ❌ Compromised Cloudflare account (use API token scopes minimally)
- ❌ Side-channel attacks on shared infrastructure

## Disclosure Timeline

After a fix is released, details are published in the GitHub Release notes and as a GitHub security advisory.
