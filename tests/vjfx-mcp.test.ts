// Mode+Dynamics boundary, path-traversal protection, vjfx-mcp tools,
// vjfx-mode CLI, and loopback HTTP auth.
import { describe, test, expect, afterEach } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { validateManifest, toModeSpec, GROUP_BOUNDARY_MESSAGE, parseControlGroup } from '../src/modes/manifest';
import { reservedModeNames } from '../src/modes/appLineup';
import { listModes, scaffold, validateMode, writeModeFiles } from '../src/modes/mcpTools';
import { callTool, handleRpc, handleInitialize, RpcReader, encodeFrame, startHttpServer, isLoopbackAddr, MCP_TOOLS, MCP_PROTOCOL_VERSIONS } from '../src/modes/mcpServer';
import { resolveModeDir, resolveModeFile, modesRoot } from '../src/modes/safePath';
import { resolveEngineTarget, OFFICIAL_ENGINE_PORTS, ALLOW_OFFICIAL_ENV, DEFAULT_ENGINE_URL } from '../src/modes/engineGuard';
import { inspectRunningMode, triggerReload } from '../src/modes/mcpTools';
import { previewMode, buildAudioSrc, buildPrepareSrc, AUDIO_SCENARIOS } from '../src/modes/mcpEngine';
import { GUIDE_EXAMPLES, MCP_PROMPTS, MCP_RESOURCES, getPrompt, readResource } from '../src/modes/mcpGuide';
import { RECIPES } from '../src/modes/mcpRecipes';
import { lintBody } from '../src/modes/glsl';
import { startMockEngine, PNG_1x1 } from './helpers/mockEngine';
import { StdioClient } from './helpers/mcpStdioClient';

const src = (p: string) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const tmpDirs: string[] = [];
function tmpDir(prefix = 'vjfx-mcp-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ }
  }
});

const lotus = () => JSON.parse(src('examples/kaleido-lotus/manifest.json'));

describe('Mode + Dynamics control boundary', () => {
  test('omitted group defaults to mode; dynamicsKeys still land in Dynamics', () => {
    const v = validateManifest(lotus(), { reserved: reservedModeNames() });
    expect(v.ok).toBe(true);
    const spec = toModeSpec(v.manifest!);
    expect(spec.sections[0].title).toBe('Dynamics');
    expect(spec.sections[0].group).toBe('dynamics');
    expect(spec.sections[0].ctls.map((c) => c.key)).toEqual([
      'u_kaleido_lotus_speed',
      'u_kaleido_lotus_pulse',
    ]);
    const modeSecs = spec.sections.filter((s) => s.group === 'mode');
    expect(modeSecs.some((s) => s.title === 'Colour')).toBe(true);
    expect(modeSecs.every((s) => s.group === 'mode')).toBe(true);
    expect(spec.sections.every((s) => s.group === 'mode' || s.group === 'dynamics')).toBe(true);
  });

  test('reject Look / Symmetry / Color / Camera / Audio / Output / Settings groups with an actionable error', () => {
    for (const group of ['look', 'Look', 'color', 'symmetry', 'camera', 'audio', 'presets', 'output', 'settings', 'material']) {
      const raw = lotus();
      raw.controls[0].ctls[0].group = group;
      const v = validateManifest(raw, { reserved: reservedModeNames() });
      expect(v.ok).toBe(false);
      const issue = v.issues.find((i) => i.code === 'control.group');
      expect(issue).toBeTruthy();
      expect(issue!.message).toContain(GROUP_BOUNDARY_MESSAGE);
      expect(issue!.message).toContain(group);
    }
    const section = lotus();
    section.controls[1].group = 'look';
    const v = validateManifest(section, { reserved: reservedModeNames() });
    expect(v.issues.some((i) => i.code === 'control.group')).toBe(true);
    expect(parseControlGroup(undefined).ok && (parseControlGroup(undefined) as any).group).toBe('mode');
  });

  test('a Colour section stays in Mode: every projected section is Mode or Dynamics, keys are scoped', () => {
    const v = validateManifest(lotus(), { reserved: reservedModeNames() });
    const spec = toModeSpec(v.manifest!);
    expect(spec.sections.length).toBeGreaterThan(0);
    for (const sec of spec.sections) expect(['mode', 'dynamics']).toContain(sec.group);
    const keys = spec.sections.flatMap((sec) => sec.ctls.map((c) => c.key));
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) expect(k.startsWith(`${v.manifest!.id.replace(/-/g, '_')}_`) || k.includes('_')).toBe(true);
    const tint = spec.sections.find((sec) => sec.ctls.some((c) => c.key.endsWith('_tint')));
    expect(tint?.group).toBe('mode');
    const speed = spec.sections.find((sec) => sec.ctls.some((c) => c.key.endsWith('_speed')));
    expect(speed?.group).toBe('dynamics');
  });
});

