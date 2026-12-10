// MCP quality gates and premium-mode recipes: pure checks in src/modes/mcpQuality.ts, the review_mode and
// check_mode_quality tools (run against the mock engine, which executes the real page-side JS), and the recipe resources.
import { describe, test, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BLEED, BUDGET, FINDING_CATALOG, boundaryFindings, budgetFindings, edgeBands, estimateLoopCost, fullBleedFindings, idleFindings,
  applyHostLoad, hostBusyFinding, licensingFindings, presetFindings, shaderHeuristics, staticPerfFindings, staticReview, vignetteRatio, type EdgeProfile,
} from '../src/modes/mcpQuality';
import { checkModeQuality, parseAspects, reviewMode, CHECK_ASPECTS } from '../src/modes/mcpEngine';
import { callTool, handleRpc, MCP_TOOLS } from '../src/modes/mcpServer';
import { GUIDE_EXAMPLES, MCP_RESOURCES, readResource } from '../src/modes/mcpGuide';
import { RECIPES } from '../src/modes/mcpRecipes';
import { lintBody } from '../src/modes/glsl';
import { validateManifest, type ModeManifest } from '../src/modes/manifest';
import { scaffold, writeModeFiles } from '../src/modes/mcpTools';
import { startMockEngine } from './helpers/mockEngine';
import { StdioClient } from './helpers/mcpStdioClient';

const tmpDirs: string[] = [];
const tmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vjfx-mcpq-')); tmpDirs.push(d); return d; };
afterEach(() => { for (const d of tmpDirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ } } });

/** Build an EdgeProfile from a luma(x, y) function on a w x h grid, the way the page-side EDGE_STATS does. */
function profile(w: number, h: number, luma: (fx: number, fy: number, x: number, y: number) => number): EdgeProfile {
  const rowMean = new Array(h).fill(0), rowMax = new Array(h).fill(0), colMean = new Array(w).fill(0), colMax = new Array(w).fill(0);
  let cs = 0, cn = 0, ts = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const l = luma(x / w, y / h, x, y);
    rowMean[y] += l / w; colMean[x] += l / h; ts += l;
    rowMax[y] = Math.max(rowMax[y], l); colMax[x] = Math.max(colMax[x], l);
    if (x >= w * 0.25 && x < w * 0.75 && y >= h * 0.25 && y < h * 0.75) { cs += l; cn++; }
  }
  return { w, h, rowMean, rowMax, colMean, colMax, centerMean: cs / cn, meanLuma: ts / (w * h) };
}
/** A lit, textured picture (full bleed). */
const lit = (x: number, y: number) => 0.18 + 0.25 * (((x * 7 + y * 13) % 5) / 5);
const P169 = (f: (fx: number, fy: number, x: number, y: number) => number) => profile(128, 72, f);
const P916 = (f: (fx: number, fy: number, x: number, y: number) => number) => profile(72, 128, f);

