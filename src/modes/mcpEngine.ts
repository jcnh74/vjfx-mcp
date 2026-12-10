// TEST-engine tools for vjfx-mcp: preview_mode, set_active_mode, get_engine_stats,
// set_audio_scenario, start_preview_engine.
//
// Pattern followed: scripts/osc-session.mjs (evalEngine / snapshotEngine / restoreEngine
// against a unique-bundle app started with -debugHooks YES) and the Circuit Tunnel
// preview run (window.__exportStill + rAF frame timing + a scripted AudioAnalyzer).
// Every call goes through resolveEngineTarget (engineGuard.ts), so none of it can
// reach the official engine unless VJFX_MCP_ALLOW_OFFICIAL=1.
//
// The page-side work is plain JS source strings (buildXxxSrc) run via POST /api/native/eval;
// they are exported so tests can run the SAME source against a mock engine.
// Original MIT-licensed work for VJFX.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveEngineTarget, DEFAULT_ENGINE_URL, type EngineTarget } from './engineGuard';
import { configuredModesDir, listModes, triggerReload } from './mcpTools';
import { scopedKey } from './manifest';
import { scanPackage } from './scanNode';
import { resolveModeDir } from './safePath';
import { MODE_ID_RE } from './limits';
import { applyHostLoad, budgetFindings, edgeBands, fullBleedFindings, idleFindings, staticReview, summarize, vignetteRatio, type EdgeProfile, type Finding } from './mcpQuality';
import { validateManifest, type ModeManifest } from './manifest';
import { reservedModeNames } from './appLineup';

export type ToolImage = { name: string; data: string; mimeType: 'image/png' };
export type ToolResult = { value: Record<string, unknown> & { ok: boolean }; images: ToolImage[] };

// ---------------------------------------------------------------------------
// Audio scenarios (what the scripted AudioAnalyzer feeds the shader's uKick/uBass/...)
// ---------------------------------------------------------------------------
export type AudioScript = {
  kick: number; bass: number; mid: number; high: number; snare: number; hat: number;
  sub: number; level: number; energy: number; onset: number; beat: boolean; beatPhase: number;
};
export const AUDIO_SCENARIOS: Record<'calm' | 'kick' | 'drop', AudioScript> = {
  calm: { kick: 0, bass: 0.04, mid: 0.05, high: 0.03, snare: 0, hat: 0, sub: 0.03, level: 0.06, energy: 0.05, onset: 0, beat: false, beatPhase: 0.5 },
  kick: { kick: 1, bass: 0.35, mid: 0.2, high: 0.12, snare: 0, hat: 0.15, sub: 0.5, level: 0.3, energy: 0.22, onset: 1, beat: true, beatPhase: 0 },
  drop: { kick: 0.85, bass: 0.95, mid: 0.7, high: 0.6, snare: 0.5, hat: 0.5, sub: 0.9, level: 0.9, energy: 0.95, onset: 0.4, beat: false, beatPhase: 0.2 },
};
export const SCENARIO_NAMES = ['calm', 'kick', 'drop', 'show'] as const;
export type ScenarioName = (typeof SCENARIO_NAMES)[number];

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------
export class EngineError extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}

