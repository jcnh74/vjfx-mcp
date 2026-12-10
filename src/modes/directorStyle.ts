// Auto-director style as validated data: the schema, the validator and the saved style file the vjfx-mcp director
// service reads and writes (get_director_style / set_director_style).
//
// Pattern followed: src/modes/manifest.ts validateManifest (one validator returns { ok, issues[] } with
// { level, code, message, field }, never throws) and src/modes/schemaDoc.ts (the schema an AI client reads is generated
// from the same table the validator enforces, so the doc and the check cannot drift). The style's defaults are the
// runner's own DEFAULT_CONFIG (scripts/lib/auto-director.mjs), imported, not copied.
// Original MIT-licensed work for VJFX.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, type DirectorConfig } from '../../scripts/lib/auto-director.mjs';
import { RETIRED_MODES, SYM_TYPES, TOUCH_COLORS, VALID_MODES } from './appLineup';
import type { Issue } from './manifest';

/** Root of everything the director service writes (style file, sessions, renders). Overridable with VJFX_DIRECTOR_DIR. */
export function directorRoot(dir?: string): string {
  return path.resolve(dir || process.env.VJFX_DIRECTOR_DIR || path.join(os.homedir(), 'Movies', 'VJFX', 'Director'));
}
export const STYLE_FILE = 'director-style.json';
/** The reference gesture is locked; set_director_style refuses edits to it. */
export const LOCKED_GESTURES = new Set(['waveform-warp']);
/** Bloom strength never goes above this, whatever a style says: the frame must not blow out to white. */
export const BLOOM_CAP_MAX = 0.8;

type Spec =
  | { t: 'num'; min: number; max: number; int?: boolean; doc?: string }
  | { t: 'bool'; doc?: string }
  | { t: 'enum'; values: readonly string[]; doc?: string }
  | { t: 'str'; re: RegExp; max: number; doc?: string }
  | { t: 'obj'; fields: Record<string, Spec>; required?: string[]; doc?: string }
  | { t: 'rec'; of: Spec; keyRe: RegExp; max: number; doc?: string }
  | { t: 'arr'; of: Spec; min: number; max: number; doc?: string }
  | { t: 'tuple'; of: Spec[]; doc?: string };

