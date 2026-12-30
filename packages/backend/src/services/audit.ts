/**
 * Audit log writer.
 *
 * Fire-and-forget — failures here never break the actual operation.
 * Reads come from routes/audit.ts.
 */

import { getConfig } from '../config.js';
import { getDb } from '../db/db.js';
import { childLogger } from '../logger.js';

const log = childLogger('audit');

export interface AuditEntry {
	user_id?: number | null;
	action: string;
	entity_type?: string | null;
	entity_id?: number | null;
	meta?: Record<string, unknown>;
	ip?: string | null;
}

export function record(entry: AuditEntry): void {
	// Best-effort, async, never throws into caller
	const knex = getDb();
	knex('audit_log')
		.insert({
			user_id: entry.user_id ?? null,
			action: entry.action,
			entity_type: entry.entity_type ?? null,
			entity_id: entry.entity_id ?? null,
			meta: entry.meta ? JSON.stringify(entry.meta) : null,
			ip: entry.ip ?? null,
			created_at: new Date().toISOString(),
		})
		.catch((err) => log.warn({ err: (err as Error).message, action: entry.action }, 'audit write failed'));
}

const RETENTION_CHECK_MS = 24 * 60 * 60 * 1000;
let retentionTimer: NodeJS.Timeout | null = null;

/** Delete audit entries older than `days`. Returns the number removed. */
export async function pruneAuditLog(days: number, now = Date.now()): Promise<number> {
	if (!Number.isFinite(days) || days <= 0) return 0;
	const cutoff = new Date(now - days * 86_400_000).toISOString();
	return getDb()('audit_log').where('created_at', '<', cutoff).delete();
}

/**
 * Daily retention job for the audit log, which otherwise grows forever.
 * CLOUDGATE_AUDIT_RETENTION_DAYS=0 disables it.
 */
export function initAuditRetention(): void {
	const days = getConfig().CLOUDGATE_AUDIT_RETENTION_DAYS;
	if (days <= 0 || retentionTimer) return;
	const run = () =>
		void pruneAuditLog(days)
			.then((n) => {
				if (n > 0) log.info({ removed: n, retention_days: days }, 'Pruned old audit log entries');
			})
			.catch((err) => log.warn({ err: (err as Error).message }, 'Audit log pruning failed'));
	setTimeout(run, 60_000).unref();
	retentionTimer = setInterval(run, RETENTION_CHECK_MS);
	retentionTimer.unref();
}
