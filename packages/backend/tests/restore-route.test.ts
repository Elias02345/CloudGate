/**
 * The restore route has no unauthenticated entry point any more: the former
 * POST /api/restore/first-run (dead code — bootstrap always created an install
 * before the server listened) and the public /eligibility probe are gone, and
 * POST /api/restore requires an admin session. The body reader stops
 * buffering as soon as the size limit is exceeded.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let tmpDir: string;
let server: Server;
let base: string;
let lastBodyResult: unknown;

beforeAll(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'cloudgate-restore-route-'));
	process.env.CLOUDGATE_DATA_DIR = tmpDir;

	const { restoreRouter, readBodyLimited } = await import('../src/routes/restore.js');
	const app = express();
	app.use('/api/restore', restoreRouter);
	app.post('/limited', async (req, res) => {
		const r = await readBodyLimited(req, 1024);
		lastBodyResult = r === 'too_large' ? r : (r as Buffer).length;
		res.status(r === 'too_large' ? 413 : 200).json({ r: lastBodyResult });
	});

	server = app.listen(0, '127.0.0.1');
	await new Promise<void>((resolve) => server.once('listening', resolve));
	const port = (server.address() as AddressInfo).port;
	base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('restore route surface', () => {
	it('no longer serves the unauthenticated first-run restore', async () => {
		const res = await fetch(`${base}/api/restore/first-run`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/octet-stream', 'X-Cloudgate-Passphrase': 'whatever-pass' },
			body: Buffer.from('not a real backup'),
		});
		expect(res.status).toBe(404);
	});

	it('no longer serves the public eligibility probe', async () => {
		const res = await fetch(`${base}/api/restore/eligibility`);
		expect(res.status).toBe(404);
	});

	it('requires authentication for POST /api/restore', async () => {
		const res = await fetch(`${base}/api/restore?force=true`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/octet-stream', 'X-Cloudgate-Passphrase': 'whatever-pass' },
			body: Buffer.from('not a real backup'),
		});
		expect(res.status).toBe(401);
	});
});

describe('readBodyLimited', () => {
	it('returns the body when it fits', async () => {
		const res = await fetch(`${base}/limited`, { method: 'POST', body: Buffer.alloc(1000, 1) });
		expect(res.status).toBe(200);
		expect(lastBodyResult).toBe(1000);
	});

	it('rejects an oversized body by Content-Length without reading it', async () => {
		const res = await fetch(`${base}/limited`, { method: 'POST', body: Buffer.alloc(4096, 1) });
		expect(res.status).toBe(413);
		expect(lastBodyResult).toBe('too_large');
	});

	it('rejects an oversized chunked body once the limit is crossed', async () => {
		const chunks = [Buffer.alloc(800, 1), Buffer.alloc(800, 1), Buffer.alloc(800, 1)];
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				const next = chunks.shift();
				if (next) controller.enqueue(next);
				else controller.close();
			},
		});
		const res = await fetch(`${base}/limited`, {
			method: 'POST',
			body: stream,
			// @ts-expect-error — undici needs duplex for a streamed request body
			duplex: 'half',
		}).catch(() => null);
		// Either a 413 or a reset connection is acceptable; both mean we stopped reading.
		if (res) expect(res.status).toBe(413);
		expect(lastBodyResult).toBe('too_large');
	});
});