describe('full-bleed measurement', () => {
  test('a picture that reaches every edge is clean at both aspects', () => {
    expect(fullBleedFindings('16:9', [P169((_a, _b, x, y) => lit(x, y)), P169((_a, _b, x, y) => lit(y, x))])).toEqual([]);
    expect(fullBleedFindings('9:16', [P916((_a, _b, x, y) => lit(x, y))])).toEqual([]);
  });

  test('sparse content (a thin ring on black) cut off by bars is still caught, via the peaks behind the band', () => {
    // mean luma of every row stays well under BLEED.contentMean, but each row behind the bars holds bright ring pixels
    const rings = (fx: number, fy: number) => {
      if (fy < 0.2 || fy > 0.8) return 0.02;
      const d = Math.hypot((fx - 0.5) * 1.78, fy - 0.5);
      return Math.abs(d - 0.3) < 0.02 || Math.abs(d - 0.12) < 0.012 ? 0.7 : 0.02;
    };
    const f = fullBleedFindings('16:9', [P169((fx, fy) => rings(fx, fy)), P169((fx, fy) => rings(fx, fy))]);
    expect(f.map((x) => x.code)).toContain('fullbleed.letterbox');
    expect(BLEED.contentPeak).toBeGreaterThan(BLEED.darkMax);
    // an all-dark frame (quiet moment) is still not a bar
    expect(fullBleedFindings('16:9', [P169(() => 0.02)])).toEqual([]);
  });

  test('top + bottom black bars are an error that names the aspect and tells the AI how to fix it', () => {
    const letterbox = (fy: number, x: number, y: number) => (fy < 0.125 || fy >= 0.875 ? 0.02 : lit(x, y));
    const f = fullBleedFindings('16:9', [P169((_a, fy, x, y) => letterbox(fy, x, y)), P169((_a, fy, x, y) => letterbox(fy, x + 3, y))]);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ level: 'error', code: 'fullbleed.letterbox', aspect: '16:9', recipe: 'vjfx://recipes/full-bleed' });
    expect(f[0].message).toContain('letterbox');
    expect(f[0].message).toContain('top 13%');
    expect(f[0].fix).toContain('uAspect');
    const bands = edgeBands(P169((_a, fy, x, y) => letterbox(fy, x, y)));
    expect(bands.map((b) => b.side).sort()).toEqual(['bottom', 'top']);
    expect(bands.every((b) => b.hard)).toBe(true);
  });

  test('left + right bars are pillarbox; a single dark side is only a warning', () => {
    const pb = (fx: number, x: number, y: number) => (fx < 0.12 || fx >= 0.88 ? 0.02 : lit(x, y));
    const p = fullBleedFindings('9:16', [P916((fx, _b, x, y) => pb(fx, x, y))]);
    expect(p.map((x) => [x.level, x.code])).toEqual([['error', 'fullbleed.letterbox']]);
    expect(p[0].message).toContain('pillarbox');
    const sky = fullBleedFindings('16:9', [P169((_a, fy, x, y) => (fy < 0.2 ? 0.02 : lit(x, y)))]);
    expect(sky.map((x) => [x.level, x.code])).toEqual([['warning', 'fullbleed.dark-edge']]);
    expect(sky[0].message).toContain('top');
  });

  test('false positives that matter: a dim frame, a thin line, and a bar that is lit in one capture are not flagged', () => {
    expect(fullBleedFindings('16:9', [P169(() => 0.03)])).toEqual([]);                                   // whole picture dark: lookWarnings territory
    expect(fullBleedFindings('16:9', [P169((_a, fy, x, y) => (fy < 0.01 ? 0.02 : lit(x, y)))])).toEqual([]); // 1 px row, under the 3% floor
    const bars = P169((_a, fy, x, y) => (fy < 0.125 || fy >= 0.875 ? 0.02 : lit(x, y)));
    expect(fullBleedFindings('16:9', [bars, P169((_a, _b, x, y) => lit(x, y))])).toEqual([]);              // geometry must be dark in EVERY capture
    expect(fullBleedFindings('16:9', [])).toEqual([]);
  });

  test('a bar with stray sparks is still a bar, a bright line through it is not', () => {
    const sparks = P169((_a, fy, x, y) => (fy < 0.125 || fy >= 0.875 ? (x % 31 === 0 ? 0.15 : 0.02) : lit(x, y)));
    expect(fullBleedFindings('16:9', [sparks])[0]?.code).toBe('fullbleed.letterbox');
    const bright = P169((_a, fy, x, y) => (fy < 0.125 || fy >= 0.875 ? (x % 3 === 0 ? 0.6 : 0.02) : lit(x, y)));
    expect(fullBleedFindings('16:9', [bright])).toEqual([]);
  });

  test('frame-like vignette: all four edges far below a lit centre', () => {
    const vig = (fx: number, fy: number) => { const r = Math.hypot(fx - 0.5, fy - 0.5) / 0.7071; return Math.max(0.03, 0.55 * (1 - r * r * 1.2)); };
    const pr = P169((fx, fy) => vig(fx, fy));
    expect(vignetteRatio(pr)!).toBeLessThan(BLEED.vignetteRatio);
    const f = fullBleedFindings('16:9', [pr]);
    expect(f.map((x) => x.code)).toEqual(['fullbleed.vignette']);
    expect(f[0].fix).toContain('depth fog');
    expect(vignetteRatio(P169((_a, _b, x, y) => lit(x, y)))!).toBeGreaterThan(0.8);
    expect(vignetteRatio(P169(() => 0.05))).toBeNull(); // dim centre: not judged
  });
});

