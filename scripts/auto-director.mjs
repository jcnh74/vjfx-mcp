#!/usr/bin/env node
// Auto director session: plays your licensed audio file, taps it with the Core Audio Process Tap (app mode), records a
// Record Set take and drives the show from the live beat clock: modes / presets / drop impacts through the OSC control
// API (the same apply path the phone Remote and MIDI use) and touch through the Remote touch path (via the
// -debugHooks window.__touchIn hook). Every action goes to a JSONL timeline.
// Test bundles only: refuses the official ports (scripts/osc-session.mjs).
//
//   node scripts/auto-director.mjs --http 6180 --osc 9680 --audio-file /abs/licensed.wav --format 16:9@4k --out timeline.jsonl [--dry 20] [--config style.json]
// --dry N: no recording, N seconds (smoke test), against --audio-file.
// --audio-file: bring-your-own (licensed) track, played with afplay and tapped by pid (SystemAudioService lists any
//   process with running output). afplay plays a copy with LEAD s of silence in front, so its pid is tapped and the
//   Record Set take is running before the first note: the take keeps the whole track and its audio.
// --config: a director style JSON (validated by vjfx-mcp set_director_style).
import dgram from 'node:dgram';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { assertNotOfficial, evalEngine } from './osc-session.mjs';
import { SectionTracker, Director, BloomEnvelope, oscFor } from './lib/auto-director.mjs';
import { signature, tag, glowFlash, morphSwirl, newRhythm, rhythmBar } from './lib/pen-strokes.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const HTTP = Number(arg('--http', 6180)), OSC = Number(arg('--osc', 9680));
const FORMAT = arg('--format', '16:9@4k'), OUT = arg('--out', 'timeline.jsonl'), DRY = Number(arg('--dry', 0)), SEED = Number(arg('--seed', Date.now() % 1e9));   // a new seed per take: the signatures never repeat
const CONFIG = arg('--config', ''), AUDIO_FILE = arg('--audio-file', '');
if (!AUDIO_FILE) throw new Error('--audio-file is required (your own licensed track)');
assertNotOfficial({ http: HTTP, osc: OSC });
const config = CONFIG ? JSON.parse(readFileSync(CONFIG, 'utf8')) : undefined;   // undefined = DEFAULT_CONFIG
const ev = (src, o) => evalEngine(HTTP, src, o);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sock = dgram.createSocket('udp4');
const send = (buf) => new Promise((r) => sock.send(buf, OSC, '127.0.0.1', () => r()));
writeFileSync(OUT, '');
let t0 = Date.now();
const log = (o) => { const line = { t: +((Date.now() - t0) / 1000).toFixed(3), ...o }; appendFileSync(OUT, JSON.stringify(line) + '\n'); if (o.kind !== 'touch-msg') console.log(JSON.stringify(line)); };

// 1. Licensed file + Process Tap
let duration = DRY, track = null, player = null, LEAD_FILE = null;
const LEAD = 2.5;   // seconds of silence afplay plays first: covers the tap and the Record Set start
{
  const secs = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', AUDIO_FILE], { timeout: 15000 }).toString().trim());
  if (!(secs > 0)) throw new Error('could not read the duration of --audio-file');
  duration = DRY ? Math.min(DRY, secs + LEAD) : secs + LEAD + 1.5;   // the take runs a beat past the end of the music
  track = { file: AUDIO_FILE.split('/').pop(), seconds: secs, source: 'file', leadIn: LEAD };
  // the lead-in copy lives next to the timeline (the session folder), never beside the user's track
  LEAD_FILE = OUT.replace(/[^/]*$/, '') + 'lead-in.wav';
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', AUDIO_FILE, '-af', `aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo,adelay=${LEAD * 1000}:all=1`, LEAD_FILE], { timeout: 120000 });
}
const tapPid = (pid) => ev(`const a=window.__audioAnalyzer; if (a.state.source!=='app' || a.state.selectedAppPid!==${Number(pid)}) await a.enableNativeAudio('app', ${Number(pid)}); return {src:a.state.source, pid:a.state.selectedAppPid, err:a.state.systemAudioError, backend:a.state.nativeAudioBackend}`, { timeoutMs: 20000 });
/** Licensed file: start afplay, wait until the engine lists its pid as an audio process, then tap it. */
async function playFile() {
  player = spawn('afplay', [LEAD_FILE], { stdio: 'ignore' });
  for (let k = 0; k < 30; k++) {
    await sleep(100);
    const list = await (await fetch(`http://127.0.0.1:${HTTP}/api/audio/native/apps`)).json();
    if (list.apps.some((a) => a.pid === player.pid)) break;
  }
  const t = await tapPid(player.pid); log({ kind: 'file-play', file: track.file, pid: player.pid, tap: t });
  if (t.src !== 'app') { player.kill(); throw new Error('Process Tap did not start on the audio file: ' + t.err); }
}
let tap = null;
log({ kind: 'setup', track, tap, format: FORMAT, seed: SEED, source: 'file', config: CONFIG ? 'custom' : 'default' });