/** POST a function body to /api/native/eval (needs a -debugHooks YES engine) and parse the JSON result. */
export async function evalEngine(base: string, src: string, timeoutMs = 20000): Promise<any> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(`${base}/api/native/eval`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: src, signal: ac.signal });
    const text = await r.text();
    if (r.status === 404) {
      throw new EngineError(`${base} has no /api/native/eval: that engine was not launched with -debugHooks YES. Use start_preview_engine.`, 'no-debug-hooks');
    }
    if (!r.ok) throw new EngineError(`/api/native/eval ${r.status}: ${text.slice(0, 400)}`, 'eval-failed');
    return text ? JSON.parse(text) : null;
  } catch (e) {
    if (e instanceof EngineError) throw e;
    const err = e as Error;
    if (err.name === 'AbortError') throw new EngineError(`engine at ${base} did not answer within ${timeoutMs} ms`, 'timeout');
    throw new EngineError(`no engine reachable at ${base} (${err.message}). Call start_preview_engine first.`, 'unreachable');
  } finally {
    clearTimeout(t);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const J = (v: unknown) => JSON.stringify(v);

function refuse(target: Extract<EngineTarget, { ok: false }>) {
  return { value: { ok: false as const, url: target.base, code: target.code, error: target.error }, images: [] as ToolImage[] };
}
function fail(e: unknown, extra: Record<string, unknown> = {}): ToolResult {
  const err = e as EngineError;
  return { value: { ok: false, code: err.code ?? 'error', error: err.message, ...extra }, images: [] };
}

// ---------------------------------------------------------------------------
// Page-side sources (function bodies; they `return` JSON-able values)
// ---------------------------------------------------------------------------
export const buildReadySrc = () => `
  return { visible: document.visibilityState !== 'hidden', ready: typeof window.setMode === 'function' && !!window.P && !!window.__userModes && typeof window.__perf === 'function' && typeof window.__exportStill === 'function',
           origin: location.origin, mode: window.P && window.P.mode };`;

export const buildResolveSrc = (id: string) => `
  const st = window.__userModes.status();
  const want = ${J(id)};
  const pick = (m) => ({ id: m.id, name: m.name, folder: m.folder, state: m.state, rev: m.rev, error: m.error || null, issues: m.issues || [], quarantineReason: m.quarantineReason || null, warmupMs: m.warmupMs ?? null });
  const found = st.modes.find((m) => m.id === want || m.folder === want) || null;
  return { root: st.root, available: st.available, mode: window.P.mode, found: found && pick(found), all: st.modes.map(pick) };`;

/** Snapshot (first call wins, so a crashed preview can still be undone), switch mode, then apply controls. */
export const buildPrepareSrc = (o: { name: string; controls: Record<string, unknown>; tier: string; autoQuality: boolean }) => `
  const P = window.P;
  const controls = ${J(o.controls)};
  const snap = (window.__vjfxMcpSnap = window.__vjfxMcpSnap || { mode: P.mode, keys: {} });
  for (const k of ['qualityTier', 'autoQuality', 'resolutionScale', 'audioReactive', 'beatPhase'].concat(Object.keys(controls))) {
    if (!(k in snap.keys)) snap.keys[k] = P[k];
  }
  if (typeof window.__setQualityTier === 'function') window.__setQualityTier(${J(o.tier)});
  P.audioReactive = true;
  P.resolutionScale = 1;
  P.autoQuality = ${o.autoQuality ? 'true' : 'false'};
  window.setMode(${J(o.name)}, { crossfade: false, immediate: true });
  for (const [k, v] of Object.entries(controls)) P[k] = v;
  if (window.panel && window.panel.rebuild) window.panel.rebuild();
  return { mode: P.mode, snapshotMode: snap.mode };`;

export const buildRestoreSrc = (o: { keepActive: boolean }) => `
  const P = window.P;
  const a = window.__audioAnalyzer;
  if (a && a.__vjfxMcp) a.__vjfxMcp.active = false;
  const snap = window.__vjfxMcpSnap;
  if (!snap) return { restored: false, reason: 'nothing to restore', mode: P.mode };
  ${o.keepActive ? '' : `if (snap.mode != null && snap.mode !== P.mode) window.setMode(snap.mode, { crossfade: false, immediate: true });`}
  for (const [k, v] of Object.entries(snap.keys)) { if (v === undefined) delete P[k]; else P[k] = v; }
  if (typeof window.__setQualityTier === 'function' && snap.keys.qualityTier) window.__setQualityTier(snap.keys.qualityTier);
  for (const [k, v] of Object.entries(snap.keys)) { if (v === undefined) delete P[k]; else P[k] = v; }
  delete window.__vjfxMcpSnap;
  if (window.panel && window.panel.rebuild) window.panel.rebuild();
  return { restored: true, mode: P.mode, keptActive: ${o.keepActive ? 'true' : 'false'} };`;

/** Install (once) a wrapper on AudioAnalyzer.update that overwrites the audio frame while a script is active. */
export const buildAudioSrc = (o: { script?: Partial<AudioScript>; show?: boolean; off?: boolean }) => `
  const a = window.__audioAnalyzer;
  if (!a) throw new Error('engine has no __audioAnalyzer');
  let ctl = a.__vjfxMcp;
  if (!ctl) {
    ctl = a.__vjfxMcp = { active: false, show: false, v: {} };
    const orig = a.update.bind(a);
    const showFrame = (t) => {
      const ph = (t * 2) % 1, k = Math.exp(-ph * 5), h = Math.exp(-((t * 4) % 1) * 9) * 0.6;
      const e = 0.35 + 0.3 * Math.sin(t * 0.45);
      return { kick: k, bass: 0.25 + 0.5 * k, mid: 0.2 + 0.2 * Math.sin(t * 1.3) ** 2, high: 0.15 + h, snare: ((t * 2 + 0.5) % 2) < 0.1 ? 0.7 : 0.05, hat: h,
               sub: 0.2 + 0.5 * k, level: e, energy: e, onset: ph < 0.06 ? 1 : 0, beat: ph < 0.06, beatPhase: ph };
    };
    a.update = function () {
      orig();
      if (!ctl.active) return;
      const s = ctl.show ? showFrame(performance.now() / 1000) : ctl.v;
      const put = (o) => { if (!o) return;
        o.kickEnv = s.kick; o.kick = s.kick; o.bassEnv = s.bass; o.bass = s.bass; o.midEnv = s.mid; o.mid = s.mid;
        o.highEnv = s.high; o.high = s.high; o.snareEnv = s.snare; o.hatEnv = s.hat; o.sub = s.sub;
        o.level = s.level; o.energy = s.energy; o.onset = s.onset; o.beatDetected = !!s.beat; o.kickDetected = !!s.beat; };
      put(this.state);
      put(typeof this.frame === 'function' ? this.frame() : null);
      if (window.P) window.P.beatPhase = s.beatPhase;
    };
  }
  ${o.off ? `ctl.active = false;` : `ctl.v = ${J(o.script ?? AUDIO_SCENARIOS.calm)}; ctl.show = ${o.show ? 'true' : 'false'}; ctl.active = true;`}
  return { installed: true, active: ctl.active, show: ctl.show, script: ctl.v };`;

/** Frame-pacing over `seconds` of real rAF frames: the same number the user sees. */
export const buildFpsSrc = (seconds: number) => `
  const ms = ${Math.round(seconds * 1000)};
  const d = [];
  let last = performance.now(); const t0 = last;
  let stalled = false;
  await new Promise((resolve) => {
    const guard = setTimeout(() => { stalled = true; resolve(); }, ms + 3000);
    const tick = (now) => { d.push(now - last); last = now; if (now - t0 < ms) requestAnimationFrame(tick); else { clearTimeout(guard); resolve(); } };
    requestAnimationFrame(tick);
  });
  if (stalled || d.length < 3) throw new Error('no animation frames: the engine window is hidden/occluded (document.visibilityState=' + document.visibilityState + ')');
  d.shift();
  const s = d.slice().sort((x, y) => x - y);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  const med = q(0.5), worst = s[s.length - 1], p95 = q(0.95);
  return { frames: d.length, seconds: ${seconds}, medianFrameMs: +med.toFixed(2), p95FrameMs: +p95.toFixed(2), maxFrameMs: +worst.toFixed(2),
           medianFps: +(1000 / med).toFixed(2), minFps: +(1000 / worst).toFixed(2), p5Fps: +(1000 / p95).toFixed(2),
           over20msPct: +(100 * d.filter((x) => x > 20).length / Math.max(1, d.length)).toFixed(1) };`;

/** Luminance statistics of the DISPLAYED still (after the engine's own curve), from a 64x36 downscale. */
const LUMA_STATS = `
  const sb = await createImageBitmap(blob);
  const sc = document.createElement('canvas'); sc.width = 64; sc.height = 36;
  const sg = sc.getContext('2d'); sg.drawImage(sb, 0, 0, 64, 36);
  const px = sg.getImageData(0, 0, 64, 36).data;
  const L = []; let sr = 0, sgc = 0, sbc = 0;
  for (let i = 0; i < px.length; i += 4) { L.push((0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255); sr += px[i]; sgc += px[i + 1]; sbc += px[i + 2]; }
  L.sort((a, b) => a - b);
  const q = (p) => L[Math.min(L.length - 1, Math.floor(p * L.length))];
  const n = L.length, mean = L.reduce((a, b) => a + b, 0) / n;
  const look = { meanLuma: +mean.toFixed(3), p5: +q(0.05).toFixed(3), p50: +q(0.5).toFixed(3), p95: +q(0.95).toFixed(3),
                 nearBlackPct: +(100 * L.filter((v) => v < 0.08).length / n).toFixed(1), brightPct: +(100 * L.filter((v) => v > 0.9).length / n).toFixed(1),
                 meanRGB: [Math.round(sr / n), Math.round(sgc / n), Math.round(sbc / n)] };`;

const B64 = `let bin = ''; for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));`;

/**
 * Row / column luma profile of the displayed still (long side 128 px): what mcpQuality.fullBleedFindings reads to find
 * letterbox bars, dark edges and frame-like vignettes. Needs the `sb` bitmap from LUMA_STATS.
 */
const EDGE_STATS = `
  const ek = 128 / (Math.max(sb.width, sb.height) || 1);
  const ew = Math.max(8, Math.round(sb.width * ek)), eh = Math.max(8, Math.round(sb.height * ek));
  const ec = document.createElement('canvas'); ec.width = ew; ec.height = eh;
  const eg = ec.getContext('2d'); eg.drawImage(sb, 0, 0, ew, eh);
  const ep = eg.getImageData(0, 0, ew, eh).data;
  const rm = new Array(eh).fill(0), rx = new Array(eh).fill(0), cm = new Array(ew).fill(0), cx = new Array(ew).fill(0);
  let cs = 0, cn = 0, ts = 0, rs = 0, rc = 0;
  // Row stats use only the central 60% of each row, column stats the central 60% of each column: the free-tier watermark and
  // corner HUD sit in the outer corners and must not light up an otherwise black bar.
  for (let y = 0; y < eh; y++) for (let x = 0; x < ew; x++) {
    const i = (y * ew + x) * 4, l = (0.2126 * ep[i] + 0.7152 * ep[i + 1] + 0.0722 * ep[i + 2]) / 255;
    ts += l;
    if ((x < ew * 0.06 || x >= ew * 0.94 || y < eh * 0.06 || y >= eh * 0.94) && !(x >= ew * 0.65 && y >= eh * 0.88)) { rs += l; rc++; }
    if (x >= ew * 0.2 && x < ew * 0.8) { rm[y] += l; if (l > rx[y]) rx[y] = l; }
    if (y >= eh * 0.2 && y < eh * 0.8) { cm[x] += l; if (l > cx[x]) cx[x] = l; }
    if (x >= ew * 0.25 && x < ew * 0.75 && y >= eh * 0.25 && y < eh * 0.75) { cs += l; cn++; }
  }
  const r3 = (v) => Math.round(v * 1000) / 1000;
  const edge = { w: ew, h: eh, rowMean: rm.map((v) => r3(v / Math.max(1, Math.round(ew * 0.6)))), rowMax: rx.map(r3), colMean: cm.map((v) => r3(v / Math.max(1, Math.round(eh * 0.6)))), colMax: cx.map(r3), centerMean: r3(cs / Math.max(1, cn)), ringMean: r3(rs / Math.max(1, rc)), meanLuma: r3(ts / (ew * eh)) };`;

/** Render one still via __exportStill. `keep` stores the Blob page-side for contact-sheet composition. */
export const buildCaptureSrc = (o: { name: string; w: number; h: number; inline: boolean; edges?: boolean }) => `
  const blob = await window.__exportStill({ w: ${o.w}, h: ${o.h} });
  (window.__vjfxMcpShots = window.__vjfxMcpShots || {})[${J(o.name)}] = blob;
  ${LUMA_STATS}
  ${o.edges ? EDGE_STATS : 'const edge = undefined;'}
  ${o.inline ? `const u8 = new Uint8Array(await blob.arrayBuffer()); ${B64} return { name: ${J(o.name)}, w: ${o.w}, h: ${o.h}, bytes: u8.length, look, edge, b64: btoa(bin) };`
    : `return { name: ${J(o.name)}, w: ${o.w}, h: ${o.h}, bytes: blob.size, look, edge };`}`;

export const buildSheetSrc = (names: string[]) => `
  const names = ${J(names)};
  const shots = window.__vjfxMcpShots || {};
  const bmps = await Promise.all(names.map((n) => createImageBitmap(shots[n])));
  const cw = bmps[0].width, ch = bmps[0].height;
  const c = document.createElement('canvas'); c.width = cw * names.length; c.height = ch;
  const g = c.getContext('2d');
  bmps.forEach((b, i) => g.drawImage(b, i * cw, 0));
  g.font = 'bold ' + Math.max(12, Math.round(ch / 22)) + 'px sans-serif';
  names.forEach((n, i) => { g.fillStyle = 'rgba(0,0,0,0.55)'; g.fillRect(i * cw, 0, Math.round(cw * 0.22), Math.round(ch / 11)); g.fillStyle = '#fff'; g.fillText(n, i * cw + 8, Math.round(ch / 14)); });
  const blob = await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('toBlob'))), 'image/png'));
  const u8 = new Uint8Array(await blob.arrayBuffer()); ${B64}
  window.__vjfxMcpShots = {};
  return { w: c.width, h: c.height, bytes: u8.length, b64: btoa(bin) };`;

/** Contact sheet for check_mode_quality: shots of DIFFERENT aspect ratios scaled to one height, each with its aspect label. */
export const buildAspectSheetSrc = (items: { name: string; label: string }[]) => `
  const items = ${J(items)};
  const shots = window.__vjfxMcpShots || {};
  const bmps = await Promise.all(items.map((it) => createImageBitmap(shots[it.name])));
  const H = 360, gap = 6;
  const ws = bmps.map((b) => Math.max(1, Math.round(b.width * H / b.height)));
  const c = document.createElement('canvas'); c.width = ws.reduce((a, b) => a + b, 0) + gap * (items.length - 1); c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#ff00ff'; g.fillRect(0, 0, c.width, c.height);
  let x = 0;
  bmps.forEach((b, i) => { g.drawImage(b, x, 0, ws[i], H); g.fillStyle = 'rgba(0,0,0,0.6)'; g.fillRect(x, 0, 74, 22); g.fillStyle = '#fff'; g.font = 'bold 15px sans-serif'; g.fillText(items[i].label, x + 6, 16); x += ws[i] + gap; });
  const blob = await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('toBlob'))), 'image/png'));
  const u8 = new Uint8Array(await blob.arrayBuffer()); ${B64}
  window.__vjfxMcpShots = {};
  return { w: c.width, h: c.height, bytes: u8.length, b64: btoa(bin) };`;

export const buildStatsSrc = () => `
  const um = window.__userModes, st = um.status();
  const cur = st.modes.find((m) => m.name === window.P.mode) || null;
  return { mode: window.P.mode, root: st.root, perf: window.__perf(), quality: window.__quality ? window.__quality() : null,
           userMode: cur && { id: cur.id, name: cur.name, state: cur.state, error: cur.error || null, quarantineReason: cur.quarantineReason || null, warmupMs: cur.warmupMs ?? null },
           userModes: st.modes.map((m) => ({ id: m.id, name: m.name, state: m.state })),
           renderStats: um.stats ? um.stats() : null };`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
/**
 * The runner's own stats are the authority on compile errors: a never-good mode's runner is built
 * lazily when it first goes on stage, and the catalog status object that records its error is
 * replaced by the next refresh (so /api/modes/status can say "ok" for a shader that failed).
 */
export function compileProblem(stats: any): string | null {
  const rs = stats?.renderStats;
  if (!rs) return null;
  if (rs.error) return String(rs.error);
  if (rs.ready === false) return 'shader runner is not ready (still compiling or failed to build)';
  return null;
}

type Pick = { id: string | null; name: string | null; folder: string; state: string; rev: string; error: string | null; issues: any[]; quarantineReason: string | null; warmupMs: number | null };

/** Coerce user-supplied control values using the mode's manifest on disk; unknown keys are reported, not sent. */
export function mapControls(id: string, controls: Record<string, unknown> | undefined, dir?: string) {
  const out: Record<string, unknown> = {};
  const applied: Record<string, unknown> = {};
  const problems: string[] = [];
  if (!controls || !Object.keys(controls).length) return { pkeys: out, applied, problems };
  let manifest: any = null;
  try {
    const root = configuredModesDir(dir);
    const loc = resolveModeDir(root, id);
    if (loc.ok) manifest = JSON.parse(fs.readFileSync(path.join(loc.abs, 'manifest.json'), 'utf8'));
  } catch { /* reported below */ }
  const defs = new Map<string, any>();
  for (const sec of manifest?.controls ?? []) for (const c of sec.ctls ?? []) defs.set(c.key, c);
  if (!defs.size) problems.push('could not read the mode manifest to validate control keys');
  for (const [k, v] of Object.entries(controls)) {
    const c = defs.get(k);
    if (!c) { problems.push(`unknown control "${k}" (known: ${[...defs.keys()].join(', ') || 'none'})`); continue; }
    let val: unknown = v;
    if (c.type === 'slider') {
      const n = Number(v);
      if (!Number.isFinite(n)) { problems.push(`control "${k}" needs a number`); continue; }
      val = clamp(n, Number(c.min ?? -Infinity), Number(c.max ?? Infinity));
    } else if (c.type === 'check') val = !!v;
    else if (c.type === 'color') {
      if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) { problems.push(`control "${k}" needs a #rrggbb colour`); continue; }
    } else if (c.type === 'select') {
      if (typeof v === 'number' || typeof v === 'string') val = v;
    }
    out[scopedKey(id, k)] = val;
    applied[k] = val;
  }
  return { pkeys: out, applied, problems };
}

