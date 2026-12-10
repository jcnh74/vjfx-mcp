// MCP "recipes": short, original, actionable guidance the vjfx-mcp server exposes as resources
// (vjfx://recipes/<id>) so a user's AI (Claude, ChatGPT, Grok Bot, Cursor...) builds modes at the standard of the
// Premium built-ins: Stargate v2, Wormhole, Inferno v2, Night Drive, FM Contours, Record Set.
//
// Pattern followed: mcpGuide.ts (guide text and snippet constants live next to the code; numbers are interpolated from
// limits.ts / mcpQuality.ts so the prose cannot drift from the enforcement; tests lint every snippet).
//
// Important: a user mode is Tier 1: ONE fragment shader `render(uv)`, the SDK uniforms, optional ONE feedback buffer
// (uPrevFrame) and render.resolutionScale. The built-in premium modes also use baked textures, several passes, CPU-side
// state and per-pass resolutions that user modes cannot reach. Every recipe therefore states the Tier 1 version of the trick.
//
// MAINTAINERS: lessons from new modes are added HERE (one recipe per topic, or a new section in the closest one).
// Original MIT-licensed work for VJFX. Snippets are original, not taken from Shadertoy or any third-party shader.
import { MODE_LIMITS } from './limits';
import { BLEED, BUDGET, FINDING_CATALOG, STATIC_PERF } from './mcpQuality';

export type Recipe = { id: string; title: string; summary: string; markdown: string };

const pct = (v: number) => `${Math.round(v * 100)}%`;

const INDEX = `# VJFX premium-mode recipes

Read the recipe that matches your brief BEFORE you write the shader, and run **check_mode_quality** before you call a mode done.

| Recipe | Read it when |
|---|---|
| \`vjfx://recipes/full-bleed\` | always: the picture must fill the frame edge to edge at every aspect ratio |
| \`vjfx://recipes/performance-budget\` | always: 60 fps on the Balanced tier, cheap glow, blur and noise |
| \`vjfx://recipes/audio-reactivity\` | always: smoothing, transients and a believable idle (silent) look |
| \`vjfx://recipes/colour-and-halation\` | glow, bloom, film look, anything bright |
| \`vjfx://recipes/fire-light-flares\` | fire, embers, sparks, light trails, flares, lens-like glow |
| \`vjfx://recipes/seamless-wrapping\` | angular patterns, tunnels, tiling, mirrored or looping layers |
| \`vjfx://recipes/preset-design\` | before you write \`presets\` |
| \`vjfx://recipes/asset-licensing\` | before you use ANY reference, code, texture, model or palette you did not make |
| \`vjfx://recipes/quality-gates\` | when review_mode or check_mode_quality reports a finding |

Worked example that uses most of them: \`vjfx://examples/example-full-bleed-corridor\`.

## What is different in a user mode
The premium built-in modes lean on machinery a Tier 1 user mode does not have. Translate the trick, do not copy it:

| Built-in mode trick | In a Tier 1 mode |
|---|---|
| baked noise texture (one fetch instead of eight hashes) | procedural value noise from a hash, 2-4 octaves, skip octaves finer than a pixel |
| half / quarter-resolution blur and glow passes | analytic falloffs (\`k/(d*d+eps)\`, \`exp(-d*s)\`) plus \`render.resolutionScale\` for the whole frame |
| CPU-integrated sparks and particles | a fixed number (<= 16) of analytic particles per pixel, or hashed cells |
| per-frame colour ramps from the CPU | compute the ramp in the shader from one temperature / hue value |
| extra control sections (Look, Color, Camera...) | not available: controls live ONLY in Mode and Dynamics (${MODE_LIMITS.dynamicsKeys} Dynamics keys, ${MODE_LIMITS.controls} controls) |
| raw waveform / spectrum texture | not available in SDK 1.0: you get the band envelopes (\`uKick uBass uMid uHigh uSub uSnare uHat uLevel uEnergy uOnset\`) and \`uBeatPhase\` |

Everything runs through the same loop as before: scaffold_mode, write_mode_files, validate_mode, **review_mode**, preview_mode, **check_mode_quality**, revise.
`;

