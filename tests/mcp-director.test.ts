// vjfx-mcp auto-director service (src/modes/mcpDirector.ts, src/modes/directorStyle.ts): style validation and the
// locked reference gesture, offline planning under the pacing rules, and the security gates (paths confined to the
// director root, no shell, no streaming-app control, the official engine refused). No engine is started.
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callTool, MCP_TOOLS } from '../src/modes/mcpServer';
import { validateDirectorStyle, defaultDirectorStyle, directorStyleSchema, mergeStyle } from '../src/modes/directorStyle';
import { analyzeAudio, buildMetadata, resolveAudio, resolveSession, sourceNote, TAKE_FORMATS } from '../src/modes/mcpDirector';
// @ts-ignore - plain ESM script library
import { DEFAULT_CONFIG } from '../scripts/lib/auto-director.mjs';

let root = '';
const call = async (name: string, args: Record<string, unknown> = {}) => (await callTool(name, { dir: root, ...args })) as any;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'vjfx-director-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' } }); return true; } catch { return false; } })();

describe('director style as validated data', () => {
  test('the runner defaults validate, and the schema is generated from the same table', () => {
    const v = validateDirectorStyle(defaultDirectorStyle());
    expect(v.ok).toBe(true);
    const sch = directorStyleSchema() as any;
    expect(sch.required).toEqual(['touch', 'pacing', 'scenes', 'bloomEnv', 'styles', 'gestures']);
    expect(sch.properties.bloomEnv.properties.cap.maximum).toBe(0.8);
    expect(sch.properties.scenes.items.properties.mode.enum).toContain('Night Drive');
  });

  test('tools are listed and get_director_style returns rules + schema', async () => {
    for (const n of ['get_director_style', 'set_director_style', 'plan_session', 'run_director_take', 'render_formats', 'draft_metadata']) expect(MCP_TOOLS.some((t) => t.name === n)).toBe(true);
    const g = await call('get_director_style');
    expect(g.ok).toBe(true); expect(g.source).toBe('default');
    expect(g.style.touch.requiresSymmetry).toBe(true);
    expect(g.rules.join(' ')).toContain('only runs while Symmetry is on');
    expect(g.schema.title).toBe('VJFX auto-director style');
  });

  test('a valid patch saves; get returns it', async () => {
    const r = await call('set_director_style', { patch: { pacing: { presetEvery: 16 } } });
    expect(r.ok).toBe(true); expect(r.saved).toBe(true);
    expect(fs.existsSync(path.join(root, 'director-style.json'))).toBe(true);
    const g = await call('get_director_style', { schema: false });
    expect(g.source).toBe('saved'); expect(g.style.pacing.presetEvery).toBe(16); expect(g.schema).toBeUndefined();
  });

  test('invalid styles are rejected and nothing is written', async () => {
    const bad = [
      { pacing: { minDwell: 3 } },                                   // range
      { pacing: { minDwell: 64, maxDwell: 32 } },                     // cross-field
      { bloomEnv: { cap: 0.95 } },                                    // blow-out cap
      { scenes: [{ mode: 'Not A Mode', style: 'rhythm' }, { mode: 'Inferno', style: 'heavy', hero: true }] },
      { scenes: [{ mode: 'Waveform', style: 'rhythm', sym: 'Spiral' }, { mode: 'Inferno', style: 'heavy', hero: true }] },
      { scenes: [{ mode: 'Waveform', style: 'nope' }, { mode: 'Inferno', style: 'heavy', hero: true }] },
      { scenes: [{ mode: 'Waveform', style: 'rhythm' }, { mode: 'Inferno', style: 'heavy' }] },   // no hero
      { touch: { requiresSymmetry: 'yes' } },
      { surprise: 1 },                                                // unknown field
      { styles: { signature: { defaultWord: '"; rm -rf ~' } } },      // text pattern
    ];
    for (const patch of bad) {
      const r = await call('set_director_style', { patch });
      expect(r.ok).toBe(false); expect(r.code).toBe('invalid'); expect(r.issues.length).toBeGreaterThan(0);
    }
    expect(fs.existsSync(path.join(root, 'director-style.json'))).toBe(false);
  });

  test('the Waveform warp reference gesture is locked', async () => {
    const r = await call('set_director_style', { patch: { gestures: { 'waveform-warp': { turns: 2 } } } });
    expect(r.ok).toBe(false); expect(r.code).toBe('locked');
    // re-sending the exact reference is not an edit
    const same = await call('set_director_style', { patch: { gestures: { 'waveform-warp': DEFAULT_CONFIG.gestures['waveform-warp'] } }, dry_run: true });
    expect(same.ok).toBe(true); expect(same.saved).toBe(false);
  });

  test('a prototype-pollution patch is dropped, not merged', async () => {
    const patch = JSON.parse('{"__proto__": {"polluted": true}, "pacing": {"presetEvery": 4}}');
    const r = await call('set_director_style', { patch });
    expect(r.ok).toBe(true);
    expect(({} as any).polluted).toBeUndefined();
    expect((mergeStyle({}, patch) as any).polluted).toBeUndefined();
  });

  test('exactly one of patch / style / reset; reset restores the defaults', async () => {
    expect((await call('set_director_style', {})).code).toBe('bad-args');
    expect((await call('set_director_style', { patch: {}, reset: true })).code).toBe('bad-args');
    await call('set_director_style', { patch: { pacing: { presetEvery: 16 } } });
    const r = await call('set_director_style', { reset: true });
    expect(r.ok).toBe(true); expect(r.style.pacing.presetEvery).toBe(DEFAULT_CONFIG.pacing.presetEvery);
  });
});

