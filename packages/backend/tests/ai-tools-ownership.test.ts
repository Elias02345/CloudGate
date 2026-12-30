/**
 * Audit finding #6: the AI assistant's tools took raw ids and skipped the
 * ownership checks every HTTP route performs. A prompt-injected model (a
 * crafted tunnel log line, say) could read, toggle or delete another user's
 * hosts and restart their tunnels by guessing integer ids. And delete_host ran
 * without confirmation in autonomous mode.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let tmpDir: string;
let ownerId: number;
let otherId: number;
let otherHostId: number;
let otherTunnelId: number;
let ownHostId: number;

beforeAll(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'cloudgate-ai-own-'));
	process.env.CLOUDGATE_DATA_DIR = tmpDir;
	const { runBootstrap } = await import('../src/bootstrap.js');
	const status = await runBootstrap();
	if (!status.complete) throw new Error(`bootstrap failed: ${status.last_error}`);

	const { getDb } = await import('../src/db/db.js');
	const knex = getDb();
	const now = new Date().toISOString();
	const user = (email: string) => ({
		email,
		password_hash: 'x',
		name: email,
		is_admin: 1,
		must_change_password: 0,
		created_at: now,
		updated_at: now,
	});
	[ownerId] = await knex('users').insert(user('owner@test.local'));
	[otherId] = await knex('users').insert(user('other@test.local'));

	const seed = async (userId: number, label: string) => {
		const [accountId] = await knex('cloudflare_accounts').insert({
			user_id: userId,
			label,
			auth_type: 'api_token',
			encrypted_credentials: Buffer.from('{}'),
			account_tag: `tag-${label}`,
			created_at: now,
		});
		const [tunnelId] = await knex('tunnels').insert({
			cloudflare_account_id: accountId,
			provider: 'cloudflared',
			tunnel_id: `uuid-${label}`,
			name: `tunnel-${label}`,
			account_tag: `tag-${label}`,
			encrypted_tunnel_secret: Buffer.from('{}'),
			credentials_path: `/data/cloudflared/uuid-${label}.json`,
			created_at: now,
		});
		const [hostId] = await knex('proxy_hosts').insert({
			tunnel_id: tunnelId,
			mode: 'cloudflare_tunnel',
			hostname: `${label}.example.com`,
			forward_scheme: 'http',
			forward_host: '127.0.0.1',
			forward_port: 8080,
			created_at: now,
			updated_at: now,
		});
		return { tunnelId, hostId };
	};
	ownHostId = (await seed(ownerId, 'mine')).hostId;
	({ tunnelId: otherTunnelId, hostId: otherHostId } = await seed(otherId, 'theirs'));
}, 60_000);

afterAll(async () => {
	const { closeDb } = await import('../src/db/db.js');
	await closeDb();
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

async function run(name: string, args: Record<string, unknown>) {
	const { execTool, getTool } = await import('../src/services/ai-tools.js');
	const tool = getTool(name);
	if (!tool) throw new Error(`no tool ${name}`);
	return execTool(tool, args, { user_id: ownerId, autonomy: 'autonomous', ip: null });
}

describe('AI tools — ownership', () => {
	it("get_host refuses another user's host", async () => {
		const r = await run('get_host', { id: otherHostId });
		expect(r.error).toMatch(/not found/i);
	});

	it('get_host returns the caller’s own host without the raw row', async () => {
		const r = await run('get_host', { id: ownHostId });
		expect(r.error).toBeUndefined();
		expect((r.result as { hostname: string }).hostname).toBe('mine.example.com');
		expect(r.result).not.toHaveProperty('meta');
	});

	it('list_hosts shows only the caller’s hosts', async () => {
		const r = await run('list_hosts', {});
		const names = (r.result as { hosts: Array<{ hostname: string }> }).hosts.map((h) => h.hostname);
		expect(names).toContain('mine.example.com');
		expect(names).not.toContain('theirs.example.com');
	});

	it("toggle_host and delete_host refuse another user's host", async () => {
		expect((await run('toggle_host', { id: otherHostId })).error).toMatch(/not found/i);
		expect((await run('delete_host', { id: otherHostId, confirm_hostname: 'theirs.example.com' })).error).toMatch(
			/not found/i
		);
		const { getDb } = await import('../src/db/db.js');
		const row = await getDb()('proxy_hosts').where({ id: otherHostId }).first();
		expect(row).toBeDefined();
		expect(row.enabled).toBeTruthy();
	});

	it("restart_tunnel and get_tunnel_logs refuse another user's tunnel", async () => {
		expect((await run('restart_tunnel', { id: otherTunnelId })).error).toMatch(/not found/i);
		expect((await run('get_tunnel_logs', { id: otherTunnelId })).error).toMatch(/not found/i);
	});

	it('get_audit_log returns only the caller’s entries', async () => {
		const { getDb } = await import('../src/db/db.js');
		const now = new Date().toISOString();
		await getDb()('audit_log').insert([
			{ user_id: ownerId, action: 'mine.action', created_at: now },
			{ user_id: otherId, action: 'theirs.action', created_at: now },
		]);
		const r = await run('get_audit_log', { limit: 50 });
		const actions = (r.result as { rows: Array<{ action: string }> }).rows.map((x) => x.action);
		expect(actions).toContain('mine.action');
		expect(actions).not.toContain('theirs.action');
	});
});

describe('AI tools — destructive writes', () => {
	it('delete_host needs confirmation even in autonomous mode', async () => {
		const { dispatchTool, getTool } = await import('../src/services/ai-tools.js');
		const tool = getTool('delete_host');
		if (!tool) throw new Error('no delete_host');
		const r = await dispatchTool(
			tool,
			{ id: ownHostId, confirm_hostname: 'mine.example.com' },
			{ user_id: ownerId, autonomy: 'autonomous', ip: null }
		);
		expect(r.requires_user_confirmation?.action_token).toBeTruthy();
		const { getDb } = await import('../src/db/db.js');
		expect(await getDb()('proxy_hosts').where({ id: ownHostId }).first()).toBeDefined();
	});

	it('delete_host refuses a confirm_hostname that does not match', async () => {
		const r = await run('delete_host', { id: ownHostId, confirm_hostname: 'wrong.example.com' });
		expect(r.error).toMatch(/does not match/);
		const { getDb } = await import('../src/db/db.js');
		expect(await getDb()('proxy_hosts').where({ id: ownHostId }).first()).toBeDefined();
	});
});