const FULL_BLEED = `# Full bleed at every aspect ratio

**Rule (non-negotiable):** every pixel of the frame is picture. No letterbox or pillarbox bars, no borders, no frame-like vignettes, at 16:9, 9:16 (Instagram / Shorts takes), 1:1 or 21:9. A recorded take is rendered fresh at its own size (4K 16:9 or 9:16), so the shader must not assume the window shape.

## What went wrong, and what shipped instead
Stargate v2 first shipped a Letterbox control and shader bars in every preset. They were removed from the shader, the controls and the presets, and a test now samples the edges of the frame. Do not add a "cinema bars" or "vignette" control to a user mode; ask for depth fog or a lens-like glow instead.

## Cover-normalised space
Make the SHORT side span -0.5..0.5 and let the long side extend. Anything that is defined for all p (tunnels, fields, noise, polar patterns) then fills any shape:

\`\`\`glsl
// Fills 16:9, 9:16, 1:1 and 21:9 alike: nothing is cut off, nothing is letterboxed.
vec2 fbCover(vec2 uv) { return (uv - 0.5) * vec2(uAspect, 1.0) / min(uAspect, 1.0); }
float fbPixel() { return 1.0 / min(uResolution.x, uResolution.y); }   // one pixel in cover units: line widths, AA, noise LOD
\`\`\`

- Never hard-code 16/9 (\`1.777\`, \`min(uAspect, 1.78)\`). Use \`uAspect\` and \`uResolution\`.
- Never return black for \`abs(p.y) > k\`, never multiply the result by \`step(abs(p.y), k)\`.
- A radial or tunnel pattern must be defined out to the corners: the corner radius is \`0.5 * sqrt(uAspect * uAspect + 1.0)\` in height units. Do not let the design end at \`r = 0.5\`.
- Depth falloff belongs INSIDE the scene (far = darker towards the vanishing point). Keep the outer ring of the frame above ~${pct(BLEED.vignetteRatio)} of the centre brightness. check_mode_quality warns below that.
- An edge that is dark because the scene is dark (a night sky) still reads as a band if it is flat and ends in a hard cut: extend a gradient, stars or haze into it.
- Check the 9:16 frame as carefully as 16:9. A mode designed at 16:9 that "crops" to 9:16 loses its focal point; keep the focal point near the centre third.

## Checklist
- [ ] \`p\` comes from \`fbCover\` (or an equivalent), no constants for aspect.
- [ ] No \`return vec4(0.0)\` branch on a coordinate; no mask multiplied at the end.
- [ ] No vignette code or control; fall-off is depth fog.
- [ ] check_mode_quality: 16:9 and 9:16 (add \`1:1\` or \`21:9\` if the brief mentions them) report no \`fullbleed.*\` findings.
`;

