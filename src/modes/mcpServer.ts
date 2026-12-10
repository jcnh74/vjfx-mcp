// vjfx-mcp: JSON-RPC 2.0 MCP server (stdio + loopback HTTP with bearer auth).
// Zero extra dependencies: @modelcontextprotocol/sdk is MIT but pulls Express /
// Jose / a large tree, so this is a direct implementation of the MCP stdio
// transport (https://modelcontextprotocol.io/specification/2025-03-26/basic/transports#stdio):
// newline-delimited JSON-RPC, one message per line, no headers, no embedded
// newlines. stdout carries only protocol messages; logs go to stderr.
// HTTP is unchanged (JSON body on 127.0.0.1 with bearer auth).
// Original MIT-licensed work for VJFX.
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { GROUP_BOUNDARY_MESSAGE } from './manifest';
import { checkModeQuality, engineStats, previewMode, reviewMode, setActiveMode, setAudioScenario, startPreviewEngine, type ScenarioName, type ToolImage } from './mcpEngine';
import { MCP_PROMPTS, MCP_RESOURCES, getPrompt, readResource } from './mcpGuide';
import { draftMetadata, getDirectorStyle, planSession, renderFormats, runDirectorTake, setDirectorStyle } from './mcpDirector';
import {
  getModeSchema,
  inspectRunningMode,
  listModes,
  scaffold,
  triggerReload,
  validateMode,
  writeModeFiles,
  type WriteFile,
} from './mcpTools';

export const MCP_SERVER_NAME = 'vjfx-mcp';
export const MCP_SERVER_VERSION = '1.2.0';
export const MCP_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-11-25'] as const;

type Json = Record<string, unknown> | unknown[] | string | number | boolean | null;
type RpcReq = { jsonrpc?: string; id?: number | string | null; method?: string; params?: any };
type RpcRes = { jsonrpc: '2.0'; id: number | string | null; result?: Json; error?: { code: number; message: string; data?: Json } };