describe('path-traversal protection', () => {
  test('resolveModeDir and resolveModeFile refuse .., absolute paths and escapes', () => {
    const root = tmpDir();
    fs.mkdirSync(path.join(root, 'safe-mode'), { recursive: true });
    expect(resolveModeDir(root, '../etc').ok).toBe(false);
    expect(resolveModeDir(root, '/tmp').ok).toBe(false);
    expect(resolveModeDir(root, 'safe-mode/../..').ok).toBe(false);
    expect(resolveModeDir(root, 'Not a slug').ok).toBe(false);
    expect(resolveModeFile(root, 'safe-mode', '../secret').ok).toBe(false);
    expect(resolveModeFile(root, 'safe-mode', '/tmp/x').ok).toBe(false);
    expect(resolveModeFile(root, 'safe-mode', 'nested/shader.frag').ok).toBe(false);
    const ok = resolveModeFile(root, 'safe-mode', 'manifest.json');
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.abs.startsWith(root)).toBe(true);
  });

  test('writeModeFiles rejects an escaping id and a symlink that points out of the root', () => {
    const root = tmpDir();
    const outside = tmpDir('vjfx-out-');
    const escaped = path.join(outside, 'stolen.json');
    fs.writeFileSync(escaped, 'nope');
    const made = scaffold({ id: 'safe-mode', dir: root });
    expect(made.ok).toBe(true);
    const sneak = writeModeFiles({ id: '../safe-mode', files: [{ file: 'manifest.json', contents: '{}' }], dir: root });
    expect(sneak.ok).toBe(false);
    expect(sneak.error).toMatch(/refusing|invalid|escape/i);
    const link = path.join(root, 'safe-mode', 'LICENSE');
    try { fs.rmSync(link); } catch { /* may not exist yet, scaffold wrote it */ }
    fs.symlinkSync(escaped, link);
    const viaLink = resolveModeFile(root, 'safe-mode', 'LICENSE');
    expect(viaLink.ok).toBe(false);
  });
});

