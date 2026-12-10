// Scaffold a Tier 1 user-mode package (manifest.json + shader.frag + MIT LICENSE).
// Used by `vjfx-mode init` and the MCP `scaffold_mode` tool — the same path
// for custom modes, new default modes, and addon packs.
// Original MIT-licensed work for VJFX.
import fs from 'node:fs';
import path from 'node:path';
import { MODE_ID_RE } from './limits';
import { validateManifest, type ModeManifest } from './manifest';
import { lintBody } from './glsl';
import { reservedModeNames } from './appLineup';
import { modesRoot, resolveModeDir } from './safePath';

export type ScaffoldOpts = {
  id: string;
  name?: string;
  author?: string;
  dir?: string;
  force?: boolean;
  description?: string;
};

export type ScaffoldResult = {
  ok: boolean;
  id: string;
  name: string;
  folder: string;
  files: string[];
  issues: { level: string; code: string; message: string }[];
  error?: string;
};

export function titleFromId(id: string): string {
  return id.split('-').filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

export function defaultManifest(opts: { id: string; name?: string; author?: string; description?: string }): ModeManifest {
  const name = opts.name?.trim() || titleFromId(opts.id);
  return {
    schemaVersion: '1',
    apiVersion: '1.0',
    id: opts.id,
    name,
    version: '1.0.0',
    author: { name: opts.author?.trim() || 'VJFX' },
    license: 'MIT',
    description: opts.description?.trim() || `${name}: a Tier 1 VJFX mode.`,
    tags: ['custom'],
    tier: 'shader',
    entry: 'shader.frag',
    render: { resolutionScale: 1, audio: true },
    controls: [
      {
        title: 'Shape',
        group: 'mode',
        ctls: [
          { key: 'scale', label: 'Scale', type: 'slider', min: 0.2, max: 3, step: 0.01, default: 1, group: 'mode' },
          { key: 'tint', label: 'Tint', type: 'color', default: '#ffd2a0', group: 'mode' },
        ],
      },
      {
        title: 'Motion',
        group: 'dynamics',
        ctls: [
          { key: 'speed', label: 'Speed', type: 'slider', min: 0, max: 2, step: 0.01, default: 0.35, group: 'dynamics' },
          { key: 'pulse', label: 'Audio pulse', type: 'slider', min: 0, max: 2, step: 0.01, default: 0.6, group: 'dynamics' },
        ],
      },
    ],
    dynamicsKeys: ['speed', 'pulse'],
    presets: {
      Calm: { speed: 0.12, pulse: 0.2, scale: 0.85 },
      Bloom: { speed: 0.7, pulse: 1.2, scale: 1.4, tint: '#ff9ad5' },
    },
  };
}

export function defaultShader(): string {
  return `// VJFX Tier 1 shader. Write vec4 render(vec2 uv). Do not declare uniforms or main().
// SDK uniforms include uTime, uResolution, uKick, uBass, uBeatPhase, …
// Manifest controls appear as u_<key> (u_scale, u_tint, u_speed, u_pulse).
vec4 render(vec2 uv) {
  vec2 p = (uv - 0.5) * u_scale;
  float a = atan(p.y, p.x);
  float r = length(p);
  float wave = 0.5 + 0.5 * sin(6.28318 * r - uTime * (0.4 + u_speed * 2.0) + uKick * u_pulse);
  vec3 col = u_tint * wave;
  float ring = smoothstep(0.45, 0.2, abs(r - 0.35 + 0.05 * sin(a * 6.0 + uTime)));
  return vec4(col * (0.35 + 0.65 * ring), 1.0);
}
`;
}

export function defaultLicense(author: string): string {
  const year = new Date().getFullYear();
  return `MIT License

Copyright (c) ${year} ${author}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
}

export function scaffoldMode(opts: ScaffoldOpts): ScaffoldResult {
  const id = String(opts.id ?? '').trim();
  if (!MODE_ID_RE.test(id)) {
    return { ok: false, id, name: '', folder: '', files: [], issues: [], error: `invalid mode id "${id}": must match ${MODE_ID_RE}` };
  }
  const root = modesRoot(opts.dir);
  const loc = resolveModeDir(root, id);
  if (!loc.ok) return { ok: false, id, name: opts.name ?? '', folder: '', files: [], issues: [], error: loc.error };
  if (fs.existsSync(loc.abs) && !opts.force) {
    return { ok: false, id, name: opts.name ?? '', folder: loc.abs, files: [], issues: [], error: `folder already exists: ${loc.abs} (pass force to overwrite safe files)` };
  }
  const manifest = defaultManifest({ id, name: opts.name, author: opts.author, description: opts.description });
  const shader = defaultShader();
  const v = validateManifest(manifest, { reserved: reservedModeNames() });
  const lint = lintBody(shader);
  const issues = [...v.issues, ...lint];
  if (!v.ok || lint.some((i) => i.level === 'error')) {
    return { ok: false, id, name: manifest.name, folder: loc.abs, files: [], issues, error: 'scaffold failed validation' };
  }
  fs.mkdirSync(loc.abs, { recursive: true });
  const files = [
    ['manifest.json', JSON.stringify(manifest, null, 2) + '\n'],
    ['shader.frag', shader],
    ['LICENSE', defaultLicense(manifest.author.name)],
  ] as const;
  const written: string[] = [];
  for (const [name, text] of files) {
    const dest = path.join(loc.abs, name);
    if (fs.existsSync(dest) && !opts.force) continue;
    fs.writeFileSync(dest, text, 'utf8');
    written.push(dest);
  }
  return { ok: true, id, name: manifest.name, folder: loc.abs, files: written, issues };
}