export type McpToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'list_modes',
    description: 'List built-in-installed user modes in the VJFX Modes folder, with validation and quarantine status.',
    inputSchema: {
      type: 'object',
      properties: { dir: { type: 'string', description: 'Modes directory (default: VJFX_MODES_DIR or ~/Documents/VJFX/Modes)' } },
    },
  },
  {
    name: 'get_mode_schema',
    description: 'Return the exact VJFX Tier 1 manifest schema, allowed uniforms, GLSL contract, and the Mode/Dynamics-only control rules.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'scaffold_mode',
    description: 'Create a valid Tier 1 mode package (manifest.json + shader.frag + MIT LICENSE) in the Modes directory. Controls are declared only in Mode and Dynamics.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Mode id / folder name (kebab-case, e.g. petal-bloom)' },
        name: { type: 'string' },
        author: { type: 'string' },
        description: { type: 'string' },
        dir: { type: 'string' },
        force: { type: 'boolean', description: 'Overwrite existing scaffold files' },
      },
      required: ['id'],
    },
  },
  {
    name: 'validate_mode',
    description: 'Validate a mode package: manifest, Mode/Dynamics boundary, GLSL lint, and size caps. Does not need the GUI.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, path: { type: 'string' }, dir: { type: 'string' } },
    },
  },
  {
    name: 'update_mode',
    description: 'Write validated shader/manifest edits inside the configured Modes directory (alias of write_mode_files). Path-traversal is rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        files: {
          type: 'array',
          items: { type: 'object', properties: { file: { type: 'string' }, contents: { type: 'string' } }, required: ['file', 'contents'] },
        },
        dir: { type: 'string' },
        validate: { type: 'boolean', default: true },
      },
      required: ['id', 'files'],
    },
  },
  {
    name: 'write_mode_files',
    description: 'Write validated shader/manifest edits inside the configured Modes directory. Path-traversal is rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        files: {
          type: 'array',
          items: { type: 'object', properties: { file: { type: 'string' }, contents: { type: 'string' } }, required: ['file', 'contents'] },
        },
        dir: { type: 'string' },
        validate: { type: 'boolean', default: true },
      },
      required: ['id', 'files'],
    },
  },
  {
    name: 'inspect_running_mode',
    description: 'Query the running VJFX loopback /api/modes catalog and /api/modes/status (compile errors, quarantine, active mode).',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Engine URL (default: VJFX_ENGINE_URL or the TEST engine http://127.0.0.1:5720). Read-only, so the official engine may be inspected.' } },
    },
  },
  {
    name: 'trigger_reload',
    description: 'Ask the TEST engine to rescan the Modes folder and hot-reload (POST /api/modes/reload). Refuses the official engine (5300/5301) unless VJFX_MCP_ALLOW_OFFICIAL=1.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Engine URL (default: VJFX_ENGINE_URL or http://127.0.0.1:5720)' } },
    },
  },
  {
    name: 'start_preview_engine',
    description: 'Start (idempotently) the TEST VJFX engine used for previews: the app.vjfx.mac.modepreview bundle on 5720/5721/9020 with -offFront YES -debugHooks YES, loading the same Modes folder this server writes to. Never starts, stops or touches the official app. Call before preview_mode.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'status', 'stop'], description: 'Default start. stop only quits the TEST bundle.' },
        modes_dir: { type: 'string', description: 'Modes folder for the engine (default: this server\'s VJFX_MODES_DIR).' },
      },
    },
  },
  {
    name: 'preview_mode',
    description: 'Render a mode in the TEST engine and return a PNG image plus fps (median/min/frame-time), compile status and quarantine state. Reloads the mode first, applies optional control values and a simulated audio scenario (calm | kick | drop | show), measures ~4 s of frame pacing, then restores the engine. contact_sheet=true returns calm | kick | drop in one image. Use after every shader edit and critique the image against the brief.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Mode id (folder name), e.g. circuit-tunnel' },
        scenario: { type: 'string', enum: ['calm', 'kick', 'drop', 'show'], description: 'Simulated audio for the still (default kick).' },
        contact_sheet: { type: 'boolean', description: 'Return one image with calm | kick | drop side by side.' },
        controls: { type: 'object', description: 'Control values by manifest key, e.g. {"glow":1.4,"tintA":"#00ffcc"}. Clamped to each control range.' },
        width: { type: 'number', description: 'Image width in px (default 960, or 480 per frame for the contact sheet; 160..1920).' },
        seconds: { type: 'number', description: 'Frame-pacing window in seconds (default 4, 1..15).' },
        reload: { type: 'boolean', description: 'Rescan the Modes folder first (default true).' },
        keep_active: { type: 'boolean', description: 'Leave the previewed mode on stage afterwards (default: restore the previous mode).' },
        auto_quality: { type: 'boolean', description: 'Let Auto Quality lower resolution while measuring (default false = worst case).' },
        save: { type: 'boolean', description: 'Also write the PNG to a temp file and return its path.' },
        url: { type: 'string', description: 'Engine URL (default: VJFX_ENGINE_URL or http://127.0.0.1:5720). The official engine is refused.' },
        dir: { type: 'string' },
      },
      required: ['id'],
    },
  },
  {
    name: 'review_mode',
    description: 'Static quality review of a mode in the Modes folder, no engine needed: Mode/Dynamics-only controls (checked on the exact projection the engine builds), preset design, full-bleed code patterns (bars, masks, fixed 16:9, vignettes), audio idle/silence patterns, licensing, and a loop-cost estimate. Returns findings with a fix and a recipe resource each. Run it after validate_mode and before preview.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Mode id / folder name' }, dir: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'check_mode_quality',
    description: 'Measured quality gates on the TEST engine plus the static review, in one call: renders the mode at 16:9 and 9:16 (optionally 1:1, 21:9, 4:3) under kick and drop audio and flags letterbox/pillarbox bars, edges that stay dark and frame-like vignettes; checks the idle (silent) look; measures fps against the 60 fps Balanced budget. Returns an aspect contact sheet plus findings with a fix each; pass=true means no errors and no warnings. Restores the engine afterwards. Run until pass is true before you call a mode done.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Mode id (folder name)' },
        aspects: { type: 'array', items: { type: 'string', enum: ['16:9', '9:16', '1:1', '21:9', '4:3'] }, description: 'Aspect ratios to render (default ["16:9","9:16"], at most 4).' },
        controls: { type: 'object', description: 'Control values by manifest key to check a non-default look. Clamped to each control range.' },
        size: { type: 'number', description: 'Long side of each still in px (240..1280, default 640).' },
        seconds: { type: 'number', description: 'Frame-pacing window in seconds (default 3, 1..10).' },
        reload: { type: 'boolean', description: 'Rescan the Modes folder first (default true).' },
        save: { type: 'boolean', description: 'Also write the contact sheet PNG to a temp file and return its path.' },
        url: { type: 'string', description: 'Engine URL (default: the TEST engine). The official engine is refused.' },
        dir: { type: 'string' },
      },
      required: ['id'],
    },
  },
  {
    name: 'set_active_mode',
    description: 'Put a mode on stage in the TEST engine (by id or display name), optionally with control values. Refuses the official engine.',
    inputSchema: {
      type: 'object',
      properties: { mode: { type: 'string', description: 'Mode id or display name' }, controls: { type: 'object' }, url: { type: 'string' }, dir: { type: 'string' } },
      required: ['mode'],
    },
  },
  {
    name: 'get_engine_stats',
    description: 'Performance and state of the TEST engine: active mode, compile/quarantine state of user modes, canvas size, quality tier, CPU/GPU ms, and a live fps measurement over `seconds`.',
    inputSchema: {
      type: 'object',
      properties: { seconds: { type: 'number', description: 'fps measurement window (default 2, 0 = skip, max 10)' }, url: { type: 'string' } },
    },
  },
  {
    name: 'set_audio_scenario',
    description: 'Inject simulated audio into the TEST engine (calm | kick | drop | show | off, or custom values) so reactive modes can be observed without music. Refuses the official engine.',
    inputSchema: {
      type: 'object',
      properties: {
        scenario: { type: 'string', enum: ['calm', 'kick', 'drop', 'show', 'off'] },
        values: { type: 'object', description: 'Optional overrides: kick, bass, mid, high, snare, hat, sub, level, energy, onset (0..1), beat (bool), beatPhase (0..1)' },
        url: { type: 'string' },
      },
    },
  },
  // ---- Auto-director service (src/modes/mcpDirector.ts): plan -> live take -> Perfect renders -> metadata.
  // Every file lives under the director root (VJFX_DIRECTOR_DIR, default ~/Movies/VJFX/Director); sessions are ids, audio is a file name in <root>/audio.
  {
    name: 'get_director_style',
    description: 'Return the auto-director style as data (show order, pacing, Symmetry and touch rules, bloom envelope, gesture library), a plain-language rule summary, and the JSON Schema set_director_style validates against.',
    inputSchema: { type: 'object', properties: { schema: { type: 'boolean', description: 'Include the JSON Schema (default true).' }, dir: { type: 'string', description: 'Director root (default VJFX_DIRECTOR_DIR or ~/Movies/VJFX/Director).' } } },
  },
  {
    name: 'set_director_style',
    description: 'Validate and save the auto-director style. Pass exactly one of patch (merged over the current style; arrays replace), style (a whole style) or reset. dry_run validates without saving. Rejected: unknown fields, out-of-range numbers, unknown modes or Symmetry types, bloom caps above 0.8, and any edit to the locked waveform-warp reference gesture.',
    inputSchema: {
      type: 'object',
      properties: { patch: { type: 'object' }, style: { type: 'object' }, reset: { type: 'boolean' }, dry_run: { type: 'boolean' }, dir: { type: 'string' } },
    },
  },
  {
    name: 'plan_session',
    description: 'Plan a show offline with the same director the live runner uses: from a per-bar energy curve, a list of sections, or a licensed audio file in <root>/audio (BPM given or estimated). Returns the scene timeline (with fold bars), every cue with its bar, time and reason, the touch and bloom plan, and warnings. No engine needed.',
    inputSchema: {
      type: 'object',
      properties: {
        bpm: { type: 'number', description: '60..200 (default 128, or estimated from audio)' },
        seconds: { type: 'number', description: 'Trim the plan to this length (10..900 s).' },
        energy: { type: 'array', items: { type: 'number' }, description: 'Per-bar energy 0..1 (8..1024 bars).' },
        sections: { type: 'array', items: { type: 'object', properties: { bars: { type: 'integer' }, energy: { type: 'number' } }, required: ['bars', 'energy'] }, description: 'Arrangement, e.g. [{"bars":16,"energy":0.5},{"bars":8,"energy":0.2},{"bars":16,"energy":1}].' },
        audio: { type: 'string', description: 'File name of a licensed track in <root>/audio (wav, aiff, mp3, m4a, flac, caf). No paths.' },
        seed: { type: 'integer' },
        style: { type: 'object', description: 'Optional style patch for this plan only (validated, not saved).' },
        dir: { type: 'string' },
      },
    },
  },
  {
    name: 'run_director_take',
    description: 'Record a live auto-director take on a TEST engine (never the official app): action start | status | stop. start needs confirm: true. source "file" plays your licensed track from <root>/audio; "dry" runs N seconds without recording.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'status', 'stop'] },
        session: { type: 'string', description: 'Session id (lower-case letters, digits, dashes), e.g. friday-set-01.' },
        source: { type: 'string', enum: ['file', 'dry'], description: 'Default file.' },
        audio: { type: 'string', description: 'Licensed track file name in <root>/audio.' },
        format: { type: 'string', enum: ['16:9@4k', '9:16@4k', '16:9@1080p', '9:16@1080p'], description: 'Record Set format of the live take (default 16:9@4k).' },
        seed: { type: 'integer' },
        dry_seconds: { type: 'number', description: '5..120, for source dry.' },
        url: { type: 'string', description: 'TEST engine URL (loopback). The official engine is refused.' },
        osc_port: { type: 'integer', description: 'The TEST engine OSC port (default HTTP port + 3500).' },
        confirm: { type: 'boolean' },
        dir: { type: 'string' },
      },
      required: ['session'],
    },
  },
  {
    name: 'render_formats',
    description: 'Perfect-render the session\'s take, frame-exact and at native size, into the format set: 16:9@4k (3840x2160), 9:16@4k (2160x3840, trimmed to 179.6 s for Reels/Shorts), highlight (1080x1920 cut from the 9:16) and cut (1920x1080 from the 16:9). action start | status. strip_audio makes silent short cuts.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'status'] },
        session: { type: 'string' },
        formats: { type: 'array', items: { type: 'string', enum: ['16:9@4k', '9:16@4k', 'highlight', 'cut'] } },
        highlight: { type: 'object', properties: { start: { type: 'number' }, seconds: { type: 'number' } }, description: 'Window for the highlight (seconds 5..60, default 0 + 40).' },
        cut: { type: 'object', properties: { start: { type: 'number' }, seconds: { type: 'number' } }, description: 'Window for the 16:9 cut (seconds 5..120, default 0 + 60).' },
        strip_audio: { type: 'boolean' },
        url: { type: 'string' },
        dir: { type: 'string' },
      },
      required: ['session'],
    },
  },
  {
    name: 'draft_metadata',
    description: 'Write a draft metadata.md for the session from its director timeline: per-format title, description, tags, song credit and chapters. Draft only: nothing is uploaded or posted.',
    inputSchema: {
      type: 'object',
      properties: { session: { type: 'string' }, title: { type: 'string' }, artist: { type: 'string' }, license: { type: 'string', description: 'e.g. "licensed from Artlist, license #..." (text only)' }, dir: { type: 'string' } },
      required: ['session'],
    },
  },
];

