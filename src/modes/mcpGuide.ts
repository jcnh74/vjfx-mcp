// MCP prompts/list + resources/list content for vjfx-mcp: an authoring guide, four small
// original MIT example modes, and the `build-mode` iteration prompt.
// Pattern followed: examples/* (MIT example packages) and src/modes/schemaDoc.ts
// (published contract text lives next to the code so it cannot drift; tests lint every snippet).
// Original MIT-licensed work for VJFX.
import { MODE_LIMITS } from './limits';
import { RECIPES, RECIPE_URI } from './mcpRecipes';

export type GuideExample = { id: string; title: string; teaches: string; manifest: Record<string, unknown>; shader: string };

const base = (id: string, name: string, description: string, tags: string[], render: Record<string, unknown>, controls: unknown[], dynamicsKeys: string[]) => ({
  schemaVersion: '1', apiVersion: '1.0', id, name, version: '1.0.0',
  author: { name: 'VJFX' }, license: 'MIT', description, tags, tier: 'shader', entry: 'shader.frag',
  render, controls, dynamicsKeys,
});
const slider = (key: string, label: string, min: number, max: number, def: number, step = 0.01) => ({ key, label, type: 'slider', min, max, step, default: def });

export const GUIDE_EXAMPLES: GuideExample[] = [
  {
    id: 'example-polar-rings',
    title: 'Polar tunnel with per-ring variation',
    teaches: 'depth from 1/radius, per-ring hash for width/hue/segments, centre fog, low linear output values, kick as a travelling flash',
    manifest: base('example-polar-rings', 'Example Polar Rings', 'Rings rushing towards you; every ring has its own colour, segment count and spin.', ['tunnel', 'example'], { resolutionScale: 1, audio: true }, [
      { title: 'Tunnel', group: 'mode', ctls: [slider('rings', 'Ring density', 3, 24, 9, 1), slider('twist', 'Twist', 0, 3, 1), slider('hue', 'Hue', 0, 1, 0.55), slider('fog', 'Depth fog', 0, 1, 0.6)] },
      { title: 'Motion', group: 'dynamics', ctls: [slider('speed', 'Speed', 0, 3, 1), slider('pulse', 'Pulse', 0, 2, 1)] },
    ], ['speed', 'pulse']),
    shader: `// Example Polar Rings: VJFX authoring example. MIT License.
// Depth comes from 1/radius: the centre is "far", the edge is "near".
float prHash(float n) { return fract(sin(n * 127.1 + 311.7) * 43758.5453); }
vec3 prPal(float t) { return pow(0.5 + 0.5 * cos(6.2831853 * (t + vec3(0.0, 0.33, 0.67))), vec3(2.2)); }  // pow = deeper, more saturated hues

vec4 render(vec2 uv) {
  vec2 p = (uv - 0.5) * vec2(uAspect, 1.0);
  float r = max(length(p), 0.002);
  float a = atan(p.y, p.x);

  // Distance travelled: ADD audio to the offset, never multiply uTime by it (that makes the scene jump).
  float z = 1.0 / r + uTime * u_speed + uKick * 0.35 * u_pulse;
  float cell = z * float(u_rings) * 0.25;   // integer sliders arrive as int: cast before float math
  float ring = floor(cell);
  float fz = fract(cell);

  float h = prHash(ring);                         // one random number per ring
  float segs = 3.0 + floor(h * 7.0);              // integer, so the angular seam stays continuous
  float spin = (h - 0.5) * 2.0 * u_twist;
  float seg = fract((a + spin * uTime * 0.15) * segs / 6.2831853);
  float cut = smoothstep(0.0, 0.06, seg) * smoothstep(1.0, 0.94, seg);

  float rib = smoothstep(0.0, 0.08, fz) * (1.0 - smoothstep(0.12, 0.30 + 0.55 * h, fz));   // ring width varies per ring; the gaps stay black
  float body = rib * mix(0.35, 1.0, cut);
  vec3 col = prPal(u_hue + h * 0.18 + z * 0.01) * body * 1.1;

  float flash = uKick * u_pulse * smoothstep(0.35, 0.0, abs(fract(cell - uKick * 0.4) - 0.5));
  col += prPal(u_hue + 0.5) * flash * 0.8;

  float depth = smoothstep(0.0, 0.45, r);          // 0 at the vanishing point
  col *= mix(1.0, depth, u_fog);                   // aerial perspective: far = dark
  col += prPal(u_hue + 0.1) * (0.004 / (r * r + 0.02)) * (0.4 + uEnergy);   // glow at the vanishing point

  return vec4(col * 0.3, 1.0);                      // keep values low: the engine lifts shadows for you
}
`,
  },
  {
    id: 'example-cheap-glow',
    title: 'Cheap volumetric glow (radial light shafts)',
    teaches: 'a fixed 16-tap march towards a light for god-rays, two analytic falloffs for bloom, additive light in low linear values',
    manifest: base('example-cheap-glow', 'Example Cheap Glow', 'A light drifting behind soft columns, with shafts and bloom for under 20 texture-free taps.', ['glow', 'example'], { resolutionScale: 1, audio: true }, [
      { title: 'Light', group: 'mode', ctls: [
        { key: 'tint', label: 'Light tint', type: 'color', default: '#ffb35c' },
        slider('shafts', 'Shaft strength', 0, 2, 1), slider('bloom', 'Bloom', 0, 2, 1)] },
      { title: 'Motion', group: 'dynamics', ctls: [slider('speed', 'Speed', 0, 3, 0.7), slider('pulse', 'Pulse', 0, 2, 1)] },
    ], ['speed', 'pulse']),
    shader: `// Example Cheap Glow: VJFX authoring example. MIT License.
// Volumetric look without volumes: sample "occluder density" at a fixed number of taps
// between this pixel and the light, and let the light through where there is little of it.
float cgDensity(vec2 p) {
  float t = uTime * 0.05 * u_speed;
  float cols = sin(p.x * 9.0 + t * 3.0) * sin(p.y * 2.0 - t);
  return smoothstep(0.1, 0.6, cols * 0.5 + 0.5);
}

vec4 render(vec2 uv) {
  vec2 p = (uv - 0.5) * vec2(uAspect, 1.0);
  vec2 L = vec2(0.25 * sin(uTime * 0.21 * u_speed), 0.12 + 0.08 * cos(uTime * 0.17 * u_speed));

  vec2 stepv = (L - p) / 16.0;                     // 16 taps: a constant bound the GPU can unroll
  vec2 q = p;
  float lit = 0.0, w = 1.0;
  for (int i = 0; i < 16; i++) {
    lit += (1.0 - cgDensity(q)) * w;
    w *= 0.93;                                     // light fades along the shaft
    q += stepv;
  }
  float sh = pow(lit / 9.8, 2.4);                  // sum of weights is ~9.8; the power keeps only the strong shafts

  float d = length(p - L);
  float core = 0.012 / (d * d + 0.004);            // tight bloom
  float halo = exp(-d * 2.6);                      // wide bloom
  float beat = 1.0 + uKick * u_pulse * 0.8;

  vec3 light = u_tint * (sh * u_shafts * 1.6 + core * 0.45 * u_bloom + halo * 0.22 * u_bloom) * beat;
  vec3 bg = mix(vec3(0.0005, 0.001, 0.003), vec3(0.003, 0.002, 0.006), uv.y);
  vec3 col = bg + light * (0.55 + uEnergy * 0.8);
  return vec4(col * 0.18, 1.0);                    // low linear values: the engine lifts shadows for you
}
`,
  },
  {
    id: 'example-trail-orbits',
    title: 'Feedback trails with clamped decay',
    teaches: 'render.feedback, uPrevFrame advection, decay clamped below 1, output clamped so energy cannot run away',
    manifest: base('example-trail-orbits', 'Example Trail Orbits', 'Glowing orbiters that smear into drifting, slowly dissolving trails.', ['feedback', 'example'], { resolutionScale: 1, feedback: true, audio: true }, [
      { title: 'Trails', group: 'mode', ctls: [slider('decay', 'Trail decay', 0.8, 0.97, 0.93, 0.001), slider('hue', 'Hue', 0, 1, 0.6), slider('count', 'Orbiters', 1, 6, 4, 1)] },
      { title: 'Motion', group: 'dynamics', ctls: [slider('swirl', 'Swirl', -3, 3, 0.8), slider('drift', 'Zoom drift', -2, 4, 1), slider('pulse', 'Pulse', 0, 2, 1)] },
    ], ['swirl', 'drift', 'pulse']),
    shader: `// Example Trail Orbits: VJFX authoring example. MIT License.
// render.feedback = true gives uPrevFrame (last frame of this mode). Frame 1 is black.
vec3 toPal(float t) { return pow(0.5 + 0.5 * cos(6.2831853 * (t + vec3(0.0, 0.33, 0.67))), vec3(2.0)); }

vec4 render(vec2 uv) {
  vec2 c = uv - 0.5;

  // 1. Advect the previous frame: slight rotation + zoom, so trails flow instead of just fading.
  float ang = (u_swirl + uMid * 1.5) * 0.012;
  mat2 rot = mat2(cos(ang), -sin(ang), sin(ang), cos(ang));
  vec2 src = rot * (c * (1.0 - u_drift * 0.01)) + 0.5;

  // 2. Clamp the decay BELOW 1. A value of 1.0 (or an audio boost on it) accumulates forever.
  float decay = clamp(u_decay - uEnergy * 0.02, 0.0, 0.97);
  vec3 prev = texture(uPrevFrame, src).rgb * decay;

  // 3. Emit this frame's light.
  vec2 p = c * vec2(uAspect, 1.0);
  vec3 add = vec3(0.0);
  for (int i = 0; i < 6; i++) {
    if (i >= u_count) break;                   // u_count is an int slider (whole-number min/max/step)
    float fi = float(i);
    float ph = uTime * (0.35 + 0.11 * fi) + fi * 1.0472;
    vec2 q = vec2(cos(ph), sin(ph * 1.3)) * (0.16 + 0.05 * fi);
    float d = length(p - q);
    add += toPal(u_hue + fi * 0.12) * (0.0012 / (d * d + 0.0007));
  }
  add *= 0.6 + uKick * u_pulse * 1.6;

  // 4. Clamp the sum so highlights cannot run away in the buffer, (the buffer stores what you return).
  vec3 col = min(prev + add * 0.08, vec3(1.5));
  return vec4(col, 1.0);
}
`,
  },
  {
    id: 'example-full-bleed-corridor',
    title: 'Full-bleed slit-scan corridor with flares (premium pattern, Tier 1)',
    teaches: 'cover-space full bleed at every aspect, a box-tunnel corridor with box-filtered streaks (analytic motion blur + AA), ink-in-water flares from warped value noise, soft shoulder, depth fog, idle base + audio on top, presets',
    manifest: {
      ...base('example-full-bleed-corridor', 'Example Corridor', 'A slit-scan style corridor of glowing ribbons with churning flares inside the walls; fills every pixel at 16:9, 9:16 and any other shape.', ['tunnel', 'flare', 'example'], { resolutionScale: 1, audio: true }, [
        { title: 'Corridor', group: 'mode', ctls: [slider('bands', 'Ribbons per wall', 2, 12, 6, 1), slider('streak', 'Streak length', 0, 3, 1), slider('hue', 'Hue', 0, 1, 0.55), slider('flare', 'Flares', 0, 2, 0.8)] },
        { title: 'Motion', group: 'dynamics', ctls: [slider('speed', 'Speed', 0, 3, 1), slider('pulse', 'Pulse', 0, 2, 1)] },
      ], ['speed', 'pulse']),
      presets: {
        'Ice Corridor': { hue: 0.55, flare: 0.5, bands: 8, streak: 0.6 },
        'Solar Flares': { hue: 0.06, flare: 1.4, bands: 5, streak: 1.4 },
        'Moire Glass': { hue: 0.82, flare: 0.3, bands: 12, streak: 0.3 },
      },
    },
    shader: `// Example Corridor: VJFX authoring example. MIT License. Original work; techniques only
// (box-filtered pulses, domain-warped value noise), no third-party shader code.
float fcHash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float fcNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(fcHash(i), fcHash(i + vec2(1.0, 0.0)), f.x), mix(fcHash(i + vec2(0.0, 1.0)), fcHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fcFbm(vec2 p) {                              // 3 octaves: the cost cap for a flare layer
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 3; i++) { s += a * fcNoise(p); p = p * 2.03 + 17.1; a *= 0.5; }
  return s / 0.875;
}
// Fraction of a box of width W centred on x that overlaps [lo, hi]: exact motion blur and anti-aliasing with zero samples.
float fcBox(float x, float W, float lo, float hi) { return max(0.0, min(x + 0.5 * W, hi) - max(x - 0.5 * W, lo)) / W; }
vec3 fcPal(float t) { return pow(0.5 + 0.5 * cos(6.2831853 * (t + vec3(0.0, 0.33, 0.67))), vec3(2.0)); }

vec4 render(vec2 uv) {
  // FULL BLEED: the short side spans -0.5..0.5, the long side extends. The corridor below is defined for every p.
  vec2 p = (uv - 0.5) * vec2(uAspect, 1.0) / min(uAspect, 1.0);
  float px = 1.0 / min(uResolution.x, uResolution.y);

  float r = max(max(abs(p.x), abs(p.y)), 0.004);                 // square "radius": the walls are the four sides of a box
  float z = 0.35 / r;                                            // depth along the corridor
  bool sideWall = abs(p.x) > abs(p.y);
  float a = sideWall ? p.y / p.x : p.x / p.y;                    // position across the wall, -1..1
  float wall = sideWall ? (p.x > 0.0 ? 0.0 : 1.0) : (p.y > 0.0 ? 2.0 : 3.0);

  // Idle drift from uTime, audio ADDED to the offset (never multiply uTime by audio).
  float s = z + uTime * u_speed * 2.0 + uKick * u_pulse * 0.6;
  float fz = max(px * 0.35 / (r * r), 1e-4);                     // pixel footprint along z (d z / d r * pixel)
  float W = u_streak * (0.25 + 0.12 * z) + fz;                   // slit-scan exposure grows with depth, plus the pixel footprint

  float B = (a * 0.5 + 0.5) * float(u_bands);                    // integer slider: cast before float math
  float h = fcHash(vec2(floor(B), wall));
  float across = smoothstep(0.0, 0.08, fract(B)) * smoothstep(1.0, 0.92, fract(B));   // dark gap between ribbons
  float u = s * (0.5 + 0.6 * h) + h * 11.0;
  float along = fcBox(fract(u), W * (0.5 + 0.6 * h), 0.0, 0.15 + 0.5 * h);
  vec3 col = fcPal(u_hue + h * 0.25) * across * along * 1.3;

  // Ink-in-water flares inside the walls: warped noise, thresholded into cloud + hot core.
  vec2 q = vec2(a * 1.6 + wall * 3.7, s * 0.09 + uTime * 0.05);
  vec2 w = vec2(fcFbm(q + 3.1), fcFbm(q + 7.3)) - 0.5;
  float n = fcFbm(q * 1.2 + w * (1.3 + uKick * u_pulse));
  float thr = 0.58 - 0.08 * uKick * u_pulse - 0.06 * u_flare;     // a kick lowers the threshold: the cloud blooms
  float cloud = smoothstep(thr, thr + 0.2, n), core = smoothstep(thr + 0.14, thr + 0.4, n);
  vec3 wash = fcPal(u_hue + n * 0.5 + 0.1);
  vec3 hot = mix(wash, vec3(1.0, 0.82, 0.55), 0.65);
  vec3 fl = wash * cloud + hot * core * 1.5;
  fl = fl / (1.0 + 0.7 * fl);                                    // soft shoulder: a burst blooms hot, never clips to white
  col += fl * u_flare * 0.5;

  // Depth fog INSIDE the scene (far = dark) instead of a vignette, plus a glow at the vanishing point.
  col *= mix(1.0, smoothstep(0.0, 0.5, r), 0.85);
  col += fcPal(u_hue + 0.1) * (0.004 / (r * r + 0.02)) * (0.4 + uEnergy);
  col *= 0.6 + uEnergy * 0.8;                                    // idle base + audio on top
  return vec4(min(col, vec3(1.5)) * 0.3, 1.0);                   // low linear values: the engine lifts shadows for you
}
`,
  },
];

