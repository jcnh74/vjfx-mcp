// VJFX user modes: manifest.json schema, validation and the projection onto
// the engine's ModeSpec. Pure (no DOM / GL) so
// the engine, the Vite scanner, tests and the future CLI share it.
//
// Scoping rule (DESIGN.md §2.1): authors write short keys ("speed"); the engine
// stores them on P as `u_<id>_<key>` (hyphens -> underscores) so two user modes
// can both declare "speed" without colliding in presets, beat links, MIDI or
// OSC. The shader always sees `u_<key>`.
// Original MIT-licensed work for VJFX.
import type { Ctl, ModeSpec } from './modeSpec';
import { MODE_LIMITS, MODE_ID_RE, CONTROL_KEY_RE } from './limits';

/** The only groups a user, MCP, default, or addon-pack mode may declare controls in. */
export const USER_MODE_CONTROL_GROUPS = ['mode', 'dynamics'] as const;
export type UserModeControlGroup = typeof USER_MODE_CONTROL_GROUPS[number];
/** Engine-owned sections a mode manifest must never target. */
export const ENGINE_OWNED_GROUPS = ['look', 'color', 'symmetry', 'camera', 'audio', 'presets', 'output', 'settings', 'material'] as const;
export const GROUP_BOUNDARY_MESSAGE =
  'Custom modes may only declare controls in the Mode or Dynamics sections (group: "mode" or "dynamics"). Look, Color, Symmetry, Camera, Audio, Presets, Output and Settings are engine-owned and cannot be targeted by a mode manifest.';

export function isUserModeControlGroup(v: unknown): v is UserModeControlGroup {
  return v === 'mode' || v === 'dynamics';
}
/** Parse a control or section group. Omitted / empty values default to "mode". */
export function parseControlGroup(raw: unknown, fallback: UserModeControlGroup = 'mode'): { ok: true; group: UserModeControlGroup } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, group: fallback };
  if (typeof raw !== 'string') return { ok: false, error: `group must be "mode" or "dynamics" (got ${typeof raw}). ${GROUP_BOUNDARY_MESSAGE}` };
  const g = raw.trim().toLowerCase();
  if (isUserModeControlGroup(g)) return { ok: true, group: g };
  return { ok: false, error: `group "${raw}" is not allowed. ${GROUP_BOUNDARY_MESSAGE}` };
}

export type ManifestControl = {
  key: string; label?: string; type: 'slider' | 'select' | 'check' | 'color';
  min?: number; max?: number; step?: number; default?: number | string | boolean; options?: string[];
  /** "mode" (default) or "dynamics". Any other value is rejected. */
  group?: UserModeControlGroup;
};
export type ManifestSection = { title: string; ctls: ManifestControl[]; group?: UserModeControlGroup };
export type ModeManifest = {
  schemaVersion: string; apiVersion: string; id: string; name: string; version: string;
  author: { name: string; url?: string }; license: string; description?: string; tags?: string[];
  tier: 'shader'; entry: string; thumbnail?: string;
  render?: { resolutionScale?: number; feedback?: boolean; hdr?: boolean; audio?: boolean };
  controls: ManifestSection[]; dynamicsKeys?: string[]; presets?: Record<string, Record<string, any>>;
  textures?: unknown[];
};

export type Issue = { level: 'error' | 'warning'; code: string; message: string; field?: string };
export type ValidateContext = {
  /** Built-in mode names + aliases (lower-case) a user mode may not take. */
  reserved?: ReadonlySet<string>;
  /** Total package size reported by the scanner (bytes). */
  packageBytes?: number;
  /** Entry (shader) size in bytes, if known. */
  entryBytes?: number;
  /** Whether the entry file exists in the folder. */
  entryExists?: boolean;
};
export type ValidateResult = { ok: boolean; manifest: ModeManifest | null; issues: Issue[] };

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const HEX = /^#[0-9a-fA-F]{6}$/;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

