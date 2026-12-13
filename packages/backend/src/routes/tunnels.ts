/**
 * Tunnel routes.
 *
 *   POST   /            — create a tunnel (provider-aware)
 *   GET    /            — list tunnels owned by user (cloudflared + playit)
 *   DELETE /:id         — stop daemon + provider-specific cleanup
 *   POST   /:id/restart — stop + start
 *   GET    /:id/logs    — last N daemon log lines
 *   GET    /:id/config  — rendered cloudflared yaml + host cross-check
 *   POST   /:id/redeploy-all — re-render config + redeploy all hosts
 */

import { randomBytes } from 'node:crypto';
import {
	CreateTunnelRequestSchema,
	type TunnelProviderName,
	UpdateCloudflaredNetworkSettingsSchema,
} from '@cloudgate/shared';
import { Router, type Router as RouterType } from 'express';
import { z } from 'zod';
import { getDb } from '../db/db.js';
import { childLogger } from '../logger.js';
import { audit } from '../middleware/audit.js';
import { requireAdmin, requireAuth, requirePasswordSet } from '../middleware/auth.js';
import { decryptCredentials, getAccountById } from '../services/cf-account.js';
import { CloudflareApiError, clientFor } from '../services/cloudflare-client.js';
import { encryptJson } from '../services/crypto.js';
import { deployHost } from '../services/host-deploy.js';
import { getAccountById as getPlayitAccountById } from '../services/playit-account.js';
import {
	logsOf as managerLogs,
	statusOf as managerStatus,
	reloadTunnel,
	startTunnel,
	stopTunnel,
} from '../services/tunnel-manager.js';
import { readCurrentConfig } from '../services/tunnel-providers/cloudflared/config-writer.js';
import {
	getCloudflaredNetworkSettings,
	setCloudflaredNetworkSettings,
} from '../services/tunnel-providers/cloudflared/network-settings.js';
import type { CloudflaredProvider } from '../services/tunnel-providers/cloudflared/provider.js';
import { getProvider } from '../services/tunnel-providers/index.js';
import { destroyTunnel } from '../services/tunnel-teardown.js';

const log = childLogger('routes:tunnels');
export const tunnelsRouter: RouterType = Router();

interface TunnelRow {
	id: number;
	cloudflare_account_id: number | null;
	playit_account_id: number | null;
	provider: string | null;
	tunnel_id: string;
	name: string;
	account_tag: string | null;
	credentials_path: string | null;
	provider_meta: string | null;
	status: string;
	last_status_at: string | null;
	created_at: string;
}

function publicTunnel(row: TunnelRow): {
	id: number;
	provider: TunnelProviderName;
	cloudflare_account_id: number | null;
	playit_account_id: number | null;
	tunnel_id: string;
	name: string;
	account_tag: string | null;
	status: string;
	live_status: string;
	last_status_at: string | null;
	created_at: string;
	last_error: string | null;
	recovery_needed: boolean;
} {
	const providerName = (row.provider ?? 'cloudflared') as TunnelProviderName;
	let metaError: string | null = null;
	let recoveryNeeded = false;
	try {
		const meta = JSON.parse(row.provider_meta || '{}') as { last_error?: string; recovery_needed?: boolean };
		metaError = meta.last_error ?? null;
		recoveryNeeded = Boolean(meta.recovery_needed);
	} catch {
		/* invalid JSON — leave error null */
	}
	return {
		id: row.id,
		provider: providerName,
		cloudflare_account_id: row.cloudflare_account_id,
		playit_account_id: row.playit_account_id,
		tunnel_id: row.tunnel_id,
		name: row.name,
		account_tag: row.account_tag,
		status: row.status,
		live_status: managerStatus(row.id, providerName),
		last_status_at: row.last_status_at,
		created_at: row.created_at,
		last_error: metaError,
		recovery_needed: recoveryNeeded,
	};
}

// ---------------------------------------------------------------------------
// GET/PUT /network — global cloudflared transport settings (VPN compatibility).
// Defined before any /:id route. PUT restarts running cloudflared tunnels.
// ---------------------------------------------------------------------------
tunnelsRouter.get('/network', requireAuth, requirePasswordSet, async (_req, res) => {
	res.json(await getCloudflaredNetworkSettings());
});

