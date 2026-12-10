// vjfx-mcp director service: the auto-director music session (plan -> live take -> Perfect renders -> metadata) as
// MCP tools. The director itself is scripts/lib/auto-director.mjs (one implementation, shared with the runner); this
// file validates inputs, confines every file to the director root, and runs the long jobs as detached processes.
//
// Pattern followed: src/modes/mcpTools.ts / mcpEngine.ts (tools return { ok, ... } objects and never throw for user
// errors; writes go through a root-confined resolver like safePath.ts resolveModeFile; engines are vetted by
// engineGuard.ts resolveEngineTarget, which refuses the official app) and start_preview_engine (a long-lived process
// is driven with action start | status | stop and tracked by its own pid file, never by name).
//
// Security rules:
//  - every argument is type- and range-checked here; style data goes through validateDirectorStyle;
//  - files: sessions are ids (not paths) under <root>/sessions, audio is a basename under <root>/audio; resolved paths
//    are re-checked with isInsideRoot (symlink-aware), so nothing is read or written outside the director root;
//  - no shell anywhere: child processes are spawned with argv arrays (execFile / spawn), and song text never reaches
//    a command line; track titles only land in metadata.md, escaped;
//  - the only music source is a file you own or have licensed, dropped in <root>/audio; the service never controls a
//    streaming app.
// Original MIT-licensed work for VJFX.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BloomEnvelope, DEFAULT_CONFIG, Director, SectionTracker, type DirectorConfig } from '../../scripts/lib/auto-director.mjs';
import {
  directorRoot, directorStyleSchema, defaultDirectorStyle, loadDirectorStyle, lockedEdits, mergeStyle, styleFile, validateDirectorStyle,
} from './directorStyle';
import { resolveEngineTarget, OFFICIAL_ENGINE_PORTS } from './engineGuard';
import type { Issue } from './manifest';
import { isInsideRoot } from './safePath';

export const SESSION_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const AUDIO_EXTS = new Set(['.wav', '.aif', '.aiff', '.mp3', '.m4a', '.flac', '.caf']);
export const RENDER_FORMATS = ['16:9@4k', '9:16@4k', 'highlight', 'cut'] as const;
/** Record Set format ids the VJFX app accepts for the live take. */
export const TAKE_FORMATS = ['16:9@4k', '9:16@4k', '16:9@1080p', '9:16@1080p'] as const;
const LIMITS = { bpm: [60, 200], seconds: [10, 900], bars: 1024, seed: 2 ** 31 - 1, text: 120 } as const;

type Fail = { ok: false; error: string; code?: string; issues?: Issue[] };
const fail = (error: string, code?: string, issues?: Issue[]): Fail => ({ ok: false, error, ...(code ? { code } : {}), ...(issues ? { issues } : {}) });
const numIn = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

// ---------------------------------------------------------------- paths

export type Located = { ok: true; abs: string } | Fail;

/** <root>/sessions/<id>; the id is a slug, never a path. */
export function resolveSession(id: unknown, dir?: string, opts: { mustExist?: boolean } = {}): Located {
  if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) return fail(`session must be a lower-case id matching ${SESSION_ID_RE} (not a path)`, 'bad-session');
  const root = directorRoot(dir);
  const abs = path.join(root, 'sessions', id);
  if (!isInsideRoot(root, abs)) return fail(`session "${id}" escapes the director root`, 'bad-session');
  if (opts.mustExist && !fs.existsSync(path.join(abs, 'session.json'))) return fail(`no session "${id}" (run run_director_take first)`, 'no-session');
  return { ok: true, abs };
}

/** A licensed audio file: a basename inside <root>/audio. Absolute paths, subfolders and ".." are refused. */
export function resolveAudio(name: unknown, dir?: string): Located {
  if (typeof name !== 'string' || !name.trim()) return fail('audio must be a file name in the director audio folder', 'bad-audio');
  if (name !== path.basename(name) || name.includes('..') || name.includes('\0') || name.startsWith('.')) {
    return fail(`refusing audio "${name}": pass a file name inside ${path.join(directorRoot(dir), 'audio')} (no folders or "..")`, 'bad-audio');
  }
  if (!AUDIO_EXTS.has(path.extname(name).toLowerCase())) return fail(`audio must be one of ${[...AUDIO_EXTS].join(', ')}`, 'bad-audio');
  const root = path.join(directorRoot(dir), 'audio');
  const abs = path.join(root, name);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return fail(`audio file not found: ${abs}. Put your licensed track in ${root}.`, 'no-audio');
  if (!isInsideRoot(root, abs)) return fail(`audio "${name}" resolves outside ${root} (symlink?)`, 'bad-audio');
  return { ok: true, abs };
}

/**
 * How to start a director job: this same MCP executable with a sub-command (tools/vjfx-mcp/server.ts DIRECTOR_JOBS).
 * Bundled helper (VJFX.app/Contents/Helpers/vjfx-mcp): [itself, sub]. Dev (bun tools/vjfx-mcp/server.ts): [bun, server.ts, sub].
 */
