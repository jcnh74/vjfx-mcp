// VJFX user modes: the /api/modes catalog shape. Produced by the VJFX app
// and scanNode.ts; consumed by the app's mode loader and loadCatalog.ts. Scanners do
// I/O, path safety and size caps only; manifest + GLSL validation happens once,
// in TypeScript (manifest.ts / glsl.ts), so every surface agrees.
// Original MIT-licensed work for VJFX.

export type CatalogMode = {
  /** Folder name under the Modes root. */
  folder: string;
  /** Raw manifest.json text (null if missing or over the size cap). */
  manifestText: string | null;
  /** Entry file named by the manifest (basename only). */
  entry: string | null;
  /** Entry source (null if missing or over MODE_LIMITS.shaderBytes). */
  entryText: string | null;
  entryBytes: number;
  entryExists: boolean;
  /** Total bytes of regular files in the package (walk stops past the textures ceiling). */
  packageBytes: number;
  /** Content revision: changes whenever any file's size / mtime changes. */
  rev: string;
  /** Scanner-level problem (missing manifest, unsafe path, oversize). */
  error: string | null;
};
export type Catalog = { root: string; rev: string; modes: CatalogMode[] };

/** Folder names the scanner ignores (dotfiles, _templates, node_modules, .disabled). */
export function isIgnoredFolder(name: string): boolean {
  return name.startsWith('.') || name.startsWith('_') || name === 'node_modules';
}
/** Entry names must be a plain file at the package root. */
export function isSafeEntryName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9_.-]+$/.test(name) && !name.includes('..') && name.length <= 64;
}
/** FNV-1a over a string, hex. Stable across Swift and TS for revision ids. */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