tunnelsRouter.put(
	'/network',
	requireAuth,
	requirePasswordSet,
	requireAdmin,
	audit({
		action: 'tunnel.network_settings_updated',
		entityType: 'tunnel',
		meta: (req) => ({ protocol: req.body?.protocol, edge_ip_version: req.body?.edge_ip_version }),
	}),
	async (req, res) => {
		const parsed = UpdateCloudflaredNetworkSettingsSchema.safeParse(req.body);
		if (!parsed.success) {
			res.status(400).json({ error: 'Invalid network settings', code: 'BAD_REQUEST' });
			return;
		}
		const settings = await setCloudflaredNetworkSettings(parsed.data);
		await (getProvider('cloudflared') as CloudflaredProvider).restartAll();
		res.json(settings);
	}
);

// ---------------------------------------------------------------------------
// POST /
// ---------------------------------------------------------------------------
tunnelsRouter.post(
	'/',
	requireAuth,
	requirePasswordSet,
	audit({
		action: 'tunnel.created',
		entityType: 'tunnel',
		meta: (req) => ({ name: req.body?.name, provider: req.body?.provider ?? 'cloudflared' }),
	}),
	async (req, res) => {
		if (!req.user) {
			res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
			return;
		}
		const parsed = CreateTunnelRequestSchema.safeParse(req.body);
		if (!parsed.success) {
			res
				.status(400)
				.json({ error: 'Invalid payload', code: 'BAD_REQUEST', details: parsed.error.flatten() });
			return;
		}

		if (parsed.data.provider === 'playit') {
			await createPlayitTunnel(req, res, parsed.data);
			return;
		}
		await createCloudflaredTunnel(req, res, parsed.data);
	}
);

async function createCloudflaredTunnel(
	req: import('express').Request,
	res: import('express').Response,
	input: { cloudflare_account_id?: number; name: string }
): Promise<void> {
	if (!req.user) {
		res.status(401).json({ error: 'Unauthenticated', code: 'UNAUTHENTICATED' });
		return;
	}
	if (!input.cloudflare_account_id) {
		res.status(400).json({ error: 'cloudflared tunnels require cloudflare_account_id', code: 'BAD_REQUEST' });
		return;
	}
	const account = await getAccountById(input.cloudflare_account_id, req.user.id);
	if (!account) {
		res.status(404).json({ error: 'Cloudflare account not found', code: 'NOT_FOUND' });
		return;
	}

	const creds = decryptCredentials(account);
	if (creds.type !== 'api_token') {
		res.status(400).json({ error: 'Tunnel create requires api_token auth', code: 'CF_UNSUPPORTED_AUTH' });
		return;
	}

	const tunnelSecret = randomBytes(32).toString('base64');
	try {
		const cf = clientFor(creds.token);
		// biome-ignore lint/suspicious/noExplicitAny: SDK types are loose around tunnel_secret param
		const created = (await (cf.zeroTrust.tunnels.cloudflared as any).create({
			account_id: account.account_tag,
			name: input.name,
			tunnel_secret: tunnelSecret,
			config_src: 'local',
		})) as { id: string; name: string };

		const knex = getDb();
		const now = new Date().toISOString();
		const encryptedSecret = encryptJson({ type: 'tunnel', secret: tunnelSecret });
		const [id] = await knex('tunnels').insert({
			cloudflare_account_id: account.id,
			provider: 'cloudflared',
			provider_meta: '{}',
			tunnel_id: created.id,
			name: created.name,
			account_tag: account.account_tag,
			encrypted_tunnel_secret: encryptedSecret,
			credentials_path: '',
			status: 'starting',
			last_status_at: now,
			created_at: now,
		});

		await startTunnel(Number(id));
		const row = await knex<TunnelRow>('tunnels').where({ id }).first();
		if (!row) throw new Error('inserted tunnel disappeared');
		log.info({ id, name: created.name, tunnel_id: created.id }, 'cloudflared tunnel created + started');
		res.status(201).json({ tunnel: publicTunnel(row) });
	} catch (err) {
		if (err instanceof CloudflareApiError) {
			res.status(err.status === 401 ? 400 : 502).json({ error: err.message, code: err.code });
			return;
		}
		const e = err as { status?: number; message?: string; code?: string };
		log.error({ err: e.message }, 'cloudflared tunnel create failed');
		res.status(e.status ?? 500).json({
			error: e.message ?? 'Tunnel creation failed',
			code: e.code ?? 'TUNNEL_CREATE_FAILED',
		});
	}
}

