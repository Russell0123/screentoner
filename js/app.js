/* Screentoner UI */
(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const STORE = 'screentoner.v1';

  const DEF = {
    k: 2, inks: ['#222222', '#e0457b', '#2a8fd6'], paper: '#ffffff', N: 10,
    swatch: 28, swatchMode: 'flat',
    dpi: 600, lpi: 60, angle: 45, applyMode: 'cell',
    srcDpi: 350, sizePreset: 'src', outWmm: 182, outHmm: 257, unit: 'mm',
    scale: 100, offXmm: 0, offYmm: 0,
    previewBg: '#ffffff', outBg: 'preview', viewMode: 'dots', dragMode: 'pan', tab: 'palette',
  };
  let S = Object.assign({}, DEF);
  try { Object.assign(S, JSON.parse(localStorage.getItem(STORE) || '{}')); } catch (e) { /* ignore */ }
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* ignore */ } };

  let pal = null;          // current palette
  let img = null;          // {name, w, h, data: ImageData}
  let indexed = null;      // TC.indexImage result for img + pal
  let selected = -1;       // selected swatch index
  let layout = null;       // palette layout

  /* ----------------------------------------------------------- helpers */
  const isHex = (v) => /^#?[0-9a-f]{6}$/i.test(v.trim());
  const normHex = (v) => '#' + v.trim().replace('#', '').toLowerCase();
  const pack = (r, g, b) => (r << 16) | (g << 8) | b;
  const packHex = (h) => { const c = TC.hexToRgb(h); return pack(c[0], c[1], c[2]); };
  const outPx = () => ({
    W: Math.max(1, Math.round((S.outWmm / 25.4) * S.dpi)),
    H: Math.max(1, Math.round((S.outHmm / 25.4) * S.dpi)),
  });
  const mmToPx = (mm) => (mm / 25.4) * S.dpi;
  const pxToMm = (px) => (px / S.dpi) * 25.4;
  const srcScale = () => (S.dpi / S.srcDpi) * (S.scale / 100); // output px per source px
  const imgMm = () => img ? { w: (img.w / S.srcDpi) * 25.4 * (S.scale / 100), h: (img.h / S.srcDpi) * 25.4 * (S.scale / 100) } : null;
  const round = (v, d) => { const m = Math.pow(10, d); return Math.round(v * m) / m; };
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

  function setSeg(id, v) { $$(id + ' button').forEach((b) => b.classList.toggle('on', b.dataset.v === String(v))); }
  function onSeg(id, fn) { $$(id + ' button').forEach((b) => b.addEventListener('click', () => fn(b.dataset.v))); }

  function makeRenderer(extra) {
    return TC.makeRenderer(Object.assign({
      pal, dpi: S.dpi, lpi: S.lpi, angle: S.angle, cellMode: S.applyMode === 'cell',
      src: indexed ? { w: indexed.w, h: indexed.h, idx: indexed.idx } : null,
      scale: srcScale(), offX: mmToPx(S.offXmm), offY: mmToPx(S.offYmm),
    }, extra || {}));
  }

  /* ------------------------------------------------------- palette build */
  function rebuildPalette() {
    pal = TC.buildPalette({ inks: S.inks.slice(0, S.k), paper: S.paper, N: S.N });
    if (selected >= pal.entries.length) selected = -1;
    let t = `共 ${pal.entries.length} 色（${S.k} 色 × 每色 ${S.N} 格，總覆蓋 ≤ 100%）`;
    if (pal.dup) t += `\n⚠ 有 ${pal.dup} 組混色結果與其他格相同（匯出色票時只保留一個）`;
    $('#paletteInfo').textContent = t;
    reindex();
    drawPalette();
    updateInfo();
    requestRender();
  }

  function reindex() {
    indexed = img ? TC.indexImage(pal, img.data) : null;
    updateImgInfo();
  }

  /* ------------------------------------------------------ palette canvas */
  const pc = $('#paletteCanvas');
  function drawPalette() {
    if (!pal) return;
    const wrap = $('#paletteScroll');
    const maxW = Math.max(300, wrap.clientWidth - 2);
    const sw = S.swatch;
    layout = TC.layoutPalette(pal, sw, Math.max(2, Math.round(sw / 8)), maxW);
    const dpr = window.devicePixelRatio || 1;
    pc.width = Math.ceil(layout.w * dpr);
    pc.height = Math.ceil(layout.h * dpr);
    pc.style.width = layout.w + 'px';
    pc.style.height = layout.h + 'px';
    const ctx = pc.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#1e1f22';
    ctx.fillRect(0, 0, pc.width, pc.height);
    if (S.swatchMode === 'dots') {
      const swD = Math.max(2, Math.round(sw * dpr));
      const Sd = Math.max(2, Math.round(swD / 2)); // 2 x 2 cells per swatch
      const cols = [pal.paperRgb].concat(pal.inkRgb);
      for (const c of layout.cells) {
        const e = pal.entries[c.i];
        const pat = TC.getPattern(Sd, e.fracs);
        const id = ctx.createImageData(swD, swD);
        const d = id.data;
        for (let y = 0; y < swD; y++) {
          const row = (y % Sd) * Sd;
          for (let x = 0; x < swD; x++) {
            const col = cols[pat[row + (x % Sd)]];
            const o = (y * swD + x) * 4;
            d[o] = col[0]; d[o + 1] = col[1]; d[o + 2] = col[2]; d[o + 3] = 255;
          }
        }
        ctx.putImageData(id, Math.round(c.x * dpr), Math.round(c.y * dpr));
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    } else {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const c of layout.cells) {
        ctx.fillStyle = pal.entries[c.i].hex;
        ctx.fillRect(c.x, c.y, sw, sw);
      }
    }
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,255,255,.14)';
    for (const c of layout.cells) ctx.strokeRect(c.x - 0.5, c.y - 0.5, sw + 1, sw + 1);
    if (selected >= 0) {
      const c = layout.cells.find((q) => q.i === selected);
      if (c) {
        ctx.lineWidth = 2; ctx.strokeStyle = '#ffffff';
        ctx.strokeRect(c.x - 2, c.y - 2, sw + 4, sw + 4);
        ctx.lineWidth = 1; ctx.strokeStyle = '#000000';
        ctx.strokeRect(c.x - 0.5, c.y - 0.5, sw + 1, sw + 1);
      }
    }
    TC.drawLayoutLabels(ctx, pal, layout, { text: '#e6e6e6', sub: '#9aa0a6', line: '#666' });
  }

  function hitSwatch(ev) {
    if (!layout) return -1;
    const r = pc.getBoundingClientRect();
    const x = ev.clientX - r.left, y = ev.clientY - r.top;
    for (const c of layout.cells) if (x >= c.x && y >= c.y && x < c.x + layout.sw && y < c.y + layout.sw) return c.i;
    return -1;
  }
  function describe(e) {
    return `${e.steps.map((s, i) => TC.INK_LETTERS[i] + ' ' + TC.pct(s, S.N) + '%').join(' · ')}　總覆蓋 ${round(e.total * 100, 1)}%　${e.hex}`;
  }
  pc.addEventListener('mousemove', (ev) => {
    const i = hitSwatch(ev);
    $('#paletteStatus').textContent = i >= 0 ? describe(pal.entries[i]) : ' ';
  });
  pc.addEventListener('click', (ev) => {
    const i = hitSwatch(ev);
    if (i < 0) return;
    selected = i;
    drawPalette();
    showDetail(true);
  });
  $('#swatchDetail .close').addEventListener('click', () => { selected = -1; $('#swatchDetail').hidden = true; drawPalette(); });

  function showDetail(copy) {
    if (selected < 0 || !pal) { $('#swatchDetail').hidden = true; return; }
    const e = pal.entries[selected];
    const R = makeRenderer({ constEntry: selected });
    const size = Math.max(4, Math.min(320, Math.ceil(R.cellPx * 4)));
    const cv = $('#detailCanvas');
    cv.width = size; cv.height = size;
    const ctx = cv.getContext('2d');
    const id = ctx.createImageData(size, size);
    const cols = [pal.paperRgb].concat(pal.inkRgb);
    const counts = new Array(S.k + 1).fill(0);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const ow = R.ownerAt(x + 0.5, y + 0.5);
      counts[ow]++;
      const col = cols[ow], o = (y * size + x) * 4;
      id.data[o] = col[0]; id.data[o + 1] = col[1]; id.data[o + 2] = col[2]; id.data[o + 3] = 255;
    }
    ctx.putImageData(id, 0, 0);
    const tot = size * size;
    const chips = e.steps.map((s, i) => `<span class="chip" style="background:${pal.inks[i]}"></span>${TC.INK_LETTERS[i]} 目標 ${TC.pct(s, S.N)}%　實際 ${round((counts[i + 1] / tot) * 100, 1)}%`).join('\n');
    $('#swatchDetail .txt').innerHTML =
      `<b>${e.name}</b>\n${chips}\n紙 ${round((counts[0] / tot) * 100, 1)}%\n\n平均色 <span class="chip" style="background:${e.hex}"></span>${e.hex}${copy ? '（已複製）' : ''}\n` +
      `預覽：${S.dpi} dpi · ${S.lpi} lpi · ${S.angle}°\n每格 ${round(R.cellPx, 2)} px，圖為約 4×4 格實際像素`;
    $('#swatchDetail').hidden = false;
    if (copy && navigator.clipboard) navigator.clipboard.writeText(e.hex).catch(() => {});
  }

  /* ------------------------------------------------------- preview canvas */
  const wrap = $('#previewWrap');
  const cv = $('#previewCanvas');
  const ov = document.createElement('canvas');
  ov.id = 'overlayCanvas';
  ov.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;touch-action:none;';
  wrap.appendChild(ov);
  const view = { zoom: 0.2, panX: 0, panY: 0, fitted: false };
  let job = null;

  function sizeCanvases() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(wrap.clientWidth * dpr)), h = Math.max(1, Math.round(wrap.clientHeight * dpr));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; ov.width = w; ov.height = h; return true; }
    return false;
  }
  function fitView() {
    sizeCanvases();
    const { W, H } = outPx();
    const z = Math.min(cv.width / W, cv.height / H) * 0.94;
    view.zoom = z;
    view.panX = (cv.width - W * z) / 2;
    view.panY = (cv.height - H * z) / 2;
    view.fitted = true;
    requestRender();
  }
  function setZoom(nz, cx, cy) {
    nz = Math.max(0.002, Math.min(64, nz));
    if (cx === undefined) { cx = cv.width / 2; cy = cv.height / 2; }
    view.panX = cx - (cx - view.panX) * (nz / view.zoom);
    view.panY = cy - (cy - view.panY) * (nz / view.zoom);
    view.zoom = nz;
    requestRender();
  }

  function drawOverlay() {
    const ctx = ov.getContext('2d');
    ctx.clearRect(0, 0, ov.width, ov.height);
    const dpr = window.devicePixelRatio || 1;
    const { W, H } = outPx();
    const z = view.zoom;
    ctx.lineWidth = dpr;
    ctx.strokeStyle = 'rgba(255,255,255,.35)';
    ctx.strokeRect(Math.round(view.panX) - 0.5 * dpr, Math.round(view.panY) - 0.5 * dpr, W * z + dpr, H * z + dpr);
    if (img && (S.dragMode === 'move' || dragging)) {
      const s = srcScale();
      const x = view.panX + mmToPx(S.offXmm) * z, y = view.panY + mmToPx(S.offYmm) * z;
      ctx.setLineDash([6 * dpr, 4 * dpr]);
      ctx.strokeStyle = '#4f8cff';
      ctx.strokeRect(x, y, img.w * s * z, img.h * s * z);
      ctx.setLineDash([]);
    }
    $('#zoomLabel').textContent = (z >= 1 ? round(z * 100, 0) : round(z * 100, 1)) + '%';
  }

  function requestRender() {
    if (!pal || S.tab !== 'convert') return;
    if (job) job.cancel = true;
    const j = (job = { cancel: false });
    runRender(j);
  }

  async function runRender(j) {
    sizeCanvases();
    drawOverlay();
    const w = cv.width, h = cv.height;
    const ctx = cv.getContext('2d');
    const image = ctx.createImageData(w, h);
    const D = new Uint32Array(image.data.buffer); // little-endian RGBA
    const toU32 = (p) => 0xff000000 | ((p & 255) << 16) | (p & 0xff00) | ((p >> 16) & 255);
    const { W, H } = outPx();
    const z = view.zoom, panX = view.panX, panY = view.panY;
    const R = makeRenderer();
    const bg = packHex(S.previewBg);
    const WS = pack(23, 24, 26);
    const bgRgb = TC.hexToRgb(S.previewBg);
    let colorAt;
    if (S.viewMode === 'avg') {
      const E = pal.entries.map((e) => pack(e.rgb[0], e.rgb[1], e.rgb[2]));
      E[0] = bg;
      colorAt = (x, y) => E[R.entryAt(x, y)];
    } else if (S.viewMode === 'src' && img) {
      const sc = 1 / srcScale(), ox0 = mmToPx(S.offXmm), oy0 = mmToPx(S.offYmm), d = img.data.data, iw = img.w, ih = img.h;
      colorAt = (x, y) => {
        const sx = Math.floor((x - ox0) * sc), sy = Math.floor((y - oy0) * sc);
        if (sx < 0 || sy < 0 || sx >= iw || sy >= ih) return bg;
        const o = (sy * iw + sx) * 4, a = d[o + 3] / 255;
        return pack(Math.round(d[o] * a + bgRgb[0] * (1 - a)), Math.round(d[o + 1] * a + bgRgb[1] * (1 - a)), Math.round(d[o + 2] * a + bgRgb[2] * (1 - a)));
      };
    } else {
      const T = [bg].concat(pal.inkRgb.map((c) => pack(c[0], c[1], c[2])));
      colorAt = (x, y) => T[R.ownerAt(x, y)];
    }
    const LIN = TC.LIN;
    const pixels = w * h;
    const passes = [];
    passes.push({ b: pixels > 1.5e6 ? 4 : 2, ss: 1 });
    passes.push({ b: 1, ss: 1 });
    if (z < 0.98) passes.push({ b: 1, ss: Math.min(4, Math.ceil(1 / z)) });

    for (const p of passes) {
      const b = p.b, ss = p.ss;
      let y = 0;
      while (y < h) {
        const t0 = performance.now(), yStart = y;
        while (y < h && performance.now() - t0 < 16) {
          let lastPx = NaN, lastPy = NaN, last = 0;
          for (let x = 0; x < w; x += b) {
            let col;
            if (ss === 1) {
              const ox = (x + b / 2 - panX) / z, oy = (y + b / 2 - panY) / z;
              if (ox < 0 || oy < 0 || ox >= W || oy >= H) col = WS;
              else {
                const px = Math.floor(ox) + 0.5, py = Math.floor(oy) + 0.5;
                if (px === lastPx && py === lastPy) col = last;
                else { col = colorAt(px, py); lastPx = px; lastPy = py; last = col; }
              }
            } else {
              let r = 0, g = 0, bb = 0;
              for (let j2 = 0; j2 < ss; j2++) {
                const oy = (y + (j2 + 0.5) / ss - panY) / z;
                for (let i2 = 0; i2 < ss; i2++) {
                  const ox = (x + (i2 + 0.5) / ss - panX) / z;
                  const c = ox < 0 || oy < 0 || ox >= W || oy >= H ? WS : colorAt(Math.floor(ox) + 0.5, Math.floor(oy) + 0.5);
                  r += LIN[(c >> 16) & 255]; g += LIN[(c >> 8) & 255]; bb += LIN[c & 255];
                }
              }
              const n = ss * ss;
              col = pack(TC.lin2s(r / n), TC.lin2s(g / n), TC.lin2s(bb / n));
            }
            const u = toU32(col);
            if (b === 1) D[y * w + x] = u;
            else {
              const ye = Math.min(h, y + b), xe = Math.min(w, x + b);
              for (let yy = y; yy < ye; yy++) for (let xx = x; xx < xe; xx++) D[yy * w + xx] = u;
            }
          }
          y += b;
        }
        ctx.putImageData(image, 0, 0, 0, yStart, w, Math.min(h, y) - yStart);
        await nextFrame();
        if (j.cancel) return;
      }
    }
  }

  // pointer interaction
  let dragging = null, spaceDown = false;
  ov.addEventListener('pointerdown', (ev) => {
    ov.setPointerCapture(ev.pointerId);
    const move = S.dragMode === 'move' && !spaceDown && img;
    dragging = { x: ev.clientX, y: ev.clientY, move };
  });
  ov.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    const dpr = window.devicePixelRatio || 1;
    const dx = (ev.clientX - dragging.x) * dpr, dy = (ev.clientY - dragging.y) * dpr;
    dragging.x = ev.clientX; dragging.y = ev.clientY;
    if (dragging.move) {
      S.offXmm += pxToMm(dx / view.zoom);
      S.offYmm += pxToMm(dy / view.zoom);
      syncLayoutInputs();
    } else { view.panX += dx; view.panY += dy; }
    requestRender();
  });
  const endDrag = () => { if (dragging) { dragging = null; save(); drawOverlay(); } };
  ov.addEventListener('pointerup', endDrag);
  ov.addEventListener('pointercancel', endDrag);
  ov.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const dpr = window.devicePixelRatio || 1;
    const r = ov.getBoundingClientRect();
    setZoom(view.zoom * Math.exp(-ev.deltaY * 0.0015), (ev.clientX - r.left) * dpr, (ev.clientY - r.top) * dpr);
  }, { passive: false });
  ov.addEventListener('mousemove', (ev) => {
    if (!pal) return;
    const dpr = window.devicePixelRatio || 1;
    const r = ov.getBoundingClientRect();
    const ox = ((ev.clientX - r.left) * dpr - view.panX) / view.zoom, oy = ((ev.clientY - r.top) * dpr - view.panY) / view.zoom;
    const { W, H } = outPx();
    if (ox < 0 || oy < 0 || ox >= W || oy >= H) { $('#previewStatus').textContent = ' '; return; }
    const R = makeRenderer();
    const e = pal.entries[R.entryAt(Math.floor(ox) + 0.5, Math.floor(oy) + 0.5)];
    $('#previewStatus').textContent = `(${Math.floor(ox)}, ${Math.floor(oy)}) px　${round(pxToMm(ox), 1)}, ${round(pxToMm(oy), 1)} mm　→ ${describe(e)}`;
  });
  window.addEventListener('keydown', (ev) => {
    if (ev.code === 'Space' && !/INPUT|SELECT|TEXTAREA/.test(ev.target.tagName)) { spaceDown = true; ev.preventDefault(); }
  });
  window.addEventListener('keyup', (ev) => { if (ev.code === 'Space') spaceDown = false; });

  /* ---------------------------------------------------------- image I/O */
  function loadImageFile(file) {
    if (!file || !/^image\//.test(file.type)) return;
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => {
      const c = document.createElement('canvas');
      c.width = im.naturalWidth; c.height = im.naturalHeight;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(im, 0, 0);
      img = { name: file.name || '貼上的圖片', w: c.width, h: c.height, data: ctx.getImageData(0, 0, c.width, c.height) };
      URL.revokeObjectURL(url);
      reindex();
      if (S.sizePreset === 'src') applySizePreset('src');
      else fitImage(false);
      switchTab('convert');
      fitView();
    };
    im.onerror = () => { URL.revokeObjectURL(url); TC.notify('無法讀取這個圖片檔'); };
    im.src = url;
  }

  function updateImgInfo() {
    $('#dropHint').classList.toggle('hidden', !!img);
    if (!img) { $('#imgInfo').textContent = '尚未匯入圖片（也可直接拖放或貼上）'; return; }
    const m = imgMm();
    let t = `${img.name}\n${img.w}×${img.h} px（${round(m.w, 1)}×${round(m.h, 1)} mm @ ${S.srcDpi} dpi）· ${indexed.uniqueColors} 種顏色`;
    $('#imgInfo').innerHTML = '';
    $('#imgInfo').append(t);
    if (indexed.inexact > 0) {
      const p = (indexed.inexact / Math.max(1, indexed.opaque)) * 100;
      const s = document.createElement('span');
      s.className = 'warn';
      s.textContent = `\n⚠ ${round(p, p < 1 ? 2 : 1)}% 像素不是色表色，已對應到最接近的色表色（反鋸齒邊緣屬正常）`;
      $('#imgInfo').append(s);
    }
  }

  /* -------------------------------------------------------- layout tools */
  const PRESETS = { A4: [210, 297], A5: [148, 210], B4: [257, 364], B5: [182, 257], post: [100, 148] };
  function applySizePreset(p) {
    S.sizePreset = p;
    if (p === 'src') {
      if (img) { S.scale = 100; S.offXmm = 0; S.offYmm = 0; S.outWmm = (img.w / S.srcDpi) * 25.4; S.outHmm = (img.h / S.srcDpi) * 25.4; }
    } else if (PRESETS[p]) {
      let [w, hh] = PRESETS[p];
      if (S.outWmm > S.outHmm) [w, hh] = [hh, w];
      S.outWmm = w; S.outHmm = hh;
      if (img) fitImage(false);
    }
    syncLayoutInputs(); updateInfo(); save();
    if (S.tab === 'convert') fitView();
  }
  function fitImage(fill) {
    if (!img) return;
    const sw = mmToPx((img.w / S.srcDpi) * 25.4), sh = mmToPx((img.h / S.srcDpi) * 25.4);
    const { W, H } = outPx();
    const f = fill ? Math.max(W / sw, H / sh) : Math.min(W / sw, H / sh);
    S.scale = round(f * 100, 3);
    centerImage();
  }
  function centerImage() {
    if (!img) return;
    const m = imgMm();
    S.offXmm = (S.outWmm - m.w) / 2;
    S.offYmm = (S.outHmm - m.h) / 2;
  }

  /* ------------------------------------------------------------- export */
  async function exportHalftone() {
    if (!pal) return;
    const { W, H } = outPx();
    if (W > 32767 || H > 32767 || W * H > 250e6) {
      TC.notify(`輸出 ${W}×${H} px 超過瀏覽器畫布上限（單邊 32767、總計約 2.5 億像素），請降低解析度或尺寸。`);
      return;
    }
    const btn = $('#exportPNG');
    btn.disabled = true;
    const prog = $('#progress');
    prog.hidden = false;
    const setP = (p, t) => { prog.querySelector('.bar').style.setProperty('--p', p + '%'); prog.querySelector('span').textContent = t; };
    try {
      const R = makeRenderer();
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const ctx = c.getContext('2d');
      let bgU;
      if (S.outBg === 'transparent') bgU = 0;
      else { const b = TC.hexToRgb(S.outBg === 'white' ? '#ffffff' : S.previewBg); bgU = 0xff000000 | (b[2] << 16) | (b[1] << 8) | b[0]; }
      const T = new Uint32Array(S.k + 1);
      T[0] = bgU;
      pal.inkRgb.forEach((col, i) => { T[i + 1] = 0xff000000 | (col[2] << 16) | (col[1] << 8) | col[0]; });
      const band = Math.max(1, Math.floor(4e6 / W));
      for (let y0 = 0; y0 < H; y0 += band) {
        const bh = Math.min(band, H - y0);
        const id = ctx.createImageData(W, bh);
        const D = new Uint32Array(id.data.buffer);
        for (let y = 0; y < bh; y++) {
          const py = y0 + y + 0.5, row = y * W;
          for (let x = 0; x < W; x++) D[row + x] = T[R.ownerAt(x + 0.5, py)];
        }
        ctx.putImageData(id, 0, y0);
        setP(((y0 + bh) / H) * 90, `繪製 ${Math.round(((y0 + bh) / H) * 100)}%`);
        await nextFrame();
      }
      setP(95, '壓縮 PNG…');
      const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
      if (!blob) throw new Error('PNG 編碼失敗（圖片可能太大）');
      const out = await TC.pngWithDpi(blob, S.dpi);
      const base = img ? img.name.replace(/\.[^.]+$/, '') : 'screentone';
      TC.download(out, `${base}_${S.lpi}lpi_${S.dpi}dpi.png`);
      setP(100, `完成 ${W}×${H} px`);
    } catch (e) {
      TC.notify('輸出失敗：' + e.message);
      setP(0, '失敗');
    } finally {
      btn.disabled = false;
      setTimeout(() => { prog.hidden = true; }, 2500);
    }
  }

  /* ---------------------------------------------------------- info text */
  function updateInfo() {
    if (!pal) return;
    const cellPx = S.dpi / S.lpi;
    const levels = Math.floor(cellPx * cellPx) + 1;
    let t = `每格 ${round(cellPx, 2)} px（${round(25.4 / S.lpi, 3)} mm），可表現約 ${levels} 階`;
    if (levels < S.N + 1) t += `\n⚠ 少於色表的 ${S.N + 1} 階：相近的色會變成同樣的網點，請提高解析度或降低線數`;
    $('#dotInfo').textContent = t;
    const { W, H } = outPx();
    let o = `輸出 ${W}×${H} px（${round(S.outWmm, 1)}×${round(S.outHmm, 1)} mm）· ${round((W * H) / 1e6, 1)} MP`;
    if (W > 32767 || H > 32767 || W * H > 250e6) o += '\n⚠ 超過瀏覽器可輸出的大小';
    $('#outInfo').textContent = o;
    if (img) updateImgInfo();
  }

  /* -------------------------------------------------------- input wiring */
  function unitFromMm(mm) { return S.unit === 'px' ? Math.round(mmToPx(mm)) : S.unit === 'in' ? round(mm / 25.4, 3) : round(mm, 2); }
  function mmFromUnit(v) { return S.unit === 'px' ? pxToMm(v) : S.unit === 'in' ? v * 25.4 : v; }
  function syncLayoutInputs() {
    $('#outW').value = unitFromMm(S.outWmm);
    $('#outH').value = unitFromMm(S.outHmm);
    $('#unit').value = S.unit;
    $('#sizePreset').value = S.sizePreset;
    $('#scale').value = round(S.scale, 2);
    $('#offX').value = round(S.offXmm, 2);
    $('#offY').value = round(S.offYmm, 2);
  }
  function syncAll() {
    setSeg('#inkCount', S.k);
    for (let i = 0; i < 3; i++) {
      $('#ink' + i).value = S.inks[i];
      $('#ink' + i + 'hex').value = S.inks[i];
      $(`.row.ink[data-ink="${i}"]`).classList.toggle('hidden', i >= S.k);
    }
    $('#paper').value = S.paper; $('#paperhex').value = S.paper;
    const pre = ['20', '10', '7', '5', '4'].includes(String(S.N)) ? String(S.N) : 'custom';
    $('#divPreset').value = pre;
    $('#divCustom').value = S.N;
    $('#divCustom').style.display = pre === 'custom' ? '' : 'none';
    $('#dpi').value = S.dpi; $('#lpi').value = S.lpi; $('#angle').value = S.angle;
    setSeg('#applyMode', S.applyMode);
    $('#srcDpi').value = S.srcDpi;
    $('#previewBg').value = S.previewBg;
    $('#outBg').value = S.outBg;
    setSeg('#swatchMode', S.swatchMode);
    $('#swatchSize').value = S.swatch;
    setSeg('#viewMode', S.viewMode);
    setSeg('#dragMode', S.dragMode);
    ov.classList.toggle('moving', S.dragMode === 'move');
    syncLayoutInputs();
  }

  const paletteChanged = () => { save(); syncAll(); rebuildPalette(); if (selected >= 0) showDetail(false); };
  const dotsChanged = () => { save(); updateInfo(); requestRender(); if (selected >= 0) showDetail(false); };
  const layoutChanged = () => { save(); syncLayoutInputs(); updateInfo(); requestRender(); };

  onSeg('#inkCount', (v) => { S.k = +v; paletteChanged(); });
  for (let i = 0; i < 3; i++) {
    $('#ink' + i).addEventListener('input', (e) => { S.inks[i] = e.target.value; $('#ink' + i + 'hex').value = e.target.value; });
    $('#ink' + i).addEventListener('change', (e) => { S.inks[i] = e.target.value; paletteChanged(); });
    $('#ink' + i + 'hex').addEventListener('change', (e) => { if (isHex(e.target.value)) S.inks[i] = normHex(e.target.value); paletteChanged(); });
  }
  $('#paper').addEventListener('change', (e) => { S.paper = e.target.value; paletteChanged(); });
  $('#paperhex').addEventListener('change', (e) => { if (isHex(e.target.value)) S.paper = normHex(e.target.value); paletteChanged(); });
  $('#divPreset').addEventListener('change', (e) => {
    if (e.target.value === 'custom') { $('#divCustom').style.display = ''; $('#divCustom').focus(); return; }
    S.N = +e.target.value; paletteChanged();
  });
  $('#divCustom').addEventListener('change', (e) => {
    const v = Math.round(+e.target.value);
    if (v >= 1 && v <= 50) { S.N = v; paletteChanged(); }
    else e.target.value = S.N;
  });

  const numInput = (id, key, min, max, cb) => $(id).addEventListener('change', (e) => {
    const v = +e.target.value;
    if (isFinite(v) && v >= min && v <= max) { S[key] = v; cb(); } else e.target.value = S[key];
  });
  numInput('#dpi', 'dpi', 72, 4800, () => { syncLayoutInputs(); dotsChanged(); });
  numInput('#lpi', 'lpi', 5, 300, dotsChanged);
  numInput('#angle', 'angle', -360, 360, dotsChanged);
  const presetSel = (id, key, cb) => $(id).addEventListener('change', (e) => {
    if (e.target.value) { S[key] = +e.target.value; $('#' + key).value = S[key]; cb(); }
    e.target.value = '';
  });
  presetSel('#dpiPreset', 'dpi', () => { syncLayoutInputs(); dotsChanged(); });
  presetSel('#lpiPreset', 'lpi', dotsChanged);
  presetSel('#anglePreset', 'angle', dotsChanged);
  onSeg('#applyMode', (v) => { S.applyMode = v; setSeg('#applyMode', v); dotsChanged(); });

  numInput('#srcDpi', 'srcDpi', 10, 4800, () => { if (S.sizePreset === 'src') applySizePreset('src'); else layoutChanged(); updateImgInfo(); });
  $('#sizePreset').addEventListener('change', (e) => { if (e.target.value !== 'custom') applySizePreset(e.target.value); else { S.sizePreset = 'custom'; save(); } });
  const sizeInput = (id, key) => $(id).addEventListener('change', (e) => {
    const v = +e.target.value;
    if (isFinite(v) && v > 0) { S[key] = mmFromUnit(v); S.sizePreset = 'custom'; layoutChanged(); fitView(); } else syncLayoutInputs();
  });
  sizeInput('#outW', 'outWmm');
  sizeInput('#outH', 'outHmm');
  $('#unit').addEventListener('change', (e) => { S.unit = e.target.value; save(); syncLayoutInputs(); });
  $('#swapWH').addEventListener('click', () => { [S.outWmm, S.outHmm] = [S.outHmm, S.outWmm]; if (S.sizePreset === 'src') S.sizePreset = 'custom'; layoutChanged(); fitView(); });
  numInput('#scale', 'scale', 0.01, 100000, () => { if (S.sizePreset === 'src') S.sizePreset = 'custom'; layoutChanged(); updateImgInfo(); });
  $('#offX').addEventListener('change', (e) => { const v = +e.target.value; if (isFinite(v)) S.offXmm = v; layoutChanged(); });
  $('#offY').addEventListener('change', (e) => { const v = +e.target.value; if (isFinite(v)) S.offYmm = v; layoutChanged(); });
  $('#fitImg').addEventListener('click', () => { fitImage(false); layoutChanged(); updateImgInfo(); });
  $('#fillImg').addEventListener('click', () => { fitImage(true); layoutChanged(); updateImgInfo(); });
  $('#centerImg').addEventListener('click', () => { centerImage(); layoutChanged(); });
  $('#resetImg').addEventListener('click', () => { S.scale = 100; centerImage(); layoutChanged(); updateImgInfo(); });
  $('#cropToImg').addEventListener('click', () => {
    if (!img) return;
    const m = imgMm();
    S.outWmm = m.w; S.outHmm = m.h; S.offXmm = 0; S.offYmm = 0; S.sizePreset = 'custom';
    layoutChanged(); fitView();
  });
  $('#previewBg').addEventListener('input', (e) => { S.previewBg = e.target.value; save(); requestRender(); });
  $('#bgFromPaper').addEventListener('click', () => { S.previewBg = S.paper; $('#previewBg').value = S.paper; save(); requestRender(); });
  $('#outBg').addEventListener('change', (e) => { S.outBg = e.target.value; save(); });
  $('#exportPNG').addEventListener('click', exportHalftone);

  onSeg('#swatchMode', (v) => { S.swatchMode = v; setSeg('#swatchMode', v); save(); drawPalette(); });
  $('#swatchSize').addEventListener('input', (e) => { S.swatch = +e.target.value; save(); drawPalette(); });
  onSeg('#viewMode', (v) => { S.viewMode = v; setSeg('#viewMode', v); save(); requestRender(); });
  onSeg('#dragMode', (v) => { S.dragMode = v; setSeg('#dragMode', v); ov.classList.toggle('moving', v === 'move'); save(); drawOverlay(); });
  $('#zoomIn').addEventListener('click', () => setZoom(view.zoom * 1.5));
  $('#zoomOut').addEventListener('click', () => setZoom(view.zoom / 1.5));
  $('#zoom100').addEventListener('click', () => setZoom(1));
  $('#zoomFit').addEventListener('click', fitView);

  // palette export
  const baseName = () => `screentoner_${S.k}c_N${S.N}`;
  $('#expPNG').addEventListener('click', () => {
    const c = TC.renderSwatchSheet(pal, S.N > 20 ? 20 : 32, 2400);
    c.toBlob((b) => TC.download(b, baseName() + '.png'), 'image/png');
  });
  $('#expGPL').addEventListener('click', () => TC.download(TC.exportGPL(pal), baseName() + '.gpl'));
  $('#expACO').addEventListener('click', () => TC.download(TC.exportACO(pal), baseName() + '.aco'));
  $('#expASE').addEventListener('click', () => TC.download(TC.exportASE(pal), baseName() + '.ase'));
  $('#saveCfg').addEventListener('click', () => {
    const cfg = { app: 'screentoner', version: 1, k: S.k, inks: S.inks, paper: S.paper, N: S.N, dpi: S.dpi, lpi: S.lpi, angle: S.angle, applyMode: S.applyMode, srcDpi: S.srcDpi };
    TC.download(new Blob([JSON.stringify(cfg, null, 2)], { type: 'application/json' }), baseName() + '.json');
  });
  $('#loadCfg').addEventListener('click', () => $('#cfgFile').click());
  $('#cfgFile').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const cfg = JSON.parse(await f.text());
      if (cfg.app !== 'screentoner') throw new Error('不是 Screentoner 設定檔');
      for (const key of ['k', 'paper', 'N', 'dpi', 'lpi', 'angle', 'applyMode', 'srcDpi']) if (cfg[key] !== undefined) S[key] = cfg[key];
      if (Array.isArray(cfg.inks)) cfg.inks.forEach((c, i) => { if (i < 3 && isHex(c)) S.inks[i] = normHex(c); });
      S.k = Math.min(3, Math.max(1, S.k | 0));
      S.N = Math.min(50, Math.max(1, S.N | 0));
      paletteChanged();
      updateInfo();
    } catch (err) { TC.notify('載入失敗：' + err.message); }
  });

  // image import
  $('#openImg').addEventListener('click', () => $('#imgFile').click());
  $('#imgFile').addEventListener('change', (e) => { loadImageFile(e.target.files[0]); e.target.value = ''; });
  window.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragover'); });
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragover'); });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('dragover');
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) loadImageFile(f);
  });
  window.addEventListener('paste', (e) => {
    const it = Array.from(e.clipboardData ? e.clipboardData.items : []).find((i) => i.type.startsWith('image/'));
    if (it) loadImageFile(it.getAsFile());
  });

  // tabs
  function switchTab(t) {
    S.tab = t; save();
    $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + t));
    if (t === 'convert') { if (!view.fitted) fitView(); else requestRender(); }
    else drawPalette();
  }
  $$('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

  // resize
  let rzT = 0;
  new ResizeObserver(() => {
    clearTimeout(rzT);
    rzT = setTimeout(() => { if (S.tab === 'convert') { if (sizeCanvases()) requestRender(); } else drawPalette(); }, 60);
  }).observe($('#stage'));

  // debug / automation hook
  window.screentoner = {
    state: S, get palette() { return pal; }, get indexed() { return indexed; },
    loadImageFile, exportHalftone, switchTab, fitView, setZoom, makeRenderer,
  };

  // init
  syncAll();
  rebuildPalette();
  updateInfo();
  switchTab(S.tab === 'convert' ? 'convert' : 'palette');
})();