describe('idle and budget findings', () => {
  test('an empty near-silent frame is flagged; a lit one is not', () => {
    expect(idleFindings({ p95: 0.05, meanLuma: 0.02, nearBlackPct: 99 }, { meanLuma: 0.3 })[0]).toMatchObject({ code: 'audio.idle-empty', level: 'warning' });
    expect(idleFindings({ p95: 0.4, meanLuma: 0.2, nearBlackPct: 60 }, { meanLuma: 0.3 })).toEqual([]);
    expect(idleFindings({ p95: 0.4, meanLuma: 0.2, nearBlackPct: 60 }, { meanLuma: 0.2 })[0]?.code).toBe('audio.no-response');
    expect(idleFindings(undefined, undefined)).toEqual([]);
  });

  test('host load is reported only when it is above the core count', () => {
    expect(hostBusyFinding(3, 10)).toBeNull();
    expect(hostBusyFinding(25.84, 10)).toMatchObject({ level: 'info', code: 'perf.host-busy' });
    expect(hostBusyFinding(NaN, 10)).toBeNull();
  });

  test('a busy machine turns fps failures into inconclusive notes instead of failing the mode', () => {
    const slow = budgetFindings({ medianFps: 37, minFps: 20, medianFrameMs: 27, p95FrameMs: 41, over20msPct: 90 });
    expect(slow.map((x) => x.level)).toEqual(['error']);
    const busy = applyHostLoad(slow, 24, 10);
    expect(busy.fpsVerified).toBe(false);
    expect(busy.findings.map((x) => `${x.level}:${x.code}`)).toEqual(['info:perf.over-budget', 'info:perf.host-busy']);
    expect(busy.findings[0].message).toContain('Inconclusive');
    const quiet = applyHostLoad(slow, 2, 10);
    expect(quiet.fpsVerified).toBe(true);
    expect(quiet.findings.map((x) => x.level)).toEqual(['error']);
    expect(applyHostLoad([], 30, 10)).toEqual({ findings: [], fpsVerified: true });
  });

  test('fps verdicts: ok, below 60, well under, and hitches, each with a concrete fix', () => {
    const ok = { medianFps: 59.5, minFps: 50, medianFrameMs: 16.8, over20msPct: 1 };
    expect(budgetFindings(ok)).toEqual([]);
    const warn = budgetFindings({ ...ok, medianFps: 52, medianFrameMs: 19.2 });
    expect(warn.map((x) => x.code)).toEqual(['perf.below-60']);
    expect(warn[0].fix).toContain('resolutionScale');
    expect(budgetFindings({ ...ok, medianFps: 30, medianFrameMs: 33 })[0]).toMatchObject({ level: 'error', code: 'perf.over-budget' });
    expect(budgetFindings({ ...ok, p95FrameMs: 34, over20msPct: 12 }).map((x) => x.code)).toEqual(['perf.hitches']);
    expect(BUDGET.holdFps).toBe(57);
  });

  test('static loop cost multiplies nested loops and loops inside called functions', () => {
    expect(estimateLoopCost('vec4 render(vec2 uv){ for(int i=0;i<8;i++){ for(int j=0;j<8;j++){ } } return vec4(0.0); }').worst).toBe(64);
    const viaFn = `float fbm(vec2 p){ float s=0.0; for(int k=0;k<5;k++){ s+=p.x; } return s; }
vec4 render(vec2 uv){ float a=0.0; for(int i=0;i<48;i++){ a+=fbm(uv*float(i)); } return vec4(a); }`;
    expect(estimateLoopCost(viaFn).worst).toBe(240);
    expect(estimateLoopCost('// for(int i=0;i<999;i++){}\nvec4 render(vec2 uv){ return vec4(0.0); }').worst).toBe(1);
    expect(staticPerfFindings(viaFn).map((x) => x.code)).toEqual(['perf.loop-cost']);
    expect(staticPerfFindings(viaFn)[0].level).toBe('warning');
    const heavy = 'vec4 render(vec2 uv){ for(int i=0;i<64;i++){ for(int j=0;j<32;j++){ } } return vec4(0.0); }';
    expect(staticPerfFindings(heavy)[0]).toMatchObject({ level: 'error', code: 'perf.loop-cost', line: 1 });
    const taps = 'vec4 render(vec2 uv){ vec3 c=vec3(0.0);' + 'c+=texture(uPrevFrame,uv).rgb;'.repeat(13) + 'return vec4(c,1.0);}';
    expect(staticPerfFindings(taps).map((x) => x.code)).toEqual(['perf.feedback-taps']);
  });
});