async function createPlayitTunnel(
	req: import('express').Request,
	res: import('express').Response,
	input: { playit_account_id?: number; name: string }
): Promise<void> {
	if (!req.user) {
		res.status(401).json({ error: 'Unauthenticated', code: 'UNAUTHENTICATED' });
		return;
	}
	if (!input.playit_account_id) {
		res.status(400).json({ error: 'playit tunnels require playit_account_id', code: 'BAD_REQUEST' });
		return;
	}
	const account = await getPlayitAccountById(input.playit_account_id, req.user.id);
	if (!account) {
		res.status(404).json({ error: 'Playit account not found', code: 'NOT_FOUND' });
		return;
	}

	const knex = getDb();
	const now = new Date().toISOString();
	// Playit "tunnel" rows are wrappers around an account — the actual port
	// mappings get created via addHost() per-host. tunnel_id is a synthetic
	// identifier we generate so cross-table joins work; no Playit API call.
	const playitTunnelId = `playit-${account.id}-${Date.now().toString(36)}`;
	const meta = { playit_account_id: account.id, hosts: {} };
	const [id] = await knex('tunnels').insert({
		cloudflare_account_id: null,
		playit_account_id: account.id,
		provider: 'playit',
		provider_meta: JSON.stringify(meta),
		tunnel_id: playitTunnelId,
		name: input.name,
		account_tag: null,
		encrypted_tunnel_secret: null,
		credentials_path: null,
		status: 'starting',
		last_status_at: now,
		created_at: now,
	});

	try {
		await startTunnel(Number(id));
	} catch (err) {
		log.warn({ err: (err as Error).message, id }, 'Playit tunnel start failed (recording but continuing)');
	}

	const row = await knex<TunnelRow>('tunnels').where({ id }).first();
	if (!row) throw new Error('inserted tunnel disappeared');
	log.info({ id, name: input.name, account_id: account.id }, 'playit tunnel created + started');
	res.status(201).json({ tunnel: publicTunnel(row) });
}

// ---------------------------------------------------------------------------
// GET /
// ---------------------------------------------------------------------------
tunnelsRouter.get('/', requireAuth, requirePasswordSet, async (req, res) => {
	if (!req.user) {
		res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
		return;
	}
	const knex = getDb();
	const rows = await knex<TunnelRow>('tunnels')
		.leftJoin('cloudflare_accounts', 'cloudflare_accounts.id', 'tunnels.cloudflare_account_id')
		.leftJoin('playit_accounts', 'playit_accounts.id', 'tunnels.playit_account_id')
		.where((b) => {
			b.where('cloudflare_accounts.user_id', req.user?.id).orWhere('playit_accounts.user_id', req.user?.id);
		})
		.select(
			'tunnels.id',
			'tunnels.cloudflare_account_id',
			'tunnels.playit_account_id',
			'tunnels.provider',
			'tunnels.tunnel_id',
			'tunnels.name',
			'tunnels.account_tag',
			'tunnels.credentials_path',
			'tunnels.provider_meta',
			'tunnels.status',
			'tunnels.last_status_at',
			'tunnels.created_at'
		);
	res.json({ tunnels: rows.map(publicTunnel) });
});

// Helper: find tunnel by id ensuring the user owns it (via either provider's account).
export async function findOwnedTunnel(userId: number, id: number): Promise<TunnelRow | null> {
	const knex = getDb();
	const row = await knex<TunnelRow>('tunnels')
		.leftJoin('cloudflare_accounts', 'cloudflare_accounts.id', 'tunnels.cloudflare_account_id')
		.leftJoin('playit_accounts', 'playit_accounts.id', 'tunnels.playit_account_id')
		.where('tunnels.id', id)
		.andWhere((b) => {
			b.where('cloudflare_accounts.user_id', userId).orWhere('playit_accounts.user_id', userId);
		})
		.select('tunnels.*')
		.first();
	return row ?? null;
}