export function jobCommand(sub: '--director-take' | '--director-render'): string[] | null {
  const here = String(import.meta.path ?? '');
  if (here.startsWith('/$bunfs') || path.basename(process.execPath) === 'vjfx-mcp') return [process.execPath, sub];
  const server = path.resolve(import.meta.dir ?? '', '..', '..', 'tools', 'vjfx-mcp', 'server.ts');
  return fs.existsSync(server) ? [process.execPath, server, sub] : null;
}

/** ffmpeg / ffprobe / afplay are needed for licensed audio, renders and cuts. They are not bundled. */
export function missingTools(names: ('ffmpeg' | 'ffprobe' | 'afplay')[]): string[] {
  return names.filter((n) => !['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].some((d) => fs.existsSync(path.join(d, n))));
}
const needTools = (names: ('ffmpeg' | 'ffprobe' | 'afplay')[]): Fail | null => {
  const m = missingTools(names);
  return m.length ? fail(`${m.join(' and ')} not found; the director needs it for audio and renders (brew install ffmpeg)`, 'needs-tool') : null;
};

function tool(name: 'ffmpeg' | 'ffprobe'): string {
  for (const d of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) { const p = path.join(d, name); if (fs.existsSync(p)) return p; }
  return name;
}
const childEnv = () => ({ PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`, HOME: process.env.HOME ?? '' });

// ---------------------------------------------------------------- style tools

export function rulesSummary(s: DirectorConfig) {
  const p = s.pacing;
  return [
    `Each mode holds at least ${p.minDwell} bars; it changes only on a ${p.section}-bar boundary when the energy shifts x${p.energyShift}, on a drop after ${p.dropMinDwell} bars, or at ${p.maxDwell} bars.`,
    `Presets step every ${p.presetEvery} bars inside a mode.`,
    `A scene with a Symmetry fold is shown whole for ${p.symIntro} bars before the fold layers on.`,
    s.touch.requiresSymmetry ? 'Morph touch only runs while Symmetry is on; scenes without a fold are the scene plus the bloom envelope.' : 'Touch runs in every scene.',
    `Bloom builds through breakdowns, peaks on the drop and eases back; strength is capped at ${s.bloomEnv.cap} (per-scene profiles may set their own cap).`,
    'No straight drags. The Waveform warp is the locked reference gesture.',
  ];
}

export function getDirectorStyle(opts: { dir?: string; schema?: boolean } = {}) {
  const loaded = loadDirectorStyle(opts.dir);
  return { ok: true, source: loaded.source, file: loaded.file, style: loaded.style, rules: rulesSummary(loaded.style), issues: loaded.issues, ...(opts.schema === false ? {} : { schema: directorStyleSchema() }) };
}

/**
 * Validate and save a style. patch merges over the current style (objects merge, arrays replace); style replaces it
 * whole; reset restores the defaults. dry_run validates without writing. The locked Waveform warp cannot change.
 */
export function setDirectorStyle(opts: { patch?: unknown; style?: unknown; reset?: boolean; dryRun?: boolean; dir?: string }) {
  const given = [opts.patch !== undefined, opts.style !== undefined, opts.reset === true].filter(Boolean).length;
  if (given !== 1) return fail('pass exactly one of patch, style or reset', 'bad-args');
  const current = loadDirectorStyle(opts.dir).style;
  for (const x of [opts.patch, opts.style]) if (x !== undefined && (!x || typeof x !== 'object' || Array.isArray(x))) return fail('patch / style must be an object', 'bad-args');
  if (opts.patch !== undefined && JSON.stringify(opts.patch).length > 64_000) return fail('patch is too large (64 KB max)', 'too-large');
  if (opts.style !== undefined && JSON.stringify(opts.style).length > 64_000) return fail('style is too large (64 KB max)', 'too-large');
  const next = (opts.reset ? defaultDirectorStyle() : opts.style !== undefined ? mergeStyle({}, opts.style) : mergeStyle(current, opts.patch)) as DirectorConfig;
  const locked = opts.reset ? [] : lockedEdits(opts.style !== undefined ? { gestures: (opts.style as any).gestures } : opts.patch, opts.style !== undefined ? {} as DirectorConfig : current);
  if (locked.length) return fail(`${locked.join(', ')} is the locked reference gesture and cannot be edited`, 'locked');
  const v = validateDirectorStyle(next);
  if (!v.ok) return fail('style failed validation; nothing was saved', 'invalid', v.issues);
  const file = styleFile(opts.dir);
  if (opts.dryRun) return { ok: true, saved: false, file, style: next, issues: v.issues, rules: rulesSummary(next) };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!isInsideRoot(directorRoot(opts.dir), file)) return fail('style file escapes the director root', 'bad-path');
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return { ok: true, saved: true, file, style: next, issues: v.issues, rules: rulesSummary(next) };
}

// ---------------------------------------------------------------- plan_session

export type EnergyBar = number;

/** Per-bar energy (0..1) from a licensed audio file: decoded with ffmpeg (argv, no shell) to 11.025 kHz mono. */
export function analyzeAudio(abs: string, bpm?: number): { ok: true; bpm: number; bpmSource: 'given' | 'estimated'; seconds: number; energy: number[] } | Fail {
  const SR = 11025;
  let pcm: Buffer;
  try {
    pcm = execFileSync(tool('ffmpeg'), ['-v', 'error', '-i', abs, '-t', String(LIMITS.seconds[1]), '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 64 * 1024 * 1024, timeout: 120_000, env: childEnv() });
  } catch (e) { return fail(`could not decode the audio: ${String((e as any).stderr ?? (e as Error).message).slice(0, 300)}`, 'decode'); }
  const x = new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 4));
  const seconds = x.length / SR;
  if (seconds < LIMITS.seconds[0]) return fail(`audio is ${seconds.toFixed(1)} s; at least ${LIMITS.seconds[0]} s is needed`, 'too-short');
  // bass envelope (one-pole low-pass ~150 Hz), 50 Hz frames
  const a = 1 - Math.exp(-2 * Math.PI * 150 / SR); let lp = 0; const hop = Math.round(SR / 50); const env: number[] = [];
  for (let k = 0, acc = 0, c = 0; k < x.length; k++) { lp += a * (x[k] - lp); acc += lp * lp; if (++c === hop) { env.push(Math.sqrt(acc / c)); acc = 0; c = 0; } }
  let tempo = bpm; let bpmSource: 'given' | 'estimated' = 'given';
  if (!tempo) {   // onset autocorrelation over 80..180 BPM (ties fold into 100..180, the dance-music range)
    const on = env.map((v, k) => Math.max(0, v - (env[k - 1] ?? v)));
    let best = 0, bestLag = 0;
    for (let lag = Math.round(50 * 60 / 180); lag <= Math.round(50 * 60 / 80); lag++) { let s = 0; for (let k = lag; k < on.length; k++) s += on[k] * on[k - lag]; if (s > best) { best = s; bestLag = lag; } }
    tempo = bestLag ? 50 * 60 / bestLag : 128; while (tempo < 100) tempo *= 2; while (tempo > 180) tempo /= 2;
    tempo = Math.round(tempo * 10) / 10; bpmSource = 'estimated';
  }
  const barFrames = 50 * 240 / tempo; const energy: number[] = [];
  for (let b = 0; (b + 1) * barFrames <= env.length && b < LIMITS.bars; b++) { const sl = env.slice(Math.round(b * barFrames), Math.round((b + 1) * barFrames)); energy.push(sl.reduce((s, v) => s + v, 0) / Math.max(1, sl.length)); }
  const peak = Math.max(1e-9, ...energy);
  return { ok: true, bpm: tempo, bpmSource, seconds, energy: energy.map((e) => +(e / peak).toFixed(4)) };
}

/**
 * Plan a session offline: run the same Director, SectionTracker and BloomEnvelope the live runner uses over a per-bar
 * energy curve (given, from sections, from a licensed audio file, or a default club arrangement) and return the cue
 * list, scene timeline, touch summary and bloom curve. Pure apart from reading the optional audio.
 */
export function planSession(opts: { bpm?: unknown; seconds?: unknown; energy?: unknown; sections?: unknown; audio?: unknown; seed?: unknown; style?: unknown; dir?: string }) {
  if (opts.bpm !== undefined && !numIn(opts.bpm, LIMITS.bpm[0], LIMITS.bpm[1])) return fail(`bpm must be ${LIMITS.bpm[0]}..${LIMITS.bpm[1]}`, 'bad-args');
  if (opts.seconds !== undefined && !numIn(opts.seconds, LIMITS.seconds[0], LIMITS.seconds[1])) return fail(`seconds must be ${LIMITS.seconds[0]}..${LIMITS.seconds[1]}`, 'bad-args');
  if (opts.seed !== undefined && !(Number.isInteger(opts.seed) && numIn(opts.seed, 0, LIMITS.seed))) return fail('seed must be a whole number 0..2147483647', 'bad-args');
  const inputs = [opts.energy, opts.sections, opts.audio].filter((v) => v !== undefined).length;
  if (inputs > 1) return fail('pass at most one of energy, sections or audio', 'bad-args');
  let style: DirectorConfig;
  if (opts.style !== undefined) {
    const s = mergeStyle(loadDirectorStyle(opts.dir).style, opts.style) as DirectorConfig; const v = validateDirectorStyle(s);
    if (!v.ok) return fail('style override failed validation', 'invalid', v.issues);
    style = s;
  } else style = loadDirectorStyle(opts.dir).style;
  let bpm = (opts.bpm as number | undefined) ?? 128; let energy: number[]; let source: string; let bpmSource = opts.bpm !== undefined ? 'given' : 'default';
  if (opts.audio !== undefined) {
    const a = resolveAudio(opts.audio, opts.dir); if (!a.ok) return a;
    const t = needTools(['ffmpeg']); if (t) return t;
    const an = analyzeAudio(a.abs, opts.bpm as number | undefined); if (!an.ok) return an;
    bpm = an.bpm; bpmSource = an.bpmSource; energy = an.energy; source = `audio:${path.basename(a.abs)}`;
  } else if (opts.energy !== undefined) {
    if (!Array.isArray(opts.energy) || opts.energy.length < 8 || opts.energy.length > LIMITS.bars || !opts.energy.every((e) => numIn(e, 0, 1))) return fail(`energy must be 8..${LIMITS.bars} numbers in 0..1 (one per bar)`, 'bad-args');
    energy = opts.energy as number[]; source = 'energy';
  } else {
    const secs = (opts.sections ?? [{ bars: 16, energy: 0.5 }, { bars: 16, energy: 0.7 }, { bars: 8, energy: 0.2 }, { bars: 16, energy: 0.95 }, { bars: 16, energy: 0.75 }, { bars: 8, energy: 0.15 }, { bars: 16, energy: 1 }]) as unknown;
    if (!Array.isArray(secs) || secs.length < 1 || secs.length > 64 || !secs.every((s) => s && Number.isInteger(s.bars) && numIn(s.bars, 1, 256) && numIn(s.energy, 0, 1))) return fail('sections must be 1..64 items of { bars: 1..256 (whole), energy: 0..1 }', 'bad-args');
    energy = (secs as { bars: number; energy: number }[]).flatMap((s) => Array(s.bars).fill(s.energy));
    if (energy.length > LIMITS.bars) return fail(`sections add up to more than ${LIMITS.bars} bars`, 'bad-args');
    source = opts.sections ? 'sections' : 'default-arrangement';
  }
  const barSec = 240 / bpm;
  if (opts.seconds !== undefined) energy = energy.slice(0, Math.max(1, Math.floor((opts.seconds as number) / barSec)));
  const seed = (opts.seed as number | undefined) ?? 7;
  const director = new Director({ config: style, seed, totalBars: energy.length });
  const tracker = new SectionTracker(); const env = new BloomEnvelope(style.bloomEnv);
  const cues: Record<string, unknown>[] = []; const bloom: { bar: number; e: number; profile: string }[] = []; const touch: Record<string, number> = {};
  const scenes: { mode: string; fromBar: number; toBar?: number; foldAtBar?: number; sym?: string; presets: string[]; hero?: boolean }[] = [];
  let profile = 'medium', lastDrop = -1e9, dropPow = 1, section = 'groove';
  const take = (acts: Record<string, any>[], bar: number) => {
    for (const a of acts) {
      if (a.kind === 'touch') { for (const t of a.plan) touch[t.mode ? `${t.gesture}:${t.mode}` : t.gesture] = (touch[t.mode ? `${t.gesture}:${t.mode}` : t.gesture] ?? 0) + 1; continue; }
      if (a.kind === 'touch-clear') continue;
      if (a.kind === 'mode') { const sc = style.scenes.find((s: any) => s.mode === a.mode); if (scenes.length) scenes[scenes.length - 1].toBar = bar; scenes.push({ mode: a.mode, fromBar: bar, presets: [], ...(sc?.hero ? { hero: true } : {}) }); }
      if (a.kind === 'preset' && scenes.length) scenes[scenes.length - 1].presets.push(a.name);
      if (a.kind === 'param' && a.key === 'symType' && a.value !== 'Off' && scenes.length) { const sc = scenes[scenes.length - 1]; sc.foldAtBar ??= bar; sc.sym = a.value; }   // the bar the fold first lands; later sets keep it through preset steps
      if (a.kind === 'bloom') profile = a.profile;
      cues.push({ bar, t: +(bar * barSec).toFixed(2), kind: a.kind, ...(a.mode ? { mode: a.mode } : {}), ...(a.name ? { name: a.name } : {}), ...(a.key ? { key: a.key, value: a.value } : {}), ...(a.profile ? { profile: a.profile } : {}), why: a.why });
    }
  };
  take(director.onBar({ index: -1, section: 'groove' }) as any, 0);
  const SPB = 20;
  for (let b = 0; b <= energy.length; b++) {
    const e = b < energy.length ? energy[b] : 0;
    for (let k = 0; k < SPB; k++) {
      const rep = tracker.feed({ t: (b + k / SPB) * barSec, bar: b, bass: e, level: e, kick: 0 });
      if (!rep) continue;
      if (rep.early || rep.section === 'drop') { lastDrop = b; dropPow = env.dropPower(rep.energy / Math.max(1e-6, rep.prevMean ?? rep.energy)); }
      if (!rep.early) section = rep.section;
      take(director.onBar(rep) as any, rep.index + 1);
    }
    if (b < energy.length) { env.step(1, { rel: Math.min(1, e / Math.max(1e-6, tracker.loud)), section, sinceDrop: b - lastDrop, dropPower: dropPow }); bloom.push({ bar: b, e: +env.e.toFixed(3), profile }); }
  }
  if (scenes.length) scenes[scenes.length - 1].toBar = energy.length;
  const seconds = +(energy.length * barSec).toFixed(1);
  const warnings: string[] = [];
  const missing = director.missing().map((s) => s.mode);
  if (missing.length) warnings.push(`not shown in this length: ${missing.join(', ')} (long holds by design; order the scenes by priority)`);
  if (seconds > 180) warnings.push(`the full 9:16 is ${seconds} s; render_formats trims it to 179.6 s for the Reels / Shorts limit`);
  return {
    ok: true, source, bpm, bpmSource, bars: energy.length, seconds, seed,
    rules: rulesSummary(style), scenes, cues, touch, bloom, warnings,
    sections: tracker.bars.map((r) => ({ bar: r.index + 1, section: r.section, energy: +r.energy.toFixed(3) })).filter((r, k, all) => k === 0 || r.section !== all[k - 1].section),
  };
}

// ---------------------------------------------------------------- sessions and jobs

type SessionDoc = {
  id: string; created: string; source: { kind: 'file'; dryRun?: boolean; audio?: string };
  engine: { http: number; osc: number }; format: string; seed: number; jobs: Record<string, { pid: number; started: string; log: string; args: string[] }>;
  track?: { title?: string; artist?: string; license?: string };
};
const readSession = (abs: string): SessionDoc => JSON.parse(fs.readFileSync(path.join(abs, 'session.json'), 'utf8'));
function writeSession(abs: string, doc: SessionDoc) { const tmp = path.join(abs, '.session.tmp'); fs.writeFileSync(tmp, JSON.stringify(doc, null, 2)); fs.renameSync(tmp, path.join(abs, 'session.json')); }
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const tail = (f: string, n = 12) => { try { return fs.readFileSync(f, 'utf8').trim().split('\n').slice(-n); } catch { return []; } };

function cleanText(v: unknown, field: string): string | undefined | Fail {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.length > LIMITS.text) return fail(`${field} must be text up to ${LIMITS.text} characters`, 'bad-args');
  // control characters (newlines included) become spaces: a title can never start a new markdown line
  return Array.from(v, (ch) => { const c = ch.codePointAt(0) ?? 0; return c < 32 || c === 127 ? ' ' : ch; }).join('').trim();
}

function engineFor(url: unknown, osc: unknown): { ok: true; http: number; osc: number } | Fail {
  const t = resolveEngineTarget(typeof url === 'string' ? url : undefined, { mutating: true });
  if (!t.ok) return fail(t.error, t.code);
  if (t.official) return fail('the director never drives the official VJFX app; launch a TEST engine on its own ports', 'official-engine');
  const o = osc === undefined ? t.port + 3500 : osc;
  if (!Number.isInteger(o) || !numIn(o, 1024, 65535) || o === OFFICIAL_ENGINE_PORTS.osc) return fail('osc_port must be 1024..65535 and not the official 9000', 'bad-args');
  return { ok: true, http: t.port, osc: o as number };
}

function spawnJob(abs: string, name: string, cmd: string[], args: string[]) {
  const logFile = path.join(abs, `${name}.log`);
  const fd = fs.openSync(logFile, 'w');
  const child = spawn(cmd[0], [...cmd.slice(1), ...args], { cwd: abs, detached: true, stdio: ['ignore', fd, fd], env: childEnv() });
  child.unref(); fs.closeSync(fd);
  return { pid: child.pid ?? -1, started: new Date().toISOString(), log: logFile, args };
}

/**
 * Live take on a TEST engine: start | status | stop. start needs confirm: true (it plays audio and records). Sources:
 * file (a licensed track in <root>/audio) or dry (no recording; N seconds against the file).
 */
export function runDirectorTake(opts: {
  action?: unknown; session?: unknown; source?: unknown; audio?: unknown;
  url?: unknown; osc_port?: unknown; format?: unknown; seed?: unknown; dry_seconds?: unknown; confirm?: unknown; dir?: string;
}) {
  const action = opts.action ?? 'status';
  if (action !== 'start' && action !== 'status' && action !== 'stop') return fail('action must be start, status or stop', 'bad-args');
  const loc = resolveSession(opts.session, opts.dir, { mustExist: action !== 'start' }); if (!loc.ok) return loc;
  if (action !== 'start') {
    const doc = readSession(loc.abs); const job = doc.jobs.take;
    if (!job) return fail('this session has no take job', 'no-job');
    const running = alive(job.pid);
    if (action === 'stop') { if (running) process.kill(job.pid, 'SIGTERM'); return { ok: true, session: doc.id, stopped: running }; }
    const tl = path.join(loc.abs, 'timeline.jsonl'); const lines = tail(tl, 400).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const stop = lines.find((l: any) => l.kind === 'record-stop'); const end = lines.find((l: any) => l.kind === 'end');
    return { ok: true, session: doc.id, running, done: !!end, source: doc.source, note: sourceNote(doc.source), record: stop ?? null, lastBar: [...lines].reverse().find((l: any) => l.kind === 'bar') ?? null, modes: lines.filter((l: any) => l.kind === 'mode').map((l: any) => ({ t: l.t, mode: l.mode })), log: tail(job.log, 6) };
  }
  if (opts.confirm !== true) return fail('start plays audio and records a take on the TEST engine: pass confirm: true', 'confirm');
  if (fs.existsSync(path.join(loc.abs, 'session.json'))) { const d = readSession(loc.abs); if (d.jobs.take && alive(d.jobs.take.pid)) return fail(`session ${d.id} already has a take running (pid ${d.jobs.take.pid})`, 'busy'); }
  const eng = engineFor(opts.url, opts.osc_port); if (!eng.ok) return eng;
  const format = opts.format ?? '16:9@4k';
  if (!(TAKE_FORMATS as readonly unknown[]).includes(format)) return fail(`format must be one of ${TAKE_FORMATS.join(', ')}`, 'bad-args');
  if (opts.seed !== undefined && !(Number.isInteger(opts.seed) && numIn(opts.seed, 0, LIMITS.seed))) return fail('seed must be a whole number 0..2147483647', 'bad-args');
  const kind = opts.source ?? 'file';
  if (kind !== 'file' && kind !== 'dry') return fail('source must be file or dry', 'bad-args');
  const dry = opts.dry_seconds;
  if (kind === 'dry' && !numIn(dry, 5, 120)) return fail('dry needs dry_seconds 5..120', 'bad-args');
  const a = resolveAudio(opts.audio, opts.dir); if (!a.ok) return a;
  const audioAbs = a.abs;
  // Validate-first: arguments, session and audio were checked above; the job's own availability comes last, before anything is created.
  const cmd = jobCommand('--director-take'); if (!cmd) return fail('cannot locate the vjfx-mcp entry point to start the take job', 'runner-unavailable');
  const t = needTools(['ffmpeg', 'ffprobe', 'afplay']); if (t) return t;
  fs.mkdirSync(loc.abs, { recursive: true });
  const id = opts.session as string; const seed = (opts.seed as number | undefined) ?? Math.floor(Math.random() * 1e9);
  const style = loadDirectorStyle(opts.dir).style; const cfgFile = path.join(loc.abs, 'director-style.json');
  fs.writeFileSync(cfgFile, JSON.stringify(style, null, 2));
  const args = ['--http', String(eng.http), '--osc', String(eng.osc), '--format', format as string, '--out', path.join(loc.abs, 'timeline.jsonl'), '--seed', String(seed), '--config', cfgFile];
  args.push('--audio-file', audioAbs);
  if (kind === 'dry') args.push('--dry', String(dry));
  const doc: SessionDoc = {
    id, created: new Date().toISOString(), engine: { http: eng.http, osc: eng.osc }, format: format as string, seed, jobs: {},
    source: { kind: 'file', ...(kind === 'dry' ? { dryRun: true } : {}), audio: path.basename(audioAbs) },
  };
  doc.jobs.take = spawnJob(loc.abs, 'take', cmd, args);
  writeSession(loc.abs, doc);
  return { ok: true, session: id, dir: loc.abs, pid: doc.jobs.take.pid, source: doc.source, engine: doc.engine, note: sourceNote(doc.source), next: 'poll with action: "status"; when done, call render_formats' };
}

/** One plain-language line naming the music a take uses. */
export function sourceNote(src: { kind: 'file' | 'dry'; dryRun?: boolean }): string {
  // kind 'dry' is how sessions written before this fix stored a dry run against a licensed audio file
  const dryRun = !!src.dryRun || src.kind === 'dry';
  if (dryRun) return 'Dry run against the licensed audio file: the track plays to the TEST engine, but no take is recorded.';
  return 'Licensed file source.';
}

/** Perfect renders of the session's take plus the short cuts: start | status. */
export function renderFormats(opts: { action?: unknown; session?: unknown; formats?: unknown; highlight?: unknown; cut?: unknown; strip_audio?: unknown; url?: unknown; dir?: string }) {
  const action = opts.action ?? 'status';
  if (action !== 'start' && action !== 'status') return fail('action must be start or status', 'bad-args');
  const loc = resolveSession(opts.session, opts.dir, { mustExist: true }); if (!loc.ok) return loc;
  const doc = readSession(loc.abs);
  if (action === 'status') {
    const job = doc.jobs.render; if (!job) return fail('no render started for this session', 'no-job');
    let st: unknown = null; try { st = JSON.parse(fs.readFileSync(path.join(loc.abs, 'render-status.json'), 'utf8')); } catch { /* not yet */ }
    return { ok: true, session: doc.id, running: alive(job.pid), status: st, log: tail(job.log, 6) };
  }
  if (doc.jobs.take && alive(doc.jobs.take.pid)) return fail('the take is still recording; wait for run_director_take status done', 'busy');
  if (doc.jobs.render && alive(doc.jobs.render.pid)) return fail('a render is already running for this session', 'busy');
  if (doc.source.dryRun || (doc.source.kind as string) === 'dry') return fail('a dry run has no recorded take to render', 'no-take');
  const eng = engineFor(opts.url ?? `http://127.0.0.1:${doc.engine.http}`, doc.engine.osc); if (!eng.ok) return eng;
  const formats = opts.formats ?? [...RENDER_FORMATS];
  if (!Array.isArray(formats) || !formats.length || !formats.every((f) => (RENDER_FORMATS as readonly string[]).includes(f))) return fail(`formats must be a non-empty subset of ${RENDER_FORMATS.join(', ')}`, 'bad-args');
  const spanOf = (v: unknown, maxLen: number, def: [number, number], field: string): [number, number] | Fail => {
    if (v === undefined) return def;
    const o = v as { start?: unknown; seconds?: unknown };
    if (!o || typeof o !== 'object' || !numIn(o.start, 0, LIMITS.seconds[1]) || !numIn(o.seconds, 5, maxLen)) return fail(`${field} must be { start: 0..900, seconds: 5..${maxLen} }`, 'bad-args');
    return [o.start as number, o.seconds as number];
  };
  const hl = spanOf(opts.highlight, 60, [0, 40], 'highlight'); if (!Array.isArray(hl)) return hl;
  const ct = spanOf(opts.cut, 120, [0, 60], 'cut'); if (!Array.isArray(ct)) return ct;
  // Every argument and the session are validated above; only now check that the job can actually run (validate-first,
  // the order run_director_take already uses). A bad argument is reported as bad-args even on a Mac without ffmpeg.
  const cmd = jobCommand('--director-render'); if (!cmd) return fail('cannot locate the vjfx-mcp entry point to start the render job', 'runner-unavailable');
  const t = needTools(['ffmpeg', 'ffprobe']); if (t) return t;
  const prefix = `VJFX-director_${doc.id}`;
  const args = ['--http', String(eng.http), '--session-dir', loc.abs, '--prefix', prefix, '--formats', (formats as string[]).join(','), '--highlight', `${hl[0]}:${hl[1]}`, '--cut', `${ct[0]}:${ct[1]}`, '--max-vertical', '180'];
  if (opts.strip_audio === true) args.push('--strip-audio');
  doc.jobs.render = spawnJob(loc.abs, 'render', cmd, args); writeSession(loc.abs, doc);
  return { ok: true, session: doc.id, pid: doc.jobs.render.pid, formats, prefix, package: path.join(loc.abs, 'package'), note: 'Perfect renders take about a minute per 15 s of footage per 4K format; poll with action: "status".' };
}

// ---------------------------------------------------------------- draft_metadata

const md = (s: string) => s.replace(/[\\`*_[\]<>#|]/g, (c) => `\\${c}`);
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** Pure: metadata markdown from a timeline (array of runner events). Exported for tests. */
export function buildMetadata(events: Record<string, any>[], o: { id: string; track?: { title?: string; artist?: string; license?: string }; files?: { kind: string; file: string; seconds?: number }[]; highlight?: [number, number]; cut?: [number, number] }) {
  const stop = events.find((e) => e.kind === 'record-stop'); const recAt = events.findIndex((e) => e.kind === 'record-start');
  const dur = stop?.seconds ?? events.at(-1)?.t ?? 0;
  const scenes: { t: number; mode: string; presets: string[]; drop: boolean }[] = []; let cur: (typeof scenes)[number] | null = null;
  events.forEach((e, k) => {
    if (e.kind === 'mode') { cur = { t: k < recAt ? 0 : e.t, mode: String(e.mode), presets: [], drop: false }; scenes.push(cur); }
    if (cur && e.kind === 'preset' && e.name) cur.presets.push(String(e.name));
    if (cur && e.kind === 'action' && e.name === 'drop-impact') cur.drop = true;
  });
  const chapters = (from: number, len: number) => scenes.map((s, k) => ({ ...s, end: scenes[k + 1]?.t ?? dur })).filter((s) => s.end > from && s.t < from + len)
    .map((s, k) => `${clock(k === 0 ? 0 : Math.max(0, s.t - from))} ${md(s.mode)}${s.presets[0] ? ` (${[...new Set(s.presets)].slice(0, 2).map(md).join(', ')})` : ''}${s.drop ? ', drop' : ''}`);
  const modes = [...new Set(scenes.map((s) => s.mode))];
  const t = o.track ?? {};
  const credit = t.title ? `Music: ${md(t.artist ? `${t.artist}, "${t.title}"` : `"${t.title}"`)}${t.license ? ` (${md(t.license)})` : ''}` : 'Music: [add the licensed track credit]';
  const warn = t.license ? '' : '> **Check the music license** before posting: no license was recorded for this session.\n\n';
  const tags = ['VJFX', 'visuals', 'VJ', 'audio reactive', 'music visualizer', 'real-time graphics', '4K visuals', ...modes.map(md), 'AI director'];
  const block = (title: string, tag: string, kind: string, desc: string, ch: string[]) => {
    const f = o.files?.find((x) => x.kind === kind);
    return `## ${tag}\n\n- **File:** ${f ? `\`${path.basename(f.file)}\`` : '(not rendered yet)'}\n- **Title:** ${title}\n- **Description:**\n\n> ${desc}\n\n- **Tags:** ${tags.join(', ')}\n- **Song credit:** ${credit}\n- **Chapters:**\n\n\`\`\`\n${ch.join('\n')}\n\`\`\`\n`;
  };
  const [hs, hl] = o.highlight ?? [0, 40]; const [cs, cl] = o.cut ?? [0, 60];
  const showcase = modes.map(md).join(', ');
  return `# VJFX auto-director session ${md(o.id)}: metadata (DRAFT)\n\n${warn}One take, no edits: the VJFX auto director listened to the track, found the phrases and the drops, and played the show itself. Each mode holds a full section, the big drop cuts to a hero scene, Symmetry folds in only after a scene is shown whole, and the bloom builds with the music. Every file is a frame-exact Perfect render of that one take. Modes: ${showcase}.\n\n`
    + block(`VJFX Auto Director: ${modes.slice(0, 4).map(md).join(', ')} (4K)`, 'YouTube 16:9 · 3840×2160', '16:9@4k', `The VJFX auto director plays the visuals to the music by itself. One live take, rendered frame by frame in 4K. Modes: ${showcase}.`, chapters(0, dur))
    + '\n' + block('VJFX auto director, one take in 4K vertical', 'Reels / Shorts 9:16 · 2160×3840', '9:16@4k', 'Long holds, a cut on the drop, touch that moves with the beat. One take, rendered in native 4K vertical (trimmed to 179.6 s when the take is longer).', chapters(0, Math.min(dur, 179.6)))
    + '\n' + block('The drop, played by the VJFX auto director', `Highlight 9:16 · 1080×1920 · ${hl} s`, 'highlight', `Build, drop, cut. No hands on the controls. ${hl} s from ${clock(hs)} of the take.`, chapters(hs, hl))
    + '\n' + block('VJFX auto director: one minute of the show', `Cut 16:9 · 1920×1080 · ${cl} s`, 'cut', `${cl} s from ${clock(cs)} of one live take, rendered frame by frame.`, chapters(cs, cl))
    + `\n_Draft copy only. Nothing has been uploaded or posted._\n`;
}

export function draftMetadata(opts: { session?: unknown; title?: unknown; artist?: unknown; license?: unknown; dir?: string }) {
  const loc = resolveSession(opts.session, opts.dir, { mustExist: true }); if (!loc.ok) return loc;
  const doc = readSession(loc.abs);
  const fields: Record<string, string | undefined> = {};
  for (const k of ['title', 'artist', 'license'] as const) { const c = cleanText(opts[k], k); if (c && typeof c === 'object') return c; fields[k] = c as string | undefined; }
  let events: Record<string, any>[] = [];
  try { events = fs.readFileSync(path.join(loc.abs, 'timeline.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
  catch { return fail('no timeline.jsonl in this session yet', 'no-timeline'); }
  let files: { kind: string; file: string; seconds?: number }[] = []; let hl: [number, number] | undefined; let ct: [number, number] | undefined;
  try { files = JSON.parse(fs.readFileSync(path.join(loc.abs, 'render-status.json'), 'utf8')).files ?? []; } catch { /* not rendered */ }
  const ra = doc.jobs.render?.args ?? []; const sp = (k: string) => { const v = ra[ra.indexOf(k) + 1]; return ra.includes(k) && v ? (v.split(':').map(Number) as [number, number]) : undefined; };
  hl = sp('--highlight'); ct = sp('--cut');
  const track = { ...doc.track, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v)) };
  const text = buildMetadata(events, { id: doc.id, track, files, highlight: hl, cut: ct });
  const out = path.join(loc.abs, 'package', 'metadata.md');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (!isInsideRoot(directorRoot(opts.dir), out)) return fail('metadata path escapes the director root', 'bad-path');
  fs.writeFileSync(out, text, 'utf8');
  doc.track = track; writeSession(loc.abs, doc);
  return { ok: true, session: doc.id, file: out, markdown: text };
}

export const DIRECTOR_DEFAULTS = DEFAULT_CONFIG;
