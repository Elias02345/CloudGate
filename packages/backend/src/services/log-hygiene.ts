/**
 * Keep credentials and request data out of the append-only log (/data/logs).
 */

/**
 * Copy only the diagnostic fields of an error. Libraries hang request data
 * (body, headers, config with credentials) off their errors; pino's err
 * serializer would log every enumerable property.
 */
export function sanitiseError(err: unknown): Record<string, unknown> {
	if (!(err instanceof Error)) return { message: String(err) };
	const e = err as Error & { code?: unknown; type?: unknown };
	return { type: e.name, message: e.message, code: e.code, errType: e.type, stack: e.stack };
}

const SECRET_QUERY_PARAMS =
	/([?&](?:ticket|token|access_token|api_key|apikey|key|passphrase|password)=)[^&#]*/gi;

/** Replace the value of credential-looking query parameters with [redacted]. */
export function redactQuerySecrets(url: string): string {
	return url.replace(SECRET_QUERY_PARAMS, '$1[redacted]');
}

/**
 * pino-http request serializer. The standard one also logs Express's parsed
 * query and params, which repeats every credential the URL was just cleared of.
 */
export function serialiseRequest<T extends { url?: string; query?: unknown; params?: unknown }>(req: T): T {
	if (typeof req.url === 'string') req.url = redactQuerySecrets(req.url);
	req.query = undefined;
	req.params = undefined;
	return req;
}