const PERF = `# Performance budget: 60 fps and cheap glow

**Target:** median >= ${BUDGET.holdFps} fps with the slowest 5% of frames under ${BUDGET.p95FrameMs} ms (no missed refreshes) on the Balanced tier (preview_mode and check_mode_quality measure it for you under a scripted "show" audio, auto-quality off, 100% resolution: the worst case). VJFX warns when a mode's frame time passes ${MODE_LIMITS.frameSoftMs} ms and quarantines it after a ${MODE_LIMITS.frameHardOnceMs} ms frame or ${MODE_LIMITS.frameHardRunCount} frames over ${MODE_LIMITS.frameHardRunMs} ms.

## How we measured the premium modes (do the same)
- Same machine, same session, real frame pacing (requestAnimationFrame deltas over 4+ seconds), Balanced tier, auto-quality off.
- Compare against a reference measured in the same session (the app's own Fabric mode holds 57-58 fps on a recent Apple Silicon MacBook Pro). A number measured with other heavy apps open is not comparable.
- The heaviest built-ins land at 55-60 fps by trading a little resolution (they draw at 80-85% of full size) rather than dropping effects. Budget first, then add polish until the budget is spent.
- Never let cost depend on audio. A loop bound or tap count that grows on a kick turns every drop into a stutter.

## The levers, cheapest first
1. **Analytic instead of sampled.** A glow is \`k/(d*d + eps)\` plus \`exp(-d*s)\`; motion blur is a longer pulse, not N taps. Stargate gets motion blur AND anti-aliasing from one box-filtered pulse with zero samples:

\`\`\`glsl
// Fraction of a box of width W (centred on x) that overlaps [lo, hi]: exact blur + AA of a pulse, no sampling.
float pbBox(float x, float W, float lo, float hi) { return max(0.0, min(x + 0.5 * W, hi) - max(x - 0.5 * W, lo)) / W; }
\`\`\`

2. **Cap everything that scales with content.** Night Drive draws only the nearest 8 cars; Inferno caps sparks at 80 per frame. In a shader: fixed loop bounds, at most ~24 march steps, nested loops <= 8 x 8 (review_mode estimates the worst case per pixel: ${STATIC_PERF.loopWarn} warns, ${STATIC_PERF.loopError} is an error).
3. **Noise with level of detail.** At most 4 octaves, and skip octaves whose wavelength is below one pixel (they only shimmer, and cost the most):

\`\`\`glsl
float pbHash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float pbNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(pbHash(i), pbHash(i + vec2(1.0, 0.0)), f.x), mix(pbHash(i + vec2(0.0, 1.0)), pbHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
// footprint = size of one pixel in the units of p (e.g. 1.0 / min(uResolution.x, uResolution.y) for cover space)
float pbFbm(vec2 p, float footprint) {
  float s = 0.0, a = 0.5, freq = 1.0;
  for (int i = 0; i < 4; i++) {
    if (freq * footprint > 0.5) break;       // finer than a pixel: skip, it would only alias
    s += a * pbNoise(p * freq);
    freq *= 2.03; a *= 0.5;
  }
  return s;
}
\`\`\`

4. **Resolution is the big lever, and Tier 1 has exactly one switch:** \`"render": { "resolutionScale": 0.75 }\` in manifest.json renders the whole mode smaller and upscales it (allowed ${MODE_LIMITS.resolutionScaleMin}-${MODE_LIMITS.resolutionScaleMax}). Use it for soft, glowing, cloud-like looks; keep crisp lines analytic and anti-aliased. The built-ins also blur and glow at HALF or QUARTER resolution in separate passes (Night Drive's lens went from ~5 ms to ~1.5 ms that way). Tier 1 has no extra passes, so approximate the same saving with analytic glow plus resolutionScale.
5. **Few taps, placed well.** If you do blur the previous frame (\`render.feedback\`), use 4-8 bilinear taps on two rings of offsets, and blur only the bright part. See colour-and-halation.
6. **Do not pay for what is invisible.** Far layers can use fewer octaves; fade a layer to its mean colour when its detail is finer than a pixel.

## When the fps verdict is bad
Cut in this order: loop counts and octaves, then layers, then taps, then set resolutionScale. Re-measure after EACH change. If a change costs 0.3 ms and is invisible, keep it; if it costs 3 ms for 5% more shimmer, drop it.

## Checklist
- [ ] check_mode_quality: no \`perf.*\` findings; median >= ${BUDGET.holdFps} fps.
- [ ] Every loop bound is a constant; none depends on audio.
- [ ] No more than 4 noise octaves; octaves below a pixel are skipped.
- [ ] Glow and bloom are analytic.
`;

const SEAMLESS = `# Seamless tiling and wrapping

Patterns that wrap around an angle, a tube or a tile must close without a seam. The Wormhole and Stargate work settled four rules.

1. **Whole numbers around a circle.** A pattern repeated around an angle needs an integer count (\`floor(h * 7.0) + 3.0\` segments), or the seam shows at +-pi. Sample noise on the circle, not on the raw angle: use periodic noise whose period is an integer number of cells.
2. **Mirror, do not snapshot.** To fill a long strip from a shorter picture, ping-pong the coordinate so every join is a reflection of itself. Wormhole's first version replayed frozen snapshots of past frames; the walls looked dead. The live mirrored picture keeps animating. A ping-pong closes only after an EVEN number of segments.
3. **Reflect at edges instead of clamping.** Feedback trails that advect past the edge should read a mirrored coordinate, not a clamped one, or the border smears.
4. **Tiling repeats must be whole too.** Use an integer repeat count for periodic tiles and an even one for mirrored tiles.

\`\`\`glsl
float swHash(float n) { return fract(sin(n * 127.1 + 311.7) * 43758.5453); }
// 0..1..0 ping-pong: live content, continuous at every join (needs an even number of segments to close on itself)
float swPingPong(float x) { return abs(fract(x * 0.5) * 2.0 - 1.0); }
// 1-D value noise with an integer period K: swPeriodic(x, K) == swPeriodic(x + K, K), so a pattern of angle * K / TAU has no seam
float swPeriodic(float x, float K) {
  float i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(swHash(mod(i, K)), swHash(mod(i + 1.0, K)), f);
}
// angular pattern with a whole number of segments around the circle
float swSegments(vec2 p, float segs) {
  float a = atan(p.y, p.x) / 6.2831853 + 0.5;           // 0..1 around the circle
  return abs(fract(a * segs) * 2.0 - 1.0);               // segs must be a whole number
}
\`\`\`

- In a manifest, make segment counts and repeats **integer sliders** (min, max and step whole numbers): they arrive as \`int\` uniforms, so write \`float(u_segs)\`.
- Test the seam where it hides: at 9:16 the seam of an angular pattern often lands on the screen centre line; check_mode_quality renders it.

## Checklist
- [ ] Segment and repeat counts are integers (even for mirrored tiles).
- [ ] Noise that wraps uses a periodic variant with an integer period.
- [ ] Long strips ping-pong live content; nothing replays frozen frames.
`;

