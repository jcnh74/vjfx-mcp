// Pen-like touch strokes for the auto director, sent through the Remote touch path (touchInput wire format
// { s, p: [[id, x, y, dtMs]], u: [ids lifted], c?: cfg }; x, y = pad 0..1, y down).
//  - write-on: Hershey "scripts" single-stroke cursive (hershey-scripts.mjs), letters joined where the font's pen
//    ends meet, smoothed with a centripetal Catmull-Rom spline, then sampled at 60 Hz along the path at a natural pen
//    speed: the two-thirds power law of handwriting (Lacquaniti, Terzuolo & Viviani 1983: v = K * curvature^(-1/3),
//    so the pen slows in the loops and runs on the straights).
//  - signature: EMS Allure (single-line cut of Allura, SIL OFL; ems-allure.mjs) copperplate centrelines with calligraphic
//    thick-to-thin (width per point), written at a human pen speed. The Hershey script above feeds the wall tags.
//  - tag: the same glyph paths written faster with a slant, a closing swoosh and drips (a wall tag).
//  - glow flash: a short, tight dab with a heavy glow and almost no warp (reads as a flash on the beat).
//  - morph swirl: a smooth spiral with warp only, no glow (moves the image like the swirls in the scene).
// Original MIT-licensed work for VJFX.
import { SCRIPTS_JHF } from './hershey-scripts.mjs';
import { EMS_ALLURE } from './ems-allure.mjs';

/** JHF -> { [char]: { left, right, strokes: [[x, y], ...][] } } (ASCII 32..126 in file order). */
export function parseJhf(text) {
  const glyphs = {}; let i = 0, code = 32;
  const flat = text.replace(/\r/g, '');
  while (i < flat.length && code < 127) {
    while (flat[i] === '\n') i++;
    if (i >= flat.length) break;
    const count = Number(flat.slice(i + 5, i + 8)); i += 8;
    let pairs = ''; while (pairs.length < count * 2 && i < flat.length) { if (flat[i] !== '\n') pairs += flat[i]; i++; }
    const left = pairs.charCodeAt(0) - 82, right = pairs.charCodeAt(1) - 82; const strokes = []; let cur = [];
    for (let k = 2; k < pairs.length; k += 2) {
      if (pairs[k] === ' ' && pairs[k + 1] === 'R') { if (cur.length) strokes.push(cur); cur = []; continue; }
      cur.push([pairs.charCodeAt(k) - 82, pairs.charCodeAt(k + 1) - 82]);
    }
    if (cur.length) strokes.push(cur);
    glyphs[String.fromCharCode(code++)] = { left, right, strokes };
  }
  return glyphs;
}
export const SCRIPT = parseJhf(SCRIPTS_JHF);

/** Lay text out in font units: strokes per letter, joined into one pen-down run where an end meets the next start. */
export function layoutText(text, { joinGap = 3.5, glyphs = SCRIPT } = {}) {
  const runs = []; let x = 0;
  for (const ch of text) {
    const g = glyphs[ch] ?? glyphs[' ']; const dx = x - g.left;
    for (const s of g.strokes) {
      const pts = s.map(([px, py]) => [px + dx, py]);
      const last = runs[runs.length - 1]; const end = last?.[last.length - 1];
      if (end && Math.hypot(pts[0][0] - end[0], pts[0][1] - end[1]) <= joinGap) last.push(...pts.slice(1)); else runs.push(pts);
    }
    x += g.right - g.left;
  }
  return { runs, width: x };
}

/** Centripetal Catmull-Rom through a polyline (alpha 0.5: no cusps or self-loops), `per` samples per span. */
export function catmullRom(pts, per = 6) {
  if (pts.length < 3) return pts.slice();
  const P = [pts[0], ...pts, pts[pts.length - 1]]; const out = [pts[0]];
  const tj = (ti, a, b) => ti + Math.max(1e-4, Math.hypot(b[0] - a[0], b[1] - a[1]) ** 0.5);
  for (let i = 1; i < P.length - 2; i++) {
    const [p0, p1, p2, p3] = [P[i - 1], P[i], P[i + 1], P[i + 2]];
    const t0 = 0, t1 = tj(t0, p0, p1), t2 = tj(t1, p1, p2), t3 = tj(t2, p2, p3);
    for (let k = 1; k <= per; k++) {
      const t = t1 + (t2 - t1) * k / per; const L = (a, b, ta, tb) => [0, 1].map((d) => ((tb - t) * a[d] + (t - ta) * b[d]) / (tb - ta));
      const A1 = L(p0, p1, t0, t1), A2 = L(p1, p2, t1, t2), A3 = L(p2, p3, t2, t3);
      const B1 = L(A1, A2, t0, t2), B2 = L(A2, A3, t1, t3);
      out.push(L(B1, B2, t1, t2));
    }
  }
  return out;
}

