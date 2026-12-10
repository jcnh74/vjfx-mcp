// Quality gates for vjfx-mcp: pure, GPU-free checks that turn the premium-mode lessons into
// findings an AI can act on. Used by two tools:
//   * review_mode        static: manifest boundary, presets, licensing, GLSL heuristics (no engine needed)
//   * check_mode_quality live: full-bleed at several aspect ratios, idle (silent) look, fps budget, plus the static review
// and by preview_mode (edge profile of its 16:9 frames).
//
// Pattern followed: lookWarnings() in mcpEngine.ts (measured stats in, fix-oriented sentences out, so a
// self-critique cannot talk itself past a number) and lintBody() in glsl.ts (static rules with codes + line numbers).
// Everything here takes plain data, so tests run it without an engine; mcpEngine.ts does the page-side measuring.
// The thresholds are measured on DISPLAYED pixels: the engine lifts shadows after render(), so "black" is ~0.02-0.05 luma.
// Original MIT-licensed work for VJFX.
import { MODE_LIMITS } from './limits';
import { allControls, controlGroupOf, scopedKey, toModeSpec, USER_MODE_CONTROL_GROUPS, type ManifestControl, type ModeManifest } from './manifest';
import { stripComments } from './glsl';

export type FindingLevel = 'error' | 'warning' | 'info';
export type Finding = {
  level: FindingLevel;
  /** Stable id, e.g. "fullbleed.letterbox". Tests and prompts refer to these. */
  code: string;
  message: string;
  /** What to change, in one or two sentences. Always present: a finding without a fix is just a complaint. */
  fix: string;
  /** Recipe resource that explains the fix in depth. */
  recipe?: string;
  line?: number;
  aspect?: string;
};
const f = (level: FindingLevel, code: string, message: string, fix: string, extra: Partial<Finding> = {}): Finding => ({ level, code, message, fix, ...extra });


/** Every finding code this module (and the tools around it) can return. Documented in vjfx://recipes/quality-gates; a test keeps it complete. */
export const FINDING_CATALOG: { code: string; level: string; meaning: string }[] = [
  { code: 'fullbleed.letterbox', level: 'error', meaning: 'Opposite edges (top + bottom, or left + right) stay black in every capture: letterbox / pillarbox bars.' },
  { code: 'fullbleed.dark-edge', level: 'warning', meaning: 'One edge band stays flat or near black in every capture, so the picture does not reach that edge.' },
  { code: 'fullbleed.vignette', level: 'warning', meaning: 'All four edges are far darker than the lit centre: a frame-like vignette.' },
  { code: 'fullbleed.hard-return', level: 'warning', meaning: 'Source: `if (coordinate > k) return black`, which draws bars.' },
  { code: 'fullbleed.mask', level: 'warning', meaning: 'Source: a step / smoothstep on abs(coordinate), typically a bar or frame mask.' },
  { code: 'fullbleed.fixed-aspect', level: 'warning', meaning: 'Source hard-codes 16:9 or clamps uAspect.' },
  { code: 'fullbleed.vignette-code', level: 'warning', meaning: 'Source contains vignette code.' },
  { code: 'fullbleed.control', level: 'warning', meaning: 'A control offers a vignette, bars or a border.' },
  { code: 'audio.idle-empty', level: 'warning', meaning: 'The near-silent (calm) frame is almost empty: no idle state.' },
  { code: 'audio.no-response', level: 'info', meaning: 'Kick and calm frames have the same brightness: audio does nothing visible.' },
  { code: 'audio.time-multiply', level: 'warning', meaning: 'uTime is multiplied by an audio value: the scene jumps.' },
  { code: 'audio.silence-black', level: 'warning', meaning: 'The final colour is multiplied directly by an audio value: silence renders black.' },
  { code: 'perf.over-budget', level: 'error', meaning: 'Median fps is well under the 60 fps budget (< 45): it will be quarantined or judder.' },
  { code: 'perf.below-60', level: 'warning', meaning: 'Median fps is below the bar that holds 60 on Balanced.' },
  { code: 'perf.hitches', level: 'warning', meaning: 'The slowest 5% of frames take over 25 ms (missed refreshes): visible stutter.' },
  { code: 'perf.host-busy', level: 'info', meaning: 'The machine running the engine was heavily loaded during the measurement, so fps numbers may be pessimistic: re-run before changing the shader.' },
  { code: 'perf.loop-cost', level: 'error', meaning: 'Static estimate of nested loop iterations per pixel (warning above 192, error from 1024).' },
  { code: 'perf.feedback-taps', level: 'warning', meaning: 'Many uPrevFrame lookups in the source.' },
  { code: 'perf.quarantined', level: 'error', meaning: 'The engine quarantined the mode while it rendered.' },
  { code: 'controls.group', level: 'error', meaning: 'A section resolves outside Mode and Dynamics.' },
  { code: 'controls.foreign-key', level: 'error', meaning: 'A control key is not scoped to this mode.' },
  { code: 'controls.unplaced', level: 'warning', meaning: 'A declared control never reaches the Mode or Dynamics panel.' },
  { code: 'controls.engine-section', level: 'warning', meaning: 'The manifest has a key that looks like an engine section (Look, Color, Camera...). It is ignored.' },
  { code: 'controls.section-title', level: 'info', meaning: 'A section title matches an engine section name (only a label).' },
  { code: 'controls.dynamics-count', level: 'warning', meaning: 'More Dynamics controls than the panel promotes.' },
  { code: 'manifest.unknown-key', level: 'info', meaning: 'A top-level manifest key is not part of the schema and is ignored.' },
  { code: 'manifest.<code>', level: 'error', meaning: 'A validate_mode error, repeated so one call shows everything (see validate_mode).' },
  { code: 'presets.none', level: 'info', meaning: 'The mode has no presets.' },
  { code: 'presets.few', level: 'info', meaning: 'Fewer than 3 presets.' },
  { code: 'presets.thin', level: 'warning', meaning: 'A preset changes fewer than 2 controls.' },
  { code: 'presets.range', level: 'warning', meaning: 'A preset value is outside its slider range.' },
  { code: 'presets.option', level: 'warning', meaning: 'A preset select value is not a declared option.' },
  { code: 'presets.color', level: 'warning', meaning: 'A preset colour is not #rrggbb.' },
  { code: 'presets.similar', level: 'warning', meaning: 'Two presets differ in fewer than 2 controls by a meaningful amount.' },
  { code: 'licensing.restrictive', level: 'error', meaning: 'The manifest licence is non-commercial or copyleft.' },
  { code: 'licensing.unknown', level: 'warning', meaning: 'The manifest licence is not a recognised commercial-safe id.' },
  { code: 'licensing.reference', level: 'warning', meaning: 'The source mentions Shadertoy, an NC licence or GPL.' },
  { code: 'licensing.credit', level: 'info', meaning: 'A comment credits a third-party author without saying the code is original.' },
];