const FIRE = `# Premium fire, light trails and flares on a budget

These are the looks that made Inferno v2, Night Drive and Stargate v2 read as premium. Each is a few dozen shader lines when you build it analytically. Budget: keep the whole mode within ~24 march steps and 4 octaves, see performance-budget.

## Fire (Inferno v2)
- **Layer it.** Three parallax sheets: a far dim cool one, a mid one, a near sharp one. Each sheet is domain-warped noise rising with time; warp more as height grows so tongues tear at the top and stay smooth at the fuel line.
- **Colour from one number.** Do not hand-pick flame hues: map a temperature-like value to a black-body ramp (black, deep red, orange, yellow, white-hot). Hot pockets reach ~1.0, most of the frame stays well below 0.5 (low linear values, the engine lifts shadows).
- **Dark backdrop and real smoke.** A dark scene makes the fire glow; add a lit smoke layer between sheets instead of a bright background.
- **Sparks are cheap if they are analytic.** The app integrates them on the CPU; a Tier 1 mode uses a fixed handful of ballistic particles per pixel. 12 is plenty.
- **Always full bleed.** The field covers every pixel at every aspect (no vignette).

\`\`\`glsl
float frHash(float n) { return fract(sin(n * 127.1 + 311.7) * 43758.5453); }
float frHash2(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float frNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(frHash2(i), frHash2(i + vec2(1.0, 0.0)), f.x), mix(frHash2(i + vec2(0.0, 1.0)), frHash2(i + vec2(1.0, 1.0)), f.x), f.y);
}
// Black-body-like ramp: heat 0..1 -> black, deep red, orange, yellow, white-hot.
vec3 frRamp(float t) {
  t = clamp(t, 0.0, 1.0);
  vec3 c = mix(vec3(0.0), vec3(0.35, 0.02, 0.0), smoothstep(0.0, 0.3, t));
  c = mix(c, vec3(1.0, 0.28, 0.02), smoothstep(0.25, 0.6, t));
  c = mix(c, vec3(1.0, 0.75, 0.25), smoothstep(0.55, 0.85, t));
  return mix(c, vec3(1.0, 0.95, 0.85), smoothstep(0.85, 1.0, t));
}
// One flame sheet. x across (cover units), y = height above the fuel line (0 = base). Returns heat 0..1.
float frSheet(vec2 p, float t, float scale) {
  vec2 q = vec2(p.x * scale, p.y * scale * 0.7 - t);
  vec2 w = vec2(frNoise(q + vec2(0.0, 1.7)), frNoise(q + vec2(5.2, 0.3))) - 0.5;
  float n = frNoise(q * 1.3 + w * (0.6 + 1.6 * p.y));    // more warp higher up: the tongues tear
  return clamp(n * 1.5 - p.y * 1.1 - abs(p.x) * 0.5 + 0.25, 0.0, 1.0);
}
// Ballistic sparks: a FIXED count of analytic particles (no state). burst 0..1 throws them higher on a kick.
float frSparks(vec2 p, float t, float burst) {
  float s = 0.0;
  for (int i = 0; i < 12; i++) {
    float fi = float(i);
    float h1 = frHash(fi + 1.0), h2 = frHash(fi + 17.0), h3 = frHash(fi + 41.0);
    float life = fract(t * (0.25 + 0.2 * h2) + h1);
    vec2 pos = vec2((h1 - 0.5) * 0.9 + (h3 - 0.5) * 0.5 * life, -0.45 + life * (0.7 + 0.5 * burst) - 0.35 * life * life);
    vec2 d = p - pos;
    s += (1.0 - life) * 0.0004 / (dot(d, d) + 0.00008);
  }
  return s;
}
\`\`\`

## Light trails (Night Drive)
A moving light is ONE analytic streak: a bright core plus a tail whose length follows the speed. That is the speed blur, with no blur taps. Night Drive additionally runs its real blur at half resolution and caps traffic at the nearest 8 cars; in a Tier 1 mode keep the light count a fixed small constant.

\`\`\`glsl
// head: where the light is, dir: unit direction of travel, len: tail length in cover units
vec3 ltTrail(vec2 p, vec2 head, vec2 dir, float len, vec3 tint) {
  vec2 d = p - head;
  float along = dot(d, dir), across = dot(d, vec2(-dir.y, dir.x));
  float tail = exp(-max(-along, 0.0) / len) * smoothstep(0.03, 0.0, along);
  float width = 0.004 + 0.01 * smoothstep(0.0, -len, along);        // the tail widens and fades
  float body = tail * exp(-across * across / (width * width));
  float core = 0.0008 / (dot(d, d) + 0.0004);
  return tint * (body * 0.8 + core);
}
\`\`\`

## Flares (Stargate v2: ink in water)
Light inside the walls: domain-warped fBm clouds, thresholded into a soft cloud and a hotter core. A kick lowers the threshold and increases the warp, so the cloud blooms. Three details separate it from a noisy overlay: the colour is the scene's own wash (never a fixed tint), the cloud fades to its mean colour when its noise cell is smaller than a pixel (no shimmer), and a soft shoulder \`f / (1 + 0.7 f)\` lets a burst bloom hot without clipping to white. The full pattern is in \`vjfx://examples/example-full-bleed-corridor\`.

## Checklist
- [ ] Flame / flare colour comes from one temperature or hue value through a ramp.
- [ ] Sparks and lights use a fixed particle count (<= 16).
- [ ] A burst brightens with a soft shoulder, it does not clip.
- [ ] Backdrop stays dark; fire is the brightest thing in the frame.
`;

