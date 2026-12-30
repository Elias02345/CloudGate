import type { ErrorRequestHandler } from 'express';
import { childLogger } from '../logger.js';
import { sanitiseError } from '../services/log-hygiene.js';

const log = childLogger('http');

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
	// Client errors raised by middleware (body-parser: malformed JSON, body
	// too large, bad charset) carry `status`/`statusCode` + `expose`. Answer
	// them as 4xx, and NEVER log the error object as-is: body-parser attaches
	// the raw request body to it, which put passwords and backup
	// passphrases from a malformed request into the append-only log.
	const status = Number(err?.status ?? err?.statusCode);
	if (Number.isInteger(status) && status >= 400 && status < 500) {
		log.warn({ status, type: err?.type, method: req.method, path: req.path }, 'Rejected client error');
		if (res.headersSent) return;
		if (status === 413) {
			res.status(413).json({ error: 'Request body too large', code: 'PAYLOAD_TOO_LARGE' });
		} else if (err?.type === 'entity.parse.failed') {
			res.status(400).json({ error: 'Malformed JSON body', code: 'BAD_REQUEST' });
		} else {
			res.status(status).json({ error: 'Bad request', code: 'BAD_REQUEST' });
		}
		return;
	}
	log.error({ err: sanitiseError(err), method: req.method, path: req.path }, 'Unhandled error in request');
	if (res.headersSent) return;
	res.status(500).json({ error: 'Internal Server Error', code: 'INTERNAL' });
};
