/**
 * CloudGate Recovery UI.
 *
 * Tiny standalone Express server. Bound to the same port (80) as the main UI
 * but only started by s6 if the main backend fails to come up.
 *
 * Zero dependencies on the main app's modules — by design, this must work even
 * when the backend cannot import its own files.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import express from 'express';

const PORT = Number.parseInt(process.env.RECOVERY_PORT ?? '80', 10);
const DATA_DIR = process.env.CLOUDGATE_DATA_DIR ?? '/data';

/**
 * Recovery token.
 *
 * This service cannot use the backend's login (the backend is what is
 * broken), and its confirmation phrases are public literals. So every /api/*
 * call needs a secret generated at startup: printed once to the container log
 * (`docker logs cloudgate`) and written to /data/.recovery-token (0600) for
 * operators with a shell. The page asks for it and sends it as a header; it is
 * never rendered into the HTML, because the page itself is served without a
 * gate. An operator may preset it with CLOUDGATE_RECOVERY_TOKEN (≥ 16 chars).
 */
function resolveRecoveryToken(): string {
	const preset = process.env.CLOUDGATE_RECOVERY_TOKEN?.trim();
	if (preset && preset.length >= 16) return preset;
	return randomBytes(16).toString('hex');
}
const RECOVERY_TOKEN = resolveRecoveryToken();
const TOKEN_DIGEST = createHash('sha256').update(RECOVERY_TOKEN).digest();

function tokenMatches(candidate: string | undefined): boolean {
	if (!candidate) return false;
	const digest = createHash('sha256').update(candidate).digest();
	return timingSafeEqual(digest, TOKEN_DIGEST);
}

function requireRecoveryToken(req: express.Request, res: express.Response, next: express.NextFunction): void {
	if (!tokenMatches(req.header('x-cloudgate-recovery-token'))) {
		res.status(401).json({
			error:
				'Recovery token required. Find it in the container log (docker logs cloudgate) or in /data/.recovery-token.',
			code: 'RECOVERY_TOKEN_REQUIRED',
		});
		return;
	}
	next();
}

const app = express();
app.disable('x-powered-by');
// Token first: an unauthenticated request is refused before its body is read.
app.use('/api', requireRecoveryToken);
app.use(express.json({ limit: '16kb' }));

/**
 * Cross-site guard for the destructive endpoints.
 *
 * This service has no login — it has to work when the backend, and therefore
 * authentication, is broken. Its only gate is a confirmation phrase, and that
 * phrase is a literal in a public repository, so it keeps an operator from
 * fat-fingering a reset and stops nothing else. Today a `<form>` POST from an
 * attacker's page fails only because express.json() ignores the content types
 * a form can send — an accident, not a control.
 *
 * So: reject a request the browser itself labels cross-site. The header is
 * absent for curl and other non-browser clients, which is deliberate —
 * recovery over a shell has to keep working, and a non-browser client is not
 * what CSRF is about.
 */
function blockCrossSite(req: express.Request, res: express.Response, next: express.NextFunction): void {
	const site = req.header('sec-fetch-site');
	if (site && site !== 'same-origin' && site !== 'none') {
		res.status(403).json({ error: 'Cross-site request refused' });
		return;
	}
	next();
}

app.get('/', (_req, res) => {
	// One nonce per response. The page's own <script> carries it; anything
	// injected into the DOM later does not, so the browser refuses to run it.
	// This is the backstop for the escaping below — on the one service that
	// can overwrite the database without anyone logging in, one layer is thin.
	const nonce = randomBytes(16).toString('base64');
	res.setHeader('Content-Type', 'text/html; charset=utf-8');
	res.setHeader(
		'Content-Security-Policy',
		[
			"default-src 'none'",
			`script-src 'nonce-${nonce}'`,
			"style-src 'unsafe-inline'",
			"connect-src 'self'",
			"form-action 'none'",
			"base-uri 'none'",
		].join('; ')
	);
	res.send(renderPage(nonce));
});

// --- Status ---------------------------------------------------------------

app.get('/api/status', async (_req, res) => {
	const bootstrapError = await readJsonIfExists(join(DATA_DIR, '.bootstrap-error'));
	const bootstrapComplete = await readJsonIfExists(join(DATA_DIR, '.bootstrap-complete'));
	const versionFile = await readTextIfExists(join(DATA_DIR, '.version'));
	res.json({
		mode: 'recovery',
		data_dir: DATA_DIR,
		data_dir_exists: existsSync(DATA_DIR),
		bootstrap_complete: bootstrapComplete,
		bootstrap_error: bootstrapError,
		last_known_version: versionFile,
	});
});