const AUDIO = `# Audio reactivity done well

You receive pre-analysed values, not raw audio: \`uKick uBass uMid uHigh uSub uSnare uHat\` (envelopes, 0..1), \`uLevel uEnergy\` (slow loudness), \`uOnset\` (a short transient), \`uBeatPhase\` (0..1 inside the beat) and \`uBeatDetected\`. There is no raw waveform or spectrum in SDK 1.0; if the brief asks for a literal oscilloscope, say so and approximate it with the band envelopes.

## Rules that survived the premium modes
1. **Give each band one job.** Kick: a flash or a 2-6% scale. Bass: brightness or size. Hat: sparkle. Energy: density or speed OFFSET. A frame where every uniform moves everything is noise.
2. **Add audio to offsets, never multiply time.** \`z = uTime * speed + uKick * 0.3\`. \`uTime * uKick\` makes the scene jump whenever the level changes (review_mode flags it).
3. **Shape the envelopes.** \`pow(uKick, 2.0)\` for punch, \`smoothstep(a, b, x)\` for soft thresholds. Do not gate on a hard \`if (uLevel > 0.5)\`.
4. **Tempo lock without audio.** \`uBeatPhase\` gives a smooth sawtooth: \`pow(1.0 - uBeatPhase, 3.0)\` is a punch that is always on time and needs no smoothing.
5. **Transients are bounded.** A burst may add at most ~+0.3 of brightness, move geometry a few percent, and decays on its own. Never feed a transient into something that accumulates (feedback decay near 1).
6. **Design the idle state first.** In a silent room, or before an audio source is connected, the values sit near zero (the engine's "calm" scenario is bass 0.04, energy 0.05). The mode must look intentional there: slow drift driven by \`uTime\`, a base glow, and audio ADDED on top. Multiplying the final colour by an audio value renders black on silence (review_mode flags it; check_mode_quality warns \`audio.idle-empty\`).
7. **Tolerate dropouts.** Under heavy load (Record Set 4K starved the analysis path) the audio stream can arrive late with gaps, and the envelopes flatten to zero for a moment. A mode that falls over on a brief zero (hard gates, black frames) looks broken in a take. Keep wide smoothstep bands and an idle base.
8. **Calm, kick and drop must look different.** Use preview_mode \`contact_sheet=true\`.

\`\`\`glsl
// Idle base + audio on top: a silent room still looks alive, a drop is clearly bigger.
float auGain() { return 0.6 + uEnergy * 0.8 + uKick * 0.35; }
// Tempo-locked punch that needs no audio signal: 1 on the beat, easing to 0.
float auPunch(float sharp) { return pow(1.0 - uBeatPhase, sharp); }
// Soft threshold instead of a hard gate.
float auGate(float x, float lo, float hi) { return smoothstep(lo, hi, x); }
\`\`\`

## Checklist
- [ ] Idle (calm) frame is a real picture; check_mode_quality has no \`audio.idle-empty\`.
- [ ] No \`uTime * uAudio\`; no \`col *= uEnergy\`.
- [ ] Each band has one visible job; calm, kick and drop differ on the contact sheet.
- [ ] No feedback loop whose decay depends on audio without a clamp below 1.
`;

