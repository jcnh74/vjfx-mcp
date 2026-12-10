// VJFX user modes: Node scanner for the Modes folder (Vite dev middleware and
// the future `vjfx-mode` CLI). Mirrors the VJFX app's mode scanner: same rules, same
// catalog shape (catalog.ts).
// Original MIT-licensed work for VJFX.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { MODE_LIMITS } from './limits';
import { fnv1a, isIgnoredFolder, isSafeEntryName, type Catalog, type CatalogMode } from './catalog';

export function defaultModesDir(): string {
  const env = process.env.VJFX_MODES_DIR;
  return env ? path.resolve(env.replace(/^~(?=$|\/)/, os.homedir())) : path.join(os.homedir(), 'Documents', 'VJFX', 'Modes');
}

function walk(dir: string, rel: string, out: { files: string[]; bytes: number }) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (out.bytes > MODE_LIMITS.packageBytesWithTextures) return;
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name), r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isSymbolicLink()) continue;            // never follow links out of the package
    if (e.isDirectory()) walk(p, r, out);
    else if (e.isFile()) { const st = fs.statSync(p); out.bytes += st.size; out.files.push(`${r}:${st.size}:${Math.floor(st.mtimeMs)}`); }
  }
}

export function scanPackage(root: string, folder: string): CatalogMode {
  const dir = path.join(root, folder);
  const m: CatalogMode = { folder, manifestText: null, entry: null, entryText: null, entryBytes: 0, entryExists: false, packageBytes: 0, rev: '', error: null };
  const acc = { files: [] as string[], bytes: 0 };
  try { walk(dir, '', acc); } catch (e) { m.error = `cannot read folder: ${(e as Error).message}`; }
  m.packageBytes = acc.bytes;
  m.rev = fnv1a(acc.files.sort().join('|'));
  if (acc.bytes > MODE_LIMITS.packageBytesWithTextures) { m.error = `package is over ${MODE_LIMITS.packageBytesWithTextures / 1048576} MB`; return m; }
  const mf = path.join(dir, 'manifest.json');
  if (!fs.existsSync(mf)) { m.error = 'manifest.json missing'; return m; }
  const ms = fs.statSync(mf).size;
  if (ms > MODE_LIMITS.manifestBytes) { m.error = `manifest.json is over ${MODE_LIMITS.manifestBytes / 1024} KB`; return m; }
  m.manifestText = fs.readFileSync(mf, 'utf8');
  let entry: unknown = null;
  try { entry = JSON.parse(m.manifestText)?.entry; } catch { /* validator reports the JSON error */ }
  if (isSafeEntryName(entry)) {
    m.entry = entry;
    const ep = path.join(dir, entry);
    try {
      const st = fs.lstatSync(ep);
      if (st.isFile()) {
        m.entryExists = true; m.entryBytes = st.size;
        if (st.size <= MODE_LIMITS.shaderBytes) m.entryText = fs.readFileSync(ep, 'utf8');
      }
    } catch { /* missing entry: validator reports */ }
  }
  return m;
}

export function scanModes(root: string): Catalog {
  const modes: CatalogMode[] = [];
  let names: fs.Dirent[] = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }); } catch { return { root, rev: fnv1a(''), modes }; }
  const real = fs.realpathSync(root);
  for (const e of names.sort((a, b) => a.name.localeCompare(b.name))) {
    if (isIgnoredFolder(e.name)) continue;
    const p = path.join(root, e.name);
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) {
      // A linked package is allowed only if it resolves inside the Modes root.
      try { const rp = fs.realpathSync(p); isDir = fs.statSync(rp).isDirectory() && rp.startsWith(real + path.sep); } catch { isDir = false; }
    }
    if (!isDir) continue;
    modes.push(scanPackage(root, e.name));
  }
  return { root, rev: fnv1a(modes.map((m) => `${m.folder}@${m.rev}`).join('|')), modes };
}

/** Seed the official MIT examples into a brand-new Modes folder (never overwrites). */
export function seedExamples(root: string, examplesDir: string): string[] {
  const seeded: string[] = [];
  if (fs.existsSync(root)) return seeded;
  fs.mkdirSync(root, { recursive: true });
  if (!fs.existsSync(examplesDir)) return seeded;
  for (const e of fs.readdirSync(examplesDir, { withFileTypes: true })) {
    if (!e.isDirectory() || isIgnoredFolder(e.name)) continue;
    fs.cpSync(path.join(examplesDir, e.name), path.join(root, e.name), { recursive: true, errorOnExist: false, force: false });
    seeded.push(e.name);
  }
  return seeded;
}