/** Resample a smooth path at 60 Hz with the two-thirds power law: speed ~ curvature^(-1/3) (relative to the run's
 *  median, clamped 0.4..1.8x), scaled so the mean pen speed is `avg` pad units per second. */
export function penTimed(path, { avg = 0.35, hz = 60, lo = 0.4, hi = 1.8 } = {}) {
  if (path.length < 2) return path.map((p) => ({ x: p[0], y: p[1], dt: 1000 / hz }));
  const seg = [];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i], c = path[Math.min(path.length - 1, i + 1)];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let ang = Math.abs(Math.atan2(c[1] - b[1], c[0] - b[0]) - Math.atan2(b[1] - a[1], b[0] - a[0]));
    ang = Math.min(Math.PI * 2 - ang, ang);
    seg.push({ a, b, l, k: Math.max(1e-3, ang / Math.max(1e-6, l)) });
  }
  const law = seg.map((s) => Math.pow(s.k, -1 / 3)); const med = [...law].sort((x, y) => x - y)[law.length >> 1];
  let len = 0, raw = 0;
  seg.forEach((s, i) => { const v = Math.min(hi, Math.max(lo, law[i] / med)); s.t = s.l / v; len += s.l; raw += s.t; });
  const scale = len / avg / Math.max(1e-9, raw);   // seconds per raw unit
  for (const s of seg) s.t *= scale;
  const out = [{ x: path[0][0], y: path[0][1], dt: 1000 / hz }]; const step = 1 / hz; let acc = 0, si = 0;
  for (let t = step; ; t += step) {
    while (si < seg.length && acc + seg[si].t < t) { acc += seg[si].t; si++; }
    if (si >= seg.length) break;
    const s = seg[si]; const f = (t - acc) / Math.max(1e-9, s.t);
    out.push({ x: s.a[0] + (s.b[0] - s.a[0]) * f, y: s.a[1] + (s.b[1] - s.a[1]) * f, dt: 1000 / hz });
  }
  const end = path[path.length - 1]; out.push({ x: end[0], y: end[1], dt: 1000 / hz });
  return out;
}

/** Fit font-unit runs into a pad box (x0, y0 = left / baseline-ish top; w = box width). aspect = stage w/h. */
function place(runs, width, { x0, y0, w, aspect, slant = 0 }) {
  const u = w / width;   // pad units per font unit along x
  return runs.map((r) => r.map(([x, y]) => [x0 + (x - y * slant) * u, y0 + y * u * aspect]));
}

/** One gesture -> timed touch messages ({ at: ms from gesture start, m: wire message without seq }). */
function toMessages(strokes, cfg, { id = 1, penLiftMs = 90, avg = 0.35, perSpan = 6 } = {}) {
  const msgs = []; let at = 0; let first = true;
  for (const r of strokes) {
    const pts = penTimed(catmullRom(r, perSpan), { avg });
    for (const p of pts) {
      const m = { p: [[id, clamp01(p.x), clamp01(p.y), Math.round(p.dt)]] };
      if (first) { m.c = cfg; first = false; }
      msgs.push({ at: Math.round(at), m }); at += p.dt;
    }
    msgs.push({ at: Math.round(at), m: { p: [], u: [id] } }); at += penLiftMs;
  }
  return msgs;
}
const clamp01 = (v) => Math.max(0, Math.min(1, v));