const COLOUR = `# Colour and halation without blowing out

## Levels (measured, important)
The engine applies its own display curve AFTER \`render()\` and lifts shadows (a returned 0.0 shows as ~2% grey, 0.1 as ~52%, 0.4 as ~80%). Author in a low linear range: backgrounds 0.000-0.005, structure 0.02-0.1, highlights 0.2-0.5, rare peaks up to ~1. Do not tone-map or gamma-encode yourself: you get pastel images with no blacks. check_mode_quality and preview_mode measure this (\`lookWarnings\`).

## Palettes
- One varying value through a cosine palette, or 2-3 hues plus one accent. Keep 30-50% of the frame near black so highlights read as light.
- For a film or lab look (Stargate's solarize), derive colour from luminance through a false-colour gradient map and keep the original brightness, so shadows stay deep instead of lifting to pastel:

\`\`\`glsl
vec3 cgPal(float t) { return pow(0.5 + 0.5 * cos(6.2831853 * (t + vec3(0.0, 0.33, 0.67))), vec3(2.0)); }
vec3 cgFalseColour(vec3 col, float hue, float amount) {
  float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
  vec3 fc = cgPal(l * 1.2 + hue) * (0.08 + 1.3 * l);
  return mix(col, fc, amount);
}
// Subtle split-tone cinema grade: shadows lean teal, highlights lean warm. Keep the amount small.
vec3 cgGrade(vec3 c) {
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return c * mix(vec3(0.92, 1.0, 1.08), vec3(1.08, 1.0, 0.9), smoothstep(0.02, 0.5, l));
}
// Soft shoulder for bursts: blooms hot, never clips to white.
vec3 cgShoulder(vec3 c) { return c / (1.0 + 0.7 * c); }
\`\`\`

## Halation (film glow) that cannot run away
Halation scatters the HOT part of the previous frame back into the image. It needs \`"render": { "feedback": true }\`. Rules from the Stargate fix:
- Blur only what is above a threshold (\`max(hb - 0.45, 0.0)\`), with 4 bilinear taps on each of two rings (8 fetches), and tint it warm.
- **The loop gain must stay below 1.** Stargate's history mix (0.15) plus halation gain (0.26 x a control capped at 2) is 0.67. A gain at or above 1 makes the picture latch and white out, and it can happen only on loud passages, so a quiet preview hides it. Cap the control range so the maximum still sums below ~0.8.
- Clamp what you write back: \`min(col, vec3(1.5))\`. The buffer stores whatever you return.

\`\`\`glsl
// Needs "render": {"feedback": true}. hist is the history mix you also use; gain is capped by its control.
vec3 cgHalation(vec2 uv, float gain) {
  vec2 px = 1.0 / uResolution;
  vec3 hb = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    vec2 d = vec2(float(i & 1) * 2.0 - 1.0, float(i >> 1) * 2.0 - 1.0);
    hb += texture(uPrevFrame, uv + d * px * 6.0).rgb * 0.6 + texture(uPrevFrame, uv + d * px * 16.0).rgb * 0.4;
  }
  hb *= 0.25;
  return max(hb - 0.45, 0.0) * vec3(1.0, 0.5, 0.3) * gain;
}
// usage:  col = mix(col, texture(uPrevFrame, uv).rgb, 0.15) + cgHalation(uv, u_halo * 0.26);   // u_halo max 2 -> total 0.67
//         return vec4(min(col, vec3(1.5)), 1.0);
\`\`\`

An analytic alternative with no feedback (cheaper, no runaway risk): \`light += tint * (0.012 / (d * d + 0.004))\` for the tight core plus \`exp(-d * 2.6)\` for the wide halo.

## Checklist
- [ ] No \`pow(c, 1/2.2)\`, no \`1 - exp(-c)\` tone-map.
- [ ] Real blacks (lookWarnings has no "washed out"), highlights not clipped ("blown out").
- [ ] Any feedback loop: decay and gain sum to below 1, output clamped.
`;

