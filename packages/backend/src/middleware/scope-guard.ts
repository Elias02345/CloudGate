/**
 * Global write-scope guard, mounted on /api: read-only API keys cannot
 * perform non-GET operations.
 *
 * /api/backup is the one GET that must be blocked too — it streams
 * /data/secrets (encryption + JWT keys) and every Cloudflare token, so a
 * "read-only" key that could call it would in fact be a full-secrets key.
 *
 * /api/mcp is the one POST that must be allowed: JSON-RPC has no other verb.
 * The MCP route enforces the scope per tool, and every tool goes back through
 * this guard when it calls the REST API.
 */

import type { RequestHandler } from 'express';

export const readScopeGuard: RequestHandler = (req, res, next) => {
	const isReadOnlyMethod = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
	// Lowercased: Express matches mounts case-insensitively unless
	// `case sensitive routing` is on, so `/api/Backup` reaches the backup
	// router while a case-sensitive comparison here would wave it through.
	const path = req.path.toLowerCase();
	const isBackupEndpoint = path === '/backup' || path.startsWith('/backup/');
	const isMcpEndpoint = path === '/mcp' || path === '/mcp/';
	if (req.apiKey?.scope === 'read' && ((!isReadOnlyMethod && !isMcpEndpoint) || isBackupEndpoint)) {
		res.status(403).json({ error: 'API key has read-only scope', code: 'INSUFFICIENT_SCOPE' });
		return;
	}
	next();
};