/** Cursive write-on of `text` in a band of the pad; avg = mean pen speed in pad units per second. */
export function writeOn(text, { x0 = 0.12, y0 = 0.62, w = 0.76, aspect = 16 / 9, cfg, avg = 0.8 } = {}) {
  const { runs, width } = layoutText(text);
  const strokes = place(runs, width, { x0, y0, w, aspect, slant: 0 });
  // font units -> pad units: the pen speed law runs in pad space, so scale K by the glyph size
  return toMessages(strokes, cfg ?? { glow: 1.5, warp: 0.15, width: 0.7, fade: 3.5, color: 'Neon' }, { avg });
}

/** Lay a word out in director units (1 em = 30; y down, baseline 0) from the EMS Allure centrelines (SIL OFL, derived
 *  from Allura): per-letter size and baseline wander from `rnd`, glyphs joined into one pen-down run wherever an exit
 *  stroke meets the next entry stroke, i-dots and the like kept apart (the pen lifts for them after the word). */
export function layoutAllure(word, { rnd = Math.random, join = 2.4 } = {}) {
  const FU = 30 / EMS_ALLURE.upm; const runs = []; const dots = []; let x = 0;
  for (const ch of word) {
    const g = EMS_ALLURE.glyphs[ch]; if (!g) { x += 0.3 * 30; continue; }
    const sc = 0.92 + 0.2 * rnd(), dy = (rnd() - 0.5) * 1.6;
    for (const st of g.strokes) {
      const pts = st.map(([px, py]) => [x + px * FU * sc, -py * FU * sc + dy]);
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      if (Math.max(...xs) - Math.min(...xs) < 3.5 && Math.max(...ys) - Math.min(...ys) < 3.5) { dots.push(pts); continue; }
      const last = runs[runs.length - 1]; const end = last?.[last.length - 1];
      if (end && Math.hypot(pts[0][0] - end[0], pts[0][1] - end[1]) <= join) last.push(...pts.slice(1)); else runs.push(pts);
    }
    x += g.adv * FU * sc * (0.98 + 0.05 * rnd());
  }
  return { runs, dots, width: x };
}

/** A human signature of one short word, in a calligraphic copperplate hand: EMS Allure centrelines (a single-line cut of
 *  Allura, SIL OFL) smoothed with a centripetal Catmull-Rom spline, then written like a pen: uneven speed by the
 *  two-thirds power law (fast on the straights, slow in the loops), a tilted baseline, slow wobble and a trace of tremor,
 *  uneven letter size, i-dots after the word (pen lifts), a graceful flourish under it, and thick-to-thin from a pointed
 *  pen: the stroke widens on downstrokes, thins to a hairline on upstrokes and at the entry and exit (sent as a width on
 *  each touch point, which the Remote touch path applies per segment). Every random choice comes from `rnd`. */
