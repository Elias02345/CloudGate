import { describe, expect, it } from 'vitest';
import { decideOutcome, type OutcomeEvidence } from '../src/api/update-outcome.js';
import type { LastUpdateMarker } from '../src/api/updates.js';

const marker = (over: Partial<LastUpdateMarker> = {}): LastUpdateMarker => ({
	from: '0.10.2',
	to: 'v0.11.0',
	outcome: 'succeeded',
	reason: '',
	started_at: '20261224T120000Z',
	...over,
});

const evidence = (over: Partial<OutcomeEvidence> = {}): OutcomeEvidence => ({
	runningVersion: '0.10.2',
	startingVersion: '0.10.2',
	marker: null,
	previousMarker: null,
	status: { state: 'installing', last_error: null },
	runSeen: true,
	...over,
});

describe('decideOutcome', () => {
	it('keeps waiting while the old backend is still answering', () => {
		// The regression: this used to be reported as "rolled back".
		expect(decideOutcome(evidence())).toBeNull();
		expect(decideOutcome(evidence({ status: null }))).toBeNull();
	});

	it('ignores the marker of an earlier update, whatever it says', () => {
		for (const outcome of ['rolled_back', 'failed', 'succeeded'] as const) {
			const old = marker({ outcome, started_at: '20261201T080000Z' });
			expect(decideOutcome(evidence({ marker: old, previousMarker: old.started_at }))).toBeNull();
		}
	});

	it('does not judge by a marker when it is unknown which one is new', () => {
		expect(
			decideOutcome(evidence({ marker: marker({ outcome: 'rolled_back' }), previousMarker: undefined }))
		).toBeNull();
	});

	it('reports success once another version answers', () => {
		expect(decideOutcome(evidence({ runningVersion: '0.11.0' }))).toEqual({ phase: 'success' });
	});

	it('does not mistake a leading "v" for a version change', () => {
		expect(decideOutcome(evidence({ runningVersion: 'v0.10.2' }))).toBeNull();
	});

	it('still reports a real rollback, with its reason', () => {
		const m = marker({ outcome: 'rolled_back', reason: 'migrations failed' });
		expect(decideOutcome(evidence({ marker: m, previousMarker: '20261201T080000Z' }))).toEqual({
			phase: 'rolled_back',
			reason: 'migrations failed',
		});
	});

	it('reports a failure before the swap', () => {
		expect(decideOutcome(evidence({ status: { state: 'failed', last_error: 'SHA256 mismatch' } }))).toEqual({
			phase: 'failed',
			reason: 'SHA256 mismatch',
		});
	});

	it('ignores a failed state left over from before this run', () => {
		expect(
			decideOutcome(
				evidence({ runSeen: false, status: { state: 'failed', last_error: 'GitHub API: HTTP 403' } })
			)
		).toBeNull();
	});
});