export type ToolOutput = { value: unknown; images: ToolImage[] };

/** callTool plus any MCP image content blocks the tool produced (preview_mode). */
export async function callToolFull(name: string, args: Record<string, unknown> = {}): Promise<ToolOutput> {
  const r = (x: { value: unknown; images: ToolImage[] }): ToolOutput => x;
  switch (name) {
    case 'start_preview_engine':
      return r(startPreviewEngine({ action: str(args.action), modesDir: str(args.modes_dir) }));
    case 'preview_mode':
      return r(await previewMode({
        id: String(args.id ?? ''),
        url: str(args.url),
        dir: str(args.dir),
        controls: obj(args.controls),
        scenario: str(args.scenario) as ScenarioName | undefined,
        contactSheet: args.contact_sheet === true,
        width: num(args.width),
        seconds: num(args.seconds),
        reload: args.reload === false ? false : true,
        keepActive: args.keep_active === true,
        autoQuality: args.auto_quality === true,
        save: args.save === true,
      }));
    case 'check_mode_quality':
      return r(await checkModeQuality({
        id: String(args.id ?? ''),
        url: str(args.url),
        dir: str(args.dir),
        aspects: args.aspects,
        controls: obj(args.controls),
        size: num(args.size),
        seconds: num(args.seconds),
        reload: args.reload === false ? false : true,
        save: args.save === true,
      }));
    case 'set_active_mode':
      return r(await setActiveMode({ mode: String(args.mode ?? ''), controls: obj(args.controls), url: str(args.url), dir: str(args.dir) }));
    case 'get_engine_stats':
      return r(await engineStats({ url: str(args.url), seconds: num(args.seconds) }));
    case 'set_audio_scenario':
      return r(await setAudioScenario({ scenario: str(args.scenario), values: obj(args.values) as any, url: str(args.url) }));
    default:
      return { value: await callTool(name, args), images: [] };
  }
}