export function signature(word, { rnd = Math.random, aspect = 16 / 9, x0 = 0.3, y0 = 0.55, w = 0.32, cfg, tiltDeg, id = 1, speed = 1, thick = [0.65, 1.8] } = {}) {
  const { runs, dots, width } = layoutAllure(word, { rnd }); const base = (cfg ?? SIGNATURE_CFG).width;
  const body = runs.slice(0, -1), run = runs[runs.length - 1] ?? [];   // a gap inside a word is a pen lift; the last run takes the flourish
  const end = run[run.length - 1] ?? [0, 0];
  // flourish: out of the exit stroke, a long graceful swoop down, back under the word and out to the left
  const flourish = [end, [end[0] + 2.5 + 2 * rnd(), end[1] - 1 - rnd()], [end[0] + 3 + 2 * rnd(), end[1] + 4 + 2 * rnd()], [width * (0.62 + 0.1 * rnd()), 7.5 + 2 * rnd()], [width * (0.25 + 0.1 * rnd()), 8.5 + 2 * rnd()], [-2 - 2 * rnd(), 6.5 + 1.5 * rnd()]];
  const tilt = tiltDeg === undefined ? (rnd() - 0.5) * 0.16 : tiltDeg * Math.PI / 180, slant = 0.04 * rnd();
  const ph = [rnd() * 6.28, rnd() * 6.28], amp = 0.18 + 0.18 * rnd();
  const u = w / Math.max(1, width);
  const toPad = (pts) => pts.map(([fx, fy], i) => {
    const wob = amp * Math.sin(i * 0.11 + ph[0]) + amp * 0.6 * Math.sin(i * 0.037 + ph[1]);   // slow hand wobble
    const jx = (rnd() - 0.5) * 0.08, jy = (rnd() - 0.5) * 0.08;                                 // a trace of tremor
    const sx = fx - (fy + wob) * slant, sy = fy + wob + jy;
    const rx = sx * Math.cos(tilt) - sy * Math.sin(tilt), ry = sx * Math.sin(tilt) + sy * Math.cos(tilt);
    return [x0 + (rx + jx) * u, y0 + ry * u * aspect];
  });
  const strokes = [...body.map((r) => catmullRom(r, 4)), [...catmullRom(run, 4), ...catmullRom(flourish, 10).slice(1)], ...dots.map((d) => catmullRom(d.length > 1 ? d : [d[0], [d[0][0] + 0.6, d[0][1] + 0.3]], 3))];
  const msgs = []; let at = 0; let first = true;
  for (const [k, st] of strokes.entries()) {
    const pts = penTimed(toPad(st), { avg: (k < strokes.length - dots.length ? 1.0 : 0.6) * speed * (0.85 + 0.35 * rnd()), lo: 0.3, hi: 2.6 });
    let lastW = -1;
    pts.forEach((p, i) => {
      const a = pts[Math.max(0, i - 2)], b = pts[Math.min(pts.length - 1, i + 2)];
      const dx = (b.x - a.x) * aspect, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
      const down = Math.max(0, dy / len);                                   // 1 straight down, 0 across or up
      const edge = Math.min(1, Math.min(i, pts.length - 1 - i) / Math.max(4, pts.length * 0.08));   // hairline entry and exit
      const wd = Math.max(0.25, Math.round(base * (thick[0] + (thick[1] - thick[0]) * Math.pow(down, 0.85)) * (0.5 + 0.5 * edge) * 100) / 100);   // the touch input clamps width to 0.25..3
      const m = { p: [[id, clamp01(p.x), clamp01(p.y), Math.round(p.dt)]] };
      if (first) { m.c = { ...(cfg ?? SIGNATURE_CFG), width: wd }; first = false; lastW = wd; }
      else if (Math.abs(wd - lastW) >= 0.03) { m.c = { width: wd }; lastW = wd; }
      msgs.push({ at: Math.round(at), m }); at += p.dt;
    });
    msgs.push({ at: Math.round(at), m: { p: [], u: [id] } }); at += 120 + 120 * rnd();
  }
  return msgs;
}
const SIGNATURE_CFG = { glow: 0.9, warp: 0.1, width: 0.4, fade: 1.4, color: 'Neon' };

/** Wall tag: slanted, faster, with an underline swoosh and two drips. */
export function tag(text, { x0 = 0.2, y0 = 0.45, w = 0.6, aspect = 16 / 9, cfg, rnd = Math.random, id = 1 } = {}) {
  const { runs, width } = layoutText(text, { joinGap: 6 });
  const strokes = place(runs, width, { x0, y0, w, aspect, slant: 0.35 });
  const yb = y0 + 12 * (w / width) * aspect, xa = x0 - 0.02, xb = x0 + w + 0.04;
  strokes.push([[xa, yb + 0.02], [x0 + w * 0.3, yb + 0.05], [x0 + w * 0.7, yb + 0.03], [xb, yb - 0.04], [xb - 0.03, yb - 0.06]]);
  for (const f of [0.25 + 0.2 * rnd(), 0.6 + 0.2 * rnd()]) { const x = x0 + w * f; strokes.push([[x, yb + 0.04], [x + 0.002, yb + 0.09], [x, yb + 0.12 + 0.04 * rnd()]]); }
  return toMessages(strokes, cfg ?? { glow: 2, warp: 0.25, width: 1.1, fade: 2.5, color: 'Fire' }, { avg: 1.9, penLiftMs: 50, id });
}

/** Heavy glow flash: a tight 120 ms dab at (x, y). */
export function glowFlash(x, y, { aspect = 16 / 9, cfg, r = 0.006, id = 3 } = {}) { const pts = [];
  for (let i = 0; i <= 8; i++) { const a = i / 8 * Math.PI * 1.5; pts.push([x + r * Math.cos(a) * (1 - i / 12), y + r * aspect * Math.sin(a) * (1 - i / 12)]); }
  const msgs = []; pts.forEach((p, i) => msgs.push({ at: i * 15, m: { p: [[id, clamp01(p[0]), clamp01(p[1]), 15]], ...(i === 0 ? { c: cfg ?? { glow: 3, warp: 0.1, width: 2.4, fade: 0.55, color: 'White' } } : {}) } }));
  msgs.push({ at: 9 * 15, m: { p: [], u: [id] } });
  return msgs;
}