// ---------------------------------------------------------------------------
// Full bleed (measured)
// ---------------------------------------------------------------------------
/** Row / column luma profile of one displayed still (0..1 luma, long side ~128 px). Produced page-side by buildCaptureSrc. */
export type EdgeProfile = {
  w: number; h: number;
  /** Per row: mean and max luma over the central 60% of the row (corner watermarks must not light up a black bar). */
  rowMean: number[]; rowMax: number[];
  /** Per column: the same over the central 60% of the column. */
  colMean: number[]; colMax: number[];
  /** Mean luma of the central 50% x 50%. */
  centerMean: number;
  /** Mean luma of the outer 6% border without the bottom-right watermark corner. Optional: without it the row / column ends are used. */
  ringMean?: number;
  meanLuma: number;
};

export const BLEED = {
  /** A row / column counts as "black bar" when its mean luma is below this (display space; shadows are lifted to ~0.02-0.04)... */
  darkMean: 0.07,
  /** ...and nothing in it is brighter than this (so a bar with a few stray sparks is still a bar, a bright line is not). */
  darkMax: 0.22,
  /** Thinner than this fraction of the frame is not worth reporting. */
  minFrac: 0.03,
  /** A band wider than this is "the picture is just dark", not a bar. */
  maxFrac: 0.45,
  /** Content right behind the band must reach at least this mean luma, otherwise the whole frame is simply dim. */
  contentMean: 0.1,
  /** ...or, for sparse content (rings, thin lines), the rows right behind the band peak at least this bright on average. */
  contentPeak: 0.3,
  /** Vignette: outer ring below this fraction of the centre, on all four sides, while the centre is lit. */
  vignetteRatio: 0.45,
  vignetteMinCenter: 0.12,
} as const;

export type EdgeBand = { side: 'top' | 'bottom' | 'left' | 'right'; frac: number; hard: boolean };

function bandFrom(mean: number[], max: number[], fromEnd: boolean): { frac: number; hard: boolean } | null {
  const n = mean.length;
  if (n < 8) return null;
  const at = (i: number) => (fromEnd ? n - 1 - i : i);
  let k = 0;
  while (k < n && mean[at(k)] <= BLEED.darkMean && max[at(k)] <= BLEED.darkMax) k++;
  if (k / n < BLEED.minFrac || k / n > BLEED.maxFrac) return null;
  const span = Math.max(3, Math.round(n * 0.1));
  let sum = 0, peak = 0, cnt = 0;
  for (let i = k; i < Math.min(n, k + span); i++) { sum += mean[at(i)]; peak += max[at(i)]; cnt++; }
  const beyond = cnt ? sum / cnt : 0, beyondPeak = cnt ? peak / cnt : 0;
  // Lit content right behind the band: either a decent mean, or (sparse rings / thin lines on black) bright peaks in every row.
  if (beyond < BLEED.contentMean && beyondPeak < BLEED.contentPeak) return null;
  // hard edge: the first lit line is already much brighter than the band (a cut), not a slow falloff
  const first = Math.max(mean[at(k)], mean[at(Math.min(n - 1, k + 1))]);
  const bandMean = mean.slice(fromEnd ? n - k : 0, fromEnd ? n : k).reduce((a, b) => a + b, 0) / Math.max(1, k);
  return { frac: k / n, hard: first - bandMean >= 0.08 };
}

/** Dark bands touching each edge of one still. */
export function edgeBands(p: EdgeProfile): EdgeBand[] {
  const out: EdgeBand[] = [];
  const t = bandFrom(p.rowMean, p.rowMax, false); if (t) out.push({ side: 'top', ...t });
  const b = bandFrom(p.rowMean, p.rowMax, true); if (b) out.push({ side: 'bottom', ...b });
  const l = bandFrom(p.colMean, p.colMax, false); if (l) out.push({ side: 'left', ...l });
  const r = bandFrom(p.colMean, p.colMax, true); if (r) out.push({ side: 'right', ...r });
  return out;
}

function sideMeans(p: EdgeProfile) {
  const avg = (a: number[], from: number, to: number) => {
    const lo = Math.max(0, from), hi = Math.min(a.length, Math.max(lo + 1, to));
    let s = 0; for (let i = lo; i < hi; i++) s += a[i];
    return s / Math.max(1, hi - lo);
  };
  const rt = Math.max(1, Math.round(p.rowMean.length * 0.06)), ct = Math.max(1, Math.round(p.colMean.length * 0.06));
  return {
    top: avg(p.rowMean, 0, rt), bottom: avg(p.rowMean, p.rowMean.length - rt, p.rowMean.length),
    left: avg(p.colMean, 0, ct), right: avg(p.colMean, p.colMean.length - ct, p.colMean.length),
  };
}

