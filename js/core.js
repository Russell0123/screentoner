/* Screentoner core: color math, palette generation, dot-cell patterns, renderer, exporters.
 * Plain script (no modules) so index.html also works when opened straight from disk. */
(function () {
  'use strict';
  const TC = (window.TC = {});

  /* ------------------------------------------------------------------ color */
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

  function rgbToLab(r, g, b) {
    const R = LIN[r], G = LIN[g], B = LIN[b];
    const X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
    const Y = R * 0.2126 + G * 0.7152 + B * 0.0722;
    const Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    const fx = f(X), fy = f(Y), fz = f(Z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }

  Object.assign(TC, { LIN, lin2s, linToSrgb8, hexToRgb, rgbToHex, rgbToLab });

  /* ---------------------------------------------------------------- palette */
  TC.INK_LETTERS = ['A', 'B', 'C'];

  /** Percent label for step s of N, e.g. 3/7 -> "42.9". */
  TC.pct = function (s, N) {
    const v = (s / N) * 100;
    return Number.isInteger(v) ? String(v) : v.toFixed(1);
  };

  /**
   * Every combination of per-ink steps (0..N each) whose total coverage is <= 100%:
   * one cell position can hold only one ink, so the inks share the cell area.
   * Entry 0 is always "no ink" (paper).
   */
  /**
   * Dot gain: ink spreads when pressed onto paper, so a nominal (file) coverage t prints as
   * 1 - (1 - t)^gamma (gamma 1 = none; about 2.5 for risograph, fitted from printed charts).
   * Inks never overlap here, so the spread is shared out in proportion to each ink's area.
   */
  TC.printFracs = function (fracs, gamma) {
    const t = fracs.reduce((a, b) => a + b, 0);
    if (!(gamma > 1) || t <= 0) return fracs.slice();
    const tp = 1 - Math.pow(1 - Math.min(1, t), gamma);
    return fracs.map((f) => (f * tp) / t);
  };

  TC.buildPalette = function ({ inks, paper, N, gain }) {
    const k = inks.length;
    gain = gain > 1 ? gain : 1;
    const inkRgb = inks.map(hexToRgb);
    const paperRgb = hexToRgb(paper);
    const entries = [];
    const push = (steps) => {
      const fracs = steps.map((s) => s / N);
      const total = fracs.reduce((a, b) => a + b, 0);
      const pf = TC.printFracs(fracs, gain);
      const ptotal = pf.reduce((a, b) => a + b, 0);
      const rgb = [0, 1, 2].map((ch) => {
        let l = LIN[paperRgb[ch]] * (1 - ptotal);
        for (let i = 0; i < k; i++) l += pf[i] * LIN[inkRgb[i][ch]];
        return linToSrgb8(l);
      });
      const name = steps.map((s, i) => TC.INK_LETTERS[i] + TC.pct(s, N)).join(' ');
      entries.push({ steps, fracs, total, printFracs: pf, printTotal: ptotal, rgb, hex: rgbToHex(rgb[0], rgb[1], rgb[2]), lab: rgbToLab(rgb[0], rgb[1], rgb[2]), name });
    };
    if (k === 1) {
      for (let a = 0; a <= N; a++) push([a]);
    } else if (k === 2) {
      for (let b = 0; b <= N; b++) for (let a = 0; a <= N - b; a++) push([a, b]);
    } else {
      for (let c = 0; c <= N; c++)
        for (let b = 0; b <= N - c; b++) for (let a = 0; a <= N - b - c; a++) push([a, b, c]);
    }
    const exact = new Map();
    let dup = 0;
    entries.forEach((e, i) => {
      const key = (e.rgb[0] << 16) | (e.rgb[1] << 8) | e.rgb[2];
      if (exact.has(key)) { dup++; e.dupOf = exact.get(key); } else exact.set(key, i);
    });
    return { k, N, gain, inks: inks.slice(), paper, inkRgb, paperRgb, entries, exact, dup };
  };

  /** Map an RGB colour to a palette entry index: exact match first, then nearest in Lab. */
  TC.matchColor = function (pal, r, g, b) {
    const key = (r << 16) | (g << 8) | b;
    const hit = pal.exact.get(key);
    if (hit !== undefined) return { index: hit, exact: true };
    const [L, A, B] = rgbToLab(r, g, b);
    let best = 0, bd = Infinity;
    const es = pal.entries;
    for (let i = 0; i < es.length; i++) {
      const l = es[i].lab;
      const d = (l[0] - L) * (l[0] - L) + (l[1] - A) * (l[1] - A) + (l[2] - B) * (l[2] - B);
      if (d < bd) { bd = d; best = i; }
    }
    return { index: best, exact: false };
  };

  /**
   * Convert source RGBA pixels to palette indices (Uint16Array; 0 = paper).
   * Transparent pixels (alpha < 128) count as paper.
   */
  TC.indexImage = function (pal, imageData) {
    const { width: w, height: h, data } = imageData;
    const idx = new Uint16Array(w * h);
    const cache = new Map();
    let inexact = 0, opaque = 0;
    for (let p = 0, n = w * h; p < n; p++) {
      const o = p * 4;
      if (data[o + 3] < 128) { idx[p] = 0; continue; }
      opaque++;
      const key = (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
      let m = cache.get(key);
      if (m === undefined) {
        m = TC.matchColor(pal, data[o], data[o + 1], data[o + 2]);
        cache.set(key, m);
      }
      idx[p] = m.index;
      if (!m.exact) inexact++;
    }
    return { w, h, idx, inexact, opaque, uniqueColors: cache.size };
  };

  /* ---------------------------------------------------------- dot patterns */
  /**
   * Dot sites inside one (toroidal) halftone cell, in cell units [0,1).
   * 1 ink: centre. 2 inks: centre + corner (two interleaved dot lattices).
   * 3 inks: three equidistant sites.
   */
  TC.SITES = {
    1: [[0.5, 0.5]],
    2: [[0.5, 0.5], [0, 0]],
    3: [[0.5, 0.5], [5 / 6, 1 / 6], [1 / 6, 5 / 6]],
  };

  const orderCache = new Map();
  function siteOrder(S, k, i) {
    const key = S + '|' + k + '|' + i;
    let ord = orderCache.get(key);
    if (ord) return ord;
    const [sx, sy] = TC.SITES[k][i];
    const n = S * S;
    const keys = new Float64Array(n);
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        let dx = (x + 0.5) / S - sx; dx -= Math.round(dx);
        let dy = (y + 0.5) / S - sy; dy -= Math.round(dy);
        keys[y * S + x] = dx * dx + dy * dy + (Math.atan2(dy, dx) + Math.PI) * 1e-9;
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
   * Owner map of one cell sampled at S x S: 0 = paper, 1..k = ink.
   * Each ink grows a round dot from its own site; the inks grow together in
   * proportion to their target area and never overlap, so a pixel holds one ink only.
   * Pixel counts are exact: round(fraction * S * S).
   */
  TC.getPattern = function (S, fracs) {
    const k = fracs.length;
    const key = S + '|' + fracs.join(',');
    let pat = patternCache.get(key);
    if (pat) return pat;
    if (patternCache.size > 6000) patternCache.clear();
    const total = S * S;
    const n = fracs.map((f) => Math.round(f * total));
    let sum = n.reduce((a, b) => a + b, 0);
    while (sum > total) { let m = 0; for (let i = 1; i < k; i++) if (n[i] > n[m]) m = i; n[m]--; sum--; }
    pat = new Uint8Array(total);
    const orders = [], ptr = new Int32Array(k), got = new Int32Array(k);
    for (let i = 0; i < k; i++) orders.push(siteOrder(S, k, i));
    for (let left = sum; left > 0; left--) {
      let best = -1, bv = Infinity;
      for (let i = 0; i < k; i++) {
        if (got[i] < n[i]) { const v = (got[i] + 1) / n[i]; if (v < bv) { bv = v; best = i; } }
      }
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

  /* -------------------------------------------------------------- renderer */
  /**
   * Halftone geometry for an output raster.
   * opts: pal, dpi, lpi, angle (deg), cellMode (bool), src {w,h,idx} | null,
   *       scale (output px per source px), offX/offY (output px of source top-left),
   *       constEntry (render one palette entry everywhere; for swatch previews).
   */
  TC.makeRenderer = function (opts) {
    const { pal, dpi, lpi } = opts;
    const cellPx = dpi / lpi;
    const angDeg = ((opts.angle % 360) + 360) % 360;
    const a = (angDeg * Math.PI) / 180;
    const axisAligned = angDeg % 90 === 0;
    const cos = Math.round(Math.cos(a) * 1e12) / 1e12;
    const sin = Math.round(Math.sin(a) * 1e12) / 1e12;
    // Pattern resolution: exact pixel counts when the cell grid lines up with pixels,
    // finer sampling for rotated / fractional cells so dot shapes stay round.
    let S;
    if (axisAligned && Math.abs(cellPx - Math.round(cellPx)) < 1e-6) S = Math.max(1, Math.round(cellPx));
    else S = Math.min(192, Math.max(16, Math.ceil(cellPx * 2)));
    const inv = 1 / cellPx;
    const entries = pal.entries;
    const pats = new Array(entries.length);
    const usePrint = !!opts.printSim; // fatter dots: how the page looks once printed
    const pat = (e) => pats[e] || (pats[e] = TC.getPattern(S, usePrint ? entries[e].printFracs : entries[e].fracs));
    const src = opts.src;
    const constEntry = opts.constEntry;
    const sw = src ? src.w : 0, sh = src ? src.h : 0, idx = src ? src.idx : null;
    const invScale = 1 / (opts.scale || 1);
    const offX = opts.offX || 0, offY = opts.offY || 0;
    const cellMode = !!opts.cellMode;

    // Returns palette entry index for an output point (pixel centre coords).
    function entryAt(ox, oy) {
      if (constEntry !== undefined) return constEntry;
      if (!src) return 0;
      let px = ox, py = oy;
      if (cellMode) {
        const u = (ox * cos + oy * sin) * inv, v = (-ox * sin + oy * cos) * inv;
        const cu = (Math.floor(u) + 0.5) * cellPx, cv = (Math.floor(v) + 0.5) * cellPx;
        px = cu * cos - cv * sin; py = cu * sin + cv * cos;
      }
      const sx = Math.floor((px - offX) * invScale), sy = Math.floor((py - offY) * invScale);
      if (sx < 0 || sy < 0 || sx >= sw || sy >= sh) return 0;
      return idx[sy * sw + sx];
    }

    // Returns owner: 0 paper, 1..k ink index + 1.
    function ownerAt(ox, oy) {
      const u = (ox * cos + oy * sin) * inv, v = (-ox * sin + oy * cos) * inv;
      const iu = Math.floor(u), iv = Math.floor(v);
      let e;
      if (constEntry !== undefined) e = constEntry;
      else if (!src) return 0;
      else {
        let px = ox, py = oy;
        if (cellMode) {
          const cu = (iu + 0.5) * cellPx, cv = (iv + 0.5) * cellPx;
          px = cu * cos - cv * sin; py = cu * sin + cv * cos;
        }
        const sx = Math.floor((px - offX) * invScale), sy = Math.floor((py - offY) * invScale);
        if (sx < 0 || sy < 0 || sx >= sw || sy >= sh) return 0;
        e = idx[sy * sw + sx];
      }
      if (e === 0) return 0;
      const p = pat(e);
      let fx = ((u - iu) * S) | 0, fy = ((v - iv) * S) | 0;
      if (fx >= S) fx = S - 1;
      if (fy >= S) fy = S - 1;
      return p[fy * S + fx];
    }

    return { cellPx, S, ownerAt, entryAt, levels: Math.floor(cellPx * cellPx) + 1 };
  };

  /* ------------------------------------------------------- palette layout */
  /**
   * Lay out swatches: 1 ink = a row; 2 inks = a triangle (A across, B down);
   * 3 inks = one triangle per C level.
   */
  TC.layoutPalette = function (pal, sw, gap, maxW) {
    const N = pal.N, k = pal.k, step = sw + gap;
    const labelW = 34, labelH = 16, headH = 22, pad = 14;
    const groups = [];
    if (k === 1) {
      groups.push({ title: '', c: 0, cols: N + 1, rows: 1, cells: pal.entries.map((e, i) => ({ i, col: e.steps[0], row: 0 })) });
    } else {
      const byC = new Map();
      pal.entries.forEach((e, i) => {
        const c = k === 3 ? e.steps[2] : 0;
        if (!byC.has(c)) byC.set(c, []);
        byC.get(c).push({ i, col: e.steps[0], row: e.steps[1] });
      });
      for (const [c, cells] of byC) groups.push({ title: '', c, cols: N - c + 1, rows: N - c + 1, cells });
    }
    const out = { cells: [], groups: [], w: 0, h: 0, sw, step, labelW, labelH, headH };
    let x = pad, y = pad, rowH = 0;
    for (const g of groups) {
      const gw = Math.max(labelW + g.cols * step, labelW + (k === 3 ? 190 : k === 2 ? 110 : 50)), gh = headH + labelH + g.rows * step;
      if (x + gw > maxW && x > pad) { x = pad; y += rowH + pad; rowH = 0; }
      g.x = x; g.y = y; g.w = gw; g.h = gh;
      const ox = x + labelW, oy = y + headH + labelH;
      for (const c of g.cells) out.cells.push({ i: c.i, x: ox + c.col * step, y: oy + c.row * step });
      out.groups.push(g);
      out.w = Math.max(out.w, x + gw + pad);
      out.h = Math.max(out.h, y + gh + pad);
      rowH = Math.max(rowH, gh);
      x += gw + pad * 2;
    }
    return out;
  };

  /** Draw labels / headers of a layout onto a 2D context (in CSS px units). */
  TC.drawLayoutLabels = function (ctx, pal, L, theme) {
    const N = pal.N, k = pal.k;
    ctx.save();
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const every = L.sw >= 26 ? 1 : L.sw >= 16 ? 2 : 4;
    for (const g of L.groups) {
      // header: ink chips
      let hx = g.x + L.labelW, hy = g.y + 10;
      ctx.fillStyle = theme.text;
      ctx.textAlign = 'left';
      const chip = (i, label) => {
        ctx.fillStyle = pal.inks[i];
        ctx.fillRect(hx, hy - 6, 12, 12);
        ctx.strokeStyle = theme.line; ctx.lineWidth = 1; ctx.strokeRect(hx + 0.5, hy - 5.5, 11, 11);
        ctx.fillStyle = theme.text;
        ctx.fillText(label, hx + 16, hy);
        hx += 16 + ctx.measureText(label).width + 12;
      };
      if (k === 1) chip(0, 'A →');
      else {
        if (k === 3) chip(2, 'C ' + TC.pct(g.c, N) + '%');
        chip(0, 'A →');
        chip(1, 'B ↓');
      }
      // column labels (A %), row labels (B %)
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillStyle = theme.sub;
      ctx.textAlign = 'center';
      const oy = g.y + L.headH;
      for (let c = 0; c < g.cols; c += every)
        ctx.fillText(TC.pct(c, N), g.x + L.labelW + c * L.step + L.sw / 2, oy + L.labelH / 2);
      if (k > 1) {
        ctx.textAlign = 'right';
        for (let r = 0; r < g.rows; r += every)
          ctx.fillText(TC.pct(r, N), g.x + L.labelW - 6, oy + L.labelH + r * L.step + L.sw / 2);
      }
      ctx.font = '600 12px system-ui, sans-serif';
    }
    ctx.restore();
  };

  /* ------------------------------------------------------------- exporters */
  /* Toast message (alert() is blocked inside sandboxed viewers). */
  TC.notify = function (msg, ms) {
    let el = document.getElementById('toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), ms || 5000);
  };

  /* Minimal store-only ZIP, used where the host only accepts common file types. */
  TC.makeZip = async function (files) {
    const enc = new TextEncoder();
    const parts = [], central = [];
    let offset = 0;
    for (const f of files) {
      const data = new Uint8Array(await f.blob.arrayBuffer());
      const name = enc.encode(f.name);
      const crc = crc32(data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
      h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true);
      h.setUint16(26, name.length, true);
      parts.push(h.buffer, name, data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
      c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true);
      c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
      central.push(c.buffer, name);
      offset += 30 + name.length + data.length;
    }
    const cSize = central.reduce((a, b) => a + b.byteLength, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
    e.setUint32(12, cSize, true); e.setUint32(16, offset, true);
    return new Blob(parts.concat(central, [e.buffer]), { type: 'application/zip' });
  };

  let hostDownloads; // undefined = not checked, null = none
  async function getHostDownloads() {
    if (hostDownloads !== undefined) return hostDownloads;
    hostDownloads = null;
    try { if (window.claude && window.claude.use) hostDownloads = await window.claude.use('downloads'); } catch (e) { hostDownloads = null; }
    return hostDownloads;
  }
  // Start the lookup early so a click can save right away.
  if (window.claude && window.claude.use) getHostDownloads();

  /** Save a file: through the hosting viewer when embedded (zipping uncommon types), else a normal download. */
  TC.download = async function (blob, name) {
    const host = await getHostDownloads();
    if (host) {
      const save = (data, filename) => host.save({ filename, data });
      try {
        await save(blob, name);
      } catch (err) {
        if (err && err.code === 'rejected_extension') {
          try { await save(await TC.makeZip([{ name, blob }]), name.replace(/\.[^.]+$/, '') + '.zip'); TC.notify('此環境不能直接存 ' + name.split('.').pop() + ' 檔，已包成 zip'); }
          catch (e2) { if (!e2 || e2.code !== 'declined') TC.notify('存檔失敗：' + ((e2 && e2.message) || e2)); }
        } else if (!err || err.code !== 'declined') TC.notify('存檔失敗：' + ((err && err.message) || err));
      }
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  function uniqueEntries(pal) { return pal.entries.filter((e) => e.dupOf === undefined); }

  TC.exportGPL = function (pal) {
    const lines = ['GIMP Palette', 'Name: Screentoner ' + pal.k + 'ink N' + pal.N, 'Columns: ' + (pal.N + 1), '#'];
    for (const e of uniqueEntries(pal)) lines.push(`${String(e.rgb[0]).padStart(3)} ${String(e.rgb[1]).padStart(3)} ${String(e.rgb[2]).padStart(3)}\t${e.name}`);
    return new Blob([lines.join('\n') + '\n'], { type: 'text/plain' });
  };

  TC.exportACO = function (pal) {
    const es = uniqueEntries(pal);
    let size = 4 + es.length * 10 + 4;
    for (const e of es) size += 10 + 4 + (e.name.length + 1) * 2;
    const buf = new ArrayBuffer(size), dv = new DataView(buf);
    let o = 0;
    const u16 = (v) => { dv.setUint16(o, v); o += 2; };
    const col = (e) => { u16(0); u16(e.rgb[0] * 257); u16(e.rgb[1] * 257); u16(e.rgb[2] * 257); u16(0); };
    u16(1); u16(es.length);
    for (const e of es) col(e);
    u16(2); u16(es.length);
    for (const e of es) {
      col(e);
      dv.setUint32(o, e.name.length + 1); o += 4;
      for (let i = 0; i < e.name.length; i++) u16(e.name.charCodeAt(i));
      u16(0);
    }
    return new Blob([buf], { type: 'application/octet-stream' });
  };

  TC.exportASE = function (pal) {
    const es = uniqueEntries(pal);
    let size = 12;
    for (const e of es) size += 6 + 2 + (e.name.length + 1) * 2 + 4 + 12 + 2;
    const buf = new ArrayBuffer(size), dv = new DataView(buf);
    let o = 0;
    const u16 = (v) => { dv.setUint16(o, v); o += 2; };
    const u32 = (v) => { dv.setUint32(o, v); o += 4; };
    'ASEF'.split('').forEach((c) => { dv.setUint8(o++, c.charCodeAt(0)); });
    u16(1); u16(0); u32(es.length);
    for (const e of es) {
      const nl = e.name.length + 1;
      u16(1); u32(2 + nl * 2 + 4 + 12 + 2);
      u16(nl);
      for (let i = 0; i < e.name.length; i++) u16(e.name.charCodeAt(i));
      u16(0);
      'RGB '.split('').forEach((c) => { dv.setUint8(o++, c.charCodeAt(0)); });
      for (let i = 0; i < 3; i++) { dv.setFloat32(o, e.rgb[i] / 255); o += 4; }
      u16(2);
    }
    return new Blob([buf], { type: 'application/octet-stream' });
  };

  /** Swatch-sheet PNG: flat colour squares (safe for an eyedropper) with % labels. */
  TC.renderSwatchSheet = function (pal, sw, maxW) {
    const L = TC.layoutPalette(pal, sw, 0, maxW);
    const footer = 30;
    const cv = document.createElement('canvas');
    cv.width = Math.ceil(L.w); cv.height = Math.ceil(L.h + footer);
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#7a7a7a'; // mid grey so both paper-white and near-black swatches stand out
    ctx.fillRect(0, 0, cv.width, cv.height);
    for (const c of L.cells) {
      ctx.fillStyle = pal.entries[c.i].hex;
      ctx.fillRect(c.x, c.y, sw, sw);
    }
    TC.drawLayoutLabels(ctx, pal, L, { text: '#ffffff', sub: '#f0f0f0', line: '#333333' });
    ctx.fillStyle = '#f0f0f0';
    ctx.font = '11px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(`Screentoner · ${pal.k} 色 · 每色 ${pal.N} 格 · 網點擴大 ${pal.gain} · 紙色 ${pal.paper} · 墨色 ${pal.inks.join(' ')} · 請只用方塊中央的純色`, 14, cv.height - footer / 2);
    return cv;
  };

  /* PNG with resolution (pHYs chunk) */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  TC.pngWithDpi = async function (blob, dpi) {
    const src = new Uint8Array(await blob.arrayBuffer());
    const ppm = Math.round(dpi / 0.0254);
    const chunk = new Uint8Array(21);
    const dv = new DataView(chunk.buffer);
    dv.setUint32(0, 9);
    chunk.set([0x70, 0x48, 0x59, 0x73], 4); // pHYs
    dv.setUint32(8, ppm); dv.setUint32(12, ppm); chunk[16] = 1;
    dv.setUint32(17, crc32(chunk.subarray(4, 17)));
    const at = 33; // after signature (8) + IHDR chunk (25)
    const out = new Uint8Array(src.length + chunk.length);
    out.set(src.subarray(0, at), 0);
    out.set(chunk, at);
    out.set(src.subarray(at), at + chunk.length);
    return new Blob([out], { type: 'image/png' });
  };
})();