export type LookStats = { meanLuma: number; p5: number; p50: number; p95: number; nearBlackPct: number; brightPct: number; meanRGB: number[] };
/**
 * Objective checks on the displayed image. These exist because a self-critique that only "looks"
 * can talk itself into a washed-out frame (a Codex run claimed "near-blacks maintained" over a flat teal field).
 */
export function lookWarnings(name: string, l: LookStats | undefined): string[] {
  if (!l) return [];
  const w: string[] = [];
  if (l.p5 > 0.25 || l.nearBlackPct < 8) w.push(`${name}: washed out, no real blacks (5th-percentile luma ${l.p5}, ${l.nearBlackPct}% near-black). The engine lifts shadows: lower backgrounds/fog to ~0.000-0.005 and add contrast; do not tone-map.`);
  if (l.p95 < 0.45) w.push(`${name}: too dim, brightest 5% only reach luma ${l.p95}. Add a focal highlight (values 0.2-0.5).`);
  if (l.brightPct > 18) w.push(`${name}: blown out, ${l.brightPct}% of pixels are near-white. Lower gain or clamp highlights.`);
  if (l.p95 - l.p5 < 0.3) w.push(`${name}: flat, contrast (p95 - p5) is only ${(l.p95 - l.p5).toFixed(2)}. Needs a clear focal point and darker surroundings.`);
  return w;
}

