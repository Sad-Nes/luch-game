/* Луч — light tracing off the main thread, so touches never wait for the physics.
   Several of these run at once: each traces its own share of the rays (opt.part), the page adds the shares up.
   The picture is traced at the chosen quality; wins are always judged at normal quality (q = 1) by worker 0,
   so a level behaves the same on every setting (the picture merges overlapping strips; the judge never does). */
importScripts('engine.js');
const O = self.Optics;
let level = null, levelId = -1;
onmessage = e => {
  const m = e.data;
  if (m.level) { level = m.level; levelId = m.levelId; }
  if (!level || m.levelId !== levelId) return;
  const t0 = performance.now();
  const r = O.evaluate(level, m.items, { q: m.q, merge: true, part: m.part });
  const tv = performance.now() - t0;
  let st = null, win = null, parts = null;
  if (m.judge) { const j = O.evaluate(level, m.items, { q: 1 }); st = j.status; win = j.win; parts = j.parts; }
  const sb = r.sb.slice(0, r.ns * O.SEG), gb = r.gb.slice(0, r.ng * O.GLW);   // only the used part travels back
  postMessage({ seq: m.seq, k: m.part ? m.part[0] : 0, levelId, sb, gb, ns: r.ns, ng: r.ng, status: st, win, parts, pflow: r.pflow, rays: r.rays, ms: tv, msAll: performance.now() - t0 }, [sb.buffer, gb.buffer]);
};
