/* Screentoner core: colour math, palettes, screening (dot / line / noise), renderer.
 * Plain script (no modules) so index.html also works when opened straight from disk. */
(function () {
  'use strict';
  const TC = (window.TC = window.TC || {});

  /* ------------------------------------------------------------------ colour */
  const LIN = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  function linToSrgb8(l) {
    l = l < 0 ? 0 : l > 1 ? 1 : l;
    const c = l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
    return Math.round(c * 255);
  }
  const INV_RES = 8192;
  const INV = new Uint8Array(INV_RES + 1);
  for (let i = 0; i <= INV_RES; i++) INV[i] = linToSrgb8(i / INV_RES);
  const lin2s = (l) => INV[l <= 0 ? 0 : l >= 1 ? INV_RES : (l * INV_RES + 0.5) | 0];

  function hexToRgb(h) {
    h = String(h || '').replace('#', '').trim();
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    const n = parseInt(h, 16);
    if (!isFinite(n)) return [0, 0, 0];
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const hex2 = (v) => v.toString(16).padStart(2, '0');
  const rgbToHex = (r, g, b) => '#' + hex2(r) + hex2(g) + hex2(b);

  const labF = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  function labFromLin(R, G, B, out) {
    const X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
    const Y = R * 0.2126 + G * 0.7152 + B * 0.0722;
    const Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
    const fx = labF(X), fy = labF(Y), fz = labF(Z);
    out = out || [0, 0, 0];
    out[0] = 116 * fy - 16; out[1] = 500 * (fx - fy); out[2] = 200 * (fy - fz);
    return out;
  }
  const rgbToLab = (r, g, b) => labFromLin(LIN[r], LIN[g], LIN[b]);

  Object.assign(TC, { LIN, lin2s, linToSrgb8, hexToRgb, rgbToHex, rgbToLab, labFromLin });

  TC.INK_LETTERS = ['A', 'B', 'C'];
  /** Percent label for step s of N, e.g. 3/7 -> "42.9". */
  TC.pct = function (s, N) {
    const v = (s / N) * 100;
    return Number.isInteger(v) ? String(v) : v.toFixed(1);
  };

  /* --------------------------------------------------------------- mixing */
  /**
   * Dot gain: ink spreads when pressed onto paper, so a file coverage f prints as 1-(1-f)^gamma.
   * Overprint: each ink gains on its own. Exclusive (one ink per spot): the total gains and is
   * shared out in proportion to each ink's area.
   */
  TC.printFracs = function (fracs, gamma, overprint) {
    if (!(gamma > 1)) return fracs.slice();
    if (overprint) return fracs.map((f) => (f > 0 ? 1 - Math.pow(1 - Math.min(1, f), gamma) : 0));
    const t = fracs.reduce((a, b) => a + b, 0);
    if (t <= 0) return fracs.slice();
    const tp = 1 - Math.pow(1 - Math.min(1, t), gamma);
    return fracs.map((f) => (f * tp) / t);
  };

  /**
   * Inks are treated as transparent films over the paper, in linear light (T = ink colour on white).
   * Exclusive: v = P * (1 - sum f_i (1 - T_i)).  Overprint: v = P * prod (1 - f_i (1 - T_i)).
   */
  TC.makeMixer = function (inkRgb, paperRgb, overprint, gain) {
    const P = paperRgb.map((v) => LIN[v]);
    const T = inkRgb.map((c) => c.map((v) => LIN[v]));
    const k = T.length;
    function mixLin(fracs, out) {
      const g = TC.printFracs(fracs, gain, overprint);
      out = out || [0, 0, 0];
      for (let ch = 0; ch < 3; ch++) {
        let v;
        if (overprint) { v = 1; for (let i = 0; i < k; i++) v *= 1 - g[i] * (1 - T[i][ch]); }
        else { v = 1; for (let i = 0; i < k; i++) v -= g[i] * (1 - T[i][ch]); }
        out[ch] = P[ch] * Math.max(0, v);
      }
      return out;
    }
    const mixRgb = (fracs) => mixLin(fracs).map(linToSrgb8);
    // colour of a pixel covered by the set of inks in `mask` (solid, no gain)
    const maskRgb = [];
    for (let m = 0; m < 1 << k; m++) {
      maskRgb.push([0, 1, 2].map((ch) => {
        let v = P[ch];
        for (let i = 0; i < k; i++) if (m & (1 << i)) v *= T[i][ch];
        return linToSrgb8(v);
      }));
    }
    return { mixLin, mixRgb, maskRgb, P, T };
  };

  /**
   * Palette. Exclusive: every per-ink step combination with total <= 100% (one ink per spot).
   * Overprint: every combination, each ink 0..100%. Entry 0 is always paper.
   */
  TC.buildPalette = function ({ inks, paper, N, gain, overprint }) {
    const k = inks.length;
    gain = gain > 1 ? gain : 1;
    overprint = !!overprint;
    const inkRgb = inks.map(hexToRgb);
    const paperRgb = hexToRgb(paper);
    const mixer = TC.makeMixer(inkRgb, paperRgb, overprint, gain);
    const entries = [];
    const byKey = new Map();
    const push = (steps) => {
      const fracs = steps.map((s) => s / N);
      const total = fracs.reduce((a, b) => a + b, 0);
      const printFracs = TC.printFracs(fracs, gain, overprint);
      const rgb = mixer.mixRgb(fracs);
      const name = steps.map((s, i) => TC.INK_LETTERS[i] + TC.pct(s, N)).join(' ');
      let key = 0;
      for (let i = k - 1; i >= 0; i--) key = key * (N + 1) + steps[i];
      byKey.set(key, entries.length);
      entries.push({ steps, fracs, total, printFracs, key, rgb, hex: rgbToHex(rgb[0], rgb[1], rgb[2]), lab: rgbToLab(rgb[0], rgb[1], rgb[2]), name });
    };
    const lim = (used) => (overprint ? N : N - used);
    if (k === 1) for (let a = 0; a <= N; a++) push([a]);
    else if (k === 2) for (let b = 0; b <= N; b++) for (let a = 0; a <= lim(b); a++) push([a, b]);
    else for (let c = 0; c <= N; c++) for (let b = 0; b <= lim(c); b++) for (let a = 0; a <= lim(b + c); a++) push([a, b, c]);
    const exact = new Map();
    let dup = 0;
    entries.forEach((e, i) => {
      const kk = (e.rgb[0] << 16) | (e.rgb[1] << 8) | e.rgb[2];
      if (exact.has(kk)) { dup++; e.dupOf = exact.get(kk); } else exact.set(kk, i);
    });
    return { k, N, gain, overprint, inks: inks.slice(), paper, inkRgb, paperRgb, mixer, entries, exact, byKey, dup };
  };

  /* ------------------------------------------------------------ screening */
  /** Dot sites inside one (toroidal) cell, in cell units, for exclusive screens. */
  TC.SITES = {
    1: [[0.5, 0.5]],
    2: [[0.5, 0.5], [0, 0]],
    3: [[0.5, 0.5], [5 / 6, 1 / 6], [1 / 6, 5 / 6]],
  };

  const orderCache = new Map();
  /** Cell pixels sorted by distance to ink i's site: round dots grow out of a point, lines out of a centre line. */
  function siteOrder(S, k, i, shape) {
    const key = S + '|' + k + '|' + i + '|' + shape;
    let ord = orderCache.get(key);
    if (ord) return ord;
    const n = S * S, keys = new Float64Array(n);
    const [sx, sy] = shape === 'line' ? [0.5, (i + 0.5) / k] : TC.SITES[k][i];
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        let dx = (x + 0.5) / S - sx; dx -= Math.round(dx);
        let dy = (y + 0.5) / S - sy; dy -= Math.round(dy);
        keys[y * S + x] = shape === 'line'
          ? dy * dy + Math.abs(dx) * 1e-6
          : dx * dx + dy * dy + (Math.atan2(dy, dx) + Math.PI) * 1e-9;
      }
    }
    ord = new Uint32Array(n);
    for (let j = 0; j < n; j++) ord[j] = j;
    ord.sort((a, b) => keys[a] - keys[b]);
    orderCache.set(key, ord);
    return ord;
  }

  const patternCache = new Map();
  /**
   * Exclusive cell: owner map (0 paper, 1..k ink) at S x S. Each ink grows from its own site,
   * the inks grow together in proportion and never overlap; pixel counts are exact.
   */
  TC.getPattern = function (S, fracs, shape) {
    shape = shape === 'line' ? 'line' : 'dot';
    const k = fracs.length;
    const key = S + '|' + shape + '|' + fracs.join(',');
    let pat = patternCache.get(key);
    if (pat) return pat;
    if (patternCache.size > 8000) patternCache.clear();
    const total = S * S;
    const n = fracs.map((f) => Math.round(f * total));
    let sum = n.reduce((a, b) => a + b, 0);
    while (sum > total) { let m = 0; for (let i = 1; i < k; i++) if (n[i] > n[m]) m = i; n[m]--; sum--; }
    pat = new Uint8Array(total);
    const orders = [], ptr = new Int32Array(k), got = new Int32Array(k);
    for (let i = 0; i < k; i++) orders.push(siteOrder(S, k, i, shape));
    for (let left = sum; left > 0; left--) {
      let best = -1, bv = Infinity;
      for (let i = 0; i < k; i++) if (got[i] < n[i]) { const v = (got[i] + 1) / n[i]; if (v < bv) { bv = v; best = i; } }
      const ord = orders[best];
      let p = ptr[best];
      while (pat[ord[p]] !== 0) p++;
      pat[ord[p]] = best + 1;
      ptr[best] = p + 1;
      got[best]++;
    }
    patternCache.set(key, pat);
    return pat;
  };

  const thrCache = new Map();
  /** Single-ink threshold matrix (rank / S^2): a pixel is inked when threshold < coverage. */
  TC.thresholdMatrix = function (S, shape) {
    const key = S + '|' + shape;
    let t = thrCache.get(key);
    if (t) return t;
    const ord = siteOrder(S, 1, 0, shape === 'line' ? 'line' : 'dot');
    t = new Float32Array(S * S);
    for (let r = 0; r < ord.length; r++) t[ord[r]] = (r + 0.5) / ord.length;
    thrCache.set(key, t);
    return t;
  };

  /** 64 x 64 blue-noise threshold matrix (void-and-cluster), for the noise / FM screen. */
  let BN = null;
  TC.blueNoise = function () {
    if (BN) return BN;
    const Z = 64, n = Z * Z, R = 6, sig2 = 2 * 1.6 * 1.6;
    const ker = [];
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) ker.push([dx, dy, Math.exp(-(dx * dx + dy * dy) / sig2)]);
    const bits = new Uint8Array(n), E = new Float64Array(n), rank = new Int32Array(n);
    const touch = (p, s) => {
      const x = p % Z, y = (p / Z) | 0;
      for (const [dx, dy, w] of ker) E[((y + dy) & (Z - 1)) * Z + ((x + dx) & (Z - 1))] += s * w;
    };
    let seed = 12345;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const initial = Math.round(n * 0.1);
    for (let c = 0; c < initial;) { const p = (rnd() * n) | 0; if (!bits[p]) { bits[p] = 1; touch(p, 1); c++; } }
    const extreme = (want, max) => {
      let best = -1, bv = max ? -Infinity : Infinity;
      for (let p = 0; p < n; p++) if (bits[p] === want && (max ? E[p] > bv : E[p] < bv)) { bv = E[p]; best = p; }
      return best;
    };
    for (let guard = 0; guard < n; guard++) { // even out the initial pattern
      const c = extreme(1, true); bits[c] = 0; touch(c, -1);
      const v = extreme(0, false); bits[v] = 1; touch(v, 1);
      if (v === c) break;
    }
    const proto = bits.slice(), protoE = E.slice();
    let ones = initial;
    for (let r = initial - 1; r >= 0; r--) { const c = extreme(1, true); bits[c] = 0; touch(c, -1); rank[c] = r; }
    bits.set(proto); E.set(protoE);
    for (let r = ones; r < n; r++) { const v = extreme(0, false); bits[v] = 1; touch(v, 1); rank[v] = r; }
    BN = new Float32Array(n);
    for (let p = 0; p < n; p++) BN[p] = (rank[p] + 0.5) / n;
    return BN;
  };

  /**
   * Scratch texture: 512 x 512 thresholds made of random short strokes (texel = 1/6 of a screen cell).
   * A pixel is scratched away when its threshold < s; the strokes appear one by one as s grows,
   * so the scratched area is exactly s. angle in degrees (counter-clockwise), len in screen cells.
   */
  const scratchCache = new Map();
  TC.scratchTexture = function (angle, len) {
    const key = Math.round(angle * 10) + '|' + Math.round(len * 10);
    let tex = scratchCache.get(key);
    if (tex) return tex;
    const Z = 512, n = Z * Z, M = Z - 1;
    const idx = new Int32Array(n).fill(-1);
    let seed = 987654321;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let covered = 0, st = 0;
    const L0 = Math.max(2, len * 6);
    for (; covered < n * 0.985 && st < 400000; st++) {
      const cx = rnd() * Z, cy = rnd() * Z;
      const a = ((angle + (rnd() - 0.5) * 16) * Math.PI) / 180;
      const dx = Math.cos(a), dy = -Math.sin(a);
      const Ls = L0 * (0.55 + rnd() * 0.9), wmax = 0.7 + rnd() * 0.9;
      for (let t = -Ls / 2; t <= Ls / 2; t += 0.5) {
        const r = Math.max(0.45, wmax * Math.sqrt(Math.max(0, 1 - (2 * t / Ls) ** 2)));
        const px = cx + dx * t, py = cy + dy * t, ri = Math.ceil(r);
        for (let oy = -ri; oy <= ri; oy++) for (let ox = -ri; ox <= ri; ox++) {
          const qx = Math.floor(px) + ox, qy = Math.floor(py) + oy;
          if ((qx + 0.5 - px) ** 2 + (qy + 0.5 - py) ** 2 > r * r) continue;
          const q = ((qy & M) << 9) | (qx & M);
          if (idx[q] < 0) { idx[q] = st; covered++; }
        }
      }
    }
    // order texels by stroke (random within a stroke), then spread to uniform thresholds
    const perm = new Uint32Array(n), inv = new Uint32Array(n);
    for (let i = 0; i < n; i++) perm[i] = i;
    for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = perm[i]; perm[i] = perm[j]; perm[j] = t; }
    for (let i = 0; i < n; i++) inv[perm[i]] = i;
    const keys = new Float64Array(n);
    for (let q = 0; q < n; q++) keys[q] = (idx[q] < 0 ? st : idx[q]) * n + perm[q];
    keys.sort();
    tex = new Float32Array(n);
    for (let r = 0; r < n; r++) tex[inv[keys[r] % n]] = (r + 0.5) / n;
    if (scratchCache.size > 12) scratchCache.clear();
    scratchCache.set(key, tex);
    return tex;
  };

  /* -------------------------------------------------------------- renderer */
  /**
   * Turns an output pixel into an ink mask (bit i = ink i printed there).
   * o: pal, dpi, overprint, screens [{shape, lpi, angle, scratchLen, scratchAngle, scratchAmt}] (exclusive uses screens[0]),
   *    cellMode, src {w, h, Q, planes[k]} | null, docW/docH, scale (output px per doc px),
   *    offX/offY (output px of doc top-left), line {w, h, bits, ink} | null,
   *    plates [{w, h, bits}|null], outW/outH, printSim (draw gained dots), Q (for constant keys).
   */
  TC.makeRenderer = function (o) {
    const pal = o.pal, k = pal.k, over = !!o.overprint;
    const gamma = o.printSim ? pal.gain : 1;
    const src = o.src || null;
    const Q = src ? src.Q : o.Q || pal.N, Qp = Q + 1, Qp2 = Qp * Qp;
    const sw = src ? src.w : 0, sh = src ? src.h : 0;
    const P0 = src ? src.planes[0] : null, P1 = src && k > 1 ? src.planes[1] : null, P2 = src && k > 2 ? src.planes[2] : null;
    const docW = o.docW || sw || 1, docH = o.docH || sh || 1;
    const fxs = src ? sw / docW : 1, fys = src ? sh / docH : 1;
    const invScale = 1 / (o.scale || 1), offX = o.offX || 0, offY = o.offY || 0;
    const cellMode = !!o.cellMode;
    const bn = TC.blueNoise();

    const geom = (s) => {
      const cell = o.dpi / s.lpi;
      const ang = (((s.angle || 0) % 360) + 360) % 360;
      const a = (ang * Math.PI) / 180;
      const cos = Math.round(Math.cos(a) * 1e12) / 1e12, sin = Math.round(Math.sin(a) * 1e12) / 1e12;
      const aligned = ang % 90 === 0 && Math.abs(cell - Math.round(cell)) < 1e-6;
      const S = aligned ? Math.max(1, Math.round(cell)) : Math.min(192, Math.max(16, Math.ceil(cell * 2)));
      const scr = s.shape === 'scratch';
      const shape = scr ? 'dot' : s.shape || 'dot'; // scratch = round dots with strokes scraped out
      return {
        cell, cos, sin, inv: 1 / cell, S, shape, grainInv: 1 / Math.max(1, cell / 3),
        thr: over && shape !== 'noise' ? TC.thresholdMatrix(S, shape) : null,
        scratch: scr ? { tex: TC.scratchTexture(s.scratchAngle === undefined ? -35 : s.scratchAngle, s.scratchLen || 3), gi: 6 / cell, p: (s.scratchAmt === undefined ? 50 : s.scratchAmt) / 100 } : null,
      };
    };
    const G = over ? pal.inks.map((_, i) => geom(o.screens[i] || o.screens[0])) : [geom(o.screens[0])];

    // ---- source lookups
    function keyAt(px, py) {
      if (!src) return 0;
      const dx = (px - offX) * invScale, dy = (py - offY) * invScale;
      if (dx < 0 || dy < 0 || dx >= docW || dy >= docH) return 0;
      const p = Math.floor(dy * fys) * sw + Math.floor(dx * fxs);
      let key = P0[p];
      if (P1) key += P1[p] * Qp;
      if (P2) key += P2[p] * Qp2;
      return key;
    }
    const line = o.line || null;
    const lfx = line ? line.w / docW : 0, lfy = line ? line.h / docH : 0, lineBit = line ? 1 << line.ink : 0;
    function lineAt(ox, oy) {
      const dx = (ox - offX) * invScale, dy = (oy - offY) * invScale;
      if (dx < 0 || dy < 0 || dx >= docW || dy >= docH) return false;
      return line.bits[Math.floor(dy * lfy) * line.w + Math.floor(dx * lfx)] === 1;
    }
    const plates = (o.plates || []).slice(0, k);
    const anyPlate = plates.some(Boolean);
    const outW = o.outW || 1, outH = o.outH || 1;
    function applyPlates(m, ox, oy) {
      for (let i = 0; i < plates.length; i++) {
        const pl = plates[i];
        if (!pl) continue;
        const on = pl.bits[Math.floor((oy * pl.h) / outH) * pl.w + Math.floor((ox * pl.w) / outW)];
        m = on ? m | (1 << i) : m & ~(1 << i);
      }
      return m;
    }

    // ---- fractions per key (cached)
    const frCache = new Map();
    function fracs(key) {
      let f = frCache.get(key);
      if (f) return f;
      const nom = [];
      let kk = key;
      for (let i = 0; i < k; i++) { nom.push((kk % Qp) / Q); kk = Math.floor(kk / Qp); }
      f = gamma > 1 ? TC.printFracs(nom, gamma, over) : nom;
      if (frCache.size > 20000) frCache.clear();
      frCache.set(key, f);
      return f;
    }
    const gainQ = new Float32Array(Qp);
    for (let q = 0; q <= Q; q++) gainQ[q] = gamma > 1 ? 1 - Math.pow(1 - q / Q, gamma) : q / Q;

    // scratch: coverage t is split into base dots t^(1-p) with a fraction 1 - t^p scraped away
    function scratchT(g, ox, oy, i) {
      const sc = g.scratch;
      const x = Math.floor(ox * sc.gi) + i * 137, y = Math.floor(oy * sc.gi) + i * 211;
      return sc.tex[((y & 511) << 9) | (x & 511)];
    }

    // ---- exclusive
    const g0 = G[0];
    const scrCache = new Map();
    function scratchInfo(key) {
      let v = scrCache.get(key);
      if (v) return v;
      const f = fracs(key), t = f.reduce((a, b) => a + b, 0), p = g0.scratch.p;
      const b = t > 0 ? Math.pow(Math.min(1, t), 1 - p) : 0;
      v = { pat: TC.getPattern(g0.S, f.map((x) => (t > 0 ? (x * b) / t : 0)), 'dot'), s: 1 - Math.pow(Math.min(1, t), p) };
      if (scrCache.size > 4000) scrCache.clear();
      scrCache.set(key, v);
      return v;
    }
    const patCache = new Map();
    let lastKey = -1, lastPat = null;
    function pattern(key) {
      if (key === lastKey) return lastPat;
      let p = patCache.get(key);
      if (!p) { p = TC.getPattern(g0.S, fracs(key), g0.shape); if (patCache.size > 4000) patCache.clear(); patCache.set(key, p); }
      lastKey = key; lastPat = p;
      return p;
    }
    function maskExclusive(ox, oy, constKey) {
      if (line && lineAt(ox, oy)) return anyPlate ? applyPlates(lineBit, ox, oy) : lineBit;
      const u = (ox * g0.cos + oy * g0.sin) * g0.inv, v = (-ox * g0.sin + oy * g0.cos) * g0.inv;
      const iu = Math.floor(u), iv = Math.floor(v);
      let key;
      if (constKey !== undefined) key = constKey;
      else if (cellMode) {
        const cu = (iu + 0.5) * g0.cell, cv = (iv + 0.5) * g0.cell;
        key = keyAt(cu * g0.cos - cv * g0.sin, cu * g0.sin + cv * g0.cos);
      } else key = keyAt(ox, oy);
      let m = 0;
      if (key !== 0) {
        if (g0.shape === 'noise') {
          const t = bn[((Math.floor(oy * g0.grainInv) & 63) << 6) | (Math.floor(ox * g0.grainInv) & 63)];
          const f = fracs(key);
          let acc = 0;
          for (let i = 0; i < k; i++) { acc += f[i]; if (t < acc) { m = 1 << i; break; } }
        } else {
          const S = g0.S, info = g0.scratch ? scratchInfo(key) : null, p = info ? info.pat : pattern(key);
          let fx = ((u - iu) * S) | 0, fy = ((v - iv) * S) | 0;
          if (fx >= S) fx = S - 1;
          if (fy >= S) fy = S - 1;
          const ow = p[fy * S + fx];
          if (ow && (!info || scratchT(g0, ox, oy, 0) >= info.s)) m = 1 << (ow - 1);
        }
      }
      return anyPlate ? applyPlates(m, ox, oy) : m;
    }

    // ---- overprint: every ink has its own screen
    const scrB = G.map((g) => (g.scratch ? Float32Array.from(gainQ, (f) => Math.pow(f, 1 - g.scratch.p)) : null));
    const scrS = G.map((g) => (g.scratch ? Float32Array.from(gainQ, (f) => 1 - Math.pow(f, g.scratch.p)) : null));
    function maskOverprint(ox, oy, constKey) {
      let m = 0;
      for (let i = 0; i < k; i++) {
        const g = G[i];
        const u = (ox * g.cos + oy * g.sin) * g.inv, v = (-ox * g.sin + oy * g.cos) * g.inv;
        const iu = Math.floor(u), iv = Math.floor(v);
        let key;
        if (constKey !== undefined) key = constKey;
        else if (cellMode && g.shape !== 'noise') {
          const cu = (iu + 0.5) * g.cell, cv = (iv + 0.5) * g.cell;
          key = keyAt(cu * g.cos - cv * g.sin, cu * g.sin + cv * g.cos);
        } else key = keyAt(ox, oy);
        const q = i === 0 ? key % Qp : i === 1 ? Math.floor(key / Qp) % Qp : Math.floor(key / Qp2) % Qp;
        if (!q) continue;
        const f = g.scratch ? scrB[i][q] : gainQ[q];
        let t;
        if (g.shape === 'noise') {
          const sx = Math.floor(ox * g.grainInv) + i * 23, sy = Math.floor(oy * g.grainInv) + i * 41;
          t = bn[((sy & 63) << 6) | (sx & 63)];
        } else {
          const S = g.S;
          let fx = ((u - iu) * S) | 0, fy = ((v - iv) * S) | 0;
          if (fx >= S) fx = S - 1;
          if (fy >= S) fy = S - 1;
          t = g.thr[fy * S + fx];
        }
        if (t < f && (!g.scratch || scratchT(g, ox, oy, i) >= scrS[i][q])) m |= 1 << i;
      }
      if (line && lineAt(ox, oy)) m |= lineBit;
      return anyPlate ? applyPlates(m, ox, oy) : m;
    }

    const maskAt = over ? maskOverprint : maskExclusive;

    // average colour of the combination at a point (no screening), for the "palette colour" view
    const avgCache = new Map();
    function avgKeyAt(ox, oy) {
      if (!over && cellMode) {
        const u = (ox * g0.cos + oy * g0.sin) * g0.inv, v = (-ox * g0.sin + oy * g0.cos) * g0.inv;
        const cu = (Math.floor(u) + 0.5) * g0.cell, cv = (Math.floor(v) + 0.5) * g0.cell;
        return keyAt(cu * g0.cos - cv * g0.sin, cu * g0.sin + cv * g0.cos);
      }
      return keyAt(ox, oy);
    }
    function avgRgbAt(ox, oy) {
      if (line && lineAt(ox, oy)) return -1 - lineBit; // caller paints the line ink
      const key = avgKeyAt(ox, oy);
      let c = avgCache.get(key);
      if (c === undefined) {
        const nom = [];
        let kk = key;
        for (let i = 0; i < k; i++) { nom.push((kk % Qp) / Q); kk = Math.floor(kk / Qp); }
        const rgb = pal.mixer.mixRgb(nom);
        c = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
        avgCache.set(key, c);
      }
      return key === 0 ? -1 : c;
    }
    /** Steps (0..Q per ink) at a point; for the status bar. */
    function stepsAt(ox, oy) {
      let key = avgKeyAt(ox, oy);
      const out = [];
      for (let i = 0; i < k; i++) { out.push(key % Qp); key = Math.floor(key / Qp); }
      return { steps: out, Q, line: !!(line && lineAt(ox, oy)) };
    }

    return { G, Q, maskAt, avgRgbAt, stepsAt, cellPx: G[0].cell, levels: Math.floor(G[0].cell * G[0].cell) + 1 };
  };
})();
