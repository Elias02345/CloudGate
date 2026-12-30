/**
 * Backup → restore round-trip test.
 *
 * Creates a fake tar.gz of a small file, encrypts it with the .cgbk format,
 * restores it into a fresh tmp dir, asserts the file is back with correct
 * content. Also exercises the negative paths (wrong passphrase, missing
 * magic header, existing install detection) and the hostile-archive gate
 * (symlinks, hardlinks, traversal, absolute paths, paths outside the backup
 * set) that keeps a tampered backup from writing outside /data.
 */

import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { create as createTar } from 'tar';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const MAGIC = Buffer.from('CGBACKUP', 'utf8');

function encrypt(tarGz: Buffer, passphrase: string, version: 1 | 2 = 2): Buffer {
	const salt = randomBytes(16);
	const iv = randomBytes(12);
	const iterations = version === 1 ? 200_000 : 600_000;
	const key = pbkdf2Sync(passphrase, salt, iterations, 32, 'sha256');
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	const enc = Buffer.concat([cipher.update(tarGz), cipher.final()]);
	const tag = cipher.getAuthTag();
	if (version === 1) return Buffer.concat([MAGIC, Buffer.from([1]), salt, iv, enc, tag]);
	const iter = Buffer.alloc(4);
	iter.writeUInt32BE(iterations, 0);
	return Buffer.concat([MAGIC, Buffer.from([2]), iter, salt, iv, enc, tag]);
}

async function buildBackup(srcDir: string, passphrase: string, version: 1 | 2 = 2): Promise<Buffer> {
	const stream = createTar({ cwd: srcDir, gzip: true, portable: true }, ['.']);
	const tarGz = Buffer.from(await new Response(stream).arrayBuffer());
	return encrypt(tarGz, passphrase, version);
}

/** Minimal ustar writer so tests can build archives node-tar would refuse to create. */
function ustarEntry(name: string, type: string, body = Buffer.alloc(0), linkname = ''): Buffer {
	const h = Buffer.alloc(512, 0);
	h.write(name, 0, 100, 'utf8');
	h.write('0000644\0', 100, 8, 'ascii');
	h.write('0000000\0', 108, 8, 'ascii');
	h.write('0000000\0', 116, 8, 'ascii');
	h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
	h.write(
		`${Math.floor(Date.now() / 1000)
			.toString(8)
			.padStart(11, '0')}\0`,
		136,
		12,
		'ascii'
	);
	h.write('        ', 148, 8, 'ascii');
	h.write(type, 156, 1, 'ascii');
	h.write(linkname, 157, 100, 'utf8');
	h.write('ustar\0', 257, 6, 'ascii');
	h.write('00', 263, 2, 'ascii');
	let sum = 0;
	for (const b of h) sum += b;
	h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
	const pad = Buffer.alloc((512 - (body.length % 512)) % 512, 0);
	return Buffer.concat([h, body, pad]);
}

function hostileBackup(entries: Buffer[], passphrase: string): Buffer {
	const tar = Buffer.concat([...entries, Buffer.alloc(1024, 0)]);
	return encrypt(gzipSync(tar), passphrase);
}

let dataDir: string;
let srcDir: string;

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), 'cg-restore-data-'));
	srcDir = mkdtempSync(join(tmpdir(), 'cg-restore-src-'));
	process.env.CLOUDGATE_DATA_DIR = dataDir;
	mkdirSync(join(srcDir, 'db'), { recursive: true });
	mkdirSync(join(srcDir, 'secrets'), { recursive: true });
	writeFileSync(join(srcDir, 'db', 'db.sqlite'), 'FAKE_SQLITE_CONTENT');
	writeFileSync(join(srcDir, 'secrets', 'encryption.key'), 'FAKE_ENC_KEY');
});

afterEach(() => {
	rmSync(dataDir, { recursive: true, force: true });
	rmSync(srcDir, { recursive: true, force: true });
});