/** P key for a user-mode control. */
export function scopedKey(id: string, key: string): string { return `u_${id.replace(/-/g, '_')}_${key}`; }
/** Inverse of scopedKey for a known id (null if `pkey` is not one of its keys). */
export function unscopedKey(id: string, pkey: string): string | null {
  const pre = `u_${id.replace(/-/g, '_')}_`;
  return pkey.startsWith(pre) ? pkey.slice(pre.length) : null;
}
/** GLSL type a control is declared as in the generated preamble. */
export function glslTypeOf(c: ManifestControl): 'float' | 'int' | 'bool' | 'vec3' {
  if (c.type === 'check') return 'bool';
  if (c.type === 'color') return 'vec3';
  if (c.type === 'select') return 'int';
  const ints = [c.min, c.max, c.step ?? 0.01].every((v) => isNum(v) && Number.isInteger(v));
  return ints && (c.step ?? 0) >= 1 ? 'int' : 'float';
}
export function defaultOf(c: ManifestControl): number | string | boolean {
  if (c.default !== undefined) return c.default as any;
  if (c.type === 'check') return false;
  if (c.type === 'color') return '#ffffff';
  if (c.type === 'select') return c.options?.[0] ?? '';
  return isNum(c.min) ? c.min : 0;
}
export function allControls(m: Pick<ModeManifest, 'controls'>): ManifestControl[] {
  return (m.controls ?? []).flatMap((s) => s.ctls ?? []);
}