/** Frame-like vignette: all four edges well below a lit centre. */
export function vignetteRatio(p: EdgeProfile): number | null {
  if (p.centerMean < BLEED.vignetteMinCenter) return null;
  const s = sideMeans(p);
  const ring = p.ringMean ?? (s.top + s.bottom + s.left + s.right) / 4;
  return ring / p.centerMean;
}

/**
 * Full-bleed verdict for ONE aspect ratio from one or more captures of it (kick, drop...). An edge band must be dark in EVERY
 * capture to count: a bar is geometry, not a quiet moment. Opposite bands (top + bottom, left + right) are the classic
 * letterbox and an error; a single dark side is a warning (it is usually a deliberate horizon, but the VJFX rule is edge to edge).
 */
export function fullBleedFindings(aspect: string, captures: EdgeProfile[]): Finding[] {
  if (!captures.length) return [];
  const out: Finding[] = [];
  const per = captures.map(edgeBands);
  const common = (['top', 'bottom', 'left', 'right'] as const).flatMap((side) => {
    const hits = per.map((bands) => bands.find((b) => b.side === side));
    if (hits.some((h) => !h)) return [];
    const frac = Math.min(...hits.map((h) => h!.frac));
    return [{ side, frac, hard: hits.every((h) => h!.hard) }];
  });
  const has = (s: string) => common.find((c) => c.side === s);
  const pct = (v: number) => `${(v * 100).toFixed(0)}%`;
  const fixBars = (axis: 'y' | 'x') =>
    `Remove the mask: no early \`return vec4(0.0)\`, no \`step(abs(p.${axis}), k)\` multiplier, no fixed-aspect framing. Compute the picture from \`p = (uv - 0.5) * vec2(uAspect, 1.0)\` and let it cover EVERY pixel, then re-run check_mode_quality. (recipe vjfx://recipes/full-bleed)`;
  const pair = (a: string, b: string, axis: 'y' | 'x', what: string) => {
    const A = has(a), B = has(b);
    if (A && B) {
      out.push(f('error', 'fullbleed.letterbox', `${aspect}: ${what} bars, ${a} ${pct(A.frac)} and ${b} ${pct(B.frac)} of the frame stay black in every capture${A.hard && B.hard ? ' with a hard cut' : ''}. VJFX visuals must fill the frame edge to edge at every aspect ratio.`, fixBars(axis), { recipe: 'vjfx://recipes/full-bleed', aspect }));
      return true;
    }
    return false;
  };
  const tb = pair('top', 'bottom', 'y', 'letterbox');
  const lr = pair('left', 'right', 'x', 'pillarbox');
  for (const c of common) {
    if ((tb && (c.side === 'top' || c.side === 'bottom')) || (lr && (c.side === 'left' || c.side === 'right'))) continue;
    out.push(f('warning', 'fullbleed.dark-edge', `${aspect}: the ${c.side} ${pct(c.frac)} of the frame stays ${c.hard ? 'flat black with a hard cut' : 'near-black'} in every capture, so the picture does not reach that edge.`, `Extend the pattern, sky or fog into that edge (a faint gradient, stars or noise is enough), or drop the mask that hides it. Flat black strips read as a border on a projector. (recipe vjfx://recipes/full-bleed)`, { recipe: 'vjfx://recipes/full-bleed', aspect }));
  }
  // frame-like vignette (judged on the capture with the lit centre that is darkest at the edges)
  const ratios = captures.map(vignetteRatio).filter((r): r is number => r !== null);
  if (ratios.length === captures.length && Math.max(...ratios) < BLEED.vignetteRatio && !out.some((x) => x.level === 'error')) {
    out.push(f('warning', 'fullbleed.vignette', `${aspect}: all four edges are only ${(Math.max(...ratios) * 100).toFixed(0)}% as bright as the centre, which reads as a frame-like vignette.`, `Remove \`col *= smoothstep(... length(p) ...)\` style edge darkening. Fall-off belongs INSIDE the scene (depth fog towards the vanishing point), not as a mask around the frame. Keep the edge ring above ~${(BLEED.vignetteRatio * 100).toFixed(0)}% of the centre. (recipe vjfx://recipes/full-bleed)`, { recipe: 'vjfx://recipes/full-bleed', aspect }));
  }
  return out;
}

