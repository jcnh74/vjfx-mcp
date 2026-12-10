// Which VJFX engine may vjfx-mcp talk to?
//
// Pattern followed: scripts/osc-session.mjs `assertNotOfficial` (the swap/smoke
// helper that refuses the official ports 5300/5301/9000), lifted into the MCP
// layer so every mutating or rendering tool shares ONE rule instead of each tool
// re-checking. The default target is the unique-bundle TEST engine (5720).
// Official engine access needs an explicit VJFX_MCP_ALLOW_OFFICIAL=1.
// Original MIT-licensed work for VJFX.

export const DEFAULT_ENGINE_URL = 'http://127.0.0.1:5720';
/** Official app.vjfx.mac ports. Kept in sync with scripts/osc-session.mjs (a test pins this). */
export const OFFICIAL_ENGINE_PORTS = Object.freeze({ http: 5300, relay: 5301, osc: 9000 });
export const ALLOW_OFFICIAL_ENV = 'VJFX_MCP_ALLOW_OFFICIAL';

export function engineUrl(url?: string): string {
  return String(url || process.env.VJFX_ENGINE_URL || DEFAULT_ENGINE_URL).replace(/\/$/, '');
}

export function officialAllowed(): boolean {
  return process.env[ALLOW_OFFICIAL_ENV] === '1';
}

export type EngineTarget =
  | { ok: true; base: string; host: string; port: number; official: boolean }
  | { ok: false; code: 'bad-url' | 'non-loopback' | 'official-engine'; error: string; base: string };

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Resolve and vet an engine URL.
 *  - Always loopback only (the engine's /api/modes and /api/native surfaces are loopback APIs).
 *  - `mutating: true` (reload, set mode, eval, render, audio injection) refuses the official
 *    ports unless VJFX_MCP_ALLOW_OFFICIAL=1. Read-only GETs (`mutating: false`) may look at it.
 */
export function resolveEngineTarget(url: string | undefined, opts: { mutating: boolean }): EngineTarget {
  const base = engineUrl(url);
  let u: URL;
  try { u = new URL(base); } catch { return { ok: false, code: 'bad-url', error: `not a valid engine URL: ${base}`, base }; }
  const host = u.hostname.toLowerCase();
  if (!LOOPBACK.has(host)) {
    return { ok: false, code: 'non-loopback', error: `engine URL must be loopback (127.0.0.1 / localhost), got ${host}`, base };
  }
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  const official = (Object.values(OFFICIAL_ENGINE_PORTS) as number[]).includes(port);
  if (official && opts.mutating && !officialAllowed()) {
    return {
      ok: false,
      code: 'official-engine',
      base,
      error:
        `refusing to modify or render on the OFFICIAL VJFX engine (port ${port}). ` +
        `Target the TEST engine instead: call start_preview_engine, then use ${DEFAULT_ENGINE_URL} ` +
        `(set VJFX_ENGINE_URL or pass url). Only set ${ALLOW_OFFICIAL_ENV}=1 if you explicitly want the live app touched.`,
    };
  }
  return { ok: true, base: `${u.protocol}//${u.host}`, host, port, official };
}
