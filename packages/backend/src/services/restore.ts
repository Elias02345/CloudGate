/**
 * Backup restore service.
 *
 * Counterpart to routes/backup.ts. Accepts an encrypted .cgbk file +
 * passphrase, decrypts, untars into /data/. Container format: see
 * services/backup-format.ts.
 *
 * Safety:
 *   - Refuses if /data already has user data (db.sqlite present + bootstrap
 *     complete). Caller can pass {force:true} for an explicit overwrite.
 *   - The whole plaintext is decrypted and AUTHENTICATED (GCM tag) before a
 *     single byte is extracted. Streaming the decryption into tar would write
 *     unauthenticated plaintext to disk, so buffering here is deliberate; the
 *     route caps the input size.
 *   - The archive is validated entry by entry BEFORE extraction (and again by
 *     the extract filter): only regular files and directories, only below the
 *     top-level paths a CloudGate backup actually contains, no absolute paths,
 *     no `..`, no symlinks/hardlinks/devices. CloudGate backups never contain
 *     links, so rejecting them costs nothing and closes the whole
 *     symlink-containment class of node-tar bugs independently of the library.
 *   - Owners from the archive are never applied (preserveOwner: false), even
 *     when the backend runs as root.
 *   - The live DB handle is closed before extraction and every file is
 *     replaced by a new inode (unlink: true) instead of written into: an open
 *     SQLite connection writing into a file tar is rewriting can corrupt it,
 *     and a handle on the old inode would keep serving the pre-restore state.
 */

import { createDecipheriv } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { extract as tarExtract, list as tarList } from 'tar';
import { dataPath } from '../config.js';
import { closeDb } from '../db/db.js';
import { childLogger } from '../logger.js';
import { BackupFormatError, deriveKey, parseBackup } from './backup-format.js';

const log = childLogger('restore');

/** Paths (relative to /data) a CloudGate backup may contain, see routes/backup.ts. */
const ALLOWED_FILES = new Set(['db/db.sqlite', 'db/db.sqlite-wal', 'db/db.sqlite-shm']);
const ALLOWED_TREES = ['secrets', 'cloudflared', 'nginx/custom', 'nginx/certs'];
/** Bare parent directories that may appear as directory entries. */
const ALLOWED_PARENT_DIRS = new Set(['db', 'nginx']);

/**
 * Executables. The backend runs cloudflared from here as root, so a backup must
 * never bring its own. Exports leave this directory out; only backups of the
 * very first releases contain it, so it is skipped instead of refused — the
 * pinned binary is downloaded again when needed.
 */
const isSkipped = (path: string | null): boolean =>
	path === 'cloudflared/bin' || !!path?.startsWith('cloudflared/bin/');

const FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);
/** Header-only records tar uses internally; they never become files. */
const META_TYPES = new Set([
	'GlobalExtendedHeader',
	'ExtendedHeader',
	'OldExtendedHeader',
	'NextFileHasLongPath',
	'NextFileHasLongLinkpath',
	'OldGnuLongPath',
]);

const MAX_ENTRIES = 100_000;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB of extracted data

export class RestoreError extends Error {
	code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = 'RestoreError';
		this.code = code;
	}
}

export interface RestoreOptions {
	force?: boolean; // overwrite existing /data
}

/**
 * Check whether /data already contains a CloudGate install.
 */
export function dataDirHasInstall(): boolean {
	return existsSync(dataPath('db', 'db.sqlite')) && existsSync(dataPath('secrets', 'encryption.key'));
}

/**
 * Normalise an entry path and decide whether a CloudGate backup may contain
 * it. Returns the normalised path, or null if the entry must be rejected.
 */
export function normaliseEntryPath(raw: string): string | null {
	if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) return null;
	if (raw.includes('\0')) return null;
	// Absolute POSIX/UNC paths and Windows drive letters.
	if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) return null;
	const parts = raw.split(/[\\/]+/).filter((p) => p !== '' && p !== '.');
	if (parts.length === 0) return '.'; // the archive root itself ("./")
	if (parts.some((p) => p === '..')) return null;
	const path = parts.join('/');
	if (ALLOWED_FILES.has(path) || ALLOWED_PARENT_DIRS.has(path)) return path;
	if (ALLOWED_TREES.some((t) => path === t || path.startsWith(`${t}/`))) return path;
	return null;
}

interface EntryLike {
	type: string;
	path: string;
	size?: number;
}