export function validateManifest(raw: unknown, ctx: ValidateContext = {}): ValidateResult {
  const issues: Issue[] = [];
  const err = (code: string, message: string, field?: string) => issues.push({ level: 'error', code, message, field });
  const warn = (code: string, message: string, field?: string) => issues.push({ level: 'warning', code, message, field });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    err('manifest.type', 'manifest.json must be a JSON object');
    return { ok: false, manifest: null, issues };
  }
  const m = raw as Record<string, any>;
  if (!MODE_LIMITS.schemaVersions.includes(String(m.schemaVersion))) err('schemaVersion', `schemaVersion must be one of ${MODE_LIMITS.schemaVersions.join(', ')}`, 'schemaVersion');
  if (!MODE_LIMITS.apiVersions.includes(String(m.apiVersion))) err('apiVersion', `apiVersion "${m.apiVersion}" is not supported (this build: ${MODE_LIMITS.apiVersions.join(', ')})`, 'apiVersion');
  if (!isStr(m.id) || !MODE_ID_RE.test(m.id)) err('id', 'id must match ^[a-z0-9][a-z0-9-]{1,47}$', 'id');
  const name = isStr(m.name) ? m.name.trim() : '';
  if (!name || name.length > MODE_LIMITS.nameMaxChars) err('name', `name must be 1-${MODE_LIMITS.nameMaxChars} characters`, 'name');
  else if (/^user:/i.test(name)) err('name', 'name may not start with "user:"', 'name');
  else if (ctx.reserved && (ctx.reserved.has(name.toLowerCase()) || (isStr(m.id) && ctx.reserved.has(m.id.toLowerCase())))) err('name.reserved', `"${name}" collides with a built-in mode name or alias`, 'name');
  if (!isStr(m.version) || !SEMVER.test(m.version)) err('version', 'version must be SemVer (e.g. 1.0.0)', 'version');
  if (!m.author || !isStr(m.author.name) || !m.author.name.trim()) err('author', 'author.name is required', 'author');
  if (!isStr(m.license) || !m.license.trim()) err('license', 'license (SPDX id, e.g. MIT) is required', 'license');
  if (m.tier === 'module') err('tier', 'tier "module" (Tier 2 JS SDK) is not supported yet; use tier "shader"', 'tier');
  else if (m.tier !== 'shader') err('tier', 'tier must be "shader"', 'tier');
  if (!isStr(m.entry) || !/^[A-Za-z0-9_.-]+\.(frag|glsl)$/.test(m.entry) || m.entry.includes('..')) err('entry', 'entry must be a .frag/.glsl file at the package root (e.g. shader.frag)', 'entry');
  else if (ctx.entryExists === false) err('entry.missing', `entry file ${m.entry} not found`, 'entry');
  if (ctx.entryBytes !== undefined && ctx.entryBytes > MODE_LIMITS.shaderBytes) err('shader.size', `shader is ${ctx.entryBytes} bytes; the limit is ${MODE_LIMITS.shaderBytes}`, 'entry');
  if (ctx.packageBytes !== undefined && ctx.packageBytes > MODE_LIMITS.packageBytes) err('package.size', `package is ${(ctx.packageBytes / 1048576).toFixed(1)} MB; the Tier 1 limit is ${MODE_LIMITS.packageBytes / 1048576} MB`);
  // render
  const r = m.render ?? {};
  if (r && typeof r !== 'object') err('render', 'render must be an object', 'render');
  else {
    if (r.resolutionScale !== undefined) {
      if (!isNum(r.resolutionScale)) err('render.resolutionScale', 'render.resolutionScale must be a number', 'render.resolutionScale');
      else if (r.resolutionScale < MODE_LIMITS.resolutionScaleMin || r.resolutionScale > MODE_LIMITS.resolutionScaleMax)
        warn('render.resolutionScale', `render.resolutionScale ${r.resolutionScale} clamped to [${MODE_LIMITS.resolutionScaleMin}, ${MODE_LIMITS.resolutionScaleMax}]`, 'render.resolutionScale');
    }
    if (r.feedback !== undefined && typeof r.feedback !== 'boolean') err('render.feedback', 'render.feedback must be true/false (one ping-pong buffer)', 'render.feedback');
    if (r.multipass !== undefined) err('render.multipass', 'render.multipass is not supported in apiVersion 1.0 (one feedback buffer max)', 'render.multipass');
  }
  if (m.textures !== undefined) {
    if (!Array.isArray(m.textures) || m.textures.length > MODE_LIMITS.textures) err('textures', `at most ${MODE_LIMITS.textures} textures`, 'textures');
    else if (m.textures.length) err('textures.unsupported', 'textures are not loaded in this build yet (planned: Phase 4); remove them or sample procedurally', 'textures');
  }
  // controls
  const keys = new Set<string>();
  if (!Array.isArray(m.controls)) err('controls', 'controls must be an array of sections ({ title, ctls: [...] })', 'controls');
  else {
    if (m.controls.length > MODE_LIMITS.sections) err('controls.sections', `at most ${MODE_LIMITS.sections} control sections`, 'controls');
    let count = 0;
    m.controls.forEach((s: any, si: number) => {
      if (!s || !isStr(s.title) || !Array.isArray(s.ctls)) { err('controls.section', `controls[${si}] needs a title and ctls[]`, `controls[${si}]`); return; }
      const secGroup = parseControlGroup(s.group);
      if (!secGroup.ok) err('control.group', `controls[${si}]: ${secGroup.error}`, `controls[${si}].group`);
      s.ctls.forEach((c: any, ci: number) => {
        count++;
        const f = `controls[${si}].ctls[${ci}]`;
        if (!c || !isStr(c.key) || !CONTROL_KEY_RE.test(c.key)) { err('control.key', `${f}: key must be letters/digits, starting with a letter (max 32)`, f); return; }
        if (keys.has(c.key)) err('control.duplicate', `${f}: duplicate key "${c.key}"`, f);
        keys.add(c.key);
        const cg = parseControlGroup(c.group, secGroup.ok ? secGroup.group : 'mode');
        if (!cg.ok) err('control.group', `${f} (${c.key}): ${cg.error}`, f);
        else c.group = cg.group;
        if (c.type === 'slider') {
          if (!isNum(c.min) || !isNum(c.max) || !(c.min < c.max)) err('control.range', `${f} (${c.key}): slider needs numeric min < max`, f);
          else if (c.default !== undefined && (!isNum(c.default) || c.default < c.min || c.default > c.max)) err('control.default', `${f} (${c.key}): default must be inside [min, max]`, f);
          if (c.step !== undefined && (!isNum(c.step) || c.step <= 0)) err('control.step', `${f} (${c.key}): step must be > 0`, f);
        } else if (c.type === 'select') {
          if (!Array.isArray(c.options) || !c.options.length || !c.options.every(isStr)) err('control.options', `${f} (${c.key}): select needs string options[]`, f);
          else if (c.default !== undefined && !c.options.includes(c.default)) err('control.default', `${f} (${c.key}): default must be one of options`, f);
        } else if (c.type === 'color') {
          if (c.default !== undefined && (!isStr(c.default) || !HEX.test(c.default))) err('control.default', `${f} (${c.key}): color default must be #rrggbb`, f);
        } else if (c.type === 'check') {
          if (c.default !== undefined && typeof c.default !== 'boolean') err('control.default', `${f} (${c.key}): check default must be true/false`, f);
        } else if (c.type === 'action') err('control.type', `${f} (${c.key}): action controls are not available to user modes`, f);
        else err('control.type', `${f} (${c.key}): type must be slider, select, check or color`, f);
      });
    });
    if (count > MODE_LIMITS.controls) err('controls.count', `${count} controls; the limit is ${MODE_LIMITS.controls}`, 'controls');
    else if (count > MODE_LIMITS.controlsWarn) warn('controls.count', `${count} controls; consider promoting the essentials with dynamicsKeys`, 'controls');
  }
  if (m.dynamicsKeys !== undefined) {
    if (!Array.isArray(m.dynamicsKeys) || m.dynamicsKeys.length > MODE_LIMITS.dynamicsKeys) err('dynamicsKeys', `dynamicsKeys: up to ${MODE_LIMITS.dynamicsKeys} control keys`, 'dynamicsKeys');
    else for (const k of m.dynamicsKeys) if (!keys.has(k)) err('dynamicsKeys.unknown', `dynamicsKeys: "${k}" is not a declared control`, 'dynamicsKeys');
  }
  if (m.presets !== undefined) {
    if (!m.presets || typeof m.presets !== 'object' || Array.isArray(m.presets)) err('presets', 'presets must be { "Name": { key: value } }', 'presets');
    else {
      const names = Object.keys(m.presets);
      if (names.length > MODE_LIMITS.presets) err('presets.count', `at most ${MODE_LIMITS.presets} presets`, 'presets');
      for (const n of names) {
        if (n.startsWith('★')) err('presets.name', `preset "${n}": names starting with ★ are reserved for saved presets`, 'presets');
        for (const k of Object.keys(m.presets[n] ?? {})) if (!keys.has(k)) err('presets.key', `preset "${n}": "${k}" is not a declared control`, 'presets');
      }
    }
  }
  const ok = !issues.some((i) => i.level === 'error');
  return { ok, manifest: ok ? (m as ModeManifest) : null, issues };
}

