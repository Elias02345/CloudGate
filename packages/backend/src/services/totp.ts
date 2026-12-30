/**
 * TOTP (RFC 6238: SHA-1, 6 digits, 30 s) for admin and host-visitor logins.
 */

import { createGuardrails, generateSecret, generateURI, verifySync } from 'otplib';

// Secrets enrolled before 0.10.0 are 10 bytes. otplib rejects anything under
// 16 unless told otherwise — without this, every existing 2FA login would fail.
const guardrails = createGuardrails({ MIN_SECRET_BYTES: 10 });

export function newTotpSecret(): string {
	return generateSecret();
}

export function totpUri(label: string, issuer: string, secret: string): string {
	return generateURI({ label, issuer, secret });
}

/** Accepts the current 30 s step only. Malformed input is simply wrong. */
export function verifyTotp(token: string, secret: string): boolean {
	try {
		return verifySync({ token, secret, guardrails }).valid;
	} catch {
		return false;
	}
}
