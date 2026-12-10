// VJFX user modes: the Mode SDK v1.0 GLSL contract. VJFX owns the preamble
// (version, precision, in/out, SDK + control uniforms) and the trailer
// (`main` calls the author's `vec4 render(vec2 uv)`), so authors / LLMs write
// one function and never touch WebGL state. `#line 1` before the body makes
// compiler logs report the author's own line numbers.
// Original MIT-licensed work for VJFX.
import { MODE_LIMITS } from './limits';
import { allControls, glslTypeOf, type ModeManifest } from './manifest';

/** SDK uniforms every Tier 1 shader can read (documented by the get_mode_schema tool). */
export const SDK_UNIFORMS: readonly [string, string][] = [
  ['vec2', 'uResolution'], ['float', 'uTime'], ['float', 'uDt'], ['float', 'uAspect'], ['int', 'uFrame'], ['float', 'uSeed'],
  ['float', 'uKick'], ['float', 'uBass'], ['float', 'uMid'], ['float', 'uHigh'], ['float', 'uSub'], ['float', 'uSnare'],
  ['float', 'uHat'], ['float', 'uLevel'], ['float', 'uEnergy'], ['float', 'uOnset'], ['float', 'uBeatPhase'], ['bool', 'uBeatDetected'],
];
export const PREV_FRAME_UNIFORM = 'uPrevFrame';
export const ENTRY_LABEL = 'shader.frag';

export type BuildOptions = {
  feedback?: boolean;
  /** Manifest controls -> `uniform <type> u_<key>;` */
  controls?: Pick<ModeManifest, 'controls'> | null;
  /** Extra uniform declarations (compiled-in built-in packages only; never user packages). */
  internalUniforms?: string;
};

export function buildPreamble(opts: BuildOptions = {}): string {
  const lines = ['#version 300 es', 'precision highp float;', 'precision highp int;', 'in vec2 vUv;', 'out vec4 fragColor;'];
  for (const [t, n] of SDK_UNIFORMS) lines.push(`uniform ${t} ${n};`);
  if (opts.feedback) lines.push(`uniform sampler2D ${PREV_FRAME_UNIFORM};`);
  if (opts.controls) for (const c of allControls(opts.controls)) lines.push(`uniform ${glslTypeOf(c)} u_${c.key};`);
  if (opts.internalUniforms) lines.push(opts.internalUniforms.trim());
  lines.push('#line 1');
  return lines.join('\n') + '\n';
}
export const TRAILER = '\nvoid main() { fragColor = render(vUv); }\n';

/** Full fragment source for a body that defines `vec4 render(vec2 uv)`. */
export function buildFragment(body: string, opts: BuildOptions = {}): string {
  return buildPreamble(opts) + body.replace(/\s+$/, '') + TRAILER;
}

/** Strip // and block comments (keeps newlines so line numbers survive). */
export function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/\/\/[^\n]*/g, '');
}

export type GlslIssue = { level: 'error' | 'warning'; code: string; message: string; line?: number };

/** Static checks on a user body before it ever reaches the GPU. */
export function lintBody(body: string, opts: { internal?: boolean } = {}): GlslIssue[] {
  const out: GlslIssue[] = [];
  const bytes = new TextEncoder().encode(body).length;
  if (bytes > MODE_LIMITS.shaderBytes) out.push({ level: 'error', code: 'shader.size', message: `shader is ${bytes} bytes; the limit is ${MODE_LIMITS.shaderBytes}` });
  const src = stripComments(body);
  const lineOf = (idx: number) => src.slice(0, idx).split('\n').length;
  const rule = (re: RegExp, code: string, message: string, level: 'error' | 'warning' = 'error') => {
    for (const m of src.matchAll(re)) out.push({ level, code, message, line: lineOf(m.index ?? 0) });
  };
  rule(/^[ \t]*#[ \t]*version\b/gm, 'glsl.version', 'remove #version: VJFX adds "#version 300 es" and the SDK preamble');
  rule(/^[ \t]*#[ \t]*(extension|include|pragma)\b/gm, 'glsl.directive', '#extension / #include / #pragma are not allowed in Tier 1 shaders');
  rule(/\bvoid\s+main\s*\(/g, 'glsl.main', 'do not define main(): write vec4 render(vec2 uv) and return the color');
  rule(/^[ \t]*(?:layout\s*\([^)]*\)\s*)?(?:in|out)\s+(?:highp\s+|mediump\s+|lowp\s+)?\w+\s+\w+\s*;/gm, 'glsl.inout', 'do not declare in/out variables: vUv and fragColor come from the SDK preamble');
  if (!opts.internal) rule(/^[ \t]*uniform\b/gm, 'glsl.uniform', 'do not declare uniforms: SDK uniforms are predeclared and controls come from manifest.json (u_<key>)');
  if (!/\bvec4\s+render\s*\(\s*(?:in\s+)?vec2\s+\w+\s*\)\s*\{/.test(src)) out.push({ level: 'error', code: 'glsl.render', message: 'missing entry point: vec4 render(vec2 uv) { ... }' });
  for (const m of src.matchAll(/\bfor\s*\([^;]*;[^;<>]*<=?\s*(\d+)\s*;/g)) {
    const n = Number(m[1]);
    if (n > MODE_LIMITS.loopWarn) out.push({ level: 'warning', code: 'glsl.loop', message: `loop bound ${n} > ${MODE_LIMITS.loopWarn}: this may blow the frame budget and be quarantined`, line: lineOf(m.index ?? 0) });
  }
  if (/\bwhile\s*\(\s*true\s*\)/.test(src)) out.push({ level: 'error', code: 'glsl.loop', message: 'while(true) is not allowed (unbounded loop)' });
  return out;
}

/** Rewrite "ERROR: 0:12: ..." to "shader.frag:12: ..." (lines are already the author's thanks to #line 1). */
export function mapShaderLog(log: string, bodyLines: number, label = ENTRY_LABEL): string {
  return log.split('\n').map((l) => l.trim()).filter(Boolean).map((l) =>
    l.replace(/^(ERROR|WARNING):\s*\d+:(\d+):\s*/, (_m, kind: string, ln: string) => {
      const n = Number(ln);
      const where = n > bodyLines ? `${label} (VJFX wrapper; check render() signature)` : `${label}:${n}`;
      return `${kind === 'ERROR' ? '' : 'warning: '}${where}: `;
    })).join('\n');
}
