/* Screentoner UI (single-screen workspace) */
(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const STORE = 'screentoner.v2';

  const DEF = {
    k: 2, inks: ['#222222', '#e0457b', '#2a8fd6'], paper: '#ffffff', N: 10, gain: 2.5,
    swatchMode: 'flat', cSlice: 0, showAllC: false,
    dpi: 600, lpi: 60, angle: 45, applyMode: 'cell',
    srcDpi: 350, sizePreset: 'src', outWmm: 182, outHmm: 257, unit: 'mm',
    scale: 100, offXmm: 0, offYmm: 0,
    previewBg: '#ffffff', outBg: 'preview', viewMode: 'dots', dragMode: 'pan',
  };
  let S = Object.assign({}, DEF);
  try { Object.assign(S, JSON.parse(localStorage.getItem(STORE) || '{}')); } catch (e) { /* storage unavailable */ }
  S.inks = (S.inks || DEF.inks).slice(0, 3);
  while (S.inks.length < 3) S.inks.push(DEF.inks[S.inks.length]);
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* ignore */ } };

  let pal = null;      // palette
  let img = null;      // {name, w, h, data: ImageData}
  let indexed = null;  // palette index map of img
  let selected = -1;   // locked swatch
  let hovered = -1;    // swatch under pointer

  /* ---------------------------------------------------------- helpers */
  const isHex = (v) => /^#?[0-9a-f]{6}$/i.test(String(v).trim());
  const normHex = (v) => '#' + String(v).trim().replace('#', '').toLowerCase();
  const pack = (r, g, b) => (r << 16) | (g << 8) | b;
  const packHex = (h) => { const c = TC.hexToRgb(h); return pack(c[0], c[1], c[2]); };
  const round = (v, d) => { const m = Math.pow(10, d); return Math.round(v * m) / m; };
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
  const mmToPx = (mm) => (mm / 25.4) * S.dpi;
  const pxToMm = (px) => (px / S.dpi) * 25.4;
  const outPx = () => ({ W: Math.max(1, Math.round(mmToPx(S.outWmm))), H: Math.max(1, Math.round(mmToPx(S.outHmm))) });
  const srcScale = () => (S.dpi / S.srcDpi) * (S.scale / 100);
  const imgMm = () => img ? { w: (img.w / S.srcDpi) * 25.4 * (S.scale / 100), h: (img.h / S.srcDpi) * 25.4 * (S.scale / 100) } : null;
  const dpr = () => window.devicePixelRatio || 1;
  function debounce(fn, ms) { let t = 0; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

  function setSeg(sel, v) { $$(sel + ' button').forEach((b) => b.classList.toggle('on', b.dataset.v === String(v))); }
  function onSeg(sel, fn) { $$(sel + ' button').forEach((b) => b.addEventListener('click', () => { setSeg(sel, b.dataset.v); fn(b.dataset.v); })); }

  function makeRenderer(extra) {
    return TC.makeRenderer(Object.assign({
      pal, dpi: S.dpi, lpi: S.lpi, angle: S.angle, cellMode: S.applyMode === 'cell',
      src: indexed ? { w: indexed.w, h: indexed.h, idx: indexed.idx } : null,
      scale: srcScale(), offX: mmToPx(S.offXmm), offY: mmToPx(S.offYmm), printSim: S.viewMode === 'press',
    }, extra || {}));
  }

  /* ------------------------------------------- number + slider control */
  /**
   * o: host, label, min, max (number or fn, in stored units), step, log, digits,
   *    unit (string or fn), get(), set(v, final), toDisp/fromDisp (display units),
   *    hardMin/hardMax (typed values may go beyond the slider), presets [{label, v}]
   */
  const controls = [];
  let uid = 0;
  function numCtl(o) {
    const id = 'n' + (++uid);
    const val = (x) => (typeof x === 'function' ? x() : x);
    const toD = o.toDisp || ((v) => v), fromD = o.fromDisp || ((v) => v);
    const dig = () => (o.digits === undefined ? 2 : val(o.digits));
    const el = document.createElement('div');
    el.className = 'ctl';
    el.innerHTML = `<div class="ctl-top"><label for="${id}"></label><span class="presets"></span>` +
      `<span class="numbox"><input type="number" id="${id}" step="any" inputmode="decimal"><span class="u"></span></span></div>` +
      `<input type="range" class="bar" min="0" max="1000" step="1">`;
    el.querySelector('label').textContent = o.label;
    el.querySelector('.bar').setAttribute('aria-label', o.label);
    const num = el.querySelector('input[type=number]'), bar = el.querySelector('.bar'), u = el.querySelector('.u');
    const pre = el.querySelector('.presets');
    (o.presets || []).forEach((p) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = p.label; b.dataset.v = p.v;
      b.addEventListener('click', () => { o.set(p.v, true); update(); });
      pre.appendChild(b);
    });
    const lo = () => val(o.min), hi = () => val(o.max);
    function pos2val(p) {
      const t = p / 1000, a = lo(), b = hi();
      let v = o.log ? Math.exp(Math.log(a) + t * (Math.log(b) - Math.log(a))) : a + t * (b - a);
      if (o.step) v = Math.round(v / o.step) * o.step;
      return clamp(v, a, b);
    }
    function val2pos(v) {
      const a = lo(), b = hi();
      if (b <= a) return 0;
      const t = o.log ? (Math.log(clamp(v, a, b)) - Math.log(a)) / (Math.log(b) - Math.log(a)) : (clamp(v, a, b) - a) / (b - a);
      return Math.round(t * 1000);
    }
    function paint(v) {
      const p = val2pos(v);
      bar.value = p;
      bar.style.setProperty('--p', p / 10 + '%');
      pre.querySelectorAll('button').forEach((b) => b.classList.toggle('on', Math.abs(+b.dataset.v - v) < 1e-6));
    }
    function update() {
      const v = o.get();
      if (document.activeElement !== num) num.value = round(toD(v), dig());
      u.textContent = val(o.unit) || '';
      paint(v);
    }
    bar.addEventListener('input', () => {
      const v = pos2val(+bar.value);
      o.set(v, false);
      num.value = round(toD(v), dig());
      bar.style.setProperty('--p', bar.value / 10 + '%');
    });
    bar.addEventListener('change', () => { o.set(pos2val(+bar.value), true); update(); });
    num.addEventListener('change', () => {
      if (num.value === '' || !isFinite(+num.value)) { update(); return; }
      let v = fromD(+num.value);
      const hmin = o.hardMin !== undefined ? val(o.hardMin) : lo(), hmax = o.hardMax !== undefined ? val(o.hardMax) : hi();
      v = clamp(v, hmin, hmax);
      if (o.step) v = Math.round(v / o.step) * o.step;
      o.set(v, true);
      num.blur();
      update();
    });
    num.addEventListener('keydown', (e) => { if (e.key === 'Enter') num.blur(); });
    o.host.appendChild(el);
    const c = { update, el };
    controls.push(c);
    return c;
  }
  const updateControls = () => controls.forEach((c) => c.update());

  /* ------------------------------------------------------------ inks */
  function renderInks() {
    const box = $('#inkList');
    box.innerHTML = '';
    const row = (tag, value, onSet, removable, cls) => {
      const r = document.createElement('div');
      r.className = 'ink' + (cls ? ' ' + cls : '');
      r.innerHTML = `<span class="tag"></span><input type="color"><input type="text" class="hex" maxlength="7" spellcheck="false"><span></span>`;
      r.querySelector('.tag').textContent = tag;
      const cp = r.querySelector('input[type=color]'), hx = r.querySelector('.hex');
      cp.value = value; hx.value = value;
      cp.setAttribute('aria-label', tag + ' 顏色');
      hx.setAttribute('aria-label', tag + ' 色碼');
      cp.addEventListener('input', () => { hx.value = cp.value; onSet(cp.value, false); });
      cp.addEventListener('change', () => onSet(cp.value, true));
      hx.addEventListener('change', () => { if (isHex(hx.value)) { cp.value = normHex(hx.value); hx.value = cp.value; onSet(cp.value, true); } else hx.value = cp.value; });
      if (removable) {
        const b = document.createElement('button');
        b.className = 'rm'; b.type = 'button'; b.title = '移除這個墨色'; b.textContent = '×';
        b.addEventListener('click', removable);
        r.lastElementChild.replaceWith(b);
      }
      box.appendChild(r);
    };
    for (let i = 0; i < S.k; i++) {
      row(TC.INK_LETTERS[i], S.inks[i], (v, fin) => { S.inks[i] = v; paletteChanged(fin); },
        S.k > 1 ? () => { const [c] = S.inks.splice(i, 1); S.inks.push(c); S.k--; selected = -1; renderInks(); paletteChanged(true); } : null);
    }
    if (S.k < 3) {
      const add = document.createElement('button');
      add.className = 'addink'; add.type = 'button';
      add.textContent = `＋ 加入 ${TC.INK_LETTERS[S.k]} 色（最多 3 色）`;
      add.addEventListener('click', () => { S.k++; selected = -1; renderInks(); paletteChanged(true); });
      box.appendChild(add);
    }
    row('紙', S.paper, (v, fin) => { S.paper = v; paletteChanged(fin); }, null, 'paper');
  }

  /* ------------------------------------------------------- palette */
  function rebuildPalette() {
    pal = TC.buildPalette({ inks: S.inks.slice(0, S.k), paper: S.paper, N: S.N, gain: S.gain });
    S.cSlice = clamp(S.cSlice, 0, S.N);
    if (selected >= pal.entries.length) selected = -1;
    hovered = -1;
    $('#palCount').textContent = `${pal.entries.length} 色` + (pal.dup ? `（${pal.dup} 組重複）` : '');
    $('#sliceBox').hidden = S.k !== 3;
  }
  const reindexSoon = debounce(() => { reindex(); requestRender(); }, 180);
  function paletteChanged(final) {
    rebuildPalette();
    drawPalette();
    showDetail();
    updateControls();
    if (final) { save(); reindex(); requestRender(); } else reindexSoon();
    updateInfo();
  }
  function reindex() { indexed = img ? TC.indexImage(pal, img.data) : null; updateImgCard(); }

  const pc = $('#palCanvas');
  let pl = null; // palette layout for the panel
  function palLayout() {
    const avail = $('#palWrap').clientWidth - 16;
    const N = S.N, k = S.k;
    const labelW = k > 1 ? 30 : 0, labelH = 15, headH = 20;
    const slices = k === 3 ? (S.showAllC ? Array.from({ length: N + 1 }, (_, i) => i) : [S.cSlice]) : [0];
    const widest = N - slices[0] + 1;
    const sw = clamp(Math.floor((avail - labelW) / widest), 4, 40);
    const sh = k === 1 ? Math.max(sw, 40) : sw;
    const L = { sw, sh, labelW, cells: [], labels: [], heads: [], w: labelW + widest * sw, h: 0 };
    const every = Math.max(1, Math.ceil(24 / sw));
    let y = 0;
    for (const c of slices) {
      if (k === 3 && S.showAllC) { L.heads.push({ y, c }); y += headH; }
      const cols = N - c + 1;
      for (let a = 0; a < cols; a += every) L.labels.push({ x: labelW + a * sw + sw / 2, y: y + labelH / 2, t: TC.pct(a, N), al: 'center' });
      y += labelH;
      const top = y;
      pal.entries.forEach((e, i) => {
        if (k === 3 && e.steps[2] !== c) return;
        const row = k === 1 ? 0 : e.steps[1];
        L.cells.push({ i, x: labelW + e.steps[0] * sw, y: top + row * sh });
      });
      if (k > 1) for (let b = 0; b < cols; b += every) L.labels.push({ x: labelW - 5, y: top + b * sh + sh / 2, t: TC.pct(b, N), al: 'right' });
      y = top + (k === 1 ? 1 : cols) * sh + (slices.length > 1 ? 12 : 0);
    }
    L.h = y;
    return L;
  }

  function drawPalette() {
    if (!pal) return;
    pl = palLayout();
    const d = dpr();
    pc.width = Math.ceil(pl.w * d); pc.height = Math.ceil(pl.h * d);
    pc.style.width = pl.w + 'px'; pc.style.height = pl.h + 'px';
    const ctx = pc.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, pc.width, pc.height);
    const { sw, sh } = pl;
    if (S.swatchMode === 'dots') {
      // seamless dot texture on integer device-pixel edges so neighbours meet exactly
      const cols = [pal.paperRgb].concat(pal.inkRgb);
      const Sd = Math.max(3, Math.round(Math.min(sw, sh) * d / 2));
      for (const c of pl.cells) {
        const x0 = Math.round(c.x * d), y0 = Math.round(c.y * d), x1 = Math.round((c.x + sw) * d), y1 = Math.round((c.y + sh) * d);
        const w = x1 - x0, h = y1 - y0;
        if (w <= 0 || h <= 0) continue;
        const pat = TC.getPattern(Sd, pal.entries[c.i].fracs);
        const id = ctx.createImageData(w, h), D = id.data;
        for (let y = 0; y < h; y++) {
          const rr = (y % Sd) * Sd;
          for (let x = 0; x < w; x++) {
            const col = cols[pat[rr + (x % Sd)]], o = (y * w + x) * 4;
            D[o] = col[0]; D[o + 1] = col[1]; D[o + 2] = col[2]; D[o + 3] = 255;
          }
        }
        ctx.putImageData(id, x0, y0);
      }
    } else {
      for (const c of pl.cells) {
        const x0 = Math.round(c.x * d), y0 = Math.round(c.y * d);
        ctx.fillStyle = pal.entries[c.i].hex;
        ctx.fillRect(x0, y0, Math.round((c.x + sw) * d) - x0, Math.round((c.y + sh) * d) - y0);
      }
    }
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.textBaseline = 'middle';
    ctx.font = '500 10px "Inter Tight", system-ui, sans-serif';
    ctx.fillStyle = '#6c7077';
    for (const l of pl.labels) { ctx.textAlign = l.al; ctx.fillText(l.t, l.x, l.y); }
    ctx.font = '600 11px "Inter Tight", system-ui, sans-serif';
    ctx.textAlign = 'left';
    for (const h of pl.heads) {
      ctx.fillStyle = pal.inks[2]; ctx.fillRect(pl.labelW, h.y + 5, 10, 10);
      ctx.fillStyle = '#9a9da3'; ctx.fillText(`C ${TC.pct(h.c, S.N)}%`, pl.labelW + 15, h.y + 10);
    }
    const mark = (i, color, wid) => {
      const c = pl.cells.find((q) => q.i === i);
      if (!c) return;
      ctx.lineWidth = wid; ctx.strokeStyle = '#000';
      ctx.strokeRect(c.x - wid / 2, c.y - wid / 2, sw + wid, sh + wid);
      ctx.lineWidth = wid / 2; ctx.strokeStyle = color;
      ctx.strokeRect(c.x - wid / 4, c.y - wid / 4, sw + wid / 2, sh + wid / 2);
    };
    if (hovered >= 0 && hovered !== selected) mark(hovered, '#ffffff', 2);
    if (selected >= 0) mark(selected, '#ff5a1f', 3);
  }

  function hitSwatch(ev) {
    if (!pl) return -1;
    const r = pc.getBoundingClientRect();
    const x = ev.clientX - r.left, y = ev.clientY - r.top;
    for (const c of pl.cells) if (x >= c.x && y >= c.y && x < c.x + pl.sw && y < c.y + pl.sh) return c.i;
    return -1;
  }
  pc.addEventListener('mousemove', (ev) => { const i = hitSwatch(ev); if (i !== hovered) { hovered = i; drawPalette(); showDetail(); } });
  pc.addEventListener('mouseleave', () => { hovered = -1; drawPalette(); showDetail(); });
  pc.addEventListener('click', (ev) => {
    const i = hitSwatch(ev);
    if (i < 0) return;
    selected = selected === i ? -1 : i;
    drawPalette(); showDetail();
    if (selected >= 0) copyHex();
  });
  function copyHex() {
    const e = pal.entries[selected >= 0 ? selected : hovered];
    if (!e) return;
    if (navigator.clipboard) navigator.clipboard.writeText(e.hex).then(() => TC.notify('已複製 ' + e.hex, 1800), () => {});
  }
  $('#dCopy').addEventListener('click', copyHex);

  function showDetail() {
    const i = hovered >= 0 ? hovered : selected;
    const cv = $('#detailCanvas'), ctx = cv.getContext('2d');
    if (i < 0 || !pal) {
      $('#dName').textContent = '滑過色表看數值，點一下鎖定';
      $('#dInks').textContent = `預覽條件：${S.lpi} lpi · ${S.dpi} dpi · ${S.angle}°`;
      $('#dHex').textContent = '—'; $('#dChip').style.background = 'transparent';
      $('#dCopy').disabled = true;
      ctx.clearRect(0, 0, cv.width, cv.height);
      return;
    }
    const e = pal.entries[i];
    const R = makeRenderer({ constEntry: i, printSim: false });
    const size = clamp(Math.ceil(R.cellPx * 4), 8, 256);
    cv.width = size; cv.height = size;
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
    $('#dName').textContent = `檔案 ${round(e.total * 100, 1)}% → 印出約 ${round(e.printTotal * 100, 1)}%` + (i === selected ? '　已鎖定' : '');
    const box = $('#dInks');
    box.innerHTML = '';
    e.steps.forEach((s, j) => {
      const line = document.createElement('div');
      const chip = document.createElement('span');
      chip.className = 'chip'; chip.style.background = pal.inks[j];
      line.append(chip, `${TC.INK_LETTERS[j]} ${TC.pct(s, S.N)}%　（實際 ${round((counts[j + 1] / tot) * 100, 1)}%）`);
      box.appendChild(line);
    });
    $('#dHex').textContent = e.hex;
    $('#dChip').style.background = e.hex;
    $('#dCopy').disabled = false;
  }

  /* ------------------------------------------------------- preview */
  const wrap = $('#previewWrap');
  const cv = $('#previewCanvas');
  const ov = document.createElement('canvas');
  ov.id = 'overlayCanvas';
  wrap.insertBefore(ov, cv.nextSibling);
  const view = { zoom: 0.2, panX: 0, panY: 0, fitted: false };
  let job = null, dragging = null, spaceDown = false;

  function sizeCanvases() {
    const w = Math.max(1, Math.round(wrap.clientWidth * dpr())), h = Math.max(1, Math.round(wrap.clientHeight * dpr()));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; ov.width = w; ov.height = h; return true; }
    return false;
  }
  function fitView() {
    sizeCanvases();
    const { W, H } = outPx();
    const padTop = img ? 84 * dpr() : 24 * dpr(), padBottom = 64 * dpr();
    const z = Math.min((cv.width - 48 * dpr()) / W, (cv.height - padTop - padBottom) / H);
    view.zoom = Math.max(0.001, z);
    view.panX = (cv.width - W * view.zoom) / 2;
    view.panY = padTop + (cv.height - padTop - padBottom - H * view.zoom) / 2;
    view.fitted = true;
    requestRender();
  }
  function setZoom(nz, cx, cy) {
    nz = clamp(nz, 0.002, 64);
    if (cx === undefined) { cx = cv.width / 2; cy = cv.height / 2; }
    view.panX = cx - (cx - view.panX) * (nz / view.zoom);
    view.panY = cy - (cy - view.panY) * (nz / view.zoom);
    view.zoom = nz;
    requestRender();
  }

  function drawOverlay() {
    const ctx = ov.getContext('2d');
    ctx.clearRect(0, 0, ov.width, ov.height);
    const d = dpr(), { W, H } = outPx(), z = view.zoom;
    $('#zoomLabel').textContent = (z >= 1 ? round(z * 100, 0) : round(z * 100, 1)) + '%';
    if (!img) return;
    ctx.lineWidth = d;
    ctx.strokeStyle = 'rgba(255,255,255,.18)';
    ctx.strokeRect(Math.round(view.panX) - 0.5 * d, Math.round(view.panY) - 0.5 * d, Math.round(W * z) + d, Math.round(H * z) + d);
    if (S.dragMode === 'move' || (dragging && dragging.move)) {
      const s = srcScale();
      ctx.setLineDash([6 * d, 4 * d]);
      ctx.strokeStyle = '#ff5a1f';
      ctx.strokeRect(view.panX + mmToPx(S.offXmm) * z, view.panY + mmToPx(S.offYmm) * z, img.w * s * z, img.h * s * z);
      ctx.setLineDash([]);
    }
  }

  function requestRender() {
    if (!pal) return;
    if (job) job.cancel = true;
    const j = (job = { cancel: false });
    runRender(j);
  }

  async function runRender(j) {
    sizeCanvases();
    drawOverlay();
    const w = cv.width, h = cv.height;
    const ctx = cv.getContext('2d');
    if (!img) { ctx.clearRect(0, 0, w, h); return; }
    const image = ctx.createImageData(w, h);
    const D = new Uint32Array(image.data.buffer);
    const toU32 = (p) => 0xff000000 | ((p & 255) << 16) | (p & 0xff00) | ((p >> 16) & 255);
    const { W, H } = outPx();
    const z = view.zoom, panX = view.panX, panY = view.panY;
    const R = makeRenderer();
    const bg = packHex(S.previewBg), WS = pack(19, 20, 22), bgRgb = TC.hexToRgb(S.previewBg);
    let colorAt;
    if (S.viewMode === 'avg') {
      const E = pal.entries.map((e) => pack(e.rgb[0], e.rgb[1], e.rgb[2]));
      E[0] = bg;
      colorAt = (x, y) => E[R.entryAt(x, y)];
    } else if (S.viewMode === 'src') {
      const sc = 1 / srcScale(), ox0 = mmToPx(S.offXmm), oy0 = mmToPx(S.offYmm), dd = img.data.data, iw = img.w, ih = img.h;
      colorAt = (x, y) => {
        const sx = Math.floor((x - ox0) * sc), sy = Math.floor((y - oy0) * sc);
        if (sx < 0 || sy < 0 || sx >= iw || sy >= ih) return bg;
        const o = (sy * iw + sx) * 4, a = dd[o + 3] / 255;
        return pack(Math.round(dd[o] * a + bgRgb[0] * (1 - a)), Math.round(dd[o + 1] * a + bgRgb[1] * (1 - a)), Math.round(dd[o + 2] * a + bgRgb[2] * (1 - a)));
      };
    } else {
      const T = [bg].concat(pal.inkRgb.map((c) => pack(c[0], c[1], c[2])));
      colorAt = (x, y) => T[R.ownerAt(x, y)];
    }
    const LIN = TC.LIN;
    const passes = [{ b: w * h > 1.5e6 ? 4 : 2, ss: 1 }, { b: 1, ss: 1 }];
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

  // pointer
  ov.addEventListener('pointerdown', (ev) => {
    if (!img) return;
    ov.setPointerCapture(ev.pointerId);
    dragging = { x: ev.clientX, y: ev.clientY, move: S.dragMode === 'move' && !spaceDown };
    ov.classList.add('grabbing');
  });
  ov.addEventListener('pointermove', (ev) => {
    if (dragging) {
      const dx = (ev.clientX - dragging.x) * dpr(), dy = (ev.clientY - dragging.y) * dpr();
      dragging.x = ev.clientX; dragging.y = ev.clientY;
      if (dragging.move) { S.offXmm += pxToMm(dx / view.zoom); S.offYmm += pxToMm(dy / view.zoom); updateControls(); }
      else { view.panX += dx; view.panY += dy; }
      requestRender();
      return;
    }
    if (!img) return;
    const r = ov.getBoundingClientRect();
    const ox = ((ev.clientX - r.left) * dpr() - view.panX) / view.zoom, oy = ((ev.clientY - r.top) * dpr() - view.panY) / view.zoom;
    const { W, H } = outPx();
    if (ox < 0 || oy < 0 || ox >= W || oy >= H) { setStatus(); return; }
    const e = pal.entries[makeRenderer().entryAt(Math.floor(ox) + 0.5, Math.floor(oy) + 0.5)];
    const parts = e.steps.map((s, i) => `${TC.INK_LETTERS[i]} ${TC.pct(s, S.N)}%`).join(' · ');
    $('#status').textContent = `${round(pxToMm(ox), 1)}, ${round(pxToMm(oy), 1)} mm　(${Math.floor(ox)}, ${Math.floor(oy)} px)　→　${e.total === 0 ? '紙（無墨）' : parts}`;
  });
  const endDrag = () => { if (dragging) { dragging = null; ov.classList.remove('grabbing'); save(); drawOverlay(); } };
  ov.addEventListener('pointerup', endDrag);
  ov.addEventListener('pointercancel', endDrag);
  ov.addEventListener('mouseleave', () => setStatus());
  ov.addEventListener('wheel', (ev) => {
    if (!img) return;
    ev.preventDefault();
    const r = ov.getBoundingClientRect();
    setZoom(view.zoom * Math.exp(-ev.deltaY * 0.0015), (ev.clientX - r.left) * dpr(), (ev.clientY - r.top) * dpr());
  }, { passive: false });
  function setStatus() {
    $('#status').textContent = img ? '滾輪縮放 · 空白鍵＋拖曳平移 · 0 整頁 · 1 為 1:1' : '尚未放入圖片';
  }
  window.addEventListener('keydown', (ev) => {
    if (/INPUT|TEXTAREA/.test(ev.target.tagName)) return;
    if (ev.code === 'Space') { spaceDown = true; ev.preventDefault(); }
    else if (!img) return;
    else if (ev.key === '0') fitView();
    else if (ev.key === '1') setZoom(1);
    else if (ev.key === '+' || ev.key === '=') setZoom(view.zoom * 1.5);
    else if (ev.key === '-') setZoom(view.zoom / 1.5);
  });
  window.addEventListener('keyup', (ev) => { if (ev.code === 'Space') spaceDown = false; });

  /* ------------------------------------------------------- image */
  function loadImageFile(file) {
    if (!file || !/^image\//.test(file.type)) { if (file) TC.notify('這不是圖片檔'); return; }
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => {
      const c = document.createElement('canvas');
      c.width = im.naturalWidth; c.height = im.naturalHeight;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(im, 0, 0);
      img = { name: file.name || '貼上的圖片', w: c.width, h: c.height, data: ctx.getImageData(0, 0, c.width, c.height) };
      URL.revokeObjectURL(url);
      const th = $('#thumb'), tctx = th.getContext('2d'), f = Math.min(64 / img.w, 64 / img.h);
      tctx.clearRect(0, 0, 64, 64);
      tctx.drawImage(c, (64 - img.w * f) / 2, (64 - img.h * f) / 2, img.w * f, img.h * f);
      reindex();
      if (S.sizePreset === 'src') applySizePreset('src', true);
      else fitImage(false);
      syncSizeChips(); updateControls(); updateInfo(); save();
      fitView();
    };
    im.onerror = () => { URL.revokeObjectURL(url); TC.notify('無法讀取這個圖片檔'); };
    im.src = url;
  }
  function removeImage() {
    img = null; indexed = null;
    updateImgCard(); updateInfo(); requestRender();
  }
  function updateImgCard() {
    document.body.classList.toggle('hasimg', !!img);
    $('#dropzone').hidden = !!img;
    $('#imgCard').hidden = !img;
    $('#viewbar').hidden = !img;
    $('#exportPNG').disabled = !img;
    setStatus();
    if (!img) return;
    const m = imgMm();
    $('#imName').textContent = img.name;
    $('#imName').title = img.name;
    $('#imSize').textContent = `${img.w}×${img.h} px · ${round(m.w, 1)}×${round(m.h, 1)} mm · ${indexed ? indexed.uniqueColors : 0} 種顏色`;
    let warn = '';
    if (indexed && indexed.inexact > 0) {
      const p = (indexed.inexact / Math.max(1, indexed.opaque)) * 100;
      warn = `${round(p, p < 1 ? 2 : 1)}% 像素不在色表內，已就近對應`;
    }
    $('#imWarn').textContent = warn;
  }

  /* ------------------------------------------------------ layout */
  const PRESETS = [
    { id: 'src', label: '同原圖' }, { id: 'A4', label: 'A4', s: [210, 297] }, { id: 'B4', label: 'B4', s: [257, 364] },
    { id: 'A5', label: 'A5', s: [148, 210] }, { id: 'B5', label: 'B5', s: [182, 257] }, { id: 'post', label: '明信片', s: [100, 148] },
    { id: 'rot', label: '⟲ 直/橫' },
  ];
  function renderSizeChips() {
    const box = $('#sizeChips');
    box.innerHTML = '';
    for (const p of PRESETS) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = p.label; b.dataset.id = p.id;
      b.addEventListener('click', () => {
        if (p.id === 'rot') {
          [S.outWmm, S.outHmm] = [S.outHmm, S.outWmm];
          if (S.sizePreset === 'src') S.sizePreset = 'custom';
          if (img) fitImage(false);
          layoutChanged(true); fitView();
        } else applySizePreset(p.id);
      });
      box.appendChild(b);
    }
    syncSizeChips();
  }
  function syncSizeChips() { $$('#sizeChips button').forEach((b) => b.classList.toggle('on', b.dataset.id === S.sizePreset)); }
  function applySizePreset(id, quiet) {
    S.sizePreset = id;
    const p = PRESETS.find((q) => q.id === id);
    if (id === 'src') {
      if (img) { S.scale = 100; S.offXmm = 0; S.offYmm = 0; S.outWmm = (img.w / S.srcDpi) * 25.4; S.outHmm = (img.h / S.srcDpi) * 25.4; }
    } else if (p && p.s) {
      let [w, h] = p.s;
      if (S.outWmm > S.outHmm) [w, h] = [h, w];
      S.outWmm = w; S.outHmm = h;
      if (img) fitImage(false);
    }
    if (!quiet) { layoutChanged(true); fitView(); }
  }
  function fitImage(fill) {
    if (!img) return;
    const sw = mmToPx((img.w / S.srcDpi) * 25.4), sh = mmToPx((img.h / S.srcDpi) * 25.4);
    const { W, H } = outPx();
    S.scale = round((fill ? Math.max(W / sw, H / sh) : Math.min(W / sw, H / sh)) * 100, 3);
    centerImage();
  }
  function centerImage() {
    if (!img) return;
    const m = imgMm();
    S.offXmm = (S.outWmm - m.w) / 2;
    S.offYmm = (S.outHmm - m.h) / 2;
  }
  const renderSoon = debounce(() => requestRender(), 30);
  function layoutChanged(final) {
    syncSizeChips(); updateControls(); updateInfo(); updateImgCard();
    if (final) { save(); requestRender(); } else renderSoon();
  }
  const dotsChanged = (final) => { updateInfo(); showDetail(); if (final) save(); renderSoon(); };

  /* ------------------------------------------------------ export */
  async function exportHalftone() {
    if (!pal || !img) return;
    const { W, H } = outPx();
    if (W > 32767 || H > 32767 || W * H > 250e6) { TC.notify(`輸出 ${W}×${H} px 超過瀏覽器上限，請降低解析度或尺寸`); return; }
    const btn = $('#exportPNG'), prog = $('#progress');
    btn.disabled = true; prog.hidden = false;
    const setP = (p, t) => { prog.querySelector('.bar').style.setProperty('--p', p + '%'); prog.querySelector('span').textContent = t; };
    try {
      const R = makeRenderer({ printSim: false }); // the file always carries the nominal dots
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const ctx = c.getContext('2d');
      let bgU = 0;
      if (S.outBg !== 'transparent') { const b = TC.hexToRgb(S.outBg === 'white' ? '#ffffff' : S.previewBg); bgU = 0xff000000 | (b[2] << 16) | (b[1] << 8) | b[0]; }
      const T = new Uint32Array(S.k + 1);
      T[0] = bgU;
      pal.inkRgb.forEach((col, i) => { T[i + 1] = 0xff000000 | (col[2] << 16) | (col[1] << 8) | col[0]; });
      const band = Math.max(1, Math.floor(4e6 / W));
      for (let y0 = 0; y0 < H; y0 += band) {
        const bh = Math.min(band, H - y0);
        const id = ctx.createImageData(W, bh), D = new Uint32Array(id.data.buffer);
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
      await TC.download(out, `${img.name.replace(/\.[^.]+$/, '')}_${S.lpi}lpi_${S.dpi}dpi.png`);
      setP(100, `完成 ${W}×${H} px`);
    } catch (e) {
      TC.notify('輸出失敗：' + e.message);
      setP(0, '失敗');
    } finally {
      btn.disabled = !img;
      setTimeout(() => { prog.hidden = true; }, 2500);
    }
  }

  /* ------------------------------------------------------ info */
  function updateInfo() {
    if (!pal) return;
    const cellPx = S.dpi / S.lpi, levels = Math.floor(cellPx * cellPx) + 1;
    const el = $('#dotInfo');
    el.textContent = `網點格 ${round(cellPx, 2)} px（${round(25.4 / S.lpi, 3)} mm），每格可分 ${levels} 階`;
    if (levels < S.N + 1) {
      const s = document.createElement('span');
      s.className = 'warn';
      s.textContent = `\n少於色表的 ${S.N + 1} 階，相近色會變成一樣的網點：提高解析度或降低線數`;
      el.appendChild(s);
    }
    const { W, H } = outPx();
    let o = `${W} × ${H} px · ${round(S.outWmm, 1)} × ${round(S.outHmm, 1)} mm · ${S.dpi} dpi`;
    if (W > 32767 || H > 32767 || W * H > 250e6) o += '\n超過瀏覽器可輸出的大小';
    $('#outInfo').textContent = img ? o : '放入圖片後即可輸出';
  }

  /* ------------------------------------------------------ build controls */
  const unitTo = (mm) => (S.unit === 'px' ? mmToPx(mm) : S.unit === 'in' ? mm / 25.4 : mm);
  const unitFrom = (v) => (S.unit === 'px' ? pxToMm(v) : S.unit === 'in' ? v * 25.4 : v);
  const unitDigits = () => (S.unit === 'px' ? 0 : S.unit === 'in' ? 3 : 1);

  numCtl({ host: $('#ctlN'), label: '每色分格', min: 1, max: 50, step: 1, digits: 0, unit: () => `格 · ${TC.pct(1, S.N)}%`,
    presets: [4, 5, 7, 10, 20].map((v) => ({ label: String(v), v })),
    get: () => S.N, set: (v, fin) => { if (v !== S.N || fin) { S.N = v; paletteChanged(fin); } } });
  numCtl({ host: $('#ctlGain'), label: '網點擴大', min: 1, max: 4, step: 0.05, digits: 2, unit: 'γ',
    presets: [{ label: '無', v: 1 }, { label: '平版', v: 1.4 }, { label: '孔版', v: 2.5 }],
    get: () => S.gain, set: (v, fin) => { S.gain = v; paletteChanged(fin); } });
  numCtl({ host: $('#ctlSlice'), label: 'C 色濃度（切片）', min: 0, max: () => S.N, step: 1, unit: '%', digits: 1,
    toDisp: (v) => (v / S.N) * 100, fromDisp: (v) => Math.round((v / 100) * S.N),
    get: () => S.cSlice, set: (v) => { S.cSlice = v; save(); drawPalette(); } });
  $('#showAllC').addEventListener('change', (e) => { S.showAllC = e.target.checked; save(); drawPalette(); });

  numCtl({ host: $('#ctlLpi'), label: '網點線數', min: 10, max: 150, step: 0.5, log: true, digits: 1, unit: 'lpi',
    presets: [50, 60, 65, 85].map((v) => ({ label: String(v), v })),
    get: () => S.lpi, set: (v, fin) => { S.lpi = v; dotsChanged(fin); } });
  numCtl({ host: $('#ctlAngle'), label: '網點角度', min: -90, max: 90, step: 0.5, digits: 1, unit: '°', hardMin: -360, hardMax: 360,
    presets: [0, 15, 45].map((v) => ({ label: v + '°', v })),
    get: () => S.angle, set: (v, fin) => { S.angle = v; dotsChanged(fin); } });
  numCtl({ host: $('#ctlDpi'), label: '輸出解析度', min: 150, max: 2400, step: 1, log: true, digits: 0, unit: 'dpi', hardMin: 36, hardMax: 4800,
    presets: [350, 600, 1200].map((v) => ({ label: String(v), v })),
    get: () => S.dpi, set: (v, fin) => { S.dpi = v; dotsChanged(fin); layoutChanged(fin); } });

  const sizeCtl = (host, label, key) => numCtl({ host, label, min: 10, max: 1000, log: true, hardMin: 1, hardMax: 5000,
    unit: () => S.unit, digits: unitDigits, toDisp: unitTo, fromDisp: unitFrom,
    get: () => S[key], set: (v, fin) => { S[key] = v; S.sizePreset = 'custom'; layoutChanged(fin); if (fin) fitView(); } });
  sizeCtl($('#ctlW'), '寬', 'outWmm');
  sizeCtl($('#ctlH'), '高', 'outHmm');

  numCtl({ host: $('#ctlSrcDpi'), label: '原圖解析度', min: 72, max: 1200, step: 1, log: true, digits: 0, unit: 'dpi', hardMin: 10, hardMax: 4800,
    presets: [300, 350, 600].map((v) => ({ label: String(v), v })),
    get: () => S.srcDpi, set: (v, fin) => { S.srcDpi = v; if (S.sizePreset === 'src') applySizePreset('src', true); layoutChanged(fin); if (fin && S.sizePreset === 'src') fitView(); } });
  numCtl({ host: $('#ctlScale'), label: '縮放', min: 5, max: 800, step: 0.1, log: true, digits: 1, unit: '%', hardMin: 0.1, hardMax: 10000,
    get: () => S.scale, set: (v, fin) => { S.scale = v; if (S.sizePreset === 'src') S.sizePreset = 'custom'; layoutChanged(fin); } });
  const offRange = (key, dim) => () => Math.max(S[key], img ? imgMm()[dim] : 0);
  numCtl({ host: $('#ctlX'), label: '左右位置', min: () => -offRange('outWmm', 'w')(), max: offRange('outWmm', 'w'), digits: 1, unit: 'mm', hardMin: -1e5, hardMax: 1e5,
    get: () => S.offXmm, set: (v, fin) => { S.offXmm = v; if (S.sizePreset === 'src') S.sizePreset = 'custom'; layoutChanged(fin); } });
  numCtl({ host: $('#ctlY'), label: '上下位置', min: () => -offRange('outHmm', 'h')(), max: offRange('outHmm', 'h'), digits: 1, unit: 'mm', hardMin: -1e5, hardMax: 1e5,
    get: () => S.offYmm, set: (v, fin) => { S.offYmm = v; if (S.sizePreset === 'src') S.sizePreset = 'custom'; layoutChanged(fin); } });

  /* ------------------------------------------------------ wiring */
  onSeg('#swatchMode', (v) => { S.swatchMode = v; save(); drawPalette(); });
  onSeg('#applyMode', (v) => { S.applyMode = v; dotsChanged(true); });
  onSeg('#unit', (v) => { S.unit = v; save(); updateControls(); });
  onSeg('#viewMode', (v) => { S.viewMode = v; save(); requestRender(); });
  onSeg('#dragMode', (v) => { S.dragMode = v; ov.classList.toggle('moving', v === 'move'); save(); drawOverlay(); });
  onSeg('#outBg', (v) => { S.outBg = v; save(); });
  $('#previewBg').addEventListener('input', (e) => { S.previewBg = e.target.value; save(); renderSoon(); });
  $('#bgFromPaper').addEventListener('click', () => { S.previewBg = S.paper; $('#previewBg').value = S.paper; save(); requestRender(); });
  const leaveSrc = () => { if (S.sizePreset === 'src') S.sizePreset = 'custom'; };
  $('#fitImg').addEventListener('click', () => { fitImage(false); leaveSrc(); layoutChanged(true); });
  $('#fillImg').addEventListener('click', () => { fitImage(true); leaveSrc(); layoutChanged(true); });
  $('#centerImg').addEventListener('click', () => { centerImage(); leaveSrc(); layoutChanged(true); });
  $('#resetImg').addEventListener('click', () => { S.scale = 100; centerImage(); leaveSrc(); layoutChanged(true); });
  $('#cropToImg').addEventListener('click', () => {
    if (!img) return;
    const m = imgMm();
    S.outWmm = m.w; S.outHmm = m.h; S.offXmm = 0; S.offYmm = 0; S.sizePreset = 'custom';
    layoutChanged(true); fitView();
  });
  $('#exportPNG').addEventListener('click', exportHalftone);
  $('#zoomIn').addEventListener('click', () => setZoom(view.zoom * 1.5));
  $('#zoomOut').addEventListener('click', () => setZoom(view.zoom / 1.5));
  $('#zoom100').addEventListener('click', () => setZoom(1));
  $('#zoomFit').addEventListener('click', fitView);

  const baseName = () => `screentoner_${S.k}c_N${S.N}`;
  $('#expPNG').addEventListener('click', () => {
    const c = TC.renderSwatchSheet(pal, S.N > 20 ? 20 : 32, 2400);
    c.toBlob((b) => TC.download(b, baseName() + '.png'), 'image/png');
  });
  $('#expGPL').addEventListener('click', () => TC.download(TC.exportGPL(pal), baseName() + '.gpl'));
  $('#expACO').addEventListener('click', () => TC.download(TC.exportACO(pal), baseName() + '.aco'));
  $('#expASE').addEventListener('click', () => TC.download(TC.exportASE(pal), baseName() + '.ase'));
  $('#saveCfg').addEventListener('click', () => {
    const cfg = { app: 'screentoner', version: 1, k: S.k, inks: S.inks, paper: S.paper, N: S.N, gain: S.gain, dpi: S.dpi, lpi: S.lpi, angle: S.angle, applyMode: S.applyMode, srcDpi: S.srcDpi };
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
      for (const key of ['k', 'paper', 'N', 'gain', 'dpi', 'lpi', 'angle', 'applyMode', 'srcDpi']) if (cfg[key] !== undefined) S[key] = cfg[key];
      if (Array.isArray(cfg.inks)) cfg.inks.forEach((c, i) => { if (i < 3 && isHex(c)) S.inks[i] = normHex(c); });
      S.k = clamp(S.k | 0, 1, 3); S.N = clamp(S.N | 0, 1, 50);
      selected = -1;
      syncStatic(); renderInks(); paletteChanged(true);
      TC.notify('已載入設定檔');
    } catch (err) { TC.notify('載入失敗：' + err.message); }
  });

  // image in: click, drop, paste
  $('#dropzone').addEventListener('click', () => $('#imgFile').click());
  $('#replaceImg').addEventListener('click', () => $('#imgFile').click());
  $('#removeImg').addEventListener('click', removeImage);
  $('#imgFile').addEventListener('change', (e) => { loadImageFile(e.target.files[0]); e.target.value = ''; });
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragover'); });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragover'); } });
  window.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0;
    document.body.classList.remove('dragover');
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) loadImageFile(f);
  });
  window.addEventListener('paste', (e) => {
    const it = Array.from(e.clipboardData ? e.clipboardData.items : []).find((i) => i.type.startsWith('image/'));
    if (it) loadImageFile(it.getAsFile());
  });

  function syncStatic() {
    setSeg('#swatchMode', S.swatchMode); setSeg('#applyMode', S.applyMode); setSeg('#unit', S.unit);
    setSeg('#viewMode', S.viewMode); setSeg('#dragMode', S.dragMode); setSeg('#outBg', S.outBg);
    ov.classList.toggle('moving', S.dragMode === 'move');
    $('#previewBg').value = S.previewBg;
    $('#showAllC').checked = !!S.showAllC;
  }

  let rzT = 0;
  new ResizeObserver(() => {
    clearTimeout(rzT);
    rzT = setTimeout(() => { if (sizeCanvases()) { if (!img) fitView(); else requestRender(); } drawPalette(); }, 60);
  }).observe(document.body);

  window.screentoner = { state: S, get palette() { return pal; }, get indexed() { return indexed; }, loadImageFile, exportHalftone, fitView, setZoom, makeRenderer };

  // init
  syncStatic();
  renderInks();
  renderSizeChips();
  rebuildPalette();
  drawPalette();
  showDetail();
  updateControls();
  updateImgCard();
  updateInfo();
  fitView();
})();