/** Morph swirl: a smooth inward spiral, warp only (no glow), ~1 s. */
export function morphSwirl(cx, cy, { aspect = 16 / 9, turns = 1.25, r0 = 0.16, dir = 1, cfg, id = 2 } = {}) {
  const n = 60; const pts = [];
  for (let i = 0; i <= n; i++) { const f = i / n; const a = dir * f * turns * Math.PI * 2; const r = r0 * (1 - 0.7 * f); pts.push([cx + r * Math.cos(a), cy + (r / aspect) * Math.sin(a)]); }
  const msgs = []; pts.forEach((p, i) => msgs.push({ at: Math.round(i * 1000 / 60), m: { p: [[id, clamp01(p[0]), clamp01(p[1]), 17]], ...(i === 0 ? { c: cfg ?? { glow: 0, warp: 1.6, width: 1.5, fade: 1.6, color: 'Rainbow' } } : {}) } }));
  msgs.push({ at: Math.round((n + 1) * 1000 / 60), m: { p: [], u: [id] } });
  return msgs;
}

/** Good spots for flashes: rule-of-thirds intersections and the centre (symmetry folds mirror them into a pattern). */
export const FLASH_SPOTS = [[1 / 3, 1 / 3], [2 / 3, 1 / 3], [1 / 3, 2 / 3], [2 / 3, 2 / 3], [0.5, 0.5]];

// ---------------------------------------------------------------------------------------------------------------------
// Rhythm morph: only warp-morph touch, driven by the music, in the same morph cfg as the Waveform
// reference ("waveform-warp": warp 1.6, glow 0). One finger, one continuous stroke (two fingers down = twirl/pinch gesture
// in touchInput, so a second finger is never used): per bar the path is either
//  - zigzag: back-and-forth strokes whose direction changes exactly on the beat grid (quarter or 8th notes), amplitude
//    following the energy, or
//  - flow: a never-stopping chaotic swirl that follows a curl-noise field (divergence-free: the 2D curl of a smooth
//    sinusoid-sum potential, Bridson et al. "Curl-noise for procedural fluid flow", SIGGRAPH 2007), its speed and swirl
//    radius breathing with the beat, the bar and the energy.
// The pen stays down between bars: each bar continues from where the last one ended. Pure functions over a state object.
// ---------------------------------------------------------------------------------------------------------------------
const smoothstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const wrapPi = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/** A rhythm finger: position, heading, clock, and a seeded potential field. */
export function newRhythm({ rnd = Math.random, aspect = 16 / 9, x, y } = {}) {
  const terms = [];
  for (let i = 0; i < 4; i++) { const th = rnd() * Math.PI * 2, k = (1.1 + 1.2 * rnd()) * 2 * Math.PI; terms.push({ kx: Math.cos(th) * k, ky: Math.sin(th) * k, w: (rnd() - 0.5) * 1.6, ph: rnd() * 6.28, a: 1 / (1 + i * 0.5) }); }
  return { x: x ?? 0.3 + 0.4 * rnd(), y: y ?? 0.35 + 0.3 * rnd(), h: rnd() * 6.28, t: 0, down: false, terms, aspect, zdir: rnd() < 0.5 ? 1 : -1, bars: 0 };
}
/** Curl of the potential at (px, py) (aspect-corrected, already divided by the radius), time t: a divergence-free velocity. */
function curlAt(terms, px, py, t) {
  let vx = 0, vy = 0;
  for (const q of terms) { const c = Math.cos(q.kx * px + q.ky * py + q.w * t + q.ph) * q.a; vx += c * q.ky; vy -= c * q.kx; }
  return [vx, vy];
}
/**
 * One bar (or `bars`) of the rhythm finger. mode 'zigzag' | 'flow'; energy 0..1; bpm. Returns timed messages
 * ({ at: ms from the bar's downbeat, m }) and advances `st`. The first message of a stroke carries the morph cfg.
 */