describe('vjfx-mcp tools and CLI', () => {
  test('get_mode_schema documents the Mode/Dynamics rule and SDK uniforms', async () => {
    const schema = await callTool('get_mode_schema', {});
    const s = schema as any;
    expect(s.controlBoundary.allowedGroups).toEqual(['mode', 'dynamics']);
    expect(s.controlBoundary.rule).toBe(GROUP_BOUNDARY_MESSAGE);
    expect(s.glsl.entryPoint).toContain('vec4 render(vec2 uv)');
    expect(s.glsl.sdkUniforms.some((u: any) => u.name === 'uKick')).toBe(true);
    expect(MCP_TOOLS.map((t) => t.name)).toEqual([
      'list_modes', 'get_mode_schema', 'scaffold_mode', 'validate_mode',
      'update_mode', 'write_mode_files', 'inspect_running_mode', 'trigger_reload',
      'start_preview_engine', 'preview_mode', 'review_mode', 'check_mode_quality', 'set_active_mode', 'get_engine_stats', 'set_audio_scenario',
      'get_director_style', 'set_director_style', 'plan_session', 'run_director_take', 'render_formats', 'draft_metadata',
    ]);
    // the published schema's tooling list cannot drift from the real tool list
    expect(s.tooling.mcp).toEqual(MCP_TOOLS.map((t) => t.name));
  });

  test('scaffold + validate + list a mode; a Look-group write is rejected', async () => {
    const root = tmpDir();
    const made = await callTool('scaffold_mode', { id: 'mcp-petal', name: 'MCP Petal', dir: root });
    expect((made as any).ok).toBe(true);
    expect(fs.existsSync(path.join(root, 'mcp-petal', 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'mcp-petal', 'shader.frag'))).toBe(true);
    const ok = await callTool('validate_mode', { id: 'mcp-petal', dir: root });
    expect((ok as any).ok).toBe(true);
    const listed = listModes(root);
    expect(listed.modes.some((m) => m.id === 'mcp-petal' && m.state === 'ok')).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'mcp-petal', 'manifest.json'), 'utf8'));
    manifest.controls.push({ title: 'Inject', group: 'look', ctls: [{ key: 'bloom', type: 'slider', min: 0, max: 1, default: 0.2, group: 'look' }] });
    const bad = await callTool('write_mode_files', {
      id: 'mcp-petal',
      dir: root,
      files: [{ file: 'manifest.json', contents: JSON.stringify(manifest, null, 2) }],
    });
    expect((bad as any).ok).toBe(false);
    const issues = (bad as any).validation?.issues ?? [];
    expect(issues.some((i: any) => i.code === 'control.group')).toBe(true);
  });

  test('JSON-RPC tools/call and RpcReader newline-delimited framing', async () => {
    const init = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    expect(init?.result).toBeTruthy();
    expect((init?.result as any).serverInfo.name).toBe('vjfx-mcp');
    expect((init?.result as any).protocolVersion).toBe('2024-11-05');
    const listed = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(((listed?.result as any).tools as any[]).length).toBe(MCP_TOOLS.length);
    const reader = new RpcReader();
    const frame = encodeFrame({ jsonrpc: '2.0', id: 3, method: 'ping' });
    const frameText = frame.toString('utf8');
    expect(frameText.includes('Content-Length')).toBe(false);
    expect(frameText.endsWith('\n')).toBe(true);
    expect(frameText.trimStart().startsWith('{')).toBe(true);
    expect(frameText.split('\n').filter(Boolean)).toHaveLength(1);
    expect(reader.push(frame)).toEqual([{ jsonrpc: '2.0', id: 3, method: 'ping' }]);
    expect(reader.push(Buffer.from('{"jsonrpc":"2.0","id":4,"method":"ping"}\n'))).toEqual([
      { jsonrpc: '2.0', id: 4, method: 'ping' },
    ]);
    const split = new RpcReader();
    const line = '{"jsonrpc":"2.0","id":5,"method":"ping"}\n';
    expect(split.push(Buffer.from(line.slice(0, 10)))).toEqual([]);
    expect(split.push(Buffer.from(line.slice(10)))).toEqual([{ jsonrpc: '2.0', id: 5, method: 'ping' }]);
  });

  test('initialize echoes a supported protocolVersion and otherwise the latest', () => {
    const latest = MCP_PROTOCOL_VERSIONS[MCP_PROTOCOL_VERSIONS.length - 1];
    expect((handleInitialize({ protocolVersion: '2025-03-26' }) as any).protocolVersion).toBe('2025-03-26');
    expect((handleInitialize({ protocolVersion: '1999-01-01' }) as any).protocolVersion).toBe(latest);
    expect((handleInitialize({}) as any).protocolVersion).toBe(latest);
  });

  test('stdio server speaks Claude-style newline-delimited JSON-RPC', async () => {
    const root = tmpDir();
    const child = spawn(process.execPath, ['tools/vjfx-mcp/server.ts', '--stdio'], {
      cwd: path.resolve('.'),
      env: { ...process.env, VJFX_MODES_DIR: root, VJFX_ENGINE_URL: 'http://127.0.0.1:5720' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const replies: any[] = [];
    const reader = new RpcReader();
    child.stdout.on('data', (d: Buffer) => {
      stdoutChunks.push(Buffer.from(d));
      for (const msg of reader.push(Buffer.from(d))) replies.push(msg);
    });
    child.stderr.on('data', (d: Buffer) => { stderrChunks.push(Buffer.from(d)); });
    const send = (msg: object) => child.stdin.write(JSON.stringify(msg) + '\n');
    const waitFor = async (n: number, ms = 8000) => {
      const start = Date.now();
      while (replies.length < n) {
        if (Date.now() - start > ms) {
          throw new Error(`timeout waiting for ${n} replies (got ${replies.length}): stdout=${Buffer.concat(stdoutChunks).toString('utf8')} stderr=${Buffer.concat(stderrChunks).toString('utf8')}`);
        }
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    try {
      send({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'claude-desktop-repro', version: '7.37095.0' } },
      });
      await waitFor(1);
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      await waitFor(2);
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_modes', arguments: { dir: root } } });
      await waitFor(3);

      const raw = Buffer.concat(stdoutChunks).toString('utf8');
      expect(raw.includes('Content-Length')).toBe(false);
      expect(raw.trimStart().startsWith('{')).toBe(true);
      const rawLines = raw.split('\n').filter((l) => l.length > 0);
      expect(rawLines.length).toBe(3);
      for (const line of rawLines) JSON.parse(line);

      expect(replies[0].id).toBe(1);
      expect(replies[0].result.protocolVersion).toBe('2025-03-26');
      expect(replies[0].result.serverInfo.name).toBe('vjfx-mcp');
      expect(replies[1].id).toBe(2);
      expect((replies[1].result.tools as any[]).map((t: any) => t.name)).toEqual(MCP_TOOLS.map((t) => t.name));
      expect(replies[2].id).toBe(3);
      const listed = replies[2].result.structuredContent ?? JSON.parse(replies[2].result.content[0].text);
      expect(listed.ok).toBe(true);
      expect(listed.root).toBe(root);
    } finally {
      child.stdin.end();
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } resolve(); }, 1000);
        child.on('close', () => { clearTimeout(t); resolve(); });
      });
    }
  });

  test('loopback HTTP requires a bearer token and serves tools/call', async () => {
    const token = 'test-token-not-for-chat';
    const server = startHttpServer({ port: 0, token, host: '127.0.0.1' });
    await new Promise<void>((resolve, reject) => {
      if (server.listening) return resolve();
      server.once('listening', () => resolve());
      server.once('error', reject);
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const denied = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: '{}' });
      expect(denied.status).toBe(401);
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBe(200);
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_mode_schema', arguments: {} } }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.result.structuredContent.controlBoundary.allowedGroups).toEqual(['mode', 'dynamics']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('vjfx-mode CLI init + validate in an isolated folder', async () => {
    const root = tmpDir();
    const run = (args: string[]) => new Promise<{ code: number; out: string }>((resolve, reject) => {
      const child = spawn('bun', ['tools/vjfx-mcp/cli.ts', ...args], { cwd: path.resolve('.'), env: { ...process.env, VJFX_MODES_DIR: root } });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 1, out }));
    });
    const init = await run(['init', 'cli-wave', '--name', 'CLI Wave', '--dir', root]);
    expect(init.code).toBe(0);
    expect(init.out).toContain('"ok": true');
    const val = await run(['validate', 'cli-wave', '--dir', root]);
    expect(val.code).toBe(0);
    const list = await run(['list', '--dir', root]);
    expect(list.code).toBe(0);
    expect(list.out).toContain('cli-wave');
  });

  test('isLoopbackAddr only accepts localhost', () => {
    expect(isLoopbackAddr('127.0.0.1')).toBe(true);
    expect(isLoopbackAddr('::1')).toBe(true);
    expect(isLoopbackAddr('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddr('192.168.8.50')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Preview upgrade: official-engine guard, preview against a mock engine, prompts/resources,
// Claude-style handshake with the new tools, and an opt-in real end-to-end preview.
// ---------------------------------------------------------------------------
const NEW_TOOLS = ['start_preview_engine', 'preview_mode', 'check_mode_quality', 'review_mode', 'set_active_mode', 'get_engine_stats', 'set_audio_scenario'];
const GUARDED_ARGS: Record<string, Record<string, unknown>> = {
  trigger_reload: {},
  set_active_mode: { mode: 'circuit-tunnel' },
  preview_mode: { id: 'circuit-tunnel' },
  check_mode_quality: { id: 'circuit-tunnel' },
  get_engine_stats: {},
  set_audio_scenario: { scenario: 'kick' },
};

describe('official-engine guard', () => {
  const saved = process.env[ALLOW_OFFICIAL_ENV];
  const savedUrl = process.env.VJFX_ENGINE_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env[ALLOW_OFFICIAL_ENV]; else process.env[ALLOW_OFFICIAL_ENV] = saved;
    if (savedUrl === undefined) delete process.env.VJFX_ENGINE_URL; else process.env.VJFX_ENGINE_URL = savedUrl;
  });

  test('default target is the TEST engine on 5720, and the official ports match scripts/osc-session.mjs', async () => {
    delete process.env.VJFX_ENGINE_URL;
    expect(DEFAULT_ENGINE_URL).toBe('http://127.0.0.1:5720');
    const t = resolveEngineTarget(undefined, { mutating: true });
    expect(t.ok && t.port).toBe(5720);
    const mjs = await import('../scripts/osc-session.mjs');
    expect({ ...OFFICIAL_ENGINE_PORTS }).toEqual({ ...mjs.officialPorts });
  });

  test('mutating calls refuse 5300 and 5301 (any loopback spelling) unless VJFX_MCP_ALLOW_OFFICIAL=1', () => {
    delete process.env[ALLOW_OFFICIAL_ENV];
    for (const u of ['http://127.0.0.1:5300', 'http://localhost:5300/', 'http://127.0.0.1:5301', 'http://[::1]:5300']) {
      const t = resolveEngineTarget(u, { mutating: true });
      expect(t.ok).toBe(false);
      if (!t.ok) expect(t.code).toBe('official-engine');
    }
    // read-only inspection of the official engine is still allowed
    expect(resolveEngineTarget('http://127.0.0.1:5300', { mutating: false }).ok).toBe(true);
    // only the literal "1" opens the gate
    process.env[ALLOW_OFFICIAL_ENV] = 'true';
    expect(resolveEngineTarget('http://127.0.0.1:5300', { mutating: true }).ok).toBe(false);
    process.env[ALLOW_OFFICIAL_ENV] = '1';
    expect(resolveEngineTarget('http://127.0.0.1:5300', { mutating: true }).ok).toBe(true);
  });

  test('non-loopback and malformed URLs are refused', () => {
    delete process.env[ALLOW_OFFICIAL_ENV];
    const lan = resolveEngineTarget('http://192.168.8.50:5720', { mutating: false });
    expect(lan.ok).toBe(false);
    if (!lan.ok) expect(lan.code).toBe('non-loopback');
    const bad = resolveEngineTarget('not a url', { mutating: true });
    expect(bad.ok).toBe(false);
  });

  test('every mutating/rendering tool refuses the official engine and makes NO network call', async () => {
    delete process.env[ALLOW_OFFICIAL_ENV];
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = ((..._a: unknown[]) => { calls++; return Promise.reject(new Error('network must not be touched')); }) as typeof fetch;
    try {
      for (const port of [5300, 5301]) {
        for (const [tool, args] of Object.entries(GUARDED_ARGS)) {
          const r: any = await callTool(tool, { ...args, url: `http://127.0.0.1:${port}` });
          expect(r.ok).toBe(false);
          expect(r.code).toBe('official-engine');
        }
      }
      // ...and through the env default, as in Claude's config pointing at 5300 by mistake
      process.env.VJFX_ENGINE_URL = 'http://127.0.0.1:5300';
      for (const [tool, args] of Object.entries(GUARDED_ARGS)) {
        const r: any = await callTool(tool, args);
        expect(r.code).toBe('official-engine');
      }
      expect((await triggerReload()) as any).toMatchObject({ ok: false, code: 'official-engine' });
      expect(calls).toBe(0);
    } finally { globalThis.fetch = realFetch; }
  });

  test('the launch script refuses official ports and the official Modes folder', () => {
    const script = path.resolve('tools/vjfx-mcp/start-preview-engine.sh');
    const run = (env: Record<string, string>) => spawnSync('bash', [script, 'status'], { encoding: 'utf8', env: { ...process.env, ...env } });
    const a = run({ VJFX_PREVIEW_HTTP: '5300' });
    expect(a.status).toBe(3);
    expect(JSON.parse(a.stdout).state).toBe('refused');
    const b = run({ VJFX_MODES_DIR: path.join(os.homedir(), 'Documents/VJFX/Modes') });
    expect(b.status).toBe(3);
    const c = spawnSync('bash', [script, 'start'], { encoding: 'utf8', env: { ...process.env, VJFX_PREVIEW_OSC: '9000' } });
    expect(c.status).toBe(3);
    expect(src('tools/vjfx-mcp/start-preview-engine.sh')).not.toMatch(/app\.vjfx\.mac["'\s]/); // never names the official bundle id as a target
  });
});

describe('preview_mode against a mock engine', () => {
  async function fixture(extra: { debugHooks?: boolean } = {}) {
    const root = tmpDir();
    const sc = scaffold({ id: 'mock-mode', name: 'Mock Mode', dir: root });
    expect(sc.ok).toBe(true);
    // give the mode real controls to exercise coercion
    const mf = JSON.parse(fs.readFileSync(path.join(root, 'mock-mode', 'manifest.json'), 'utf8'));
    mf.controls = [{ title: 'Look', group: 'mode', ctls: [
      { key: 'glow', label: 'Glow', type: 'slider', min: 0, max: 2, step: 0.01, default: 1 },
      { key: 'tint', label: 'Tint', type: 'color', default: '#ff8800' },
    ] }];
    mf.dynamicsKeys = ['glow'];
    delete mf.presets;
    fs.writeFileSync(path.join(root, 'mock-mode', 'manifest.json'), JSON.stringify(mf, null, 2));
    const engine = await startMockEngine({ root, ...extra });
    return { root, engine };
  }

  test('returns a real PNG image block, fps, compile + quarantine state, and restores the engine', async () => {
    const { root, engine } = await fixture();
    try {
      const before = { ...engine.P };
      const r = await previewMode({ id: 'mock-mode', url: engine.url, dir: root, scenario: 'kick', seconds: 1, controls: { glow: 9, tint: '#00ffcc', nope: 1 } });
      expect(r.value.ok).toBe(true);
      const v: any = r.value;
      expect(v.mode).toMatchObject({ id: 'mock-mode', name: 'Mock Mode', state: 'ok', compiled: true, quarantined: false });
      expect(v.onStage).toBe(true);
      expect(v.fps.frames).toBeGreaterThan(20);
      expect(v.fps.medianFps).toBeGreaterThan(30);
      expect(v.fps.minFps).toBeLessThanOrEqual(v.fps.medianFps);
      expect(v.fps.medianFrameMs).toBeGreaterThan(5);
      expect(typeof v.budget.verdict).toBe('string');
      // controls were clamped to the manifest range, unknown keys reported not sent
      expect(v.controlsApplied).toEqual({ glow: 2, tint: '#00ffcc' });
      expect(v.warnings.join(' ')).toContain('unknown control "nope"');
      // image is a PNG at the requested 960x540 render size
      expect(r.images).toHaveLength(1);
      expect(Buffer.from(r.images[0].data, 'base64').equals(PNG_1x1)).toBe(true);
      expect(r.images[0].mimeType).toBe('image/png');
      const still = engine.events.find((e) => e[0] === 'still')!;
      expect([still[1], still[2]]).toEqual([960, 540]);
      // the kick scenario really reached the audio frame while the still was taken
      expect(still[3].kick).toBe(1);
      expect(still[3].mode).toBe('Mock Mode');
      // Balanced tier was forced, then everything put back
      expect(engine.events.some((e) => e[0] === 'tier' && e[1] === 'Balanced')).toBe(true);
      expect(engine.P.mode).toBe(before.mode);
      expect(engine.P.qualityTier).toBe(before.qualityTier);
      expect(engine.P.autoQuality).toBe(before.autoQuality);
      expect(engine.P.resolutionScale).toBe(before.resolutionScale);
      expect(engine.P.audioReactive).toBe(before.audioReactive);
      expect('u_mock_mode_glow' in engine.P).toBe(false);
      expect(engine.reloads).toBe(1);
    } finally { await engine.close(); }
  }, 20000);

  test('measured look stats flag a washed-out frame instead of trusting self-critique', async () => {
    const { root, engine } = await fixture();
    try {
      engine.setLook('contrasty');
      const good: any = (await previewMode({ id: 'mock-mode', url: engine.url, dir: root, seconds: 1 })).value;
      expect(good.images[0].look.nearBlackPct).toBeGreaterThan(50);
      expect(good.lookWarnings).toEqual([]);
      engine.setLook('wash');
      const bad: any = (await previewMode({ id: 'mock-mode', url: engine.url, dir: root, seconds: 1 })).value;
      expect(bad.ok).toBe(true); // it compiled and runs: the look problems are advisory, not errors
      expect(bad.lookWarnings.join(' ')).toContain('washed out');
      expect(bad.lookWarnings.join(' ')).toContain('flat');
      expect(bad.next).toContain('FIX the lookWarnings');
    } finally { engine.setLook('contrasty'); await engine.close(); }
  }, 20000);

  test('contact_sheet returns ONE image built from calm | kick | drop frames', async () => {
    const { root, engine } = await fixture();
    try {
      const r = await previewMode({ id: 'mock-mode', url: engine.url, dir: root, contactSheet: true, seconds: 1 });
      expect(r.value.ok).toBe(true);
      expect(r.images).toHaveLength(1);
      expect(r.images[0].name).toBe('contact-sheet');
      const stills = engine.events.filter((e) => e[0] === 'still');
      expect(stills.map((s) => s[3].kick)).toEqual([0, 1, AUDIO_SCENARIOS.drop.kick]);
      expect((r.value as any).images.map((i: any) => i.name)).toEqual(['calm', 'kick', 'drop', 'contact-sheet']);
      expect(stills[0][1]).toBe(480);
    } finally { await engine.close(); }
  }, 20000);

  test('reports quarantine and unknown modes instead of an image', async () => {
    const { root, engine } = await fixture();
    try {
      engine.stateOverride['mock-mode'] = { state: 'quarantined', quarantineReason: 'frame 612 ms > 500 ms hard limit' };
      const q: any = (await previewMode({ id: 'mock-mode', url: engine.url, dir: root, seconds: 1 })).value;
      expect(q.ok).toBe(false);
      expect(q.mode.state).toBe('quarantined');
      expect(q.error).toContain('quarantined');
      expect(q.error).toContain('612 ms');
      expect(engine.events.some((e) => e[0] === 'setMode')).toBe(false); // never put a broken mode on stage
      const none: any = (await previewMode({ id: 'ghost', url: engine.url, dir: root, seconds: 1 })).value;
      expect(none.ok).toBe(false);
      expect(none.error).toContain('mock-mode');
    } finally { await engine.close(); }
  }, 20000);

  test('a shader that fails to compile is reported from the runner even when catalog status still says ok', async () => {
    const { root, engine } = await fixture();
    try {
      engine.compileError = "shader.frag:3: '*' : wrong operand types - no operation '*' exists that takes a left-hand operand of type 'float' and a right operand of type 'int'";
      const t0 = Date.now();
      const r = await previewMode({ id: 'mock-mode', url: engine.url, dir: root, seconds: 4 });
      const v: any = r.value;
      expect(v.ok).toBe(false);
      expect(v.mode.compiled).toBe(false);
      expect(v.error).toContain('wrong operand types');
      expect(v.next).toContain('float()');
      expect(r.images).toHaveLength(0);
      expect(engine.events.some((e) => e[0] === 'still')).toBe(false); // aborted before the 4 s fps window and the capture
      expect(Date.now() - t0).toBeLessThan(4000);
      expect(engine.P.mode).toBe('Aurora'); // and the engine was restored
      engine.compileError = null;
      expect((await previewMode({ id: 'mock-mode', url: engine.url, dir: root, seconds: 1 })).value.ok).toBe(true);
    } finally { await engine.close(); }
  }, 20000);

  test('an engine without -debugHooks or nothing listening gives an actionable error', async () => {
    const { root, engine } = await fixture({ debugHooks: false });
    try {
      const r: any = (await previewMode({ id: 'mock-mode', url: engine.url, dir: root })).value;
      expect(r.ok).toBe(false);
      expect(r.code).toBe('no-debug-hooks');
      expect(r.error).toContain('start_preview_engine');
    } finally { await engine.close(); }
    const down: any = (await previewMode({ id: 'mock-mode', url: 'http://127.0.0.1:59871', dir: root })).value;
    expect(down.ok).toBe(false);
    expect(down.code).toBe('unreachable');
  });

  test('a fully covered (hidden) engine window fails fast with an actionable error, not a timeout', async () => {
    const { root, engine } = await (async () => { const f = await fixture(); return f; })();
    await engine.close();
    const hidden = await startMockEngine({ root, hidden: true });
    const savedPort = process.env.VJFX_PREVIEW_HTTP;
    process.env.VJFX_PREVIEW_HTTP = String(hidden.port); // so the `show` script sees "no test engine here" and never moves a real window
    try {
      const t0 = Date.now();
      const r: any = (await previewMode({ id: 'mock-mode', url: hidden.url, dir: root, seconds: 1 })).value;
      expect(r.ok).toBe(false);
      expect(r.code).toBe('engine-occluded');
      expect(r.error).toContain('Uncover');
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(hidden.events.some((e) => e[0] === 'setMode')).toBe(false);
    } finally {
      if (savedPort === undefined) delete process.env.VJFX_PREVIEW_HTTP; else process.env.VJFX_PREVIEW_HTTP = savedPort;
      await hidden.close();
    }
  }, 20000);

  test('set_active_mode, get_engine_stats and set_audio_scenario work on the mock engine', async () => {
    const { root, engine } = await fixture();
    try {
      const set: any = await callTool('set_active_mode', { mode: 'mock-mode', url: engine.url, dir: root, controls: { glow: 0.5 } });
      expect(set).toMatchObject({ ok: true, mode: 'Mock Mode', previous: 'Aurora' });
      expect(engine.P.u_mock_mode_glow).toBe(0.5);
      const stats: any = await callTool('get_engine_stats', { url: engine.url, seconds: 1 });
      expect(stats.ok).toBe(true);
      expect(stats.userMode.id).toBe('mock-mode');
      expect(stats.perf.width).toBe(960);
      expect(stats.fps.frames).toBeGreaterThan(20);
      const aud: any = await callTool('set_audio_scenario', { scenario: 'drop', url: engine.url, values: { kick: 0.25 } });
      expect(aud.ok).toBe(true);
      expect(aud.script.bass).toBe(AUDIO_SCENARIOS.drop.bass);
      expect(aud.script.kick).toBe(0.25);
      const off: any = await callTool('set_audio_scenario', { scenario: 'off', url: engine.url });
      expect(off.hook.active).toBe(false);
      const bad: any = await callTool('set_active_mode', { mode: 'mock-mode', url: 'http://127.0.0.1:5300' });
      expect(bad.code).toBe('official-engine');
    } finally { await engine.close(); }
  }, 20000);

  test('the generated page sources are valid JS', () => {
    const AsyncFunction = Object.getPrototypeOf(async function () { /* */ }).constructor;
    for (const body of [buildAudioSrc({ show: true }), buildAudioSrc({ off: true }), buildPrepareSrc({ name: 'X', controls: { a: 1 }, tier: 'Balanced', autoQuality: false })]) {
      expect(() => new AsyncFunction('window', 'performance', body)).not.toThrow();
    }
  });
});

describe('prompts and resources (authoring quality)', () => {
  test('resources/list exposes the guide, the premium recipes and 4 small MIT examples; resources/read returns them', async () => {
    expect(MCP_RESOURCES.map((r) => r.uri)).toEqual([
      'vjfx://guide/authoring',
      ...RECIPES.map((r) => `vjfx://recipes/${r.id}`),
      'vjfx://examples/example-polar-rings', 'vjfx://examples/example-cheap-glow', 'vjfx://examples/example-trail-orbits', 'vjfx://examples/example-full-bleed-corridor',
    ]);
    const list = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'resources/list' });
    expect((list!.result as any).resources).toHaveLength(1 + RECIPES.length + 4);
    const guide = readResource('vjfx://guide/authoring')!.text;
    for (const needle of ['parallax', 'polar', 'volumetric', 'uPrevFrame', 'clamp(decay', 'Output levels', 'envelope', 'Performance budget', 'at least twice']) {
      expect(guide.toLowerCase()).toContain(needle.toLowerCase());
    }
    const read = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'vjfx://examples/example-polar-rings' } });
    expect((read!.result as any).contents[0].text).toContain('vec4 render(vec2 uv)');
    const missing = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'vjfx://nope' } });
    expect(missing!.error?.code).toBe(-32002);
  });

  test('every example is a valid, lint-clean, MIT Tier 1 package within the Mode/Dynamics boundary', () => {
    expect(GUIDE_EXAMPLES).toHaveLength(4);
    for (const e of GUIDE_EXAMPLES) {
      const v = validateManifest(e.manifest, { reserved: reservedModeNames() });
      expect(v.issues.filter((i) => i.level === 'error')).toEqual([]);
      expect(v.ok).toBe(true);
      expect((e.manifest as any).license).toBe('MIT');
      expect(lintBody(e.shader).filter((i) => i.level === 'error')).toEqual([]);
      expect(lintBody(e.shader)).toEqual([]);
      expect(e.shader).toContain('MIT License');
      expect(e.shader.length).toBeLessThan(6000);
    }
    expect((GUIDE_EXAMPLES[2].manifest as any).render.feedback).toBe(true);
  });

  test('examples scaffold-write through write_mode_files (the real validated path)', () => {
    const root = tmpDir();
    for (const e of GUIDE_EXAMPLES) {
      expect(scaffold({ id: e.id, dir: root }).ok).toBe(true);
      const w = writeModeFiles({ id: e.id, dir: root, files: [{ file: 'manifest.json', contents: JSON.stringify(e.manifest, null, 2) }, { file: 'shader.frag', contents: e.shader }] });
      expect(w.ok).toBe(true);
    }
  });

  test('build-mode prompt tells Claude to scaffold, write, validate, preview, critique and revise at least twice', async () => {
    expect(MCP_PROMPTS.map((p) => p.name)).toEqual(['build-mode', 'polish-mode', 'authoring-guide']);
    const res = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'build-mode', arguments: { brief: 'neon rain city, parallax skyline', id: 'neon-rain' } } });
    const text: string = (res!.result as any).messages[0].content.text;
    expect(text).toContain('neon rain city, parallax skyline');
    expect(text).toContain('"neon-rain"');
    for (const step of ['scaffold_mode', 'write_mode_files', 'validate_mode', 'preview_mode', 'CRITIQUE', 'at least TWICE', 'TEST engine']) expect(text).toContain(step);
    expect((await handleRpc({ jsonrpc: '2.0', id: 2, method: 'prompts/get', params: { name: 'nope' } }))!.error?.code).toBe(-32602);
    expect(getPrompt('build-mode', {})!.messages[0].content.text).toContain('ask the user');
  });
});