export function frameBudgetVerdict(fps: { medianFps: number; minFps: number; medianFrameMs: number; over20msPct: number }) {
  const holds = fps.medianFps >= 57 && fps.over20msPct <= 5;
  return {
    target: '60 fps (16.7 ms) on the Balanced tier, auto-quality off, 100% resolution',
    holds60: holds,
    verdict: holds
      ? 'holds ~60 fps'
      : fps.medianFps >= 45
        ? 'below 60 fps: trim loop counts / layers / feedback taps, or lower per-pixel work'
        : 'well under budget: this will be quarantined or judder live; cut cost first',
  };
}

async function waitForRev(base: string, id: string, diskRev: string | null, tries = 16) {
  let last: any = null;
  for (let i = 0; i < tries; i++) {
    last = await evalEngine(base, buildResolveSrc(id), 8000);
    if (last.found && (!diskRev || last.found.rev === diskRev) && last.found.state !== 'loading') return { info: last, synced: true };
    await sleep(250);
  }
  return { info: last, synced: false };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
export type PreviewArgs = {
  id: string; url?: string; dir?: string;
  controls?: Record<string, unknown>;
  scenario?: ScenarioName; contactSheet?: boolean;
  width?: number; seconds?: number; reload?: boolean;
  keepActive?: boolean; autoQuality?: boolean; save?: boolean;
};

type Session = { base: string; found: Pick; applied: Record<string, unknown>; warnings: string[]; prep: any };

/**
 * Steps shared by preview_mode and check_mode_quality: make sure the engine is awake, has the files on disk, knows the mode,
 * switch to it with the control values, and install the scripted audio. Returns a finished ToolResult for every early exit.
 * Once the engine has been switched, any failure restores it before the error leaves this function.
 */
async function openSession(a: { id: string; url?: string; dir?: string; controls?: Record<string, unknown>; reload?: boolean; autoQuality?: boolean; initialAudio: string }): Promise<{ ok: true; s: Session } | { ok: false; result: ToolResult }> {
  const target = resolveEngineTarget(a.url, { mutating: true });
  if (!target.ok) return { ok: false, result: refuse(target) };
  const base = target.base;
  const id = String(a.id ?? '').trim();
  if (!id) return { ok: false, result: { value: { ok: false, error: 'pass a mode id' }, images: [] } };
  const warnings: string[] = [];
  const ready = await evalEngine(base, buildReadySrc(), 6000);
  if (ready && ready.visible === false) {
    // WebKit pauses rAF for a fully covered window; park the TEST window with a corner uncovered.
    const shown = startPreviewEngine({ action: 'show' }).value;
    await sleep(900);
    const again = await evalEngine(base, buildReadySrc(), 6000);
    if (again?.visible === false) {
      return { ok: false, result: { value: { ok: false, url: base, code: 'engine-occluded', error: `the TEST engine window is fully covered, so it is not rendering (visibilityState=hidden). Automatic repositioning ${shown.ok ? 'did not help' : 'failed: ' + shown.message}. Uncover any part of the "VJFX Test (modes)" window (or grant Accessibility to the process running vjfx-mcp) and retry.` }, images: [] } };
    }
  }
  if (!ready?.ready) return { ok: false, result: { value: { ok: false, url: base, error: 'engine is up but not ready yet (no __userModes / __exportStill). Retry in a few seconds.' }, images: [] } };

  // 1. Make sure the engine has the files on disk.
  let diskRev: string | null = null;
  try { diskRev = (listModes(a.dir).modes as any[]).find((m) => m.folder === id || m.id === id)?.rev ?? null; } catch { /* reported by resolve */ }
  if (a.reload !== false) await triggerReload({ url: base });
  const { info, synced } = await waitForRev(base, id, diskRev);
  if (!synced) warnings.push('engine did not report the latest on-disk revision of this mode; the preview may show older files (is the engine\'s Modes folder the same as VJFX_MODES_DIR?)');
  const root = configuredModesDir(a.dir);
  if (info?.root && path.resolve(String(info.root)) !== path.resolve(root)) {
    warnings.push(`engine loads modes from ${info.root} but vjfx-mcp writes to ${root}; restart the engine with start_preview_engine on the same folder`);
  }
  const found: Pick | null = info?.found ?? null;
  if (!found) {
    return { ok: false, result: { value: { ok: false, url: base, error: `engine does not know a mode "${id}". Known: ${(info?.all ?? []).map((m: Pick) => `${m.id ?? m.folder}(${m.state})`).join(', ') || 'none'}`, warnings }, images: [] } };
  }
  if (found.state !== 'ok') {
    return { ok: false, result: { value: { ok: false, url: base, mode: found, error: `mode "${id}" is ${found.state}${found.error ? `: ${found.error}` : ''}${found.quarantineReason ? ` (${found.quarantineReason})` : ''}. Fix the shader, write it, and preview again.`, warnings }, images: [] } };
  }

  const { pkeys, applied, problems } = mapControls(id, a.controls, a.dir);
  warnings.push(...problems);

  // 2. Switch, apply controls, install the scripted audio.
  try {
    const prep = await evalEngine(base, buildPrepareSrc({ name: found.name as string, controls: pkeys, tier: 'Balanced', autoQuality: !!a.autoQuality }), 15000);
    await evalEngine(base, a.initialAudio, 8000);
    await sleep(1200); // compile + a few live frames
    const early = await evalEngine(base, buildStatsSrc(), 8000);
    const earlyErr = compileProblem(early);
    if (earlyErr) {
      const restoredEarly = await evalEngine(base, buildRestoreSrc({ keepActive: false }), 15000);
      return { ok: false, result: { value: { ok: false, url: base, mode: { id: found.id, name: found.name, state: 'error', compiled: false, quarantined: false, error: earlyErr, quarantineReason: null, issues: found.issues }, onStage: prep?.mode === found.name, error: `shader did not compile: ${earlyErr}`, restored: restoredEarly, warnings, next: 'Fix the GLSL error above (line numbers refer to shader.frag), write_mode_files, then preview_mode again. Remember int sliders need float() casts.' }, images: [] } };
    }
    return { ok: true, s: { base, found, applied, warnings, prep } };
  } catch (e) {
    try { await evalEngine(base, buildRestoreSrc({ keepActive: false }), 8000); } catch { /* best effort */ }
    throw e;
  }
}

export async function previewMode(a: PreviewArgs): Promise<ToolResult> {
  const sheet = !!a.contactSheet;
  const scenario: ScenarioName = SCENARIO_NAMES.includes(a.scenario as ScenarioName) ? (a.scenario as ScenarioName) : 'kick';
  const seconds = clamp(Number(a.seconds ?? 4) || 4, 1, 15);
  let base = '';
  let restoreWanted = false;
  const warnings: string[] = [];
  try {
    const opened = await openSession({
      id: a.id, url: a.url, dir: a.dir, controls: a.controls, reload: a.reload, autoQuality: a.autoQuality,
      initialAudio: buildAudioSrc(sheet || scenario === 'show' ? { show: true, script: AUDIO_SCENARIOS.calm } : { script: AUDIO_SCENARIOS[scenario as 'calm' | 'kick' | 'drop'] }),
    });
    if (!opened.ok) return opened.result;
    const { found, applied, prep } = opened.s;
    base = opened.s.base;
    warnings.push(...opened.s.warnings);
    const id = String(a.id).trim();
    restoreWanted = true;

    // 3. Measure pacing under a pulsing "show" signal (representative of a live set).
    await evalEngine(base, buildAudioSrc({ show: true }), 8000);
    const fps = await evalEngine(base, buildFpsSrc(seconds), seconds * 1000 + 15000);
    const perf = await evalEngine(base, buildStatsSrc(), 8000);

    // 4. Capture.
    const images: ToolImage[] = [];
    const frames: Record<string, unknown>[] = [];
    const w = Math.round(clamp(Number(a.width ?? (sheet ? 480 : 960)) || 960, 160, 1920));
    const h = Math.round((w * 9) / 16);
    if (sheet) {
      const names = ['calm', 'kick', 'drop'] as const;
      for (const n of names) {
        await evalEngine(base, buildAudioSrc({ script: AUDIO_SCENARIOS[n] }), 8000);
        await sleep(n === 'kick' ? 120 : 700);
        frames.push(await evalEngine(base, buildCaptureSrc({ name: n, w, h, inline: false, edges: true }), 30000));
      }
      const s = await evalEngine(base, buildSheetSrc([...names]), 30000);
      images.push({ name: 'contact-sheet', data: s.b64, mimeType: 'image/png' });
      frames.push({ name: 'contact-sheet', w: s.w, h: s.h, bytes: s.bytes });
    } else {
      if (scenario !== 'show') await evalEngine(base, buildAudioSrc({ script: AUDIO_SCENARIOS[scenario as 'calm' | 'kick' | 'drop'] }), 8000);
      await sleep(scenario === 'kick' ? 120 : 600);
      const s = await evalEngine(base, buildCaptureSrc({ name: scenario, w, h, inline: true, edges: true }), 30000);
      images.push({ name: scenario, data: s.b64, mimeType: 'image/png' });
      frames.push({ name: scenario, w: s.w, h: s.h, bytes: s.bytes, look: s.look, edge: s.edge });
    }

    // 5. Final compile / quarantine state AFTER rendering (a slow mode is quarantined while running).
    const after = await evalEngine(base, buildStatsSrc(), 8000);
    const restored = await evalEngine(base, buildRestoreSrc({ keepActive: !!a.keepActive }), 15000);
    restoreWanted = false;

    const userMode = after.userMode ?? perf.userMode;
    const lateErr = compileProblem(after);
    if (lateErr && userMode) { userMode.state = 'error'; userMode.error = lateErr; }
    const quarantined = userMode?.state === 'quarantined' || !!userMode?.quarantineReason;
    let saved: string | undefined;
    if (a.save) {
      const dirOut = path.join(os.tmpdir(), 'vjfx-mcp-previews');
      fs.mkdirSync(dirOut, { recursive: true });
      saved = path.join(dirOut, `${id}-${sheet ? 'sheet' : scenario}-${Date.now()}.png`);
      fs.writeFileSync(saved, Buffer.from(images[0].data, 'base64'));
    }
    const verdict = frameBudgetVerdict(fps);
    const lookIssues = frames.flatMap((f: any) => lookWarnings(String(f.name), f.look));
    // Full-bleed on the 16:9 frames just taken (check_mode_quality also does 9:16). The edge profile is large, so it is
    // reduced to the verdict here instead of being returned.
    const edges = frames.map((f: any) => f.edge as EdgeProfile | undefined).filter((e): e is EdgeProfile => !!e);
    const bleed = fullBleedFindings('16:9', edges);
    for (const f of frames as any[]) delete f.edge;
    const nextBase = lookIssues.length ? 'FIX the lookWarnings first (they are measured, not opinions), then critique against the brief and preview again.' : 'Critique the image against the brief (depth, colour, contrast, focal point, audio response) and revise the shader; iterate at least twice.';
    return {
      value: {
        ok: userMode?.state === 'ok' && prep?.mode === found.name,
        url: base,
        mode: { id: found.id, name: found.name, state: userMode?.state ?? found.state, compiled: userMode?.state === 'ok', quarantined, error: userMode?.error ?? null, quarantineReason: userMode?.quarantineReason ?? null, issues: found.issues, warmupMs: userMode?.warmupMs ?? found.warmupMs },
        onStage: prep?.mode === found.name,
        scenario: sheet ? 'contact sheet: calm | kick | drop' : scenario,
        controlsApplied: applied,
        fps: { ...fps, measuredUnder: 'scripted "show" audio (120 bpm kick, hats, swelling energy), Balanced tier, auto-quality off, 100% resolution' },
        budget: verdict,
        lookWarnings: lookIssues,
        fullBleed: { aspect: '16:9', ok: !bleed.length, findings: bleed, note: 'Only 16:9 is measured here. check_mode_quality also renders 9:16 and runs the static review.' },
        canvas: { width: perf.perf?.width, height: perf.perf?.height, scale: perf.perf?.scale, qualityTier: perf.perf?.qualityTier, cpuMs: perf.perf?.cpuMs, gpuMs: perf.perf?.gpuMs },
        images: frames,
        savedTo: saved ?? null,
        restored,
        warnings,
        next: bleed.length ? `FIX the fullBleed findings (VJFX visuals always fill the frame edge to edge), then preview again. ${nextBase}` : nextBase,
      },
      images,
    };
  } catch (e) {
    if (restoreWanted) { try { await evalEngine(base, buildRestoreSrc({ keepActive: false }), 8000); } catch { /* best effort */ } }
    return fail(e, { url: base, warnings });
  }
}

// ---------------------------------------------------------------------------
// check_mode_quality: live gates (full bleed at several aspects, idle look, fps budget) + the static review
// ---------------------------------------------------------------------------
/** Aspect ratios the quality check can render. A fixed allow-list: the AI never supplies raw pixel sizes. */
export const CHECK_ASPECTS: Record<string, [number, number]> = { '16:9': [16, 9], '9:16': [9, 16], '1:1': [1, 1], '21:9': [21, 9], '4:3': [4, 3] };
export const DEFAULT_CHECK_ASPECTS = ['16:9', '9:16'];

export type CheckArgs = { id: string; url?: string; dir?: string; aspects?: unknown; controls?: Record<string, unknown>; seconds?: number; size?: number; reload?: boolean; save?: boolean };

/** Parse and bound the aspect list (<= 4, unique, allow-listed). Returns an error string instead of throwing. */
export function parseAspects(v: unknown): { ok: true; aspects: string[] } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, aspects: [...DEFAULT_CHECK_ASPECTS] };
  if (!Array.isArray(v) || !v.length || v.length > 4 || !v.every((x) => typeof x === 'string')) return { ok: false, error: `aspects must be 1-4 strings from ${Object.keys(CHECK_ASPECTS).join(', ')}` };
  const uniq = [...new Set(v as string[])];
  const bad = uniq.filter((x) => !Object.hasOwn(CHECK_ASPECTS, x));
  if (bad.length) return { ok: false, error: `unsupported aspect ${bad.map((b) => JSON.stringify(b.slice(0, 20))).join(', ')}; allowed: ${Object.keys(CHECK_ASPECTS).join(', ')}` };
  return { ok: true, aspects: uniq };
}