/** Resolved group for one control: dynamicsKeys win, then the control, then the section, then "mode". */
export function controlGroupOf(c: ManifestControl, section?: ManifestSection, dynamicsKeys: readonly string[] = []): UserModeControlGroup {
  if (dynamicsKeys.includes(c.key)) return 'dynamics';
  const parsed = parseControlGroup(c.group ?? section?.group);
  return parsed.ok ? parsed.group : 'mode';
}

/** Engine ModeSpec for a validated manifest: scoped keys, Dynamics first, defaults + presets scoped.
 *  Every section carries an explicit group of "mode" or "dynamics" so the schema-driven
 *  panel never places a user-mode control in Look / Color / Symmetry / Camera / etc. */
export function toModeSpec(m: ModeManifest): ModeSpec {
  const sk = (k: string) => scopedKey(m.id, k);
  const toCtl = (c: ManifestControl): Ctl => {
    const base: Ctl = { key: sk(c.key), label: c.label || c.key, type: c.type };
    if (c.type === 'slider') return { ...base, min: c.min, max: c.max, step: c.step ?? 0.01 };
    if (c.type === 'select') return { ...base, options: [...(c.options ?? [])] };
    return base;
  };
  const dynKeys = m.dynamicsKeys ?? [];
  const dynCtls: Ctl[] = [];
  const modeSecs: ModeSpec['sections'] = [];
  const seenDyn = new Set<string>();
  for (const s of m.controls) {
    const modeCtls: Ctl[] = [];
    for (const c of s.ctls) {
      const g = controlGroupOf(c, s, dynKeys);
      const ctl = toCtl(c);
      if (g === 'dynamics') {
        if (!seenDyn.has(ctl.key)) { dynCtls.push(ctl); seenDyn.add(ctl.key); }
      } else {
        modeCtls.push(ctl);
      }
    }
    if (modeCtls.length) modeSecs.push({ title: s.title, ctls: modeCtls, group: 'mode' });
  }
  // dynamicsKeys order is preserved first, then any other group:"dynamics" controls.
  const orderedDyn: Ctl[] = [];
  for (const k of dynKeys) {
    const ctl = dynCtls.find((c) => c.key === sk(k));
    if (ctl) orderedDyn.push(ctl);
  }
  for (const c of dynCtls) if (!orderedDyn.includes(c)) orderedDyn.push(c);
  const sections: ModeSpec['sections'] = [];
  if (orderedDyn.length) sections.push({ title: 'Dynamics', ctls: orderedDyn, group: 'dynamics' });
  sections.push(...modeSecs);
  const defaults: Record<string, any> = {};
  for (const c of allControls(m)) defaults[sk(c.key)] = defaultOf(c);
  const presets: Record<string, Record<string, any>> = {};
  for (const [n, vals] of Object.entries(m.presets ?? {})) {
    presets[n] = {};
    for (const [k, v] of Object.entries(vals)) presets[n][sk(k)] = v;
  }
  return { sections, defaults, presets };
}