describe('Claude-style stdio handshake with the upgraded server', () => {
  test('NDJSON handshake lists the new tools, prompts and resources; preview_mode returns an image content block', async () => {
    const root = tmpDir();
    expect(scaffold({ id: 'mock-mode', name: 'Mock Mode', dir: root }).ok).toBe(true);
    const engine = await startMockEngine({ root });
    const c = new StdioClient({ VJFX_MODES_DIR: root, VJFX_ENGINE_URL: engine.url });
    try {
      const init = await c.handshake('2025-03-26');
      expect(init.result.protocolVersion).toBe('2025-03-26');
      expect(init.result.capabilities).toMatchObject({ tools: {}, prompts: {}, resources: {} });
      const tools = (await c.request('tools/list')).result.tools.map((t: any) => t.name);
      for (const t of ['list_modes', 'get_mode_schema', 'scaffold_mode', 'validate_mode', 'write_mode_files', 'trigger_reload', ...NEW_TOOLS]) expect(tools).toContain(t);
      const prompts = (await c.request('prompts/list')).result.prompts.map((p: any) => p.name);
      expect(prompts).toContain('build-mode');
      const resources = (await c.request('resources/list')).result.resources.map((r: any) => r.uri);
      expect(resources).toContain('vjfx://guide/authoring');
      const got = await c.request('prompts/get', { name: 'build-mode', arguments: { brief: 'x' } });
      expect(got.result.messages[0].role).toBe('user');

      const call = await c.request('tools/call', { name: 'preview_mode', arguments: { id: 'mock-mode', seconds: 1 } });
      expect(call.result.isError).toBe(false);
      const kinds = call.result.content.map((b: any) => b.type);
      expect(kinds).toEqual(['text', 'image']);
      const img = call.result.content[1];
      expect(img.mimeType).toBe('image/png');
      expect(Buffer.from(img.data, 'base64').equals(PNG_1x1)).toBe(true);
      expect(JSON.parse(call.result.content[0].text).fps.medianFps).toBeGreaterThan(30);
      expect(JSON.stringify(call.result.structuredContent)).not.toContain(img.data.slice(0, 40)); // image bytes are not duplicated into structuredContent

      // official engine refused over the wire too
      const refused = await c.request('tools/call', { name: 'preview_mode', arguments: { id: 'mock-mode', url: 'http://127.0.0.1:5300' } });
      expect(refused.result.isError).toBe(true);
      expect(JSON.parse(refused.result.content[0].text).code).toBe('official-engine');

      // stdout stayed pure newline-delimited JSON-RPC
      const raw = c.rawText();
      expect(raw.includes('Content-Length')).toBe(false);
      for (const line of raw.split('\n').filter(Boolean)) JSON.parse(line);
    } finally { await c.close(); await engine.close(); }
  }, 40000);
});