const n = (min: number, max: number, doc?: string): Spec => ({ t: 'num', min, max, doc });
const i = (min: number, max: number, doc?: string): Spec => ({ t: 'num', min, max, int: true, doc });
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 .'&()+\-]{0,47}$/;
const KEY_RE = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;
const WORD_RE = /^[A-Za-z][A-Za-z '-]{0,15}$/;
const name: Spec = { t: 'str', re: NAME_RE, max: 48 };

export function sceneModes(): string[] {
  const retired = new Set(RETIRED_MODES.map((m) => m.toLowerCase()));
  return VALID_MODES.filter((m) => !retired.has(m.toLowerCase()));
}

const touchCfg: Spec = { t: 'obj', fields: { glow: n(0, 3), warp: n(0, 3), width: n(0.05, 4), fade: n(0.05, 5), color: { t: 'enum', values: TOUCH_COLORS } }, required: ['glow', 'warp', 'width', 'fade', 'color'] };
const unitPair: Spec = { t: 'tuple', of: [n(0, 1), n(0, 1)] };

function styleSpec(): Spec {
  return {
    t: 'obj',
    required: ['touch', 'pacing', 'scenes', 'bloomEnv', 'styles', 'gestures'],
    fields: {
      touch: { t: 'obj', fields: { requiresSymmetry: { t: 'bool', doc: 'Touch (morph, warp, flashes) only while a Symmetry fold is on.' } }, required: ['requiresSymmetry'] },
      pacing: {
        t: 'obj', doc: 'Bars. A mode holds minDwell bars, then changes on a section boundary with an energy shift, on an earned drop, or at maxDwell.',
        required: ['phrase', 'section', 'minDwell', 'maxDwell', 'dropMinDwell', 'energyShift', 'symIntro', 'presetEvery', 'strokeGuard'],
        fields: { phrase: i(1, 32), section: i(4, 64), minDwell: i(4, 128), maxDwell: i(8, 256), dropMinDwell: i(1, 128), energyShift: n(1, 4), symIntro: i(0, 64), presetEvery: i(1, 64), strokeGuard: i(0, 16) },
      },
      scenes: {
        t: 'arr', min: 2, max: 16, doc: 'Show order. hero scenes take the drops; sym = the Symmetry fold layered on after symIntro unmirrored bars.',
        of: { t: 'obj', required: ['mode', 'style'], fields: {
          mode: { t: 'enum', values: sceneModes() }, preset: name, presets: { t: 'arr', of: name, min: 1, max: 8 },
          style: { t: 'str', re: KEY_RE, max: 32 }, bloom: { t: 'str', re: KEY_RE, max: 32 }, sym: { t: 'enum', values: SYM_TYPES.filter((s) => s !== 'Off') }, hero: { t: 'bool' },
        } },
      },
      bloomEnv: {
        t: 'obj', doc: `Bloom envelope e (0..1) follows the music: builds through a breakdown, peaks on the drop, eases back. strength is always capped (<= ${BLOOM_CAP_MAX}).`,
        required: ['attackBars', 'releaseBars', 'buildBars', 'buildTo', 'holdBars', 'groove', 'dropFloor', 'dropRatio', 'cap', 'thrDrop', 'thrFloor', 'kick', 'applyHz', 'profiles'],
        fields: {
          attackBars: n(0.1, 16), releaseBars: n(0.1, 32), buildBars: n(0.5, 32), buildTo: n(0, 1), holdBars: n(0, 16), groove: n(0, 1), dropFloor: n(0, 1),
          dropRatio: { t: 'tuple', of: [n(1, 4), n(1, 4)] }, cap: n(0.05, BLOOM_CAP_MAX), thrDrop: n(0, 1), thrFloor: n(0.5, 1.2), kick: unitPair, applyHz: n(1, 30),
          profiles: { t: 'rec', keyRe: KEY_RE, max: 16, of: { t: 'obj', required: ['base', 'peak', 'add'], fields: { base: n(0, 4), peak: n(0, 6), add: n(0, 1), cap: n(0.05, BLOOM_CAP_MAX), thrFloor: n(0.5, 1.2) } } },
        },
      },
      styles: {
        t: 'rec', keyRe: KEY_RE, max: 16, doc: 'Per-bar touch rules by style name. gesture: signature (shelved write-on) | glow (beat flashes + swirls) | waveform-warp | rhythm (zigzag + swirl morph).',
        of: { t: 'obj', required: ['gesture'], fields: {
          gesture: { t: 'enum', values: ['signature', 'glow', 'waveform-warp', 'rhythm'] }, enabled: { t: 'bool' }, fallback: { t: 'str', re: KEY_RE, max: 32 },
          every: i(1, 64), at: i(0, 63), defaultWord: { t: 'str', re: WORD_RE, max: 16 }, wordByPreset: { t: 'rec', keyRe: NAME_RE, max: 16, of: { t: 'str', re: WORD_RE, max: 16 } },
          beats: { t: 'arr', of: n(0, 3.75), min: 0, max: 8 }, dropBeats: { t: 'arr', of: n(0, 3.75), min: 0, max: 8 }, dropBars: i(0, 64), morphEvery: i(1, 64), morphAt: i(0, 63),
          tagEvery: i(0, 64), tagAt: i(0, 63), tags: { t: 'arr', of: { t: 'str', re: WORD_RE, max: 16 }, min: 0, max: 8 },
          zigzagEvery: i(1, 64), zigzagAt: i(0, 63), zigzagMinEnergy: n(0, 1), grid: i(1, 8),
        } },
      },
      gestures: {
        t: 'rec', keyRe: KEY_RE, max: 16, doc: 'Gesture library: Remote touch cfg plus stroke geometry. waveform-warp is the locked reference morph.',
        of: { t: 'obj', fields: {
          cfg: touchCfg, cfgFrom: { t: 'str', re: KEY_RE, max: 32 }, id: i(1, 9), thick: { t: 'tuple', of: [n(0.1, 4), n(0.1, 4)] }, w: n(0.02, 0.6), speed: n(0.2, 4),
          sides: { t: 'arr', of: { t: 'enum', values: ['left', 'right'] }, min: 1, max: 2 }, xLeft: unitPair, xRight: unitPair, y: unitPair, tiltDeg: { t: 'tuple', of: [n(-45, 45), n(-45, 45)] },
          spots: { t: 'arr', of: unitPair, min: 1, max: 9 }, grid: i(1, 8), turns: n(0.25, 4), r0: n(0.02, 0.5), shrink: n(0.05, 1), hz: i(30, 120), box: unitPair, beat: n(0, 3.75),
        } },
      },
    },
  };
}

function check(spec: Spec, v: unknown, field: string, issues: Issue[]): void {
  const bad = (message: string, code = 'style.type'): void => { issues.push({ level: 'error', code, message: `${field}: ${message}`, field }); };
  switch (spec.t) {
    case 'num':
      if (typeof v !== 'number' || !Number.isFinite(v)) return bad('must be a number');
      if (spec.int && !Number.isInteger(v)) return bad('must be a whole number');
      if (v < spec.min || v > spec.max) return bad(`must be ${spec.min}..${spec.max}, got ${v}`, 'style.range');
      return;
    case 'bool': if (typeof v !== 'boolean') bad('must be true or false'); return;
    case 'enum': if (typeof v !== 'string' || !spec.values.includes(v)) bad(`must be one of: ${spec.values.join(', ')}`, 'style.enum'); return;
    case 'str':
      if (typeof v !== 'string' || v.length > spec.max || !spec.re.test(v)) bad(`must match ${spec.re} (max ${spec.max} chars)`, 'style.string');
      return;
    case 'tuple':
      if (!Array.isArray(v) || v.length !== spec.of.length) return bad(`must be a ${spec.of.length}-item array`);
      spec.of.forEach((s, k) => check(s, v[k], `${field}[${k}]`, issues));
      return;
    case 'arr':
      if (!Array.isArray(v)) return bad('must be an array');
      if (v.length < spec.min || v.length > spec.max) return bad(`must have ${spec.min}..${spec.max} items`, 'style.range');
      v.forEach((x, k) => check(spec.of, x, `${field}[${k}]`, issues));
      return;
    case 'rec': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return bad('must be an object');
      const keys = Object.keys(v);
      if (keys.length > spec.max) return bad(`at most ${spec.max} entries`, 'style.range');
      for (const k of keys) {
        if (!spec.keyRe.test(k) || k === '__proto__' || k === 'constructor' || k === 'prototype') { bad(`invalid key "${k}"`, 'style.key'); continue; }
        check(spec.of, (v as Record<string, unknown>)[k], `${field}.${k}`, issues);
      }
      return;
    }
    case 'obj': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return bad('must be an object');
      const o = v as Record<string, unknown>;
      for (const k of Object.keys(o)) if (!(k in spec.fields)) bad(`unknown field "${k}"`, 'style.unknown');
      for (const r of spec.required ?? []) if (!(r in o)) bad(`missing required field "${r}"`, 'style.required');
      for (const [k, s] of Object.entries(spec.fields)) if (k in o) check(s, o[k], field ? `${field}.${k}` : k, issues);
      return;
    }
  }
}

