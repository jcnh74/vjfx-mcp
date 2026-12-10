// Shared path-safety helpers for the Modes folder (CLI, MCP, scanners).
// A write or read never follows a symlink out of the configured root, and
// never accepts `..` or absolute paths as a package-relative name.
// Pattern followed: src/modes/scanNode.ts and src/modes/catalog.ts isSafeEntryName.
// Original MIT-licensed work for VJFX.
import fs from 'node:fs';
import path from 'node:path';
import { MODE_ID_RE, MODE_LIMITS } from './limits';
import { isSafeEntryName } from './catalog';
import { defaultModesDir } from './scanNode';

export const ALLOWED_MODE_FILES = new Set(['manifest.json', 'shader.frag', 'LICENSE', 'README.md', 'README']);

export function modesRoot(dir?: string): string {
  return path.resolve(dir || defaultModesDir());
}

export type SafePathOk = { ok: true; abs: string; rel: string; root: string };
export type SafePathErr = { ok: false; error: string };
export type SafePath = SafePathOk | SafePathErr;

function realOrSelf(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/** Realpath the longest existing prefix and append the rest (macOS /var vs /private/var, new files). */
function resolveExistingPrefix(p: string): string {
  const abs = path.resolve(p);
  const parts: string[] = [];
  let prefix = abs;
  while (true) {
    try {
      if (fs.existsSync(prefix)) return parts.length ? path.join(fs.realpathSync(prefix), ...parts) : fs.realpathSync(prefix);
    } catch { break; }
    const parent = path.dirname(prefix);
    if (parent === prefix) break;
    parts.unshift(path.basename(prefix));
    prefix = parent;
  }
  return abs;
}

/** True if `candidate` is the root or a path inside it (after resolve; symlink-aware when the path exists). */
export function isInsideRoot(root: string, candidate: string): boolean {
  const r = resolveExistingPrefix(root);
  const check = resolveExistingPrefix(candidate);
  return check === r || check.startsWith(r + path.sep);
}

/** Resolve a mode id (folder name) under the Modes root. Refuses path traversal. */
export function resolveModeDir(root: string, idOrRel: string): SafePath {
  const trimmed = String(idOrRel ?? '').trim();
  if (!trimmed) return { ok: false, error: 'mode id is required' };
  if (path.isAbsolute(trimmed) || trimmed.includes('\0')) {
    return { ok: false, error: `refusing absolute or unsafe path "${trimmed}"; pass a mode id (folder name) under the Modes directory` };
  }
  const rel = trimmed.replace(/\\/g, '/').replace(/^\/+/, '');
  if (rel.split('/').some((p) => p === '..' || p === '' || p === '.')) {
    return { ok: false, error: `refusing path "${trimmed}": mode ids cannot contain ".." or empty segments` };
  }
  const folder = rel.split('/')[0];
  if (!MODE_ID_RE.test(folder)) {
    return { ok: false, error: `invalid mode id "${folder}": must match ${MODE_ID_RE}` };
  }
  const abs = path.resolve(root, rel);
  if (!isInsideRoot(root, abs)) {
    return { ok: false, error: `path "${trimmed}" escapes the Modes directory (${root})` };
  }
  return { ok: true, abs, rel, root: path.resolve(root) };
}

/** Resolve a file inside a mode package. Only safe entry names at the package root are allowed. */
export function resolveModeFile(root: string, modeId: string, fileName: string): SafePath {
  const dir = resolveModeDir(root, modeId);
  if (!dir.ok) return dir;
  const base = path.basename(String(fileName ?? ''));
  if (base !== fileName || base.includes('..') || path.isAbsolute(fileName) || fileName.includes('/') || fileName.includes('\\')) {
    return { ok: false, error: `refusing file name "${fileName}": files must be a basename in the mode folder (no directories or "..")` };
  }
  if (!ALLOWED_MODE_FILES.has(base) && !isSafeEntryName(base)) {
    return { ok: false, error: `refusing file "${base}": allowed names are ${[...ALLOWED_MODE_FILES].join(', ')} or a safe entry basename` };
  }
  const abs = path.join(dir.abs, base);
  if (!isInsideRoot(root, abs)) {
    return { ok: false, error: `file "${base}" escapes the Modes directory` };
  }
  try {
    if (fs.existsSync(abs) && fs.lstatSync(abs).isSymbolicLink()) {
      const rp = fs.realpathSync(abs);
      if (!isInsideRoot(root, rp)) return { ok: false, error: `refusing symlink "${base}" that points outside the Modes directory` };
    }
  } catch { /* missing is fine for a write */ }
  return { ok: true, abs, rel: `${dir.rel}/${base}`, root: dir.root };
}

export function assertWriteSize(fileName: string, text: string): string | null {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (fileName === 'manifest.json' && bytes > MODE_LIMITS.manifestBytes) {
    return `manifest.json is ${bytes} bytes; the limit is ${MODE_LIMITS.manifestBytes}`;
  }
  if ((fileName === 'shader.frag' || fileName.endsWith('.frag') || fileName.endsWith('.glsl')) && bytes > MODE_LIMITS.shaderBytes) {
    return `${fileName} is ${bytes} bytes; the limit is ${MODE_LIMITS.shaderBytes}`;
  }
  if (bytes > MODE_LIMITS.packageBytes) return `${fileName} is ${bytes} bytes; the package limit is ${MODE_LIMITS.packageBytes}`;
  return null;
}