export const GUIDE_MARKDOWN = `# VJFX mode authoring guide

You are building a Tier 1 VJFX mode: a folder with \`manifest.json\` + \`shader.frag\` (+ MIT \`LICENSE\`). Call **get_mode_schema** for the exact contract; this guide is about making modes that look *good*, not merely compile.

## The loop (do not skip it)
1. **Brief → plan**: write down the focal point, 3+ depth cues, a 3–4 colour palette, and what the kick / bass / energy each do.
2. **scaffold_mode** → **write_mode_files** (validated) → **validate_mode**.
3. **preview_mode** (TEST engine). Look at the image. Be your own art director: is there a focal point, depth, contrast, a believable palette? Does the kick scenario differ visibly from calm?
4. **Revise and preview again — at least twice.** Change one or two things per round and say which flaws you are fixing.
5. **review_mode**, then **check_mode_quality**: fix every error and warning until \`pass\` is true (full bleed at 16:9 and 9:16, an idle look in silence, 60 fps, Mode/Dynamics-only controls, licensing). Read the matching recipe (\`vjfx://recipes/index\`) before you write, not after.
6. Finish only when the gates pass *and* the image meets the brief.

## Contract recap
- Entry: \`vec4 render(vec2 uv)\`, \`uv\` in 0..1. No \`#version\`, \`main()\`, \`uniform\`, \`in/out\`.
- Always available: \`uResolution uTime uDt uAspect uFrame uSeed uKick uBass uMid uHigh uSub uSnare uHat uLevel uEnergy uOnset uBeatPhase uBeatDetected\`. Controls arrive as \`u_<key>\`; colours are linear \`vec3\`.
- **Control types in GLSL**: a slider whose min, max AND step are whole numbers (step >= 1) is an \`int\` uniform, as is every \`select\`; other sliders are \`float\`; \`check\` is \`bool\`; \`color\` is linear \`vec3\`. Mixing \`int\` with \`float\` is a compile error, so write \`float(u_rings)\` (this is the #1 compile failure; validate_mode cannot see it, preview_mode will).
- Controls live only in **Mode** and **Dynamics** (\`group\`). Dynamics: at most ${MODE_LIMITS.dynamicsKeys} keys.
- Compute aspect-correct space with \`(uv - 0.5) * vec2(uAspect, 1.0)\`.

## Depth techniques (what separates "weak" from "wow")
1. **Parallax layers.** Use 3–5 layers, back to front. Per layer: its own scale (\`1/(1+i*k)\`), drift speed proportional to nearness, own cell size. Far layers: softer, lower contrast, cooler and desaturated (aerial perspective). Near layers: sharper, brighter, fewer. Composite with \`col = mix(col, layer.rgb, layer.a)\` or additively for light.
2. **Polar tunnels with per-ring variation.** \`z = 1.0/r + uTime*speed\`, \`ring = floor(z*density)\`, \`h = hash(ring)\`. Use \`h\` for width, hue offset, segment count (an *integer*, or the angular seam shows), spin direction. A tunnel where every ring is identical reads as a flat texture. Fade towards the vanishing point (\`smoothstep(0.0, 0.45, r)\`).
3. **Cheap volumetric glow.** Three levers: \`k/(d*d+eps)\` for a tight core, \`exp(-d*s)\` for a wide halo, and a fixed 12–16-tap march from the pixel towards a light sampling an occluder density (god-rays). Sum light additively in low linear values (see Output levels).
4. **Feedback trails.** Set \`"render": {"feedback": true}\`; sample \`uPrevFrame\` at a slightly rotated/zoomed uv (advection), multiply by \`clamp(decay, 0.0, 0.97)\`, add this frame's emitters, then \`min(col, vec3(4.0))\`. Never let decay reach 1.0 (or add audio to it unclamped): energy accumulates and the screen whites out. Frame 1 is black. Only one feedback buffer exists.
5. **Palette.** Prefer a cosine palette \`0.5+0.5*cos(6.28318*(t+vec3(0,.33,.67)))\` driven by *one* varying value, or 2–3 hues plus a single accent. Keep 30–50% of the frame near-black (values < 0.01) so highlights read as light. Avoid full-rainbow, full-saturation fields.
6. **Output levels (measured, important).** The engine applies its own display curve AFTER \`render()\` that lifts shadows hard. Measured on a default-settings engine, a flat linear value v you return shows as: 0.00 → 2% grey, 0.02 → 22%, 0.05 → 37%, 0.1 → 52%, 0.2 → 67%, 0.4 → 80%, 0.8 → 89%, 1.6 → 94%. So: **do not tone-map or gamma-encode yourself** (\`1-exp(-c*k)\`, \`pow(c,1/2.2)\` and exposure > 1 give washed-out pastel images with no blacks). Author in a low linear range: backgrounds 0.000–0.005, mid structure 0.02–0.1, highlights 0.2–0.5, rare peaks up to ~1. Check the preview histogram by eye: you want real near-black areas and small bright highlights. Clamp runaway sums with \`min(col, vec3(1.5))\`. (The user's Look/tone settings are applied on top of this.)
7. **Audio-reactive envelopes and easing.** \`uKick/uBass/uHat/...\` are already envelopes (0..1). Shape them: \`pow(uKick, 2.0)\` for punch, \`smoothstep\` for thresholds. Rules: (a) **add** audio to offsets, never multiply \`uTime\` by it (the scene jumps); (b) give each band one job (kick → flash/zoom 2–6%, bass → scale/brightness, hat → sparkle, energy → density/speed *offset*); (c) tempo-sync with \`uBeatPhase\` and ease it: \`1.0 - pow(1.0 - uBeatPhase, 3.0)\`; (d) calm and drop must look clearly different.
8. **Performance budget.** Balanced tier targets 60 fps = 16.7 ms/frame (soft warn at ${MODE_LIMITS.frameSoftMs} ms; sustained or huge frames get the mode **quarantined**). Keep loops constant-bounded and ≤ ~24 iterations, fbm ≤ 4 octaves, nested loops ≤ 8×8, no per-pixel \`pow\` chains in loops. Prefer analytic falloffs over marching. Heavy mode? set \`render.resolutionScale\` to 0.75. **preview_mode** reports median/min fps and a verdict; trust it over intuition.

## Self-critique checklist (use it on every preview)
- Read lookWarnings in the preview result FIRST. They are measured luminance statistics of the displayed image (washed out / flat / too dim / blown out), not opinions. Never claim "real blacks" or "strong contrast" while a warning says otherwise; fix the warning and preview again.
- Focal point: where does the eye land first? Is it where you want?
- Depth: count the cues (scale falloff, fog/value, parallax, blur, overlap). Fewer than 3 → add.
- Contrast: real blacks, real highlights, no mid-grey wash. Centre not blown out.
- Palette: ≤ 4 hues, one accent. Colours harmonise with the brief.
- Variation: no obviously identical repeats; something breaks the pattern.
- Audio: kick frame ≠ calm frame ≠ drop frame (use contact_sheet).
- Cost: fps verdict holds; compile state ok; not quarantined.

## Resources and tools
Premium-look recipes: \`vjfx://recipes/index\` (full bleed at every aspect, the 60 fps budget, audio idle states, colour and halation, fire / light trails / flares, seamless wrapping, preset design, licensing). Read the ones that match your brief before you write the shader.

Examples (MIT, small, original): \`vjfx://examples/example-polar-rings\`, \`vjfx://examples/example-cheap-glow\`, \`vjfx://examples/example-trail-orbits\`, \`vjfx://examples/example-full-bleed-corridor\`. Tools: scaffold_mode, write_mode_files, validate_mode, review_mode (static gates), start_preview_engine, preview_mode, check_mode_quality (measured gates: full bleed at 16:9 and 9:16, idle look, fps), set_active_mode, get_engine_stats, set_audio_scenario, trigger_reload. Auto director: plan_session, run_director_take, render_formats, draft_metadata, get_director_style, set_director_style (licensed audio only; TEST engine only).
`;

