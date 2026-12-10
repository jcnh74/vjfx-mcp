// Shared implementations for vjfx-mcp tools and the vjfx-mode CLI.
// All writes go through resolveModeFile (path-traversal protection) and
// validateManifest + lintBody (Mode/Dynamics boundary + GLSL + caps).
// Pattern followed: src/modes/scanNode.ts (catalog) and src/modes/loadCatalog.ts (loadCatalogMode).
// Original MIT-licensed work for VJFX.
import fs from 'node:fs';
import path from 'node:path';
import { reservedModeNames } from './appLineup';
import { MODE_LIMITS } from './limits';
import { lintBody, type GlslIssue } from './glsl';
import { loadCatalogMode } from './loadCatalog';
import { validateManifest, GROUP_BOUNDARY_MESSAGE, type Issue } from './manifest';
import { defaultModesDir, scanModes, scanPackage } from './scanNode';
import { getModeSchemaDoc } from './schemaDoc';
import { scaffoldMode, type ScaffoldOpts } from './scaffold';
import { resolveEngineTarget } from './engineGuard';
import { assertWriteSize, isInsideRoot, modesRoot, resolveModeDir, resolveModeFile } from './safePath';

export { DEFAULT_ENGINE_URL, engineUrl } from './engineGuard';

export function configuredModesDir(dir?: string): string {
  return modesRoot(dir);
}

export function listModes(dir?: string) {
  const root = configuredModesDir(dir);
  let catalog;
  try { catalog = scanModes(root); }
  catch (e) { return { ok: false, root, error: (e as Error).message, modes: [] as any[] }; }
  const reserved = reservedModeNames();
  const modes = catalog.modes.map((c) => {
    const loaded = loadCatalogMode(c, new Set(), reserved);
    return {
      folder: c.folder,
      id: loaded.status.id,
      name: loaded.status.name,
      state: loaded.status.state,
      rev: c.rev,
      error: loaded.status.error ?? c.error,
      issues: loaded.status.issues,
      packageBytes: c.packageBytes,
      entry: c.entry,
    };
  });
  return { ok: true, root, rev: catalog.rev, modes };
}

export function getModeSchema() {
  return getModeSchemaDoc();
}

export function scaffold(opts: ScaffoldOpts) {
  return scaffoldMode(opts);
}

export function validateMode(opts: { id?: string; path?: string; dir?: string }) {
  const root = configuredModesDir(opts.dir);
  let folder = opts.id?.trim() || '';
  if (opts.path) {
    const raw = path.resolve(opts.path);
    if (fs.existsSync(raw) && fs.statSync(raw).isFile()) {
      folder = path.basename(path.dirname(raw));
      // Allow validating a package that lives at a path, as long as we can read it.
      const parent = path.dirname(raw);
      const pkgRoot = path.dirname(parent);
      const c = scanPackage(pkgRoot, folder);
      return validateCatalogMode(c, parent);
    }
    if (fs.existsSync(raw) && fs.statSync(raw).isDirectory()) {
      folder = path.basename(raw);
      const c = scanPackage(path.dirname(raw), folder);
      return validateCatalogMode(c, raw);
    }
    return { ok: false, error: `path not found: ${raw}`, issues: [] as Issue[] };
  }
  if (!folder) return { ok: false, error: 'pass a mode id or path', issues: [] as Issue[] };
  const loc = resolveModeDir(root, folder);
  if (!loc.ok) return { ok: false, error: loc.error, issues: [] as Issue[] };
  if (!fs.existsSync(loc.abs)) return { ok: false, error: `mode folder not found: ${loc.abs}`, issues: [] as Issue[] };
  return validateCatalogMode(scanPackage(root, loc.rel.split('/')[0]), loc.abs);
}

function validateCatalogMode(c: ReturnType<typeof scanPackage>, folder: string) {
  const reserved = reservedModeNames();
  const loaded = loadCatalogMode(c, new Set(), reserved);
  const lint: GlslIssue[] = c.entryText ? lintBody(c.entryText) : [];
  const issues = [...loaded.status.issues, ...lint];
  const ok = loaded.status.state === 'ok' && !lint.some((i) => i.level === 'error') && !c.error;
  return {
    ok,
    folder,
    id: loaded.status.id,
    name: loaded.status.name,
    state: ok ? 'ok' : loaded.status.state,
    error: ok ? null : (loaded.status.error ?? c.error),
    issues,
    caps: {
      packageBytes: c.packageBytes,
      packageLimit: MODE_LIMITS.packageBytes,
      shaderBytes: c.entryBytes,
      shaderLimit: MODE_LIMITS.shaderBytes,
    },
    boundary: GROUP_BOUNDARY_MESSAGE,
  };
}

export type WriteFile = { file: string; contents: string };

