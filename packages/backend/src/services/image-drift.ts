/**
 * Detects fixes that a self-update cannot deliver.
 *
 * The self-updater replaces `/app/{backend,frontend,recovery-ui}` and nothing
 * else — that is all the release tarball contains. Everything else that makes
 * up a running CloudGate is baked into the container image: the nginx configs
 * at `/etc/nginx-cloudgate/`, the service scripts under `/etc/s6-overlay/`,
 * and `bootstrap.sh` / `apply-update.sh` in `/app/bin/`.
 *
 * So an installation that only ever updates through the UI keeps the image it
 * was first started from. Application bugs get fixed; anything living in those
 * other files does not. That is fine for most changes and emphatically not
 * fine for one of them:
 *
 *   0.3.2 removed the `/__recovery/` proxy from the normal-mode nginx config.
 *   Until then, nginx forwarded that path to the recovery service, which has
 *   no authentication of its own and can read the log holding the initial
 *   admin password or move /data aside. An installation that self-updated past
 *   0.3.2 is running fixed code behind an unfixed proxy, and is still exposed.
 *
 *   0.10.1 hardened both nginx configs: normal mode stops passing a
 *   client-supplied X-Forwarded-For on (forgeable audit-log IPs) and lets
 *   real-sized backup restores through; recovery mode answers only LAN
 *   sources and never tunnel traffic. The recovery token itself lives in
 *   /app/recovery-ui and does arrive with a self-update.
 *
 * There is no way for the updater to close that from inside `/app`. What it
 * can do is say so, loudly and specifically, instead of letting the release
 * notes imply a fix that did not arrive. `docker compose pull` is the remedy.
 */

import { existsSync, readFileSync } from 'node:fs';
import { childLogger } from '../logger.js';

const log = childLogger('image-drift');

/** Where the image keeps the nginx configs the s6 service copies into place. */
const NORMAL_MODE_NGINX_CONF = '/etc/nginx-cloudgate/cloudgate.conf';
const RECOVERY_MODE_NGINX_CONF = '/etc/nginx-cloudgate/recovery.conf';

const PULL_REMEDY =
	'Updating through the UI cannot replace this file. Pull a new container image (docker compose pull) and recreate the container.';

/** Stable identifiers, so the web UI can explain each problem in the user's language. */
export type DriftCode = 'recovery_proxy' | 'frame_headers' | 'nginx_hardening' | 'recovery_vhost';

interface DriftProblem {
	code: DriftCode;
	message: string;
}

export interface ImageDrift {
	/** True when the running image predates a fix that only an image can carry. */
	stale: boolean;
	/** One line per problem found, safe to show an operator verbatim. */
	problems: string[];
	/** The same problems as codes, in the same order. */
	codes: DriftCode[];
}

/**
 * The file-content half of the check, split out so it can be tested without a
 * container. Returns one problem line per outdated thing found.
 */
export function driftProblemsInNginxConf(conf: string): string[] {
	return nginxConfDrift(conf).map((p) => p.message);
}

function nginxConfDrift(conf: string): DriftProblem[] {
	const problems: DriftProblem[] = [];
	// The 0.3.2 fix deleted this location block. Its presence means the image
	// predates it, whatever /app/.version now says.
	if (/location\s+\/__recovery\//.test(conf)) {
		problems.push({
			code: 'recovery_proxy',
			message:
				'The container image still forwards /__recovery/ to the recovery service, which has no login of its own. ' +
				'Updating through the UI cannot replace this file. Pull a new container image (docker compose pull) and recreate the container.',
		});
	}
	// 0.3.12 added the document's security headers here. nginx serves the
	// SPA's HTML off disk, so helmet never sees it — an image without this
	// block serves the UI with no frame-ancestors and no X-Frame-Options,
	// and the whole interface can be framed by any origin while the
	// operator's token sits in localStorage.
	if (!/frame-ancestors/.test(conf)) {
		problems.push({
			code: 'frame_headers',
			message:
				'The container image serves the web UI without a Content-Security-Policy or X-Frame-Options, so any website can load CloudGate in a frame. ' +
				'These headers live in the nginx config inside the image, which updating through the UI cannot replace. Pull a new container image (docker compose pull) and recreate the container.',
		});
	}

	// 0.10.1: the client address is derived by nginx ($cg_client_ip) instead
	// of appending to whatever X-Forwarded-For the client sent, and
	// /api/restore gets a body limit that fits a real backup.
	if (!/\$cg_client_ip/.test(conf) || !/location\s*=\s*\/api\/restore\b/.test(conf)) {
		problems.push({
			code: 'nginx_hardening',
			message:
				'The container image passes a client-supplied X-Forwarded-For header to the backend (audit-log IP addresses can be forged) and limits backup restores to 1 MB. ' +
				PULL_REMEDY,
		});
	}

	return problems;
}

/** Same idea for the recovery-mode config (0.10.1: LAN-only, no tunnel traffic). */
export function driftProblemsInRecoveryConf(conf: string): string[] {
	return recoveryConfDrift(conf).map((p) => p.message);
}

function recoveryConfDrift(conf: string): DriftProblem[] {
	if (/deny\s+all\s*;/.test(conf) && /\$http_cf_connecting_ip/.test(conf)) return [];
	return [
		{
			code: 'recovery_vhost',
			message:
				'In recovery mode the container image serves the Recovery UI to any address, including requests that arrive through a Cloudflare tunnel (the Recovery UI still requires its startup token). ' +
				PULL_REMEDY,
		},
	];
}

let cached: ImageDrift | null = null;

/**
 * Check the image-level files for known-outdated content.
 *
 * Cheap and cached: these files cannot change while the container runs, since
 * replacing them is precisely what requires a new image.
 */
export function checkImageDrift(): ImageDrift {
	if (cached) return cached;

	const problems: DriftProblem[] = [];

	// Absent outside the container (tests, local dev) — nothing to say then.
	if (existsSync(NORMAL_MODE_NGINX_CONF)) {
		try {
			problems.push(...nginxConfDrift(readFileSync(NORMAL_MODE_NGINX_CONF, 'utf8')));
		} catch (err) {
			log.warn({ err: (err as Error).message }, 'Could not read the image nginx config');
		}
	}
	if (existsSync(RECOVERY_MODE_NGINX_CONF)) {
		try {
			problems.push(...recoveryConfDrift(readFileSync(RECOVERY_MODE_NGINX_CONF, 'utf8')));
		} catch (err) {
			log.warn({ err: (err as Error).message }, 'Could not read the image recovery nginx config');
		}
	}

	cached = {
		stale: problems.length > 0,
		problems: problems.map((p) => p.message),
		codes: problems.map((p) => p.code),
	};

	if (cached.stale) {
		for (const problem of cached.problems) {
			log.error({ remedy: 'docker compose pull' }, problem);
		}
	}

	return cached;
}