/** Throws a RestoreError if the entry may not be extracted. */
function assertEntryAllowed(entry: EntryLike): void {
	if (META_TYPES.has(entry.type)) return;
	const isFile = FILE_TYPES.has(entry.type);
	const isDir = entry.type === 'Directory';
	if (!isFile && !isDir) {
		throw new RestoreError(
			'CGBK_UNSAFE_ENTRY',
			`Backup contains a ${entry.type} entry (${entry.path}) — CloudGate backups only contain files and directories`
		);
	}
	const norm = normaliseEntryPath(entry.path);
	if (norm === null || (isFile && (norm === '.' || ALLOWED_PARENT_DIRS.has(norm)))) {
		throw new RestoreError(
			'CGBK_UNSAFE_ENTRY',
			`Backup contains an entry outside the paths a CloudGate backup may restore: ${entry.path}`
		);
	}
}

/**
 * Walk the whole archive without writing anything and reject it if any entry
 * is not allowed. Also bounds entry count and extracted size.
 */
async function validateArchive(tarGz: Buffer): Promise<void> {
	let entries = 0;
	let total = 0;
	try {
		await tarList({
			input: tarGz,
			strict: true,
			onEntry: (entry) => {
				assertEntryAllowed(entry);
				entries++;
				total += entry.size ?? 0;
				if (entries > MAX_ENTRIES) {
					throw new RestoreError('CGBK_TOO_LARGE', `Backup contains more than ${MAX_ENTRIES} entries`);
				}
				if (total > MAX_TOTAL_BYTES) {
					throw new RestoreError('CGBK_TOO_LARGE', 'Backup expands to more data than a restore allows');
				}
			},
		});
	} catch (err) {
		if (err instanceof RestoreError) throw err;
		throw new RestoreError('CGBK_BAD_ARCHIVE', `Backup archive is malformed: ${(err as Error).message}`);
	}
}

/**
 * Restore from a buffer (whole .cgbk file in memory).
 */
export async function restoreFromBuffer(
	buffer: Buffer,
	passphrase: string,
	opts: RestoreOptions = {}
): Promise<{ files: number; bytes: number }> {
	let header: ReturnType<typeof parseBackup>;
	try {
		header = parseBackup(buffer);
	} catch (err) {
		if (err instanceof BackupFormatError) throw new RestoreError(err.code, err.message);
		throw err;
	}

	if (dataDirHasInstall() && !opts.force) {
		throw new RestoreError(
			'DATA_DIR_NOT_EMPTY',
			'/data already contains an existing CloudGate install. Refusing to restore — set force=true to override.'
		);
	}

	const key = await deriveKey(passphrase, header.salt, header.iterations);
	let tarGz: Buffer;
	try {
		const decipher = createDecipheriv('aes-256-gcm', key, header.iv);
		decipher.setAuthTag(header.tag);
		tarGz = Buffer.concat([decipher.update(header.ciphertext), decipher.final()]);
	} catch {
		// No library error text: it adds nothing for the user and is the same
		// for a wrong passphrase and a tampered file by design.
		throw new RestoreError('CGBK_DECRYPT_FAILED', 'Decryption failed — wrong passphrase or corrupted file');
	}

	await validateArchive(tarGz);

	if (!existsSync(dataPath())) mkdirSync(dataPath(), { recursive: true });

	// Nothing may write to the old database while it is being replaced. The
	// next getDb() reopens the restored file; the route restarts the backend
	// so secrets and caches are reloaded too.
	await closeDb();

	let fileCount = 0;
	let byteCount = 0;
	try {
		await tarExtract({
			input: tarGz,
			cwd: dataPath(),
			strip: 0,
			preservePaths: false,
			preserveOwner: false,
			unlink: true,
			strict: true,
			// Second line of defence: the same rules as validateArchive, so a
			// parser differential between the two passes cannot sneak an entry in.
			filter: (_path, entry) => {
				try {
					assertEntryAllowed(entry);
					return !isSkipped(normaliseEntryPath(entry.path));
				} catch {
					return false;
				}
			},
			onEntry: (entry) => {
				if (FILE_TYPES.has(entry.type)) {
					fileCount++;
					byteCount += entry.size ?? 0;
				}
			},
		});
	} catch (err) {
		throw new RestoreError('CGBK_EXTRACT_FAILED', `Extracting the backup failed: ${(err as Error).message}`);
	}

	log.info({ files: fileCount, bytes: byteCount }, 'Restore complete');
	return { files: fileCount, bytes: byteCount };
}

/**
 * Convenience wrapper — also writes the .bootstrap-complete marker so the
 * backend will treat the restored data as a finished install.
 */
export async function restoreAndMark(
	buffer: Buffer,
	passphrase: string,
	opts: RestoreOptions = {}
): Promise<{ files: number; bytes: number }> {
	const result = await restoreFromBuffer(buffer, passphrase, opts);
	await writeFile(
		dataPath('.bootstrap-complete'),
		JSON.stringify({ version: 'restored', when: new Date().toISOString() }, null, 2),
		'utf8'
	);
	return result;
}