export function writeModeFiles(opts: { id: string; files: WriteFile[]; dir?: string; validate?: boolean }) {
  const root = configuredModesDir(opts.dir);
  const dir = resolveModeDir(root, opts.id);
  if (!dir.ok) return { ok: false, error: dir.error, written: [] as string[] };
  if (!fs.existsSync(dir.abs)) {
    return { ok: false, error: `mode folder not found: ${dir.abs}. Use scaffold_mode first.`, written: [] as string[] };
  }
  const planned: { loc: { ok: true; abs: string; rel: string; root: string }; contents: string; file: string }[] = [];
  for (const f of opts.files ?? []) {
    const loc = resolveModeFile(root, opts.id, f.file);
    if (!loc.ok) return { ok: false, error: loc.error, written: [] as string[] };
    const sizeErr = assertWriteSize(path.basename(loc.abs), f.contents ?? '');
    if (sizeErr) return { ok: false, error: sizeErr, written: [] as string[] };
    planned.push({ loc, contents: f.contents ?? '', file: f.file });
  }
  if (opts.validate !== false) {
    const manifestFile = planned.find((f) => path.basename(f.loc.abs) === 'manifest.json');
    const shaderFile = planned.find((f) => /\.(frag|glsl)$/.test(path.basename(f.loc.abs)) || path.basename(f.loc.abs) === 'shader.frag');
    const manifestText = manifestFile?.contents ?? (fs.existsSync(path.join(dir.abs, 'manifest.json')) ? fs.readFileSync(path.join(dir.abs, 'manifest.json'), 'utf8') : null);
    const shaderText = shaderFile?.contents ?? (fs.existsSync(path.join(dir.abs, 'shader.frag')) ? fs.readFileSync(path.join(dir.abs, 'shader.frag'), 'utf8') : null);
    const issues: { level: string; code: string; message: string }[] = [];
    let parsed: unknown = null;
    if (manifestText != null) {
      try { parsed = JSON.parse(manifestText); }
      catch (e) { issues.push({ level: 'error', code: 'manifest.json', message: (e as Error).message }); }
      if (parsed) {
        const v = validateManifest(parsed, { reserved: reservedModeNames(), entryExists: shaderText != null || fs.existsSync(path.join(dir.abs, 'shader.frag')) });
        issues.push(...v.issues);
      }
    }
    if (shaderText != null) issues.push(...lintBody(shaderText));
    const validation = { ok: !issues.some((i) => i.level === 'error'), issues, folder: dir.abs, boundary: GROUP_BOUNDARY_MESSAGE };
    if (!validation.ok) {
      return { ok: false, written: [] as string[], validation, error: 'validation failed; files were not written' };
    }
  }
  const written: string[] = [];
  for (const f of planned) {
    fs.writeFileSync(f.loc.abs, f.contents, 'utf8');
    if (!isInsideRoot(root, f.loc.abs)) {
      return { ok: false, error: `write of ${f.file} escaped the Modes directory; the file was not accepted`, written };
    }
    written.push(f.loc.abs);
  }
  const validation = opts.validate === false ? null : validateMode({ id: opts.id, dir: root });
  return { ok: validation ? validation.ok : true, written, validation, error: validation && !validation.ok ? (validation.error ?? 'validation failed') : undefined };
}

export async function inspectRunningMode(opts: { url?: string } = {}) {
  // Read-only GETs: allowed against any loopback engine, official included.
  const target = resolveEngineTarget(opts.url, { mutating: false });
  if (!target.ok) return { ok: false, url: target.base, code: target.code, error: target.error };
  const base = target.base;
  const catalog = await getJson(`${base}/api/modes`);
  const status = await getJson(`${base}/api/modes/status`);
  return {
    ok: !catalog.error || catalog.status === 200,
    url: base,
    catalog: catalog.error ? { error: catalog.error, status: catalog.status } : catalog.body,
    status: status.error ? { error: status.error, status: status.status } : status.body,
  };
}

export async function triggerReload(opts: { url?: string } = {}) {
  // Mutating: refuses the official engine unless VJFX_MCP_ALLOW_OFFICIAL=1 (engineGuard.ts).
  const target = resolveEngineTarget(opts.url, { mutating: true });
  if (!target.ok) return { ok: false, url: target.base, code: target.code, error: target.error };
  const base = target.base;
  const res = await postJson(`${base}/api/modes/reload`, {});
  return {
    ok: !res.error,
    url: base,
    catalog: res.error ? { error: res.error, status: res.status } : res.body,
  };
}

async function getJson(url: string): Promise<{ body?: any; error?: string; status?: number }> {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    const text = await res.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* keep text */ }
    if (!res.ok) return { error: `HTTP ${res.status}`, status: res.status, body };
    return { body, status: res.status };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

async function postJson(url: string, body: unknown): Promise<{ body?: any; error?: string; status?: number }> {
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
    const text = await res.text();
    let parsed: any = text;
    try { parsed = JSON.parse(text); } catch { /* keep text */ }
    if (!res.ok) return { error: `HTTP ${res.status}`, status: res.status, body: parsed };
    return { body: parsed, status: res.status };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

export function defaultModesDirInfo() {
  return defaultModesDir();
}