// ---------------------------------------------------------------------------
// DELETE /:id
// ---------------------------------------------------------------------------
tunnelsRouter.delete(
	'/:id',
	requireAuth,
	requirePasswordSet,
	audit({
		action: 'tunnel.deleted',
		entityType: 'tunnel',
		entityId: (req) => Number.parseInt(String(req.params.id ?? ''), 10) || null,
	}),
	async (req, res) => {
		if (!req.user) {
			res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
			return;
		}
		const id = Number.parseInt(String(req.params.id ?? ''), 10);
		if (!Number.isFinite(id)) {
			res.status(400).json({ error: 'Invalid id', code: 'BAD_REQUEST' });
			return;
		}
		const row = await findOwnedTunnel(req.user.id, id);
		if (!row) {
			res.status(404).json({ error: 'Tunnel not found', code: 'NOT_FOUND' });
			return;
		}

		// Stop the daemon, clean up upstream, then delete the row. Shared with
		// account deletion, which reaches the same tunnels by cascade.
		await destroyTunnel(row, req.user.id);
		res.status(204).end();
	}
);

// ---------------------------------------------------------------------------
// POST /:id/restart
// ---------------------------------------------------------------------------
tunnelsRouter.post('/:id/restart', requireAuth, requirePasswordSet, async (req, res) => {
	if (!req.user) {
		res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
		return;
	}
	const id = Number.parseInt(String(req.params.id ?? ''), 10);
	const row = await findOwnedTunnel(req.user.id, id);
	if (!row) {
		res.status(404).json({ error: 'Tunnel not found', code: 'NOT_FOUND' });
		return;
	}
	await stopTunnel(id);
	await startTunnel(id);
	res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// POST /:id/force-sync
//
// "Everything looks right in the UI but my hostnames return 404" recovery.
// Tears the daemon down completely (drops cached process state so a stale
// tunnelUuid from a prior Recreate can't survive), re-renders config from
// the current DB, spawns fresh, then re-deploys every host so DNS records
// re-converge on the current tunnel UUID.
//
// Idempotent and safe to spam.
// ---------------------------------------------------------------------------
tunnelsRouter.post(
	'/:id/force-sync',
	requireAuth,
	requirePasswordSet,
	audit({
		action: 'tunnel.force_sync',
		entityType: 'tunnel',
		entityId: (req) => Number.parseInt(String(req.params.id ?? ''), 10) || null,
	}),
	async (req, res) => {
		if (!req.user) {
			res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
			return;
		}
		const id = Number.parseInt(String(req.params.id ?? ''), 10);
		const row = await findOwnedTunnel(req.user.id, id);
		if (!row) {
			res.status(404).json({ error: 'Tunnel not found', code: 'NOT_FOUND' });
			return;
		}

		// Full teardown — stop() drops the proc from the provider's cache
		// (fix in CloudflaredProvider.stop). The next start() builds a
		// fresh CloudflaredProcess with the current DB state, including
		// the current tunnel UUID.
		try {
			await stopTunnel(id);
		} catch (err) {
			log.warn({ err: (err as Error).message }, 'force-sync stop failed (continuing)');
		}
		try {
			await startTunnel(id);
		} catch (err) {
			log.warn({ err: (err as Error).message }, 'force-sync start failed (continuing)');
		}

		// Re-deploy every host so DNS records refresh to the (possibly
		// new) tunnel UUID. Mirrors the redeploy-all behaviour but the
		// caller doesn't need to chain two requests.
		const knex = getDb();
		const hosts = await knex('proxy_hosts')
			.where({ tunnel_id: id, mode: 'cloudflare_tunnel' })
			.select('id', 'hostname');
		let ok = 0;
		let failed = 0;
		const errors: Array<{ hostname: string; error: string }> = [];
		for (const host of hosts) {
			try {
				await deployHost(host.id);
				ok++;
			} catch (err) {
				failed++;
				errors.push({ hostname: host.hostname, error: (err as Error).message });
			}
		}
		res.json({ ok: true, hosts_total: hosts.length, hosts_redeployed: ok, host_errors: errors });
	}
);

// ---------------------------------------------------------------------------
// GET /:id/logs
// ---------------------------------------------------------------------------
tunnelsRouter.get('/:id/logs', requireAuth, requirePasswordSet, async (req, res) => {
	if (!req.user) {
		res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
		return;
	}
	const id = Number.parseInt(String(req.params.id ?? ''), 10);
	const row = await findOwnedTunnel(req.user.id, id);
	if (!row) {
		res.status(404).json({ error: 'Tunnel not found', code: 'NOT_FOUND' });
		return;
	}
	res.json({ logs: managerLogs(id, 200, (row.provider ?? 'cloudflared') as TunnelProviderName) });
});

// ---------------------------------------------------------------------------
// GET /:id/config — cloudflared only; Playit returns provider_meta snapshot
// ---------------------------------------------------------------------------
tunnelsRouter.get('/:id/config', requireAuth, requirePasswordSet, async (req, res) => {
	if (!req.user) {
		res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
		return;
	}
	const id = Number.parseInt(String(req.params.id ?? ''), 10);
	const row = await findOwnedTunnel(req.user.id, id);
	if (!row) {
		res.status(404).json({ error: 'Tunnel not found', code: 'NOT_FOUND' });
		return;
	}

	const knex = getDb();
	const hosts = await knex('proxy_hosts')
		.where({ tunnel_id: id, mode: 'cloudflare_tunnel' })
		.select(
			'id',
			'hostname',
			'protocol',
			'forward_scheme',
			'forward_host',
			'forward_port',
			'enabled',
			'edge_endpoint',
			'last_deployed_at',
			'last_error'
		);

	const provider = (row.provider ?? 'cloudflared') as TunnelProviderName;
	if (provider === 'cloudflared') {
		const yaml = await readCurrentConfig();
		res.json({
			tunnel: { id: row.id, tunnel_id: row.tunnel_id, name: row.name, provider },
			hosts,
			yaml,
		});
		return;
	}

	// Playit: surface the provider_meta JSON for transparency.
	res.json({
		tunnel: { id: row.id, tunnel_id: row.tunnel_id, name: row.name, provider },
		hosts,
		provider_meta: safeJson(row.provider_meta),
	});
});

function safeJson(s: string | null): unknown {
	if (!s) return null;
	try {
		return JSON.parse(s);
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// POST /:id/redeploy-all
// ---------------------------------------------------------------------------
tunnelsRouter.post('/:id/redeploy-all', requireAuth, requirePasswordSet, async (req, res) => {
	if (!req.user) {
		res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
		return;
	}
	const id = Number.parseInt(String(req.params.id ?? ''), 10);
	const row = await findOwnedTunnel(req.user.id, id);
	if (!row) {
		res.status(404).json({ error: 'Tunnel not found', code: 'NOT_FOUND' });
		return;
	}

	const knex = getDb();
	const hosts = await knex('proxy_hosts')
		.where({ tunnel_id: id, mode: 'cloudflare_tunnel' })
		.select('id', 'hostname');

	let ok = 0;
	let failed = 0;
	const errors: Array<{ hostname: string; error: string }> = [];

	try {
		await reloadTunnel(id);
	} catch (err) {
		log.warn({ err: (err as Error).message }, 'redeploy-all: reload failed (continuing)');
	}

	for (const host of hosts) {
		try {
			await deployHost(host.id);
			ok++;
		} catch (err) {
			failed++;
			errors.push({ hostname: host.hostname, error: (err as Error).message });
		}
	}

	res.json({ ok, failed, errors });
});

// ---------------------------------------------------------------------------
// POST /:id/recreate
//
// Recovery flow for cloudflared tunnels whose credentials were lost (DB
// corruption after a botched upgrade, restored from incomplete backup,
// etc). Creates a NEW Cloudflare tunnel under the SAME account and swaps
// the UUID + secret on the row. Hosts attached to the tunnel keep their
// configuration; the next deploy refreshes DNS records to point at the
// new UUID's cfargotunnel.com.
//
// The old CF tunnel is best-effort deleted on the CF side; if it's
// orphaned (e.g. user already deleted it via dashboard) we proceed.
// ---------------------------------------------------------------------------
tunnelsRouter.post(
	'/:id/recreate',
	requireAuth,
	requirePasswordSet,
	audit({
		action: 'tunnel.recreated',
		entityType: 'tunnel',
		entityId: (req) => Number.parseInt(String(req.params.id ?? ''), 10) || null,
	}),
	async (req, res) => {
		if (!req.user) {
			res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
			return;
		}
		const id = Number.parseInt(String(req.params.id ?? ''), 10);
		const row = await findOwnedTunnel(req.user.id, id);
		if (!row) {
			res.status(404).json({ error: 'Tunnel not found', code: 'NOT_FOUND' });
			return;
		}
		if (row.provider !== 'cloudflared') {
			res.status(400).json({
				error: 'recreate only applies to cloudflared tunnels',
				code: 'WRONG_PROVIDER',
			});
			return;
		}
		if (!row.cloudflare_account_id) {
			res.status(400).json({
				error:
					'Tunnel has no Cloudflare account binding to recreate against. Delete + recreate from scratch instead.',
				code: 'NO_CF_ACCOUNT',
			});
			return;
		}

		const account = await getAccountById(row.cloudflare_account_id, req.user.id);
		if (!account) {
			res.status(404).json({ error: 'Cloudflare account not found', code: 'NOT_FOUND' });
			return;
		}
		const creds = decryptCredentials(account);
		if (creds.type !== 'api_token') {
			res.status(400).json({ error: 'recreate requires api_token auth', code: 'CF_UNSUPPORTED_AUTH' });
			return;
		}

		// Stop the broken daemon (no-op if it's not running).
		try {
			await stopTunnel(id);
		} catch {
			/* ignore — daemon may not even have started */
		}

		// Best-effort delete of the old CF tunnel. Doesn't matter if it 404s.
		if (row.tunnel_id && row.account_tag) {
			try {
				const cf = clientFor(creds.token);
				// biome-ignore lint/suspicious/noExplicitAny: SDK types
				await (cf.zeroTrust.tunnels.cloudflared as any).delete(row.tunnel_id, {
					account_id: row.account_tag,
				});
			} catch (err) {
				log.warn(
					{ err: (err as Error).message, old_uuid: row.tunnel_id },
					'old CF tunnel delete failed during recreate (continuing)'
				);
			}
		}

		// Create the replacement tunnel.
		const newSecret = randomBytes(32).toString('base64');
		let created: { id: string; name: string };
		try {
			const cf = clientFor(creds.token);
			// biome-ignore lint/suspicious/noExplicitAny: SDK types
			created = (await (cf.zeroTrust.tunnels.cloudflared as any).create({
				account_id: account.account_tag,
				name: row.name,
				tunnel_secret: newSecret,
				config_src: 'local',
			})) as { id: string; name: string };
		} catch (err) {
			if (err instanceof CloudflareApiError) {
				res.status(502).json({ error: err.message, code: err.code });
				return;
			}
			res.status(502).json({
				error: (err as Error).message,
				code: 'TUNNEL_CREATE_FAILED',
			});
			return;
		}

		// Swap UUID + secret in place. Hosts keep their tunnel_id (DB row id),
		// only the underlying CF UUID changes.
		const knex = getDb();
		const encryptedSecret = encryptJson({ type: 'tunnel', secret: newSecret });
		const now = new Date().toISOString();
		await knex('tunnels').where({ id }).update({
			tunnel_id: created.id,
			account_tag: account.account_tag,
			encrypted_tunnel_secret: encryptedSecret,
			credentials_path: '', // will be re-rendered on startTunnel
			status: 'starting',
			last_status_at: now,
			provider_meta: '{}', // clears the "needs relink" error
		});

		// Start the new daemon and re-deploy every host so DNS records update
		// to the new UUID's cfargotunnel.com.
		try {
			await startTunnel(id);
		} catch (err) {
			log.warn({ err: (err as Error).message }, 'startTunnel after recreate failed');
		}

		const hosts = await knex('proxy_hosts')
			.where({ tunnel_id: id, mode: 'cloudflare_tunnel' })
			.select('id', 'hostname');
		let redeployedOk = 0;
		const errors: Array<{ hostname: string; error: string }> = [];
		for (const host of hosts) {
			try {
				await deployHost(host.id);
				redeployedOk++;
			} catch (err) {
				errors.push({ hostname: host.hostname, error: (err as Error).message });
			}
		}

		log.info(
			{ tunnelDbId: id, old_uuid: row.tunnel_id, new_uuid: created.id, hosts: hosts.length },
			'cloudflared tunnel recreated'
		);
		res.json({
			ok: true,
			old_uuid: row.tunnel_id,
			new_uuid: created.id,
			hosts_total: hosts.length,
			hosts_redeployed: redeployedOk,
			host_errors: errors,
		});
	}
);

// The UpdateHostSchema still applies to PUT /:id but we want it self-contained;
// re-export the unused z so eslint doesn't flag the import elsewhere.
void z;