export async function callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  if (['start_preview_engine', 'preview_mode', 'check_mode_quality', 'set_active_mode', 'get_engine_stats', 'set_audio_scenario'].includes(name)) {
    return (await callToolFull(name, args)).value;
  }
  switch (name) {
    case 'list_modes':
      return listModes(str(args.dir));
    case 'get_mode_schema':
      return getModeSchema();
    case 'scaffold_mode':
      return scaffold({
        id: String(args.id ?? ''),
        name: str(args.name),
        author: str(args.author),
        description: str(args.description),
        dir: str(args.dir),
        force: Boolean(args.force),
      });
    case 'validate_mode':
      return validateMode({ id: str(args.id), path: str(args.path), dir: str(args.dir) });
    case 'update_mode':
    case 'write_mode_files':
      return writeModeFiles({
        id: String(args.id ?? ''),
        files: Array.isArray(args.files) ? (args.files as WriteFile[]) : [],
        dir: str(args.dir),
        validate: args.validate === false ? false : true,
      });
    case 'review_mode':
      return reviewMode({ id: String(args.id ?? ''), dir: str(args.dir) }).value;
    case 'inspect_running_mode':
      return inspectRunningMode({ url: str(args.url) });
    case 'trigger_reload':
      return triggerReload({ url: str(args.url) });
    case 'get_director_style':
      return getDirectorStyle({ dir: str(args.dir), schema: args.schema === false ? false : true });
    case 'set_director_style':
      return setDirectorStyle({ patch: args.patch, style: args.style, reset: args.reset === true, dryRun: args.dry_run === true, dir: str(args.dir) });
    case 'plan_session':
      return planSession({ bpm: args.bpm, seconds: args.seconds, energy: args.energy, sections: args.sections, audio: args.audio, seed: args.seed, style: args.style, dir: str(args.dir) });
    case 'run_director_take':
      return runDirectorTake({ ...args, dir: str(args.dir) });
    case 'render_formats':
      return renderFormats({ ...args, dir: str(args.dir) });
    case 'draft_metadata':
      return draftMetadata({ session: args.session, title: args.title, artist: args.artist, license: args.license, dir: str(args.dir) });
    default:
      throw Object.assign(new Error(`unknown tool: ${name}`), { code: -32601 });
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function handleInitialize(params: any): Json {
  const asked = String(params?.protocolVersion ?? '');
  // Echo the client's version when we support it; otherwise the latest we speak.
  const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked)
    ? asked
    : MCP_PROTOCOL_VERSIONS[MCP_PROTOCOL_VERSIONS.length - 1];
  return {
    protocolVersion,
    capabilities: { tools: { listChanged: false }, prompts: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
    serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    instructions: `VJFX mode builder. ${GROUP_BOUNDARY_MESSAGE} Use get_mode_schema first, then scaffold_mode / validate_mode / write_mode_files. Then review_mode (static gates), start_preview_engine and preview_mode to SEE the result: critique the image against the brief and revise at least twice, and run check_mode_quality until pass is true (full bleed at 16:9 and 9:16, idle look, 60 fps). Prompts: build-mode, polish-mode; guide: vjfx://guide/authoring; premium-look recipes: vjfx://recipes/index. Previews run on the TEST engine only; the official engine is refused. Auto-director service: get_director_style -> plan_session -> run_director_take (licensed audio from the director audio folder) -> render_formats -> draft_metadata.`,
  };
}

export async function handleRpc(msg: RpcReq): Promise<RpcRes | null> {
  if (msg.method && msg.method.startsWith('notifications/')) return null;
  const id = msg.id ?? null;
  if (msg.jsonrpc && msg.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'invalid jsonrpc version' } };
  }
  try {
    switch (msg.method) {
      case 'initialize':
        return { jsonrpc: '2.0', id, result: handleInitialize(msg.params) };
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      case 'tools/call': {
        const name = String(msg.params?.name ?? '');
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        const { value: result, images } = await callToolFull(name, args);
        const isError = typeof result === 'object' && result !== null && 'ok' in result && (result as any).ok === false;
        // MCP tool results: text block (JSON) + image content blocks ({type:'image', data:base64, mimeType}).
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              { type: 'text', text: JSON.stringify(result, null, 2) },
              ...images.map((im) => ({ type: 'image', data: im.data, mimeType: im.mimeType })),
            ],
            isError,
            structuredContent: result as Json,
          },
        };
      }
      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: MCP_RESOURCES } };
      case 'resources/read': {
        const uri = String(msg.params?.uri ?? '');
        const res = readResource(uri);
        if (!res) return { jsonrpc: '2.0', id, error: { code: -32002, message: `resource not found: ${uri}` } };
        return { jsonrpc: '2.0', id, result: { contents: [res] } };
      }
      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: MCP_PROMPTS } };
      case 'prompts/get': {
        const pname = String(msg.params?.name ?? '');
        const prompt = getPrompt(pname, (msg.params?.arguments ?? {}) as Record<string, unknown>);
        if (!prompt) return { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown prompt: ${pname}` } };
        return { jsonrpc: '2.0', id, result: prompt };
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${msg.method}` } };
    }
  } catch (e) {
    const err = e as Error & { code?: number };
    return { jsonrpc: '2.0', id, error: { code: err.code ?? -32000, message: err.message } };
  }
}