// 2. opening scene, then the take, then play
const bpm0 = 128;
const director = new Director({ config, seed: SEED, totalBars: Math.floor(duration * bpm0 / 240) });
const tracker = new SectionTracker();
const stats = () => ev('const s=window.__osc.oscStats; return {applied:s.applied, refused:s.refused, last:s.last}');
// Touch: one serial queue in time order (the Remote touch path wants one ordered stream per client), seq assigned
// at send; every point due is sent in one eval so the 60 Hz pen keeps its timing. Strokes: pen-strokes.mjs.
const ASPECT = (() => { const m = /^(\d+):(\d+)/.exec(FORMAT); return m ? +m[1] / +m[2] : 16 / 9; })();
const touchQ = []; let touchSeq = 0, touchBusy = false, touchSent = 0, touchSkipped = 0, touchCancel = 0;
const G = director.config.gestures;
let rhythm = null;   // the rhythm finger's state (position, heading, clock): one continuous stroke per scene
function strokesFor(t, bpm) {
  if (t.gesture === 'signature') return signature(t.text, { x0: t.x0, y0: t.y0, w: G.signature.w, tiltDeg: t.tiltDeg, thick: G.signature.thick, speed: G.signature.speed, id: G.signature.id, aspect: ASPECT, rnd: director.r, cfg: G.signature.cfg });
  if (t.gesture === 'tag') return tag(t.text, { x0: t.x0, y0: t.y0, aspect: ASPECT, rnd: director.r, cfg: G.tag.cfg, id: G.tag.id });
  if (t.gesture === 'glow') return glowFlash(t.x, t.y, { aspect: ASPECT, cfg: G.glow.cfg, id: G.glow.id });
  if (t.gesture === 'rhythm') { rhythm ??= newRhythm({ rnd: director.r, aspect: ASPECT }); return rhythmBar(rhythm, { mode: t.mode, energy: t.energy, bpm, grid: t.grid, cfg: G['waveform-warp'].cfg, id: G['waveform-warp'].id }); }
  const W = G['waveform-warp'];   // the Waveform reference swirl, numbers from the settings
  return morphSwirl(t.x, t.y, { aspect: ASPECT, dir: t.dir, cfg: W.cfg, id: W.id, turns: W.turns, r0: W.r0 });
}
/** Drop every queued or half-drawn stroke: lift its finger, then clear the touch layer (a new scene starts clean). */
async function clearTouch(why) {
  const lift = [...new Set([1, 2, 3, 7, 8, ...touchQ.flatMap((g) => g.msgs.flatMap((x) => x.m.p.map((p) => p[0])))])];
  touchQ.length = 0; touchCancel++; rhythm = null;
  await ev(`window.__touchIn(${JSON.stringify({ s: touchSeq++, p: [], u: lift })}, {cid:'auto-director', tier:'lead'}); window.__touchIn(${JSON.stringify({ s: touchSeq++, k: 'clear' })}, {cid:'auto-director', tier:'lead'}); return 1`);
  log({ kind: 'touch-clear', why, lifted: lift });
}
async function pumpTouch() {
  if (touchBusy) return; touchBusy = true;
  try {
    while (touchQ.length) {
      const g = touchQ[0]; const late = Date.now() - g.start;
      if (g.style === 'glow' && late > 80) { touchQ.shift(); touchSkipped++; log({ kind: 'touch-skip', style: g.style, late }); continue; }   // a late flash is off the beat
      if (late < 0) await sleep(Math.min(-late, 20));
      if (Date.now() < g.start) continue;
      const shift = Math.max(0, Date.now() - g.start);   // a stroke that starts late keeps its own pen timing
      const gen = touchCancel;
      while (g.i < g.msgs.length && gen === touchCancel) {
        const due = []; const now = Date.now();
        while (g.i < g.msgs.length && g.start + shift + g.msgs[g.i].at <= now) due.push({ s: touchSeq++, ...g.msgs[g.i++].m });
        if (due.length) { await ev(`for (const m of ${JSON.stringify(due)}) window.__touchIn(m, {cid:'auto-director', tier:'lead'}); return 1`); touchSent += due.length; }
        else await sleep(Math.max(1, Math.min(8, g.start + shift + g.msgs[g.i].at - Date.now())));
      }
      if (touchQ[0] === g) touchQ.shift();
    }
  } finally { touchBusy = false; }
}
async function act(a, bar, barT = Date.now(), bpm = 128) {
  if (a.kind === 'touch') {
    const beatMs = 60000 / Math.min(150, Math.max(100, bpm));
    for (const t of a.plan) {
      const msgs = strokesFor(t, Math.min(150, Math.max(100, bpm))); const start = barT + t.beat * beatMs; const dur = msgs[msgs.length - 1].at;
      touchQ.push({ ...t, style: t.gesture, msgs, start, i: 0 }); touchQ.sort((x, y) => x.start - y.start);
      // a pen stroke holds the director's cues until it is finished (plus the bar it ends in)
      if (t.gesture === 'signature' || t.gesture === 'tag') director.holdForStroke(bar + Math.ceil((t.beat * beatMs + dur) / (beatMs * 4)) + 1);
      log({ kind: 'touch', gesture: t.gesture, bar, beat: t.beat, text: t.text, preset: t.preset, side: t.side, tiltDeg: t.tiltDeg && +t.tiltDeg.toFixed(1), at: +((start - t0) / 1000).toFixed(3), dur: +(dur / 1000).toFixed(2), points: msgs.length, cfg: msgs[0].m.c, holdUntilBar: director.strokeUntil });
    }
    pending.push(pumpTouch());
    return;
  }
  if (a.kind === 'touch-clear') { await clearTouch(a.why); return; }
  if (a.kind === 'bloom') { bloomProfile = a.profile; await captureBase(true); env.reset(); lastWritten = null; a = { ...a, base: bloomBase }; }   // the mode's own tuning is the envelope's base
  const before = await stats();
  for (const p of oscFor(a)) await send(p);
  await sleep(60);
  const after = await stats();
  const st = await ev('return {mode: window.P.mode, preset: window.P.__modePreset ?? null, sym: window.P.symType, bloomStrength: window.P.bloomStrength, bloomThreshold2: window.P.bloomThreshold2}');
  if (st.preset) director.livePreset = st.preset;   // what is really on screen (a preset-next steps the mode's own list)
  if (a.kind === 'param' && a.key === 'symType') director.folded = !!st.sym && st.sym !== 'Off';   // touch gates on the fold really on screen (a refused set means no fold, no touch)
  if (a.kind === 'preset' || a.kind === 'preset-next') await captureBase(false);   // a preset that sets its own bloom re-bases the envelope
  log({ ...a, bar, applied: after.applied - before.applied, refused: after.refused - before.refused, now: st });
}
const pending = [];
// Bloom envelope (settings: bloomEnv): follows the energy analysis, applied to the mode's own tuned bloom at applyHz.
const BE = director.config.bloomEnv; const env = new BloomEnvelope(BE);
let bloomBase = null, bloomProfile = 'medium', lastWritten = null, lastApply = 0, lastTick = Date.now(), lastDropT = -1e9, curDropPower = 1, curSection = 'groove', bloomWrites = 0;
async function captureBase(force) {
  const cur = await ev('return {s: window.P.bloomStrength, t: window.P.bloomThreshold2}');
  if (force || !bloomBase || !lastWritten || Math.abs(cur.s - lastWritten.bloomStrength) > 2e-3 || Math.abs(cur.t - lastWritten.bloomThreshold2) > 2e-3) bloomBase = cur;
}
for (const a of director.onBar({ index: -1, section: 'groove' })) await act(a, 0);
await sleep(3500);
let take = null;
if (!DRY) {
  await playFile();   // tapped during the silent lead-in, so the recorder captures the track from its first note
  const ok = await ev(`const R=window.__setRecorder; R.recorder.setFormat(${JSON.stringify(FORMAT)}); R.recorder.setAudio(true); return await R.set(true,'auto-director')`, { timeoutMs: 20000 });
  if (!ok) throw new Error('Record Set did not start');
  t0 = Date.now(); log({ kind: 'record-start', format: FORMAT });
} else { t0 = Date.now(); await playFile(); }