/** Silent-input look: the calm scenario must still be a picture (an idle state), not black or a frozen test pattern. */
export function idleFindings(calm: { p95: number; meanLuma: number; nearBlackPct: number } | undefined, kick: { meanLuma: number } | undefined): Finding[] {
  if (!calm) return [];
  const out: Finding[] = [];
  if (calm.p95 < 0.15 || calm.nearBlackPct > 97) {
    out.push(f('warning', 'audio.idle-empty', `With near-silent input (calm scenario) the frame is almost empty (brightest 5% reach luma ${calm.p95}, ${calm.nearBlackPct}% near-black). A mode that only draws on a kick looks broken when the room is quiet or the audio source is not connected yet.`, `Give the scene an idle life that does not depend on audio (slow drift driven by uTime, a base glow), and make audio ADD to it: \`base * (0.6 + uEnergy * 0.8)\`, never \`base * uEnergy\`. (recipe vjfx://recipes/audio-reactivity)`, { recipe: 'vjfx://recipes/audio-reactivity', aspect: '16:9' }));
  }
  if (kick && Math.abs(kick.meanLuma - calm.meanLuma) < 0.004) {
    out.push(f('info', 'audio.no-response', `The kick frame is the same brightness as the calm frame (mean luma ${kick.meanLuma} vs ${calm.meanLuma}). If this mode is meant to be audio-reactive, the audio is not doing anything visible.`, `Let kick drive a clear but bounded flash or scale (2-6%), bass drive brightness or size, hats drive sparkle. Check with preview_mode contact_sheet=true. (recipe vjfx://recipes/audio-reactivity)`, { recipe: 'vjfx://recipes/audio-reactivity' }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Frame budget (measured + static)
// ---------------------------------------------------------------------------
export type FpsStats = { medianFps: number; minFps: number; p5Fps?: number; medianFrameMs: number; p95FrameMs?: number; over20msPct: number };
/**
 * Hitches: a 60 Hz display that misses one refresh shows a 33 ms frame, so the 95th-percentile frame time is the honest signal.
 * The raw "over 20 ms" share is only used when it is extreme: on a busy dev machine vsync jitter alone puts 5-13% of frames just
 * over 20 ms (measured with five other VJFX test apps running), so a tight share threshold only reports noise.
 */
export const BUDGET = { holdFps: 57, warnFps: 45, p95FrameMs: 25, maxOver20Pct: 25 } as const;

/** The engine is loopback-only, so this machine's load is the engine's load. A load average above the core count makes fps numbers unreliable. */
export function hostBusyFinding(load1: number, cores: number): Finding | null {
  if (!(cores > 0) || !(load1 > cores)) return null;
  return f('info', 'perf.host-busy', `This machine is heavily loaded (1-minute load average ${load1.toFixed(1)} on ${cores} cores), so the fps numbers above may be pessimistic and unrelated to the shader.`, 'Close other render-heavy apps (other VJFX test builds, exports, browsers with WebGL) or wait, then run check_mode_quality again before changing the shader.');
}

/**
 * A busy machine cannot fail a mode on speed: when the load average is above the core count, fps findings become informational
 * ("inconclusive") and the result says fps was not verified, so the author re-runs instead of rewriting a fine shader.
 */
export function applyHostLoad(findings: Finding[], load1: number, cores: number): { findings: Finding[]; fpsVerified: boolean } {
  const perfBad = findings.some((x) => /^perf\.(over-budget|below-60|hitches)$/.test(x.code));
  const busy = hostBusyFinding(load1, cores);
  if (!busy) return { findings, fpsVerified: true };
  const out = findings.map((x) => (/^perf\.(over-budget|below-60|hitches)$/.test(x.code) ? { ...x, level: 'info' as const, message: `Inconclusive (busy machine): ${x.message}` } : x));
  if (perfBad) out.push(busy);
  return { findings: out, fpsVerified: !perfBad };
}

export function budgetFindings(fps: FpsStats | undefined, shaderSrc?: string, resolutionScale = 1): Finding[] {
  const out: Finding[] = [];
  if (fps) {
    const slow = (fps.p95FrameMs ?? 0) > BUDGET.p95FrameMs || fps.over20msPct > BUDGET.maxOver20Pct;
    const tips = `Cut cost in this order: (1) render the expensive layers (glow, blur, noise clouds) from fewer taps or fewer octaves, (2) set "render": {"resolutionScale": ${resolutionScale > 0.8 ? '0.75' : '0.6'}} in manifest.json if the soft look allows it, (3) replace marching with analytic falloffs. Re-measure after each change. (recipe vjfx://recipes/performance-budget)`;
    if (fps.medianFps < BUDGET.warnFps) {
      out.push(f('error', 'perf.over-budget', `Median ${fps.medianFps} fps (${fps.medianFrameMs} ms/frame) on the Balanced tier is well under the 60 fps target. VJFX quarantines modes that stay this slow, and it will judder live.`, tips, { recipe: 'vjfx://recipes/performance-budget' }));
    } else if (fps.medianFps < BUDGET.holdFps) {
      out.push(f('warning', 'perf.below-60', `Median ${fps.medianFps} fps (${fps.medianFrameMs} ms/frame) is below the ${BUDGET.holdFps} fps bar that holds 60 on the Balanced tier.`, tips, { recipe: 'vjfx://recipes/performance-budget' }));
    }
    if (slow && fps.medianFps >= BUDGET.warnFps) {
      out.push(f('warning', 'perf.hitches', `${fps.over20msPct}% of frames took over 20 ms and the slowest 5% took ${fps.p95FrameMs ?? '?'} ms or more (worst frame ${fps.minFps} fps): the average is fine but it will visibly stutter. If the machine was busy, run check_mode_quality once more before changing the shader.`, `Look for work that is only expensive on some frames: loops whose bound depends on audio, a feedback decay near 1, or a kick-triggered burst that multiplies loop counts. Keep every loop bound constant. (recipe vjfx://recipes/performance-budget)`, { recipe: 'vjfx://recipes/performance-budget' }));
    }
  }
  if (shaderSrc) out.push(...staticPerfFindings(shaderSrc, resolutionScale));
  return out;
}

type Loop = { start: number; bodyStart: number; end: number; iters: number };
/** Constant-bound `for` loops with their body spans (brace matched). Non-constant bounds are skipped (the linter's job). */
function findLoops(src: string): Loop[] {
  const loops: Loop[] = [];
  const re = /\bfor\s*\(\s*(?:int\s+)?(\w+)\s*=\s*(-?\d+)\s*;\s*\1\s*(<=?|>=?)\s*(-?\d+)\s*;[^)]*\)\s*/g;
  for (const m of src.matchAll(re)) {
    const a = Number(m[2]), b = Number(m[4]);
    const iters = Math.max(1, m[3].startsWith('<') ? b - a + (m[3] === '<=' ? 1 : 0) : a - b + (m[3] === '>=' ? 1 : 0));
    const bodyStart = (m.index ?? 0) + m[0].length;
    let end = src.length;
    if (src[bodyStart] === '{') {
      let d = 0;
      for (let i = bodyStart; i < src.length; i++) { if (src[i] === '{') d++; else if (src[i] === '}') { d--; if (d === 0) { end = i + 1; break; } } }
    } else {
      const semi = src.indexOf(';', bodyStart);
      end = semi < 0 ? src.length : semi + 1;
    }
    loops.push({ start: m.index ?? 0, bodyStart, end, iters });
  }
  return loops;
}

/** Spans of user functions (name -> [start, end]) so a loop that CALLS a function with its own loops is costed together. */
function findFunctions(src: string): Map<string, [number, number]> {
  const fns = new Map<string, [number, number]>();
  const re = /(?:^|\n)[ \t]*(?:float|int|bool|void|vec[234]|ivec[234]|mat[234])\s+(\w+)\s*\([^)]*\)\s*\{/g;
  for (const m of src.matchAll(re)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    let d = 0, end = src.length;
    for (let i = open; i < src.length; i++) { if (src[i] === '{') d++; else if (src[i] === '}') { d--; if (d === 0) { end = i + 1; break; } } }
    fns.set(m[1], [open, end]);
  }
  return fns;
}

/**
 * Worst-case iterations of the innermost statement: nested constant loops multiply, and a call to a user function that
 * contains loops (an fbm() in a march loop) multiplies by that function's own worst case. Estimate only; it ranks risk.
 */
export function estimateLoopCost(shader: string): { worst: number; where?: number } {
  const src = stripComments(shader);
  const loops = findLoops(src);
  const fns = findFunctions(src);
  const memo = new Map<string, number>();
  const spanCost = (from: number, to: number, depth: number): number => {
    const inside = loops.filter((l) => l.start >= from && l.end <= to && !loops.some((o) => o !== l && o.start >= from && o.end <= to && o.start < l.start && o.end >= l.end));
    let total = 1;
    for (const l of inside) total = Math.max(total, l.iters * spanCost(l.bodyStart, l.end, depth + 1));
    // calls to functions with loops inside this span
    for (const [name, [s, e]] of fns) {
      if (depth > 6 || s >= from && e <= to) continue;
      if (!new RegExp(`\\b${name}\\s*\\(`).test(src.slice(from, to))) continue;
      if (!memo.has(name)) { memo.set(name, 1); memo.set(name, spanCost(s, e, depth + 1)); }
      total = Math.max(total, memo.get(name)! * (inside.length ? 1 : 1));
    }
    return total;
  };
  let worst = 1, where: number | undefined;
  const top = loops.filter((l) => !loops.some((o) => o !== l && o.start < l.start && o.end >= l.end));
  for (const l of top) {
    const c = l.iters * spanCost(l.bodyStart, l.end, 1);
    if (c > worst) { worst = c; where = src.slice(0, l.start).split('\n').length; }
  }
  return { worst, where };
}

export const STATIC_PERF = { loopWarn: 192, loopError: 1024, taps: 12 } as const;

export function staticPerfFindings(shader: string, resolutionScale = 1): Finding[] {
  const out: Finding[] = [];
  const src = stripComments(shader);
  const { worst, where } = estimateLoopCost(shader);
  if (worst >= STATIC_PERF.loopError) {
    out.push(f('error', 'perf.loop-cost', `Nested loops (and loops inside functions they call) can run ~${worst} iterations per pixel. That cannot hold 60 fps at 1080p.`, `Budget: about 24 march steps, fbm of at most 4 octaves, nested loops no more than 8 x 8. Replace marching with analytic falloffs, or lower the work with render.resolutionScale. (recipe vjfx://recipes/performance-budget)`, { line: where, recipe: 'vjfx://recipes/performance-budget' }));
  } else if (worst >= STATIC_PERF.loopWarn) {
    out.push(f('warning', 'perf.loop-cost', `Nested loops (and loops inside functions they call) can run ~${worst} iterations per pixel.${resolutionScale >= 1 ? ' render.resolutionScale is 1.' : ''}`, `Check it with preview_mode fps. Typical budget: about 24 march steps, fbm of at most 4 octaves, nested loops no more than 8 x 8. A glow or cloud layer that can be soft is a good candidate for render.resolutionScale 0.6-0.75. (recipe vjfx://recipes/performance-budget)`, { line: where, recipe: 'vjfx://recipes/performance-budget' }));
  }
  const taps = (src.match(/texture\s*\(\s*uPrevFrame/g) ?? []).length;
  if (taps > STATIC_PERF.taps) {
    out.push(f('warning', 'perf.feedback-taps', `${taps} uPrevFrame lookups in the source. Each is a full-resolution texture fetch per pixel.`, `Blur with 4-8 bilinear taps on two rings (offsets between texels get free filtering), and only blur the bright part. Halation does not need more. (recipe vjfx://recipes/colour-and-halation)`, { recipe: 'vjfx://recipes/colour-and-halation' }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Static review (manifest + shader). No engine needed.
// ---------------------------------------------------------------------------
const ENGINE_SECTION_WORDS = ['look', 'color', 'colour', 'symmetry', 'camera', 'audio', 'presets', 'output', 'settings', 'material', 'post', 'tonemap', 'bloom', 'exposure', 'engine', 'global', 'globals', 'panel', 'ui'];
const ALLOWED_TOP_LEVEL = new Set(['schemaVersion', 'apiVersion', 'id', 'name', 'version', 'author', 'license', 'description', 'tags', 'tier', 'entry', 'thumbnail', 'render', 'controls', 'dynamicsKeys', 'presets', 'textures']);
const PERMISSIVE = /^(mit|mit-0|isc|bsd-2-clause|bsd-3-clause|0bsd|apache-2\.0|unlicense|cc0-1\.0|cc0|zlib|cc-by-4\.0|cc-by-3\.0|proprietary|all rights reserved|commercial)$/i;
const RESTRICTIVE = /(^|[^a-z])(nc|noncommercial|non-commercial)([^a-z]|$)|a?gpl|sspl|busl|cc-by-sa|\bsa\b/i;

/** Controls: ONLY Mode and Dynamics. Checked on the exact projection the engine builds (toModeSpec), not just the raw JSON. */
export function boundaryFindings(manifestRaw: unknown, manifest: ModeManifest | null): Finding[] {
  const out: Finding[] = [];
  const rec = '(see get_mode_schema and vjfx://guide/authoring)';
  if (manifestRaw && typeof manifestRaw === 'object' && !Array.isArray(manifestRaw)) {
    for (const k of Object.keys(manifestRaw as object)) {
      if (ALLOWED_TOP_LEVEL.has(k)) continue;
      const engineish = ENGINE_SECTION_WORDS.includes(k.toLowerCase());
      out.push(f(engineish ? 'warning' : 'info', engineish ? 'controls.engine-section' : 'manifest.unknown-key', `manifest key "${k}" is ignored.${engineish ? ' Look, Color, Symmetry, Camera, Audio, Presets, Output and Settings are engine-owned: a user mode cannot add to or change them.' : ''}`, `Remove it. Everything a mode exposes goes in "controls" with group "mode" or "dynamics" (Dynamics holds at most ${MODE_LIMITS.dynamicsKeys} keys). Implement the behaviour inside the shader and expose it as a Mode control. ${rec}`, { recipe: 'vjfx://guide/authoring' }));
    }
  }
  if (!manifest) return out;
  const spec = toModeSpec(manifest);
  const owned = new Set(allControls(manifest).map((c) => scopedKey(manifest.id, c.key)));
  const placed = new Set<string>();
  for (const s of spec.sections) {
    if (!(USER_MODE_CONTROL_GROUPS as readonly string[]).includes(String(s.group))) {
      out.push(f('error', 'controls.group', `section "${s.title}" resolves to group "${s.group}", outside Mode and Dynamics.`, `Set group to "mode" or "dynamics" on that section and its controls. ${rec}`));
    }
    for (const c of s.ctls) {
      placed.add(c.key);
      if (!owned.has(c.key)) out.push(f('error', 'controls.foreign-key', `control key "${c.key}" is not scoped to this mode (${scopedKey(manifest.id, '*')}); it would reach a global engine parameter.`, `Declare controls only through manifest "controls" with short keys; the engine scopes them for you.`));
    }
  }
  for (const k of owned) if (!placed.has(k)) out.push(f('warning', 'controls.unplaced', `control "${k}" never reaches the Mode or Dynamics panel.`, `Check its group and section.`));
  for (const s of manifest.controls ?? []) {
    if (ENGINE_SECTION_WORDS.includes(s.title.trim().toLowerCase())) {
      out.push(f('info', 'controls.section-title', `section title "${s.title}" matches an engine section name. It is only a label inside Mode or Dynamics, but it can confuse a player into looking in the wrong place.`, `Prefer a title that describes the effect ("Light", "Tunnel", "Flare"), not an engine section name.`));
    }
  }
  const dyn = allControls(manifest).filter((c) => controlGroupOf(c, manifest.controls.find((s) => s.ctls.includes(c)), manifest.dynamicsKeys ?? []) === 'dynamics');
  if (dyn.length > MODE_LIMITS.dynamicsKeys) out.push(f('warning', 'controls.dynamics-count', `${dyn.length} Dynamics controls; the panel promotes at most ${MODE_LIMITS.dynamicsKeys} through dynamicsKeys.`, `Keep the 3-5 most performance-relevant controls (speed, pulse, intensity) in Dynamics and the rest in Mode.`));
  for (const c of allControls(manifest)) {
    const hay = `${c.key} ${c.label ?? ''}`;
    if (/vignette|letterbox|pillarbox|cinema ?bars?|black ?bars?|border|frame ?mask/i.test(hay)) {
      out.push(f('warning', 'fullbleed.control', `control "${c.key}" (${c.label ?? c.key}) offers a ${/vignette/i.test(hay) ? 'vignette' : 'bar / border'}. VJFX visuals are always full bleed, with no letterbox bars, borders or frame-like vignettes at any aspect ratio.`, `Remove the control and the shader code behind it. (Stargate shipped a Letterbox control; it was removed everywhere.) (recipe vjfx://recipes/full-bleed)`, { recipe: 'vjfx://recipes/full-bleed' }));
    }
  }
  return out;
}

/** Preset design: enough of them, each one a different look, values inside the control ranges. */
export function presetFindings(manifest: ModeManifest): Finding[] {
  const out: Finding[] = [];
  const presets = manifest.presets ?? {};
  const names = Object.keys(presets);
  const defs = new Map<string, ManifestControl>(allControls(manifest).map((c) => [c.key, c]));
  const R = 'vjfx://recipes/preset-design';
  if (!names.length) {
    out.push(f('info', 'presets.none', 'No presets. Players audition a mode through its presets; a mode with none shows only its defaults.', `Add 3-6 presets that are genuinely different looks (palette + one structural control + one motion control each), named for the feeling ("Ember Glass"), not the numbers. (recipe ${R})`, { recipe: R }));
    return out;
  }
  if (names.length < 3) out.push(f('info', 'presets.few', `Only ${names.length} preset(s).`, `3-6 is the sweet spot: enough to show range, few enough to audition live. (recipe ${R})`, { recipe: R }));
  const effective = (n: string) => {
    const merged: Record<string, unknown> = {};
    for (const [k, c] of defs) merged[k] = c.default ?? (c.type === 'slider' ? c.min : undefined);
    return { ...merged, ...(presets[n] ?? {}) } as Record<string, unknown>;
  };
  for (const n of names) {
    const p = presets[n] ?? {};
    const keys = Object.keys(p);
    if (keys.length < 2) out.push(f('warning', 'presets.thin', `preset "${n}" changes ${keys.length} control(s): it will not look like a different mode.`, `A preset should move at least a colour, a structural control and a motion control. (recipe ${R})`, { recipe: R }));
    for (const k of keys) {
      const c = defs.get(k), v = p[k];
      if (!c) continue;
      if (c.type === 'slider' && typeof v === 'number' && c.min !== undefined && c.max !== undefined && (v < c.min || v > c.max)) out.push(f('warning', 'presets.range', `preset "${n}": ${k} = ${v} is outside [${c.min}, ${c.max}] and will be clamped.`, `Use a value inside the slider range, or widen the range in manifest.json.`));
      if (c.type === 'select' && c.options && !c.options.includes(String(v))) out.push(f('warning', 'presets.option', `preset "${n}": ${k} = ${JSON.stringify(v)} is not one of ${JSON.stringify(c.options)}.`, `Use one of the declared options.`));
      if (c.type === 'color' && !(typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v))) out.push(f('warning', 'presets.color', `preset "${n}": ${k} needs a #rrggbb colour.`, `Write the colour as "#rrggbb".`));
    }
  }
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
    const a = effective(names[i]), b = effective(names[j]);
    let different = 0;
    for (const [k, c] of defs) {
      const x = a[k], y = b[k];
      if (c.type === 'slider' && typeof x === 'number' && typeof y === 'number') { if (Math.abs(x - y) >= 0.15 * Math.abs((c.max ?? 1) - (c.min ?? 0))) different++; }
      else if (x !== y) different++;
    }
    if (different < 2) out.push(f('warning', 'presets.similar', `presets "${names[i]}" and "${names[j]}" differ in only ${different} control(s) by a meaningful amount, so they will look alike on stage.`, `Make each preset a distinct look: change the palette AND a structural control. Drop one if it is a near-duplicate. (recipe ${R})`, { recipe: R }));
  }
  return out;
}

/** Heuristics on the shader text. They look for patterns that were real bugs in shipped modes and say how to fix them. */
export function shaderHeuristics(shader: string): Finding[] {
  const out: Finding[] = [];
  const src = stripComments(shader);
  const lineOf = (i: number) => src.slice(0, i).split('\n').length;
  const rule = (re: RegExp, make: (m: RegExpMatchArray) => Finding | null) => { for (const m of src.matchAll(re)) { const x = make(m); if (x) out.push({ ...x, line: lineOf(m.index ?? 0) }); } };
  const FB = 'vjfx://recipes/full-bleed', AU = 'vjfx://recipes/audio-reactivity', LI = 'vjfx://recipes/asset-licensing';
  // letterbox: early return of black / bars multiplied in
  rule(/\bif\s*\(\s*[^)]*\b(?:abs\s*\(\s*\w+\.[xy]\s*\)|\w+\.[xy]|uv\.[xy])\s*[<>]=?\s*-?\d*\.?\d+[^)]*\)\s*\{?\s*return\s+vec4\s*\(\s*(?:0\.?0*\s*,\s*0\.?0*\s*,\s*0\.?0*|0\.?0*)\s*[,)]/g, () =>
    f('warning', 'fullbleed.hard-return', 'An `if (coordinate > constant) return black` branch draws bars (or a hard frame) at the edge of the picture.', `Delete the branch and let the scene continue to the edge. If a region is meant to be empty, fill it with the scene's own sky, fog or pattern. (recipe ${FB})`, { recipe: FB }));
  rule(/\bstep\s*\(\s*abs\s*\(\s*\w+\.[xy]\s*\)\s*,|\bstep\s*\(\s*-?\d*\.?\d+\s*,\s*abs\s*\(\s*\w+\.[xy]\s*\)\s*\)|\bsmoothstep\s*\([^;]*\babs\s*\(\s*(?:uv|p|q)\.[xy]\s*(?:-\s*0\.5\s*)?\)[^;]*\)\s*;?\s*$/gm, () =>
    f('warning', 'fullbleed.mask', 'A step/smoothstep on abs(coordinate) is typically a bar or frame mask.', `If it multiplies the final colour, remove it. Edge falloff must come from the scene (fog), not a mask. (recipe ${FB})`, { recipe: FB }));
  // min(uAspect, 1.0) / max(uAspect, 1.0) is cover normalisation (good); a constant of ~1.3 or more is a clamp to a landscape shape.
  rule(/\b(?:min|max|clamp)\s*\(\s*uAspect\s*,\s*(?:[0-9.]+\s*,\s*)?(\d+\.?\d*)|\buAspect\s*[<>]=?\s*1\.[3-9]\d*|\b16\.0\s*\/\s*9\.0|\b1\.777\d*|\b0\.5625\b/g, (m) =>
    m[1] !== undefined && Number(m[1]) < 1.3
      ? null
      : f('warning', 'fullbleed.fixed-aspect', 'The shader hard-codes a 16:9 aspect (or clamps uAspect), so other shapes are letterboxed, stretched or cropped.', `Derive everything from \`p = (uv - 0.5) * vec2(uAspect, 1.0) / min(uAspect, 1.0)\` and test 9:16 as well as 16:9 (check_mode_quality does both). (recipe ${FB})`, { recipe: FB }));
  rule(/\bvignette\b|\b(?:col|color|c|rgb)\s*\*=\s*(?:1\.0\s*-\s*)?smoothstep\s*\([^;]*\blength\s*\(\s*(?:uv|p|q)\s*(?:-\s*0\.5\s*)?\)/gi, () =>
    f('warning', 'fullbleed.vignette-code', 'Vignette code found. VJFX visuals do not use frame-like vignettes.', `Remove it. Use depth fog towards the vanishing point if you need a focal falloff. (recipe ${FB})`, { recipe: FB }));
  // audio
  rule(/\buTime\s*\*\s*u(?:Kick|Bass|Mid|High|Sub|Snare|Hat|Level|Energy|Onset)\b|\bu(?:Kick|Bass|Mid|High|Sub|Snare|Hat|Level|Energy|Onset)\s*\*\s*uTime\b/g, () =>
    f('warning', 'audio.time-multiply', 'uTime is multiplied by an audio value: the whole scene jumps whenever the level changes.', `ADD audio to an offset instead: \`z = uTime * speed + uKick * 0.3\`. (recipe ${AU})`, { recipe: AU }));
  rule(/\breturn\s+vec4\s*\(\s*\w+\s*\*\s*u(?:Level|Energy)\s*[,)]|\b(?:col|color)\s*\*=\s*u(?:Level|Energy|Kick)\s*;/g, () =>
    f('warning', 'audio.silence-black', 'The final colour is multiplied directly by an audio value, so silence (or no audio source yet) renders black.', `Use an idle base: \`col *= 0.6 + uEnergy * 0.8\`. (recipe ${AU})`, { recipe: AU }));
  // licensing
  rule(/shadertoy|cc[- ]?by[- ]?nc|non-?commercial|\bgpl\b/gi, (m) =>
    f('warning', 'licensing.reference', `"${m[0]}" appears in the shader source (comments are scanned too, outside code strings).`, `Shadertoy code defaults to CC BY-NC-SA 3.0 and cannot ship in a commercial product. Never copy it. Write your own version from the technique (domain warping, box-filtered pulses, value noise) and describe the idea in your own words. (recipe ${LI})`, { recipe: LI }));
  return out;
}

/** Licensing checks that need the raw text (comments included) and the manifest. */
export function licensingFindings(manifest: Pick<ModeManifest, 'license'> | null, rawShader: string): Finding[] {
  const out: Finding[] = [];
  const LI = 'vjfx://recipes/asset-licensing';
  const lic = String(manifest?.license ?? '').trim();
  if (lic && RESTRICTIVE.test(lic)) out.push(f('error', 'licensing.restrictive', `license "${lic}" restricts commercial use or forces copyleft. VJFX modes ship in a commercial product.`, `Use MIT, CC0-1.0, Apache-2.0 or BSD for your own code. If part of the work is derived from a non-commercial source, rewrite that part from scratch. (recipe ${LI})`, { recipe: LI }));
  else if (lic && !PERMISSIVE.test(lic)) out.push(f('warning', 'licensing.unknown', `license "${lic}" is not a licence VJFX recognises as commercial-safe.`, `Use an SPDX id such as MIT, CC0-1.0 or Apache-2.0. (recipe ${LI})`, { recipe: LI }));
  const comments = (rawShader.match(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g) ?? []).join('\n');
  if (/shadertoy\.com\/view|by\s+iq\b|inigo\s+quilez/i.test(comments) && !/original|from scratch|idea only|ideas only|technique/i.test(comments)) {
    out.push(f('info', 'licensing.credit', 'A comment credits a Shadertoy author without saying the code is your own. If any lines were copied, remove them.', `State the provenance honestly: "Original work; technique after <public article>, no code copied." (recipe ${LI})`, { recipe: LI }));
  }
  return out;
}

export type StaticReview = {
  ok: boolean;
  counts: { error: number; warning: number; info: number };
  findings: Finding[];
  controls: { total: number; mode: number; dynamics: number; allInModeOrDynamics: boolean };
};

export function summarize(findings: Finding[]) {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const x of findings) counts[x.level]++;
  return counts;
}

/** Everything that needs no engine. `manifestRaw` is the parsed manifest.json (unvalidated); `manifest` its validated form (null if invalid). */
export function staticReview(manifestRaw: unknown, manifest: ModeManifest | null, shader: string): StaticReview {
  const findings: Finding[] = [
    ...boundaryFindings(manifestRaw, manifest),
    ...(manifest ? presetFindings(manifest) : []),
    ...shaderHeuristics(shader),
    ...licensingFindings(manifest, shader),
    ...staticPerfFindings(shader, manifest?.render?.resolutionScale ?? 1),
  ];
  const spec = manifest ? toModeSpec(manifest) : null;
  const totals = { total: 0, mode: 0, dynamics: 0 };
  let all = true;
  for (const s of spec?.sections ?? []) {
    if (s.group === 'mode') totals.mode += s.ctls.length; else if (s.group === 'dynamics') totals.dynamics += s.ctls.length; else all = false;
    totals.total += s.ctls.length;
  }
  const counts = summarize(findings);
  return { ok: counts.error === 0, counts, findings, controls: { ...totals, allInModeOrDynamics: all } };
}
