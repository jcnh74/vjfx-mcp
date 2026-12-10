// A mock VJFX engine for vjfx-mcp tests. It speaks the same loopback HTTP surface as the
// real app (/api/native/eval, /api/modes, /api/modes/status, /api/modes/reload) and RUNS the
// exact page-side JS the MCP server sends, against a fake `window`, so the generated sources
// are executed (not just string-matched). Binds an ephemeral loopback port (never 5300/5301/5720).
import http from 'node:http';
import { listModes } from '../../src/modes/mcpTools';

const AsyncFunction = Object.getPrototypeOf(async function () { /* */ }).constructor as new (...a: string[]) => (...args: any[]) => Promise<any>;
export const PNG_1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** What the mock "renders": contrasty = a sparse bright diagonal texture over black (bars-free), wash = flat grey, letterbox = black bars top and bottom, pillarbox = black bars left and right, portrait-bars = bars only when the still is taller than wide, vignette = bright centre fading to dark edges, calm-black = empty frame. */
export type MockLook = 'contrasty' | 'wash' | 'letterbox' | 'pillarbox' | 'portrait-bars' | 'vignette' | 'calm-black';

export type MockEngine = {
  url: string; port: number; P: Record<string, any>; events: any[][]; evals: number; reloads: number;
  stateOverride: Record<string, { state: string; quarantineReason?: string; error?: string }>;
  /** runner-level compile error returned by __userModes.stats() (what the real engine reports for a failed shader) */
  compileError: string | null;
  setLook(l: MockLook): void;
  close(): Promise<void>;
};

export async function startMockEngine(opts: { root: string; debugHooks?: boolean; hidden?: boolean }): Promise<MockEngine> {
  const events: any[][] = [];
  const P: Record<string, any> = { mode: 'Aurora', qualityTier: 'Performance', autoQuality: true, resolutionScale: 0.8, audioReactive: false, beatPhase: 0.33 };
  const stateOverride: MockEngine['stateOverride'] = {};
  const analyzer: any = { state: {}, _frame: {}, update() { /* real engine reads the mic here */ }, frame() { return this._frame; } };
  const statusBody = () => ({
    root: opts.root, available: true, rev: 'mock',
    modes: (listModes(opts.root).modes as any[]).map((m) => ({
      id: m.id, name: m.name, folder: m.folder, rev: m.rev, issues: [], error: m.error ?? null, state: m.state, warmupMs: 3.2,
      ...(stateOverride[m.id] ?? {}),
    })),
  });
  const win: any = {
    P,
    setMode(name: string, o: unknown) { events.push(['setMode', name, o]); P.mode = name; },
    __setQualityTier(t: string) { events.push(['tier', t]); P.qualityTier = t; return {}; },
    __perf: () => ({ fps: 60, width: 960, height: 540, scale: P.resolutionScale, qualityTier: P.qualityTier, cpuMs: 2.1, gpuMs: 3.4 }),
    __quality: () => ({ P: { qualityTier: P.qualityTier } }),
    __userModes: { status: statusBody, stats: () => ({ ready: !result.compileError, error: result.compileError }) },
    __audioAnalyzer: analyzer,
    __exportStill: async (o: { w: number; h: number }) => {
      events.push(['still', o.w, o.h, { kick: analyzer._frame.kickEnv ?? null, energy: analyzer._frame.energy ?? null, mode: P.mode }]);
      lastPortrait = o.h > o.w;
      return new Blob([PNG_1x1], { type: 'image/png' });
    },
  };
  const doc = {
    visibilityState: opts.hidden ? 'hidden' : 'visible',
    createElement: () => ({
      width: 0, height: 0,
      getContext: () => ({ drawImage() { /* */ }, getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: mockPixels(w, h) }), fillRect() { /* */ }, fillText() { /* */ }, set font(_v: string) { /* */ }, set fillStyle(_v: string) { /* */ } }),
      toBlob(cb: (b: Blob) => void) { cb(new Blob([PNG_1x1], { type: 'image/png' })); },
    }),
  };
  /** RGBA pixels w x h for the current look (deterministic). */
let mockLook: MockLook = 'contrasty';
let lastPortrait = false;
const mockPixels = (w = 64, h = 36) => {
  const d = new Uint8ClampedArray(w * h * 4);
  const tex = (x: number, y: number) => ((x + y) % 8 === 7 ? 235 : 4);           // 12.5% bright, spread over every row and column
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const fx = x / w, fy = y / h;
    let v: number;
    if (mockLook === 'wash') v = 150;
    else if (mockLook === 'calm-black') v = 4;
    else if (mockLook === 'letterbox') v = (fy < 0.125 || fy >= 0.875) ? 3 : (80 + 60 * ((x + y) % 2));
    else if (mockLook === 'pillarbox') v = (fx < 0.125 || fx >= 0.875) ? 3 : (80 + 60 * ((x + y) % 2));
    else if (mockLook === 'portrait-bars') v = (lastPortrait && (fy < 0.12 || fy >= 0.88)) ? 3 : (80 + 60 * ((x + y) % 2));
    else if (mockLook === 'vignette') { const r = Math.hypot(fx - 0.5, fy - 0.5) / 0.7071; v = Math.max(6, Math.round(210 * Math.max(0, 1 - r * r * 1.15))); }
    else v = tex(x, y);
    const i = (y * w + x) * 4; d[i] = v; d[i + 1] = v; d[i + 2] = v; d[i + 3] = 255;
  }
  return d;
};
const raf = (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 16);
  const tick = setInterval(() => analyzer.update(), 8);

  const result: MockEngine = { url: '', port: 0, P, events, evals: 0, reloads: 0, stateOverride, compileError: null, setLook: (l: MockLook) => { mockLook = l; }, close: async () => { /* set below */ } };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = Buffer.concat(chunks).toString('utf8');
    const send = (code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(typeof v === 'string' ? v : JSON.stringify(v)); };
    if (req.url === '/api/native/eval' && req.method === 'POST') {
      if (opts.debugHooks === false) return send(404, 'not found');
      result.evals++;
      try {
        const fn = new AsyncFunction('window', 'document', 'performance', 'requestAnimationFrame', 'createImageBitmap', 'btoa', 'location', body);
        const out = await fn(win, doc, performance, raf, async () => ({ width: 480, height: 270 }), btoa, { origin: 'http://localhost:mock' });
        return send(200, out === undefined ? 'null' : JSON.stringify(out));
      } catch (e) { return send(500, String((e as Error).stack || e)); }
    }
    if (req.url === '/api/modes/reload' && req.method === 'POST') { result.reloads++; return send(200, { ok: true }); }
    if (req.url === '/api/modes/status') return send(200, statusBody());
    if (req.url === '/api/modes') return send(200, { modes: statusBody().modes });
    return send(404, 'not found');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  result.port = (server.address() as { port: number }).port;
  result.url = `http://127.0.0.1:${result.port}`;
  result.close = () => new Promise<void>((r) => { clearInterval(tick); server.close(() => r()); (server as any).closeAllConnections?.(); });
  return result;
}