/** Cross-field rules the table cannot say. */
function crossChecks(s: DirectorConfig, issues: Issue[]): void {
  const err = (code: string, message: string, field: string) => issues.push({ level: 'error', code, message, field });
  const p = s.pacing ?? {};
  if (p.minDwell > p.maxDwell) err('style.pacing', `pacing.minDwell (${p.minDwell}) must be <= pacing.maxDwell (${p.maxDwell})`, 'pacing.minDwell');
  if (p.section % p.phrase !== 0) err('style.pacing', `pacing.section (${p.section}) must be a whole number of phrases (${p.phrase})`, 'pacing.section');
  const scenes: any[] = Array.isArray(s.scenes) ? s.scenes : [];
  if (!scenes.some((x) => x?.hero)) err('style.scenes', 'at least one scene must be a hero (heroes take the drops)', 'scenes');
  if (!scenes.some((x) => x && !x.hero)) err('style.scenes', 'at least one scene must not be a hero (the show opens on a non-hero scene)', 'scenes');
  scenes.forEach((x, k) => {
    if (!x) return;
    if (x.style && !s.styles?.[x.style]) err('style.ref', `scenes[${k}].style "${x.style}" is not in styles`, `scenes[${k}].style`);
    if (x.bloom && !s.bloomEnv?.profiles?.[x.bloom]) err('style.ref', `scenes[${k}].bloom "${x.bloom}" is not in bloomEnv.profiles`, `scenes[${k}].bloom`);
    if (x.preset && x.presets) err('style.scenes', `scenes[${k}]: use preset or presets, not both`, `scenes[${k}]`);
    if (s.touch?.requiresSymmetry && !x.sym)
      issues.push({ level: 'warning', code: 'style.touch', message: `scenes[${k}] (${x.mode}) has no sym fold, so with touch.requiresSymmetry it plays with bloom only and no touch`, field: `scenes[${k}]` });
  });
  for (const [k, st] of Object.entries<any>(s.styles ?? {})) {
    if (st?.fallback && !s.styles[st.fallback]) err('style.ref', `styles.${k}.fallback "${st.fallback}" is not in styles`, `styles.${k}.fallback`);
    if (st?.gesture && !s.gestures?.[st.gesture]) err('style.ref', `styles.${k}.gesture "${st.gesture}" has no entry in gestures`, `styles.${k}.gesture`);
    if (st?.gesture === 'signature' && st.enabled !== false)
      issues.push({ level: 'warning', code: 'style.shelved', message: `styles.${k}: the signature write-on is shelved; enabling it brings pen writing back`, field: `styles.${k}.enabled` });
  }
  for (const [k, g] of Object.entries<any>(s.gestures ?? {})) {
    if (g?.cfgFrom && !s.gestures[g.cfgFrom]?.cfg) err('style.ref', `gestures.${k}.cfgFrom "${g.cfgFrom}" has no cfg`, `gestures.${k}.cfgFrom`);
    if (!g?.cfg && !g?.cfgFrom) err('style.required', `gestures.${k} needs cfg or cfgFrom`, `gestures.${k}`);
  }
}