describe('plan_session follows the pacing rules', () => {
  test('default arrangement: holds, folds after the unmirrored intro, heroes on the drops', async () => {
    const p = await call('plan_session', { bpm: 128, seed: 3 });
    expect(p.ok).toBe(true); expect(p.bars).toBe(96); expect(p.seconds).toBe(180);
    const { pacing } = DEFAULT_CONFIG;
    p.scenes.forEach((s: any, k: number) => {
      if (k < p.scenes.length - 1) expect(s.toBar - s.fromBar).toBeGreaterThanOrEqual(pacing.minDwell);
      if (s.sym) expect(s.foldAtBar - s.fromBar).toBe(pacing.symIntro);
    });
    expect(p.scenes.filter((s: any) => s.hero).length).toBeGreaterThan(0);
    expect(p.cues.every((c: any) => typeof c.why === 'string')).toBe(true);
    expect(p.bloom.every((b: any) => b.e >= 0 && b.e <= 1)).toBe(true);
  });

  test('a scene with no fold (Night Drive) gets no touch, and touch waits for the fold', async () => {
    const style = { scenes: [{ mode: 'Night Drive', presets: ['Miami Night'], style: 'rhythm', bloom: 'nightDrive' }, { mode: 'Inferno', hero: true, style: 'heavy', bloom: 'heavy', sym: 'Mirror X' }] };
    const flat = await call('plan_session', { sections: [{ bars: 32, energy: 0.6 }], style, seed: 1 });
    expect(flat.ok).toBe(true);
    expect(flat.scenes.map((s: any) => s.mode)).toEqual(['Night Drive']);
    expect(flat.touch).toEqual({});
  });

  test('bad inputs are refused', async () => {
    expect((await call('plan_session', { bpm: 500 })).code).toBe('bad-args');
    expect((await call('plan_session', { energy: [0.1, 'x', 0.3, 0.4, 0.5, 0.6, 0.7, 0.8] })).code).toBe('bad-args');
    expect((await call('plan_session', { energy: Array(2000).fill(0.5) })).code).toBe('bad-args');
    expect((await call('plan_session', { energy: Array(16).fill(0.5), sections: [{ bars: 8, energy: 1 }] })).code).toBe('bad-args');
    expect((await call('plan_session', { sections: [{ bars: 1.5, energy: 1 }] })).code).toBe('bad-args');
    expect((await call('plan_session', { style: { bloomEnv: { cap: 2 } } })).code).toBe('invalid');
  });

  test.skipIf(!hasFfmpeg)('a licensed audio file in <root>/audio is analysed (tempo estimated)', async () => {
    fs.mkdirSync(path.join(root, 'audio'));
    const wav = path.join(root, 'audio', 'click-128.wav');
    // 128 BPM kick-like pulses with a quiet middle section (generated here; no third-party audio)
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='(between(t,30,45)*0.1+not(between(t,30,45)))*sin(2*PI*60*t)*exp(-30*mod(t,60/128))':s=22050:d=75", wav], { env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' } });
    const a = analyzeAudio(wav) as any;
    expect(a.ok).toBe(true); expect(a.bpmSource).toBe('estimated');
    expect(Math.abs(a.bpm - 128)).toBeLessThan(3);
    const p = await call('plan_session', { audio: 'click-128.wav', bpm: 128 });
    expect(p.ok).toBe(true); expect(p.source).toBe('audio:click-128.wav'); expect(p.bars).toBeGreaterThanOrEqual(39);   // 75 s at 128 BPM = 40 bars; the last partial bar is dropped
    expect(p.sections.some((s: any) => s.section === 'break')).toBe(true);
  });
});

