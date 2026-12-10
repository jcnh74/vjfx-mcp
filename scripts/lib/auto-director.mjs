// Auto director: the pure, testable half of scripts/auto-director.mjs. It turns the analyser's live beat clock
// (AudioAnalyzer.state: bar, bpm, bass, level) into phrase-aligned show changes, sent through the OSC control API
// (the app's OSC control API: the same apply path the phone Remote and MIDI use) and remote touch messages (the Remote's touch path).
// No I/O here: encodeOsc builds packets, SectionTracker reads energy per bar, Director decides what to do on each bar.
// Original MIT-licensed work for VJFX.

/** OSC 1.0 message (the VJFX app's OSC decoder is the receiver): padded strings, big-endian int32 / float32. */
export function encodeOsc(address, args = []) {
  const str = (s) => { const b = Buffer.from(String(s) + '\0', 'utf8'); const pad = (4 - (b.length % 4)) % 4; return Buffer.concat([b, Buffer.alloc(pad)]); };
  let tags = ','; const parts = [];
  for (const a of args) {
    if (typeof a === 'string') { tags += 's'; parts.push(str(a)); }
    else if (Number.isInteger(a)) { tags += 'i'; const b = Buffer.alloc(4); b.writeInt32BE(a); parts.push(b); }
    else if (typeof a === 'number') { tags += 'f'; const b = Buffer.alloc(4); b.writeFloatBE(a); parts.push(b); }
    else if (a === true) tags += 'T'; else if (a === false) tags += 'F';
    else throw new Error('osc: unsupported arg ' + typeof a);
  }
  return Buffer.concat([str(address), str(tags), ...parts]);
}

/** Small deterministic RNG (mulberry32) so a director run is reproducible from its seed. */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/**
 * Per-bar energy from analyser samples. A bar closes when the analyser's bar counter moves on.
 * Sections: 'drop' when a bar's energy jumps >= dropRatio over the previous 4 bars after a quieter stretch
 * (the build / breakdown), 'break' when energy falls under breakRatio of the running loud level, else 'groove'.
 */
export class SectionTracker {
  constructor({ dropRatio = 1.45, breakRatio = 0.55, quietRatio = 0.75, earlySamples = 5 } = {}) {
    Object.assign(this, { dropRatio, breakRatio, quietRatio, earlySamples });
    this.early = false;
    this.bar = null; this.acc = 0; this.n = 0; this.bars = []; this.loud = 0; this.lastDrop = -Infinity;
  }
  /** One analyser sample. Returns a closed-bar report, an early drop report (a quarter bar into the drop bar), or null. */
  feed({ t, bar, bass = 0, level = 0, kick = 0 }) {
    const e = 0.6 * bass + 0.3 * level + 0.1 * kick;
    if (this.bar === null) this.bar = bar;
    if (bar !== this.bar && this.n > 0) {
      const energy = this.acc / this.n;
      const prevMean = this.prevMean();
      this.loud = Math.max(this.loud * 0.995, energy);
      let section = 'groove';
      if (this.early) section = 'drop';
      else if (this.isDrop(energy, prevMean)) { section = 'drop'; this.lastDrop = this.bars.length; }
      else if (this.loud > 0 && energy < this.breakRatio * this.loud) section = 'break';
      const rep = { t, bar: this.bar, index: this.bars.length, energy, prevMean, section, ...(this.early ? { reported: true } : {}) };
      this.bars.push(rep);
      this.bar = bar; this.acc = e; this.n = 1; this.early = false;
      return rep;
    }
    this.acc += e; this.n++;
    // a drop hits on its downbeat: report it once a quarter of the bar shows it, not when the bar closes
    if (!this.early && this.n === this.earlySamples && this.isDrop(this.acc / this.n, this.prevMean())) {
      this.early = true; this.lastDrop = this.bars.length;
      return { t, bar, index: this.bars.length, energy: this.acc / this.n, prevMean: this.prevMean(), section: 'drop', early: true };
    }
    return null;
  }
  prevMean() { const prev = this.bars.slice(-4).map((b) => b.energy); return prev.length ? prev.reduce((s, x) => s + x, 0) / prev.length : 0; }
  isDrop(energy, prevMean) {
    return this.bars.length >= 2 && energy >= this.dropRatio * Math.max(1e-4, prevMean) && prevMean < this.quietRatio * this.loud && energy > 0.02
      && this.bars.length - this.lastDrop >= 8;   // one drop per section: the bars after it are the drop itself
  }
}