/** Encode one JSON-RPC message as an MCP stdio line (JSON + newline, no headers). */
export function encodeFrame(msg: object): Buffer {
  return Buffer.from(JSON.stringify(msg) + '\n', 'utf8');
}

/** Incremental stdio parser: one newline-delimited JSON-RPC message per line. */
export class RpcReader {
  private buf = Buffer.alloc(0);
  push(chunk: Buffer): RpcReq[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: RpcReq[] = [];
    while (this.buf.length) {
      const nl = this.buf.indexOf(0x0a);
      if (nl < 0) break;
      const line = this.buf.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
      this.buf = this.buf.subarray(nl + 1);
      if (!line) continue;
      out.push(JSON.parse(line));
    }
    return out;
  }
}

export async function runStdio(write: (buf: Buffer) => void = (b) => { process.stdout.write(b); }): Promise<void> {
  const reader = new RpcReader();
  process.stdin.on('data', async (chunk) => {
    let msgs: RpcReq[] = [];
    try { msgs = reader.push(Buffer.from(chunk)); }
    catch (e) {
      write(encodeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: (e as Error).message } }));
      return;
    }
    for (const msg of msgs) {
      const res = await handleRpc(msg);
      if (res) write(encodeFrame(res));
    }
  });
  await new Promise<void>((resolve) => process.stdin.on('end', resolve));
}

