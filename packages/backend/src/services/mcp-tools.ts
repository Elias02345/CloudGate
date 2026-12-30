/**
 * Tools exposed over MCP.
 *
 * Every tool is a thin mapping onto the REST API, called with the caller's own
 * API key. Validation, ownership checks, scope enforcement and audit entries
 * therefore stay in one place — MCP is never the softer way in.
 *
 * Deliberately not exposed: backup/restore, API-key and user management,
 * provider account management, tunnel deletion and update installation.
 */

import {
	CreateProxyHostRequestSchema,
	HostAdvancedOptionsSchema,
	HostModeSchema,
	type ProxyHost,
} from '@cloudgate/shared';
import { z } from 'zod';

export type ApiCall = <T = unknown>(
	method: 'GET' | 'POST' | 'PUT' | 'DELETE',
	path: string,
	body?: unknown
) => Promise<T>;

export interface McpTool {
	name: string;
	description: string;
	input: z.ZodType;
	/** Needs an admin-scope key. */
	write: boolean;
	destructive?: boolean;
	run: (args: never, api: ApiCall) => Promise<unknown>;
}

function tool<S extends z.ZodType>(def: {
	name: string;
	description: string;
	input: S;
	write?: boolean;
	destructive?: boolean;
	run: (args: z.output<S>, api: ApiCall) => Promise<unknown>;
}): McpTool {
	return { ...def, write: def.write ?? false, run: def.run as McpTool['run'] };
}

const noArgs = z.object({});
const id = z.number().int().positive();
const hostId = z.object({ id: id.describe('Host id (see list_hosts)') });
const tunnelId = z.object({ id: id.describe('Tunnel id (see list_tunnels)') });

interface Tunnel {
	id: number;
	name: string;
	provider: string;
	live_status: string;
	last_error: string | null;
}

interface DeepHealth {
	version: string;
	uptime_seconds: number;
	checks: Record<string, { ok: boolean; detail?: string }>;
}

function hostSummary(h: ProxyHost) {
	return {
		id: h.id,
		hostname: h.hostname,
		target: `${h.forward_scheme}://${h.forward_host}:${h.forward_port}`,
		mode: h.mode,
		protocol: h.protocol,
		tunnel_id: h.tunnel_id,
		enabled: h.enabled,
		last_deployed_at: h.last_deployed_at,
		last_error: h.last_error,
	};
}

