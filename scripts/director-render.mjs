#!/usr/bin/env node
// Director render job: Perfect-render the engine's last Record Set take into the session's format set, then cut the
// short formats. Spawned by vjfx-mcp render_formats (src/modes/mcpDirector.ts), which validates every argument; the
// script re-checks the engine port and never runs a shell (ffmpeg / ffprobe go through execFile with an argv array).
//
// Pattern followed: the author's session scripts (render poll loop, package cuts with the exportPresets reels /
// youtube-1080p budgets) lifted into the repo, and scripts/osc-session.mjs assertNotOfficial for the engine port.
//
//   node scripts/director-render.mjs --http 6180 --session-dir DIR --prefix NAME --formats 16:9@4k,9:16@4k,highlight,cut
//        [--highlight START:LEN] [--cut START:LEN] [--max-vertical 180] [--strip-audio]
// Progress and the result go to DIR/render-status.json. Original MIT-licensed work for VJFX.
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, copyFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { assertNotOfficial, evalEngine } from './osc-session.mjs';
import { remapTouchesForAspect } from './lib/touch-remap.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const HTTP = Number(arg('--http', 0)); const DIR = arg('--session-dir', ''); const PFX = arg('--prefix', 'VJFX-director');
const FORMATS = String(arg('--formats', '16:9@4k,9:16@4k,highlight,cut')).split(',');
const span = (s, d) => { const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(s ?? '')); return m ? [Number(m[1]), Number(m[2])] : d; };
const [HS, HL] = span(arg('--highlight'), [0, 40]); const [CS, CL] = span(arg('--cut'), [0, 60]);
const MAXV = Number(arg('--max-vertical', 180)); const STRIP = process.argv.includes('--strip-audio');
assertNotOfficial({ http: HTTP });
if (!DIR || !path.isAbsolute(DIR) || !/^[A-Za-z0-9._-]+$/.test(PFX)) throw new Error('bad --session-dir or --prefix');
const PKG = path.join(DIR, 'package'); mkdirSync(PKG, { recursive: true });
// files from earlier renders of this session stay listed unless this run re-renders that kind
const prior = (() => { try { return JSON.parse(readFileSync(path.join(DIR, 'render-status.json'), 'utf8')).files ?? []; } catch { return []; } })();
const status = { state: 'running', started: new Date().toISOString(), step: null, progress: null, files: prior.filter((f) => !FORMATS.includes(f.kind) && existsSync(f.file)), errors: [] };
const save = () => { const tmp = path.join(DIR, '.render-status.tmp'); writeFileSync(tmp, JSON.stringify(status, null, 2)); renameSync(tmp, path.join(DIR, 'render-status.json')); };
const ev = (s, o) => evalEngine(HTTP, s, { timeoutMs: 20000, ...o });
const ff = (args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 3600_000 });
const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=width,height,codec_type', '-of', 'json', f]).toString());
const out = (label) => path.join(PKG, `${PFX}_${label}.mp4`);
const place = (src, dst) => { if (existsSync(dst)) unlinkSync(dst); try { linkSync(src, dst); } catch { copyFileSync(src, dst); } };
const add = (file, kind) => { const p = probe(file); const v = p.streams.find((s) => s.codec_type === 'video'); status.files.push({ kind, file, w: v?.width, h: v?.height, seconds: +Number(p.format.duration).toFixed(2), audio: p.streams.some((s) => s.codec_type === 'audio') }); save(); };

