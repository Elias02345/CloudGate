/**
 * Pentest P-1: body-parser attaches the raw request body to its SyntaxError,
 * and the old error handler logged that object whole — a malformed JSON
 * request carrying a password or backup passphrase ended up verbatim in the
 * append-only log, and the client got a 500. The handler must answer 400 and
 * log only a summary.
 */

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let server: Server;
let base: string;
const logged: unknown[] = [];

beforeAll(async () => {
	const { logger } = await import('../src/logger.js');
	// Capture everything any child logger writes.
	const write = (obj: unknown) => logged.push(obj);
	vi.spyOn(logger, 'child').mockImplementation(
		() =>
			({
				info: write,
				warn: write,
				error: write,
				debug: write,
				fatal: write,
				trace: write,
			}) as never
	);
	const { errorHandler } = await import('../src/middleware/error-handler.js');
	const app = express();
	app.use(express.json({ limit: '1kb' }));
	app.post('/echo', (req, res) => {
		res.json(req.body);
	});
	app.get('/boom', () => {
		const e = new Error('kaboom') as Error & { body?: string };
		e.body = 'SECRET-IN-ERROR-BODY';
		throw e;
	});
	app.use(errorHandler);
	server = app.listen(0, '127.0.0.1');
	await new Promise<void>((resolve) => server.once('listening', resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
	vi.restoreAllMocks();
});

describe('errorHandler', () => {
	it('answers malformed JSON with 400 and never logs the body', async () => {
		const sentinel = 'SENTINEL-PASSWORD-9f3a';
		const res = await fetch(`${base}/echo`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: `{email:admin@test.local,password:${sentinel}}`,
		});
		expect(res.status).toBe(400);
		expect((await res.json()).code).toBe('BAD_REQUEST');
		expect(JSON.stringify(logged)).not.toContain(sentinel);
	});

	it('answers an oversized body with 413', async () => {
		const res = await fetch(`${base}/echo`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ x: 'a'.repeat(4096) }),
		});
		expect(res.status).toBe(413);
	});

	it('keeps 500 for real errors and drops extra error properties from the log', async () => {
		const res = await fetch(`${base}/boom`);
		expect(res.status).toBe(500);
		expect(JSON.stringify(logged)).toContain('kaboom');
		expect(JSON.stringify(logged)).not.toContain('SECRET-IN-ERROR-BODY');
	});
});

describe('redactQuerySecrets', () => {
	it('redacts credential query parameters only', async () => {
		const { redactQuerySecrets } = await import('../src/services/log-hygiene.js');
		expect(redactQuerySecrets('/api/events?ticket=abc.def&x=1')).toBe('/api/events?ticket=[redacted]&x=1');
		expect(redactQuerySecrets('/a?b=1&token=zzz')).toBe('/a?b=1&token=[redacted]');
		expect(redactQuerySecrets('/a?monkey=1')).toBe('/a?monkey=1');
	});
});
