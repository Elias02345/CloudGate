/**
 * Backup endpoint.
 *
 *   POST /api/backup            — streams an encrypted .cgbk archive,
 *                                  passphrase in the body (used by the UI
 *                                  Download button — a query-string
 *                                  passphrase would land in nginx access
 *                                  logs and the pino-http request log, so
 *                                  there is deliberately no GET variant).
 *
 * Tar contents:
 *   db/db.sqlite          — all app state
 *   secrets/              — encryption.key + jwt.key (needed to decrypt
 *                            the per-row encrypted blobs in the DB)
 *   cloudflared/<uuid>.json   — CF tunnel credentials files
 *   cloudflared/config.yml    — rendered ingress (regenerable but cheap)
 *   nginx/custom/         — user-authored snippets
 *   nginx/certs/          — Let's Encrypt certs (rate-limited to re-issue)
 *
 * Skipped:
 *   cloudflared/bin/, playit/bin/  — downloadable
 *   logs/                          — large, low-value
 *
 * Format of the .cgbk file: see services/backup-format.ts (written as v2 —
 * PBKDF2-SHA256 with the iteration count in the header; v1 still restores).
 */

import { createCipheriv, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { type Request, type Response, Router, type Router as RouterType } from 'express';
import { create as createTar } from 'tar';
import { z } from 'zod';
import { dataPath } from '../config.js';
import { childLogger } from '../logger.js';
import { requireAdmin, requireAuth, requirePasswordSet } from '../middleware/auth.js';
import { backupLimiter } from '../middleware/rate-limit.js';
import { record } from '../services/audit.js';
import { buildHeader, CURRENT_ITERATIONS, deriveKey, IV_LEN, SALT_LEN } from '../services/backup-format.js';

const log = childLogger('routes:backup');
export const backupRouter: RouterType = Router();

const BackupBodySchema = z.object({
	passphrase: z.string().min(8).max(1024),
});

/** All paths we ship in a backup, relative to /data. Keep in sync with services/restore.ts. */
const BACKUP_CANDIDATES = [
	'db/db.sqlite',
	'db/db.sqlite-wal',
	'db/db.sqlite-shm',
	'secrets',
	'cloudflared',
	'nginx/custom',
	'nginx/certs',
] as const;

async function handleBackup(req: Request, res: Response, passphrase: string): Promise<void> {
	// Only pass paths that actually exist — tar errors on missing entries
	// in some configurations, and we'd rather quietly skip than fail the
	// whole backup because (e.g.) nginx/certs is empty on a fresh install.
	// Checked BEFORE any header is written, so the error can still be a
	// clean JSON response instead of text appended to a binary stream.
	const includePaths = BACKUP_CANDIDATES.filter((p) => existsSync(dataPath(p)));
	if (includePaths.length === 0) {
		res.status(500).json({ error: 'no backup-eligible files found', code: 'BACKUP_EMPTY' });
		return;
	}

	const salt = randomBytes(SALT_LEN);
	const iv = randomBytes(IV_LEN);
	// Async KDF: runs on the thread pool, never stalls the event loop.
	const key = await deriveKey(passphrase, salt, CURRENT_ITERATIONS);
	const cipher = createCipheriv('aes-256-gcm', key, iv);

	// Cloudflared/playit keep their daemon binaries under bin/, which are
	// large and downloadable anyway. Symlinks are never shipped: a restore
	// rejects any archive that contains one.
	const tarStream = createTar(
		{
			cwd: dataPath(),
			gzip: true,
			portable: true,
			noMtime: false,
			filter: (path, entry) => {
				const p = path.replace(/\\/g, '/');
				if (p === 'cloudflared/bin' || p.startsWith('cloudflared/bin/')) return false;
				if (
					'isSymbolicLink' in entry &&
					typeof entry.isSymbolicLink === 'function' &&
					entry.isSymbolicLink()
				) {
					return false;
				}
				return true;
			},
		},
		[...includePaths]
	);

	const dateStr = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
	const fileName = `cloudgate-backup-${dateStr}.cgbk`;
	res.setHeader('Content-Type', 'application/octet-stream');
	res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
	res.write(buildHeader(salt, iv, CURRENT_ITERATIONS));

	try {
		for await (const chunk of tarStream) {
			const enc = cipher.update(chunk);
			if (enc.length > 0 && !res.write(enc)) {
				await new Promise<void>((resolve) => res.once('drain', resolve));
			}
		}
	} catch (err) {
		log.error({ err: (err as Error).message }, 'tar pipeline error');
		// Headers are already sent: the only honest signal left is to abort
		// the transfer, so the client sees a truncated download rather than a
		// file that looks complete but has no auth tag.
		res.destroy(err as Error);
		return;
	}

	const final = cipher.final();
	if (final.length > 0) res.write(final);
	res.write(cipher.getAuthTag());
	res.end();
	record({
		user_id: req.user?.id ?? null,
		action: 'backup.exported',
		entity_type: 'backup',
		ip: req.ip ?? null,
	});
	log.info({ user: req.user?.email, includes: includePaths }, 'Backup exported');
}

// POST form — passphrase in body. Used by the SPA so the secret doesn't
// land in proxy / nginx access logs.
backupRouter.post('/', backupLimiter, requireAuth, requirePasswordSet, requireAdmin, async (req, res) => {
	const parsed = BackupBodySchema.safeParse(req.body);
	if (!parsed.success) {
		res.status(400).json({
			error: 'passphrase body field required (min 8 chars)',
			code: 'BAD_REQUEST',
		});
		return;
	}
	await handleBackup(req, res, parsed.data.passphrase);
});