describe('restore', () => {
	it('round-trips files through encrypted backup → decrypt → extract', async () => {
		const cgbk = await buildBackup(srcDir, 'correct-horse-battery-staple');
		const { restoreFromBuffer } = await import('../src/services/restore.js');
		const result = await restoreFromBuffer(cgbk, 'correct-horse-battery-staple');
		expect(result.files).toBe(2);
		expect(readFileSync(join(dataDir, 'db', 'db.sqlite'), 'utf8')).toBe('FAKE_SQLITE_CONTENT');
		expect(readFileSync(join(dataDir, 'secrets', 'encryption.key'), 'utf8')).toBe('FAKE_ENC_KEY');
	});

	it('still restores a v1 backup made by an older CloudGate', async () => {
		const cgbk = await buildBackup(srcDir, 'legacy-passphrase', 1);
		const { restoreFromBuffer } = await import('../src/services/restore.js');
		const result = await restoreFromBuffer(cgbk, 'legacy-passphrase');
		expect(result.files).toBe(2);
		expect(readFileSync(join(dataDir, 'db', 'db.sqlite'), 'utf8')).toBe('FAKE_SQLITE_CONTENT');
	});

	it('rejects wrong passphrase with CGBK_DECRYPT_FAILED', async () => {
		const cgbk = await buildBackup(srcDir, 'correct-passphrase');
		const { restoreFromBuffer } = await import('../src/services/restore.js');
		await expect(restoreFromBuffer(cgbk, 'wrong-passphrase')).rejects.toMatchObject({
			code: 'CGBK_DECRYPT_FAILED',
		});
	});

	it('rejects file without CGBACKUP magic header', async () => {
		const bogus = Buffer.from('NOT-A-CLOUDGATE-BACKUP-FILE-AT-ALL-EVER');
		const { restoreFromBuffer } = await import('../src/services/restore.js');
		await expect(restoreFromBuffer(bogus, 'whatever')).rejects.toMatchObject({ code: 'CGBK_BAD_MAGIC' });
	});

	it('rejects a minimal envelope before running the KDF', async () => {
		// 53 bytes: the smallest body that used to reach pbkdf2Sync.
		const tiny = Buffer.concat([MAGIC, Buffer.from([1]), Buffer.alloc(44, 7)]);
		const { restoreFromBuffer } = await import('../src/services/restore.js');
		await expect(restoreFromBuffer(tiny, 'whatever')).rejects.toMatchObject({ code: 'CGBK_TOO_SHORT' });
	});

	it('rejects a v2 header with an implausible iteration count', async () => {
		const iter = Buffer.alloc(4);
		iter.writeUInt32BE(0xffffffff, 0);
		const forged = Buffer.concat([MAGIC, Buffer.from([2]), iter, Buffer.alloc(200, 1)]);
		const { restoreFromBuffer } = await import('../src/services/restore.js');
		await expect(restoreFromBuffer(forged, 'whatever')).rejects.toMatchObject({ code: 'CGBK_BAD_HEADER' });
	});

	it('refuses to overwrite an existing install without force=true', async () => {
		mkdirSync(join(dataDir, 'db'), { recursive: true });
		mkdirSync(join(dataDir, 'secrets'), { recursive: true });
		writeFileSync(join(dataDir, 'db', 'db.sqlite'), 'EXISTING');
		writeFileSync(join(dataDir, 'secrets', 'encryption.key'), 'EXISTING-KEY');

		const cgbk = await buildBackup(srcDir, 'pw-pw-pw-pw');
		const { restoreFromBuffer } = await import('../src/services/restore.js');
		await expect(restoreFromBuffer(cgbk, 'pw-pw-pw-pw')).rejects.toMatchObject({
			code: 'DATA_DIR_NOT_EMPTY',
		});
		expect(readFileSync(join(dataDir, 'db', 'db.sqlite'), 'utf8')).toBe('EXISTING');
	});

	it('allows overwrite with force=true', async () => {
		mkdirSync(join(dataDir, 'db'), { recursive: true });
		mkdirSync(join(dataDir, 'secrets'), { recursive: true });
		writeFileSync(join(dataDir, 'db', 'db.sqlite'), 'EXISTING');
		writeFileSync(join(dataDir, 'secrets', 'encryption.key'), 'EXISTING-KEY');

		const cgbk = await buildBackup(srcDir, 'pw-pw-pw-pw');
		const { restoreFromBuffer } = await import('../src/services/restore.js');
		const result = await restoreFromBuffer(cgbk, 'pw-pw-pw-pw', { force: true });
		expect(result.files).toBeGreaterThan(0);
		expect(readFileSync(join(dataDir, 'db', 'db.sqlite'), 'utf8')).toBe('FAKE_SQLITE_CONTENT');
	});
});

