#!/usr/bin/env bun
// vjfx-mode — CLI wrapper around the shared Mode SDK validator, scaffolder and inspector.
// Original MIT-licensed work for VJFX.
import {
  inspectRunningMode,
  listModes,
  scaffold,
  validateMode,
  configuredModesDir,
} from '../../src/modes/mcpTools';
import fs from 'node:fs';
import { previewMode, startPreviewEngine, type ScenarioName } from '../../src/modes/mcpEngine';

function arg(flag: string, argv: string[]): string | undefined {
  const i = argv.indexOf(flag);
  if (i < 0 || i === argv.length - 1) return undefined;
  return argv[i + 1];
}
function has(flag: string, argv: string[]): boolean { return argv.includes(flag); }

function usage(): string {
  return `vjfx-mode — build and validate VJFX Tier 1 modes (Mode + Dynamics controls only)

Usage:
  vjfx-mode init <id> [--name Name] [--author Name] [--dir path] [--force]
  vjfx-mode validate [id|path] [--dir path]
  vjfx-mode list [--dir path]
  vjfx-mode status [--url http://127.0.0.1:PORT]
  vjfx-mode engine [start|status|stop]          # TEST engine (5720); never the official app
  vjfx-mode preview <id> [--scenario calm|kick|drop|show] [--sheet] [--width 960] [--seconds 4] [--out file.png] [--url URL]

Environment:
  VJFX_MODES_DIR     Modes folder (default: ~/Documents/VJFX/Modes)
  VJFX_ENGINE_URL    Running VJFX loopback origin (default: the TEST engine http://127.0.0.1:5720)
  VJFX_MCP_ALLOW_OFFICIAL=1   allow mutating/rendering calls on the OFFICIAL engine (5300/5301). Off by default.
`;
}

async function main(argv: string[]): Promise<number> {
  const cmd = argv[0];
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    process.stdout.write(usage());
    return cmd ? 0 : 2;
  }
  if (cmd === 'init') {
    const id = argv[1];
    if (!id || id.startsWith('-')) {
      process.stderr.write('vjfx-mode init: a mode id is required\n');
      return 2;
    }
    const result = scaffold({
      id,
      name: arg('--name', argv),
      author: arg('--author', argv),
      dir: arg('--dir', argv),
      force: has('--force', argv),
    });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return result.ok ? 0 : 1;
  }
  if (cmd === 'validate') {
    const target = argv[1] && !argv[1].startsWith('-') ? argv[1] : undefined;
    const dir = arg('--dir', argv);
    const looksLikePath = !!target && (target.includes('/') || target.includes('\\') || target.endsWith('.json') || target.endsWith('.frag'));
    const result = validateMode(looksLikePath ? { path: target, dir } : { id: target, dir });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return result.ok ? 0 : 1;
  }
  if (cmd === 'list') {
    const result = listModes(arg('--dir', argv));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return result.ok ? 0 : 1;
  }
  if (cmd === 'status') {
    const result = await inspectRunningMode({ url: arg('--url', argv) });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return result.ok ? 0 : 1;
  }
  if (cmd === 'engine') {
    const r = startPreviewEngine({ action: argv[1] && !argv[1].startsWith('-') ? argv[1] : 'start', modesDir: arg('--dir', argv) });
    process.stdout.write(JSON.stringify(r.value, null, 2) + '\n');
    return r.value.ok ? 0 : 1;
  }
  if (cmd === 'preview') {
    const id = argv[1];
    if (!id || id.startsWith('-')) { process.stderr.write('vjfx-mode preview: a mode id is required\n'); return 2; }
    const r = await previewMode({
      id,
      url: arg('--url', argv),
      dir: arg('--dir', argv),
      scenario: arg('--scenario', argv) as ScenarioName | undefined,
      contactSheet: has('--sheet', argv),
      width: arg('--width', argv) ? Number(arg('--width', argv)) : undefined,
      seconds: arg('--seconds', argv) ? Number(arg('--seconds', argv)) : undefined,
    });
    const out = arg('--out', argv);
    if (out && r.images[0]) { fs.writeFileSync(out, Buffer.from(r.images[0].data, 'base64')); (r.value as any).savedTo = out; }
    process.stdout.write(JSON.stringify(r.value, null, 2) + '\n');
    return r.value.ok ? 0 : 1;
  }
  process.stderr.write(`unknown command: ${cmd}\n${usage()}`);
  return 2;
}

const code = await main(process.argv.slice(2));
process.exit(code);
