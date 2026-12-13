/**
 * nginx host-template test.
 *
 * Guards the local_nginx render path. Two things are checked:
 *
 *  1. The rendered config is *syntactically valid nginx*. This is not
 *     theoretical: the template used to be rendered by a Liquid engine with
 *     `trimOutputLeft: true`, which ate the space in `server {{ forward_host }}`
 *     and produced `server192.168.1.50:8123;` — a config that fails `nginx -t`,
 *     so no local_nginx host could ever deploy. A string assertion would not
 *     have caught it; running the real binary does. When nginx isn't installed
 *     (most dev machines) that half is skipped, and the whitespace-sensitive
 *     directives are asserted textually instead so the regression still can't
 *     come back silently.
 *
 *  2. Each `forwarded_headers` mode emits the headers it promises — this is
 *     what makes Home Assistant work or fail behind CloudGate.
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type RenderHost, renderHostConfig } from '../src/services/nginx-config.js';

const execFileAsync = promisify(execFile);

let tmpDir: string;
let nginxAvailable = false;

const baseHost: RenderHost = {
	id: 1,
	hostname: 'ha.example.com',
	forward_scheme: 'http',
	forward_host: '192.168.1.50',
	forward_port: 8123,
	path_prefix: '/',
	no_tls_verify: false,
};

beforeAll(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'cloudgate-nginx-'));
	try {
		await execFileAsync('nginx', ['-v']);
		nginxAvailable = true;
	} catch {
		nginxAvailable = false;
	}
});

afterAll(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

/**
 * Run the rendered configs through a real `nginx -t`, laid out the way the
 * container does it: included from inside an `http { }` block.
 *
 * The `[::]` listeners are dropped because CI containers frequently have no
 * IPv6 stack, and `socket() [::]:80 failed` would fail the test for reasons
 * that have nothing to do with the template.
 *
 * Returns the verdict rather than throwing on any non-zero exit. `nginx -t`
 * fails for plenty of environmental reasons that say nothing about our
 * config — an unwritable compiled-in default error-log path when the runner
 * is not root, a missing IPv6 stack, an nginx too old for `-e`. Only an
 * `[emerg]` naming a file we generated is a real regression; everything else
 * is reported as `skipped` so a CI runner's setup cannot turn into a red
 * build (or, worse, into a green one that never checked anything).
 */
type NginxVerdict =
	| { kind: 'ok' }
	| { kind: 'invalid'; reason: string }
	| { kind: 'skipped'; reason: string };

async function runNginxTest(root: string, confPath: string): Promise<NginxVerdict> {
	// `-e` overrides the compiled-in error-log path, which is the usual
	// reason `nginx -t` fails as a non-root user. It needs nginx >= 1.19.5,
	// so fall back to a plain invocation when it isn't understood.
	const attempts = [
		['-t', '-p', root, '-c', confPath, '-e', join(root, 'error.log')],
		['-t', '-c', confPath],
	];

	let last = '';
	for (const args of attempts) {
		let output: string;
		try {
			const { stdout, stderr } = await execFileAsync('nginx', args);
			output = `${stdout}${stderr}`;
		} catch (err) {
			const e = err as { stdout?: string; stderr?: string; message?: string };
			output = `${e.stdout ?? ''}${e.stderr ?? ''}${e.message ?? ''}`;
		}
		last = output;

		if (output.includes('syntax is ok')) return { kind: 'ok' };
		// An [emerg] pointing at one of the files we just wrote is a genuine
		// config defect — exactly what this test exists to catch.
		if (output.includes('[emerg]') && output.includes(join(root, 'hosts'))) {
			return { kind: 'invalid', reason: output.trim() };
		}
		if (!output.includes('invalid option')) break;
	}
	return { kind: 'skipped', reason: last.trim() || 'nginx produced no usable verdict' };
}

async function assertNginxAccepts(configs: string[]): Promise<NginxVerdict> {
	const root = join(tmpDir, `case-${Math.random().toString(36).slice(2)}`);
	mkdirSync(join(root, 'hosts'), { recursive: true });
	configs.forEach((conf, i) => {
		const withoutV6 = conf
			.split('\n')
			.filter((l) => !l.includes('[::]'))
			.join('\n');
		writeFileSync(join(root, 'hosts', `${i + 1}.conf`), withoutV6);
	});
	writeFileSync(
		join(root, 'nginx.conf'),
		[
			'worker_processes 1;',
			`error_log ${join(root, 'error.log')};`,
			`pid ${join(root, 'nginx.pid')};`,
			'events { worker_connections 64; }',
			'http {',
			'  access_log off;',
			`  client_body_temp_path ${join(root, 'body')};`,
			`  proxy_temp_path ${join(root, 'proxy')};`,
			`  fastcgi_temp_path ${join(root, 'fastcgi')};`,
			`  uwsgi_temp_path ${join(root, 'uwsgi')};`,
			`  scgi_temp_path ${join(root, 'scgi')};`,
			'  server { listen 8099 default_server; server_name _; }',
			`  include ${join(root, 'hosts')}/*.conf;`,
			'}',
		].join('\n')
	);

	return runNginxTest(root, join(root, 'nginx.conf'));
}

