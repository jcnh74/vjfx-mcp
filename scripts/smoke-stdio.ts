#!/usr/bin/env bun
// Smoke test: start the server over stdio exactly as an MCP host does, run initialize, list tools, prompts and
// resources, and call the read-only get_mode_schema. Exits non-zero on any problem. Writes nothing.
// Original MIT-licensed work for VJFX.
import path from 'node:path';
import { spawn } from 'node:child_process';

const server = path.resolve(import.meta.dir, '..', 'tools', 'vjfx-mcp', 'server.ts');
const child = spawn(process.execPath, [server, '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, VJFX_MODES_DIR: path.join(process.env.TMPDIR || '/tmp', 'vjfx-mcp-smoke-modes') } });
let buf = '';
const waiters = new Map<number, (m: any) => void>();
child.stdout.on('data', (d) => {
  buf += d.toString('utf8');
  let i: number;
  while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) { const m = JSON.parse(line); waiters.get(m.id)?.(m); } }
});
let id = 0;
const rpc = (method: string, params?: unknown) => new Promise<any>((resolve, reject) => {
  const n = ++id; const t = setTimeout(() => reject(new Error(`timeout: ${method}`)), 20000);
  waiters.set(n, (m) => { clearTimeout(t); resolve(m); });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
});

try {
  const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const tools = (await rpc('tools/list')).result.tools as { name: string; description: string }[];
  const prompts = (await rpc('prompts/list')).result.prompts as { name: string }[];
  const resources = (await rpc('resources/list')).result.resources as { uri: string }[];
  const schema = await rpc('tools/call', { name: 'get_mode_schema', arguments: {} });
  console.log(JSON.stringify({ server: init.result.serverInfo, protocol: init.result.protocolVersion, tools: tools.map((t) => t.name), prompts: prompts.map((p) => p.name), resources: resources.length, schemaOk: !schema.result?.isError }, null, 2));
  if (!tools.length || schema.result?.isError) process.exitCode = 1;
} catch (e) {
  console.error(String(e)); process.exitCode = 1;
} finally {
  child.kill();
}