/** Read manifest + shader for the static review through the same path guard as every other tool. */
export function readModeForReview(id: string, dir?: string): { ok: true; manifestRaw: unknown; manifest: ModeManifest | null; shader: string; issues: { level: string; code: string; message: string }[] } | { ok: false; error: string } {
  const root = configuredModesDir(dir);
  const loc = resolveModeDir(root, id);
  if (!loc.ok) return { ok: false, error: loc.error };
  const mf = path.join(loc.abs, 'manifest.json');
  if (!fs.existsSync(mf)) return { ok: false, error: `mode folder has no manifest.json: ${loc.abs}` };
  let manifestRaw: unknown;
  try { manifestRaw = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch (e) { return { ok: false, error: `manifest.json is not valid JSON: ${(e as Error).message}` }; }
  const entry = typeof (manifestRaw as any)?.entry === 'string' && /^[A-Za-z0-9_.-]+\.(frag|glsl)$/.test((manifestRaw as any).entry) ? (manifestRaw as any).entry : 'shader.frag';
  const sf = path.join(loc.abs, entry);
  const shader = fs.existsSync(sf) ? fs.readFileSync(sf, 'utf8') : '';
  const v = validateManifest(structuredClone(manifestRaw), { reserved: reservedModeNames(), entryExists: fs.existsSync(sf) });
  return { ok: true, manifestRaw, manifest: v.manifest, shader, issues: v.issues };
}

/** The static half, usable without an engine (review_mode). */
export function reviewMode(a: { id: string; dir?: string }): { ok: boolean; value: Record<string, unknown> } {
  const id = String(a.id ?? '').trim();
  if (!id || !MODE_ID_RE.test(id.split('/')[0])) return { ok: false, value: { ok: false, error: 'pass a mode id (kebab-case folder name)' } };
  const read = readModeForReview(id, a.dir);
  if (!read.ok) return { ok: false, value: { ok: false, error: read.error } };
  const manifestErrors = read.issues.filter((i) => i.level === 'error');
  const review = staticReview(read.manifestRaw, read.manifest, read.shader);
  const findings: Finding[] = [
    ...manifestErrors.map((i): Finding => ({ level: 'error', code: `manifest.${i.code}`, message: i.message, fix: 'Fix manifest.json (validate_mode gives the full list), then review again.' })),
    ...review.findings,
  ];
  const counts = summarize(findings);
  return { ok: true, value: { ok: true, pass: counts.error === 0 && counts.warning === 0, id, counts, controls: review.controls, findings, next: findings.length ? 'Fix errors first, then warnings; each finding has a fix and a recipe resource. Then run check_mode_quality for the measured checks (full bleed at 16:9 and 9:16, idle look, fps).' : 'Static review is clean. Run check_mode_quality for the measured checks.' } };
}

export async function checkModeQuality(a: CheckArgs): Promise<ToolResult> {
  const id = String(a.id ?? '').trim();
  if (!id || !MODE_ID_RE.test(id.split('/')[0])) return { value: { ok: false, error: 'pass a mode id (kebab-case folder name)' }, images: [] };
  const asp = parseAspects(a.aspects);
  if (!asp.ok) return { value: { ok: false, error: asp.error }, images: [] };
  const target = resolveEngineTarget(a.url, { mutating: true });
  if (!target.ok) return refuse(target);
  const read = readModeForReview(id, a.dir);
  if (!read.ok) return { value: { ok: false, error: read.error }, images: [] };
  const seconds = clamp(Number(a.seconds ?? 3) || 3, 1, 10);
  const size = Math.round(clamp(Number(a.size ?? 640) || 640, 240, 1280));
  let base = target.base;
  let restoreWanted = false;
  try {
    const opened = await openSession({ id, url: a.url, dir: a.dir, controls: a.controls, reload: a.reload, autoQuality: false, initialAudio: buildAudioSrc({ script: AUDIO_SCENARIOS.kick }) });
    if (!opened.ok) return opened.result;
    const { found, applied, prep, warnings } = opened.s;
    base = opened.s.base;
    restoreWanted = true;

    // Frame pacing under the same scripted "show" signal as preview_mode.
    await evalEngine(base, buildAudioSrc({ show: true }), 8000);
    const fps = await evalEngine(base, buildFpsSrc(seconds), seconds * 1000 + 15000);
    const perf = await evalEngine(base, buildStatsSrc(), 8000);

    // Stills: kick and drop at every aspect (a bar has to be dark in BOTH to count), calm once for the idle look.
    const sizeOf = (key: string): [number, number] => {
      const [aw, ah] = CHECK_ASPECTS[key];
      return aw >= ah ? [size, Math.round((size * ah) / aw)] : [Math.round((size * aw) / ah), size];
    };
    const perAspect: Record<string, unknown>[] = [];
    const findings: Finding[] = [];
    const sheetItems: { name: string; label: string }[] = [];
    let calmLook: any, kickLook: any;
    for (const key of asp.aspects) {
      const [w, h] = sizeOf(key);
      const caps: any[] = [];
      for (const scen of ['kick', 'drop'] as const) {
        await evalEngine(base, buildAudioSrc({ script: AUDIO_SCENARIOS[scen] }), 8000);
        await sleep(300);
        caps.push(await evalEngine(base, buildCaptureSrc({ name: `${key}-${scen}`, w, h, inline: false, edges: true }), 30000));
      }
      if (calmLook === undefined) {
        await evalEngine(base, buildAudioSrc({ script: AUDIO_SCENARIOS.calm }), 8000);
        await sleep(400);
        const c = await evalEngine(base, buildCaptureSrc({ name: `${key}-calm`, w, h, inline: false, edges: false }), 30000);
        calmLook = c.look; kickLook = caps[0].look;
      }
      const edges = caps.map((c) => c.edge as EdgeProfile);
      const f = fullBleedFindings(key, edges);
      findings.push(...f);
      sheetItems.push({ name: `${key}-kick`, label: key });
      perAspect.push({
        aspect: key, size: `${w}x${h}`, ok: !f.some((x) => x.level === 'error') && !f.length,
        darkBands: edgeBands(edges[0]).map((b) => `${b.side} ${(b.frac * 100).toFixed(0)}%${b.hard ? ' hard' : ''}`),
        edgeToCentre: (() => { const r = vignetteRatio(edges[0]); return r === null ? null : +r.toFixed(2); })(),
        look: caps.map((c) => ({ scenario: String(c.name).split('-')[1], ...c.look })),
      });
    }
    const sheet = await evalEngine(base, buildAspectSheetSrc(sheetItems), 30000);
    const images: ToolImage[] = [{ name: 'aspect-sheet', data: sheet.b64, mimeType: 'image/png' }];
    findings.push(...idleFindings(calmLook, kickLook));
    findings.push(...budgetFindings(fps, undefined, read.manifest?.render?.resolutionScale ?? 1));
    let fpsVerified = true;
    const hl = applyHostLoad(findings.splice(0), os.loadavg()[0], os.cpus().length); findings.push(...hl.findings); fpsVerified = hl.fpsVerified;

    const after = await evalEngine(base, buildStatsSrc(), 8000);
    const restored = await evalEngine(base, buildRestoreSrc({ keepActive: false }), 15000);
    restoreWanted = false;
    const userMode = after.userMode ?? perf.userMode;
    const lateErr = compileProblem(after);
    if (lateErr && userMode) { userMode.state = 'error'; userMode.error = lateErr; }
    const quarantined = userMode?.state === 'quarantined' || !!userMode?.quarantineReason;
    if (quarantined) findings.push({ level: 'error', code: 'perf.quarantined', message: `the engine quarantined this mode while it rendered (${userMode?.quarantineReason ?? 'frame budget'}).`, fix: 'Cut the per-pixel cost first (loops, octaves, taps); see preview_mode fps. (recipe vjfx://recipes/performance-budget)', recipe: 'vjfx://recipes/performance-budget' });

    // Static half on the same files, so one call gives the whole verdict.
    const review = staticReview(read.manifestRaw, read.manifest, read.shader);
    const manifestErrors: Finding[] = read.issues.filter((i) => i.level === 'error').map((i) => ({ level: 'error', code: `manifest.${i.code}`, message: i.message, fix: 'Fix manifest.json (validate_mode gives the full list).' }));
    findings.push(...manifestErrors, ...review.findings);
    const counts = summarize(findings);
    let saved: string | undefined;
    if (a.save) {
      const dirOut = path.join(os.tmpdir(), 'vjfx-mcp-previews');
      fs.mkdirSync(dirOut, { recursive: true });
      saved = path.join(dirOut, `${id.replace(/[^A-Za-z0-9_-]/g, '_')}-quality-${Date.now()}.png`);
      fs.writeFileSync(saved, Buffer.from(images[0].data, 'base64'));
    }
    const order = { error: 0, warning: 1, info: 2 } as const;
    findings.sort((x, y) => order[x.level] - order[y.level]);
    return {
      value: {
        // ok = the check ran on a mode that compiles; pass = the verdict (a failing verdict is a result, not a tool error)
        ok: userMode?.state === 'ok',
        pass: counts.error === 0 && counts.warning === 0 && userMode?.state === 'ok',
        url: base,
        mode: { id: found.id, name: found.name, state: userMode?.state ?? found.state, quarantined, onStage: prep?.mode === found.name },
        counts,
        findings,
        aspects: perAspect,
        fps: { ...fps, verified: fpsVerified, measuredUnder: 'scripted "show" audio, Balanced tier, auto-quality off, 100% resolution' },
        controls: review.controls,
        controlsApplied: applied,
        images: [{ name: 'aspect-sheet', w: sheet.w, h: sheet.h, bytes: sheet.bytes, shows: sheetItems.map((s) => s.label).join(' | ') + ' (kick frame of each aspect; magenta = gap between frames)' }],
        savedTo: saved ?? null,
        restored,
        warnings,
        next: counts.error || counts.warning
          ? 'Fix errors first, then warnings (each finding has a fix and a recipe resource), write_mode_files, and run check_mode_quality again until pass is true. Then critique the picture with preview_mode contact_sheet=true.'
          : 'All gates pass. Do the art-director critique with preview_mode contact_sheet=true and finish.',
      },
      images,
    };
  } catch (e) {
    if (restoreWanted) { try { await evalEngine(base, buildRestoreSrc({ keepActive: false }), 8000); } catch { /* best effort */ } }
    return fail(e, { url: base });
  }
}

export async function setActiveMode(a: { mode: string; url?: string; dir?: string; controls?: Record<string, unknown> }): Promise<ToolResult> {
  const target = resolveEngineTarget(a.url, { mutating: true });
  if (!target.ok) return refuse(target);
  const want = String(a.mode ?? '').trim();
  if (!want) return { value: { ok: false, error: 'pass a mode id or name' }, images: [] };
  try {
    const info = await evalEngine(target.base, buildResolveSrc(want), 8000);
    const found: Pick | null = info.found ?? info.all.find((m: Pick) => m.name === want) ?? null;
    const name = found?.name ?? want; // built-in modes are not in the user-mode catalog
    if (found && found.state !== 'ok') return { value: { ok: false, url: target.base, mode: found, error: `mode "${want}" is ${found.state}${found.error ? `: ${found.error}` : ''}` }, images: [] };
    const { pkeys, applied, problems } = found?.id ? mapControls(found.id, a.controls, a.dir) : { pkeys: {}, applied: {}, problems: [] as string[] };
    const res = await evalEngine(target.base, `
      const P = window.P; const before = P.mode;
      window.setMode(${J(name)}, { crossfade: false, immediate: true });
      for (const [k, v] of Object.entries(${J(pkeys)})) P[k] = v;
      if (window.panel && window.panel.rebuild) window.panel.rebuild();
      return { before, mode: P.mode };`, 12000);
    return { value: { ok: res.mode === name, url: target.base, previous: res.before, mode: res.mode, requested: want, controlsApplied: applied, warnings: problems, userMode: found ?? null }, images: [] };
  } catch (e) { return fail(e, { url: target.base }); }
}

export async function engineStats(a: { url?: string; seconds?: number }): Promise<ToolResult> {
  // eval is a mutation-class surface even when it only reads, so it follows the same guard.
  const target = resolveEngineTarget(a.url, { mutating: true });
  if (!target.ok) return refuse(target);
  try {
    const stats = await evalEngine(target.base, buildStatsSrc(), 8000);
    const seconds = clamp(Number(a.seconds ?? 2) || 0, 0, 10);
    const fps = seconds > 0 ? await evalEngine(target.base, buildFpsSrc(seconds), seconds * 1000 + 10000) : null;
    return { value: { ok: true, url: target.base, ...stats, fps, budget: fps ? frameBudgetVerdict(fps) : null }, images: [] };
  } catch (e) { return fail(e, { url: target.base }); }
}

export async function setAudioScenario(a: { scenario?: string; values?: Partial<AudioScript>; url?: string }): Promise<ToolResult> {
  const target = resolveEngineTarget(a.url, { mutating: true });
  if (!target.ok) return refuse(target);
  const s = String(a.scenario ?? '').toLowerCase();
  try {
    if (s === 'off' || s === 'live') {
      const r = await evalEngine(target.base, buildAudioSrc({ off: true }), 8000);
      return { value: { ok: true, url: target.base, scenario: 'off', hook: r }, images: [] };
    }
    if (s === 'show') {
      const r = await evalEngine(target.base, buildAudioSrc({ show: true }), 8000);
      return { value: { ok: true, url: target.base, scenario: 'show', hook: r }, images: [] };
    }
    const base = (AUDIO_SCENARIOS as Record<string, AudioScript>)[s];
    if (!base && !a.values) return { value: { ok: false, error: `scenario must be one of ${[...SCENARIO_NAMES, 'off'].join(', ')} or pass values` }, images: [] };
    const script = { ...(base ?? AUDIO_SCENARIOS.calm), ...(a.values ?? {}) };
    const r = await evalEngine(target.base, buildAudioSrc({ script }), 8000);
    return { value: { ok: true, url: target.base, scenario: s || 'custom', script, hook: r, note: 'Held until you call again or set scenario "off". preview_mode restores it automatically.' }, images: [] };
  } catch (e) { return fail(e, { url: target.base }); }
}

/** Run tools/vjfx-mcp/start-preview-engine.sh (idempotent). The script re-checks the official-engine guard. */
export function startPreviewEngine(a: { action?: string; modesDir?: string } = {}): ToolResult {
  // 'show' is internal (occlusion recovery in previewMode/checkModeQuality); the tool schema only offers start/status/stop.
  const action = ['start', 'status', 'stop', 'show'].includes(String(a.action)) ? String(a.action) : 'start';
  const script = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../tools/vjfx-mcp/start-preview-engine.sh');
  if (!fs.existsSync(script)) {
    // The server compiled into VJFX.app has no source checkout beside it, so there is no launcher script and no
    // TEST build of VJFX to start. Say that instead of printing a /$bunfs path.
    const compiled = import.meta.url.includes('/$bunfs/');
    return {
      value: {
        ok: false,
        error: compiled
          ? 'start_preview_engine is not available in the vjfx-mcp bundled inside VJFX.app: previews need a separate TEST build of VJFX and the launcher script from the vjfx-mcp source repository. Author and validate modes without it, then look at them in VJFX.'
          : `launch script missing: ${script}`,
      },
      images: [],
    };
  }
  const env = { ...process.env, VJFX_MODES_DIR: a.modesDir ? path.resolve(a.modesDir) : configuredModesDir() };
  const r = spawnSync('bash', [script, action], { encoding: 'utf8', timeout: 45000, env });
  const line = (r.stdout || '').trim().split('\n').filter(Boolean).pop() ?? '';
  try {
    const parsed = JSON.parse(line);
    return { value: { ...parsed, defaultUrl: DEFAULT_ENGINE_URL }, images: [] };
  } catch {
    return { value: { ok: false, error: `launch script gave no JSON (exit ${r.status}): ${(r.stderr || r.stdout || '').slice(0, 400)}` }, images: [] };
  }
}
