/**
 * ACME cert acquisition endpoint.
 *
 *   POST /api/acme/issue   { hostname, staging?: bool }
 *
 * Triggers an immediate cert issuance for a hostname owned by the user.
 * Used by the host form's "Acquire cert" button after creating a
 * local_nginx host. Renewals happen automatically via the cron in acme.ts.
 */

import { HostnameRegex } from '@cloudgate/shared';
import { Router, type Router as RouterType } from 'express';
import { z } from 'zod';
import { getDb } from '../db/db.js';
import { childLogger } from '../logger.js';
import { requireAuth, requirePasswordSet } from '../middleware/auth.js';
import { acquireCert } from '../services/acme.js';
import { deployHost } from '../services/host-deploy.js';
import { ownsHost } from './hosts.js';

const log = childLogger('routes:acme');
export const acmeRouter: RouterType = Router();

const IssueSchema = z.object({
	hostname: z
		.string()
		.min(3)
		.max(253)
		.regex(HostnameRegex, 'hostname must be a valid DNS name')
		.transform((h) => h.toLowerCase()),
	staging: z.boolean().optional(),
});

acmeRouter.post('/issue', requireAuth, requirePasswordSet, async (req, res) => {
	if (!req.user) {
		res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
		return;
	}
	const parsed = IssueSchema.safeParse(req.body);
	if (!parsed.success) {
		res.status(400).json({ error: 'Invalid payload', code: 'BAD_REQUEST' });
		return;
	}
	const { hostname, staging } = parsed.data;

	const knex = getDb();
	const host = await knex<{
		id: number;
		meta: string;
	}>('proxy_hosts')
		.where('hostname', hostname)
		.andWhere('mode', 'local_nginx')
		.first();
	// Same ownership rule as every other host route — and the same 404 for
	// "does not exist" and "belongs to someone else". Issuance overwrites the
	// host's cert fields, re-renders its nginx config and spends the domain's
	// shared Let's Encrypt quota, so it is not something any user may trigger
	// for any host.
	if (!host || !(await ownsHost(req.user.id, host.id))) {
		res.status(404).json({ error: 'No local_nginx host with that hostname', code: 'NOT_FOUND' });
		return;
	}

	try {
		const result = await acquireCert(hostname, { staging, userId: req.user.id });
		const meta: Record<string, unknown> = (() => {
			try {
				return typeof host.meta === 'string' ? JSON.parse(host.meta) : {};
			} catch {
				return {};
			}
		})();
		meta.cert_path = result.cert_path;
		meta.cert_key_path = result.key_path;
		meta.cert_expires_at = result.expires_at;

		await knex('proxy_hosts')
			.where({ id: host.id })
			.update({ meta: JSON.stringify(meta), updated_at: new Date().toISOString() });

		// Picks up the certificate from meta. A switched-off host stays off.
		await deployHost(host.id);

		log.info({ hostname, expires: result.expires_at }, 'Cert issued + nginx reloaded');
		res.json({ ok: true, expires_at: result.expires_at });
	} catch (err) {
		const msg = (err as Error).message;
		log.warn({ hostname, err: msg }, 'ACME issue failed');
		res.status(502).json({ error: msg, code: 'ACME_FAILED' });
	}
});
