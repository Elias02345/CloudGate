/**
 * Decides how an update ended — from evidence only, never as a guess.
 *
 * The progress modal used to conclude "rolled back" whenever the backend
 * answered with the old version. That is also exactly what a healthy update
 * looks like until the swap happens, so every update was reported as rolled
 * back. An unchanged version means "not finished yet"; a rollback or failure
 * has to be reported by the updater itself, for this very run.
 */

import type { LastUpdateMarker, UpdateStatus } from './updates.js';

export type UpdateOutcome = { phase: 'success' } | { phase: 'rolled_back' | 'failed'; reason: string | null };

export interface OutcomeEvidence {
	/** Version /api/health reports right now. */
	runningVersion: string;
	/** Version that was running when the update started. */
	startingVersion: string;
	/** Newest marker written by apply-update.sh, null when there is none. */
	marker: LastUpdateMarker | null;
	/**
	 * `started_at` of the marker that already existed when this update began
	 * (null: there was none, undefined: not known). Only a different marker
	 * says anything about this run.
	 */
	previousMarker: string | null | undefined;
	/** Current updater status, null when it could not be read. */
	status: Pick<UpdateStatus, 'state' | 'last_error'> | null;
	/** Whether this run was seen in progress — before that, `failed` is left over from an earlier one. */
	runSeen: boolean;
}

const bare = (version: string): string => version.replace(/^v/, '');

/** Null means: still running, keep polling. */
export function decideOutcome(e: OutcomeEvidence): UpdateOutcome | null {
	if (bare(e.runningVersion) !== bare(e.startingVersion)) return { phase: 'success' };

	if (e.marker && e.previousMarker !== undefined && e.marker.started_at !== e.previousMarker) {
		if (e.marker.outcome === 'succeeded') return { phase: 'success' };
		return { phase: e.marker.outcome, reason: e.marker.reason || null };
	}

	if (e.runSeen && e.status?.state === 'failed') {
		return { phase: 'failed', reason: e.status.last_error };
	}
	return null;
}

const ACTIVE_STATES: ReadonlyArray<UpdateStatus['state']> = [
	'downloading',
	'verifying',
	'installing',
	'rolling_back',
];

/** True while the backend reports an install in flight. */
export function isUpdateRunning(status: Pick<UpdateStatus, 'state'> | null | undefined): boolean {
	return !!status && ACTIVE_STATES.includes(status.state);
}
