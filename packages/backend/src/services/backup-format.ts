/**
 * The .cgbk container format, shared by backup (write) and restore (read).
 *
 *   v1: magic(8)="CGBACKUP" | 0x01 | salt(16) | iv(12) | ciphertext | tag(16)
 *       PBKDF2-SHA256, 200 000 iterations (implicit).
 *   v2: magic(8)="CGBACKUP" | 0x02 | iterations(u32 BE) | salt(16) | iv(12) | ciphertext | tag(16)
 *       PBKDF2-SHA256, iteration count stored in the header.
 *
 * New backups are written as v2 at OWASP's current PBKDF2-SHA256 guidance.
 * v1 stays readable so every backup made by an older CloudGate still restores.
 *
 * Key derivation always uses the async `pbkdf2` (libuv thread pool): the sync
 * variant blocked the whole event loop for the duration of the KDF, which let
 * a burst of tiny restore requests stall the API, SSE stream and health checks.
 */

import { pbkdf2 } from 'node:crypto';
import { promisify } from 'node:util';

const pbkdf2Async = promisify(pbkdf2);

export const MAGIC = Buffer.from('CGBACKUP', 'utf8');
export const SALT_LEN = 16;
export const IV_LEN = 12;
export const TAG_LEN = 16;
export const KEY_LEN = 32; // AES-256

export const V1_ITERATIONS = 200_000;
/** OWASP Password Storage Cheat Sheet: PBKDF2-HMAC-SHA256 ≥ 600 000. */
export const CURRENT_ITERATIONS = 600_000;
export const CURRENT_VERSION = 2;

/**
 * Bounds for an iteration count read from an (untrusted) v2 header. The floor
 * rejects a downgraded file; the ceiling stops a crafted header from pinning a
 * thread-pool worker for minutes.
 */
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 10_000_000;

/**
 * Smallest ciphertext worth running the KDF for. Even an empty gzipped tar is
 * larger than this, so a shorter body is junk and is rejected for free.
 */
export const MIN_CIPHERTEXT_LEN = 64;

export class BackupFormatError extends Error {
	code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = 'BackupFormatError';
		this.code = code;
	}
}

export interface ParsedHeader {
	version: number;
	iterations: number;
	salt: Buffer;
	iv: Buffer;
	ciphertext: Buffer;
	tag: Buffer;
}

/** Build the header for a new (current-version) backup. */
export function buildHeader(salt: Buffer, iv: Buffer, iterations = CURRENT_ITERATIONS): Buffer {
	const iter = Buffer.alloc(4);
	iter.writeUInt32BE(iterations, 0);
	return Buffer.concat([MAGIC, Buffer.from([CURRENT_VERSION]), iter, salt, iv]);
}

/**
 * Parse and sanity-check a whole .cgbk buffer. Everything here is cheap; the
 * caller runs the KDF only after this returns.
 */
export function parseBackup(buffer: Buffer): ParsedHeader {
	if (buffer.length < MAGIC.length + 1) {
		throw new BackupFormatError('CGBK_TOO_SHORT', 'Backup file is too short to be a valid .cgbk');
	}
	if (!buffer.subarray(0, MAGIC.length).equals(MAGIC)) {
		throw new BackupFormatError('CGBK_BAD_MAGIC', 'Not a CloudGate backup file (magic header mismatch)');
	}
	const version = buffer[MAGIC.length];
	let cursor = MAGIC.length + 1;
	let iterations: number;
	if (version === 1) {
		iterations = V1_ITERATIONS;
	} else if (version === 2) {
		if (buffer.length < cursor + 4) {
			throw new BackupFormatError('CGBK_TOO_SHORT', 'Backup file is too short to be a valid .cgbk');
		}
		iterations = buffer.readUInt32BE(cursor);
		cursor += 4;
		if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
			throw new BackupFormatError('CGBK_BAD_HEADER', 'Backup header has an implausible KDF iteration count');
		}
	} else {
		throw new BackupFormatError('CGBK_UNSUPPORTED_VERSION', `Unsupported backup format version ${version}`);
	}

	if (buffer.length < cursor + SALT_LEN + IV_LEN + MIN_CIPHERTEXT_LEN + TAG_LEN) {
		throw new BackupFormatError('CGBK_TOO_SHORT', 'Backup file is too short to be a valid .cgbk');
	}
	const salt = buffer.subarray(cursor, cursor + SALT_LEN);
	cursor += SALT_LEN;
	const iv = buffer.subarray(cursor, cursor + IV_LEN);
	cursor += IV_LEN;
	const ciphertext = buffer.subarray(cursor, buffer.length - TAG_LEN);
	const tag = buffer.subarray(buffer.length - TAG_LEN);
	return { version, iterations, salt, iv, ciphertext, tag };
}

/** Async PBKDF2-SHA256 — never blocks the event loop. */
export function deriveKey(passphrase: string, salt: Buffer, iterations: number): Promise<Buffer> {
	return pbkdf2Async(passphrase, salt, iterations, KEY_LEN, 'sha256');
}
