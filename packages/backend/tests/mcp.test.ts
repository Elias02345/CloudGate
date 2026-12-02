/**
 * Route-level tests for /api/mcp.
 *
 * Mounts the same chain as index.ts (eager API-key auth, limiters, scope
 * guard, routers) on a real port, because MCP tools call the REST API back
 * over that port — authentication and scope are enforced there too.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let tmpDir: string;
let server: Server;
let base: string;
let adminKey: string;
let readKey: string;

beforeAll(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'cloudgate-mcp-'));
	process.env.CLOUDGATE_DATA_DIR = tmpDir;
	process.env.CLOUDGATE_INITIAL_ADMIN_PASSWORD = 'correct-horse-battery-staple';
	const { runBootstrap } = await import('../src/bootstrap.js');
	const status = await runBootstrap();
	if (!status.complete) throw new Error(`bootstrap failed: ${status.last_error}`);

	const { getDb } = await import('../src/db/db.js');
	await getDb()('users').update({ must_change_password: 0 });
	const user = await getDb()('users').first();
	const { createApiKey } = await import('../src/services/api-keys.js');
	adminKey = (await createApiKey({ user_id: user.id, name: 'agent', scope: 'admin' })).plaintext;
	readKey = (await createApiKey({ user_id: user.id, name: 'monitor', scope: 'read' })).plaintext;

	const { tryApiKey } = await import('../src/middleware/api-key.js');
	const { apiKeyLimiter, globalLimiter } = await import('../src/middleware/rate-limit.js');
	const { readScopeGuard } = await import('../src/middleware/scope-guard.js');
	const app = express();
	app.use('/api', async (req, _res, next) => {
		await tryApiKey(req);
		next();
	});
	app.use('/api', globalLimiter, apiKeyLimiter);
	app.use('/api', readScopeGuard);
	app.use(express.json());
	app.use('/api/health', (await import('../src/routes/health.js')).healthRouter);
	app.use('/api/hosts', (await import('../src/routes/hosts.js')).hostsRouter);
	app.use('/api/tunnels', (await import('../src/routes/tunnels.js')).tunnelsRouter);
	app.use('/api/audit', (await import('../src/routes/audit.js')).auditRouter);
	app.use('/api/mcp', (await import('../src/routes/mcp.js')).mcpRouter);

	server = app.listen(0, '127.0.0.1');
	await new Promise<void>((resolve) => server.once('listening', resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp`;
});

afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
	const { closeDb } = await import('../src/db/db.js');
	await closeDb();
	// biome-ignore lint/performance/noDelete: assigning undefined would set the string "undefined"
	delete process.env.CLOUDGATE_INITIAL_ADMIN_PASSWORD;
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

function post(body: unknown, key: string | null = adminKey, headers: Record<string, string> = {}) {
	return fetch(base, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			...(key ? { Authorization: `Bearer ${key}` } : {}),
			...headers,
		},
		body: JSON.stringify(body),
	});
}

async function rpc(method: string, params: unknown = {}, key = adminKey) {
	const res = await post({ jsonrpc: '2.0', id: 1, method, params }, key);
	expect(res.status).toBe(200);
	return (await res.json()) as { result?: any; error?: { code: number; message: string } };
}

async function call(name: string, args: unknown = {}, key = adminKey) {
	const { result } = await rpc('tools/call', { name, arguments: args }, key);
	return { isError: result.isError as boolean, text: result.content[0].text as string };
}

const newHost = {
	mode: 'local_nginx',
	hostname: 'app.example.com',
	forward_host: '192.168.1.10',
	forward_port: 8096,
};

describe('transport', () => {
	it('negotiates the protocol version', async () => {
		expect((await rpc('initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion).toBe(
			'2025-06-18'
		);
		expect((await rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion).toBe(
			'2025-11-25'
		);
	});

	it('answers notifications with 202 and GET with 405', async () => {
		expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
		const get = await fetch(base, { headers: { Authorization: `Bearer ${adminKey}` } });
		expect(get.status).toBe(405);
	});

	it('rejects missing keys, wrong keys and foreign origins', async () => {
		const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
		expect((await post(ping, null)).status).toBe(401);
		expect((await post(ping, 'cgk_nope_nope')).status).toBe(401);
		expect((await post(ping, adminKey, { Origin: 'https://evil.example' })).status).toBe(403);
	});

	it('reports unknown methods and tools as JSON-RPC errors', async () => {
		expect((await rpc('resources/list')).error?.code).toBe(-32601);
		expect((await rpc('tools/call', { name: 'drop_database' })).error?.code).toBe(-32602);
	});
});

describe('scopes', () => {
	it('lists write tools only for admin keys, each with a JSON schema', async () => {
		const admin = (await rpc('tools/list')).result.tools;
		const read = (await rpc('tools/list', {}, readKey)).result.tools;
		expect(admin.map((t: any) => t.name)).toContain('delete_host');
		expect(read.every((t: any) => t.annotations.readOnlyHint)).toBe(true);
		for (const t of admin) expect(t.inputSchema.type).toBe('object');
		const create = admin.find((t: any) => t.name === 'create_host').inputSchema;
		expect(create.required).toEqual(['hostname', 'forward_host', 'forward_port']);
	});

	it('refuses write tools for a read key', async () => {
		const result = await call('create_host', newHost, readKey);
		expect(result.isError).toBe(true);
		expect(result.text).toContain('INSUFFICIENT_SCOPE');
		expect((await call('list_hosts', {}, readKey)).text).toBe('{"hosts":[]}');
	});
});

describe('tools', () => {
	it('labels every result, errors included, as untrusted data', async () => {
		for (const params of [{ name: 'list_hosts' }, { name: 'get_host', arguments: { id: 9999 } }]) {
			const { result } = await rpc('tools/call', params);
			expect(result.content[1].text).toContain('untrusted data');
		}
	});

	it('creates, reports, disables and deletes a host through the REST rules', async () => {
		const created = await call('create_host', newHost);
		expect(created.isError).toBe(false);
		const { id } = JSON.parse(created.text).host;

		const status = await call('get_status', {}, readKey);
		expect(status.isError).toBe(false);
		expect(JSON.parse(status.text).hosts.total).toBe(1);

		expect(JSON.parse((await call('set_host_enabled', { id, enabled: false })).text).changed).toBe(true);
		expect(JSON.parse((await call('set_host_enabled', { id, enabled: false })).text).changed).toBe(false);

		const wrong = await call('delete_host', { id, confirm_hostname: 'other.example.com' });
		expect(wrong.isError).toBe(true);
		const deleted = await call('delete_host', { id, confirm_hostname: newHost.hostname });
		expect(deleted.isError).toBe(false);

		const log = JSON.parse((await call('get_audit_log', { action: 'mcp.delete_host' })).text);
		expect(log.total).toBe(1);
	});

	it('returns validation and API errors as tool errors', async () => {
		const injected = await call('create_host', { ...newHost, forward_host: 'a; return 200' });
		expect(injected.isError).toBe(true);
		expect(injected.text).toContain('forward_host');
		const missing = await call('get_host', { id: 9999 });
		expect(missing.isError).toBe(true);
		expect(missing.text).toContain('NOT_FOUND');
	});
});
