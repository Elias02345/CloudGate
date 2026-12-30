/**
 * @deprecated Moved to `services/tunnel-providers/cloudflared/config-writer.ts`.
 * Re-exported here so existing imports (routes/tunnels.ts, tests) keep working.
 */
export {
	buildContext,
	type RenderContext,
	type RenderHost,
	readCurrentConfig,
	renderConfig,
	writeConfig,
} from './tunnel-providers/cloudflared/config-writer.js';
