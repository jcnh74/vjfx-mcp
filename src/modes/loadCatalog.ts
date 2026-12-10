// Validate one scanned Modes-folder entry (a CatalogMode) into a checked manifest or a status with issues. This is the
// pure half of the VJFX app's mode loader (the app adds the GL runner and registry on top); the MCP server uses it so
// list_modes and validate_mode report exactly what the app will say when it loads the same folder.
// Original MIT-licensed work for VJFX.
import { reservedModeNames } from './appLineup';
import { MODE_LIMITS } from './limits';
import { validateManifest, toModeSpec, type Issue, type ModeManifest } from './manifest';
import type { ModeSpec } from './modeSpec';
import { lintBody } from './glsl';
import type { CatalogMode } from './catalog';

export type UserModeState = 'ok' | 'error' | 'quarantined';
export type UserModeStatus = {
  id: string | null; folder: string; name: string | null; state: UserModeState; rev: string;
  issues: Issue[]; error: string | null; warmupMs?: number; quarantineReason?: string;
};

type Loaded = { manifest: ModeManifest; spec: ModeSpec; rev: string };

/** Pure: validate one catalog entry into a checked manifest or a status with issues. */
export function loadCatalogMode(c: CatalogMode, taken: ReadonlySet<string>, reserved: ReadonlySet<string> = reservedModeNames()): { loaded: Loaded | null; status: UserModeStatus } {
  const status: UserModeStatus = { id: null, folder: c.folder, name: null, state: 'error', rev: c.rev, issues: [], error: null };
  const fail = (msg: string) => { status.error = msg; return { loaded: null, status }; };
  if (c.error) return fail(c.error);
  if (c.manifestText == null) return fail('manifest.json missing');
  let raw: unknown;
  try { raw = JSON.parse(c.manifestText); } catch (e) { return fail(`manifest.json is not valid JSON: ${(e as Error).message}`); }
  const v = validateManifest(raw, { reserved, packageBytes: c.packageBytes, entryBytes: c.entryBytes, entryExists: c.entryExists });
  status.issues = v.issues;
  const r = raw as any;
  status.id = typeof r?.id === 'string' ? r.id : null;
  status.name = typeof r?.name === 'string' ? r.name.trim() : null;
  if (!v.ok || !v.manifest) return fail(v.issues.filter((i) => i.level === 'error').map((i) => i.message).join('; '));
  const m = v.manifest;
  if (m.id !== c.folder) status.issues.push({ level: 'warning', code: 'id.folder', message: `id "${m.id}" differs from its folder "${c.folder}"` });
  if (taken.has(m.name.toLowerCase()) || taken.has(`id:${m.id}`)) return fail(`another user mode already uses the name "${m.name}" or id "${m.id}"`);
  if (c.entryText == null) return fail(c.entryExists ? `${m.entry} is over ${MODE_LIMITS.shaderBytes} bytes` : `${m.entry} not found`);
  const lint = lintBody(c.entryText);
  for (const l of lint) status.issues.push({ level: l.level, code: l.code, message: `${m.entry}${l.line ? ':' + l.line : ''}: ${l.message}` });
  if (lint.some((l) => l.level === 'error')) return fail(lint.filter((l) => l.level === 'error').map((l) => `${m.entry}${l.line ? ':' + l.line : ''}: ${l.message}`).join('; '));
  status.state = 'ok';
  return { loaded: { manifest: m, spec: toModeSpec(m), rev: c.rev }, status };
}
