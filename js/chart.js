/* Screentoner: the colour chart.
 * 3 inks: hexagonal cells on three axes 120 degrees apart (A up, B lower-left, C lower-right);
 * 2 inks: two axes 60 degrees apart (A upper-right, B lower-right, paper on the left).
 * A cell is the mix (a', b', c') with at least one ink at 0; the same mix plus an equal amount of
 * every ink (darker, greyer) sits in concentric rings inside it, lightest outside.
 * Exclusive (sum <= 100%) fills a triangle; overprint (each 0-100%) fills a hexagon. 1 ink: a strip. */
(function () {
  'use strict';
  const TC = (window.TC = window.TC || {});
  const R3 = Math.sqrt(3), RI = R3 / 2;
  const CK = (q, r) => (q + 2048) * 4096 + (r + 2048);

  TC.chartModel = function (pal) {
    const N = pal.N, k = pal.k, over = pal.overprint;
    const idx = (steps) => { let key = 0; for (let i = k - 1; i >= 0; i--) key = key * (N + 1) + steps[i]; return pal.byKey.get(key); };
    const model = { k, N, over, cells: new Map(), list: [], maxL: 1, corners: [] };
    if (k === 1) {
      model.type = 'strip';
      for (let a = 0; a <= N; a++) model.list.push({ a, entries: [idx([a])] });
      model.corners = [{ ink: 0, x: N, label: 'A' }];
      return model;
    }
    model.type = 'hex';
    const add = (q, r, entries, mix) => {
      const c = { q, r, entries, L: entries.length, mix, cx: 1.5 * q, cy: R3 * (r + q / 2) };
      model.cells.set(CK(q, r), c);
      model.list.push(c);
      model.maxL = Math.max(model.maxL, c.L);
    };
    if (k === 2) {
      for (let a = 0; a <= N; a++) for (let b = 0; b <= N; b++) {
        if (!over && a + b > N) continue;
        add(a + b, -a, [idx([a, b])], [a, b]); // paper left, A upper-right, B lower-right
      }
      model.corners = [{ q: N, r: -N, label: 'A', inks: [0] }, { q: N, r: 0, label: 'B', inks: [1] }];
      if (over) model.corners.push({ q: 2 * N, r: -N, label: 'A+B', inks: [0, 1] });
    } else {
      for (let a = 0; a <= N; a++) for (let b = 0; b <= N; b++) for (let c = 0; c <= N; c++) {
        if (Math.min(a, b, c) !== 0) continue;
        const s = a + b + c, mx = Math.max(a, b, c);
        if (over ? mx > N : s > N) continue;
        const L = over ? N - mx + 1 : Math.floor((N - s) / 3) + 1;
        const entries = [];
        for (let m = 0; m < L; m++) entries.push(idx([a + m, b + m, c + m]));
        add(-b + c, -a + b, entries, [a, b, c]);
      }
      model.corners = [
        { q: 0, r: -N, label: 'A', inks: [0] }, { q: -N, r: N, label: 'B', inks: [1] }, { q: N, r: 0, label: 'C', inks: [2] },
      ];
      if (over) model.corners.push(
        { q: -N, r: 0, label: 'A+B', inks: [0, 1] }, { q: 0, r: N, label: 'B+C', inks: [1, 2] }, { q: N, r: -N, label: 'C+A', inks: [2, 0] });
    }
    return model;
  };

  /** Scale and place the chart inside w x h (pixels), leaving `pad` for corner labels. */
  TC.chartFit = function (model, w, h, pad) {
    if (model.type === 'strip') {
      const n = model.N + 1;
      const cw = Math.max(4, Math.floor((w - 2 * pad) / n));
      const ch = Math.max(24, Math.min(cw * 2, h - 2 * pad));
      return { cw, ch, ox: Math.round((w - cw * n) / 2), oy: Math.round((h - ch) / 2), W: cw * n, H: ch };
    }
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const c of model.list) { x0 = Math.min(x0, c.cx - 1); x1 = Math.max(x1, c.cx + 1); y0 = Math.min(y0, c.cy - RI); y1 = Math.max(y1, c.cy + RI); }
    const Rc = Math.max(1, Math.min((w - 2 * pad) / (x1 - x0), (h - 2 * pad) / (y1 - y0)));
    return { Rc, ox: w / 2 - ((x0 + x1) / 2) * Rc, oy: h / 2 - ((y0 + y1) / 2) * Rc, W: (x1 - x0) * Rc, H: (y1 - y0) * Rc };
  };

  /** Rc so the thinnest ring is at least minRing pixels wide (for the exported sheet). */
  TC.chartRcFor = function (model, minRing) {
    if (model.type === 'strip') return null;
    return Math.max(18, Math.ceil((minRing * model.maxL) / RI));
  };

  /** Entry index under (x, y), or -1. */
  TC.chartPick = function (model, fit, x, y) {
    if (model.type === 'strip') {
      if (y < fit.oy || y >= fit.oy + fit.ch) return -1;
      const i = Math.floor((x - fit.ox) / fit.cw);
      return i >= 0 && i < model.list.length ? model.list[i].entries[0] : -1;
    }
    const X = (x - fit.ox) / fit.Rc, Y = (y - fit.oy) / fit.Rc;
    const qf = (2 / 3) * X, rf = (-1 / 3) * X + (R3 / 3) * Y, sf = -qf - rf;
    let q = Math.round(qf), r = Math.round(rf);
    const s = Math.round(sf);
    const dq = Math.abs(q - qf), dr = Math.abs(r - rf), ds = Math.abs(s - sf);
    if (dq > dr && dq > ds) q = -r - s; else if (dr > ds) r = -q - s;
    const c = model.cells.get(CK(q, r));
    if (!c) return -1;
    if (c.L === 1) return c.entries[0];
    const dx = X - c.cx, dy = Y - c.cy;
    const hn = Math.max(Math.abs(dy), Math.abs(RI * dx + 0.5 * dy), Math.abs(RI * dx - 0.5 * dy)) / RI;
    const ring = Math.max(0, Math.min(c.L - 1, Math.floor((1 - hn) * c.L)));
    return c.entries[ring];
  };

  /** Pixel position of a corner label anchor, pushed outward from the chart centre. */
  TC.chartCorner = function (model, fit, corner, push) {
    if (model.type === 'strip') return { x: fit.ox + fit.W + push, y: fit.oy + fit.ch / 2 };
    const cx = 1.5 * corner.q, cy = R3 * (corner.r + corner.q / 2);
    let mx = 0, my = 0;
    for (const c of model.list) { mx += c.cx; my += c.cy; }
    mx /= model.list.length; my /= model.list.length;
    const dx = cx - mx, dy = cy - my, len = Math.hypot(dx, dy) || 1;
    return { x: fit.ox + cx * fit.Rc + (dx / len) * push, y: fit.oy + cy * fit.Rc + (dy / len) * push };
  };

  /**
   * Paint the chart into an ImageData (device pixels). colorAt(entryIndex, x, y) -> [r, g, b].
   * Pixels outside the chart keep `bg` ([r, g, b, a]).
   */
  TC.chartPaint = function (model, fit, id, colorAt, bg) {
    const { width: w, height: h, data } = id;
    let x0 = 0, x1 = w, y0 = 0, y1 = h;
    if (model.type === 'strip') { x0 = fit.ox; x1 = fit.ox + fit.W; y0 = fit.oy; y1 = fit.oy + fit.H; }
    else {
      let a = Infinity, b = -Infinity, c = Infinity, d = -Infinity;
      for (const cl of model.list) { a = Math.min(a, cl.cx - 1); b = Math.max(b, cl.cx + 1); c = Math.min(c, cl.cy - RI); d = Math.max(d, cl.cy + RI); }
      x0 = fit.ox + a * fit.Rc; x1 = fit.ox + b * fit.Rc; y0 = fit.oy + c * fit.Rc; y1 = fit.oy + d * fit.Rc;
    }
    x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(w, Math.ceil(x1)); y1 = Math.min(h, Math.ceil(y1));
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const e = y < y0 || y >= y1 || x < x0 || x >= x1 ? -1 : TC.chartPick(model, fit, x + 0.5, y + 0.5);
        const o = (y * w + x) * 4;
        if (e === undefined || e < 0) { data[o] = bg[0]; data[o + 1] = bg[1]; data[o + 2] = bg[2]; data[o + 3] = bg[3]; continue; }
        const col = colorAt(e, x, y);
        data[o] = col[0]; data[o + 1] = col[1]; data[o + 2] = col[2]; data[o + 3] = 255;
      }
    }
    return id;
  };

  /** Outline(s) of where entry e sits: [{x, y, R}] hexagons (circumradius R, px) or a rect for the strip. */
  TC.chartLocate = function (model, fit, e) {
    if (model.type === 'strip') {
      const i = model.list.findIndex((c) => c.entries[0] === e);
      return i < 0 ? null : { rect: [fit.ox + i * fit.cw, fit.oy, fit.cw, fit.ch] };
    }
    for (const c of model.list) {
      const m = c.entries.indexOf(e);
      if (m < 0) continue;
      const x = fit.ox + c.cx * fit.Rc, y = fit.oy + c.cy * fit.Rc;
      return { x, y, outer: fit.Rc * (1 - m / c.L), inner: m < c.L - 1 ? fit.Rc * (1 - (m + 1) / c.L) : 0 };
    }
    return null;
  };
})();
