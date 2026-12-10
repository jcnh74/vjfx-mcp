// Minimal Claude-style MCP stdio client: newline-delimited JSON-RPC over a spawned server.
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { RpcReader } from '../../src/modes/mcpServer';

export class StdioClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly raw: Buffer[] = [];
  readonly stderr: Buffer[] = [];
  private reader = new RpcReader();
  private waiters = new Map<number, (m: any) => void>();
  private nextId = 1;
  /** `binary`: run a compiled vjfx-mcp (bun build --compile) instead of `bun tools/vjfx-mcp/server.ts`. */
  constructor(env: Record<string, string>, opts: { cwd?: string; binary?: string } = {}) {
    const [cmd, args] = opts.binary ? [opts.binary, ['--stdio']] : [process.execPath, ['tools/vjfx-mcp/server.ts', '--stdio']];
    this.child = spawn(cmd, args, {
      cwd: opts.cwd ?? path.resolve('.'),
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (d: Buffer) => {
      this.raw.push(Buffer.from(d));
      for (const m of this.reader.push(Buffer.from(d))) this.waiters.get(m.id)?.(m);
    });
    this.child.stderr.on('data', (d: Buffer) => this.stderr.push(Buffer.from(d)));
  }
  request(method: string, params?: unknown, timeoutMs = 60000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout on ${method}: stdout=${Buffer.concat(this.raw).toString('utf8').slice(-400)} stderr=${Buffer.concat(this.stderr).toString('utf8')}`)), timeoutMs);
      this.waiters.set(id, (m) => { clearTimeout(t); resolve(m); });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  notify(method: string) { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'); }
  async handshake(protocolVersion = '2025-03-26') {
    const init = await this.request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'claude-desktop-repro', version: '7.37095.0' } });
    this.notify('notifications/initialized');
    return init;
  }
  rawText() { return Buffer.concat(this.raw).toString('utf8'); }
  async close() {
    this.child.stdin.end();
    this.child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { try { this.child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 1000);
      this.child.on('close', () => { clearTimeout(t); resolve(); });
    });
  }
}