/**
 * The director's whole configuration as data (style rules, gesture library, pacing), so a caller (the runner today,
 * an MCP service next) can pass its own. Pacing rules:
 *  - minDwell: a mode holds at least one full musical section (16 bars). After that it changes only where the music
 *    does: on a section boundary (every `section` bars) once the energy has moved by energyShift (the last 8 bars vs the
 *    8 before), on a drop that has earned it (dropMinDwell), or at maxDwell. A breakdown seen at any bar once the
 *    dwell is met arms the scene to hold for its drop.
 *    Inside a mode, the variety comes from presets and effects (presetEvery), not mode hops.
 *  - symIntro: a scene with a Symmetry fold is first shown whole and unmirrored for symIntro bars, then the fold layers on.
 *  - strokes: while a pen stroke (signature, tag) is on screen the director holds every cue (scene, preset, fold);
 *    a stroke never starts within strokeGuard bars of a section boundary, and a mode change clears the touch layer.
 */
export const DEFAULT_CONFIG = {
  // touch (morph, the Waveform warp, flashes) only runs while Symmetry is on. Nothing during a mode's
  // unmirrored intro, and nothing in a scene that has no `sym` (Stargate): those stretches are the scene plus the bloom envelope.
  touch: { requiresSymmetry: true },
  pacing: { phrase: 8, section: 16, minDwell: 16, maxDwell: 48, dropMinDwell: 16, energyShift: 1.3, symIntro: 8, presetEvery: 8, strokeGuard: 4 },
  // scenes in show order; heroes take the drops. style -> styles[...]; bloom -> bloom[...]; sym = fold after symIntro.
  scenes: [
    // Five-slot presets: slots 3-4 of every mode carry their own Mirror / Kaleidoscope, which would
    // fold the picture behind the director's back (symIntro, the Symmetry-only morph rule). So every scene walks an explicit
    // playlist of unfolded presets: the order /vjfx/preset/next walked before the reorder, so the approved takes keep their looks.
    { mode: 'Waveform', presets: ['Pulsar Ridgeline', 'Polar Ridgeline', 'Dusk Ridgeline', 'Event Horizon', 'Solar Halo', 'P31 Oscilloscope'], style: 'waveform-warp', bloom: 'medium', sym: 'Mirror X' },
    // Night Drive walks a preset playlist ('Miami Night', 'Pacific Coast' = the beach look, 'Vice Sunset' = the sunset look).
    // Its style is the shelved signature (styles.signature.enabled = false), which falls back to the rhythm morph.
    { mode: 'Night Drive', presets: ['Miami Night', 'Pacific Coast', 'Vice Sunset'], style: 'signature', bloom: 'nightDrive' },   // no mirror; Night Drive is the scene plus the bloom envelope, no touch; own bloomEnv profile (raised bloom)
    { mode: 'Stargate', presets: ['Kubrick 1968', 'Hyperdrive', 'Jupiter Drift', 'Dot Tunnel', 'Infrared Slit', 'Solar Flares'], style: 'heavy', bloom: 'stargate' },   // its build peaks went near white / pastel with the shared profile -> own bloomEnv profile
    { mode: 'FM Contours', presets: ['Skull Relic', 'Skull Spectrum', 'Violet Ascent', 'Spectrum Smear', 'Amber Rings', 'Scan Beam Profile', 'Cyan Veil', 'Dreams of Decay'], style: 'rhythm', bloom: 'soft', sym: 'Mirror X' },
    { mode: 'Fabric', presets: ['Silk Parade', 'Jewel Satin', 'Sunset Drift', 'Pearl Velvet', 'Lustre Silk'], style: 'rhythm', bloom: 'soft', sym: 'Mirror X' },
    { mode: 'Wormhole', hero: true, presets: ['Jungle Bend', 'Powder Corners', 'Descent Drift', 'Temple Rush', 'Soft Orbit'], style: 'heavy', bloom: 'heavy', sym: 'Kaleidoscope' },
    { mode: 'Inferno', hero: true, presets: ['Wall of Fire', 'Pyro Pillar', 'Firestorm', 'Ring of Fire', 'Napalm Wall', 'Plasma Nova'], style: 'heavy', bloom: 'heavy', sym: 'Mirror X' },
  ],
  // Bloom envelope (blooms build with intensity). One envelope e in 0..1 follows the music's
  // energy (the same analysis that finds the sections): it climbs through a build (a breakdown) over buildBars up to buildTo,
  // jumps on the drop (to dropFloor..1, by how hard it hits: energy / the 8 bars before, dropRatio maps 1.4x..1.8x to 0..1) and holds it holdBars, then eases back toward groove * energy^1.2. Attack and release are one-pole
  // time constants in bars, so it moves smoothly over bars, never per frame. e maps onto the mode's own tuned bloom:
  // strength = base * (profile.base .. profile.peak) + profile.add * e, capped at cap; threshold = base - thrDrop * e, never
  // under thrFloor; kick bloom from kick[0] to kick[1]. cap and thrFloor keep the frame from blowing out to white.
  bloomEnv: {
    attackBars: 1.5, releaseBars: 4, buildBars: 4, buildTo: 0.7, holdBars: 1.5, groove: 0.3, dropFloor: 0.8, dropRatio: [1.4, 1.8], cap: 0.36, thrDrop: 0.3, thrFloor: 0.95, kick: [0.2, 0.9], applyHz: 8,
    profiles: { soft: { base: 1, peak: 1.6, add: 0.12 }, medium: { base: 1, peak: 1.9, add: 0.08 }, heavy: { base: 1, peak: 1.5, add: 0.12 },
      // Only Night Drive uses this profile: base lifted 1.6x, peak 2.8x the mode's tuning plus 0.3,
      // cap 0.55 (headlights and road stay readable, no white-out), threshold floor 0.85 so the lifted bloom is visible.
      nightDrive: { base: 1.6, peak: 2.8, add: 0.3, cap: 0.55, thrFloor: 0.85 },
      // Stargate: its build peaks (strength 0.32-0.34, threshold down to 0.95) went near white and pastel.
      // Same curve as heavy, but capped at 0.28 and with the threshold never under 1.05, so the peaks keep their colour.
      stargate: { base: 1, peak: 1.5, add: 0.12, cap: 0.28, thrFloor: 1.05 } },
  },
  // per-bar touch rules; `bar` = bar of the scene (since). No straight drags anywhere.
  styles: {
    // the word comes from the Night Drive preset live at stroke time (real preset names in modeControls.ts). There is no preset
    // literally called "beach" or "sunset": the closest are Pacific Coast / Blue Hour (Beach scenery) and Vice Sunset / Ridge Run (Sunset stage).
    signature: { gesture: 'signature', enabled: false, fallback: 'rhythm', every: 8, at: 2, defaultWord: 'Miami', wordByPreset: { 'Miami Night': 'Miami', 'Pacific Coast': 'Cali', 'Blue Hour': 'Cali', 'Vice Sunset': 'Mojave', 'Ridge Run': 'Mojave' } },
    // beat glow flashes (own gesture, separate from the write-on code) + warp swirls; tags are shelved (tagEvery 0)
    heavy: { gesture: 'glow', beats: [0, 2], dropBeats: [0, 1, 2, 3], dropBars: 8, morphEvery: 4, morphAt: 2, tagEvery: 0, tagAt: 10, tags: ['VJFX', 'Vjfx'] },
    // the Waveform reference (the locked reference gesture): a 1 s inward warp swirl at beat 0 of every
    // 2nd bar, random centre in the middle box, random direction. gestures['waveform-warp'] holds its exact numbers.
    'waveform-warp': { gesture: 'waveform-warp', every: 2 },
    // morph only, driven by the music, in the same warp cfg: zigzag strokes on the beat grid every `zigzagEvery` bars (when the
    // energy is up) and a never-stopping curl-noise swirl in between; one finger, never lifted within a scene
    rhythm: { gesture: 'rhythm', zigzagEvery: 4, zigzagAt: 2, zigzagMinEnergy: 0.3, grid: 2 },
  },
  // gesture library: pen-strokes.mjs builders and their Remote touch cfg (width, glow, warp, fade, color)
  gestures: {
    // off to one side (left or right third), baseline tilted 8-15 deg away from the vehicle's front
    // (the end nearest the road drops), thinner and less glowy, gone in ~1.4 s. fingers: signature 7, tag 8, glow 3, morph 2.
    signature: { cfg: { glow: 0.9, warp: 0.1, width: 0.4, fade: 1.4, color: 'Neon' }, thick: [0.65, 1.8], w: 0.22, speed: 1.5, id: 7, sides: ['left', 'right'], xLeft: [0.1, 0.13], xRight: [0.67, 0.71], y: [0.5, 0.62], tiltDeg: [8, 15] },
    tag: { cfg: { glow: 1.6, warp: 0.25, width: 0.8, fade: 2.0, color: 'Fire' }, id: 8 },
    glow: { cfg: { glow: 1.6, warp: 0.1, width: 0.5, fade: 0.3, color: 'Neon' }, id: 3, spots: [[1 / 3, 1 / 3], [2 / 3, 1 / 3], [1 / 3, 2 / 3], [2 / 3, 2 / 3], [0.5, 0.5]] },
    // THE REFERENCE MORPH. What the Waveform scene played in the early takes (timeline: gesture "morph",
    // 62 points, 1.02 s, cfg below): morphSwirl, an inward spiral of `turns` turns from radius r0 shrinking by `shrink`,
    // sampled at 60 Hz, finger id 2, centre in `box`, direction random, glow 0 / warp 1.6 (warp only, no glow), Rainbow,
    // width 1.5, fade 1.6. Waveform keeps it exactly; the zigzag and flow morphs elsewhere reuse its cfg (and finger id).
    // the rhythm morph (zigzag + curl-noise flow) borrows the reference's cfg and finger id, and keeps the pen down within a scene
    rhythm: { cfgFrom: 'waveform-warp', id: 2, grid: 2 },
    'waveform-warp': { cfg: { glow: 0, warp: 1.6, width: 1.5, fade: 1.6, color: 'Rainbow' }, id: 2, turns: 1.25, r0: 0.16, shrink: 0.7, hz: 60, box: [0.3, 0.7], beat: 0 },
  },
};
export const SHOWCASE = DEFAULT_CONFIG.scenes;

