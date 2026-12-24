/**
 * Auth middleware — extracts Bearer token, verifies JWT, attaches user to req.
 *
 * Usage:
 *   router.get('/me', requireAuth, async (req, res) => {
 *     res.json({ user: req.user });
 *   });
 *
 *   router.delete('/users/:id', requireAuth, requireAdmin, async ...);
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { childLogger } from '../logger.js';
import {
	type DbUser,
	findUserById,
	isTokenRevoked,
	publicUser,
	verifyAccessToken,
} from '../services/auth.js';
import { looksLikeApiKey, tryApiKey } from './api-key.js';

const log = childLogger('middleware:auth');

declare global {
	// biome-ignore lint/style/noNamespace: needed to augment Express
	namespace Express {
		interface Request {
			user?: DbUser;
		}
	}
}

function extractToken(req: Request): string | null {
	const header = req.header('authorization');
	if (!header) return null;
	const [scheme, token] = header.split(' ', 2);
	if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
	return token;
}

export const requireAuth: RequestHandler = async (req: Request, res: Response, next: NextFunction) => {
	// Eager-auth (see index.ts) may have already authenticated this request
	// via API key — req.user/req.apiKey are set. Skip duplicate work.
	if (req.user) {
		next();
		return;
	}

	// API-key path: only attempted when the token starts with `cgk_`. Lets us
	// give cleaner errors when the call shape is wrong (read-only scope used
	// for a write etc.).
	if (looksLikeApiKey(req)) {
		const ok = await tryApiKey(req);
		if (!ok) {
			res.status(401).json({ error: 'Invalid API key', code: 'INVALID_API_KEY' });
			return;
		}
		next();
		return;
	}

	const token = extractToken(req);
	if (!token) {
		res.status(401).json({ error: 'Missing or malformed Authorization header', code: 'UNAUTHENTICATED' });
		return;
	}
	try {
		const claims = await verifyAccessToken(token);
		const userId = Number.parseInt(claims.sub, 10);
		if (!Number.isFinite(userId)) {
			res.status(401).json({ error: 'Invalid token subject', code: 'UNAUTHENTICATED' });
			return;
		}
		const user = await findUserById(userId);
		if (!user) {
			res.status(401).json({ error: 'User no longer exists', code: 'UNAUTHENTICATED' });
			return;
		}
		// A password change revokes every token minted before it. The user row
		// is already loaded, so this costs no extra query.
		if (isTokenRevoked(claims, user)) {
			res.status(401).json({ error: 'Token revoked, please sign in again', code: 'UNAUTHENTICATED' });
			return;
		}
		req.user = user;
		next();
	} catch (err) {
		log.debug({ err: (err as Error).message }, 'Token verification failed');
		res.status(401).json({ error: 'Invalid or expired token', code: 'UNAUTHENTICATED' });
	}
};

export const requireAdmin: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
	if (!req.user) {
		res.status(401).json({ error: 'Not authenticated', code: 'UNAUTHENTICATED' });
		return;
	}
	if (!req.user.is_admin) {
		res.status(403).json({ error: 'Admin privileges required', code: 'FORBIDDEN' });
		return;
	}
	next();
};

/**
 * Account security (API keys, second factor, password) is managed from a
 * browser session only, so a leaked API key cannot be used to take over the
 * account behind it.
 */
export const requireBrowserSession: RequestHandler = (req, res, next) => {
	if (req.apiKey) {
		res.status(403).json({
			error: 'This action requires a browser session, not an API key',
			code: 'BROWSER_ONLY',
		});
		return;
	}
	next();
};

/**
 * Same as requireAuth but BLOCKS if the user must change their password.
 * Use this for routes that should only be reachable after password setup is done.
 */
export const requirePasswordSet: RequestHandler = (req, res, next) => {
	// `requireAuth` is async. Invoking it by hand means Express never sees the
	// promise, so a rejection (a dropped DB connection during findUserById,
	// say) would surface as an unhandled rejection instead of a 500 — and the
	// request would hang. Adopt the promise here and route it to `next`.
	Promise.resolve(
		(requireAuth as RequestHandler)(req, res, (err?: unknown) => {
			if (err) {
				next(err);
				return;
			}
			if (req.user?.must_change_password) {
				res.status(403).json({
					error: 'Password change required before accessing this resource',
					code: 'PASSWORD_CHANGE_REQUIRED',
				});
				return;
			}
			next();
		})
	).catch(next);
};

/** Re-export the public-user shape helper for routes that want to send it. */
export { publicUser };