// --- Logs -----------------------------------------------------------------

/**
 * pino-roll never writes a plain `cloudgate.log`: it numbers the files
 * (`cloudgate.1.log`, older releases `cloudgate.log.1`). Take the newest.
 */
async function logPath(name: string): Promise<string> {
	const dir = join(DATA_DIR, 'logs');
	if (name !== 'cloudgate.log') return join(dir, name);
	const files = (await readdir(dir).catch(() => [])).filter((f) =>
		/^cloudgate(\.\d+)?\.log(\.\d+)?$/.test(f)
	);
	const dated = await Promise.all(files.map(async (f) => ({ f, mtime: (await stat(join(dir, f))).mtimeMs })));
	dated.sort((a, b) => b.mtime - a.mtime);
	return join(dir, dated[0]?.f ?? name);
}

app.get('/api/logs/:file', async (req, res) => {
	const allowed = new Set(['cloudgate.log', 'cloudflared.log', 'update-history.log']);
	if (!allowed.has(req.params.file)) {
		res.status(403).json({ error: 'Forbidden' });
		return;
	}
	const path = await logPath(req.params.file);
	if (!existsSync(path)) {
		res.status(404).json({ error: 'Not found' });
		return;
	}
	try {
		const content = await readFile(path, 'utf8');
		res.setHeader('Content-Type', 'text/plain; charset=utf-8');
		res.send(content.slice(-200_000)); // last ~200KB
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

// --- DB backups: list + restore ------------------------------------------

interface BackupEntry {
	name: string;
	size: number;
	mtime: string;
	type: 'pre-update' | 'manual';
}

/**
 * A backup file name is whatever sits in the directory, and a restored archive
 * can carry any name a filesystem accepts — quotes and angle brackets included.
 * Names outside this set are never anything CloudGate wrote, so they are simply
 * not listed rather than escaped downstream.
 */
const SAFE_BACKUP_NAME = /^[A-Za-z0-9._-]+\.sqlite$/;

app.get('/api/backups', (_req, res) => {
	const dir = join(DATA_DIR, 'db', 'backups');
	const entries: BackupEntry[] = [];
	if (existsSync(dir)) {
		for (const name of readdirSync(dir)) {
			if (!SAFE_BACKUP_NAME.test(name)) continue;
			try {
				const stat = statSync(join(dir, name));
				entries.push({
					name,
					size: stat.size,
					mtime: stat.mtime.toISOString(),
					type: name.startsWith('pre-update-') ? 'pre-update' : 'manual',
				});
			} catch {
				/* ignore stat failure */
			}
		}
	}
	// Newest first
	entries.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
	res.json({ backups: entries });
});

app.post('/api/restore-db', blockCrossSite, async (req, res) => {
	const body = req.body as { name?: string; confirm?: string; force?: boolean };
	if (!body?.name) {
		res.status(400).json({ error: 'Missing "name"' });
		return;
	}
	if (body.confirm !== 'I-UNDERSTAND') {
		res.status(400).json({ error: 'Confirmation phrase missing or wrong (must be "I-UNDERSTAND")' });
		return;
	}
	const safe = body.name.replace(/[^a-zA-Z0-9._-]/g, '');
	// The strip above already rules out traversal; this rules out copying some
	// unrelated file in the backups directory over the live database.
	if (!safe.endsWith('.sqlite')) {
		res.status(400).json({ error: 'Backup name must end in .sqlite' });
		return;
	}
	const src = join(DATA_DIR, 'db', 'backups', safe);
	const dst = join(DATA_DIR, 'db', 'db.sqlite');
	if (!existsSync(src)) {
		res.status(404).json({ error: 'Backup not found' });
		return;
	}
	// Overwriting a newer live DB with an older snapshot silently loses
	// everything written since. Require an explicit second confirmation.
	if (existsSync(dst) && body.force !== true && statSync(src).mtimeMs < statSync(dst).mtimeMs) {
		res.status(409).json({
			error: 'This backup is older than the current database — restoring it discards newer changes.',
			code: 'BACKUP_OLDER_THAN_LIVE_DB',
		});
		return;
	}
	try {
		// Remove the live database before copying instead of writing over it.
		// This service runs unprivileged while the backend runs as root, so the
		// file it is replacing is typically root-owned: opening it for writing
		// would fail, while unlinking it only needs write permission on the
		// directory, which /data's ownership gives us. The replacement is then
		// created fresh, owned by this service.
		if (existsSync(dst)) await unlink(dst);
		await copyFile(src, dst);
		// Remove WAL/SHM files — they'll be regenerated against the restored DB
		for (const aux of ['db.sqlite-wal', 'db.sqlite-shm']) {
			const path = join(DATA_DIR, 'db', aux);
			if (existsSync(path)) await unlink(path).catch(() => null);
		}
		res.json({ ok: true, restored: safe, message: 'DB restored. Restart the container.' });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

// --- Soft reset: clear bootstrap markers, keep data ----------------------

app.post('/api/soft-reset', blockCrossSite, async (req, res) => {
	const body = req.body as { confirm?: string };
	if (body.confirm !== 'I-UNDERSTAND') {
		res.status(400).json({ error: 'Confirmation phrase missing or wrong' });
		return;
	}
	for (const marker of ['.bootstrap-complete', '.bootstrap-error', '.bootstrap-outcome']) {
		const path = join(DATA_DIR, marker);
		if (existsSync(path)) {
			try {
				await unlink(path);
			} catch {
				/* ignore */
			}
		}
	}
	res.json({ ok: true, message: 'Bootstrap markers cleared. Restart the container to re-bootstrap.' });
});

// --- Hard reset: move everything into /data/.broken-<ts> ------------------

/** Previous hard resets live here; never fold one archive into the next. */
const ARCHIVE_PREFIX = '.broken-';

app.post('/api/hard-reset', blockCrossSite, (req, res) => {
	const body = req.body as { confirm?: string };
	// Stricter confirmation phrase to make accidents harder.
	if (body.confirm !== 'YES-I-WANT-TO-LOSE-ALL-DATA') {
		res.status(400).json({
			error: 'Confirmation phrase missing or wrong. Must literally be "YES-I-WANT-TO-LOSE-ALL-DATA".',
		});
		return;
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
	// Inside /data, NOT beside it. /data is a Docker volume mount, so a sibling
	// path like /data.broken.<ts> sits on the container's own layer: rename(2)
	// refuses to cross that boundary (EXDEV), which made this endpoint fail on
	// the first entry — and on any setup where it did succeed, the "archived"
	// secrets and database were thrown away with the next container recreate,
	// while the UI promised they were safe on the volume.
	const archiveDir = join(DATA_DIR, `${ARCHIVE_PREFIX}${stamp}`);
	try {
		mkdirSync(archiveDir, { recursive: true });
		const failed: { name: string; error: string }[] = [];
		for (const name of readdirSync(DATA_DIR)) {
			if (name.startsWith(ARCHIVE_PREFIX)) continue;
			try {
				renameSync(join(DATA_DIR, name), join(archiveDir, name));
			} catch (err) {
				// Report rather than abort: stopping halfway would leave /data
				// split between the archive and itself with no way back.
				failed.push({ name, error: (err as Error).message });
			}
		}
		if (failed.length > 0) {
			res.status(500).json({
				error: 'Some entries could not be archived — /data is now partially reset.',
				archived: archiveDir,
				failed,
			});
			return;
		}
		res.json({
			ok: true,
			archived: archiveDir,
			message: `Old /data moved to ${archiveDir}. Restart the container — it will bootstrap fresh.`,
		});
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

// --- listen ---------------------------------------------------------------

// Loopback only: nginx proxies to 127.0.0.1:8001 and this UI has no auth, so
// it must not be reachable from other containers on the Docker network.
app.listen(PORT, '127.0.0.1', () => {
	console.log(`[recovery-ui] Listening on port ${PORT}, DATA_DIR=${DATA_DIR}`);
	console.log(`[recovery-ui] Recovery token: ${RECOVERY_TOKEN}`);
	try {
		writeFileSync(join(DATA_DIR, '.recovery-token'), `${RECOVERY_TOKEN}\n`, { mode: 0o600 });
	} catch {
		/* /data may be unwritable in exactly the failure this UI exists for — the log line is enough */
	}
});

// ---------------------------------------------------------------------------

async function readJsonIfExists(path: string): Promise<unknown | null> {
	if (!existsSync(path)) return null;
	try {
		return JSON.parse(await readFile(path, 'utf8'));
	} catch {
		return null;
	}
}

async function readTextIfExists(path: string): Promise<string | null> {
	if (!existsSync(path)) return null;
	try {
		return (await readFile(path, 'utf8')).trim();
	} catch {
		return null;
	}
}

function renderPage(nonce: string): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CloudGate Recovery</title>
<style>
  * { box-sizing: border-box; }
  body {
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    margin: 0; padding: 0; background: #111; color: #e0e0e0;
  }
  .wrap { max-width: 760px; margin: 0 auto; padding: 32px 20px; }
  h1 { font-size: 28px; margin: 0 0 8px; color: #ff9966; }
  h2 { font-size: 18px; margin: 24px 0 8px; }
  .badge { display: inline-block; background: #ff9966; color: #111; padding: 2px 10px;
           border-radius: 4px; font-weight: 600; font-size: 12px; text-transform: uppercase; }
  .card { background: #1a1a1a; border: 1px solid #2a2a2a; border-radius: 8px;
          padding: 16px; margin: 16px 0; }
  .danger { border-color: #5a2020; }
  pre { background: #0a0a0a; padding: 12px; border-radius: 4px;
        overflow-x: auto; font-size: 13px; max-height: 320px; }
  button { background: #ff9966; color: #111; border: 0; padding: 8px 14px;
           border-radius: 4px; cursor: pointer; font-weight: 600; font-size: 13px;
           margin: 4px 8px 4px 0; }
  button.secondary { background: #2a2a2a; color: #e0e0e0; }
  button.danger { background: #5a2020; color: #ffaaaa; }
  button:hover { opacity: 0.85; }
  a { color: #ff9966; }
  .muted { color: #888; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 6px 8px; border-bottom: 1px solid #2a2a2a; text-align: left; }
  .ok { color: #66cc88; }
  .err { color: #ff8888; }
</style>
</head>
<body>
  <div class="wrap">
    <span class="badge">Recovery Mode</span>
    <h1>CloudGate could not start normally</h1>
    <p class="muted">The main backend service failed to come up. Your data in <code>/data</code> is untouched.</p>

    <div class="card">
      <h2>Recovery token</h2>
      <p class="muted">Every action here needs the one-time token printed in the container log
        (<code>docker logs cloudgate</code>, line <code>[recovery-ui] Recovery token: …</code>)
        or stored in <code>/data/.recovery-token</code>.</p>
      <p><input id="token" type="password" autocomplete="off" spellcheck="false" placeholder="recovery token"
        style="width: 100%; max-width: 420px; padding: 8px; background: #0a0a0a; color: #e0e0e0; border: 1px solid #2a2a2a; border-radius: 4px;">
        <button id="token-save">Unlock</button></p>
    </div>

    <div class="card">
      <h2>Status</h2>
      <pre id="status">loading…</pre>
    </div>

    <div class="card">
      <h2>Logs</h2>
      <p>
        <button data-log="cloudgate.log">cloudgate.log</button>
        <button data-log="cloudflared.log">cloudflared.log</button>
        <button data-log="update-history.log">update-history.log</button>
      </p>
      <pre id="log" class="muted">Pick a log above…</pre>
    </div>

    <div class="card">
      <h2>Database backups</h2>
      <p class="muted">Restoring will overwrite the current DB. After restore, restart the container.</p>
      <div id="backups">loading…</div>
    </div>

    <div class="card danger">
      <h2>Reset options</h2>
      <p class="muted">In order of severity. All require typing a confirmation phrase.</p>

      <p>
        <strong>Soft reset</strong> — clear bootstrap markers, then restart.
        Keeps all your data + secrets. Re-runs migrations.
      </p>
      <button class="secondary" id="soft-reset">Soft reset…</button>

      <p style="margin-top: 16px;">
        <strong>Hard reset</strong> — move everything in <code>/data</code> into
        <code>/data/.broken-&lt;ts&gt;</code>. Next start: completely fresh.
        Old data stays on the volume (you can copy it out later).
      </p>
      <button class="danger" id="hard-reset">Hard reset…</button>
    </div>

    <div class="card">
      <h2>What now?</h2>
      <ul>
        <li>Most failures are fixed by a clean container restart: <code>docker restart cloudgate</code>.</li>
        <li>If you see a bootstrap error above, the soft reset is usually enough.</li>
        <li>Hard reset is the last resort — keep an off-host backup before doing it.</li>
        <li>Share the logs above when filing an issue.</li>
      </ul>
    </div>

    <p class="muted" style="margin-top: 32px;">
      CloudGate Recovery UI · <a href="https://github.com/Elias02345/CloudGate">github.com/Elias02345/CloudGate</a>
    </p>
  </div>

<script nonce="${nonce}">
// The token lives only in this tab's sessionStorage and rides a header —
// never a URL, never a cookie (a cookie would be sent cross-site).
function token() { return sessionStorage.getItem('cg-recovery-token') || ''; }
function api(path, opts) {
  opts = opts || {};
  opts.headers = Object.assign({}, opts.headers || {}, { 'X-Cloudgate-Recovery-Token': token() });
  return fetch(path, opts);
}
document.getElementById('token').value = token();
document.getElementById('token-save').addEventListener('click', function () {
  sessionStorage.setItem('cg-recovery-token', document.getElementById('token').value.trim());
  loadStatus();
  loadBackups();
});

function loadStatus() {
  api('/api/status').then(r => r.json()).then(s => {
    document.getElementById('status').textContent = JSON.stringify(s, null, 2);
  }).catch(e => {
    document.getElementById('status').textContent = 'Could not fetch status: ' + e.message;
  });
}
loadStatus();

function loadLog(name) {
  const el = document.getElementById('log');
  el.textContent = 'loading ' + name + '…';
  api('/api/logs/' + encodeURIComponent(name)).then(r => {
    if (!r.ok) return r.json().then(j => Promise.reject(new Error(j.error)));
    return r.text();
  }).then(text => {
    el.textContent = text || '(empty)';
  }).catch(e => {
    el.textContent = 'Error: ' + e.message;
  });
}

// Built node by node rather than as a string. The old version pasted the file
// name into the row's HTML and into an inline onclick, so a name carrying a
// quote ran as script on the one page that can wipe /data without a login.
function loadBackups() {
  const el = document.getElementById('backups');
  api('/api/backups').then(r => r.json()).then(j => {
    el.textContent = '';
    if (!j.backups) { el.textContent = j.error || 'Unavailable'; return; }
    if (!j.backups.length) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'No backups found in /data/db/backups/';
      el.appendChild(empty);
      return;
    }
    const table = document.createElement('table');
    const head = table.insertRow();
    for (const label of ['Name', 'Size', 'When', 'Type', '']) {
      const th = document.createElement('th');
      th.textContent = label;
      head.appendChild(th);
    }
    for (const b of j.backups) {
      const row = table.insertRow();
      const code = document.createElement('code');
      code.textContent = b.name;
      row.insertCell().appendChild(code);
      row.insertCell().textContent = (b.size / 1024).toFixed(0) + ' KB';
      row.insertCell().textContent = b.mtime.slice(0, 19);
      row.insertCell().textContent = b.type;
      const restore = document.createElement('button');
      restore.textContent = 'Restore';
      restore.addEventListener('click', function () { restoreDb(b.name); });
      row.insertCell().appendChild(restore);
    }
    el.appendChild(table);
  }).catch(e => { el.textContent = 'Error: ' + e.message; });
}
loadBackups();

// Handlers are attached here rather than written as onclick attributes: an
// inline handler is script, and CSP has no way to carry the nonce on one.
for (const button of document.querySelectorAll('button[data-log]')) {
  button.addEventListener('click', function () { loadLog(button.dataset.log); });
}
document.getElementById('soft-reset').addEventListener('click', doSoftReset);
document.getElementById('hard-reset').addEventListener('click', doHardReset);

function restoreDb(name, force) {
  const phrase = prompt('This will OVERWRITE the current database with ' + name +
    '.\\nType exactly:  I-UNDERSTAND  to proceed.');
  if (phrase !== 'I-UNDERSTAND') return;
  api('/api/restore-db', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, confirm: phrase, force: force === true })
  }).then(r => r.json()).then(j => {
    if (j.code === 'BACKUP_OLDER_THAN_LIVE_DB') {
      if (confirm(j.error + '\\n\\nRestore it anyway?')) restoreDb(name, true);
      return;
    }
    if (j.ok) {
      alert('Restored: ' + j.restored + '\\n\\nNow run: docker restart cloudgate');
    } else {
      alert('Restore failed: ' + (j.error || 'unknown'));
    }
  }).catch(e => alert('Error: ' + e.message));
}

function doSoftReset() {
  const phrase = prompt('Soft reset will clear bootstrap markers (your data is kept).\\nType exactly:  I-UNDERSTAND');
  if (phrase !== 'I-UNDERSTAND') return;
  api('/api/soft-reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: phrase })
  }).then(r => r.json()).then(j => {
    alert(j.ok ? (j.message + '\\nRun: docker restart cloudgate') : (j.error || 'failed'));
  }).catch(e => alert('Error: ' + e.message));
}

function doHardReset() {
  const phrase = prompt('HARD reset moves /data aside — fresh start.\\n' +
    'Type EXACTLY:  YES-I-WANT-TO-LOSE-ALL-DATA');
  if (phrase !== 'YES-I-WANT-TO-LOSE-ALL-DATA') return;
  api('/api/hard-reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: phrase })
  }).then(r => r.json()).then(j => {
    alert(j.ok ? (j.message + '\\nRun: docker restart cloudgate') : (j.error || 'failed'));
  }).catch(e => alert('Error: ' + e.message));
}
</script>
</body>
</html>`;
}