describe('security gates', () => {
  test('live-take formats are the four Record Set formats the VJFX app accepts', () => {
    expect([...TAKE_FORMATS].sort()).toEqual(['16:9@1080p', '16:9@4k', '9:16@1080p', '9:16@4k']);
  });

  test('sessions are ids, never paths', () => {
    for (const id of ['../x', '/etc', 'A B', 'a/b', '', 'x'.repeat(60), '..']) expect(resolveSession(id, root).ok).toBe(false);
    expect(resolveSession('friday-set-01', root).ok).toBe(true);
  });

  test('audio must be a file name inside <root>/audio; symlinks out are refused', () => {
    fs.mkdirSync(path.join(root, 'audio'));
    for (const n of ['../../etc/passwd', '/etc/passwd', 'sub/x.wav', '.hidden.wav', 'track.sh', 'x.wav']) expect(resolveAudio(n, root).ok).toBe(false);
    const outside = path.join(os.tmpdir(), `vjfx-outside-${process.pid}.wav`); fs.writeFileSync(outside, 'RIFF');
    fs.symlinkSync(outside, path.join(root, 'audio', 'sneaky.wav'));
    const r = resolveAudio('sneaky.wav', root) as any;
    expect(r.ok).toBe(false); expect(r.error).toContain('outside');
    fs.writeFileSync(path.join(root, 'audio', 'mine.wav'), 'RIFF');
    expect(resolveAudio('mine.wav', root).ok).toBe(true);
    fs.unlinkSync(outside);
  });

  test('run_director_take: confirm, licensed sources only, and the official engine', async () => {
    const base = { action: 'start', session: 's1', url: 'http://127.0.0.1:6280' };
    expect((await call('run_director_take', { ...base, source: 'file', audio: 'x.wav' })).code).toBe('confirm');
    // the only sources are a licensed file and a dry run against it; a streaming source is not a thing
    expect((await call('run_director_take', { ...base, confirm: true, source: 'spotify' })).code).toBe('bad-args');
    expect((await call('run_director_take', { ...base, confirm: true, source: 'stream', audio: 'x.wav' })).code).toBe('bad-args');
    expect((await call('run_director_take', { ...base, confirm: true, url: 'http://127.0.0.1:5300', source: 'file', audio: 'x.wav' })).code).toBe('official-engine');
    expect((await call('run_director_take', { ...base, confirm: true, url: 'http://10.0.0.5:6280', source: 'file', audio: 'x.wav' })).code).toBe('non-loopback');
    expect((await call('run_director_take', { ...base, confirm: true, osc_port: 9000, source: 'file', audio: 'x.wav' })).code).toBe('bad-args');
    expect((await call('run_director_take', { ...base, confirm: true, source: 'file', audio: '../../x.wav' })).code).toBe('bad-audio');
    expect((await call('run_director_take', { ...base, confirm: true, source: 'dry' })).code).toBe('bad-args');
    expect((await call('run_director_take', { ...base, session: '../../tmp' })).code).toBe('bad-session');
    expect(fs.existsSync(path.join(root, 'sessions'))).toBe(false);   // nothing was created or spawned
  });

  test('render_formats and draft_metadata need an existing session; formats are a fixed set', async () => {
    expect((await call('render_formats', { action: 'start', session: 'nope' })).code).toBe('no-session');
    expect((await call('draft_metadata', { session: 'nope' })).code).toBe('no-session');
    const dir = path.join(root, 'sessions', 's2'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ id: 's2', created: '', source: { kind: 'file', audio: 'a.wav' }, engine: { http: 6280, osc: 9780 }, format: '16:9@4k', seed: 1, jobs: {} }));
    expect((await call('render_formats', { action: 'start', session: 's2', formats: ['8k'] })).code).toBe('bad-args');
    expect((await call('render_formats', { action: 'start', session: 's2', highlight: { start: 0, seconds: 300 } })).code).toBe('bad-args');
  });

  test('arguments and session are validated before the external-tool check, so a Mac without ffmpeg still reports bad-args', async () => {
    // Simulate a machine that has none of ffmpeg, ffprobe or afplay: hide only those files from the tool lookup
    // (missingTools looks in /opt/homebrew/bin, /usr/local/bin and /usr/bin). Everything else is untouched.
    const real = fs.existsSync;
    const spy = spyOn(fs, 'existsSync').mockImplementation(((p: fs.PathLike) => (/\/(ffmpeg|ffprobe|afplay)$/.test(String(p)) ? false : real(p))) as typeof fs.existsSync);
    try {
      const dir = path.join(root, 'sessions', 's4'); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ id: 's4', created: '', source: { kind: 'file', audio: 'a.wav' }, engine: { http: 6280, osc: 9780 }, format: '16:9@4k', seed: 1, jobs: {} }));
      // bad arguments: the argument error wins over the missing tool
      expect((await call('render_formats', { action: 'start', session: 's4', formats: ['8k'] })).code).toBe('bad-args');
      expect((await call('render_formats', { action: 'start', session: 's4', highlight: { start: 0, seconds: 300 } })).code).toBe('bad-args');
      expect((await call('render_formats', { action: 'start', session: 's4', cut: { start: 0, seconds: 500 } })).code).toBe('bad-args');
      expect((await call('render_formats', { action: 'start', session: 's4', url: 'http://127.0.0.1:5300' })).code).toBe('official-engine');
      expect((await call('render_formats', { action: 'start', session: 'nope' })).code).toBe('no-session');
      // valid arguments: now the missing tool is the answer, and nothing was spawned or recorded
      expect((await call('render_formats', { action: 'start', session: 's4' })).code).toBe('needs-tool');
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')).jobs.render).toBeUndefined();
      // the take tool: same order (its argument and audio checks already ran before the tool check)
      expect((await call('run_director_take', { action: 'start', session: 's5', confirm: true, source: 'stream', audio: 'x.wav' })).code).toBe('bad-args');
      expect((await call('run_director_take', { action: 'start', session: 's5', confirm: true, source: 'file', audio: 'missing.wav' })).code).toBe('no-audio');
    } finally { spy.mockRestore(); }
  });

  test('no shell: the service and the runners only use argv-array child processes', () => {
    const read = (f: string) => fs.readFileSync(path.join(import.meta.dir, '..', f), 'utf8');
    for (const f of ['src/modes/mcpDirector.ts', 'scripts/director-render.mjs', 'scripts/auto-director.mjs']) {
      const src = read(f);
      expect(src).not.toMatch(/[^.\w]exec(Sync)?\(/);   // child_process exec / execSync (a shell); RegExp#exec is fine
      expect(src).not.toMatch(/shell:\s*true/);
    }
    // the only music source is a licensed file played with afplay: no AppleScript, no streaming-app control
    for (const f of ['src/modes/mcpDirector.ts', 'src/modes/mcpServer.ts', 'scripts/auto-director.mjs']) expect(read(f)).not.toMatch(/osascript|spotify/i);
  });
});