/** Touch plan for one bar of a scene: [{ style, gesture, beat, ...args }] (the runner builds the strokes). */
export function touchPlan(scene, since, { r, config = DEFAULT_CONFIG, preset = null, tagI = 0, afterDrop = false, nearBoundary = false, energy = 0.5 } = {}) {
  let st = config.styles[scene?.style ?? 'waveform-warp'] ?? config.styles['waveform-warp']; const out = [];
  if (st.enabled === false) st = config.styles[st.fallback ?? 'rhythm'];   // a shelved style hands over to its fallback
  const W = config.gestures['waveform-warp']; const [b0, b1] = W.box;
  const spots = config.gestures.glow.spots; const spot = () => spots[Math.floor(r() * spots.length)];
  const swirl = (beat) => ({ gesture: 'waveform-warp', beat, x: b0 + (b1 - b0) * r(), y: b0 + (b1 - b0) * r(), dir: r() < 0.5 ? -1 : 1 });
  if (st.gesture === 'signature') {
    if (since % st.every === st.at && !nearBoundary) {
      const g = config.gestures.signature; const side = g.sides[Math.floor(r() * g.sides.length)]; const [a0, a1] = side === 'left' ? g.xLeft : g.xRight;
      const deg = g.tiltDeg[0] + (g.tiltDeg[1] - g.tiltDeg[0]) * r();
      out.push({ gesture: 'signature', beat: 0, text: st.wordByPreset[preset] ?? st.defaultWord, preset, side, x0: a0 + (a1 - a0) * r(), y0: g.y[0] + (g.y[1] - g.y[0]) * r(), tiltDeg: side === 'left' ? deg : -deg });
    }
  } else if (st.gesture === 'glow') {
    if (st.tagEvery && since % st.tagEvery === st.tagAt && !nearBoundary && !afterDrop) { out.push({ gesture: 'tag', beat: 0, text: st.tags[tagI % st.tags.length], x0: 0.18 + 0.1 * r(), y0: 0.4 + 0.1 * r() }); return out; }
    const morphBar = since % st.morphEvery === st.morphAt && !afterDrop;   // a 1 s swirl after the downbeat flash
    for (const beat of afterDrop ? st.dropBeats : morphBar ? [0] : st.beats) { const [x, y] = spot(); out.push({ gesture: 'glow', beat, x, y }); }
    if (morphBar) out.push(swirl(0.5));
  } else if (st.gesture === 'rhythm') {
    const zig = since % st.zigzagEvery === st.zigzagAt && energy >= st.zigzagMinEnergy;
    out.push({ gesture: 'rhythm', beat: 0, mode: zig ? 'zigzag' : 'flow', energy: +energy.toFixed(3), grid: st.grid });
  } else if (since % st.every === 0) out.push(swirl(0));
  return out;
}

