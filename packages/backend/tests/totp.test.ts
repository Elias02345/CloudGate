/**
 * TOTP compatibility. Secrets enrolled before 0.10.0 are 10 bytes (16 base32
 * characters); they must keep working across otplib upgrades, or every user
 * with 2FA is locked out. Codes are computed here independently of otplib.
 */

import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { newTotpSecret, totpUri, verifyTotp } from '../src/services/totp.js';

function base32Decode(text: string): Buffer {
	const bits = [...text]
		.map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
		.join('');
	return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => Number.parseInt(b, 2)));
}

function rfc6238(secret: string, stepOffset = 0): string {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + stepOffset));
	const mac = createHmac('sha1', base32Decode(secret)).update(counter).digest();
	const at = (mac.at(-1) as number) & 0xf;
	return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

describe('verifyTotp', () => {
	const legacy = 'JBSWY3DPEHPK3PXP';

	it('accepts the current code of a 10-byte secret from an older installation', () => {
		expect(base32Decode(legacy)).toHaveLength(10);
		expect(verifyTotp(rfc6238(legacy), legacy)).toBe(true);
	});

	it('accepts only the current step', () => {
		expect(verifyTotp(rfc6238(legacy, -3), legacy)).toBe(false);
		expect(verifyTotp(rfc6238(legacy, 3), legacy)).toBe(false);
	});

	it('treats malformed input as wrong instead of throwing', () => {
		expect(verifyTotp('abc', legacy)).toBe(false);
		expect(verifyTotp('123456', 'not-base32!')).toBe(false);
	});

	it('creates new secrets that verify and an otpauth URI an app can scan', () => {
		const secret = newTotpSecret();
		expect(verifyTotp(rfc6238(secret), secret)).toBe(true);
		const uri = new URL(totpUri('me@example.com', 'CloudGate', secret));
		expect(uri.protocol).toBe('otpauth:');
		expect(uri.searchParams.get('secret')).toBe(secret);
		expect(uri.searchParams.get('issuer')).toBe('CloudGate');
	});
});