export function tokenPath(): string {
  return process.env.VJFX_MCP_TOKEN_FILE || path.join(os.homedir(), '.vjfx', 'mcp-token');
}

/** Load or create a bearer token. The token itself is written 0600 and never logged. */
export function loadOrCreateToken(): { token: string; file: string; created: boolean } {
  const env = process.env.VJFX_MCP_TOKEN;
  if (env && env.trim()) return { token: env.trim(), file: '(env VJFX_MCP_TOKEN)', created: false };
  const file = tokenPath();
  try {
    if (fs.existsSync(file)) {
      const token = fs.readFileSync(file, 'utf8').trim();
      if (token) return { token, file, created: false };
    }
  } catch { /* create a new one */ }
  const token = cryptoRandom();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, token + '\n', { encoding: 'utf8', mode: 0o600 });
  return { token, file, created: true };
}

function cryptoRandom(): string {
  return randomBytes(24).toString('base64url');
}

export function isLoopbackAddr(addr: string | undefined): boolean {
  const a = (addr ?? '').split('%')[0];
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

export function startHttpServer(opts: { port?: number; token?: string; host?: string } = {}): http.Server {
  const port = opts.port !== undefined ? opts.port : Number(process.env.VJFX_MCP_PORT || 18764);
  const host = opts.host ?? '127.0.0.1';
  const token = opts.token ?? loadOrCreateToken().token;
  const server = http.createServer(async (req, res) => {
    const addr = req.socket.remoteAddress;
    if (!isLoopbackAddr(addr)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('Forbidden: vjfx-mcp HTTP is loopback only');
      return;
    }
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    if (url.pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION }));
      return;
    }
    const header = String(req.headers.authorization || '');
    const qToken = url.searchParams.get('token');
    const presented = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : (qToken ?? '');
    if (!token || presented !== token) {
      res.writeHead(401, { 'content-type': 'text/plain', 'www-authenticate': 'Bearer' });
      res.end('Unauthorized');
      return;
    }
    if (url.pathname === '/schema' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(getModeSchema()));
      return;
    }
    if (url.pathname !== '/mcp' && url.pathname !== '/') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('POST JSON-RPC to /mcp');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    let msg: RpcReq;
    try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
    catch { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })); return; }
    const rpc = await handleRpc(msg);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(rpc ?? { jsonrpc: '2.0', id: msg.id ?? null, result: { ok: true } }));
  });
  server.listen(port, host);
  return server;
}

export function describeHttp(port: number, tokenFile: string): string {
  return `vjfx-mcp HTTP listening on http://127.0.0.1:${port}/mcp (loopback only). Bearer token file: ${tokenFile}`;
}