/**
 * Bloom envelope: pure, stepped by the runner every poll with the elapsed bars. See DEFAULT_CONFIG.bloomEnv.
 * in = { rel: energy / running loud (0..1), section: 'groove' | 'break' | 'drop', sinceDrop: bars since the last drop }
 */
export class BloomEnvelope {
  constructor(cfg = DEFAULT_CONFIG.bloomEnv) { this.cfg = cfg; this.reset(); }
  reset() { this.e = 0; this.build = 0; }
  /** how hard a drop hits, 0..1, from its energy over the bars before it (no look-ahead) */
  dropPower(ratio) { const [a, b] = this.cfg.dropRatio; return Math.min(1, Math.max(0, (ratio - a) / (b - a))); }
  step(dtBars, { rel = 0, section = 'groove', sinceDrop = Infinity, dropPower = 1 } = {}) {
    const c = this.cfg;
    if (section === 'break') this.build += dtBars; else this.build = Math.max(0, this.build - 2 * dtBars);
    let target;
    if (sinceDrop <= c.holdBars) target = c.dropFloor + (1 - c.dropFloor) * dropPower;
    else if (section === 'break' || this.build > 0) target = c.buildTo * Math.min(1, this.build / c.buildBars);
    else target = c.groove * Math.pow(Math.min(1, Math.max(0, rel)), 1.2);
    if (this.build > 0 && target < this.e) target = this.e;   // a build never dips: it holds, then climbs
    const tau = target > this.e ? c.attackBars : c.releaseBars;
    this.e += (target - this.e) * (1 - Math.exp(-dtBars / tau));
    return this.e;
  }
  /** The mode's tuned bloom ({ s, t }) lifted by e under a profile name; always capped, never under the threshold floor. */
  values(base, profileName, e = this.e) {
    const c = this.cfg, p = c.profiles[profileName] ?? c.profiles.medium;
    return {
      bloomStrength: +Math.min(p.cap ?? c.cap, base.s * (p.base + (p.peak - p.base) * e) + p.add * e).toFixed(4),
      bloomThreshold2: +Math.max(p.thrFloor ?? c.thrFloor, base.t - c.thrDrop * e).toFixed(4),
      kickBloomAmount: +(c.kick[0] + (c.kick[1] - c.kick[0]) * e).toFixed(3),
    };
  }
}

