#!/usr/bin/env bun
// vjfx-mcp — MCP server entry (stdio and/or loopback HTTP).
// Original MIT-licensed work for VJFX.
import { describeHttp, loadOrCreateToken, runStdio, startHttpServer } from '../../src/modes/mcpServer';

const argv = process.argv.slice(2);

// Director jobs (src/modes/mcpDirector.ts spawns this same executable with a sub-command, so a compiled binary needs
// no source checkout and no Node). The job scripts read their own flags from argv.
const DIRECTOR_JOBS: Record<string, () => Promise<unknown>> = {
  '--director-take': () => import('../../scripts/auto-director.mjs'),
  '--director-render': () => import('../../scripts/director-render.mjs'),
};
if (argv[0] && DIRECTOR_JOBS[argv[0]]) {
  const job = DIRECTOR_JOBS[argv[0]];
  process.argv.splice(2, 1);
  await job();
} else {
  await main();
}

async function main() {
const wantHttp = argv.includes('--http') || process.env.VJFX_MCP_HTTP === '1';
const wantStdio = argv.includes('--stdio') || (!wantHttp && !process.stdin.isTTY);
const portFlag = argv.indexOf('--port');
const port = portFlag >= 0 ? Number(argv[portFlag + 1]) : Number(process.env.VJFX_MCP_PORT || 18764);

if (argv.includes('-h') || argv.includes('--help')) {
  process.stdout.write(`vjfx-mcp — VJFX Model Context Protocol server

Usage:
  vjfx-mcp              # stdio when spawned by an MCP host (stdin is a pipe)
  vjfx-mcp --stdio      # force stdio
  vjfx-mcp --http [--port 18764]

Environment:
  VJFX_MODES_DIR, VJFX_ENGINE_URL (default TEST engine 5720), VJFX_MCP_ALLOW_OFFICIAL (default off), VJFX_MCP_TOKEN, VJFX_MCP_TOKEN_FILE, VJFX_MCP_PORT, VJFX_MCP_HTTP
`);
  process.exit(0);
}

if (wantHttp) {
  const auth = loadOrCreateToken();
  const server = startHttpServer({ port });
  const addr = server.address();
  const actual = typeof addr === 'object' && addr ? addr.port : port;
  process.stderr.write(describeHttp(actual, auth.file) + '\n');
}

if (wantStdio || (!wantHttp && !process.stdin.isTTY)) {
  await runStdio();
} else if (!wantHttp) {
  process.stderr.write('vjfx-mcp: pass --stdio (MCP host) or --http. Use --help for usage.\n');
  process.exit(2);
}
}