describe('draft_metadata', () => {
  const timeline = [
    { t: 0, kind: 'setup', source: 'file' }, { t: 0, kind: 'mode', mode: 'Waveform' }, { t: 0, kind: 'preset', name: 'Pulsar Ridgeline' },
    { t: 0.1, kind: 'record-start' }, { t: 60, kind: 'mode', mode: 'Wormhole' }, { t: 60, kind: 'action', name: 'drop-impact' },
    { t: 120, kind: 'mode', mode: 'Inferno' }, { t: 180, kind: 'record-stop', seconds: 180, held: 0, slots: 5400 },
  ];

  test('text is escaped and single-line; a take with no license recorded warns', async () => {
    const dir = path.join(root, 'sessions', 's3'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ id: 's3', created: '', source: { kind: 'file', audio: 'a.wav' }, engine: { http: 6280, osc: 9780 }, format: '16:9@4k', seed: 1, jobs: {} }));
    fs.writeFileSync(path.join(dir, 'timeline.jsonl'), timeline.map((e) => JSON.stringify(e)).join('\n'));
    const r = await call('draft_metadata', { session: 's3', title: 'Song `x`\n# injected', artist: 'Some <b>Artist</b>' });
    expect(r.ok).toBe(true);
    expect(path.basename(r.file)).toBe('metadata.md');
    expect(r.markdown).toContain('Check the music license');
    expect(r.markdown).not.toContain('\n# injected');
    expect(r.markdown).toContain('Song \\`x\\`');
    expect(r.markdown).toContain('Some \\<b\\>Artist\\</b\\>');
    expect((await call('draft_metadata', { session: 's3', title: 'x'.repeat(500) })).code).toBe('bad-args');
  });

  test('take notes name the true music source: a dry run is never called a licensed take', async () => {
    expect(sourceNote({ kind: 'file' })).toBe('Licensed file source.');
    const dryFile = sourceNote({ kind: 'file', dryRun: true });
    expect(dryFile).toContain('Dry run'); expect(dryFile).not.toContain('Licensed file source');
    // older session files stored a dry run as kind 'dry'
    for (const [id, source] of [['dry-new', { kind: 'file', dryRun: true, audio: 'a.wav' }], ['dry-old', { kind: 'dry' }]] as const) {
      const dir = path.join(root, 'sessions', id); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ id, created: '', source, engine: { http: 6280, osc: 9780 }, format: '16:9@4k', seed: 1, jobs: { take: { pid: 0, started: '', log: path.join(dir, 'take.log') } } }).replace('"pid":0', '"pid":999999'));
      expect((await call('render_formats', { action: 'start', session: id })).code).toBe('no-take');
    }
    const old = await call('run_director_take', { action: 'status', session: 'dry-old' });
    expect(old.ok).toBe(true); expect(old.note).toContain('Dry run'); expect(old.note).not.toContain('Licensed file source');
    const st = await call('run_director_take', { action: 'status', session: 'dry-new' });
    expect(st.ok).toBe(true); expect(st.note).toContain('Dry run'); expect(st.note).not.toContain('Licensed file source');
  });

  test('licensed takes: chapters from the timeline, credit from the license', () => {
    const m = buildMetadata(timeline, { id: 'lic', track: { title: 'Track', artist: 'Artist', license: 'Artlist #123' } });
    expect(m).not.toContain('Check the music license');
    expect(m).toContain('Music: Artist, "Track" (Artlist \\#123)');
    expect(m).toContain('0:00 Waveform (Pulsar Ridgeline)');
    expect(m).toContain('1:00 Wormhole, drop');
  });
});
