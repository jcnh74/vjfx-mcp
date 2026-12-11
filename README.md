# vjfx-mcp

An [MCP](https://modelcontextprotocol.io) server for [VJFX](https://vjfx.io), the Mac app for real-time audio-reactive visuals. Connect it to Claude, Cursor or any MCP client that can start a local program, and your AI can read the VJFX mode schema, scaffold a mode, write and check the shader, and drop it in your Modes folder, where VJFX hot-reloads it.

- **Free and MIT licensed.** No license check, on Free or Pro.
- **Local.** It runs on your computer over stdio (or loopback HTTP behind a bearer token). Nothing is sent anywhere.
- **Careful with your live show.** Tools that reload, render or change what is on stage refuse your live VJFX app. Writes stay inside the Modes folder.

More about VJFX and this server: [vjfx.io/mcp](https://vjfx.io/mcp).

## What a mode is

A VJFX mode is a folder with a `manifest.json` and a `shader.frag` (one fragment shader that defines `vec4 render(vec2 uv)`). The server gives your assistant the exact rules and tools to make one. It writes modes; it does not run your show. See [`examples/`](examples) for two complete MIT-licensed modes.

## Requirements

- [Bun](https://bun.sh) 1.1 or newer. The server is TypeScript and runs on Bun.
- The authoring tools (list, schema, scaffold, validate, write, review) work on files only. VJFX does not need to be running, and they work on any OS.
- Everything that talks to VJFX needs **VJFX for macOS** ([vjfx.io](https://vjfx.io)): inspecting the running app, previews, quality checks and the auto director.
- Previews, quality checks and the auto director run on a **separate VJFX test build** (its own bundle id and ports), never on the app you perform with. The downloadable VJFX app does not include one. Without it your assistant still authors and validates modes, and you look at them in VJFX.
- The auto director also needs `ffmpeg`, `ffprobe` and `afplay` (macOS).

If you installed VJFX.app, the same server already ships inside it at `/Applications/VJFX.app/Contents/Helpers/vjfx-mcp`, with nothing else to install. This repository is the source.

## Install

Run it straight from npm with Bun. The `--bun` flag matters: the server is a Bun script, so without it `bunx` and `npx` hand it to Node and fail.

```sh
bunx --bun vjfx-mcp --stdio
```

No Bun installed? VJFX.app already contains the same server as a standalone executable that needs no runtime: `/Applications/VJFX.app/Contents/Helpers/vjfx-mcp --stdio`. From source:

```sh
git clone https://github.com/jcnh74/vjfx-mcp
cd vjfx-mcp
bun install
bun tools/vjfx-mcp/server.ts --stdio
```

GUI apps such as Claude Desktop and Cursor do not inherit your shell `PATH`, so use the absolute path from `which bun` (for example `/Users/you/.bun/bin/bun`) as the command, with `x --bun` in the arguments.

### Claude Desktop

Quit Claude Desktop completely, then merge this into `mcpServers` in `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "vjfx": {
      "command": "/Users/you/.bun/bin/bun",
      "args": ["x", "--bun", "vjfx-mcp", "--stdio"],
      "env": { "VJFX_MODES_DIR": "/Users/you/Documents/VJFX/Modes" }
    }
  }
}
```

### Claude Code

```sh
claude mcp add vjfx --scope user -- bun x --bun vjfx-mcp --stdio
```

### Cursor

Add to `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` in a project:

```json
{
  "mcpServers": {
    "vjfx": {
      "command": "/Users/you/.bun/bin/bun",
      "args": ["x", "--bun", "vjfx-mcp", "--stdio"]
    }
  }
}
```

### Any other MCP client

Run `bun x --bun vjfx-mcp --stdio` and speak newline-delimited JSON-RPC 2.0, one message per line. stdout carries only protocol messages; logs go to stderr. Protocol versions 2024-11-05, 2025-03-26 and 2025-11-25.

For clients that take a URL, start the loopback HTTP server:

```sh
bun x --bun vjfx-mcp --http --port 18764
curl -s http://127.0.0.1:18764/health        # no token needed
curl -s -H "Authorization: Bearer $(cat ~/.vjfx/mcp-token)" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' http://127.0.0.1:18764/mcp
```

It listens on `127.0.0.1` only and requires `Authorization: Bearer`. The token comes from `VJFX_MCP_TOKEN` or a `0600` file at `~/.vjfx/mcp-token` (override with `VJFX_MCP_TOKEN_FILE`); the process logs the file path, never the token.

### Try it

Ask your assistant, in a new chat:

> Using the vjfx MCP server, call list_modes and get_mode_schema. Don't write anything.

You should see the VJFX tools, `list_modes` returning your Modes folder, and `get_mode_schema` returning the manifest rules and the audio uniforms (`uKick`, `uBass` and so on).

## Tools

**Author modes** (files only; VJFX does not need to be running)

| Tool | What it does |
|---|---|
| `list_modes` | List the modes in your Modes folder with validation and quarantine status. |
| `get_mode_schema` | Return the manifest schema, allowed uniforms, the GLSL contract and the Mode/Dynamics-only control rules. |
| `scaffold_mode` | Create a valid mode package: `manifest.json`, `shader.frag` and an MIT `LICENSE`. |
| `validate_mode` | Check a package: manifest, control boundary, GLSL lint and size caps. |
| `update_mode` / `write_mode_files` | Write validated shader or manifest edits inside the Modes folder. Paths that escape it are rejected. |
| `review_mode` | Static quality review against the premium recipes, with fix-oriented findings. |

**Look at the running app** (VJFX running, default engine port)

| Tool | What it does |
|---|---|
| `inspect_running_mode` | Read the running app's mode catalog and status. Read-only. |
| `trigger_reload` | Ask a test engine to rescan the Modes folder. Refuses your live app. |

**Preview on a test engine** (needs a VJFX test build)

| Tool | What it does |
|---|---|
| `start_preview_engine` | Start, check or stop the separate test build used for previews. |
| `preview_mode` | Render a mode and return a PNG with fps, compile and quarantine state. |
| `check_mode_quality` | Measured gates (full bleed at 16:9 and 9:16, vignette, idle frame, fps) plus the static review. |
| `set_active_mode` | Put a mode on stage in the test engine. |
| `get_engine_stats` | Frame time, quality tier and fps of the test engine. |
| `set_audio_scenario` | Feed the test engine a simulated music scenario (calm, kick, drop, show). |

**Auto director** (needs a VJFX test build, `ffmpeg`, `ffprobe`, `afplay`, and a track you own or have licensed)

| Tool | What it does |
|---|---|
| `get_director_style` / `set_director_style` | Read and change the show rules as validated data (scene order, pacing, Symmetry, touch, bloom). |
| `plan_session` | Plan a show offline from a track or its BPM and energy, bar by bar, with the reason for each change. |
| `run_director_take` | Play the show live to your licensed track on a test engine and record one take. Needs `confirm: true`. |
| `render_formats` | Render the take frame by frame: 4K 16:9, native 4K 9:16, a 1080x1920 highlight and a 1920x1080 cut. |
| `draft_metadata` | Draft titles, descriptions, tags and chapters per format. Draft only: nothing is uploaded or posted. |

**Prompts:** `build-mode`, `polish-mode`, `authoring-guide`. **Resources:** `vjfx://guide/authoring`, the premium-mode recipes (`vjfx://recipes/...`) and four small MIT example modes (`vjfx://examples/...`).

## Safety

- Writes go only inside the configured Modes folder. Absolute paths, `..` segments and symlinks that escape it are rejected, and every write is validated first.
- Custom modes may declare controls only in the **Mode** and **Dynamics** groups. Look, Color, Symmetry, Camera, Audio, Presets, Output and Settings are engine-owned, and a manifest that targets them is rejected.
- Every tool that reloads, renders or changes what is on stage refuses the official VJFX app (ports 5300 and 5301). Set `VJFX_MCP_ALLOW_OFFICIAL=1` only if you really want a tool to act on your live app.
- The auto director reads audio only from `<director root>/audio` and writes only inside the director root. It spawns child processes with argument arrays, never a shell, and it never controls a streaming app: the music is a file you own or have licensed.
- VJFX hot-reloads the Modes folder while it runs, so new files can show up on stage. Try a sandbox folder first.
- `validate_mode` is a static check. GPU compile errors only show up in a preview or in the app.

## Environment

| Variable | What it does |
|---|---|
| `VJFX_MODES_DIR` | Modes folder to read and write. Default `~/Documents/VJFX/Modes`. |
| `VJFX_ENGINE_URL` | Engine to talk to. Default is the test engine, `http://127.0.0.1:5720`; VJFX's own default is `http://127.0.0.1:5300`. |
| `VJFX_DIRECTOR_DIR` | Auto-director root (sessions, `audio/`, renders). Default `~/Movies/VJFX/Director`. |
| `VJFX_PREVIEW_APP` | Path to the VJFX test build `start_preview_engine` launches. |
| `VJFX_PREVIEW_HTTP`, `VJFX_PREVIEW_RELAY`, `VJFX_PREVIEW_OSC` | Test-engine ports (default 5720, 5721, 9020). |
| `VJFX_MCP_ALLOW_OFFICIAL` | Off by default. Leave it off. |
| `VJFX_MCP_TOKEN`, `VJFX_MCP_TOKEN_FILE`, `VJFX_MCP_PORT`, `VJFX_MCP_HTTP` | HTTP mode only: bearer token, token file, port (default 18764), and `1` to select HTTP. |

## The `vjfx-mode` CLI

The same validator, scaffolder and inspector as a command:

```sh
bun tools/vjfx-mcp/cli.ts init petal-bloom --dir ~/Documents/VJFX/Modes
bun tools/vjfx-mcp/cli.ts validate petal-bloom --dir ~/Documents/VJFX/Modes
bun tools/vjfx-mcp/cli.ts list --dir ~/Documents/VJFX/Modes
```

## Develop

```sh
bun install
bun run check         # typecheck, tests, server.json validation, stdio smoke test
bun run build:binary  # optional: a single compiled executable in build/
```

Layout: `src/modes/` is the server (tools, validator, quality gates, director service), `tools/vjfx-mcp/` holds the entry points and the test-engine launcher, `scripts/` holds the auto-director runner and its pure core, plus `tests/` and `examples/`. `src/modes/appLineup.ts` mirrors VJFX's mode names and is regenerated when a VJFX release adds or retires a mode.

## On Glama

[![jcnh74/vjfx-mcp MCP server](https://glama.ai/mcp/servers/jcnh74/vjfx-mcp/badges/score.svg)](https://glama.ai/mcp/servers/jcnh74/vjfx-mcp)

This server is listed on [Glama](https://glama.ai/mcp/servers/jcnh74/vjfx-mcp), where you can browse its tools, check its quality score and test it online with the [MCP Inspector](https://glama.ai/mcp/inspector).

## License

[MIT](LICENSE). Two small data files in `scripts/lib/` carry their own notices, in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). VJFX itself is a separate product; this server is not affiliated with any AI vendor.