export function rhythmBar(st, { mode = 'flow', energy = 0.5, bpm = 128, bars = 1, grid = 2, cfg, id = 2, hz = 60 } = {}) {
  const beatMs = 60000 / bpm, durMs = beatMs * 4 * bars, n = Math.round(durMs * hz / 1000); const A = st.aspect; const msgs = [];
  const e = Math.min(1, Math.max(0, energy));
  const push = (i, x, y) => {
    const m = { p: [[id, clamp01(x), clamp01(y), Math.round(1000 / hz)]] };
    if (!st.down) { m.c = cfg ?? { glow: 0, warp: 1.6, width: 1.5, fade: 1.6, color: 'Rainbow' }; st.down = true; }
    msgs.push({ at: Math.round(i * 1000 / hz), m });
  };
  if (mode === 'zigzag') {
    const segs = 4 * bars * grid, segMs = durMs / segs, amp = 0.05 + 0.13 * e;
    if (st.x > 0.62) st.zdir = -1; else if (st.x < 0.38) st.zdir = 1; else st.zdir = -st.zdir;
    const x0 = st.x, y0 = st.y, travel = Math.min(0.34, st.zdir > 0 ? 0.9 - x0 : x0 - 0.1) * st.zdir;
    const yc = Math.min(0.88 - amp, Math.max(0.12 + amp, y0)); const s0 = y0 > 0.5 ? -1 : 1;
    const V = [[x0, y0]]; for (let i = 1; i <= segs; i++) V.push([x0 + travel * i / segs, yc + s0 * (i % 2 ? 1 : -1) * amp * (i % grid === 0 ? 1 : 0.78)]);
    let end = V[0];
    for (let i = 0; i <= n; i++) {
      const tt = i * 1000 / hz, si = Math.min(segs - 1, Math.floor(tt / segMs)), f = Math.min(1, (tt - si * segMs) / segMs);
      const a = V[si], b = V[si + 1], ease = 0.5 - 0.5 * Math.cos(Math.PI * f);   // the turn lands on the grid line: velocity reverses there
      end = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * ease]; push(i, end[0], end[1]);
    }
    st.x = end[0]; st.y = end[1]; st.h = st.zdir > 0 ? 0 : Math.PI;
  } else {
    const dt = 1 / hz;
    for (let i = 0; i <= n; i++) {
      const beatPos = st.t * bpm / 60;
      const pulse = 0.5 + 0.5 * Math.cos(2 * Math.PI * beatPos);                          // 1 on the beat
      const speed = 0.9 * (0.45 + 1.1 * e) * (0.85 + 0.3 * pulse);                          // pad-heights per second
      const rs = 0.16 * (1.2 - 0.5 * e) * (1 + 0.2 * Math.sin(2 * Math.PI * beatPos / 8));   // swirl radius breathes over 2 bars
      let [vx, vy] = curlAt(st.terms, st.x * A / rs, st.y / rs, st.t);
      const vm = Math.hypot(vx, vy) || 1; vx /= vm; vy /= vm;
      // soft walls: steer back toward the middle near the edges
      const wallZone = Math.max(smoothstep(0.3, 0.1, Math.min(st.x, 1 - st.x)), smoothstep(0.3, 0.1, Math.min(st.y, 1 - st.y)));
      const cx = (0.5 - st.x) * A, cy = 0.5 - st.y, cm = Math.hypot(cx, cy) || 1; const wall = wallZone * 4;
      const tx = vx + wall * cx / cm, ty = vy + wall * cy / cm;
      const maxTurn = 7 * (0.6 + e) * (1 + 3 * wallZone) * dt;   // turns harder near an edge, and slows a little
      st.h += Math.max(-maxTurn, Math.min(maxTurn, wrapPi(Math.atan2(ty, tx) - st.h)));
      const sp = speed * (1 - 0.4 * wallZone);
      st.x += Math.cos(st.h) * sp * dt / A; st.y += Math.sin(st.h) * sp * dt; st.t += dt;
      push(i, st.x, st.y);
    }
  }
  st.t += mode === 'zigzag' ? durMs / 1000 : 0; st.bars += bars;
  return msgs;
}
