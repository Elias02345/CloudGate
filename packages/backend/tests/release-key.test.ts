/**
 * The release public key exists twice: docker/keys/release.pub (copied into the
 * image, and what people verify releases with) and src/release-key.ts (inside
 * the backend, so a self-update carries it — apply-update.sh never replaces
 * /app/keys). They must never diverge, and the updater must treat a known key
 * as "signatures required".
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { RELEASE_PUBLIC_KEY } from '../src/release-key.js';
import { signatureRequired } from '../src/services/updater.js';

describe('release signing key', () => {
	it('the embedded key equals docker/keys/release.pub', () => {
		const file = readFileSync(
			fileURLToPath(new URL('../../../docker/keys/release.pub', import.meta.url)),
			'utf8'
		);
		expect(RELEASE_PUBLIC_KEY.trim()).toBe(file.replace(/\r\n/g, '\n').trim());
		expect(RELEASE_PUBLIC_KEY).toContain('BEGIN PGP PUBLIC KEY BLOCK');
	});

	it('requires signatures when a key is embedded, even without the image copy', () => {
		expect(signatureRequired(RELEASE_PUBLIC_KEY, '/nonexistent/release.pub')).toBe(true);
	});

	it('does not require signatures when no key is known at all', () => {
		expect(signatureRequired('', '/nonexistent/release.pub')).toBe(false);
	});
});