export type McpResource = { uri: string; name: string; title: string; description: string; mimeType: string };
const exampleText = (e: GuideExample) =>
  `# ${e.title}\n\nTeaches: ${e.teaches}.\n\n## manifest.json\n\`\`\`json\n${JSON.stringify(e.manifest, null, 2)}\n\`\`\`\n\n## shader.frag\n\`\`\`glsl\n${e.shader}\`\`\`\n`;

export const MCP_RESOURCES: McpResource[] = [
  { uri: 'vjfx://guide/authoring', name: 'authoring-guide', title: 'VJFX mode authoring guide', description: 'Depth, glow, feedback, palette, audio-reactive and performance techniques, plus a self-critique checklist.', mimeType: 'text/markdown' },
  ...RECIPES.map((r) => ({ uri: RECIPE_URI(r.id), name: `recipe-${r.id}`, title: r.title, description: r.summary, mimeType: 'text/markdown' })),
  ...GUIDE_EXAMPLES.map((e) => ({ uri: `vjfx://examples/${e.id}`, name: e.id, title: e.title, description: `Example mode (MIT). Teaches: ${e.teaches}.`, mimeType: 'text/markdown' })),
];

export function readResource(uri: string): { uri: string; mimeType: string; text: string } | null {
  if (uri === 'vjfx://guide/authoring') return { uri, mimeType: 'text/markdown', text: GUIDE_MARKDOWN };
  const rec = RECIPES.find((r) => uri === RECIPE_URI(r.id));
  if (rec) return { uri, mimeType: 'text/markdown', text: rec.markdown };
  const ex = GUIDE_EXAMPLES.find((e) => uri === `vjfx://examples/${e.id}`);
  return ex ? { uri, mimeType: 'text/markdown', text: exampleText(ex) } : null;
}