describe('static review: controls, presets, shader heuristics, licensing', () => {
  const manifest = (over: Record<string, unknown> = {}) => {
    const raw: any = {
      schemaVersion: '1', apiVersion: '1.0', id: 'q-mode', name: 'Q Mode', version: '1.0.0', author: { name: 'T' }, license: 'MIT', tier: 'shader', entry: 'shader.frag',
      controls: [{ title: 'Shape', group: 'mode', ctls: [{ key: 'scale', type: 'slider', min: 0, max: 2, step: 0.01, default: 1 }, { key: 'hue', type: 'slider', min: 0, max: 1, step: 0.01, default: 0.5 }, { key: 'tint', type: 'color', default: '#ff8800' }] },
        { title: 'Motion', group: 'dynamics', ctls: [{ key: 'speed', type: 'slider', min: 0, max: 3, step: 0.01, default: 1 }] }],
      dynamicsKeys: ['speed'], ...over,
    };
    const v = validateManifest(structuredClone(raw), {});
    return { raw, m: v.manifest as ModeManifest };
  };

  test('controls land only in Mode and Dynamics on the exact engine projection', () => {
    const { raw, m } = manifest();
    const r = staticReview(raw, m, 'vec4 render(vec2 uv){ return vec4(0.0); }');
    expect(r.controls).toEqual({ total: 4, mode: 3, dynamics: 1, allInModeOrDynamics: true });
    expect(boundaryFindings(raw, m)).toEqual([]);
  });

  test('engine-section keys, engine-like titles and vignette / bars controls are called out', () => {
    const { raw, m } = manifest({
      look: { exposure: 2 }, camera: { fov: 40 }, post: {}, zzz: 1,
      controls: [{ title: 'Color', ctls: [{ key: 'vignette', label: 'Vignette', type: 'slider', min: 0, max: 1, default: 0.3 }, { key: 'bars', label: 'Letterbox bars', type: 'check' }] }],
      dynamicsKeys: undefined,
    });
    const f = boundaryFindings(raw, m);
    expect(f.filter((x) => x.code === 'controls.engine-section').map((x) => x.message.split('"')[1]).sort()).toEqual(['camera', 'look', 'post']);
    expect(f.find((x) => x.code === 'manifest.unknown-key')?.message).toContain('zzz');
    expect(f.find((x) => x.code === 'controls.section-title')?.message).toContain('"Color"');
    expect(f.filter((x) => x.code === 'fullbleed.control')).toHaveLength(2);
    expect(f.every((x) => x.fix.length > 10)).toBe(true);
  });

  test('a manifest that targets an engine group never gets as far as a projection (validate rejects it)', () => {
    const v = validateManifest({ ...manifest().raw, controls: [{ title: 'Look', group: 'look', ctls: [{ key: 'x', type: 'check' }] }] }, {});
    expect(v.ok).toBe(false);
    expect(v.issues[0].code).toBe('control.group');
    expect(boundaryFindings({ look: 1 }, null).map((x) => x.code)).toEqual(['controls.engine-section']);
  });

  test('preset design: none, thin, out of range, near-duplicates', () => {
    const none = manifest().m;
    expect(presetFindings(none).map((x) => x.code)).toEqual(['presets.none']);
    const { m } = manifest({ presets: {
      A: { scale: 1.9, hue: 0.1, speed: 2 },
      B: { scale: 1.9, hue: 0.11, speed: 2.05 },       // near-duplicate of A
      C: { scale: 7 },                                  // thin and out of range
    } });
    const codes = presetFindings(m).map((x) => x.code);
    expect(codes).toContain('presets.similar');
    expect(codes).toContain('presets.thin');
    expect(codes).toContain('presets.range');
    const good = manifest({ presets: { A: { scale: 0.4, hue: 0.1, speed: 0.3 }, B: { scale: 1.9, hue: 0.6, speed: 2.5 }, C: { scale: 1.0, hue: 0.9, speed: 1.2, tint: '#00ffcc' } } }).m;
    expect(presetFindings(good)).toEqual([]);
  });

  test('shader heuristics: bars, masks, fixed aspect, vignette, audio multiplies, Shadertoy', () => {
    const codes = (s: string) => shaderHeuristics(s).map((x) => x.code);
    expect(codes('vec4 render(vec2 uv){ vec2 p=uv-0.5; if (abs(p.y) > 0.3) return vec4(0.0, 0.0, 0.0, 1.0); return vec4(1.0); }')).toContain('fullbleed.hard-return');
    expect(codes('vec4 render(vec2 uv){ vec2 p=uv-0.5; vec3 c=vec3(1.0); c *= step(abs(p.y), 0.3); return vec4(c,1.0); }')).toContain('fullbleed.mask');
    expect(codes('vec4 render(vec2 uv){ float a = min(uAspect, 1.78); return vec4(a); }')).toContain('fullbleed.fixed-aspect');
    expect(codes('vec4 render(vec2 uv){ float a = clamp(uAspect, 0.5, 1.78); return vec4(a); }')).toContain('fullbleed.fixed-aspect');
    expect(codes('vec4 render(vec2 uv){ vec2 p = (uv - 0.5) * vec2(uAspect, 1.0) / min(uAspect, 1.0); return vec4(p, 0.0, 1.0); }')).toEqual([]); // cover space is the FIX
    expect(codes('vec4 render(vec2 uv){ float k = 16.0/9.0; return vec4(k); }')).toContain('fullbleed.fixed-aspect');
    expect(codes('vec4 render(vec2 uv){ vec3 col=vec3(1.0); col *= smoothstep(0.9, 0.3, length(uv - 0.5)); return vec4(col,1.0); }')).toContain('fullbleed.vignette-code');
    expect(codes('vec4 render(vec2 uv){ float z = uTime * uKick; return vec4(z); }')).toContain('audio.time-multiply');
    expect(codes('vec4 render(vec2 uv){ vec3 col=vec3(1.0); col *= uEnergy; return vec4(col,1.0); }')).toContain('audio.silence-black');
    expect(codes('// from shadertoy.com/view/abc\nvec4 render(vec2 uv){ return vec4(1.0); }')).toEqual([]); // comments are not code: licensing checks them separately
    expect(codes('vec4 render(vec2 uv){ return vec4(1.0); } // ok')).toEqual([]);
    const lines = shaderHeuristics('vec4 render(vec2 uv){\n float z = uTime * uKick;\n return vec4(z);\n}');
    expect(lines[0].line).toBe(2);
    // comments never produce code findings
    expect(codes('// if (abs(p.y) > 0.3) return vec4(0.0);\nvec4 render(vec2 uv){ return vec4(1.0); }')).toEqual([]);
  });

  test('licensing: restrictive and unknown licences, Shadertoy credit without provenance', () => {
    const lic = (license: string, src = '') => licensingFindings({ license }, src).map((x) => `${x.level}:${x.code}`);
    expect(lic('MIT')).toEqual([]);
    expect(lic('CC0-1.0')).toEqual([]);
    expect(lic('CC-BY-NC-SA-3.0')).toEqual(['error:licensing.restrictive']);
    expect(lic('GPL-3.0')).toEqual(['error:licensing.restrictive']);
    expect(lic('Whatever')).toEqual(['warning:licensing.unknown']);
    expect(lic('MIT', '// Based on https://www.shadertoy.com/view/XlfGRj by iq\nvec4 render(vec2 uv){ return vec4(0.0); }')).toEqual(['info:licensing.credit']);
    expect(lic('MIT', '// original work; technique after a public article, by iq\nvec4 render(vec2 uv){ return vec4(0.0); }')).toEqual([]);
    expect(shaderHeuristics('// CC BY-NC-SA\nvec4 render(vec2 uv){ return vec4(0.0); }')).toEqual([]);
  });

  test('the shipped examples pass their own gates with no errors and no warnings', () => {
    for (const e of GUIDE_EXAMPLES) {
      const v = validateManifest(structuredClone(e.manifest), {});
      expect(v.ok).toBe(true);
      const r = staticReview(e.manifest, v.manifest, e.shader);
      expect(r.findings.filter((x) => x.level !== 'info').map((x) => `${e.id}:${x.code}`)).toEqual([]);
      expect(r.controls.allInModeOrDynamics).toBe(true);
    }
    const corridor = GUIDE_EXAMPLES.find((e) => e.id === 'example-full-bleed-corridor')!;
    expect(Object.keys((corridor.manifest as any).presets)).toHaveLength(3);
    expect(lintBody(corridor.shader)).toEqual([]);
    expect(corridor.shader).toContain('uAspect');
  });
});

