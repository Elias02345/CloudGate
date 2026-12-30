/**
 * Self-update routes.
 *
 *   GET  /                — current updater status
 *   POST /check           — force an immediate check
 *   POST /install         — trigger install of the latest known version
 *   POST /settings        — change channel + mode
 */

import { Router, type Router as RouterType } from 'express';
import { z } from 'zod';
import { getConfig } from '../config.js';
import { requireAdmin, requireAuth, requirePasswordSet } from '../middleware/auth.js';
import { checkImageDrift } from '../services/image-drift.js';
import {
	getStatus,
	readLastUpdateMarker,
	readUpdateLog,
	triggerCheck,
	triggerInstall,
	updateChannel,
} from '../services/updater.js';

export const updatesRouter: RouterType = Router();

updatesRouter.get('/', requireAuth, requirePasswordSet, async (_req, res) => {
	// image_drift: fixes this installation cannot get from a self-update
	// because they live in the container image (services/image-drift.ts).
	// The web UI shows the operator how to pull a new image while it is set.
	const drift = checkImageDrift();
	res.json({ ...getStatus(), image_drift: { stale: drift.stale, codes: drift.codes } });
});

updatesRouter.post('/check', requireAuth, requirePasswordSet, async (_req, res) => {
	// Platform-managed installs (CLOUDGATE_DISABLE_UPDATES) — nothing to
	// check, and triggerCheck() already no-ops, but skip the GitHub round
	// trip and just report the (unchanged) status.
	if (getConfig().CLOUDGATE_DISABLE_UPDATES) {
		res.json(getStatus());
		return;
	}
	await triggerCheck();
	res.json(getStatus());
});

// Strict SemVer-ish shape: optional leading "v", MAJOR.MINOR.PATCH, optional
// "-prerelease" suffix. This value ends up in filesystem paths and shell args
// (see services/updater.ts#triggerInstall and docker/apply-update.sh), so it
// must never contain "/", "..", or other path metacharacters.
// Kept in sync in THREE places — updates.ts, updater.ts, apply-update.sh —
// changing one is a prompt to update the other two.
const VERSION_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const InstallSchema = z.object({
	version: z.string().min(1).regex(VERSION_RE),
});

updatesRouter.post('/install', requireAuth, requirePasswordSet, requireAdmin, async (req, res) => {
	const parsed = InstallSchema.safeParse(req.body);
	if (!parsed.success) {
		res.status(400).json({ error: 'Missing or invalid version', code: 'BAD_REQUEST' });
		return;
	}
	try {
		await triggerInstall(parsed.data.version);
		res.json({ ok: true, message: 'Install dispatched — container will restart shortly' });
	} catch (err) {
		const disabled = getConfig().CLOUDGATE_DISABLE_UPDATES;
		res.status(disabled ? 409 : 500).json({
			error: (err as Error).message,
			code: disabled ? 'UPDATES_DISABLED' : 'UPDATE_FAILED',
		});
	}
});

const SettingsSchema = z.object({
	channel: z.enum(['stable', 'prerelease', 'nightly', 'disabled']),
	mode: z.enum(['auto', 'notify', 'scheduled']),
});

updatesRouter.post('/settings', requireAuth, requirePasswordSet, requireAdmin, async (req, res) => {
	const parsed = SettingsSchema.safeParse(req.body);
	if (!parsed.success) {
		res.status(400).json({ error: 'Invalid settings', code: 'BAD_REQUEST', details: parsed.error.flatten() });
		return;
	}
	await updateChannel(parsed.data.channel, parsed.data.mode);
	res.json(getStatus());
});

/**
 * Tail of /data/logs/update-history.log. Frontend uses this AFTER the
 * backend restart to replay what the apply-update.sh script did while
 * the backend was down.
 */
updatesRouter.get('/log', requireAuth, requirePasswordSet, async (req, res) => {
	const lines = Math.max(1, Math.min(2000, Number.parseInt(String(req.query.lines ?? '300'), 10) || 300));
	const result = await readUpdateLog(lines);
	res.json(result);
});

/**
 * Latest /data/updates/.last-update-*.json marker. Frontend reads this
 * after reconnect to confirm `succeeded` / `rolled_back` / `failed`.
 */
updatesRouter.get('/last', requireAuth, requirePasswordSet, async (_req, res) => {
	const marker = await readLastUpdateMarker();
	if (!marker) {
		res.status(404).json({ error: 'No previous update marker', code: 'NOT_FOUND' });
		return;
	}
	res.json(marker);
});