export const MCP_TOOLS: McpTool[] = [
	tool({
		name: 'get_status',
		description:
			'Monitoring overview: subsystem health, tunnels that are not running and enabled hosts with errors. Call this first. An empty "problems" list means everything is fine.',
		input: noArgs,
		run: async (_args, api) => {
			const [health, { tunnels }, { hosts }] = await Promise.all([
				api<DeepHealth>('GET', '/health/deep'),
				api<{ tunnels: Tunnel[] }>('GET', '/tunnels'),
				api<{ hosts: ProxyHost[] }>('GET', '/hosts'),
			]);
			const enabled = hosts.filter((h) => h.enabled);
			const problems = [
				...Object.entries(health.checks)
					.filter(([, c]) => !c.ok)
					.map(([name, c]) => ({ kind: 'check', name, detail: c.detail ?? null })),
				...tunnels
					.filter((t) => t.live_status !== 'running')
					.map((t) => ({
						kind: 'tunnel',
						id: t.id,
						name: t.name,
						detail: t.last_error ?? `status: ${t.live_status}`,
					})),
				...enabled
					.filter((h) => h.last_error)
					.map((h) => ({ kind: 'host', id: h.id, name: h.hostname, detail: h.last_error })),
			];
			return {
				status: problems.length === 0 ? 'ok' : 'degraded',
				version: health.version,
				uptime_seconds: health.uptime_seconds,
				hosts: { total: hosts.length, enabled: enabled.length },
				tunnels: { total: tunnels.length },
				problems,
			};
		},
	}),
	tool({
		name: 'list_hosts',
		description: 'All published hosts with target, state and last error.',
		input: noArgs,
		run: async (_args, api) => {
			const { hosts } = await api<{ hosts: ProxyHost[] }>('GET', '/hosts');
			return { hosts: hosts.map(hostSummary) };
		},
	}),
	tool({
		name: 'get_host',
		description: 'Full configuration and deploy state of one host.',
		input: hostId,
		run: (args, api) => api('GET', `/hosts/${args.id}`),
	}),
	tool({
		name: 'diagnose_host',
		description:
			'Why is a host not working? Probes the origin from inside CloudGate, requests the public URL and, for Cloudflare Tunnel hosts, verifies the DNS record. Changes nothing.',
		input: hostId,
		run: async (args, api) => {
			const { host } = await api<{ host: ProxyHost }>('GET', `/hosts/${args.id}`);
			const check = (path: string) =>
				api('GET', `/hosts/${args.id}/${path}`).catch((err: Error) => ({ error: err.message }));
			const web = host.protocol === 'http' || host.protocol === 'https';
			const [origin, publicUrl, dns] = await Promise.all([
				check('diagnose'),
				web ? check('test') : null,
				host.mode === 'cloudflare_tunnel' && web ? check('verify-dns') : null,
			]);
			return { host: hostSummary(host), origin, public_url: publicUrl, dns };
		},
	}),
	tool({
		name: 'list_tunnels',
		description: 'All tunnels with provider and live status.',
		input: noArgs,
		run: (_args, api) => api('GET', '/tunnels'),
	}),
	tool({
		name: 'get_tunnel_logs',
		description: 'Recent log lines of a tunnel daemon.',
		input: tunnelId.extend({ lines: z.number().int().min(1).max(200).default(50) }),
		run: async (args, api) => {
			const { logs } = await api<{ logs: string[] }>('GET', `/tunnels/${args.id}/logs`);
			return { logs: logs.slice(-args.lines) };
		},
	}),
	tool({
		name: 'list_accounts',
		description:
			'Connected Cloudflare accounts with their zones, and playit accounts. Zone "id" is the cf_zone_id needed by create_host.',
		input: noArgs,
		run: async (_args, api) => {
			const [{ accounts }, playit] = await Promise.all([
				api<{ accounts: Array<{ id: number }> }>('GET', '/cloudflare/accounts'),
				api<{ accounts: unknown[] }>('GET', '/playit/accounts'),
			]);
			const cloudflare = await Promise.all(
				accounts.map(async (a) => ({
					...a,
					zones: (await api<{ zones: unknown[] }>('GET', `/cloudflare/accounts/${a.id}/zones`)).zones,
				}))
			);
			return { cloudflare, playit: playit.accounts };
		},
	}),
	tool({
		name: 'get_audit_log',
		description: 'Recent changes made in CloudGate, newest first.',
		input: z.object({
			action: z.string().optional().describe('Exact action filter, e.g. host.created'),
			limit: z.number().int().min(1).max(100).default(20),
		}),
		run: (args, api) => {
			const query = new URLSearchParams({ per_page: String(args.limit) });
			if (args.action) query.set('action', args.action);
			return api('GET', `/audit?${query}`);
		},
	}),
	tool({
		name: 'get_update_status',
		description: 'Installed CloudGate version and whether an update is available.',
		input: noArgs,
		run: (_args, api) => api('GET', '/updates'),
	}),

	tool({
		name: 'create_host',
		description:
			'Publish a service. cloudflare_tunnel mode needs tunnel_id and cf_zone_id, and the hostname must end with that zone. Deploys asynchronously — check get_host afterwards.',
		input: CreateProxyHostRequestSchema.extend({
			mode: HostModeSchema.default('cloudflare_tunnel'),
		}),
		write: true,
		run: (args, api) => api('POST', '/hosts', args),
	}),
	tool({
		name: 'update_host',
		description:
			'Change the target, tunnel or options of a host and redeploy it. Only the given fields change; objects such as advanced_options and headers are replaced as a whole. The hostname cannot be changed.',
		input: hostId.extend({
			forward_scheme: z.enum(['http', 'https']).optional(),
			forward_host: z.string().min(1).optional(),
			forward_port: z.number().int().min(1).max(65535).optional(),
			path_prefix: z.string().optional(),
			tunnel_id: id.optional(),
			cf_zone_id: id.optional(),
			tls_options: z.object({ no_tls_verify: z.boolean() }).optional(),
			advanced_options: HostAdvancedOptionsSchema.optional(),
			headers: z.record(z.string(), z.string()).optional(),
		}),
		write: true,
		run: ({ id, ...changes }, api) => api('PUT', `/hosts/${id}`, changes),
	}),
	tool({
		name: 'set_host_enabled',
		description: 'Enable or disable a host without deleting it.',
		input: hostId.extend({ enabled: z.boolean() }),
		write: true,
		run: async (args, api) => {
			const { host } = await api<{ host: ProxyHost }>('GET', `/hosts/${args.id}`);
			// The REST route only toggles; asking for the current state is a no-op.
			if (host.enabled === args.enabled) return { enabled: host.enabled, changed: false };
			await api('POST', `/hosts/${args.id}/toggle`);
			return { enabled: args.enabled, changed: true };
		},
	}),
	tool({
		name: 'redeploy_host',
		description: 'Retry or repeat the deployment of a host. Returns the deploy error if it fails.',
		input: hostId,
		write: true,
		run: (args, api) => api('POST', `/hosts/${args.id}/redeploy`),
	}),
	tool({
		name: 'delete_host',
		description:
			'Permanently remove a host and its DNS record. Ask the user before calling this. confirm_hostname must match the hostname of the host being deleted.',
		input: hostId.extend({ confirm_hostname: z.string() }),
		write: true,
		destructive: true,
		run: async (args, api) => {
			const { host } = await api<{ host: ProxyHost }>('GET', `/hosts/${args.id}`);
			if (args.confirm_hostname.toLowerCase() !== host.hostname.toLowerCase()) {
				throw new Error(
					`confirm_hostname does not match: host ${args.id} is ${host.hostname}. Nothing was deleted.`
				);
			}
			await api('DELETE', `/hosts/${args.id}`);
			return { deleted: args.id, hostname: host.hostname };
		},
	}),
	tool({
		name: 'restart_tunnel',
		description: 'Restart a tunnel daemon. Its hosts are unreachable for a few seconds.',
		input: tunnelId,
		write: true,
		run: (args, api) => api('POST', `/tunnels/${args.id}/restart`),
	}),
	tool({
		name: 'sync_tunnel',
		description:
			'Repair a tunnel whose hosts return errors although it runs: restarts it, rebuilds the config and redeploys all its hosts.',
		input: tunnelId,
		write: true,
		run: (args, api) => api('POST', `/tunnels/${args.id}/force-sync`),
	}),
];
