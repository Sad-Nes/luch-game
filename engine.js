/* Луч — 2D spectral light tracer.
   Every source emits a bundle of rays, each with its own wavelength (420–680 nm).
   Glass: Snell refraction with Cauchy dispersion n(λ) = A + B/λ², exact Fresnel split into reflected
   and refracted rays, total internal reflection. Lenses are real thick bodies bounded by two circular arcs.
   Mirrors are slightly rough: each bounce scatters the ray by a small angle, so the beam opens up.
   Air dims the light a little with distance. Targets measure the real power that reaches them.
   Works in the browser (window.Optics) and in Node (module.exports). */
(function (root) {
  const W = 600, H = 800;
  // two glasses, as in real optics: lenses of crown glass (low dispersion), prisms of dense flint (high dispersion,
  // made stronger than any real glass so the colours separate on a phone screen)
  const GLASS = { crown: [1.5, .012], flint: [1.5, .06], water: [1.325, .0032] };
  const nGlass = (lam, kind = 'crown') => GLASS[kind][0] + GLASS[kind][1] / ((lam / 1000) ** 2);
  const MIRROR_R = 0.9, MIRROR_ROUGH = 0.04;       // reflectance and scatter (radians, sigma) per bounce
  const AIR = 6000;                                  // extinction length, field units
  const SPEC = 36, LAT = 9, BEAM = 7;               // wavelengths × lateral rays per source, beam half-width
  const LAM0 = 420, LAM1 = 680;
  const MIN_W = 0.00004, MAX_SEGS = 14000, MAX_DEPTH = 28;
  const BANDS = { b: [400, 490], g: [490, 575], r: [575, 700] };
  const band = l => l < 490 ? 'b' : l < 575 ? 'g' : 'r';

  /* ---------- colour: CIE 1931 (Wyman et al. fit) -> linear sRGB ---------- */
  const g3 = (x, m, s1, s2) => { const t = (x - m) / (x < m ? s1 : s2); return Math.exp(-.5 * t * t); };
  function lamRGB(l) {
    const X = 1.056 * g3(l, 599.8, 37.9, 31.0) + .362 * g3(l, 442.0, 16.0, 26.7) - .065 * g3(l, 501.1, 20.4, 26.2);
    const Y = .821 * g3(l, 568.8, 46.9, 40.5) + .286 * g3(l, 530.9, 16.3, 31.1);
    const Z = 1.217 * g3(l, 437.0, 11.8, 36.0) + .681 * g3(l, 459.0, 26.0, 13.8);
    return [Math.max(0, 3.2406 * X - 1.5372 * Y - .4986 * Z), Math.max(0, -.9689 * X + 1.8758 * Y + .0415 * Z), Math.max(0, .0557 * X - .2040 * Y + 1.0570 * Z)];
  }
  // white spectra with n wavelengths (n = 36 is the normal quality; more = smoother colours, more rays)
  const SPECS = {};
  function whiteSpec(n) {
    if (SPECS[n]) return SPECS[n];
    const L_ = [], C_ = [], sum = [0, 0, 0];
    for (let i = 0; i < n; i++) { const l = LAM0 + (i + .5) * (LAM1 - LAM0) / n; L_.push(l); const c = lamRGB(l); C_.push(c); c.forEach((v, k) => sum[k] += v); }
    C_.forEach(c => { for (let k = 0; k < 3; k++) c[k] *= n / sum[k]; });   // the full spectrum sums to neutral white
    return SPECS[n] = L_.map((l, i) => ({ l, rgb: C_[i] }));
  }
  const LAMS = whiteSpec(SPEC).map(s => s.l), RGBS = whiteSpec(SPEC).map(s => s.rgb);
  // quality levels: wavelengths × lateral rays per beam (1 = what the levels are tuned and checked with)
  const QUALITY = { .5: [24, 6], 1: [36, 9], 2: [48, 14], 4: [72, 18], 8: [96, 28], 10: [108, 30], 15: [135, 36], 20: [150, 43] };
  const SRC_BAND = { w: [LAM0, LAM1], r: [610, 680], g: [505, 560], b: [430, 475] };
  function srcSpectrum(c, nw = SPEC) {
    if (c === 'w' || !c) return whiteSpec(nw);
    const [a, b] = SRC_BAND[c], out = [], n = Math.max(4, Math.round(nw / 3));
    for (let i = 0; i < n; i++) { const l = a + (i + .5) * (b - a) / n; out.push({ l, rgb: lamRGB(l) }); }
    const s = [0, 0, 0]; out.forEach(o => o.rgb.forEach((v, k) => s[k] += v));
    const m = Math.max(...s); out.forEach(o => o.rgb = o.rgb.map(v => v * n / m * 1.6));
    return out;
  }

  /* ---------- deterministic noise (no flicker while dragging) ---------- */
  function hash(a, b) { let h = (a * 374761393 + b * 668265263) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16; return (h >>> 0) / 4294967296; }
  function gauss(a, b) { const u = Math.max(1e-7, hash(a, b)), v = hash(b + 911, a + 77); return Math.sqrt(-2 * Math.log(u)) * Math.cos(6.2831853 * v); }

  /* ---------- geometry ---------- */
  const rad = d => d * Math.PI / 180;
  function local(o, x, y) { const c = Math.cos(rad(o.a)), s = Math.sin(rad(o.a)); return [o.x + x * c - y * s, o.y + x * s + y * c]; }
  function circle3(p, q, r) {
    const ax = p[0], ay = p[1], bx = q[0], by = q[1], cx = r[0], cy = r[1];
    const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
    const ux = ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / d;
    const uy = ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / d;
    return [ux, uy, Math.hypot(ax - ux, ay - uy)];
  }
  const LENS = { half: 45, cx: { e: 2, s: 6 }, cc: { e: 13, s: -11 } };   // aperture half-length, edge half-thickness, sagitta
  function lensShape(o) {   // closed outline (for drawing) + surfaces (for tracing)
    const { e, s } = LENS[o.t], h = LENS.half;
    const A = local(o, -h, -e), B = local(o, h, -e), M1 = local(o, 0, -e - s), C = local(o, h, e), D = local(o, -h, e), M2 = local(o, 0, e + s);
    return { A, B, C, D, M1, M2, arcs: [[A, B, M1], [C, D, M2]] };
  }
  function prismPts(o) {
    const r = (o.size || 92) / Math.sqrt(3);
    return [0, 120, 240].map(k => { const a = rad(o.a - 90 + k); return [o.x + r * Math.cos(a), o.y + r * Math.sin(a)]; });
  }
  // right-angle prism: legs of 90, right angle at local (-30, 30); the centroid is the item's centre
  const RPRISM = [[-30, 30], [60, 30], [-30, -60]];
  function polyPts(o) {   // outline of any glass body with straight faces
    if (o.t === 'prism') return prismPts(o);
    if (o.t === 'rprism') return RPRISM.map(([x, y]) => local(o, x, y));
    if (o.t === 'water') return o.pts;
    return null;
  }
  function inPoly(P, x, y) { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) if ((P[i][1] > y) !== (P[j][1] > y) && x < (P[j][0] - P[i][0]) * (y - P[i][1]) / (P[j][1] - P[i][1]) + P[i][0]) c = !c; return c; }
  const isFilter = t => t === 'fr' || t === 'fg' || t === 'fb';
  const ITEM_LEN = { scr: 70, frost: 70, fr: 70, fg: 70, fb: 70, split: 90, pa: 80, pb: 80, qa: 80, qb: 80 };
  // portals come in pairs: what enters one leaves the other at the same point along it
  const PAIR = { pa: 'pb', pb: 'pa', qa: 'qb', qb: 'qa' };
  const isPortal = t => !!PAIR[t];
  const GATHER_R = 22, BALL_R = 24, SPH_R = 26;   // opaque ball; glass sphere (a ball lens of flint glass)
  const GATHER_R_ = GATHER_R;   // gatherer: a round body that takes in light from any side and sends it out as one narrow beam
  const POL_R = 24;   // a polarizer is a round sheet; light crossing it keeps only the part along its axis (Malus: cos²)
  function segOf(o) { const h = (o.len || ITEM_LEN[o.t] || 90) / 2; return [...local(o, -h, 0), ...local(o, h, 0)]; }
  function build(level, items) {
    const S = [];
    const seg = (x1, y1, x2, y2, kind, obj) => S.push({ k: 's', x1, y1, x2, y2, kind, obj });
    const arc = (A, B, M, kind, obj) => { const [cx, cy, R] = circle3(A, B, M); S.push({ k: 'a', A, B, M, cx, cy, R, side: Math.sign((B[0] - A[0]) * (M[1] - A[1]) - (B[1] - A[1]) * (M[0] - A[0])), kind, obj }); };
    seg(0, 0, W, 0, 'wall'); seg(W, 0, W, H, 'wall'); seg(W, H, 0, H, 'wall'); seg(0, H, 0, 0, 'wall');
    for (const w of level.walls || []) seg(w[0], w[1], w[2], w[3], 'wall');
    // a receiver (solid target) is a round body: light stops in it and counts only if it comes in through its open side
    for (const T of level.targets || []) if (T.solid && !T.strip) S.push({ k: 'a', cx: T.x, cy: T.y, R: T.r || 24, A: [0, 0], B: [0, 0], side: 0, kind: 'recv', obj: null });
    for (const o of [...(level.fixed || []), ...items]) {
      if (o.t === 'prism' || o.t === 'rprism' || o.t === 'water') { const p = polyPts(o); for (let i = 0; i < p.length; i++) seg(...p[i], ...p[(i + 1) % p.length], 'glass', o); }
      else if (o.t === 'cx' || o.t === 'cc') {
        const L = lensShape(o);
        arc(L.A, L.B, L.M1, 'glass', o); arc(L.C, L.D, L.M2, 'glass', o);
        seg(...L.B, ...L.C, 'glass', o); seg(...L.D, ...L.A, 'glass', o);
      }
      else if (o.t === 'block') { const h = (o.len || 60) / 2; seg(o.x - h, o.y - h, o.x + h, o.y - h, 'wall'); seg(o.x + h, o.y - h, o.x + h, o.y + h, 'wall'); seg(o.x + h, o.y + h, o.x - h, o.y + h, 'wall'); seg(o.x - h, o.y + h, o.x - h, o.y - h, 'wall'); }
      else if (o.t === 'ball') S.push({ k: 'a', cx: o.x, cy: o.y, R: BALL_R, A: [0, 0], B: [0, 0], side: 0, kind: 'wall', obj: o });
      else if (o.t === 'sph') S.push({ k: 'a', cx: o.x, cy: o.y, R: SPH_R, A: [0, 0], B: [0, 0], side: 0, kind: 'glass', obj: o });
      else if (o.t === 'gth') S.push({ k: 'a', cx: o.x, cy: o.y, R: GATHER_R, A: [0, 0], B: [0, 0], side: 0, kind: 'gather', obj: o });
      else if (o.t === 'pol') S.push({ k: 'a', cx: o.x, cy: o.y, R: POL_R, A: [0, 0], B: [0, 0], side: 0, kind: 'pol', obj: o });   // full circle
      else if (o.t === 'scr') seg(...segOf(o), 'wall', o);   // a screen: a short opaque wall the player places, it simply stops light
      else seg(...segOf(o), isFilter(o.t) ? 'filter' : o.t === 'split' ? 'split' : isPortal(o.t) ? 'portal' : o.t === 'frost' ? 'frost' : 'mirror', o);
    }
    return S;
  }
  // nearest hit: returns {t, nx, ny} with the normal facing the incoming ray
  function hitSeg(px, py, dx, dy, s) {
    const ex = s.x2 - s.x1, ey = s.y2 - s.y1, den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-12) return null;
    const t = ((s.x1 - px) * ey - (s.y1 - py) * ex) / den, u = ((s.x1 - px) * dy - (s.y1 - py) * dx) / den;
    if (t <= 1e-4 || u < 0 || u > 1) return null;
    const L = Math.hypot(ex, ey); let nx = -ey / L, ny = ex / L;
    if (nx * dx + ny * dy > 0) { nx = -nx; ny = -ny; }
    return { t, nx, ny };
  }
  function hitArc(px, py, dx, dy, s) {
    const ox = px - s.cx, oy = py - s.cy, b = ox * dx + oy * dy, c = ox * ox + oy * oy - s.R * s.R, D = b * b - c;
    if (D < 0) return null;
    const sq = Math.sqrt(D);
    for (const t of [-b - sq, -b + sq]) {
      if (t <= 1e-4) continue;
      const x = px + dx * t, y = py + dy * t;
      const sd = Math.sign((s.B[0] - s.A[0]) * (y - s.A[1]) - (s.B[1] - s.A[1]) * (x - s.A[0]));
      if (sd !== s.side) continue;
      let nx = (x - s.cx) / s.R, ny = (y - s.cy) / s.R;
      if (nx * dx + ny * dy > 0) { nx = -nx; ny = -ny; }
      return { t, nx, ny };
    }
    return null;
  }

  /* ---------- tracer ----------
     Performance notes (same physics, bit-for-bit, checked against a recorded reference):
     · the scene is compiled once into flat numeric tables: no objects are created per hit;
     · walls and fixed items are compiled once per level and reused on every call;
     · each movable item has a bounding circle: a ray that misses it, or reaches it only after
       an already found nearer hit, skips its surfaces;
     · pending rays live in a typed-array stack (same LIFO order as before);
     · results are written to flat Float64Arrays (14 numbers per segment, 7 per glow);
       res.segs / res.glows still give plain objects on request, for tools. */
  const SEG = 14, GLW = 7;
  const KIND = { wall: 0, mirror: 1, glass: 2, filter: 3, split: 4, portal: 5, pol: 6, frost: 7, gather: 8, recv: 9 };
  function compile(list, objs) {   // list: surfaces from build(); returns flat tables
    const n = list.length, F = new Float64Array(n * 12), I = new Int32Array(n * 3);   // I: [isArc, kind, object index]
    list.forEach((s, i) => {
      const o = i * 12;
      I[i * 3] = s.k === 'a' ? 1 : 0; I[i * 3 + 1] = KIND[s.kind]; I[i * 3 + 2] = s.obj ? objs.indexOf(s.obj) : -1;
      if (s.k === 's') {
        const ex = s.x2 - s.x1, ey = s.y2 - s.y1, L = Math.hypot(ex, ey);
        F[o] = s.x1; F[o + 1] = s.y1; F[o + 2] = ex; F[o + 3] = ey; F[o + 4] = -ey / L; F[o + 5] = ex / L;
        if (s.obj && s.obj.t === 'water' && s.obj.rip) { F[o + 8] = s.obj.rip; F[o + 9] = L; }   // rippled water surface: amplitude (rad), length
      } else {
        F[o] = s.cx; F[o + 1] = s.cy; F[o + 2] = s.R; F[o + 3] = s.A[0]; F[o + 4] = s.A[1];
        F[o + 5] = s.B[0] - s.A[0]; F[o + 6] = s.B[1] - s.A[1]; F[o + 7] = s.side;
      }
    });
    return { n, F, I };
  }
  // distance from a point to the body of a movable item (0 inside it): darkness sensors use it to keep items off them
  function itemDist(o, x, y) {
    const R = { ball: BALL_R, sph: SPH_R, gth: GATHER_R, pol: POL_R }[o.t];
    if (R) return Math.max(0, Math.hypot(x - o.x, y - o.y) - R);
    const segD = (ax, ay, bx, by) => { const vx = bx - ax, vy = by - ay, u = Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy))); return Math.hypot(x - ax - u * vx, y - ay - u * vy); };
    if (o.t === 'prism' || o.t === 'rprism') { const P = polyPts(o); if (inPoly(P, x, y)) return 0; let m = 1e9; for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; m = Math.min(m, segD(a[0], a[1], b[0], b[1])); } return m; }
    const h = o.t === 'cx' || o.t === 'cc' ? LENS.half : (o.len || ITEM_LEN[o.t] || 90) / 2, th = o.t === 'cx' || o.t === 'cc' ? 8 : isPortal(o.t) ? 9 : 5;
    const [ax, ay] = local(o, -h, 0), [bx, by] = local(o, h, 0);
    return Math.max(0, segD(ax, ay, bx, by) - th);
  }
  // true if the item stands on a darkness sensor
  // points around an item's body (and its centre): two items overlap if any point of one lies in the other
  function outline(o) {
    const R = { ball: BALL_R, sph: SPH_R, gth: GATHER_R, pol: POL_R }[o.t], P = [[o.x, o.y]];
    if (R) { for (let k = 0; k < 16; k++) P.push([o.x + Math.cos(k * Math.PI / 8) * R, o.y + Math.sin(k * Math.PI / 8) * R]); return P; }
    if (o.t === 'prism' || o.t === 'rprism') { const Q = polyPts(o); Q.forEach((a, i) => { const b = Q[(i + 1) % Q.length]; for (let u = 0; u < 1; u += .25) P.push([a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u]); }); return P; }
    const h = o.t === 'cx' || o.t === 'cc' ? LENS.half : (o.len || ITEM_LEN[o.t] || 90) / 2;
    for (let u = -h; u <= h + .1; u += h / 4) P.push(local(o, u, 0));
    return P;
  }
  const overlap = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) < 140 && (outline(a).some(p => itemDist(b, p[0], p[1]) < 1.5) || outline(b).some(p => itemDist(a, p[0], p[1]) < 1.5));
  // items may not stand on a darkness sensor, nor on a light source (covering a lamp to switch it off is not a move)
  const SRC_R = 16;
  const darkBar = T => { const [x1, y1, x2, y2] = T.strip, n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 10)), P = [];
    for (let k = 0; k <= n; k++) P.push({ x: x1 + (x2 - x1) * k / n, y: y1 + (y2 - y1) * k / n, r: 11 }); return P; };
  const blockers = level => [...(level.targets || []).filter(T => T.c === 'x' && !T.strip).map(T => ({ x: T.x, y: T.y, r: (T.r || 24) + 2 })),
    ...(level.targets || []).filter(T => T.c === 'x' && T.strip).flatMap(darkBar), ...(level.sources || []).map(s => ({ x: s.x, y: s.y, r: SRC_R }))];
  const onSensor = (level, o) => blockers(level).some(b => itemDist(o, b.x, b.y) < b.r);
  function bounds(o) {   // circle around everything an item can be hit on (+2 units of margin)
    const pts = [];
    if (o.t === 'prism' || o.t === 'rprism' || o.t === 'water') pts.push(...polyPts(o));
    else if (o.t === 'cx' || o.t === 'cc') { const L = lensShape(o); pts.push(L.A, L.B, L.C, L.D, L.M1, L.M2); }
    else if (o.t === 'block') { const h = (o.len || 60) / 2; pts.push([o.x - h, o.y - h], [o.x + h, o.y + h]); }
    else if (o.t === 'pol') pts.push([o.x + POL_R, o.y]);
    else if (o.t === 'gth') pts.push([o.x + GATHER_R, o.y]);
    else if (o.t === 'ball') pts.push([o.x + BALL_R, o.y]);
    else if (o.t === 'sph') pts.push([o.x + SPH_R, o.y]);
    else { const s = segOf(o); pts.push([s[0], s[1]], [s[2], s[3]]); }
    let r = 0; for (const p of pts) r = Math.max(r, Math.hypot(p[0] - o.x, p[1] - o.y));
    return r + 2;
  }
  const staticCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  function scene(level, items) {
    let st = staticCache && staticCache.get(level);
    if (!st) {   // boundary, walls and fixed items never move: compile them once
      const fixed = level.fixed || [], list = build({ walls: level.walls, fixed, targets: level.targets }, []);
      st = { tab: compile(list, fixed), objs: fixed, b: fixed.map(o => [o.x, o.y, bounds(o)]) };
      if (staticCache) staticCache.set(level, st);
    }
    const S = build({}, items).slice(4);   // the movable items only (build() always adds the 4 border walls first)
    const all = [...st.objs, ...items];
    return { st, dyn: compile(S, items), items, rip: all.map(o => o.t === 'water' ? o.rip || 0 : 0) };
  }
  // growable typed stack of rays: x y dx dy l w h k d id  (+ colour and medium kept in plain arrays)
  const RF = 10;
  const MT_N = 1 << 18, MT = new Int32Array(MT_N), GT = new Int32Array(MT_N);   // hash tables for merging strips / glows
  let RQ = new Float64Array(RF * 2048), RQc = new Array(2048), RQm = new Array(2048), RQp = new Float64Array(2048), RQcap = 2048;
  function growQ() {
    const n = new Float64Array(RQ.length * 2); n.set(RQ); RQ = n; RQcap *= 2; RQc.length = RQcap; RQm.length = RQcap;
    const p = new Float64Array(RQcap); p.set(RQp); RQp = p;
  }
  function trace(level, items, opt = {}) {
    const sc = scene(level, items), A = sc.st.tab, B = sc.dyn;
    const nT = (level.targets || []).length, TG = level.targets || [];
    const tgv = new Float64Array(nT * 8);   // P r g b B Br Bg Bb
    let sb = new Float64Array(SEG * 1024), gb = new Float64Array(GLW * 1024), ns = 0, ng = 0;
    const merge = !!opt.merge; if (merge) { MT.fill(-1); GT.fill(-1); }
    // opt.part = [k, n]: trace only every n-th ray bundle, starting at k (for parallel workers);
    // the n parts together are exactly the full trace, because every ray keeps its own id and weight
    const PK = opt.part ? opt.part[0] : 0, PN = opt.part ? opt.part[1] : 1;
    const pushSeg = (a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, c) => {
      if (merge && ns < MT_N / 2) {   // same strip already drawn (same path, width, medium)? add the light to it
        const q0 = Math.round(a0 * 8), q1 = Math.round(a1 * 8), q2 = Math.round(a2 * 8), q3 = Math.round(a3 * 8);
        let h = (Math.imul(q0, 73856093) ^ Math.imul(q1, 19349663) ^ Math.imul(q2, 83492791) ^ Math.imul(q3, 50331653)) & (MT_N - 1);
        while (MT[h] !== -1) {
          const o = MT[h] * SEG;
          if (Math.round(sb[o] * 8) === q0 && Math.round(sb[o + 1] * 8) === q1 && Math.round(sb[o + 2] * 8) === q2 && Math.round(sb[o + 3] * 8) === q3 &&
              Math.abs(sb[o + 4] - a4) < .05 && Math.abs(sb[o + 5] - a5) < .05 && sb[o + 10] === a10 && Math.abs(sb[o + 6] - a6) < .5) {
            const W0 = sb[o + 7], W1 = W0 + a7;
            if (W1 > 0) { sb[o + 11] = (sb[o + 11] * W0 + c[0] * a7) / W1; sb[o + 12] = (sb[o + 12] * W0 + c[1] * a7) / W1; sb[o + 13] = (sb[o + 13] * W0 + c[2] * a7) / W1; }
            sb[o + 7] = W1; sb[o + 8] += a8; return;
          }
          h = (h + 1) & (MT_N - 1);
        }
        MT[h] = ns;
      }
      if ((ns + 1) * SEG > sb.length) { const n = new Float64Array(sb.length * 2); n.set(sb); sb = n; }
      const o = ns++ * SEG;
      sb[o] = a0; sb[o + 1] = a1; sb[o + 2] = a2; sb[o + 3] = a3; sb[o + 4] = a4; sb[o + 5] = a5; sb[o + 6] = a6;
      sb[o + 7] = a7; sb[o + 8] = a8; sb[o + 9] = a9; sb[o + 10] = a10; sb[o + 11] = c[0]; sb[o + 12] = c[1]; sb[o + 13] = c[2];
    };
    const pushGlow = (x, y, w, h, c) => {
      if (merge && ng < MT_N / 2) {   // glows closer than 1.5 units melt into one
        const qx = Math.round(x / 1.5), qy = Math.round(y / 1.5);
        let k = (Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663)) & (MT_N - 1);
        while (GT[k] !== -1) {
          const o = GT[k] * GLW;
          if (Math.round(gb[o] / 1.5) === qx && Math.round(gb[o + 1] / 1.5) === qy) {
            const W0 = gb[o + 2], W1 = W0 + w;
            if (W1 > 0) { gb[o + 4] = (gb[o + 4] * W0 + c[0] * w) / W1; gb[o + 5] = (gb[o + 5] * W0 + c[1] * w) / W1; gb[o + 6] = (gb[o + 6] * W0 + c[2] * w) / W1; }
            gb[o + 2] = W1; gb[o + 3] = Math.max(gb[o + 3], h); return;
          }
          k = (k + 1) & (MT_N - 1);
        }
        GT[k] = ng;
      }
      if ((ng + 1) * GLW > gb.length) { const n = new Float64Array(gb.length * 2); n.set(gb); gb = n; }
      const o = ng++ * GLW; gb[o] = x; gb[o + 1] = y; gb[o + 2] = w; gb[o + 3] = h; gb[o + 4] = c[0]; gb[o + 5] = c[1]; gb[o + 6] = c[2];
    };
    // media: -1 = air; fixed items 0..F-1, movable items F.. (object refs kept for lens/prism type)
    const objs = [...sc.st.objs, ...items], nF = sc.st.objs.length;
    const objT = objs.map(o => o.t), glassKind = objs.map(o => o.t === 'prism' || o.t === 'rprism' || o.t === 'sph' ? 'flint' : o.t === 'water' ? 'water' : 'crown');
    const isWater = objs.map(o => o.t === 'water'), fBand = objs.map(o => ({ fr: 1, fg: 2, fb: 3 })[o.t] || 0);
    const bnd = [...sc.st.b, ...items.map(o => [o.x, o.y, bounds(o)])];
    // portal partners: index of the paired portal, its segment, and the turn between the two
    const pPart = objs.map(o => isPortal(o.t) ? objs.findIndex(q => q.t === PAIR[o.t]) : -1);
    const pSeg = objs.map(o => isPortal(o.t) ? segOf(o) : null);
    const pf = new Float64Array(objs.length * 2);   // light leaving each portal, per side (for the sparks)
    let top = 0;
    const push = (x, y, dx, dy, l, w, h, k, d, id, rgb, inn) => {
      if (top >= RQcap) growQ();
      const o = top * RF; RQ[o] = x; RQ[o + 1] = y; RQ[o + 2] = dx; RQ[o + 3] = dy; RQ[o + 4] = l; RQ[o + 5] = w; RQ[o + 6] = h; RQ[o + 7] = k; RQ[o + 8] = d; RQ[o + 9] = id;
      RQc[top] = rgb; RQm[top] = inn; RQp[top] = curPol; top++;
    };
    let curPol = -1;
    let id = 0;
    const [nW, nL] = QUALITY[opt.q || 1] || QUALITY[1];
    // a source buried inside a solid round body (ball, glass sphere, gatherer) is shut in: it gives no light
    const buried = src => items.some(o => { const R = o.t === 'ball' ? BALL_R : o.t === 'sph' ? SPH_R : o.t === 'gth' ? GATHER_R : 0; return R && Math.hypot(o.x - src.x, o.y - src.y) < R + 4; });
    (level.sources || []).forEach((src, si) => {
      if (buried(src)) return;
      const gb0 = (si + 1) * 100000;   // ray-bundle ids: shared by all wavelengths of one lateral position
      const spec = srcSpectrum(src.c, nW), dx = Math.cos(rad(src.a)), dy = Math.sin(rad(src.a)), kind = src.k || 'beam', pw = src.p || 1;
      if (kind === 'beam' || kind === 'laser') {   // a parallel beam (the laser: three times narrower, same power)
        const BW = kind === 'laser' ? 2.4 : BEAM, lat = kind === 'laser' ? Math.max(3, Math.round(nL / 2)) : nL, w = pw / (spec.length * lat);
        const med = objs.findIndex(o => o.t === 'water' && inPoly(o.pts, src.x + dx * 18, src.y + dy * 18));   // a lamp under water starts in water
        spec.forEach(sp => {
          for (let j = 0; j < lat; j++) {
            ++id; if (PN > 1 && j % PN !== PK) continue; const rid = merge ? gb0 + j : id, off = ((j + .5 + (hash(rid, 3) - .5) * .9) / lat - .5) * 2 * BW, a = gauss(rid, 5) * (kind === 'laser' ? .0004 : .0015);
            const ddx = dx * Math.cos(a) - dy * Math.sin(a), ddy = dx * Math.sin(a) + dy * Math.cos(a);
            push(src.x + dx * 18 - dy * off, src.y + dy * 18 + dx * off, ddx, ddy, sp.l, w, BW / lat * .9, kind === 'laser' ? .0006 : .0025, 0, rid, sp.rgb, med);
          }
        });
      } else {   // torch: a cone of light (half-angle src.cone, default 18°); lamp: all around
        const lamp = kind === 'lamp', span = lamp ? Math.PI : rad(src.cone || 18), lat = lamp ? nL * 8 : nL * 3, w = pw / (spec.length * lat);
        const step = 2 * span / lat, r0 = lamp ? 12 : 16;
        spec.forEach(sp => {
          for (let j = 0; j < lat; j++) {
            ++id; if (PN > 1 && j % PN !== PK) continue; const rid = merge ? gb0 + j : id, a = rad(src.a) + ((j + .5 + (hash(rid, 3) - .5) * .9) / lat - .5) * 2 * span, ddx = Math.cos(a), ddy = Math.sin(a);
            const ox = src.x + ddx * r0, oy = src.y + ddy * r0;
            const med = objs.findIndex(o => o.t === 'water' && inPoly(o.pts, ox, oy));
            push(ox, oy, ddx, ddy, sp.l, w, .6, step * .55, 0, rid, sp.rgb, med);   // each ray stands for a slice of the cone: it widens with distance
          }
        });
      }
    });
    // weaker rays are dropped below a threshold relative to how finely the light was split (unchanged for normal beams)
    const split = Math.max(...(level.sources || []).map(s => ({ lamp: 8, torch: 3, laser: .5 })[s.k] || 1), 1) * (nW * nL) / (SPEC * LAT);
    const minW = MIN_W / Math.max(1, split);
    const maxSegs = MAX_SEGS * Math.max(1, (nW * nL) / (SPEC * LAT)) * ((level.sources || []).some(s => s.k === 'lamp') ? 3 : 1) / PN * (PN > 1 ? 1.5 : 1);
    // reverse the initial rays so the stack pops them in the same order as the old array-based queue
    for (let i = 0, j = top - 1; i < j; i++, j--) {
      for (let f = 0; f < RF; f++) { const t = RQ[i * RF + f]; RQ[i * RF + f] = RQ[j * RF + f]; RQ[j * RF + f] = t; }
      let t = RQc[i]; RQc[i] = RQc[j]; RQc[j] = t; t = RQm[i]; RQm[i] = RQm[j]; RQm[j] = t; t = RQp[i]; RQp[i] = RQp[j]; RQp[j] = t;
    }
    for (let i = 0, j = top - 1; i < j; i++, j--) {   // undo: the old code pushed in order and popped from the end
      for (let f = 0; f < RF; f++) { const t = RQ[i * RF + f]; RQ[i * RF + f] = RQ[j * RF + f]; RQ[j * RF + f] = t; }
      let t = RQc[i]; RQc[i] = RQc[j]; RQc[j] = t; t = RQm[i]; RQm[i] = RQm[j]; RQm[j] = t; t = RQp[i]; RQp[i] = RQp[j]; RQp[j] = t;
    }
    let bt, bnx, bny, bKind, bObj, bU;
    // test one surface table (tab) against the ray, updating the best hit; base = object-index offset
    function testTab(tab, base, px, py, dx, dy, inn, useB) {
      const F = tab.F, I = tab.I;
      let skipObj = -2;
      for (let i = 0; i < tab.n; i++) {
        const oi = I[i * 3 + 2], obj = oi < 0 ? -1 : oi + base;
        if (inn >= 0 && obj !== inn && I[i * 3 + 1] !== 9) continue;   // inside a body only its own surfaces count (and receivers, which may stand under water)
        if (useB && obj >= 0 && inn < 0) {   // bounding-circle reject (decided once per object)
          if (obj === skipObj) continue;
          const b = bnd[obj], ox = b[0] - px, oy = b[1] - py, pr = ox * dx + oy * dy, d2 = ox * ox + oy * oy - pr * pr, r2 = b[2] * b[2];
          if (d2 > r2) { skipObj = obj; continue; }
          const hw = Math.sqrt(r2 - d2);
          if (pr + hw <= 1e-4 || (bt !== Infinity && pr - hw > bt)) { skipObj = obj; continue; }
        }
        const o = i * 12;
        if (I[i * 3] === 0) {   // segment
          const x1 = F[o], y1 = F[o + 1], ex = F[o + 2], ey = F[o + 3], den = dx * ey - dy * ex;
          if (Math.abs(den) < 1e-12) continue;
          const t = ((x1 - px) * ey - (y1 - py) * ex) / den, u = ((x1 - px) * dy - (y1 - py) * dx) / den;
          if (t <= 1e-4 || u < 0 || u > 1) continue;
          if (t < bt) {
            let nx = F[o + 4], ny = F[o + 5];
            if (F[o + 8]) {   // waves on water: the surface normal swings with position along the surface
              const a = F[o + 8] * (Math.sin(u * F[o + 9] * .31) + .55 * Math.sin(u * F[o + 9] * .77 + 1.7)), c = Math.cos(a), sn = Math.sin(a);
              const qx = nx * c - ny * sn; ny = nx * sn + ny * c; nx = qx;
            }
            if (nx * dx + ny * dy > 0) { nx = -nx; ny = -ny; } bt = t; bnx = nx; bny = ny; bKind = I[i * 3 + 1]; bObj = obj; bU = u;
          }
        } else {                // circular arc
          const cx = F[o], cy = F[o + 1], R = F[o + 2], ox = px - cx, oy = py - cy, b = ox * dx + oy * dy, c = ox * ox + oy * oy - R * R, D = b * b - c;
          if (D < 0) continue;
          const sq = Math.sqrt(D);
          for (let q = 0; q < 2; q++) {
            const t = q === 0 ? -b - sq : -b + sq;
            if (t <= 1e-4) continue;
            const x = px + dx * t, y = py + dy * t;
            if (F[o + 7] !== 0) { const sd = Math.sign(F[o + 5] * (y - F[o + 4]) - F[o + 6] * (x - F[o + 3])); if (sd !== F[o + 7]) continue; }
            if (t < bt) { let nx = (x - cx) / R, ny = (y - cy) / R; if (nx * dx + ny * dy > 0) { nx = -nx; ny = -ny; } bt = t; bnx = nx; bny = ny; bKind = I[i * 3 + 1]; bObj = obj; }
            break;
          }
        }
      }
    }
    while (top > 0) {
      top--;
      const o = top * RF;
      const rx = RQ[o], ry = RQ[o + 1], rdx = RQ[o + 2], rdy = RQ[o + 3], rl = RQ[o + 4], rw = RQ[o + 5], rh = RQ[o + 6], rk = RQ[o + 7], rd = RQ[o + 8], rid = RQ[o + 9];
      const rgb = RQc[top], inn = RQm[top]; curPol = RQp[top];
      if (ns > maxSegs || rd > MAX_DEPTH || rw < minW) continue;
      bt = Infinity; bObj = -1;
      if (inn < 0) testTab(A, 0, rx, ry, rdx, rdy, inn, true);
      else if (inn < nF) testTab(A, 0, rx, ry, rdx, rdy, inn, false);
      testTab(B, nF, rx, ry, rdx, rdy, inn, true);
      if (bt === Infinity) continue;
      const t = bt, hx = rx + rdx * t, hy = ry + rdy * t;
      const bd0 = rl < 490 ? 3 : rl < 575 ? 2 : 1;
      // water absorbs red light much faster than blue (that is why deep water looks blue-green)
      const att = inn < 0 ? Math.exp(-t / AIR) : isWater[inn] ? Math.exp(-t / (bd0 === 1 ? 1100 : bd0 === 2 ? 2600 : 3600)) : Math.exp(-t / 4000);
      const h2 = Math.min(16, Math.max(.35, Math.abs(rh + rk * t * 1))), w2 = rw * att;
      const tf = rk < 0 && -rh / rk < t ? -rh / rk : 0;
      pushSeg(rx, ry, hx, hy, rh, h2, tf, rw, w2, rl, inn >= 0 ? 1 : 0, rgb);
      if ((inn < 0 || isWater[inn]) && nT) {   // power reaching the targets (through air or water, not inside solid glass)
        const vx = hx - rx, vy = hy - ry, l2 = vx * vx + vy * vy, bd = rl < 490 ? 3 : rl < 575 ? 2 : 1;   // r=1 g=2 b=3
        for (let i = 0; i < nT; i++) {
          const T = TG[i]; if (T.solid) continue;   // a receiver counts only what enters it (below)
          const u = ((T.x - rx) * vx + (T.y - ry) * vy) / l2; if (u < 0 || u > 1) continue;
          const ex_ = T.x - rx - u * vx, ey_ = T.y - ry - u * vy, dd = Math.sqrt(ex_ * ex_ + ey_ * ey_), hh = Math.min(16, Math.max(.35, Math.abs(rh + rk * t * u))), R = T.r || 24;
          const p = rw * Math.max(0, Math.min(1, (R - dd + hh) / (2 * hh))), pb = rw * Math.max(0, Math.min(1, (R * 3.5 - dd + hh) / (2 * hh)));
          const q = i * 8; tgv[q] += p; tgv[q + bd] += p; tgv[q + 4] += pb; tgv[q + 4 + bd] += pb;
        }
      }
      const nx = bnx, ny = bny, dn = rdx * nx + rdy * ny;   // dn < 0
      if (bKind === 0) { pushGlow(hx, hy, w2, h2, rgb); continue; }
      if (bKind === 6) {   // polarizer: crosses the round sheet; keeps cos² of the angle to its axis (half of unpolarized light)
        const ob = objs[bObj], ax = ((ob.a % 180) + 180) % 180, cx0 = hx - ob.x, cy0 = hy - ob.y;
        const along = -2 * (cx0 * rdx + cy0 * rdy);   // chord length through the circle
        if (along <= .01) { push(hx + rdx * .05, hy + rdy * .05, rdx, rdy, rl, w2, h2, rk, rd + 1, rid, rgb, inn); continue; }   // leaving: no second pass
        const tr = curPol < 0 ? .5 : Math.cos(rad(curPol - ax)) ** 2;
        curPol = ax; pushGlow(hx, hy, w2 * (1 - tr) * .15, h2, rgb);
        push(hx + rdx * (along + .05), hy + rdy * (along + .05), rdx, rdy, rl, w2 * tr * .94, h2, rk, rd + 1, rid, rgb, inn);
        continue;
      }
      if (bKind === 9) {   // receiver: the light stops here; it counts if it came in through the open side
        for (let i = 0; i < nT; i++) {
          const T = TG[i]; if (!T.solid) continue;
          const ox = hx - T.x, oy = hy - T.y; if (Math.abs(Math.hypot(ox, oy) - (T.r || 24)) > .5) continue;
          let d = Math.atan2(oy, ox) * 180 / Math.PI - (T.oa || 0); d = ((d % 360) + 540) % 360 - 180;
          // a slit (opening ≤ 10°) is a short tunnel: only light running almost straight into it (±12°) gets through
          let ok = Math.abs(d) <= (T.open || 180);
          if (ok && (T.open || 180) <= 10) { const oa = rad(T.oa || 0); ok = -(rdx * Math.cos(oa) + rdy * Math.sin(oa)) >= Math.cos(rad(12)); }
          if (ok) { const q = i * 8; tgv[q] += w2; tgv[q + bd0] += w2; tgv[q + 4] += w2; tgv[q + 4 + bd0] += w2; }
          break;
        }
        pushGlow(hx, hy, w2 * .35, h2, rgb);
        continue;
      }
      if (bKind === 8) {   // gatherer: every ray that hits it, from any side, leaves its exit as part of one parallel beam
        const ob = objs[bObj], ex = Math.cos(rad(ob.a)), ey = Math.sin(rad(ob.a));
        // inside, the light is mixed: each ray leaves at its own place across the 18-unit beam, whatever side it came from
        const off = (hash(rid, rd * 17 + 11) - .5) * 18;
        pushGlow(hx, hy, w2 * .06, h2, rgb);
        push(ob.x + ex * (GATHER_R + 1) - ey * off, ob.y + ey * (GATHER_R + 1) + ex * off, ex, ey, rl, w2 * .9, Math.min(h2, 1.2), .0015, rd + 1, rid, rgb, -1);
        continue;
      }
      if (bKind === 7) {   // frosted glass: every ray leaves in a slightly random direction; the beam turns into a soft cloud
        const a = gauss(rid, rd * 13 + 7) * .22, c = Math.cos(a), sn = Math.sin(a);
        push(hx, hy, rdx * c - rdy * sn, rdx * sn + rdy * c, rl, w2 * .86, h2, Math.abs(rk) + .05, rd + 1, rid, rgb, inn);
        pushGlow(hx, hy, w2 * .2, h2, rgb);
        continue;
      }
      if (bKind === 5) {   // portal: leave the partner at the same place along it, turned by the angle between them
        const q = pPart[bObj];
        if (q < 0) { pushGlow(hx, hy, w2 * .4, h2, rgb); continue; }   // a lone portal swallows the light
        const S = pSeg[q], ex = S[0] + (S[2] - S[0]) * bU, ey = S[1] + (S[3] - S[1]) * bU;
        const da = rad(objs[q].a - objs[bObj].a), c = Math.cos(da), sn = Math.sin(da), ndx = rdx * c - rdy * sn, ndy = rdx * sn + rdy * c;
        pushGlow(hx, hy, w2 * .05, h2, rgb);
        const L2 = Math.hypot(S[2] - S[0], S[3] - S[1]), side = (ndx * -(S[3] - S[1]) + ndy * (S[2] - S[0])) / L2 > 0 ? 0 : 1;
        pf[q * 2 + side] += w2;
        push(ex + ndx * .05, ey + ndy * .05, ndx, ndy, rl, w2 * .96, h2, rk, rd + 1, rid, rgb, inn);
        continue;
      }
      if (bKind === 3) {   // colour filter: its own band passes, the rest is absorbed
        if (fBand[bObj] === bd0) push(hx, hy, rdx, rdy, rl, w2 * .86, h2, rk, rd + 1, rid, rgb, inn);
        else pushGlow(hx, hy, w2 * .25, h2, rgb);
        continue;
      }
      if (bKind === 4) {   // half-silvered mirror: half reflects (a little rough), half goes through
        const mx = rdx - 2 * dn * nx, my = rdy - 2 * dn * ny, a = gauss(rid, rd * 7 + 3) * MIRROR_ROUGH * .6, c = Math.cos(a), s = Math.sin(a);
        push(hx, hy, rdx, rdy, rl, w2 * .48, h2, rk, rd + 1, rid, rgb, inn);
        push(hx, hy, mx * c - my * s, mx * s + my * c, rl, w2 * .46, h2, rk + MIRROR_ROUGH * .13, rd + 1, rid, rgb, inn);
        continue;
      }
      if (bKind === 1) {
        let mx = rdx - 2 * dn * nx, my = rdy - 2 * dn * ny;
        const a = gauss(rid, rd * 7 + 1) * MIRROR_ROUGH, c = Math.cos(a), s = Math.sin(a);
        const m2x = mx * c - my * s, m2y = mx * s + my * c;
        push(hx, hy, m2x, m2y, rl, w2 * MIRROR_R, h2, rk + MIRROR_ROUGH * .22, rd + 1, rid, rgb, inn);
        pushGlow(hx, hy, w2 * .12, h2, rgb);
        continue;
      }
      // glass: entering or leaving the body
      const n = nGlass(rl, glassKind[bObj]), n1 = inn >= 0 ? n : 1, n2 = inn >= 0 ? 1 : n, eta = n1 / n2, cosi = -dn;
      const kk = 1 - eta * eta * (1 - cosi * cosi);
      let R = 1;
      if (kk >= 0) {
        const cost = Math.sqrt(kk);
        const rs = ((n1 * cosi - n2 * cost) / (n1 * cosi + n2 * cost)) ** 2, rp = ((n1 * cost - n2 * cosi) / (n1 * cost + n2 * cosi)) ** 2;
        R = (rs + rp) / 2;
        const m = eta * cosi - cost; let tx = eta * rdx + m * nx, ty = eta * rdy + m * ny;
        const L = Math.sqrt(tx * tx + ty * ty); tx /= L; ty /= L;   // sqrt: much faster than Math.hypot in V8
        let k2 = inn >= 0 && rk < 0 ? -rk : rk;
        if (isWater[bObj]) k2 = Math.abs(rk) + (sc.rip[bObj] || 0) * .3;   // waves smear the beam   // a lens bends the ray cone too: convex makes it converge, concave opens it
        if (inn >= 0 && objT[bObj] === 'cx') k2 = -h2 / 150 + .004;
        if (inn >= 0 && objT[bObj] === 'cc') k2 = Math.abs(rk) + h2 / 85;
        push(hx, hy, tx, ty, rl, w2 * (1 - R), h2, k2, rd + 1, rid, rgb, inn >= 0 ? -1 : bObj);
      }
      if (w2 * R > MIN_W) push(hx, hy, rdx - 2 * dn * nx, rdy - 2 * dn * ny, rl, w2 * R, h2, rk, rd + 1, rid, rgb, inn);
    }
    const tg = []; for (let i = 0; i < nT; i++) { const q = i * 8; tg.push({ P: tgv[q], r: tgv[q + 1], g: tgv[q + 2], b: tgv[q + 3], B: tgv[q + 4], Br: tgv[q + 5], Bg: tgv[q + 6], Bb: tgv[q + 7] }); }
    const pflow = []; objs.forEach((o, i) => { if (isPortal(o.t) && (pf[i * 2] || pf[i * 2 + 1])) pflow.push({ x: o.x, y: o.y, a: o.a, t: o.t, f: [pf[i * 2], pf[i * 2 + 1]] }); });
    const res = { sb, ns, gb, ng, tg, pflow, rays: id };
    return views(res);
  }

  /* ---------- goals ----------
     colour target: that band carries most of the arriving light;  white: all three bands present;
     "sharp": the target catches a large share of a whole source's light (a tight, bright beam). */
  // share of a white source's light in each band (to compare a coloured beam with "all the blue there was")
  const SHARE = { r: 0, g: 0, b: 0 }; LAMS.forEach(l => SHARE[band(l)] += 1 / SPEC);
  // "sharp" = focused: nearly all the light around the target (3.5 radii) falls inside it
  const NEED = { any: .12, col: .25, conc: .8, dark: .03 };
  // mixed colours: light of two bands together (additive mixing), with little of the third
  const MIX = { y: ['r', 'g'], m: ['r', 'b'], cy: ['g', 'b'] };
  // pale colours: white mixed with one colour (pink = white + red, light blue = white + blue, light green = white + green)
  const TINT = { pk: 'r', lb: 'b', lg: 'g' };
  function judge(T, m) {
    const r = judge0(T, m);
    if (T.max && r.colOk && r.P > 0) {   // "soft light": the power must also stay under a ceiling
      const power = T.c === 'any' || T.c === 'w' || MIX[T.c] || TINT[T.c] ? m.P : m[T.c] / SHARE[T.c];
      r.over = power > T.max; if (r.over) r.ok = false; r.margin = Math.min(r.margin, T.max / Math.max(power, 1e-9)); r.pw = power;
    }
    return r;
  }
  function judge0(T, m) {
    if (T.c === 'x') {   // a "darkness" sensor: no light may reach it
      const P = m.P; return { ok: P < NEED.dark, level: Math.min(1, P / NEED.dark), margin: P > 0 ? NEED.dark / P : 9, colOk: true, sharpOk: true, conc: 0, P, dom: null, white: false, lit: P >= NEED.dark };
    }
    if (TINT[T.c]) {   // a pale colour = white light with extra of one colour: all three bands present, one clearly ahead
      const c = TINT[T.c], P = m.P, fr = q => P > 0 ? m[q] / P : 0, others = ['r', 'g', 'b'].filter(q => q !== c);
      const lacksWhite = others.find(q => fr(q) < .07), weak = fr(c) < SHARE[c] + .12;
      const colOk = !lacksWhite && !weak, missing = lacksWhite ? 'w' : weak ? c : null;
      const dom = P > .004 ? ['r', 'g', 'b'].reduce((x, q) => m[q] > m[x] ? q : x, 'r') : null, nd = T.need || NEED.any;
      return { ok: colOk && P >= nd, level: Math.min(1, P / nd), margin: P / nd, colOk, sharpOk: true, conc: 0, P, dom, white: false, missing, pw: P };
    }
    if (MIX[T.c]) {
      const P = m.P, fr = c => P > 0 ? m[c] / P : 0, [a, b] = MIX[T.c], other = ['r', 'g', 'b'].find(c => c !== a && c !== b);
      const colOk = fr(a) > .25 && fr(b) > .25 && fr(other) < .12, missing = fr(a) <= .25 ? a : fr(b) <= .25 ? b : fr(other) >= .12 ? '-' + other : null;
      const dom = P > .004 ? ['r', 'g', 'b'].reduce((x, c) => m[c] > m[x] ? c : x, 'r') : null;
      const nd = T.need || NEED.any;
      return { ok: colOk && P >= nd, level: Math.min(1, P / nd), margin: P / nd, colOk, sharpOk: true, conc: 0, P, dom, white: false, missing, pw: P };
    }
    const P = m.P, fr = c => P > 0 ? m[c] / P : 0, white = ['r', 'g', 'b'].every(c => fr(c) > .17);
    let colOk, power, need = T.need || (T.c === 'any' || T.c === 'w' ? NEED.any : NEED.col), conc;
    if (T.c === 'any' || T.c === 'w') { colOk = T.c === 'any' || white; power = P; conc = m.B > 0 ? P / m.B : 0; }
    else { colOk = fr(T.c) > .62; power = m[T.c] / SHARE[T.c]; conc = m['B' + T.c] > 0 ? m[T.c] / m['B' + T.c] : 0; }
    const sharpOk = !T.sharp || conc >= NEED.conc;
    const dom = P > .004 ? ['r', 'g', 'b'].reduce((a, c) => m[c] > m[a] ? c : a, 'r') : null;
    const margin = Math.min(power / need, T.sharp ? conc / NEED.conc : 9);
    return { ok: colOk && power >= need && sharpOk, level: Math.min(1, power / need), margin, colOk, sharpOk, conc, P, dom, white, pw: power };
  }
  // plain-object views of the flat buffers, made only when asked for (tools, the Canvas fallback renderer)
  function views(res) {
    const { sb, gb, ns, ng } = res;
    let segsO = null, glowsO = null;
    Object.defineProperty(res, 'segs', { enumerable: true, get() {
      if (!segsO) { segsO = []; for (let i = 0; i < ns; i++) { const o = i * SEG; segsO.push({ x1: sb[o], y1: sb[o + 1], x2: sb[o + 2], y2: sb[o + 3], h1: sb[o + 4], h2: sb[o + 5], tf: sb[o + 6], w1: sb[o + 7], w2: sb[o + 8], l: sb[o + 9], inn: !!sb[o + 10], rgb: [sb[o + 11], sb[o + 12], sb[o + 13]] }); } }
      return segsO; } });
    Object.defineProperty(res, 'glows', { enumerable: true, get() {
      if (!glowsO) { glowsO = []; for (let i = 0; i < ng; i++) { const o = i * GLW; glowsO.push({ x: gb[o], y: gb[o + 1], w: gb[o + 2], h: gb[o + 3], rgb: [gb[o + 4], gb[o + 5], gb[o + 6]] }); } }
      return glowsO; } });
    return res;
  }
  // a strip target is measured at 5 points along its length: every one of them needs the light
  const STRIP_N = 5, stripCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  function expand(level) {
    if (!(level.targets || []).some(t => t.strip)) return level;
    if (stripCache && stripCache.has(level)) return stripCache.get(level);
    const tg = [];
    level.targets.forEach((T, i) => {
      if (!T.strip) { tg.push({ ...T, of: i }); return; }
      // a darkness bar is a thin band watched all along (points every ~12 units); a lit strip has 5 wide points
      const [x1, y1, x2, y2] = T.strip, L_ = Math.hypot(x2 - x1, y2 - y1), N = T.c === 'x' ? Math.max(2, Math.ceil(L_ / 12)) : STRIP_N, r = T.c === 'x' ? 8 : L_ / STRIP_N / 2;
      for (let k = 0; k < N; k++) { const u = (k + .5) / N; tg.push({ ...T, strip: null, x: x1 + (x2 - x1) * u, y: y1 + (y2 - y1) * u, r, of: i }); }
    });
    const out = { ...level, targets: tg }; if (stripCache) stripCache.set(level, out); return out;
  }
  function evaluate(level, items, opt) {
    const lv = expand(level), res = trace(lv, items, opt);
    if (lv !== level) {   // fold the strip points back into one status per target (the weakest point decides)
      const st = lv.targets.map((T, i) => judge(T, res.tg[i]));
      res.parts = lv.targets.map((T, i) => ({ x: T.x, y: T.y, r: T.r, of: T.of, ok: st[i].ok, level: st[i].level }));
      res.status = level.targets.map((T, i) => { const mine = st.filter((_, j) => lv.targets[j].of === i); return mine.reduce((a, b) => (b.margin < a.margin ? b : a)); });
      res.status.forEach((s, i) => { if (level.targets[i].strip) { const mine = st.filter((_, j) => lv.targets[j].of === i); s.ok = mine.every(x => x.ok); s.lit = mine.filter(x => x.ok).length; s.parts = mine.length; } });
      res.win = res.status.length > 0 && res.status.every(s => s.ok);
      return res;
    }
    res.status = level.targets.map((T, i) => judge(T, res.tg[i]));
    res.win = res.status.length > 0 && res.status.every(s => s.ok);
    return res;
  }
  const COL = { w: '#fff3df', r: '#ff4a3a', g: '#3ae374', b: '#3d7bff', y: '#ffd83a', m: '#ff4fd8', cy: '#3de6ff', pk: '#ff9cbc', lb: '#a6d4ff', lg: '#a8ffa0', x: '#77746f' };
  const api = { TINT, NEED, itemDist, onSensor, blockers, overlap, outline, views, QUALITY, POL_R, GATHER_R, BALL_R, SPH_R, isPortal, PAIR, inPoly, W, H, COL, SEG, GLW, trace, evaluate, segOf, prismPts, polyPts, isFilter, lensShape, build, nGlass, lamRGB };
  if (typeof module !== 'undefined') module.exports = api; else root.Optics = api;
})(this);
