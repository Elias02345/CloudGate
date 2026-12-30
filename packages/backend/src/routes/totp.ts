/**
 * 2FA / TOTP routes.
 *
 *   POST /totp/setup       — generates secret + returns provisioning URI/QR
 *   POST /totp/enable      — verifies a code + stores the secret + flips totp_enabled
 *   POST /totp/disable     — verifies password + a live code, clears secret
 *
 * Storage: totp_secret is stored encrypted-at-rest using the same encryption
 * key as Cloudflare tokens (services/crypto).
 */

import { Router, type Router as RouterType } from 'express';
import * as qrcode from 'qrcode';
import { z } from 'zod';
import { getDb } from '../db/db.js';
import { requireAuth, requireBrowserSession, requirePasswordSet } from '../middleware/auth.js';
import { record } from '../services/audit.js';
import { claimTotpStep, totpStepFor, verifyPassword } from '../services/auth.js';
import { decryptJson, encryptJson } from '../services/crypto.js';
import { newTotpSecret, totpUri, verifyTotp } from '../services/totp.js';

export const totpRouter: RouterType = Router();

totpRouter.use(requireAuth, requirePasswordSet, requireBrowserSession);

const ISSUER = 'CloudGate';

interface EncryptedSecret {
	type: 'totp';
	secret: string;
}

function getStoredSecret(encrypted: Buffer | string | null): string | null {
	if (!encrypted) return null;
	const raw = typeof encrypted === 'string' ? encrypted : encrypted.toString('utf8');
	try {
		const parsed = decryptJson<EncryptedSecret>(raw);
		return parsed.type === 'totp' ? parsed.secret : null;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// POST /totp/setup
// ---------------------------------------------------------------------------
totpRouter.post('/setup', async (req, res) => {
	if (!req.user) {
		res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
		return;
	}
	if (req.user.totp_enabled) {
		res
			.status(400)
			.json({ error: 'TOTP already enabled. Disable first to re-setup.', code: 'TOTP_ALREADY_ENABLED' });
		return;
	}
	const secret = newTotpSecret();
	const otpAuthUrl = totpUri(req.user.email, ISSUER, secret);
	const qrDataUrl = await qrcode.toDataURL(otpAuthUrl);

	// Stash the pending secret in a short-lived pending_totp_secret column?
	// Simpler: send it back to the client unencrypted ONCE — client passes it
	// back in /enable. This avoids needing a new DB column for pending state.
	res.json({
		secret, // base32 — user can paste manually if QR doesn't work
		otpauth_url: otpAuthUrl,
		qr_code_data_url: qrDataUrl,
	});
});

// ---------------------------------------------------------------------------
// POST /totp/enable
// ---------------------------------------------------------------------------
const EnableSchema = z.object({
	secret: z.string().min(16),
	code: z.string().regex(/^\d{6}$/),
});

totpRouter.post('/enable', async (req, res) => {
	if (!req.user) {
		res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
		return;
	}
	const parsed = EnableSchema.safeParse(req.body);
	if (!parsed.success) {
		res.status(400).json({ error: 'Invalid payload', code: 'BAD_REQUEST', details: parsed.error.flatten() });
		return;
	}
	const { secret, code } = parsed.data;
	// Replacing an active second factor is what /disable guards with password
	// and live code; accepting it here would skip both.
	if (req.user.totp_enabled) {
		res
			.status(400)
			.json({ error: 'TOTP already enabled. Disable first to re-setup.', code: 'TOTP_ALREADY_ENABLED' });
		return;
	}

	if (!verifyTotp(code, secret)) {
		res.status(401).json({ error: 'Invalid TOTP code', code: 'TOTP_INVALID' });
		return;
	}
	// Burn the step here too, so the code that switched 2FA on cannot be
	// turned around and replayed at the login form moments later.
	if (!(await claimTotpStep(req.user.id, totpStepFor()))) {
		res.status(401).json({ error: 'TOTP code already used', code: 'TOTP_REPLAY' });
		return;
	}

	const encrypted = encryptJson<EncryptedSecret>({ type: 'totp', secret });
	const knex = getDb();
	const updated = await knex('users').where({ id: req.user.id, totp_enabled: 0 }).update({
		totp_secret: encrypted,
		totp_enabled: 1,
		updated_at: new Date().toISOString(),
	});
	if (!updated) {
		res.status(400).json({ error: 'TOTP already enabled.', code: 'TOTP_ALREADY_ENABLED' });
		return;
	}
	record({ user_id: req.user.id, action: 'totp.enabled', ip: req.ip ?? null });
	res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// POST /totp/disable
// ---------------------------------------------------------------------------
/**
 * Turning 2FA off must take more than a session.
 *
 * Disabling used to require only the password, so anyone holding a session
 * and the password — the exact pair 2FA exists to be insufficient — could
 * strip the second factor and leave the account password-only from the next
 * login onwards. The code proves the device is still in hand.
 */
const DisableSchema = z.object({
	password: z.string().min(1),
	code: z.string().min(6).max(10),
});

totpRouter.post('/disable', async (req, res) => {
	if (!req.user) {
		res.status(500).json({ error: 'User missing', code: 'INTERNAL' });
		return;
	}
	const parsed = DisableSchema.safeParse(req.body);
	if (!parsed.success) {
		res.status(400).json({ error: 'Invalid payload', code: 'BAD_REQUEST' });
		return;
	}
	const ok = await verifyPassword(req.user.password_hash, parsed.data.password);
	if (!ok) {
		res.status(401).json({ error: 'Wrong password', code: 'AUTH_FAILED' });
		return;
	}

	const secret = getStoredSecret(req.user.totp_secret);
	if (!secret) {
		res.status(400).json({ error: 'Two-factor authentication is not enabled', code: 'TOTP_NOT_ENABLED' });
		return;
	}
	if (!verifyTotp(parsed.data.code, secret)) {
		res.status(401).json({ error: 'Invalid TOTP code', code: 'TOTP_INVALID' });
		return;
	}
	if (!(await claimTotpStep(req.user.id, totpStepFor()))) {
		res.status(401).json({ error: 'TOTP code already used', code: 'TOTP_REPLAY' });
		return;
	}

	const knex = getDb();
	await knex('users').where({ id: req.user.id }).update({
		totp_secret: null,
		totp_enabled: 0,
		updated_at: new Date().toISOString(),
	});
	record({ user_id: req.user.id, action: 'totp.disabled', ip: req.ip ?? null });
	res.json({ ok: true });
});
