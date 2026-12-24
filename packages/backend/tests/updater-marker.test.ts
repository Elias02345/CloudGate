import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	getStatus,
	parseUpdateMarker,
	readLastUpdateMarker,
	triggerInstall,
} from '../src/services/updater.js';

const MARKER = {
	from: '0.10.2',
	to: 'v0.11.0',
	outcome: 'rolled_back',
	reason: 'migrations failed',
	started_at: '20261224T120000Z',
};

describe('update marker', () => {
	it('parses a clean marker', () => {
		expect(parseUpdateMarker(JSON.stringify(MARKER))).toEqual(MARKER);
	});

	it('still reads a marker whose reason holds raw command output', () => {
		// What apply-update.sh up to 0.10.2 writes: unescaped tab and backslash.
		const raw = `{\n  "outcome": "rolled_back",\n  "reason": "exit=1:\tat C:\\dir \x1b[31mError"\n}`;
		expect(() => JSON.parse(raw)).toThrow();
		const marker = parseUpdateMarker(raw);
		expect(marker.outcome).toBe('rolled_back');
		expect(marker.reason).toContain('C:\\dir');
	});
});

describe('with a data directory', () => {
	let dir: string;
	const previous = process.env.CLOUDGATE_DATA_DIR;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'cg-marker-'));
		await mkdir(join(dir, 'updates'));
		process.env.CLOUDGATE_DATA_DIR = dir;
	});
	afterEach(async () => {
		// biome-ignore lint/performance/noDelete: assigning undefined would store the string "undefined"
		if (previous === undefined) delete process.env.CLOUDGATE_DATA_DIR;
		else process.env.CLOUDGATE_DATA_DIR = previous;
		await rm(dir, { recursive: true, force: true });
	});

	it('returns the newest marker', async () => {
		const older = { ...MARKER, outcome: 'succeeded', started_at: '20261201T120000Z' };
		await writeFile(join(dir, 'updates', '.last-update-20261224T120000Z.json'), JSON.stringify(MARKER));
		await writeFile(join(dir, 'updates', '.last-update-20261201T120000Z.json'), JSON.stringify(older));
		expect((await readLastUpdateMarker())?.outcome).toBe('rolled_back');
	});

	it('a second install request does not disturb the state of the running one', async () => {
		await writeFile(join(dir, 'updates', '.update.lock'), String(Date.now()));
		const before = getStatus();
		await expect(triggerInstall('v9.9.9')).rejects.toThrow(/already in progress/);
		expect(getStatus()).toEqual(before);
	});
});
