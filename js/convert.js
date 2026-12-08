/* Screentoner: turn an image into per-ink coverage planes.
 *  block  - only palette swatches; colours in between are made of a mix of nearby swatches (error diffusion),
 *           while pixels already in the palette stay exact (drawn-with-palette art is reproduced as drawn)
 *  smooth - every colour gets its own ink amounts, solved against the mixing model (photos, painted art)
 * Matching is done in Lab with adjustable lightness vs. hue/chroma weight. */
(function () {
  'use strict';
  const TC = (window.TC = window.TC || {});

  function adjuster(bright, contrast) {
    if (!bright && !contrast) return null;
    const c = contrast >= 0 ? 1 + contrast / 50 : 1 + contrast / 100; // -100..100 -> 0..3
    const lut = new Uint8Array(256);
    for (let v = 0; v < 256; v++) lut[v] = Math.max(0, Math.min(255, Math.round((v - 128) * c + 128 + bright * 1.28)));
    return lut;
  }

  /** weight t: 0 = hue first, 1 = lightness first */
  function weights(t) { return { wL: 0.25 + 1.75 * t, wC: 1.75 - 1.5 * t }; }

  TC.convertImage = function (pal, imageData, opt) {
    opt = opt || {};
    const { width: w, height: h, data } = imageData;
    const k = pal.k, N = pal.N;
    const lut = adjuster(opt.bright || 0, opt.contrast || 0);
    const { wL, wC } = weights(opt.lightWeight === undefined ? 0.5 : opt.lightWeight);
    const smooth = opt.mode === 'smooth';
    const m = smooth ? Math.max(1, Math.ceil(64 / N)) : 1;
    const Q = N * m;
    const planes = [];
    for (let i = 0; i < k; i++) planes.push(new Uint8Array(w * h));
    const lab = [0, 0, 0], lin = [0, 0, 0];
    const dist = (L1, L2) => wL * (L1[0] - L2[0]) ** 2 + wC * ((L1[1] - L2[1]) ** 2 + (L1[2] - L2[2]) ** 2);

    // ---- nearest swatch
    const es = pal.entries;
    function nearest(r, g, b) {
      const t = TC.rgbToLab(r, g, b);
      let best = 0, bd = Infinity;
      for (let i = 0; i < es.length; i++) { const d = dist(es[i].lab, t); if (d < bd) { bd = d; best = i; } }
      return best;
    }

    // ---- smooth solver: minimise Lab error of the mixing model over ink fractions
    const over = pal.overprint;
    const feasible = (f) => { let s = 0; for (let i = 0; i < k; i++) { if (f[i] < 0 || f[i] > 1) return false; s += f[i]; } return over || s <= 1 + 1e-9; };
    function err(f, target) { pal.mixer.mixLin(f, lin); TC.labFromLin(lin[0], lin[1], lin[2], lab); return dist(lab, target); }
    const seeds = [];
    {
      const L = 6;
      const rec = (i, acc, used) => {
        if (i === k) { seeds.push(acc.slice()); return; }
        for (let s = 0; s <= L; s++) { if (!over && used + s > L) break; acc[i] = s / L; rec(i + 1, acc, used + s); }
      };
      rec(0, new Array(k).fill(0), 0);
    }
    function solve(target) {
      let best = null, be = Infinity;
      for (const s of seeds) { const e = err(s, target); if (e < be) { be = e; best = s; } }
      const f = best.slice(), trial = new Array(k);
      for (let step = 0.08; step > 0.002; step /= 2) {
        for (let pass = 0; pass < 4; pass++) {
          let improved = false;
          for (let i = 0; i < k; i++) {
            for (const d of [step, -step]) {
              for (let j = -1; j < k; j++) { // j >= 0: move ink amount from j to i (walks along the 100% edge)
                if (j === i) continue;
                for (let q = 0; q < k; q++) trial[q] = f[q];
                trial[i] += d;
                if (j >= 0) trial[j] -= d;
                if (!feasible(trial)) continue;
                const e = err(trial, target);
                if (e < be - 1e-9) { be = e; for (let q = 0; q < k; q++) f[q] = trial[q]; improved = true; }
              }
            }
          }
          if (!improved) break;
        }
      }
      return f;
    }
    // lazily solved 33^3 lattice over RGB, trilinear interpolation between nodes
    const G = 33, STEP = 255 / (G - 1);
    const nodes = smooth ? new Map() : null;
    function node(ri, gi, bi) {
      const key = (ri * G + gi) * G + bi;
      let f = nodes.get(key);
      if (!f) {
        const r = Math.round(ri * STEP), g = Math.round(gi * STEP), b = Math.round(bi * STEP);
        f = solve(TC.rgbToLab(r, g, b));
        nodes.set(key, f);
      }
      return f;
    }
    const acc = new Float64Array(3);
    function smoothFracs(r, g, b) {
      const fr = r / STEP, fg = g / STEP, fb = b / STEP;
      const r0 = Math.min(G - 2, Math.floor(fr)), g0 = Math.min(G - 2, Math.floor(fg)), b0 = Math.min(G - 2, Math.floor(fb));
      const tr = fr - r0, tg = fg - g0, tb = fb - b0;
      acc.fill(0);
      for (let c = 0; c < 8; c++) {
        const dr = c & 1, dg = (c >> 1) & 1, db = (c >> 2) & 1;
        const wgt = (dr ? tr : 1 - tr) * (dg ? tg : 1 - tg) * (db ? tb : 1 - tb);
        if (!wgt) continue;
        const f = node(r0 + dr, g0 + dg, b0 + db);
        for (let i = 0; i < k; i++) acc[i] += wgt * f[i];
      }
      return acc;
    }

    let inexact = 0, opaque = 0;
    if (!smooth) {
      // ---- block: Floyd-Steinberg in linear light, serpentine. Exact palette pixels keep their swatch and take no error.
      const LIN = TC.LIN;
      const elin = es.map((e) => [LIN[e.rgb[0]], LIN[e.rgb[1]], LIN[e.rgb[2]]]);
      const near = new Int32Array(1 << 18).fill(-1); // nearest swatch per 6-bit RGB
      let cur = new Float32Array((w + 2) * 3), nxt = new Float32Array((w + 2) * 3);
      for (let y = 0; y < h; y++) {
        nxt.fill(0);
        const rev = y & 1, dir = rev ? -1 : 1;
        for (let n = 0; n < w; n++) {
          const x = rev ? w - 1 - n : n, p = y * w + x, o = p * 4;
          if (data[o + 3] < 128) continue;
          opaque++;
          let r = data[o], g = data[o + 1], b = data[o + 2];
          if (lut) { r = lut[r]; g = lut[g]; b = lut[b]; }
          const ex = pal.exact.get((r << 16) | (g << 8) | b);
          if (ex !== undefined) { const st = es[ex].steps; for (let i = 0; i < k; i++) planes[i][p] = st[i]; continue; }
          inexact++;
          const e0 = (x + 1) * 3;
          const lr = Math.min(1, Math.max(0, LIN[r] + cur[e0])), lg = Math.min(1, Math.max(0, LIN[g] + cur[e0 + 1])), lb = Math.min(1, Math.max(0, LIN[b] + cur[e0 + 2]));
          const r8 = TC.lin2s(lr), g8 = TC.lin2s(lg), b8 = TC.lin2s(lb);
          const qk = ((r8 >> 2) << 12) | ((g8 >> 2) << 6) | (b8 >> 2);
          let e = near[qk];
          if (e < 0) e = near[qk] = nearest(((r8 >> 2) << 2) + 2, ((g8 >> 2) << 2) + 2, ((b8 >> 2) << 2) + 2);
          const st = es[e].steps;
          for (let i = 0; i < k; i++) planes[i][p] = st[i];
          const c = elin[e], dr = lr - c[0], dg = lg - c[1], db = lb - c[2];
          const a = e0 + dir * 3, bl = e0 - dir * 3;
          cur[a] += dr * 0.4375; cur[a + 1] += dg * 0.4375; cur[a + 2] += db * 0.4375;
          nxt[bl] += dr * 0.1875; nxt[bl + 1] += dg * 0.1875; nxt[bl + 2] += db * 0.1875;
          nxt[e0] += dr * 0.3125; nxt[e0 + 1] += dg * 0.3125; nxt[e0 + 2] += db * 0.3125;
          nxt[a] += dr * 0.0625; nxt[a + 1] += dg * 0.0625; nxt[a + 2] += db * 0.0625;
        }
        const t = cur; cur = nxt; nxt = t;
      }
      return { w, h, Q, planes, inexact, opaque };
    }

    // ---- smooth: per colour
    const cache = new Map();
    for (let p = 0, n = w * h; p < n; p++) {
      const o = p * 4;
      if (data[o + 3] < 128) continue;
      opaque++;
      let r = data[o], g = data[o + 1], b = data[o + 2];
      if (lut) { r = lut[r]; g = lut[g]; b = lut[b]; }
      const key = (r << 16) | (g << 8) | b;
      let res = cache.get(key);
      if (res === undefined) {
        const ex = pal.exact.get(key);
        if (ex !== undefined) res = { q: es[ex].steps.map((s) => s * m), exact: true };
        else {
          const f = smoothFracs(r, g, b);
          const q = [];
          for (let i = 0; i < k; i++) q.push(Math.max(0, Math.min(Q, Math.round(f[i] * Q))));
          if (!over) { let s = q.reduce((a, c) => a + c, 0); while (s > Q) { let mi = 0; for (let i = 1; i < k; i++) if (q[i] > q[mi]) mi = i; q[mi]--; s--; } }
          res = { q, exact: false };
        }
        if (cache.size < 300000) cache.set(key, res);
      }
      for (let i = 0; i < k; i++) planes[i][p] = res.q[i];
      if (!res.exact) inexact++;
    }
    return { w, h, Q, planes, inexact, opaque };
  };

  /* ---- blur: Gaussian (three box passes) over the ink planes, so dot sizes fade across edges */
  function boxSizes(sigma) {
    const n = 3, wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
    let wl = Math.floor(wIdeal);
    if (wl % 2 === 0) wl--;
    const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
    return [0, 1, 2].map((i) => ((i < m ? wl : wl + 2) - 1) / 2);
  }
  // one box pass along rows (stride 1) or columns (stride w), edges clamped
  function boxPass(src, dst, w, h, r, vertical) {
    const len = vertical ? h : w, lines = vertical ? w : h, step = vertical ? w : 1, inv = 1 / (2 * r + 1);
    for (let l = 0; l < lines; l++) {
      const o = vertical ? l : l * w, last = o + (len - 1) * step;
      let acc = src[o] * (r + 1);
      for (let j = 1; j <= r; j++) acc += src[o + Math.min(j, len - 1) * step];
      for (let j = 0; j < len; j++) {
        dst[o + j * step] = acc * inv;
        const add = j + r + 1, sub = j - r;
        acc += (add < len ? src[o + add * step] : src[last]) - (sub > 0 ? src[o + sub * step] : src[o]);
      }
    }
  }
  /** Blur converted planes by sigma source pixels; returns new planes with finer levels. */
  TC.blurPlanes = function (src, sigma, overprint) {
    const { w, h, Q } = src;
    const m = Q >= 64 ? 1 : Math.ceil(64 / Q), Q2 = Q * m;
    const radii = boxSizes(sigma);
    const a = new Float32Array(w * h), b = new Float32Array(w * h);
    const planes = src.planes.map((pl) => {
      for (let i = 0; i < a.length; i++) a[i] = pl[i];
      for (const r of radii) { if (r < 1) continue; boxPass(a, b, w, h, r, false); boxPass(b, a, w, h, r, true); }
      const out = new Uint8Array(w * h);
      for (let i = 0; i < a.length; i++) out[i] = Math.max(0, Math.min(Q2, Math.round(a[i] * m)));
      return out;
    });
    if (!overprint && planes.length > 1) {
      for (let i = 0; i < w * h; i++) {
        let s = 0;
        for (const pl of planes) s += pl[i];
        while (s > Q2) { let mi = 0; for (let j = 1; j < planes.length; j++) if (planes[j][i] > planes[mi][i]) mi = j; planes[mi][i]--; s--; }
      }
    }
    return Object.assign({}, src, { Q: Q2, planes });
  };

  /**
   * Resample ink planes to rw x rh: area average when shrinking, bilinear when enlarging.
   * Levels are raised to at least 64 so in-between values survive; exclusive sums stay within Q.
   */
  TC.resamplePlanes = function (src, rw, rh, overprint) {
    const { w, h, Q } = src;
    if (rw === w && rh === h) return src;
    const m = Q >= 64 ? 1 : Math.ceil(64 / Q), Q2 = Q * m;
    const sx = w / rw, sy = h / rh, n = rw * rh;
    // per output column/row: source span (shrink) or the two neighbours and weight (enlarge)
    const axis = (len, s, srcLen) => {
      const a0 = new Int32Array(len), a1 = new Int32Array(len), f = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        if (s > 1) { a0[i] = Math.floor(i * s); a1[i] = Math.max(a0[i] + 1, Math.min(srcLen, Math.floor((i + 1) * s))); }
        else {
          const c = Math.max(0, Math.min(srcLen - 1, (i + 0.5) * s - 0.5));
          a0[i] = Math.floor(c); a1[i] = Math.min(srcLen - 1, a0[i] + 1); f[i] = c - a0[i];
        }
      }
      return { a0, a1, f };
    };
    const X = axis(rw, sx, w), Y = axis(rh, sy, h);
    const planes = src.planes.map((pl) => {
      const out = new Uint8Array(n);
      // horizontal pass into rows of length rw, then vertical
      const tmp = new Float32Array(rw * h);
      for (let y = 0; y < h; y++) {
        const row = y * w, trow = y * rw;
        for (let x = 0; x < rw; x++) {
          if (sx > 1) { let s = 0; for (let i = X.a0[x]; i < X.a1[x]; i++) s += pl[row + i]; tmp[trow + x] = s / (X.a1[x] - X.a0[x]); }
          else { const t = X.f[x]; tmp[trow + x] = pl[row + X.a0[x]] * (1 - t) + pl[row + X.a1[x]] * t; }
        }
      }
      for (let y = 0; y < rh; y++) {
        const orow = y * rw;
        if (sy > 1) {
          const y0 = Y.a0[y], y1 = Y.a1[y], d = 1 / (y1 - y0);
          for (let x = 0; x < rw; x++) { let s = 0; for (let j = y0; j < y1; j++) s += tmp[j * rw + x]; out[orow + x] = Math.round(s * d * m); }
        } else {
          const t = Y.f[y], r0 = Y.a0[y] * rw, r1 = Y.a1[y] * rw;
          for (let x = 0; x < rw; x++) out[orow + x] = Math.round((tmp[r0 + x] * (1 - t) + tmp[r1 + x] * t) * m);
        }
      }
      return out;
    });
    if (!overprint && planes.length > 1) {
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (const pl of planes) s += pl[i];
        while (s > Q2) { let mi = 0; for (let j = 1; j < planes.length; j++) if (planes[j][i] > planes[mi][i]) mi = j; planes[mi][i]--; s--; }
      }
    }
    return Object.assign({}, src, { w: rw, h: rh, Q: Q2, planes });
  };

  /** Line art: alpha (or darkness, for opaque images) above the threshold becomes a solid line. */
  TC.lineMask = function (imageData, threshold) {
    const { width: w, height: h, data } = imageData;
    const bits = new Uint8Array(w * h);
    let opaque = true;
    for (let p = 3; p < data.length; p += 4) if (data[p] < 250) { opaque = false; break; }
    const t = Math.round((threshold / 100) * 255);
    let count = 0;
    for (let p = 0, n = w * h; p < n; p++) {
      const o = p * 4;
      const v = opaque ? 255 - (data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114) : data[o + 3] * (1 - (data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114) / 510);
      if (v >= t) { bits[p] = 1; count++; }
    }
    return { w, h, bits, count };
  };

  /** A plate image (dark = ink) to bits. */
  TC.plateBits = function (imageData) {
    const { width: w, height: h, data } = imageData;
    const bits = new Uint8Array(w * h);
    for (let p = 0, n = w * h; p < n; p++) {
      const o = p * 4, a = data[o + 3] / 255;
      const lum = (data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114) * a + 255 * (1 - a);
      bits[p] = lum < 128 ? 1 : 0;
    }
    return { w, h, bits };
  };
})();