export type McpPromptDef = { name: string; title: string; description: string; arguments: { name: string; description: string; required?: boolean }[] };
export const MCP_PROMPTS: McpPromptDef[] = [
  { name: 'build-mode', title: 'Build a VJFX mode (iterate with previews)', description: 'Scaffold, write, validate, preview, critique the image against the brief, and revise at least twice.',
    arguments: [
      { name: 'brief', description: 'What the mode should look like and how it should react to music.', required: true },
      { name: 'id', description: 'kebab-case mode id (default: derived from the brief).' },
    ] },
  { name: 'polish-mode', title: 'Polish an existing VJFX mode to premium standard', description: 'Review a mode against the premium recipes and the measured gates, then fix what the gates find without changing its character.',
    arguments: [{ name: 'id', description: 'Mode id (folder name) to polish.', required: true }, { name: 'goal', description: 'What should feel better (e.g. "more cinematic", "runs cooler").' }] },
  { name: 'authoring-guide', title: 'VJFX authoring guide', description: 'The depth / glow / feedback / palette / audio / performance guide as a prompt.', arguments: [] },
];

export function getPrompt(name: string, args: Record<string, unknown> = {}): { description: string; messages: { role: 'user'; content: { type: 'text'; text: string } }[] } | null {
  if (name === 'authoring-guide') {
    return { description: 'VJFX authoring guide', messages: [{ role: 'user', content: { type: 'text', text: GUIDE_MARKDOWN } }] };
  }
  if (name === 'polish-mode') {
    const id = String(args.id ?? '').trim() || '(ask which mode)';
    const goal = String(args.goal ?? '').trim();
    const text = `Polish the VJFX mode "${id}" to premium standard${goal ? `. Goal: ${goal}` : ''}. Keep its character and its control keys (players have saved presets that use them).

1. Read vjfx://recipes/index and the recipes that apply (always full-bleed, performance-budget, audio-reactivity, colour-and-halation).
2. review_mode, then check_mode_quality (16:9 and 9:16). Write down every finding.
3. Fix errors, then warnings, one theme at a time (full bleed, then budget, then idle look, then presets). After each fix: validate_mode, check_mode_quality.
4. preview_mode with contact_sheet=true and critique calm | kick | drop as an art director. Make at most two more passes for the goal.
5. Report: findings before and after, fps before and after, what changed in the shader, and any control you added (new controls need defaults that reproduce the old look). Previews run on the TEST engine only.`;
    return { description: `Polish "${id}"`, messages: [{ role: 'user', content: { type: 'text', text } }] };
  }
  if (name !== 'build-mode') return null;
  const brief = String(args.brief ?? '').trim() || '(no brief given: ask the user what they want before writing any code)';
  const id = String(args.id ?? '').trim();
  const text = `Build a VJFX mode that matches this brief:

${brief}
${id ? `\nUse the mode id "${id}".\n` : ''}
Work in this exact loop and report each step briefly:

1. Read the guide resource vjfx://guide/authoring and call get_mode_schema. Read vjfx://recipes/index and the recipes that match the brief (always: full-bleed, performance-budget, audio-reactivity). Skim vjfx://examples/example-full-bleed-corridor and the other examples if relevant.
2. PLAN in 5 lines: focal point, at least 3 depth cues, palette (3–4 colours + 1 accent), what kick / bass / hat / energy each drive, and the cost plan.
3. scaffold_mode, then write_mode_files with the manifest and shader. Controls only in Mode and Dynamics.
4. validate_mode, then review_mode. Fix every error and warning (each finding names a fix and a recipe).
5. start_preview_engine (idempotent), then preview_mode with scenario "kick". Then preview_mode with contact_sheet=true to see calm | kick | drop.
6. CRITIQUE the image against the brief as a harsh art director: focal point, depth, contrast, palette, variation, audio response, banding, blown-out areas. List the 3 worst problems.
7. REVISE the shader to fix those problems and preview again. Do this at least TWICE (three previews total minimum). Never repeat an unchanged preview.
8. Run check_mode_quality. It renders 16:9 and 9:16, measures fps (median >= 57 on the Balanced tier) and the idle look, and flags bars, dark edges and vignettes. Fix every finding and run it again until pass is true. If fps is short, cut cost (loops, octaves, layers, then render.resolutionScale).
9. Finish with: the final image, fps numbers, what changed between iterations, and any controls worth tweaking. Do not touch the official VJFX app: previews run on the TEST engine only.`;
  return { description: `Build "${id || 'a new mode'}" with preview iteration`, messages: [{ role: 'user', content: { type: 'text', text } }] };
}