const PRESETS = `# Preset design

Players audition a mode through its presets, so presets are the product demo.

- **3-6 presets** (the manifest allows ${MODE_LIMITS.presets}). Each must be a different LOOK: change the palette, one structural control (counts, scale, shape) and one motion control. Two presets that differ in a single slider will look the same on stage (review_mode: \`presets.similar\`, \`presets.thin\`).
- **Name the feeling**, not the numbers ("Ember Glass", "Solar Flares", "Moire Glass"). Names starting with a star are reserved for saved player presets.
- **Defaults are the hero look.** The default control values are what a first-time player sees at 16:9 and at 9:16; make them the best, not the neutral.
- **A preset can only set declared controls** of your own mode (keys are scoped to the mode); it cannot touch global engine sections. Values must sit inside each slider range, and select values must be a listed option (\`presets.range\`, \`presets.option\`).
- **Never rename or remove a control key once published.** Players' saved presets store the key; the built-in modes had to ship migrations (Stargate, Inferno) when keys changed. Add new keys with a default that reproduces the old look.
- **Keep Dynamics for performance.** The 3-5 controls a VJ rides live (speed, pulse, intensity) go in Dynamics; everything else in Mode. Do not exceed ${MODE_LIMITS.controlsWarn} controls: the panel gets crowded.
- **One preset should be the quiet one:** a calm, slow look for between songs. It doubles as the idle look.
- Every preset must pass check_mode_quality: apply it with the \`controls\` argument and run the gates, because a preset can push a loop count or glow over the budget.

\`\`\`json
"presets": {
  "Ice Corridor": { "hue": 0.55, "flare": 0.5, "bands": 8, "streak": 0.6 },
  "Solar Flares": { "hue": 0.06, "flare": 1.4, "bands": 5, "streak": 1.4 },
  "Moire Glass":  { "hue": 0.82, "flare": 0.3, "bands": 12, "streak": 0.3 }
}
\`\`\`
`;

const LICENSING = `# Asset and reference licensing

VJFX is a commercial product. Everything a mode contains must be safe to ship commercially.

## Allowed
- Your own original code and shaders (declare \`"license": "MIT"\` or CC0-1.0; the scaffold writes an MIT LICENSE).
- CC0 / public-domain assets, and MIT / Apache-2.0 / BSD code with its notice kept.
- Commercially licensed assets you hold a licence for (keep the receipt).
- Public articles and papers as **ideas** (domain warping, box-filtered pulses, black-body ramps): write your own code from the technique and say so in a comment.

## Not allowed
- **Shadertoy code.** Shadertoy shaders are CC BY-NC-SA 3.0 unless the author states otherwise: non-commercial and share-alike. Do not copy it, port it line by line, or paraphrase it closely. Reading one for the idea is fine; writing the shader from the technique is the rule. review_mode flags the word "shadertoy" and NC licences in the source.
- Anything CC BY-NC, any GNU-family copyleft (GPL) licence, "free for personal use", or taken from a game or film.
- Scans or likenesses of real people without a release.

## Provenance comment (put it at the top of shader.frag)
\`\`\`
// <Mode name>: original work, MIT. Technique after a public article (domain warping), no third-party code copied.
\`\`\`

## Models and textures (Blender skill, FM Contours)
User modes are Tier 1 and cannot load textures or meshes yet (the manifest rejects \`textures\`), so they are procedural. When you build an object or scene with the Blender skill for a built-in mode or a future pack:
- Prefer **CC0** sources. FM Contours' first bust was a CC BY 3.0 scan of a real person (attribution required); the current head is Mint's "Bald Female Head" (CC0, a generated digital human, not a real person).
- Download from the model page itself, and keep next to the baked asset: source URL, licence text, and the sha256 of the unmodified source (the bake script writes a LICENSE.txt and records the hash in the JSON).
- Bake with a script that is yours (no add-ons with unknown licences), and add the asset to the LICENSES folder; the repo's licence gate checks them.
- When the licence is unclear, do not ship the asset; ask.

## Checklist
- [ ] manifest \`license\` is MIT, CC0-1.0, Apache-2.0 or BSD (review_mode: \`licensing.*\`).
- [ ] No copied code; a provenance comment states where the idea came from.
- [ ] Every non-original asset has a source URL, licence text and hash on file.
`;