export function validateDirectorStyle(style: unknown): { ok: boolean; issues: Issue[] } {
  const issues: Issue[] = [];
  check(styleSpec(), style, '', issues);
  if (style && typeof style === 'object' && !issues.some((x) => x.code === 'style.type' && !x.field)) crossChecks(style as DirectorConfig, issues);
  return { ok: !issues.some((x) => x.level === 'error'), issues };
}

/** JSON Schema (draft 2020-12 subset) generated from the same table the validator enforces. */
export function directorStyleSchema(): Record<string, unknown> {
  const out = (s: Spec): Record<string, unknown> => {
    const d = s.doc ? { description: s.doc } : {};
    switch (s.t) {
      case 'num': return { type: s.int ? 'integer' : 'number', minimum: s.min, maximum: s.max, ...d };
      case 'bool': return { type: 'boolean', ...d };
      case 'enum': return { type: 'string', enum: [...s.values], ...d };
      case 'str': return { type: 'string', pattern: s.re.source, maxLength: s.max, ...d };
      case 'tuple': return { type: 'array', prefixItems: s.of.map(out), minItems: s.of.length, maxItems: s.of.length, ...d };
      case 'arr': return { type: 'array', items: out(s.of), minItems: s.min, maxItems: s.max, ...d };
      case 'rec': return { type: 'object', propertyNames: { pattern: s.keyRe.source }, additionalProperties: out(s.of), maxProperties: s.max, ...d };
      case 'obj': return { type: 'object', properties: Object.fromEntries(Object.entries(s.fields).map(([k, v]) => [k, out(v)])), required: s.required ?? [], additionalProperties: false, ...d };
    }
  };
  return { $schema: 'https://json-schema.org/draft/2020-12/schema', title: 'VJFX auto-director style', ...out(styleSpec()) };
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
export function defaultDirectorStyle(): DirectorConfig { return clone(DEFAULT_CONFIG); }

/**
 * Merge a partial style over a base: objects merge key by key, arrays and scalars replace. Prototype keys are dropped
 * (the validator also rejects them) so a patch can never reach Object.prototype.
 */
export function mergeStyle(base: unknown, patch: unknown): unknown {
  if (patch === undefined) return clone(base);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !base || typeof base !== 'object' || Array.isArray(base)) return clone(patch);
  const out: Record<string, unknown> = clone(base as Record<string, unknown>);
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = k in out ? mergeStyle(out[k], v) : clone(v);
  }
  return out;
}

export function styleFile(dir?: string): string { return path.join(directorRoot(dir), STYLE_FILE); }

/** The saved style, or the defaults when none is saved. A saved file that no longer validates is reported, not used. */
export function loadDirectorStyle(dir?: string): { style: DirectorConfig; source: 'saved' | 'default'; file: string; issues: Issue[] } {
  const file = styleFile(dir);
  if (!fs.existsSync(file)) return { style: defaultDirectorStyle(), source: 'default', file, issues: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const v = validateDirectorStyle(parsed);
    if (!v.ok) return { style: defaultDirectorStyle(), source: 'default', file, issues: [{ level: 'warning', code: 'style.saved-invalid', message: `saved style at ${file} no longer validates; using the defaults` }, ...v.issues] };
    return { style: parsed, source: 'saved', file, issues: v.issues };
  } catch (e) {
    return { style: defaultDirectorStyle(), source: 'default', file, issues: [{ level: 'warning', code: 'style.saved-unreadable', message: `${file}: ${(e as Error).message}; using the defaults` }] };
  }
}

/** Paths in a patch that touch a locked gesture (gestures['waveform-warp']). */
export function lockedEdits(patch: unknown, base: DirectorConfig): string[] {
  const g = (patch as any)?.gestures;
  if (!g || typeof g !== 'object') return [];
  return [...LOCKED_GESTURES].filter((k) => k in g && JSON.stringify(mergeStyle(base.gestures?.[k], g[k])) !== JSON.stringify(DEFAULT_CONFIG.gestures[k])).map((k) => `gestures.${k}`);
}
