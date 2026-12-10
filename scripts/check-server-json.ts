#!/usr/bin/env bun
// Validate server.json: the official MCP Registry schema (vendored in schemas/), the 100-character description
// limit, and that name, version and mcpName agree with package.json and the server's own MCP_SERVER_VERSION.
// Original MIT-licensed work for VJFX.
import fs from 'node:fs';
import path from 'node:path';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { MCP_SERVER_NAME, MCP_SERVER_VERSION } from '../src/modes/mcpServer';

const root = path.resolve(import.meta.dir, '..');
const read = (f: string) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
const server = read('server.json');
const pkg = read('package.json');
const schema = read('schemas/server.schema.json');

const problems: string[] = [];
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile({ ...schema, $schema: undefined });
if (!validate(server)) for (const e of validate.errors ?? []) problems.push(`schema: ${e.instancePath || '/'} ${e.message}`);

if (String(server.description).length > 100) problems.push(`description is ${String(server.description).length} characters (limit 100)`);
if (!String(server.$schema).endsWith('/server.schema.json')) problems.push('$schema is not a server.schema.json URL');
if (server.name !== pkg.mcpName) problems.push(`server.json name ${server.name} != package.json mcpName ${pkg.mcpName}`);
if (server.version !== pkg.version) problems.push(`server.json version ${server.version} != package.json version ${pkg.version}`);
if (pkg.version !== MCP_SERVER_VERSION) problems.push(`package.json version ${pkg.version} != MCP_SERVER_VERSION ${MCP_SERVER_VERSION}`);
if (MCP_SERVER_NAME !== pkg.name) problems.push(`MCP_SERVER_NAME ${MCP_SERVER_NAME} != package name ${pkg.name}`);
for (const p of server.packages ?? []) {
  if (p.registryType === 'npm' && p.identifier !== pkg.name) problems.push(`npm identifier ${p.identifier} != package name ${pkg.name}`);
  if (p.registryType === 'npm' && p.version !== pkg.version) problems.push(`npm package version ${p.version} != ${pkg.version}`);
  if (p.fileSha256 && /^0+$/.test(p.fileSha256)) problems.push('fileSha256 is a placeholder');
}
if (pkg.repository?.url && !String(server.repository?.url).includes(String(pkg.repository.url).replace(/^git\+/, '').replace(/\.git$/, ''))) problems.push('repository url differs from package.json');

if (problems.length) { console.error('server.json problems:\n - ' + problems.join('\n - ')); process.exit(1); }
console.log(`server.json OK: ${server.name} ${server.version} (${(server.packages ?? []).map((p: any) => p.registryType).join(', ')}), description ${String(server.description).length}/100`);