/**
 * Bar-by-bar decisions under the pacing rules in DEFAULT_CONFIG. Holds follow one pattern (hold-while-busy, as for a
 * build armed for its drop): while a build is armed or a pen stroke is live, scene cues wait.
 */
export class Director {
  constructor({ config = DEFAULT_CONFIG, seed = 7, totalBars = Infinity, showcase } = {}) {
    this.config = showcase ? { ...config, scenes: showcase } : config; this.p = this.config.pacing; this.totalBars = totalBars;
    this.showcase = this.config.scenes; this.queue = this.showcase.filter((s) => !s.hero); this.heroes = this.showcase.filter((s) => s.hero);
    this.r = rng(seed); this.since = 0; this.shown = new Set(); this.heroI = 0; this.tagI = 0; this.livePreset = null; this.presetI = 0;
    this.dropAt = -99; this.peakE = 1e-4; this.energyRel = 0.5; this.started = false; this.strokeUntil = -1; this.folded = false; this.armed = false; this.sceneE = [];
  }
  /** The runner reports a live pen stroke: cues hold until bar `bar` (exclusive). */
  holdForStroke(bar) { this.strokeUntil = Math.max(this.strokeUntil, bar); }
  strokeLive(bar) { return bar < this.strokeUntil; }
  enter(s, why, actions) {
    actions.push({ kind: 'mode', mode: s.mode, why });
    actions.push({ kind: 'touch-clear', why: 'new scene starts with a clean touch layer' });
    this.livePreset = null; this.presetI = 0;
    const first = s.presets?.[0] ?? s.preset;
    if (first) { actions.push({ kind: 'preset', name: first, why: 'scene look' }); this.livePreset = first; }
    if (this.folded) { actions.push({ kind: 'param', key: 'symType', value: 'Off', why: 'shown whole first (unmirrored intro)' }); this.folded = false; }
    if (s.bloom) actions.push({ kind: 'bloom', profile: s.bloom, why: `bloom envelope base captured (${s.bloom})` });
    this.shown.add(s.mode); this.since = 0; this.sinceOffset = 0; this.current = s; this.armed = false; this.strokeUntil = -1; this.sceneE = []; this.armSpent = false;
  }
  nextScene() {
    const left = this.queue.filter((s) => !this.shown.has(s.mode));
    if (left.length) return left[0];
    const all = this.queue; return all[(all.indexOf(this.current) + 1 + all.length) % all.length] ?? all[0];
  }
  /** The next hero that is not already on stage (a drop must look like a change, not a restart of the same scene). */
  nextHero() {
    for (let k = 0; k < this.heroes.length; k++) { const h = this.heroes[(this.heroI + k) % this.heroes.length]; if (h.mode !== this.current?.mode) { this.heroI += k + 1; return h; } }
    return this.heroes[this.heroI++ % this.heroes.length];
  }
  /** One closed bar from SectionTracker; returns the actions to send now. */
  onBar(rep) {
    const a = []; const p = this.p;
    if (Number.isFinite(rep.energy)) { this.peakE = Math.max(this.peakE * 0.985, rep.energy); this.energyRel = Math.min(1, rep.energy / this.peakE); }
    if (!this.started) { this.started = true; this.enter(this.queue[0], 'opening scene', a); this.since = 1; this.sinceOffset = 1; return a; }   // on stage since bar 0
    if (rep.early) { this.earlyIndex = rep.index; return this.drop(rep, a); }   // a drop downbeat, a quarter bar in
    if (rep.index !== this.earlyIndex) this.since++;   // the closing report of the early drop's own bar is not a new bar
    const bar = rep.index + 1;
    if (rep.section === 'drop' && !rep.reported) { this.drop(rep, a); if (a.length) return a; }   // a drop only the closed bar showed: one bar late
    const onSection = bar % p.section === 0;
    const busy = this.strokeLive(bar);
    if (Number.isFinite(rep.energy)) this.sceneE.push(rep.energy);
    // a breakdown arms a hold for its drop; with no drop inside a section the hold expires, and only a new breakdown
    // (after a non-break bar) can arm it again
    if (rep.section !== 'break') this.armSpent = false;
    if (rep.section === 'break' && !this.armed && !this.armSpent && this.since >= p.minDwell && this.since < p.maxDwell) { this.armed = true; this.armedAt = this.since; }
    if (this.armed && this.since - this.armedAt >= p.section) { this.armed = false; this.armSpent = true; }
    const holdArmed = this.armed && this.since < p.maxDwell + p.section;
    const mean = (xs) => xs.reduce((x, y) => x + y, 0) / Math.max(1, xs.length);
    const e0 = mean(this.sceneE.slice(-16, -8)), e1 = mean(this.sceneE.slice(-8));   // this section vs the one before
    const shifted = this.sceneE.length >= 12 && (e1 > e0 * p.energyShift || e1 * p.energyShift < e0);   // the music has moved on
    if (!busy && !holdArmed && ((onSection && this.since >= p.minDwell && shifted) || (this.since >= p.maxDwell && bar % p.phrase === 0))) {
      this.enter(this.nextScene(), `section boundary, bar ${bar} (${this.since} bars in scene${shifted ? `, energy x${(e1 / Math.max(1e-6, e0)).toFixed(2)}` : ', max dwell'})`, a);
    } else if (!busy) {
      if (this.current?.sym && !this.folded && this.since - this.sinceOffset >= p.symIntro) { a.push({ kind: 'param', key: 'symType', value: this.current.sym, why: `symmetry layered on after ${p.symIntro} unmirrored bars` }); this.folded = true; }
      else if (this.since % p.presetEvery === 0 && this.since > 0) this.stepPreset(a, `${this.since} bars into the scene (variety inside the mode)`);
    }
    a.push(...this.touches(bar));
    return a;
  }
  /** At a drop: cut to the next hero if this scene has held a full section (or a breakdown armed it); otherwise the
   *  drop is an effect inside the mode (drop impact and the next preset), not a mode hop. A live stroke is cancelled. */
  drop(rep, a) {
    const bar = rep.index + 1;
    const cut = this.armed || this.since >= this.p.dropMinDwell;
    if (this.strokeLive(bar)) { a.push({ kind: 'touch-clear', why: 'drop: the stroke gives way' }); this.strokeUntil = -1; }
    if (cut) this.enter(this.nextHero(), `drop at bar ${bar} (energy x${(rep.energy / Math.max(1e-4, rep.prevMean)).toFixed(2)})`, a);
    else this.stepPreset(a, `drop at bar ${bar} inside the mode (${this.since} bars in, under the ${this.p.dropMinDwell}-bar dwell)`);
    a.push({ kind: 'action', name: 'drop-impact', why: 'drop' });
    this.dropAt = bar; a.push(...this.touches(bar));
    return a;
  }
  /** A look change inside the mode: the scene's own preset playlist if it has one (so the director always knows the live
   *  preset), else the mode's next preset. */
  stepPreset(a, why) {
    const list = this.current?.presets;
    if (list?.length) { this.presetI = (this.presetI + 1) % list.length; this.livePreset = list[this.presetI]; a.push({ kind: 'preset', name: this.livePreset, why }); }
    else a.push({ kind: 'preset-next', why });
    this.keepFold(a);
  }
  /** The director owns the Symmetry fold (symIntro layers it on, enter() takes it off): a preset is a full snapshot and the
   *  scene playlists are unfolded presets (symType Off), so a step would drop the fold while touch, gated on the fold
   *  (touch.requiresSymmetry), keeps going. Same pattern as enter(): after its preset the director sends its own fold
   *  state explicitly. The app hands an OSC-set key over from the preset morph (presetMorph.ts releaseMorphKeys), so the
   *  fold holds through the morph. Scenes with no `sym` (Night Drive, Stargate) are never folded, so nothing is sent. */
  keepFold(a) {
    if (this.folded && this.current?.sym) a.push({ kind: 'param', key: 'symType', value: this.current.sym, why: 'keep the fold through the preset step (presets carry symType Off)' });
  }
  /** This bar's touches (touchPlan); signature words and tags rotate. */
  touches(bar) {
    if (this.config.touch?.requiresSymmetry && !this.folded) return [];   // no fold on screen, no touch
    const toBoundary = this.p.section - (bar % this.p.section);
    const plan = touchPlan(this.current, this.since, { r: this.r, config: this.config, preset: this.livePreset, tagI: this.tagI, energy: this.energyRel, afterDrop: !!this.current?.hero && bar - this.dropAt < (this.config.styles.heavy.dropBars ?? 8) && this.dropAt > 0, nearBoundary: toBoundary <= this.p.strokeGuard && this.since + toBoundary >= this.p.minDwell });
    for (const t of plan) { if (t.gesture === 'tag') this.tagI++; }
    return plan.length ? [{ kind: 'touch', plan }] : [];
  }
  /** Scenes not shown yet (with long dwells a 3-minute song shows only some of them; order is priority). */
  missing() { return this.showcase.filter((s) => !this.shown.has(s.mode)); }
}

/** OSC packets for one action (touch is sent through the Remote touch path, not OSC). */
export function oscFor(action) {
  switch (action.kind) {
    // Several studio scenes enter with Audio React off (main.ts physDefaults: "no audio coupling"); a music show keeps it on.
    case 'mode': return [encodeOsc('/vjfx/mode', [action.mode]), ...(action.react === false ? [] : [encodeOsc('/vjfx/param/audioReactive', [true])])];
    case 'preset': return [encodeOsc('/vjfx/preset', [action.name])];
    case 'preset-next': return [encodeOsc('/vjfx/preset/next', [1])];
    case 'action': return [encodeOsc(`/vjfx/action/${action.name}`, [1])];
    case 'param': return [encodeOsc(`/vjfx/param/${action.key}`, [action.value])];
    // bloom: the runner fills `values` from the live mode tuning ({ bloomStrength, bloomThreshold2, kickBloomAmount })
    case 'bloom': return Object.entries(action.values ?? {}).map(([k, v]) => encodeOsc(`/vjfx/param/${k}`, [v]));
    default: return [];
  }
}