/** One Perfect render of the take in `fmt` (the engine redraws every frame offline at the format's native size). */
async function perfect(fmt, name) {
  status.step = `perfect ${fmt}`; status.progress = [0, 0]; save();
  await ev(`window.__arRes=null; window.__arProg=[0,0]; const R=window.__setRecorder; const doc=R.perfect.take(); if(!doc) throw new Error('no take in this engine: record one with run_director_take first');
    const remap=${remapTouchesForAspect.toString()}; const fm=/^(\\d+):(\\d+)/.exec(${JSON.stringify(fmt)}); window.__remap = fm ? remap(doc.touches, doc.width/doc.height, +fm[1]/+fm[2], {}) : null;
    R.perfect.render(doc,{format:${JSON.stringify(fmt)}, name:${JSON.stringify(name)}, onProgress:(k,n)=>{window.__arProg=[k,n];}}).then(r=>{window.__arRes={ok:true, r:JSON.parse(JSON.stringify(r??null))};}, e=>{window.__arRes={ok:false, err:String(e)};}); return 1`);
  for (;;) {
    await new Promise((r) => setTimeout(r, 5000));
    const x = await ev('return {res: window.__arRes, prog: window.__arProg}');
    status.progress = x.prog; save();
    if (x.res) { if (!x.res.ok || !x.res.r?.file) throw new Error(`perfect render ${fmt} failed: ${x.res.err ?? 'no file'}`); return x.res.r; }
  }
}
const fade = (len) => `fade=t=in:st=0:d=0.3,fade=t=out:st=${Math.max(0, len - 0.5)}:d=0.5`;
const afade = (len) => `afade=t=in:st=0:d=0.3,afade=t=out:st=${Math.max(0, len - 0.5)}:d=0.5`;
const audioArgs = (len, kbps) => (STRIP ? ['-an'] : ['-af', afade(len), '-c:a', 'aac', '-b:a', `${kbps}k`, '-ar', '48000']);

try {
  const wide = out('YouTube_3840x2160_30fps'), tall = out('Reels-Shorts_2160x3840_30fps');
  if (FORMATS.includes('16:9@4k')) { const r = await perfect('16:9@4k', `${PFX}_YouTube_3840x2160_30fps`); place(r.file, wide); add(wide, '16:9@4k'); }
  if (FORMATS.includes('9:16@4k')) {
    const r = await perfect('9:16@4k', `${PFX}_Reels-Shorts_2160x3840_30fps`);
    if (r.seconds > MAXV) {   // Reels / Shorts limit: lossless video cut, short audio fade at the new end
      status.step = `trim 9:16 to ${MAXV - 0.4}s`; save(); const keep = MAXV - 0.4;
      ff(['-i', r.file, '-t', String(keep), '-c:v', 'copy', ...(STRIP ? ['-an'] : ['-af', `afade=t=out:st=${keep - 0.9}:d=0.9`, '-c:a', 'aac', '-b:a', '320k']), '-movflags', '+faststart', tall]);
    } else place(r.file, tall);
    add(tall, '9:16@4k');
  }
  if (FORMATS.includes('highlight')) {
    if (!existsSync(tall)) throw new Error('highlight needs the 9:16 render (add 9:16@4k)');
    status.step = 'highlight 1080x1920'; save(); const f = out(`Highlight-Reels-Shorts_1080x1920_${HL}s`);
    ff(['-ss', String(HS), '-t', String(HL), '-i', tall, '-vf', `scale=1080:1920:flags=lanczos,${fade(HL)}`, ...audioArgs(HL, 256), '-c:v', 'libx264', '-profile:v', 'high', '-level', '4.2', '-preset', 'slow', '-crf', '18', '-maxrate', '10000k', '-bufsize', '20000k', '-pix_fmt', 'yuv420p', '-g', '15', '-movflags', '+faststart', f]);
    add(f, 'highlight');
  }
  if (FORMATS.includes('cut')) {
    if (!existsSync(wide)) throw new Error('cut needs the 16:9 render (add 16:9@4k)');
    status.step = 'cut 1920x1080'; save(); const f = out(`Cut-YouTube_1920x1080_${CL}s`);
    ff(['-ss', String(CS), '-t', String(CL), '-i', wide, '-vf', `scale=1920:1080:flags=lanczos,${fade(CL)}`, ...audioArgs(CL, 320), '-c:v', 'libx264', '-profile:v', 'high', '-level', '4.2', '-preset', 'slow', '-crf', '18', '-maxrate', '12000k', '-bufsize', '24000k', '-pix_fmt', 'yuv420p', '-g', '15', '-movflags', '+faststart', f]);
    add(f, 'cut');
  }
  status.state = 'done'; status.step = null;
} catch (e) {
  status.state = 'failed'; status.errors.push(String(e?.stderr ?? e?.message ?? e).slice(0, 2000));
}
status.finished = new Date().toISOString(); save();
process.exit(status.state === 'done' ? 0 : 1);