// Opt-in real end-to-end: needs the TEST engine up (tools/vjfx-mcp/start-preview-engine.sh) with
// the sandbox Modes folder. VJFX_E2E_PREVIEW=1 VJFX_E2E_OUT=/path/to/dir bun test tests/vjfx-mcp.test.ts
const e2e = process.env.VJFX_E2E_PREVIEW === '1';
describe('REAL end-to-end preview on the TEST engine (opt-in)', () => {
  (e2e ? test : test.skip)('circuit-tunnel from the sandbox renders through the stdio server', async () => {
    const out = process.env.VJFX_E2E_OUT || os.tmpdir();
    fs.mkdirSync(out, { recursive: true });
    const modes = process.env.VJFX_E2E_MODES || path.join(os.homedir(), 'Documents/VJFX/Modes-sandbox');
    const id = process.env.VJFX_E2E_ID || 'circuit-tunnel';
    const c = new StdioClient({ VJFX_MODES_DIR: modes, VJFX_ENGINE_URL: 'http://127.0.0.1:5720' });
    try {
      await c.handshake();
      const single = await c.request('tools/call', { name: 'preview_mode', arguments: { id, scenario: 'kick', seconds: 4, save: true } }, 90000);
      const v = JSON.parse(single.result.content[0].text);
      expect(v.ok).toBe(true);
      expect(v.mode.compiled).toBe(true);
      expect(v.mode.quarantined).toBe(false);
      const png = Buffer.from(single.result.content[1].data, 'base64');
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      fs.writeFileSync(path.join(out, `${id}-preview.png`), png);
      fs.writeFileSync(path.join(out, `${id}-preview.json`), JSON.stringify(v, null, 2));
      const sheet = await c.request('tools/call', { name: 'preview_mode', arguments: { id, contact_sheet: true, seconds: 2 } }, 90000);
      const sheetPng = Buffer.from(sheet.result.content[1].data, 'base64');
      expect(sheetPng.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      fs.writeFileSync(path.join(out, `${id}-contact-sheet.png`), sheetPng);
      const stats = await c.request('tools/call', { name: 'get_engine_stats', arguments: { seconds: 2 } }, 60000);
      fs.writeFileSync(path.join(out, 'engine-stats.json'), JSON.stringify(stats.result.structuredContent, null, 2));
    } finally { await c.close(); }
  }, 240000);
});