describe('nginx host template', () => {
	it('separates directives from their arguments', async () => {
		const conf = await renderHostConfig(baseHost);
		// The exact shapes the trimOutputLeft bug destroyed.
		expect(conf).toContain('server 192.168.1.50:8123;');
		expect(conf).toContain('server_name ha.example.com;');
		expect(conf).toContain('proxy_pass http://cloudgate_host_1;');
		expect(conf).not.toMatch(/server192\.168/);
		expect(conf).not.toMatch(/server_nameha/);
	});

	it('does not run the TLS block into the preceding directive', async () => {
		const conf = await renderHostConfig({
			...baseHost,
			cert_path: '/data/nginx/certs/ha.crt',
			cert_key_path: '/data/nginx/certs/ha.key',
		});
		expect(conf).not.toMatch(/;listen 443/);
		expect(conf).toContain('ssl_certificate /data/nginx/certs/ha.crt;');
	});

	it('only sends Connection: upgrade when the client asked for one', async () => {
		const conf = await renderHostConfig(baseHost);
		// Per-host variable name: two host files must be able to coexist in
		// the same http{} block without redeclaring the same map variable.
		expect(conf).toContain('map $http_upgrade $cg_conn_upgrade_1 {');
		expect(conf).toContain('proxy_set_header Connection $cg_conn_upgrade_1;');
		expect(conf).not.toContain('proxy_set_header Connection "upgrade";');
	});

	it('is self-contained — declares every variable it uses', async () => {
		const conf = await renderHostConfig(baseHost);
		// The self-updater never replaces the image-level nginx config, so a
		// host file may not depend on anything declared there.
		const used = [...conf.matchAll(/\$cg_[a-z_0-9]+/g)].map((m) => m[0]);
		expect(used.length).toBeGreaterThan(0);
		for (const variable of new Set(used)) {
			expect(conf).toContain(`map $http_upgrade ${variable} {`);
		}
	});

	describe('forwarded_headers', () => {
		it('defaults to appending our hop, preserving the client IP', async () => {
			const conf = await renderHostConfig(baseHost);
			expect(conf).toContain('proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;');
		});

		it('client_ip_only sends exactly one entry', async () => {
			const conf = await renderHostConfig({ ...baseHost, forwarded_headers: 'client_ip_only' });
			expect(conf).toContain('proxy_set_header X-Forwarded-For $remote_addr;');
			expect(conf).not.toContain('$proxy_add_x_forwarded_for');
		});

		it('strip omits every forwarded header', async () => {
			const conf = await renderHostConfig({ ...baseHost, forwarded_headers: 'strip' });
			// An empty value is how nginx is told to drop a header entirely.
			expect(conf).toContain('proxy_set_header X-Forwarded-For "";');
			expect(conf).toContain('proxy_set_header X-Forwarded-Proto "";');
			expect(conf).toContain('proxy_set_header X-Forwarded-Host "";');
			expect(conf).not.toContain('$proxy_add_x_forwarded_for');
		});
	});

	describe('config-injection payloads (defence in depth for pre-existing rows)', () => {
		// The schema at packages/shared/src/types/host.ts rejects these on the
		// way in now, but writeHostConfig() re-renders rows that were already
		// in the DB before that validation existed, so the render-time
		// sanitiser in toTemplateHost() must independently neutralise them.

		it('path_prefix cannot close the location block and open a file-serving one', async () => {
			// The exact exploit from the security audit: this renders as
			// syntactically valid nginx that turns the container root into a
			// static file server, exposing /data/secrets and /data/db over HTTP.
			const payload = '/ { root /; try_files $uri =404; } location /dummy';
			const conf = await renderHostConfig({ ...baseHost, path_prefix: payload });
			expect(conf).not.toContain('root /;');
			expect(conf).not.toContain('try_files $uri =404;');
			// Exactly one location block survives.
			expect(conf.match(/location /g)?.length ?? 0).toBe(1);
		});

		it('path_prefix strips whitespace, braces, semicolons, quotes and backslashes', async () => {
			const conf = await renderHostConfig({
				...baseHost,
				path_prefix: '/a b{c}d;e"f\'g\\h',
			});
			const locationLine = conf.split('\n').find((l) => l.trim().startsWith('location '));
			expect(locationLine).toBeDefined();
			expect(locationLine).toBe('    location /abcdefgh {');
		});

		it('hostname cannot inject directives into server_name or the header comment', async () => {
			const payload = 'evil.example.com;\n    add_header X-Injected yes;\n    #';
			const conf = await renderHostConfig({ ...baseHost, hostname: payload });
			expect(conf).not.toContain('add_header X-Injected');
			const serverName = conf.split('\n').find((l) => l.trim().startsWith('server_name '));
			expect(serverName?.trim()).toBe('server_name evil.example.comadd_headerX-Injectedyes;');
			// The comment stays a single line.
			expect(conf.split('\n').filter((l) => l.includes('# Host #')).length).toBe(1);
		});

		it('forward_host cannot terminate the upstream directive', async () => {
			const payload = '127.0.0.1; } server { listen 1234; #';
			const conf = await renderHostConfig({ ...baseHost, forward_host: payload });
			expect(conf).not.toMatch(/server 127\.0\.0\.1;\s*\}\s*server\s*\{/);
			expect(conf.match(/^server \{/gm)?.length ?? 0).toBe(1);
		});

		it('brackets a bare IPv6 forward_host in the upstream server line', async () => {
			const conf = await renderHostConfig({ ...baseHost, forward_host: 'fe80::1' });
			expect(conf).toContain('server [fe80::1]:8123;');
		});

		it('leaves an already-bracketed IPv6 forward_host alone', async () => {
			const conf = await renderHostConfig({ ...baseHost, forward_host: '[fe80::1]' });
			expect(conf).toContain('server [fe80::1]:8123;');
		});
	});

	describe('Host header override', () => {
		it('defaults to $host', async () => {
			const conf = await renderHostConfig(baseHost);
			expect(conf).toContain('proxy_set_header Host $host;');
		});

		it('quotes an explicit override', async () => {
			const conf = await renderHostConfig({ ...baseHost, http_host_header: 'homeassistant.local:8123' });
			expect(conf).toContain('proxy_set_header Host "homeassistant.local:8123";');
		});

		it('strips characters that could terminate a directive', async () => {
			const conf = await renderHostConfig({
				...baseHost,
				http_host_header: 'ha.local; } server { listen 1234; #',
			});
			expect(conf).not.toMatch(/proxy_set_header Host "[^"]*[;{}]/);
			// One server block in, one server block out.
			expect(conf.match(/^server \{/gm)?.length ?? 0).toBe(1);
		});
	});

	it('never listens on 8080 — that port is reserved for the image-level management UI', async () => {
		// 8080 is the app-store management port (see docker/nginx/cloudgate.conf
		// and recovery.conf). A generated per-host block that also bound it
		// would conflict with nginx's `default_server` there and could shadow
		// the admin UI/API on platforms that publish only 8080.
		const configs = await Promise.all([
			renderHostConfig(baseHost),
			renderHostConfig({
				...baseHost,
				id: 2,
				cert_path: '/data/nginx/certs/ha.crt',
				cert_key_path: '/data/nginx/certs/ha.key',
			}),
		]);
		for (const conf of configs) {
			expect(conf).not.toMatch(/listen\s+(\[::\]:)?8080\b/);
		}
	});

	it('produces a config real nginx accepts', async () => {
		if (!nginxAvailable) {
			// Textual assertions above still cover the regression; skip the
			// binary check rather than failing on machines without nginx.
			return;
		}
		const configs = await Promise.all([
			renderHostConfig({ ...baseHost, id: 1 }),
			renderHostConfig({ ...baseHost, id: 2, forwarded_headers: 'standard' }),
			renderHostConfig({ ...baseHost, id: 3, forwarded_headers: 'client_ip_only' }),
			renderHostConfig({ ...baseHost, id: 4, forwarded_headers: 'strip' }),
			renderHostConfig({
				...baseHost,
				id: 5,
				hostname: 'other.example.com',
				forwarded_headers: 'strip',
				http_host_header: 'ha.local; } evil {',
				no_tls_verify: true,
				forward_scheme: 'https',
			}),
		]);
		// Prove the harness has teeth before trusting its verdict: feed it the
		// exact breakage the trimOutputLeft bug produced and require a
		// rejection. Without this, an environmental skip would look identical
		// to a pass and this whole test could rot into a no-op.
		const sabotaged = (await renderHostConfig({ ...baseHost, id: 9 })).replace(
			'server 192.168.1.50:8123;',
			'server192.168.1.50:8123;'
		);
		const control = await assertNginxAccepts([sabotaged]);
		if (control.kind === 'skipped') return; // runner can't judge; neither can we
		expect(control.kind).toBe('invalid');

		const verdict = await assertNginxAccepts(configs);
		// Fail loudly on a real config defect; stay quiet when the runner
		// simply can't give us a verdict.
		if (verdict.kind === 'invalid') {
			throw new Error(`nginx rejected a generated host config:\n${verdict.reason}`);
		}
		expect(['ok', 'skipped']).toContain(verdict.kind);
	});
});