// 3. the show: poll the analyser beat clock ~25 Hz, act on bar reports
let lastBpm = bpm0, samples = 0;
for (;;) {
  const el = (Date.now() - t0) / 1000;
  if (DRY ? el >= DRY : el >= duration - 0.8) break;
  if (player.exitCode !== null && el < (track.seconds + LEAD - 3)) { log({ kind: 'file-stopped-early', code: player.exitCode }); break; }
  // sections from the raw input level (dBFS -> amplitude): the normalised bands follow a 4 s peak and flatten a breakdown
  const s = await ev('const s=window.__audioAnalyzer.state; const a=Math.pow(10,(Number(s.levelRawDb)||-120)/20); return {bar:s.bar, bpm:s.bpm, bass:a, level:a, kick:0, react:window.P.audioReactive}');
  samples++; lastBpm = s.bpm || lastBpm;
  const rep = tracker.feed({ t: el, ...s });
  {   // bloom envelope tick: smoothed over bars, never per frame
    const now = Date.now(), dtBars = (now - lastTick) / 1000 * lastBpm / 240; lastTick = now;
    env.step(dtBars, { rel: Math.min(1, s.level / Math.max(1e-6, tracker.loud)), section: curSection, sinceDrop: (el - lastDropT) * lastBpm / 240, dropPower: curDropPower });
    if (bloomBase && now - lastApply >= 1000 / BE.applyHz) {
      lastApply = now; const v = env.values(bloomBase, bloomProfile);
      if (!lastWritten || Math.abs(v.bloomStrength - lastWritten.bloomStrength) >= 0.002 || Math.abs(v.bloomThreshold2 - lastWritten.bloomThreshold2) >= 0.004) { for (const p of oscFor({ kind: 'bloom', values: v })) await send(p); lastWritten = v; bloomWrites++; }
    }
  }
  if (rep) {
    if (rep.early || (rep.section === 'drop' && el - lastDropT > 8 * 240 / lastBpm)) { lastDropT = el; curDropPower = env.dropPower(rep.energy / Math.max(1e-6, rep.prevMean ?? rep.energy)); }
    if (!rep.early) curSection = rep.section;
    if (!rep.early) log({ kind: 'bar', bar: rep.index + 1, section: rep.section, energy: +rep.energy.toFixed(4), bpm: +lastBpm.toFixed(1), react: s.react, bloomE: +env.e.toFixed(3), dropPower: +curDropPower.toFixed(2), bloom: lastWritten && lastWritten.bloomStrength });
    else log({ kind: 'drop-detected', bar: rep.index + 1, energy: +rep.energy.toFixed(3), prevMean: +rep.prevMean.toFixed(3) });
    const barT = Date.now();   // the report lands on the downbeat of the bar that just began (early drops: a quarter in)
    for (const a of director.onBar(rep)) await act(a, rep.index + 1, rep.early ? barT - 60000 / lastBpm : barT, lastBpm);
  }
  await sleep(40);
}
await Promise.all(pending);
log({ kind: 'touch-stats', sent: touchSent, skipped: touchSkipped, seq: touchSeq, bloomWrites });

// 4. stop
if (!DRY) {
  const r = await ev(`const r=await window.__setRecorder.recorder.stop('auto-director'); const doc=window.__setRecorder.perfect.take(); return {ok:r.ok, file:r.file, name:r.name, seconds:r.seconds, slots:r.slots, frames:r.frames, held:r.held, droppedQueue:r.droppedQueue, notReady:r.notReady, audioDropped:r.audioDropped, audioHoles:r.audioHoles, take: doc ? {changes: doc.changes.length, touches: doc.touches.length, blocked: doc.blocked, audio: !!doc.audio} : null}`, { timeoutMs: 60000 });
  take = r; log({ kind: 'record-stop', ...r });
}
if (player && player.exitCode === null) player.kill();
log({ kind: 'end', samples, missing: director.missing().map((s) => s.mode), bars: tracker.bars.length });
sock.close();
