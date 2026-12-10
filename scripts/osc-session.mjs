// Swap / smoke OSC and eval helper. Snapshot engine params, refuse official
// ports, restore afterward. Never target the live official app.
//
//   import { assertNotOfficial, officialPorts, snapshotEngine, restoreEngine } from './osc-session.mjs';
//
// Official app.vjfx.mac listens on HTTP 5300 / relay 5301 / OSC 9000. Pose
// screenshots against a unique-bundle smoke app with -debugHooks YES and unique
// ports, then restore.

export const officialPorts = Object.freeze({ http: 5300, relay: 5301, osc: 9000 });

const DEFAULT_KEYS = ['mode', 'pcSource', 'pcView'];

export function assertNotOfficial(ports = {}) {
  const hits = [];
  for (const [name, official] of Object.entries(officialPorts)) {
    const v = Number(ports[name]);
    if (Number.isFinite(v) && v === official) hits.push(`${name}=${v}`);
  }
  if (hits.length) {
    throw new Error(
      `refusing official VJFX ports (${hits.join(', ')}). ` +
      `Point swap/smoke checks at a unique-bundle smoke app, never 5300/5301/9000.`,
    );
  }
}

export async function evalEngine(httpPort, src, { timeoutMs = 8000 } = {}) {
  assertNotOfficial({ http: httpPort });
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(`http://127.0.0.1:${httpPort}/api/native/eval`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: src,
      signal: ac.signal,
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`/api/native/eval ${r.status}: ${text}`);
    return text ? JSON.parse(text) : null;
  } finally {
    clearTimeout(t);
  }
}

export async function snapshotEngine(httpPort, keys = DEFAULT_KEYS) {
  const list = [...new Set(keys)];
  const src = `return Object.fromEntries(${JSON.stringify(list)}.map((k) => [k, (window.P ?? engine.P)[k]]));`;
  const snap = await evalEngine(httpPort, src);
  if (!snap || typeof snap !== 'object') throw new Error('snapshotEngine: empty snapshot (is -debugHooks YES on a smoke bundle?)');
  return snap;
}

export async function restoreEngine(httpPort, snap) {
  if (!snap || typeof snap !== 'object') throw new Error('restoreEngine: missing snapshot');
  const src = `
    const snap = ${JSON.stringify(snap)};
    const P = window.P ?? engine.P;
    if (snap.mode != null && snap.mode !== P.mode && typeof window.setMode === 'function') window.setMode(snap.mode);
    for (const [k, v] of Object.entries(snap)) {
      if (k === 'mode') continue;
      P[k] = v;
    }
    window.panel?.update?.();
    window.panel?.rebuild?.();
    return Object.fromEntries(Object.keys(snap).map((k) => [k, (window.P ?? engine.P)[k]]));
  `;
  return evalEngine(httpPort, src);
}