describe('restore — hostile archives', () => {
	const pass = 'hostile-archive-pass';
	const okFile = ustarEntry('db/db.sqlite', '0', Buffer.from('OK'));

	const cases: Array<[string, Buffer[]]> = [
		['a symlink entry', [ustarEntry('secrets/link', '2', Buffer.alloc(0), '/etc'), okFile]],
		[
			'a file written through a symlink',
			[
				ustarEntry('secrets/link', '2', Buffer.alloc(0), '../../outside'),
				ustarEntry('secrets/link/x', '0', Buffer.from('X')),
			],
		],
		['a hardlink entry', [okFile, ustarEntry('secrets/hard', '1', Buffer.alloc(0), 'db/db.sqlite')]],
		['a ../ traversal path', [ustarEntry('secrets/../../escape.txt', '0', Buffer.from('X'))]],
		['an absolute path', [ustarEntry('/tmp/cg-escape.txt', '0', Buffer.from('X'))]],
		['a path outside the backup set', [ustarEntry('logs/cloudgate.log', '0', Buffer.from('X'))]],
		['a nested /. path', [ustarEntry('secrets/.', '2', Buffer.alloc(0), '/')]],
		['a character device', [ustarEntry('secrets/dev', '3')]],
	];

	for (const [label, entries] of cases) {
		it(`rejects ${label} and writes nothing`, async () => {
			const cgbk = hostileBackup(entries, pass);
			const { restoreFromBuffer } = await import('../src/services/restore.js');
			await expect(restoreFromBuffer(cgbk, pass)).rejects.toMatchObject({ code: 'CGBK_UNSAFE_ENTRY' });
			// Validation runs before extraction: not even the allowed entry lands.
			expect(existsSync(join(dataDir, 'db', 'db.sqlite'))).toBe(false);
			expect(existsSync(join(dataDir, 'secrets', 'link'))).toBe(false);
		});
	}

	it('never brings its own cloudflared binary, which the backend would run as root', async () => {
		const cgbk = hostileBackup(
			[ustarEntry('cloudflared/bin/cloudflared', '0', Buffer.from('#!/bin/sh')), okFile],
			pass
		);
		const { restoreFromBuffer } = await import('../src/services/restore.js');
		await restoreFromBuffer(cgbk, pass);
		expect(existsSync(join(dataDir, 'db', 'db.sqlite'))).toBe(true);
		expect(existsSync(join(dataDir, 'cloudflared', 'bin', 'cloudflared'))).toBe(false);
	});

	it('accepts a well-formed archive built by the same writer', async () => {
		const cgbk = hostileBackup(
			[ustarEntry('secrets/', '5'), ustarEntry('secrets/jwt.key', '0', Buffer.from('K')), okFile],
			pass
		);
		const { restoreFromBuffer } = await import('../src/services/restore.js');
		const result = await restoreFromBuffer(cgbk, pass);
		expect(result.files).toBe(2);
		expect(lstatSync(join(dataDir, 'secrets', 'jwt.key')).isFile()).toBe(true);
	});
});

describe('normaliseEntryPath', () => {
	it('allows exactly the backup set', async () => {
		const { normaliseEntryPath } = await import('../src/services/restore.js');
		expect(normaliseEntryPath('./db/db.sqlite')).toBe('db/db.sqlite');
		expect(normaliseEntryPath('secrets/encryption.key')).toBe('secrets/encryption.key');
		expect(normaliseEntryPath('nginx/certs/a/fullchain.pem')).toBe('nginx/certs/a/fullchain.pem');
		expect(normaliseEntryPath('nginx/hosts/1.conf')).toBeNull();
		expect(normaliseEntryPath('db/other.sqlite')).toBeNull();
		expect(normaliseEntryPath('secretsX/a')).toBeNull();
		expect(normaliseEntryPath('C:/Windows/x')).toBeNull();
		expect(normaliseEntryPath('secrets\\..\\..\\x')).toBeNull();
		expect(normaliseEntryPath('secrets/a\0b')).toBeNull();
	});
});
