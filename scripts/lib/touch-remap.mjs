// Format-correct touches for perfect renders. A Record Set take logs touch in pad coordinates (x, y in 0..1), and the
// replay is resolution independent, so a 9:16 render of a 16:9 take puts the same pad points on a frame that is 3.2x
// narrower per unit x: a signature written in 16:9 would come out squeezed. This rewrites the take's touch messages for
// the render's own aspect (pattern: doc.touches is plain data, perfect.render(doc, { format }) replays whatever it holds):
// every gesture cluster keeps its shape in pixels (dx * W = dx' * W', dy * H = dy' * H'), shrunk uniformly if it would
// be wider than maxFrac of the frame, and signatures / tags keep their side of the frame inside the safe margins.
// Self-contained (no imports, no closures) so render.mjs can ship it into the page with toString().
export function remapTouchesForAspect(touches, fromAspect, toAspect, cfg = {}) {
  const ids = cfg.ids ?? { 7: { gap: 0.6, anchored: true }, 8: { gap: 0.6, anchored: true }, 3: { gap: 0.2 }, 2: { gap: 0.2 } };
  const maxFrac = cfg.maxFrac ?? 0.55, margin = cfg.margin ?? 0.05, pull = cfg.pull ?? 0.55;
  const ratio = fromAspect / toAspect; if (Math.abs(ratio - 1) < 1e-3) return { clusters: 0, ratio };
  const open = {}; const clusters = [];
  for (const t of touches) {
    for (const p of t.m?.p ?? []) {
      const rule = ids[p[0]]; if (!rule) continue;
      let c = open[p[0]]; if (!c || t.t - c.last > rule.gap) { c = open[p[0]] = { id: p[0], rule, pts: [], last: t.t }; clusters.push(c); }
      c.last = t.t; c.pts.push(p);
    }
  }
  for (const c of clusters) {
    const xs = c.pts.map((p) => p[1]), ys = c.pts.map((p) => p[2]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), cx = (x0 + x1) / 2, cy0 = (Math.min(...ys) + Math.max(...ys)) / 2;
    const cy = c.rule.anchored && cfg.anchorY != null ? cfg.anchorY : cy0;   // e.g. up out of the car's lane in the tall frame
    const k = Math.min(1, (c.rule.anchored ? maxFrac : 0.9) / Math.max(1e-6, (x1 - x0) * ratio));
    const half = ((x1 - x0) * ratio * k) / 2;
    let nx = c.rule.anchored ? 0.5 + (cx - 0.5) * pull : cx;
    nx = Math.min(1 - margin - half, Math.max(margin + half, nx));
    for (const p of c.pts) {
      p[1] = Math.min(1, Math.max(0, nx + (p[1] - cx) * ratio * k));
      p[2] = Math.min(1, Math.max(0, cy + (p[2] - cy0) * k));
    }
  }
  return { clusters: clusters.length, ratio };
}
