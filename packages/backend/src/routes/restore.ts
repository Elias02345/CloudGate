/**
 * Restore endpoint.
 *
 *   POST /api/restore (application/octet-stream body = backup.cgbk,
 *                      X-Cloudgate-Passphrase header)
 *        — admin-only restore; ?force=true overwrites the existing install.
 *
 * There is deliberately no unauthenticated restore. The former
 * POST /api/restore/first-run could never run (bootstrap creates the DB and
 * the encryption key before the server listens, so it always answered 409)
 * and was removed rather than kept as dead code behind security guards. On a
 * fresh install the operator finishes the one-time setup, then restores from
 * the Backup page — which runs through this authenticated route.
 */

import { existsSync } from 'node:fs';
import { type Request, type Response, Router, type Router as RouterType } from 'express';
import { childLogger } from '../logger.js';
import { requireAdmin, requireAuth, requirePasswordSet } from '../middleware/auth.js';
import { restoreLimiter } from '../middleware/rate-limit.js';
import { record } from '../services/audit.js';
import { RestoreError, restoreAndMark } from '../services/restore.js';

const log = childLogger('routes:restore');
export const restoreRouter: RouterType = Router();

/** Keep in sync with client_max_body_size for /api/restore in docker/nginx/*.conf. */
export const MAX_BACKUP_BYTES = 200 * 1024 * 1024; // 200MB

restoreRouter.post('/', restoreLimiter, requireAuth, requirePasswordSet, requireAdmin, async (req, res) => {
	await handleRestore(req, res);
});

/**
 * Read the raw body up to `limit` bytes. On overflow the request is destroyed
 * immediately so the rest of the upload is never buffered.
 */
export function readBodyLimited(req: Request, limit: number): Promise<Buffer | 'too_large'> {
	return new Promise((resolve, reject) => {
		const declared = Number(req.headers['content-length']);
		if (Number.isFinite(declared) && declared > limit) {
			resolve('too_large');
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		let settled = false;
		const onData = (chunk: Buffer) => {
			size += chunk.length;
			if (size > limit) {
				settled = true;
				req.off('data', onData);
				req.pause();
				chunks.length = 0;
				resolve('too_large');
				return;
			}
			chunks.push(chunk);
		};
		req.on('data', onData);
		req.on('end', () => {
			if (!settled) resolve(Buffer.concat(chunks));
		});
		req.on('error', (err) => {
			if (!settled) reject(err);
		});
	});
}

/**
 * In the image, s6 supervises the backend (service dir /run/service/backend)
 * and restarts it when it exits. Outside the image nothing would bring it
 * back, so it is never stopped there.
 */
function runningUnderS6(): boolean {
	return (
		process.env.CLOUDGATE_RESTART_AFTER_RESTORE !== 'false' && existsSync('/run/service/backend')
	);
}

async function handleRestore(req: Request, res: Response): Promise<void> {
	const passphrase = (req.headers['x-cloudgate-passphrase'] as string) ?? '';
	if (passphrase.length < 8) {
		res
			.status(400)
			.json({ error: 'Missing X-Cloudgate-Passphrase header (min 8 chars)', code: 'BAD_REQUEST' });
		return;
	}

	// Read raw body (the .cgbk file). This router is mounted before
	// express.json(), and expects application/octet-stream.
	let body: Buffer | 'too_large';
	try {
		body = await readBodyLimited(req, MAX_BACKUP_BYTES);
	} catch (err) {
		res.status(400).json({ error: `Upload failed: ${(err as Error).message}`, code: 'BAD_REQUEST' });
		return;
	}
	if (body === 'too_large') {
		// Close the connection: the client may still be sending the remainder.
		res.setHeader('Connection', 'close');
		res.status(413).json({
			error: `backup file exceeds ${MAX_BACKUP_BYTES / 1024 / 1024}MB limit`,
			code: 'PAYLOAD_TOO_LARGE',
		});
		res.on('finish', () => req.destroy());
		return;
	}

	if (body.length === 0) {
		res
			.status(400)
			.json({ error: 'Empty body — POST the .cgbk file as application/octet-stream', code: 'BAD_REQUEST' });
		return;
	}

	const force = req.query.force === 'true';

	try {
		const result = await restoreAndMark(body, passphrase, { force });
		log.warn({ files: result.files, bytes: result.bytes, force }, 'RESTORE COMPLETED');
		record({
			user_id: req.user?.id ?? null,
			action: 'backup.restored',
			entity_type: 'backup',
			ip: req.ip ?? null,
			meta: { files: result.files, force },
		});
		const willRestart = runningUnderS6();
		res.json({
			ok: true,
			files: result.files,
			bytes: result.bytes,
			restarting: willRestart,
			message: willRestart
				? 'Restore complete — CloudGate is restarting with the restored data. Log in again in a few seconds.'
				: 'Restore complete — restart the container to load the new data.',
		});
		// Restart so the restored secrets, DB and caches are what the process
		// serves — until then it would hold the pre-restore keys in memory. s6
		// brings the backend straight back up; its bootstrap runs migrations
		// against the restored DB.
		if (willRestart) {
			res.on('finish', () => {
				log.warn('Restarting backend to load the restored data');
				setTimeout(() => process.exit(0), 500).unref();
			});
		}
	} catch (err) {
		if (err instanceof RestoreError) {
			res.status(err.code === 'DATA_DIR_NOT_EMPTY' ? 409 : 400).json({
				error: err.message,
				code: err.code,
			});
			return;
		}
		log.error({ err: (err as Error).message }, 'Restore crashed');
		res.status(500).json({ error: 'Restore failed', code: 'RESTORE_FAILED' });
	}
}