describe('recipes and findings stay in step with the code', () => {
  test('every finding code emitted anywhere is documented in the catalog (and the quality-gates recipe)', () => {
    const src = ['src/modes/mcpQuality.ts', 'src/modes/mcpEngine.ts'].map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    const emitted = new Set<string>();
    for (const m of src.matchAll(/(?:f\('(?:error|warning|info)',\s*|code:\s*)'((?:fullbleed|audio|perf|controls|manifest|presets|licensing)\.[a-z0-9-]+)'/g)) emitted.add(m[1]);
    expect(emitted.size).toBeGreaterThan(25);
    // validate_mode errors are re-emitted as manifest.<code>
    const catalog = new Set(FINDING_CATALOG.map((c) => c.code));
    for (const code of emitted) expect(catalog.has(code)).toBe(true);
    const gates = RECIPES.find((r) => r.id === 'quality-gates')!.markdown;
    for (const c of FINDING_CATALOG) expect(gates).toContain(`\`${c.code}\``);
    // ...and every documented code is really emitted
    for (const c of FINDING_CATALOG) if (!c.code.includes('<')) expect(src).toContain(`'${c.code}'`);
  });

  test('every vjfx:// reference in a recipe, a finding or a tool description resolves', () => {
    const texts = [...RECIPES.map((r) => r.markdown), ...FINDING_CATALOG.map((c) => c.meaning), ...MCP_TOOLS.map((t) => t.description), fs.readFileSync('src/modes/mcpQuality.ts', 'utf8'), fs.readFileSync('src/modes/mcpGuide.ts', 'utf8')];
    const uris = new Set<string>();
    for (const t of texts) for (const m of t.matchAll(/vjfx:\/\/(?:recipes|examples|guide)\/[a-z0-9-]+/g)) uris.add(m[0]);
    expect(uris.size).toBeGreaterThan(12);
    for (const u of uris) expect(readResource(u)?.text.length ?? 0).toBeGreaterThan(200);
    expect(MCP_RESOURCES.filter((r) => r.uri.startsWith('vjfx://recipes/'))).toHaveLength(RECIPES.length);
  });

  test('recipes are short, have a checklist, use the live numbers, and cover the brief topics', () => {
    expect(RECIPES.map((r) => r.id)).toEqual(['index', 'full-bleed', 'performance-budget', 'seamless-wrapping', 'fire-light-flares', 'audio-reactivity', 'colour-and-halation', 'preset-design', 'asset-licensing', 'quality-gates']);
    for (const r of RECIPES) {
      expect(r.markdown.length).toBeLessThan(14000);
      expect(r.markdown).toStartWith('# ');
      if (!['index', 'quality-gates', 'preset-design'].includes(r.id)) expect(r.markdown).toContain('## Checklist');
      expect(r.markdown).not.toContain('undefined');
      expect(r.markdown).not.toContain('${');
    }
    const by = (id: string) => RECIPES.find((r) => r.id === id)!.markdown;
    expect(by('performance-budget')).toContain(`${BUDGET.holdFps} fps`);
    expect(by('full-bleed')).toContain('9:16');
    expect(by('full-bleed')).toContain('Letterbox control');
    expect(by('audio-reactivity')).toContain('idle');
    expect(by('colour-and-halation')).toContain('gain');
    expect(by('asset-licensing')).toContain('CC BY-NC-SA');
    expect(by('asset-licensing')).toContain('CC0');
    expect(by('seamless-wrapping')).toContain('ping-pong');
    expect(by('fire-light-flares')).toContain('Stargate');
    expect(by('preset-design')).toContain('Never rename');
  });

  test('every GLSL snippet in the recipes is lint-clean for a Tier 1 body (only the missing render() is expected)', () => {
    let blocks = 0;
    for (const r of RECIPES) for (const m of r.markdown.matchAll(/```glsl\n([\s\S]*?)```/g)) {
      blocks++;
      const issues = lintBody(m[1]).filter((i) => i.code !== 'glsl.render');
      expect(issues.map((i) => `${r.id}: ${i.code} ${i.message}`)).toEqual([]);
      expect(m[1]).not.toMatch(/shadertoy/i);
    }
    expect(blocks).toBeGreaterThanOrEqual(8);
  });

  test('recipe snippets pass the static gates when assembled into one shader', () => {
    const body: string[] = [];
    for (const r of RECIPES) for (const m of r.markdown.matchAll(/```glsl\n([\s\S]*?)```/g)) body.push(m[1]);
    const shader = body.join('\n') + '\nvec4 render(vec2 uv) { return vec4(0.0, 0.0, 0.0, 1.0); }\n';
    expect(lintBody(shader).filter((i) => i.level === 'error')).toEqual([]);
    expect(shaderHeuristics(shader).filter((f) => f.code !== 'fullbleed.fixed-aspect' || false).map((f) => f.code)).toEqual([]);
    expect(estimateLoopCost(shader).worst).toBeLessThan(100);
  });
});

describe('review_mode and check_mode_quality tools', () => {
  function makeMode(root: string, id: string, shader: string, patch: (m: any) => void = () => {}) {
    expect(scaffold({ id, dir: root }).ok).toBe(true);
    const mf = JSON.parse(fs.readFileSync(path.join(root, id, 'manifest.json'), 'utf8'));
    patch(mf);
    const w = writeModeFiles({ id, dir: root, files: [{ file: 'manifest.json', contents: JSON.stringify(mf, null, 2) }, { file: 'shader.frag', contents: shader }], validate: false });
    expect(w.written.length).toBe(2);
  }
  const GOOD = 'vec4 render(vec2 uv) { vec2 p = (uv - 0.5) * vec2(uAspect, 1.0) / min(uAspect, 1.0); return vec4(vec3(0.05 + 0.05 * sin(p.x * 9.0 + uTime)) * (0.6 + uEnergy), 1.0); }\n';
  const BARS = 'vec4 render(vec2 uv) { vec2 p = (uv - 0.5) * vec2(uAspect, 1.0); if (abs(p.y) > 0.3) return vec4(0.0, 0.0, 0.0, 1.0); return vec4(0.2, 0.1, 0.05, 1.0); }\n';

  test('tools are advertised with strict schemas', () => {
    const r = MCP_TOOLS.find((t) => t.name === 'review_mode')!, c = MCP_TOOLS.find((t) => t.name === 'check_mode_quality')!;
    expect((r.inputSchema as any).required).toEqual(['id']);
    expect((c.inputSchema as any).required).toEqual(['id']);
    expect((c.inputSchema as any).properties.aspects.items.enum).toEqual(Object.keys(CHECK_ASPECTS));
  });

  test('review_mode finds the bars in source, passes a clean mode and never leaves the Modes folder', async () => {
    const root = tmpDir();
    makeMode(root, 'bars-mode', BARS);
    makeMode(root, 'good-mode', GOOD);
    const bad: any = reviewMode({ id: 'bars-mode', dir: root }).value;
    expect(bad.ok).toBe(true);
    expect(bad.pass).toBe(false);
    expect(bad.findings.map((f: any) => f.code)).toContain('fullbleed.hard-return');
    expect(bad.findings.find((f: any) => f.code === 'fullbleed.hard-return').line).toBe(1);
    expect(bad.controls.allInModeOrDynamics).toBe(true);
    const good: any = reviewMode({ id: 'good-mode', dir: root }).value;
    expect(good.counts.error).toBe(0);
    expect(good.findings.filter((f: any) => f.level === 'warning')).toEqual([]);
    // through the server dispatcher too
    const viaTool: any = await callTool('review_mode', { id: 'good-mode', dir: root });
    expect(viaTool.counts).toEqual(good.counts);
  });

  test('review_mode and check_mode_quality validate their inputs (no traversal, no throws)', async () => {
    const root = tmpDir();
    makeMode(root, 'good-mode', GOOD);
    for (const id of ['../good-mode', '/etc', 'a/../../b', '', '..', 'GOOD MODE', 'x'.repeat(200), 'good-mode/../../x']) {
      expect((reviewMode({ id, dir: root }).value as any).ok).toBe(false);
      expect(((await checkModeQuality({ id, dir: root })).value as any).ok).toBe(false);
    }
    for (const bad of [{ id: 42 }, { id: null }, { id: { x: 1 } }, {}] as any[]) {
      expect(((await callTool('review_mode', { ...bad, dir: root })) as any).ok).toBe(false);
    }
    expect(((await callTool('check_mode_quality', { id: 'good-mode', dir: root, aspects: { evil: 1 } })) as any).ok).toBe(false);
    // a symlink inside the Modes folder that points out is refused by the same guard the other tools use
    fs.symlinkSync(os.tmpdir(), path.join(root, 'sneaky'));
    expect((reviewMode({ id: 'sneaky', dir: root }).value as any).ok).toBe(false);
  });

  test('parseAspects is an allow-list: unknown shapes, raw sizes, non-strings and more than 4 are rejected', () => {
    expect(parseAspects(undefined)).toEqual({ ok: true, aspects: ['16:9', '9:16'] });
    expect(parseAspects(['9:16', '9:16', '1:1'])).toEqual({ ok: true, aspects: ['9:16', '1:1'] });
    for (const bad of [['3:1'], ['1920x1080'], [16], 'all', [], ['16:9', '9:16', '1:1', '21:9', '4:3'], ['__proto__'], ['constructor'], null as any]) {
      if (bad === null) { expect(parseAspects(bad).ok).toBe(true); continue; }
      expect(parseAspects(bad as any).ok).toBe(false);
    }
  });

  async function fixture(look: Parameters<Awaited<ReturnType<typeof startMockEngine>>['setLook']>[0], shader = GOOD) {
    const root = tmpDir();
    makeMode(root, 'q-mode', shader);
    const engine = await startMockEngine({ root });
    engine.setLook(look);
    return { root, engine };
  }

  test('a clean picture passes the measured gates at 16:9 and 9:16, returns ONE contact sheet and restores the engine', async () => {
    const { root, engine } = await fixture('contrasty');
    try {
      const before = { ...engine.P };
      const r = await checkModeQuality({ id: 'q-mode', dir: root, url: engine.url, seconds: 1 });
      const v: any = r.value;
      expect(v.ok).toBe(true);
      expect(v.findings.filter((f: any) => f.code.startsWith('fullbleed') || f.code === 'audio.idle-empty')).toEqual([]);
      expect(v.aspects.map((a: any) => [a.aspect, a.size, a.ok])).toEqual([['16:9', '640x360', true], ['9:16', '360x640', true]]);
      expect(r.images).toHaveLength(1);
      expect(r.images[0].mimeType).toBe('image/png');
      expect(v.images[0].shows).toContain('16:9 | 9:16');
      expect(v.restored.restored).toBe(true);
      expect(engine.P.mode).toBe(before.mode);
      expect(engine.P.qualityTier).toBe(before.qualityTier);
      expect(engine.P.resolutionScale).toBe(before.resolutionScale);
      // it rendered kick + drop at both aspects, and calm once, at the requested pixel sizes
      const stills = engine.events.filter((e) => e[0] === 'still').map((e) => `${e[1]}x${e[2]}`);
      expect(stills.filter((s) => s === '640x360')).toHaveLength(3);
      expect(stills.filter((s) => s === '360x640')).toHaveLength(2);
    } finally { await engine.close(); }
  }, 30000);

  test('letterbox bars at every aspect are an error with a fix; the fix verdict is a result, not a tool error', async () => {
    const { root, engine } = await fixture('letterbox', BARS);
    try {
      const r: any = (await checkModeQuality({ id: 'q-mode', dir: root, url: engine.url, seconds: 1, aspects: ['16:9', '9:16', '1:1'] })).value;
      expect(r.ok).toBe(true);
      expect(r.pass).toBe(false);
      const lb = r.findings.filter((f: any) => f.code === 'fullbleed.letterbox');
      expect(lb.map((f: any) => f.aspect)).toEqual(['16:9', '9:16', '1:1']);
      expect(lb[0].fix).toContain('uAspect');
      expect(r.findings.map((f: any) => f.code)).toContain('fullbleed.hard-return'); // the static half names the line
      expect(r.findings[0].level).toBe('error');                                       // errors first
      expect(r.next).toContain('until pass is true');
      // over JSON-RPC: isError stays false for a failing verdict
      const rpc = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_mode_quality', arguments: { id: 'q-mode', dir: root, url: engine.url, seconds: 1 } } });
      expect((rpc!.result as any).isError).toBe(false);
      expect((rpc!.result as any).content.map((b: any) => b.type)).toEqual(['text', 'image']);
    } finally { await engine.close(); }
  }, 30000);

  test('bars that only appear at 9:16 are reported for 9:16 and not for 16:9', async () => {
    const { root, engine } = await fixture('portrait-bars');
    try {
      const r: any = (await checkModeQuality({ id: 'q-mode', dir: root, url: engine.url, seconds: 1 })).value;
      const lb = r.findings.filter((f: any) => f.code === 'fullbleed.letterbox');
      expect(lb.map((f: any) => f.aspect)).toEqual(['9:16']);
      expect(r.aspects.find((a: any) => a.aspect === '16:9').ok).toBe(true);
      expect(r.aspects.find((a: any) => a.aspect === '9:16').darkBands.join(' ')).toContain('top');
    } finally { await engine.close(); }
  }, 30000);

  test('pillarbox, vignette and empty-idle looks are each reported', async () => {
    for (const [look, code] of [['pillarbox', 'fullbleed.letterbox'], ['vignette', 'fullbleed.vignette'], ['calm-black', 'audio.idle-empty']] as const) {
      const { root, engine } = await fixture(look);
      try {
        const r: any = (await checkModeQuality({ id: 'q-mode', dir: root, url: engine.url, seconds: 1, aspects: ['16:9'] })).value;
        expect(r.findings.map((f: any) => f.code)).toContain(code);
      } finally { await engine.close(); }
    }
  }, 60000);

  test('official engine, bad aspects and bad sizes make no engine call; size and seconds are clamped', async () => {
    const { root, engine } = await fixture('contrasty');
    try {
      const o: any = (await checkModeQuality({ id: 'q-mode', dir: root, url: 'http://127.0.0.1:5300' })).value;
      expect(o).toMatchObject({ ok: false, code: 'official-engine' });
      const bad: any = (await checkModeQuality({ id: 'q-mode', dir: root, url: engine.url, aspects: ['7:3'] })).value;
      expect(bad.ok).toBe(false);
      expect(engine.evals).toBe(0);
      const big: any = (await checkModeQuality({ id: 'q-mode', dir: root, url: engine.url, aspects: ['9:16'], size: 99999, seconds: 1 })).value;
      expect(big.aspects[0].size).toBe('720x1280');
      const small: any = (await checkModeQuality({ id: 'q-mode', dir: root, url: engine.url, aspects: ['1:1'], size: 1, seconds: 1 })).value;
      expect(small.aspects[0].size).toBe('240x240');
    } finally { await engine.close(); }
  }, 30000);

  test('unknown mode, unknown control and engine without debug hooks give actionable errors, not crashes', async () => {
    const { root, engine } = await fixture('contrasty');
    try {
      const unk: any = (await checkModeQuality({ id: 'q-mode', dir: root, url: engine.url, seconds: 1, controls: { nope: 1 } })).value;
      expect(unk.warnings.join(' ')).toContain('unknown control "nope"');
    } finally { await engine.close(); }
    const root2 = tmpDir();
    makeMode(root2, 'q-mode', GOOD);
    const noHooks = await startMockEngine({ root: root2, debugHooks: false });
    try {
      const r: any = (await checkModeQuality({ id: 'q-mode', dir: root2, url: noHooks.url })).value;
      expect(r.ok).toBe(false);
      expect(r.error).toContain('debugHooks');
    } finally { await noHooks.close(); }
  }, 30000);

  test('preview_mode reports full bleed on its 16:9 frame without returning the raw profile', async () => {
    const { root, engine } = await fixture('letterbox', BARS);
    try {
      const { previewMode } = await import('../src/modes/mcpEngine');
      const v: any = (await previewMode({ id: 'q-mode', dir: root, url: engine.url, seconds: 1 })).value;
      expect(v.fullBleed.ok).toBe(false);
      expect(v.fullBleed.findings[0].code).toBe('fullbleed.letterbox');
      expect(v.next).toContain('FIX the fullBleed findings');
      expect(JSON.stringify(v)).not.toContain('rowMean');
    } finally { await engine.close(); }
  }, 30000);

  test('over stdio: review_mode and check_mode_quality work from a Claude-style client', async () => {
    const { root, engine } = await fixture('contrasty');
    const c = new StdioClient({ VJFX_MODES_DIR: root, VJFX_ENGINE_URL: engine.url });
    try {
      await c.handshake('2025-03-26');
      const rv = await c.request('tools/call', { name: 'review_mode', arguments: { id: 'q-mode' } });
      expect(rv.result.isError).toBe(false);
      expect(JSON.parse(rv.result.content[0].text).controls.allInModeOrDynamics).toBe(true);
      const cq = await c.request('tools/call', { name: 'check_mode_quality', arguments: { id: 'q-mode', seconds: 1 } });
      expect(cq.result.content.map((b: any) => b.type)).toEqual(['text', 'image']);
      const out = JSON.parse(cq.result.content[0].text);
      expect(out.aspects).toHaveLength(2);
      expect(JSON.stringify(cq.result.structuredContent)).not.toContain(cq.result.content[1].data.slice(0, 40));
      const prompt = await c.request('prompts/get', { name: 'polish-mode', arguments: { id: 'q-mode', goal: 'more cinematic' } });
      expect(prompt.result.messages[0].content.text).toContain('check_mode_quality');
      expect(prompt.result.messages[0].content.text).toContain('more cinematic');
      const res = await c.request('resources/read', { uri: 'vjfx://recipes/full-bleed' });
      expect(res.result.contents[0].text).toContain('Cover-normalised space');
    } finally { await c.close(); await engine.close(); }
  }, 40000);
});
