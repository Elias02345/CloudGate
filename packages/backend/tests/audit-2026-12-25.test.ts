/**
 * Regression tests for the findings of the 25 Dec 2026 audit (v0.11.0), each
 * driven through the real routes/services against a migrated database. The
 * login gateway's findings are covered in host-gateway.test.ts.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { generateSecret, generateSync } from 'otplib';
import { pinoHttp } from 'pino-http';
import { create as tarCreate } from 'tar';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let tmpDir: string;
let server: Server;
let base: string;
let session: string;
let adminKey: string;
let userId: number;
let userEmail: string;

const json = { 'Content-Type': 'application/json' };
const as = (token: string) => ({ ...json, Authorization: `Bearer ${token}` });
const post = (path: string, token: string, body: unknown = {}) =>
	fetch(`${base}${path}`, { method: 'POST', headers: as(token), body: JSON.stringify(body) });

beforeAll(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'cloudgate-audit-'));
	process.env.CLOUDGATE_DATA_DIR = tmpDir;
	process.env.CLOUDGATE_INITIAL_ADMIN_PASSWORD = 'unit-test-initial-pw-123456';
	const { runBootstrap } = await import('../src/bootstrap.js');
	const status = await runBootstrap();
	if (!status.complete) throw new Error(`bootstrap failed: ${status.last_error}`);

	const { getDb } = await import('../src/db/db.js');
	const { issueAccessToken } = await import('../src/services/auth.js');
	const { createApiKey } = await import('../src/services/api-keys.js');
	await getDb()('users').update({ must_change_password: 0 });
	const user = await getDb()('users').first();
	userId = user.id;
	userEmail = user.email;
	session = await issueAccessToken({ sub: String(userId), email: userEmail, is_admin: true });
	adminKey = (await createApiKey({ user_id: userId, name: 'k', scope: 'admin' })).plaintext;

	const app = express();
	app.use(express.json());
	app.use('/totp', (await import('../src/routes/totp.js')).totpRouter);
	app.use('/api-keys', (await import('../src/routes/api-keys.js')).apiKeysRouter);
	app.use('/hosts', (await import('../src/routes/hosts.js')).hostsRouter);
	app.use('/events', (await import('../src/routes/events.js')).eventsRouter);
	server = app.listen(0, '127.0.0.1');
	await new Promise<void>((resolve) => server.once('listening', resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	const { closeDb } = await import('../src/db/db.js');
	await closeDb();
	Reflect.deleteProperty(process.env, 'CLOUDGATE_INITIAL_ADMIN_PASSWORD');
	rmSync(tmpDir, { recursive: true, force: true });
});

describe('second factor', () => {
	it('cannot be managed with an API key', async () => {
		for (const path of ['/totp/setup', '/totp/enable', '/totp/disable']) {
			const res = await post(path, adminKey);
			expect(res.status).toBe(403);
			expect((await res.json()).code).toBe('BROWSER_ONLY');
		}
	});

	it('cannot be replaced while it is active', async () => {
		const { getDb } = await import('../src/db/db.js');
		const own = generateSecret();
		expect(
			(await post('/totp/enable', session, { secret: own, code: generateSync({ secret: own }) })).status
		).toBe(200);
		const before = (await getDb()('users').first()).totp_secret;

		const attacker = generateSecret();
		const res = await post('/totp/enable', session, {
			secret: attacker,
			code: generateSync({ secret: attacker }),
		});
		expect(res.status).toBe(400);
		expect((await res.json()).code).toBe('TOTP_ALREADY_ENABLED');
		expect((await getDb()('users').first()).totp_secret).toEqual(before);
	});
});

describe('API key responses', () => {
	it('never contain the key hash', async () => {
		const created = await (await post('/api-keys', session, { name: 'new', scope: 'read' })).json();
		const list = await (await fetch(`${base}/api-keys`, { headers: as(session) })).json();
		expect(list.keys.length).toBeGreaterThan(1);
		expect(created.key.prefix).toBeTruthy();
		for (const key of [created.key, ...list.keys]) expect(key).not.toHaveProperty('key_hash');
	});
});

describe('switched-off local_nginx hosts', () => {
	const conf = (id: number) => join(tmpDir, 'nginx', 'hosts', `${id}.conf`);

	async function addHost(over: Record<string, unknown> = {}): Promise<number> {
		const { getDb } = await import('../src/db/db.js');
		const now = new Date().toISOString();
		const [id] = await getDb()('proxy_hosts').insert({
			mode: 'local_nginx',
			hostname: `h${Math.random().toString(36).slice(2)}.example.test`,
			forward_scheme: 'http',
			forward_host: '192.168.1.50',
			forward_port: 8123,
			path_prefix: '/',
			enabled: 1,
			created_at: now,
			updated_at: now,
			...over,
		});
		mkdirSync(join(tmpDir, 'nginx', 'hosts'), { recursive: true });
		writeFileSync(conf(id as number), '# old config\n');
		return id as number;
	}

	it('are taken out of nginx before the toggle answers', async () => {
		const id = await addHost();
		const res = await post(`/hosts/${id}/toggle`, session);
		expect(await res.json()).toEqual({ enabled: false });
		expect(existsSync(conf(id))).toBe(false);
	});

	it('are not published again by a redeploy', async () => {
		const { deployHost } = await import('../src/services/host-deploy.js');
		const id = await addHost({ enabled: 0 });
		await deployHost(id);
		expect(existsSync(conf(id))).toBe(false);
	});

	it('are cleaned up at startup, and nothing else is touched', async () => {
		const { repairLocalNginxHosts } = await import('../src/services/host-deploy.js');
		const off = await addHost({ enabled: 0 });
		const on = await addHost();
		await repairLocalNginxHosts();
		expect(existsSync(conf(off))).toBe(false);
		expect(readFileSync(conf(on), 'utf8')).toBe('# old config\n');
	});
});

describe('event stream', () => {
	it('ends once the API key that opened it is revoked', async () => {
		const { createApiKey, revokeApiKey } = await import('../src/services/api-keys.js');
		const key = await createApiKey({ user_id: userId, name: 'sse', scope: 'read' });
		const { ticket } = await (await post('/events/ticket', key.plaintext)).json();

		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
		try {
			const res = await fetch(`${base}/events?ticket=${ticket}`);
			expect(res.status).toBe(200);
			await revokeApiKey(userId, key.row.id);
			vi.advanceTimersByTime(25_000);
			// Resolves only when the server ends the stream.
			expect(await res.text()).toContain('cloudgate-sse-open');
		} finally {
			vi.useRealTimers();
		}
		expect((await fetch(`${base}/events?ticket=${ticket}`)).status).toBe(401);
	});

	it('refuses a ticket from before a password change', async () => {
		const { getDb } = await import('../src/db/db.js');
		const { ticket } = await (await post('/events/ticket', session)).json();
		await getDb()('users').update({ tokens_valid_after: new Date(Date.now() + 5000).toISOString() });
		expect((await fetch(`${base}/events?ticket=${ticket}`)).status).toBe(401);
		await getDb()('users').update({ tokens_valid_after: null });
	});
});

describe('request log', () => {
	it('contains a query-string credential nowhere in the line', async () => {
		const { serialiseRequest } = await import('../src/services/log-hygiene.js');
		let line = '';
		const app = express();
		app.use(
			pinoHttp(
				{ serializers: { req: serialiseRequest } },
				{
					write: (s: string) => {
						line += s;
					},
				}
			)
		);
		app.get('/api/events', (req, res) => {
			// The handler itself must still see the real value.
			res.json({ ticket: req.query.ticket });
		});
		const s = app.listen(0, '127.0.0.1');
		await new Promise<void>((resolve) => s.once('listening', resolve));
		const res = await fetch(
			`http://127.0.0.1:${(s.address() as AddressInfo).port}/api/events?ticket=SECRETJWT`
		);
		expect(await res.json()).toEqual({ ticket: 'SECRETJWT' });
		await new Promise<void>((resolve) => s.close(() => resolve()));
		expect(line).toContain('/api/events');
		expect(line).not.toContain('SECRETJWT');
	});
});

describe('update archives', () => {
	async function archive(version: string | null): Promise<string> {
		const dir = mkdtempSync(join(tmpDir, 'rel-'));
		mkdirSync(join(dir, 'cloudgate', 'backend'), { recursive: true });
		writeFileSync(join(dir, 'cloudgate', 'backend', '.version'), '9.9.9');
		if (version) writeFileSync(join(dir, 'cloudgate', '.version'), `${version}\n`);
		const file = join(dir, 'a.tar.gz');
		await tarCreate({ gzip: true, cwd: dir, file }, ['cloudgate']);
		return file;
	}

	it('report the version that was signed, not the one in the file name', async () => {
		const { archiveVersion } = await import('../src/services/updater.js');
		expect(await archiveVersion(await archive('0.10.2'))).toBe('0.10.2');
		expect(await archiveVersion(await archive(null))).toBeNull();
	});

	it('are never installed over a newer version', async () => {
		const { triggerInstall } = await import('../src/services/updater.js');
		await expect(triggerInstall('v0.0.1')).rejects.toThrow(/downgrade/i);
	});
});

describe('publishing CloudGate through its own local_nginx host', () => {
	it('sends the real client address, never the one the visitor claims', async () => {
		const { renderHostConfig } = await import('../src/services/nginx-config.js');
		const host = {
			id: 1,
			hostname: 'cg.example.test',
			forward_scheme: 'http',
			forward_host: '127.0.0.1',
			forward_port: 8080,
			path_prefix: '/',
			no_tls_verify: false,
		};
		for (const forwarded_headers of ['standard', 'client_ip_only', 'strip'] as const) {
			const self = await renderHostConfig({ ...host, forwarded_headers });
			expect(self.match(/proxy_set_header CF-Connecting-IP .*/g)).toEqual([
				'proxy_set_header CF-Connecting-IP $remote_addr;',
			]);
		}
		// Other origins may sit behind Cloudflare and need the header as it came.
		expect(await renderHostConfig({ ...host, forward_host: '192.168.1.5' })).not.toContain(
			'CF-Connecting-IP $remote_addr'
		);
	});
});
