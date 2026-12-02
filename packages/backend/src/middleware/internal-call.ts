/**
 * Marks the loopback requests the MCP server makes against our own REST API.
 *
 * The token lives only in this process's memory. Its single effect is that
 * such a request is not counted a second time by the API-key rate limiter —
 * it still needs the caller's API key and passes every scope check.
 */

import { randomBytes } from 'node:crypto';
import type { Request } from 'express';

export const INTERNAL_HEADER = 'x-cloudgate-internal';
export const INTERNAL_TOKEN = randomBytes(32).toString('hex');

export function isInternalCall(req: Request): boolean {
	return req.header(INTERNAL_HEADER) === INTERNAL_TOKEN;
}