const GATES = `# Quality gates: findings and fixes

\`review_mode\` (static) and \`check_mode_quality\` (measured) return a list of findings. Each has a level (**error** blocks, **warning** should be fixed, **info** is advice), a stable \`code\`, a \`fix\`, and a recipe. \`pass: true\` means no errors and no warnings. A failing verdict is a result, not a tool error: read \`findings\`, fix, run again.

| code | level | meaning |
|---|---|---|
${FINDING_CATALOG.map((c) => `| \`${c.code}\` | ${c.level} | ${c.meaning} |`).join('\n')}

## How the measured checks work
- check_mode_quality renders the mode at each requested aspect under kick and drop audio. A row or column band counts as a **bar** when its mean luma is below ${BLEED.darkMean} (displayed pixels; the engine lifts black to ~0.02-0.04) with nothing brighter than ${BLEED.darkMax}, it is at least ${pct(BLEED.minFrac)} of the frame, and content at least ${BLEED.contentMean} bright sits right behind it. It must be dark in BOTH captures. Opposite bands are a letterbox or pillarbox (error); one dark side is a warning.
- The vignette check compares the outer ring with the lit centre (centre >= ${BLEED.vignetteMinCenter}, ring below ${pct(BLEED.vignetteRatio)} on all sides).
- The idle check renders the "calm" scenario (near silence) and warns if it is empty.
- fps is measured under the scripted "show" audio with auto-quality off, like preview_mode.
- Control placement is checked on the exact projection the engine builds from the manifest (\`toModeSpec\`): every control must land in Mode or Dynamics.

## Loop
1. write_mode_files, validate_mode.
2. review_mode: fix errors, then warnings.
3. check_mode_quality: fix until \`pass: true\`.
4. preview_mode contact_sheet=true: critique the art, revise at least twice.
`;

export const RECIPES: Recipe[] = [
  { id: 'index', title: 'Premium-mode recipes: index and Tier 1 translation table', summary: 'Which recipe to read for which brief, and how built-in premium tricks translate to a single-shader user mode.', markdown: INDEX },
  { id: 'full-bleed', title: 'Full bleed at every aspect ratio', summary: 'Fill the frame edge to edge at 16:9, 9:16, 1:1 and 21:9: cover space, no bars, no vignettes.', markdown: FULL_BLEED },
  { id: 'performance-budget', title: 'Performance budget: 60 fps, cheap glow, blur and noise', summary: 'The fps bar, how it is measured, and the cheapest ways to get glow, blur and noise.', markdown: PERF },
  { id: 'seamless-wrapping', title: 'Seamless tiling and wrapping', summary: 'Integer segment counts, periodic noise, live ping-pong mirroring instead of frozen snapshots.', markdown: SEAMLESS },
  { id: 'fire-light-flares', title: 'Premium fire, light trails and flares on a budget', summary: 'Layered flames with a black-body ramp, analytic sparks, one-streak light trails, ink-in-water flares.', markdown: FIRE },
  { id: 'audio-reactivity', title: 'Audio reactivity done well', summary: 'One job per band, add-never-multiply, bounded transients, a real idle state, tolerate dropouts.', markdown: AUDIO },
  { id: 'colour-and-halation', title: 'Colour and halation without blowing out', summary: 'Display levels, false-colour and grade snippets, a halation loop whose gain stays below 1.', markdown: COLOUR },
  { id: 'preset-design', title: 'Preset design', summary: '3-6 distinct looks, named for the feeling, stable keys, values in range.', markdown: PRESETS },
  { id: 'asset-licensing', title: 'Asset and reference licensing', summary: 'CC0 or commercial only; never copy non-commercial Shadertoy code; provenance and hashes.', markdown: LICENSING },
  { id: 'quality-gates', title: 'Quality gates: findings and fixes', summary: 'Every finding code review_mode and check_mode_quality can return, and how the measurements work.', markdown: GATES },
];

export const RECIPE_URI = (id: string) => `vjfx://recipes/${id}`;
export const recipeById = (id: string) => RECIPES.find((r) => r.id === id);
