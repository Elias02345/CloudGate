import { getStoredToken } from './client.js';

/** Raw fetches below bypass api(), so they must attach the Bearer token themselves. */
function authHeader(): Record<string, string> {
	const token = getStoredToken();
	return token ? { Authorization: `Bearer ${token}` } : {};
}

export interface RestoreResult {
	ok: true;
	files: number;
	bytes: number;
	message: string;
}

/**
 * Admin restore — the only restore path. Auth-gated; ?force=true overwrites
 * an existing install.
 */
export async function runAdminRestore(
	file: File,
	passphrase: string,
	opts: { force?: boolean } = {}
): Promise<RestoreResult> {
	const buf = await file.arrayBuffer();
	const url = `/api/restore${opts.force ? '?force=true' : ''}`;
	const res = await fetch(url, {
		method: 'POST',
		credentials: 'include',
		headers: {
			...authHeader(),
			'Content-Type': 'application/octet-stream',
			'X-Cloudgate-Passphrase': passphrase,
		},
		body: buf,
	});
	const data = await res.json();
	if (!res.ok) {
		throw new Error(`${data.error ?? 'restore failed'} (${data.code ?? 'unknown'})`);
	}
	return data as RestoreResult;
}

/**
 * Backup export — POSTs the passphrase so it doesn't land in proxy access
 * logs. Returns a Blob the caller can save with a generated filename.
 */
export async function runBackupExport(passphrase: string): Promise<{ blob: Blob; filename: string }> {
	const res = await fetch('/api/backup', {
		method: 'POST',
		credentials: 'include',
		headers: { ...authHeader(), 'Content-Type': 'application/json' },
		body: JSON.stringify({ passphrase }),
	});
	if (!res.ok) {
		let msg: string;
		try {
			const data = await res.json();
			msg = `${data.error ?? 'backup failed'} (${data.code ?? 'unknown'})`;
		} catch {
			msg = `backup failed: HTTP ${res.status}`;
		}
		throw new Error(msg);
	}
	const blob = await res.blob();
	// Honour the server-supplied filename if present.
	const cd = res.headers.get('content-disposition') ?? '';
	const match = /filename="([^"]+)"/.exec(cd);
	const filename = match?.[1] ?? `cloudgate-backup-${Date.now()}.cgbk`;
	return { blob, filename };
}
