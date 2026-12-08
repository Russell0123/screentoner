/* Screentoner UI */
(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const STORE = 'screentoner.v4';
  const L = TC.INK_LETTERS;

  const DEF = {
    k: 2, inks: ['#222222', '#e0457b', '#2a8fd6'], paper: '#ffffff', N: 10, gain: 2.5, overprint: false,
    // same shape and lpi on every plate, angles 30 degrees apart from 45 (avoids moire)
    screens: [45, 75, 105].map((angle, i) => ({ shape: 'dot', lpi: 100, angle, scratchLen: 3, scratchAngle: [-35, 55, 10][i], scratchAmt: 50 })),
    editInk: -1, stage: 'chart', swatchMode: 'flat', panel: 'img', viewPlate: 0,
    dpi: 600, applyMode: 'cell',
    convMode: 'block', bright: 0, contrast: 0, lightWeight: 50, blur: 0, lineInk: 0, lineTh: 50,
    srcDpi: 350, sizePreset: 'src', outWmm: 182, outHmm: 257, unit: 'mm', scale: 100, offXmm: 0, offYmm: 0,
    previewBg: '#ffffff', outBg: 'transparent', viewMode: 'dots', dragMode: 'pan',
  };
  const S = JSON.parse(JSON.stringify(DEF));
  try {
    const cur = localStorage.getItem(STORE);
    if (cur) Object.assign(S, JSON.parse(cur));
    else { // carry over settings from the previous version, with the new screen and output defaults
      const old = JSON.parse(localStorage.getItem('screentoner.v3') || '{}');
      delete old.screens; delete old.outBg; delete old.editInk;
      Object.assign(S, old);
    }
  } catch (e) { /* storage unavailable */ }
  S.inks = (S.inks || DEF.inks).slice(0, 3);
  while (S.inks.length < 3) S.inks.push(DEF.inks[S.inks.length]);
  if (!Array.isArray(S.screens)) S.screens = JSON.parse(JSON.stringify(DEF.screens));
  for (let i = 0; i < 3; i++) S.screens[i] = Object.assign({}, DEF.screens[i], S.screens[i] || {});
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* ignore */ } history.commit(); };

  /* ---- undo / redo of settings (Ctrl+Z, Ctrl+Shift+Z). Images and imported plates are not part of it. */
  const VIEW_KEYS = ['stage', 'swatchMode', 'panel', 'viewMode', 'viewPlate', 'dragMode', 'editInk', 'unit'];
  const snap = () => { const o = JSON.parse(JSON.stringify(S)); VIEW_KEYS.forEach((k) => delete o[k]); return JSON.stringify(o); };
  const history = {
    stack: [], pos: -1, t: 0, restoring: false,
    commit() {
      if (this.restoring) return;
      const cur = snap();
      if (this.pos >= 0 && this.stack[this.pos] === cur) return;
      const now = Date.now();
      this.stack.length = this.pos + 1;
      if (this.pos > 0 && now - this.t < 400) this.stack[this.pos] = cur; // merge rapid edits
      else { this.stack.push(cur); this.pos++; }
      if (this.stack.length > 200) { this.stack.shift(); this.pos--; }
      this.t = now;
      this.sync();
    },
    go(d) {
      const i = this.pos + d;
      if (i < 0 || i >= this.stack.length) return;
      this.pos = i;
      this.t = 0;
      this.restoring = true;
      try { restoreState(JSON.parse(this.stack[i])); } finally { this.restoring = false; }
      try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* ignore */ }
      this.sync();
    },
    sync() {
      const u = document.getElementById('undoBtn'), r = document.getElementById('redoBtn');
      if (u) u.disabled = this.pos <= 0;
      if (r) r.disabled = this.pos >= this.stack.length - 1;
    },
  };

  let pal = null;
  let doc = null;        // {name, w, h}: the drawing's pixel size
  let tone = null;       // ImageData to be screened
  let toneBase = null;   // converted planes
  let toneSrc = null;    // converted planes after blur
  let psd = null;        // {width, height, layers, roles[], name}
  let lineImg = null;    // {name, data: ImageData}
  let lineMask = null;   // {w, h, bits, count}
  const plates = [null, null, null]; // imported plates {w, h, bits, name}
  let selected = -1, hovered = -1;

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
  /** Printed size of the image at 100 %: its pixels at this density. The image dpi setting only resamples. */
  const REF_DPI = 350;
  const srcScale = () => (S.dpi / REF_DPI) * (S.scale / 100);
  const docMm = () => (doc ? { w: (doc.w / REF_DPI) * 25.4 * (S.scale / 100), h: (doc.h / REF_DPI) * 25.4 * (S.scale / 100) } : null);
  /** Image pixels per printed pixel of the original after resampling to the image dpi (never above the output dpi). */
  const sampleRatio = () => (Math.min(S.srcDpi, S.dpi) / REF_DPI) * (S.scale / 100);
  const dpr = () => window.devicePixelRatio || 1;
  const anyPlate = () => plates.slice(0, S.k).some(Boolean);
  const canExport = () => !!doc || anyPlate();
  function debounce(fn, ms) { let t = 0; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
  const linked = () => !S.overprint || S.k < 2 || S.editInk < 0;
  const curScreen = () => S.screens[linked() ? 0 : S.editInk];
  /** Set a screen value: on the plate being edited, or on every plate when they are linked. */
  function setScreen(key, v) {
    if (linked()) {
      if (key === 'angle' || key === 'scratchAngle') { // rotate all plates together, keeping their spacing
        const d = v - S.screens[0][key];
        S.screens.forEach((sc) => { sc[key] = Math.round((sc[key] + d) * 10) / 10; });
      } else S.screens.forEach((sc) => { sc[key] = v; });
    } else S.screens[S.editInk][key] = v;
  }
  /** Per-plate lpi stays within -20% .. +25% of the other plates' mean. */
  function lpiRange() {
    if (linked()) return [10, 200];
    const o = S.screens.slice(0, S.k).filter((_, i) => i !== S.editInk), m = o.reduce((a, b) => a + b.lpi, 0) / o.length;
    return [Math.max(10, m * 0.8), Math.min(200, m * 1.25)];
  }
  const activeScreens = () => (S.overprint ? S.screens.slice(0, S.k) : [S.screens[0]]);

  function setSeg(sel, v) { $$(sel + ' button').forEach((b) => b.classList.toggle('on', b.dataset.v === String(v))); }
  function onSeg(sel, fn) { $(sel).addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b || !b.dataset.v) return; setSeg(sel, b.dataset.v); fn(b.dataset.v); }); }
  function inkSeg(sel, cur, all) {
    const box = $(sel);
    box.innerHTML = '';
    if (all) {
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.v = '-1'; b.textContent = '全部'; b.title = '三版連動調整';
      box.appendChild(b);
    }
    for (let i = 0; i < S.k; i++) {
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.v = String(i);
      b.innerHTML = '<span class="chip"></span>';
      b.firstChild.style.background = S.inks[i];
      b.append(L[i]);
      box.appendChild(b);
    }
    setSeg(sel, cur);
  }

  /** Colour of each ink mask on white (inks as films); mask 0 = bg. Packed 0xRRGGBB. */
  function maskTable(bg) {
    const T = pal.inkRgb.map((c) => c.map((v) => TC.LIN[v]));
    const out = [bg];
    for (let m = 1; m < 1 << S.k; m++) {
      const c = [0, 1, 2].map((ch) => { let v = 1; for (let i = 0; i < S.k; i++) if (m & (1 << i)) v *= T[i][ch]; return TC.linToSrgb8(v); });
      out.push(pack(c[0], c[1], c[2]));
    }
    return out;
  }

  function makeRenderer(extra) {
    const { W, H } = outPx();
    return TC.makeRenderer(Object.assign({
      pal, dpi: S.dpi, overprint: S.overprint, screens: activeScreens(), cellMode: S.applyMode === 'cell',
      src: toneSrc, docW: doc ? doc.w : 1, docH: doc ? doc.h : 1, scale: srcScale(), offX: mmToPx(S.offXmm), offY: mmToPx(S.offYmm),
      line: lineMask ? { w: lineMask.w, h: lineMask.h, bits: lineMask.bits, ink: Math.min(S.lineInk, S.k - 1) } : null,
      plates: plates.slice(0, S.k), outW: W, outH: H, printSim: S.viewMode === 'press',
    }, extra || {}));
  }

  /* ------------------------------------------- number + slider control */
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
    if (o.title) el.querySelector('label').title = o.title;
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
      r.innerHTML = `<span class="tag"></span><input type="color"><label class="hexbox"><input type="text" class="hex" maxlength="7" spellcheck="false"><span class="iname"></span></label><button class="lib" type="button" title="常用墨色"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg></button><span></span>`;
      r.querySelector('.tag').textContent = tag;
      const cp = r.querySelector('input[type=color]'), hx = r.querySelector('.hex');
      cp.value = value; hx.value = value;
      r.querySelector('.iname').textContent = TC.inkName(value);
      r.querySelector('.lib').setAttribute('aria-label', tag + ' 從常用墨色挑選');
      r.querySelector('.lib').addEventListener('click', (e) => openInkPop(e.currentTarget, (hex) => { cp.value = hex; hx.value = hex; onSet(hex, true); renderInks(); }));
      cp.setAttribute('aria-label', tag + ' 顏色');
      hx.setAttribute('aria-label', tag + ' 色碼');
      cp.addEventListener('input', () => { hx.value = cp.value; onSet(cp.value, false); });
      cp.addEventListener('change', () => onSet(cp.value, true));
      hx.addEventListener('change', () => { if (isHex(hx.value)) { cp.value = normHex(hx.value); hx.value = cp.value; onSet(cp.value, true); } else hx.value = cp.value; });
      if (removable) {
        const b = document.createElement('button');
        b.className = 'rm'; b.type = 'button'; b.title = '移除'; b.textContent = '×';
        b.addEventListener('click', removable);
        r.lastElementChild.replaceWith(b);
      }
      box.appendChild(r);
    };
    for (let i = 0; i < S.k; i++) {
      row(L[i], S.inks[i], (v, fin) => { S.inks[i] = v; inkColoursChanged(); paletteChanged(fin); },
        S.k > 1 ? () => removeInk(i) : null);
    }
    if (S.k < 3) {
      const add = document.createElement('button');
      add.className = 'addink'; add.type = 'button';
      add.textContent = `＋ ${L[S.k]} 色`;
      add.addEventListener('click', () => { S.k++; inkCountChanged(); });
      box.appendChild(add);
    }
    row('紙', S.paper, (v, fin) => { S.paper = v; paletteChanged(fin); }, null, 'paper');
  }
  function removeInk(i) {
    const [c] = S.inks.splice(i, 1); S.inks.push(c);
    const [s] = S.screens.splice(i, 1); S.screens.push(s);
    const [p] = plates.splice(i, 1); plates.push(p);
    S.k--;
    inkCountChanged();
  }
  function inkCountChanged() {
    selected = -1; hovered = -1;
    S.editInk = Math.min(S.editInk, S.k - 1);
    S.viewPlate = Math.min(S.viewPlate, S.k - 1);
    S.lineInk = Math.min(S.lineInk, S.k - 1);
    renderInks();
    inkColoursChanged();
    paletteChanged(true);
  }
  // everything that shows ink chips
  function inkColoursChanged() {
    inkSeg('#screenInk', S.editInk, true);
    inkSeg('#lineInk', Math.min(S.lineInk, S.k - 1));
    inkSeg('#viewPlate', Math.min(S.viewPlate, S.k - 1));
    $('#screenInk').hidden = !(S.overprint && S.k > 1);
    renderPlates();
  }

  /* ------------------------------------------------------- palette */
  function rebuildPalette() {
    pal = TC.buildPalette({ inks: S.inks.slice(0, S.k), paper: S.paper, N: S.N, gain: S.gain, overprint: S.overprint });
    if (selected >= pal.entries.length) selected = -1;
    hovered = -1;
    $('#palCount').textContent = `${pal.entries.length} 色`;
    $('#palCount').title = pal.dup ? `${pal.dup} 組顏色相同` : '';
    chart.model = TC.chartModel(pal);
  }
  const reconvertSoon = debounce(() => { reconvert(); requestRender(); }, 250);
  function paletteChanged(final) {
    rebuildPalette();
    drawChart();
    showDetail();
    updateControls();
    if (final) save();
    if (tone || lineImg) reconvertSoon();
    updateInfo();
    if (S.stage === 'chart') chartStatus();
  }

  /* ------------------------------------------------------- chart (stage) */
  const chartWrap = $('#chartWrap');
  const cc = $('#chartCanvas');
  const co = document.createElement('canvas');
  co.id = 'chartOverlay';
  chartWrap.insertBefore(co, cc.nextSibling);
  const chart = { model: null, fit: null, job: 0 };

  function chartPad() { return 64 * dpr(); }
  const drawChartSoon = debounce(() => drawChart(), 40);
  function drawChart() {
    if (!pal || chartWrap.hidden) return;
    const w = Math.max(1, Math.round(chartWrap.clientWidth * dpr())), h = Math.max(1, Math.round(chartWrap.clientHeight * dpr()));
    if (cc.width !== w || cc.height !== h) { cc.width = w; cc.height = h; co.width = w; co.height = h; }
    const model = chart.model;
    const fit = (chart.fit = TC.chartFit(model, w, h - 56 * dpr(), chartPad()));
    const ctx = cc.getContext('2d');
    const id = ctx.createImageData(w, h);
    const bgc = [19, 20, 22, 255];
    if (S.swatchMode === 'dots') {
      const R = TC.makeRenderer({ pal, dpi: S.dpi, overprint: S.overprint, screens: activeScreens(), cellMode: false, Q: S.N, outW: 1, outH: 1 });
      const T = pal.mixer.maskRgb;
      const keys = pal.entries.map((e) => e.key);
      TC.chartPaint(model, fit, id, (e, x, y) => T[R.maskAt(x + 0.5, y + 0.5, keys[e])], bgc);
    } else {
      TC.chartPaint(model, fit, id, (e) => pal.entries[e].rgb, bgc);
    }
    ctx.putImageData(id, 0, 0);
    drawChartOverlay();
  }
  function hexPath(ctx, x, y, R) {
    ctx.moveTo(x + R, y);
    for (let i = 1; i < 6; i++) ctx.lineTo(x + R * Math.cos((i * Math.PI) / 3), y + R * Math.sin((i * Math.PI) / 3));
    ctx.closePath();
  }
  function drawChartOverlay() {
    const ctx = co.getContext('2d'), d = dpr(), model = chart.model, fit = chart.fit;
    ctx.clearRect(0, 0, co.width, co.height);
    if (!model || !fit) return;
    ctx.font = `600 ${13 * d}px "Inter Tight", system-ui, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const c of model.corners) {
      const p = TC.chartCorner(model, fit, c, 30 * d);
      const label = c.label + ' 100%';
      const tw = ctx.measureText(label).width, chipW = 10 * d * c.inks.length + 4 * d * (c.inks.length - 1);
      let x = p.x - (tw + chipW + 6 * d) / 2;
      c.inks.forEach((i) => { ctx.fillStyle = S.inks[i]; ctx.fillRect(x, p.y - 5 * d, 10 * d, 10 * d); ctx.strokeStyle = 'rgba(255,255,255,.35)'; ctx.lineWidth = d; ctx.strokeRect(x + 0.5 * d, p.y - 4.5 * d, 9 * d, 9 * d); x += 14 * d; });
      ctx.fillStyle = '#c9cbd0'; ctx.textAlign = 'left';
      ctx.fillText(label, x + 2 * d, p.y);
      ctx.textAlign = 'center';
    }
    const mark = (e, colour, wid) => {
      const loc = TC.chartLocate(model, fit, e);
      if (!loc) return;
      ctx.beginPath();
      if (loc.rect) ctx.rect(loc.rect[0], loc.rect[1], loc.rect[2], loc.rect[3]);
      else { hexPath(ctx, loc.x, loc.y, loc.outer); if (loc.inner > 0) hexPath(ctx, loc.x, loc.y, loc.inner); }
      ctx.lineJoin = 'round';
      ctx.lineWidth = wid * d * 2; ctx.strokeStyle = 'rgba(0,0,0,.75)'; ctx.stroke();
      ctx.lineWidth = wid * d; ctx.strokeStyle = colour; ctx.stroke();
    };
    if (hovered >= 0 && hovered !== selected) mark(hovered, '#ffffff', 1.5);
    if (selected >= 0) mark(selected, '#ff5a1f', 2);
  }
  function chartHit(ev) {
    if (!chart.fit) return -1;
    const r = co.getBoundingClientRect();
    return TC.chartPick(chart.model, chart.fit, (ev.clientX - r.left) * dpr(), (ev.clientY - r.top) * dpr());
  }
  co.addEventListener('mousemove', (ev) => {
    const i = chartHit(ev);
    if (i === hovered) return;
    hovered = i === undefined ? -1 : i;
    drawChartOverlay(); showDetail(); chartStatus();
  });
  co.addEventListener('mouseleave', () => { hovered = -1; drawChartOverlay(); showDetail(); chartStatus(); });
  co.addEventListener('click', (ev) => {
    const i = chartHit(ev);
    if (i === undefined || i < 0) { selected = -1; }
    else { selected = selected === i ? -1 : i; }
    drawChartOverlay(); showDetail();
    if (selected >= 0) copyHex();
  });
  function chartStatus() {
    if (S.stage !== 'chart') return;
    const e = pal.entries[hovered >= 0 ? hovered : selected];
    $('#status').textContent = e ? `${entryLabel(e)}　${e.hex}` : `${pal.entries.length} 色 · ${S.overprint ? '疊印' : '不疊印'} · 每色 ${S.N} 格`;
  }
  const entryLabel = (e) => (e.total === 0 ? '紙' : e.steps.map((s, i) => (s ? `${L[i]} ${TC.pct(s, S.N)}%` : '')).filter(Boolean).join(' · '));
  function copyHex() {
    const e = pal.entries[selected >= 0 ? selected : hovered];
    if (!e) return;
    if (navigator.clipboard) navigator.clipboard.writeText(e.hex).then(() => TC.notify('已複製 ' + e.hex, 1600), () => {});
  }
  $('#dCopy').addEventListener('click', copyHex);

  function showDetail() {
    const i = hovered >= 0 ? hovered : selected;
    const cv = $('#detailCanvas'), ctx = cv.getContext('2d');
    if (i < 0 || !pal) {
      $('#dName').textContent = '指向色表查看';
      $('#detail').classList.add('empty');
      $('#dInks').textContent = '';
      $('#dHex').textContent = '—'; $('#dChip').style.background = 'transparent';
      $('#dCopy').disabled = true;
      ctx.clearRect(0, 0, cv.width, cv.height);
      return;
    }
    const e = pal.entries[i];
    $('#detail').classList.remove('empty');
    const R = TC.makeRenderer({ pal, dpi: S.dpi, overprint: S.overprint, screens: activeScreens(), cellMode: false, Q: S.N, outW: 1, outH: 1 });
    const size = clamp(Math.ceil(Math.max(...activeScreens().map((s) => S.dpi / s.lpi)) * 3), 12, 192);
    cv.width = size; cv.height = size;
    const id = ctx.createImageData(size, size), D = new Uint32Array(id.data.buffer);
    const T = pal.mixer.maskRgb;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const c = T[R.maskAt(x + 0.5, y + 0.5, e.key)];
      D[y * size + x] = 0xff000000 | (c[2] << 16) | (c[1] << 8) | c[0];
    }
    ctx.putImageData(id, 0, 0);
    $('#dName').textContent = entryLabel(e) + (i === selected ? '　·　已鎖定' : '');
    const box = $('#dInks');
    box.innerHTML = '';
    const pr = e.printFracs;
    e.steps.forEach((s, j) => {
      const line = document.createElement('div');
      const chip = document.createElement('span');
      chip.className = 'chip'; chip.style.background = pal.inks[j];
      const v = document.createElement('b'); v.textContent = `${TC.pct(s, S.N)}%`;
      const p = document.createElement('i'); p.textContent = s ? `印出 ≈ ${round(pr[j] * 100, 1)}%` : '';
      line.append(chip, `${L[j]} `, v, p);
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
  const view = { zoom: 0.2, panX: 0, panY: 0 };
  let job = null, dragging = null, spaceDown = false;

  function sizeCanvases() {
    const w = Math.max(1, Math.round(wrap.clientWidth * dpr())), h = Math.max(1, Math.round(wrap.clientHeight * dpr()));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; ov.width = w; ov.height = h; return true; }
    return false;
  }
  function fitView() {
    if (wrap.hidden) return;
    sizeCanvases();
    const { W, H } = outPx();
    const padTop = 84 * dpr(), padBottom = 64 * dpr();
    const z = Math.min((cv.width - 48 * dpr()) / W, (cv.height - padTop - padBottom) / H);
    view.zoom = Math.max(0.001, z);
    view.panX = (cv.width - W * view.zoom) / 2;
    view.panY = padTop + (cv.height - padTop - padBottom - H * view.zoom) / 2;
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
    if (!canExport()) return;
    ctx.lineWidth = d;
    ctx.strokeStyle = 'rgba(255,255,255,.18)';
    ctx.strokeRect(Math.round(view.panX) - 0.5 * d, Math.round(view.panY) - 0.5 * d, Math.round(W * z) + d, Math.round(H * z) + d);
    if (doc && (S.dragMode === 'move' || (dragging && dragging.move))) {
      const s = srcScale();
      ctx.setLineDash([6 * d, 4 * d]);
      ctx.strokeStyle = '#ff5a1f';
      ctx.strokeRect(view.panX + mmToPx(S.offXmm) * z, view.panY + mmToPx(S.offYmm) * z, doc.w * s * z, doc.h * s * z);
      ctx.setLineDash([]);
    }
  }

  function requestRender() {
    if (!pal || wrap.hidden) return;
    if (job) job.cancel = true;
    const j = (job = { cancel: false });
    runRender(j);
  }

  async function runRender(j) {
    sizeCanvases();
    drawOverlay();
    const w = cv.width, h = cv.height;
    const ctx = cv.getContext('2d');
    if (!canExport()) { ctx.clearRect(0, 0, w, h); return; }
    const image = ctx.createImageData(w, h);
    const D = new Uint32Array(image.data.buffer);
    const toU32 = (p) => 0xff000000 | ((p & 255) << 16) | (p & 0xff00) | ((p >> 16) & 255);
    const { W, H } = outPx();
    const z = view.zoom, panX = view.panX, panY = view.panY;
    const R = makeRenderer();
    const bg = packHex(S.previewBg), WS = pack(19, 20, 22), bgRgb = TC.hexToRgb(S.previewBg);
    const T = maskTable(bg);
    let colorAt;
    if (S.viewMode === 'avg') {
      colorAt = (x, y) => { const v = R.avgRgbAt(x, y); return v === -1 ? bg : v < -1 ? T[-1 - v] : v; };
    } else if (S.viewMode === 'src') {
      const sc = 1 / srcScale(), ox0 = mmToPx(S.offXmm), oy0 = mmToPx(S.offYmm);
      const im = tone || (lineImg && lineImg.data);
      const dd = im ? im.data : null, iw = im ? im.width : 1, ih = im ? im.height : 1;
      const fx = doc ? iw / doc.w : 1, fy = doc ? ih / doc.h : 1;
      const lineCol = T[1 << Math.min(S.lineInk, S.k - 1)];
      const lm = tone ? lineMask : null, lfx = lm ? lm.w / doc.w : 0, lfy = lm ? lm.h / doc.h : 0;
      colorAt = (x, y) => {
        const dx = (x - ox0) * sc, dy = (y - oy0) * sc;
        if (!dd || dx < 0 || dy < 0 || dx >= doc.w || dy >= doc.h) return bg;
        if (lm && lm.bits[Math.floor(dy * lfy) * lm.w + Math.floor(dx * lfx)]) return lineCol;
        const o = (Math.floor(dy * fy) * iw + Math.floor(dx * fx)) * 4, a = dd[o + 3] / 255;
        return pack(Math.round(dd[o] * a + bgRgb[0] * (1 - a)), Math.round(dd[o + 1] * a + bgRgb[1] * (1 - a)), Math.round(dd[o + 2] * a + bgRgb[2] * (1 - a)));
      };
    } else {
      if (S.viewMode === 'plate') {
        const bit = 1 << Math.min(S.viewPlate, S.k - 1), ink = T[bit];
        colorAt = (x, y) => (R.maskAt(x, y) & bit ? ink : bg);
      } else colorAt = (x, y) => T[R.maskAt(x, y)];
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
    if (!canExport()) return;
    ov.setPointerCapture(ev.pointerId);
    dragging = { x: ev.clientX, y: ev.clientY, move: !!doc && S.dragMode === 'move' && !spaceDown };
    ov.classList.add('grabbing');
  });
  ov.addEventListener('pointermove', (ev) => {
    if (dragging) {
      const dx = (ev.clientX - dragging.x) * dpr(), dy = (ev.clientY - dragging.y) * dpr();
      dragging.x = ev.clientX; dragging.y = ev.clientY;
      if (dragging.move) { S.offXmm += pxToMm(dx / view.zoom); S.offYmm += pxToMm(dy / view.zoom); leaveSrc(); updateControls(); }
      else { view.panX += dx; view.panY += dy; }
      requestRender();
      return;
    }
    if (!canExport()) return;
    const r = ov.getBoundingClientRect();
    const ox = ((ev.clientX - r.left) * dpr() - view.panX) / view.zoom, oy = ((ev.clientY - r.top) * dpr() - view.panY) / view.zoom;
    const { W, H } = outPx();
    if (ox < 0 || oy < 0 || ox >= W || oy >= H) { setStatus(); return; }
    const st = makeRenderer().stepsAt(Math.floor(ox) + 0.5, Math.floor(oy) + 0.5);
    const parts = st.steps.map((s, i) => (s ? `${L[i]} ${round((s / st.Q) * 100, 1)}%` : '')).filter(Boolean).join(' · ');
    const what = st.line ? `線稿（${L[Math.min(S.lineInk, S.k - 1)]} 實色）` : parts || '紙';
    $('#status').textContent = `${round(pxToMm(ox), 1)}, ${round(pxToMm(oy), 1)} mm　(${Math.floor(ox)}, ${Math.floor(oy)} px)　→　${what}`;
  });
  const endDrag = () => { if (dragging) { dragging = null; ov.classList.remove('grabbing'); save(); drawOverlay(); } };
  ov.addEventListener('pointerup', endDrag);
  ov.addEventListener('pointercancel', endDrag);
  ov.addEventListener('mouseleave', () => setStatus());
  ov.addEventListener('wheel', (ev) => {
    if (!canExport()) return;
    ev.preventDefault();
    const r = ov.getBoundingClientRect();
    setZoom(view.zoom * Math.exp(-ev.deltaY * 0.0015), (ev.clientX - r.left) * dpr(), (ev.clientY - r.top) * dpr());
  }, { passive: false });
  function setStatus() {
    if (S.stage === 'chart') { chartStatus(); return; }
    $('#status').textContent = canExport() ? '滾輪縮放 · 空白鍵＋拖曳平移 · 0 整頁 · 1 為 1:1' : ' ';
  }
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !$('#inkPop').hidden) { closeInkPop(); return; }
    const typing = /INPUT|TEXTAREA|SELECT/.test(ev.target.tagName) && !/range|color|button/.test(ev.target.type);
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !typing) {
      const k = ev.key.toLowerCase();
      if (k === 'z' || k === 'y') {
        ev.preventDefault();
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        history.go(k === 'y' || ev.shiftKey ? 1 : -1);
        return;
      }
    }
    if (/INPUT|TEXTAREA|SELECT/.test(ev.target.tagName)) return;
    if (ev.code === 'Space') { spaceDown = true; if (S.stage === 'image') ev.preventDefault(); return; }
    if (S.stage !== 'image' || !canExport()) return;
    if (ev.key === '0') fitView();
    else if (ev.key === '1') setZoom(1);
    else if (ev.key === '+' || ev.key === '=') setZoom(view.zoom * 1.5);
    else if (ev.key === '-') setZoom(view.zoom / 1.5);
  });
  window.addEventListener('keyup', (ev) => { if (ev.code === 'Space') spaceDown = false; });

  /* ------------------------------------------------------- stage tabs */
  function setStage(v) {
    S.stage = v;
    setSeg('#stageTab', v);
    chartWrap.hidden = v !== 'chart';
    wrap.hidden = v !== 'image';
    save();
    if (v === 'chart') drawChart(); else fitView();
    setStatus();
  }

  /* ------------------------------------------------------- image in */
  function busy(msg) { $('#status').textContent = msg; return nextFrame().then(nextFrame); }

  async function loadToneFile(file) {
    if (!file) return;
    const isPsd = TC.isPsd(file);
    if (!isPsd && !/^image\//.test(file.type)) { TC.notify('這不是圖片檔'); return; }
    try {
      await busy(isPsd ? '讀取 PSD…' : '讀取圖片…');
      if (isPsd) {
        const p = await TC.readPsd(file);
        if (!p.layers.length) throw new Error('PSD 裡沒有可用的圖層');
        const lineRe = /線|line|ink|主線|輪廓|lineart/i;
        p.roles = p.layers.map((l) => (l.hidden ? 'off' : lineRe.test(l.name) ? 'line' : 'tone'));
        p.name = file.name;
        psd = p;
        if (p.roles.includes('line')) lineImg = null;
        applyPsdRoles();
      } else {
        psd = null;
        tone = await TC.readImageFile(file);
        tone.name = file.name || '貼上的圖片';
      }
      if (plates.some(Boolean)) { plates.fill(null); renderPlates(); TC.notify('換了圖，已清除匯入的色版'); }
      if (tone) await recommendFor(tone, false);
      await afterSourceChange(true);
    } catch (e) { TC.notify('讀取失敗：' + e.message); setStatus(); }
  }
  /**
   * Swap in the library inks that best reproduce the image. Skipped (unless forced) when the picture
   * was drawn with the current palette.
   */
  async function recommendFor(img, force) {
    if (!force && TC.paletteShare(pal, img) >= 0.9) return false;
    await busy('挑選推薦墨色…');
    const rec = TC.recommendInks(img, { k: S.k, paper: S.paper, overprint: S.overprint, gain: S.gain, lightWeight: S.lightWeight / 100 });
    if (!rec) return false;
    const prev = S.inks.slice();
    if (rec.every((h, i) => h === prev[i])) { if (force) TC.notify('目前的墨色已是推薦組合'); return false; }
    rec.forEach((h, i) => { S.inks[i] = h; });
    renderInks(); inkColoursChanged(); rebuildPalette(); drawChart(); showDetail(); updateInfo(); save();
    const names = rec.map((h) => TC.inkName(h) || h).join(' · ');
    TC.notify(`已依圖片換成推薦墨色：${names}`, 0, { label: '復原', fn: () => {
      prev.forEach((h, i) => { S.inks[i] = h; });
      renderInks(); inkColoursChanged(); paletteChanged(true);
    } });
    return true;
  }
  $('#recommendInks').addEventListener('click', async () => {
    if (!tone) { TC.notify('先匯入圖片才能推薦墨色'); return; }
    if (await recommendFor(tone, true)) { reconvert(); requestRender(); }
  });

  /* ---- common ink picker */
  let popTarget = null, popPick = null;
  function openInkPop(anchor, pick) {
    const pop = $('#inkPop');
    if (!pop.hidden && popTarget === anchor) { closeInkPop(); return; }
    popTarget = anchor; popPick = pick;
    pop.hidden = false;
    const r = anchor.getBoundingClientRect(), host = pop.offsetParent.getBoundingClientRect();
    pop.style.top = (r.bottom - host.top + pop.offsetParent.scrollTop + 6) + 'px';
    $('#inkSearch').value = '';
    renderLib('');
    $('#inkSearch').focus();
  }
  function closeInkPop() { $('#inkPop').hidden = true; popTarget = null; }
  function renderLib(q) {
    const box = $('#libGrid');
    box.innerHTML = '';
    TC.INK_LIBRARY.filter((e) => !q || e.name.includes(q) || e.hex.includes(q.toLowerCase())).forEach((e) => {
      const b = document.createElement('button');
      b.type = 'button'; b.title = `${e.name} ${e.hex}`;
      b.innerHTML = '<span class="sw"></span><span class="nm"></span>';
      b.firstChild.style.background = e.hex;
      b.lastChild.textContent = e.name;
      b.addEventListener('click', () => { const f = popPick; closeInkPop(); if (f) f(e.hex); });
      box.appendChild(b);
    });
  }
  $('#inkSearch').addEventListener('input', (e) => renderLib(e.target.value.trim()));
  document.addEventListener('pointerdown', (e) => {
    if ($('#inkPop').hidden) return;
    if (!e.target.closest('#inkPop') && !e.target.closest('.lib')) closeInkPop();
  });

  function applyPsdRoles() {
    const by = (role) => psd.layers.filter((_, i) => psd.roles[i] === role);
    const t = by('tone'), l = by('line');
    tone = t.length ? TC.compositeLayers(psd, t) : null;
    if (tone) tone.name = psd.name;
    if (l.length) lineImg = { name: psd.name + '（線稿圖層）', data: TC.compositeLayers(psd, l), fromPsd: true };
    else if (lineImg && lineImg.fromPsd) lineImg = null;
    renderLayers();
  }
  async function loadLineFile(file) {
    if (!file) return;
    try {
      await busy('讀取線稿…');
      const data = TC.isPsd(file) ? (await (async () => { const p = await TC.readPsd(file); return TC.compositeLayers(p, p.layers.filter((l) => !l.hidden)); })()) : await TC.readImageFile(file);
      if (psd && psd.roles.includes('line')) { psd.roles = psd.roles.map((r) => (r === 'line' ? 'off' : r)); renderLayers(); }
      lineImg = { name: file.name || '線稿', data };
      await afterSourceChange(!doc);
    } catch (e) { TC.notify('讀取失敗：' + e.message); setStatus(); }
  }
  function docFromSources() {
    if (psd) return { name: psd.name, w: psd.width, h: psd.height };
    if (tone) return { name: tone.name, w: tone.width, h: tone.height };
    if (lineImg) return { name: lineImg.name, w: lineImg.data.width, h: lineImg.data.height };
    return null;
  }
  async function afterSourceChange(resetLayout) {
    const had = doc;
    doc = docFromSources();
    if (doc && (resetLayout || !had || had.w !== doc.w || had.h !== doc.h)) {
      if (S.sizePreset === 'src') applySizePreset('src', true);
      else fitImage(false);
    }
    await reconvertNow();
    updateSourceUI(); syncSizeChips(); updateControls(); updateInfo(); save();
    if (doc && S.stage !== 'image') setStage('image'); else fitView();
  }
  async function reconvertNow() {
    if (tone) await busy(S.convMode === 'smooth' ? '平滑分色計算中…' : '分色中…');
    reconvert();
    setStatus();
  }
  function reconvert() {
    toneBase = tone && pal ? TC.convertImage(pal, tone, { mode: S.convMode, bright: S.bright, contrast: S.contrast, lightWeight: S.lightWeight / 100 }) : null;
    applyBlur();
    lineMask = lineImg ? TC.lineMask(lineImg.data, S.lineTh) : null;
    updateSourceUI();
  }
  let toneBlur = null, sampledAt = '';
  function applyBlur() {
    toneBlur = toneBase && S.blur > 0 ? TC.blurPlanes(toneBase, S.blur, pal.overprint) : toneBase;
    sampledAt = '';
    applyResample();
  }
  /** Resample the separated image so it carries S.srcDpi pixels per inch on paper. */
  function applyResample() {
    if (!toneBlur) { toneSrc = null; sampledAt = ''; return; }
    let r = sampleRatio();
    // block mode keeps exact palette colours: never blend neighbours when enlarging
    if (S.convMode === 'block' && r > 1) r = 1;
    const cap = Math.sqrt(24e6 / (toneBlur.w * toneBlur.h));
    if (r > cap) r = cap;
    const rw = Math.max(1, Math.round(toneBlur.w * r)), rh = Math.max(1, Math.round(toneBlur.h * r));
    const key = rw + 'x' + rh;
    if (key === sampledAt && toneSrc) return;
    sampledAt = key;
    toneSrc = Math.abs(rw - toneBlur.w) <= 1 && Math.abs(rh - toneBlur.h) <= 1 ? toneBlur : TC.resamplePlanes(toneBlur, rw, rh, pal.overprint);
  }
  const resampleSoon = debounce(async () => {
    if (!toneBlur) return;
    const before = sampledAt;
    if (toneBlur.w * toneBlur.h > 4e6) await busy('重新取樣中…');
    applyResample();
    if (sampledAt !== before) { requestRender(); thumbsSoon(); }
  }, 200);
  const blurChanged = debounce(async () => {
    if (!toneBase) { save(); return; }
    if (toneBase.w * toneBase.h > 2e6) await busy('模糊中…');
    applyBlur(); updateSourceUI(); requestRender(); save();
  }, 160);
  const convChanged = debounce(async () => { await reconvertNow(); requestRender(); save(); }, 220);
  const lineChanged = debounce(() => { lineMask = lineImg ? TC.lineMask(lineImg.data, S.lineTh) : null; updateSourceUI(); requestRender(); save(); }, 120);

  function removeTone() { tone = null; toneBase = null; toneSrc = null; psd = null; afterSourceChange(false); }
  function removeLine() {
    lineImg = null; lineMask = null;
    if (psd) { psd.roles = psd.roles.map((r) => (r === 'line' ? 'off' : r)); renderLayers(); }
    afterSourceChange(false);
  }

  function renderLayers() {
    const box = $('#layerList');
    $('#layerBox').hidden = !psd;
    box.innerHTML = '';
    if (!psd) return;
    psd.layers.forEach((l, i) => {
      const r = document.createElement('div');
      r.className = 'layer' + (psd.roles[i] === 'off' ? ' off' : '');
      const n = document.createElement('div');
      n.className = 'lname';
      n.textContent = l.name;
      n.title = (l.path ? l.path + ' / ' : '') + l.name;
      const seg = document.createElement('div');
      seg.className = 'seg sm';
      [['tone', '網點'], ['line', '線稿'], ['off', '隱藏']].forEach(([v, t]) => {
        const b = document.createElement('button');
        b.type = 'button'; b.dataset.v = v; b.textContent = t;
        b.classList.toggle('on', psd.roles[i] === v);
        b.addEventListener('click', () => {
          if (psd.roles[i] === v) return;
          psd.roles[i] = v;
          if (v === 'line' && lineImg && !lineImg.fromPsd) lineImg = null;
          applyPsdRoles();
          afterSourceChange(false);
        });
        seg.appendChild(b);
      });
      r.append(n, seg);
      box.appendChild(r);
    });
  }

  function updateSourceUI() {
    const has = canExport();
    document.body.classList.toggle('hasimg', !!doc);
    $('#dropzone').hidden = has;
    $('#imgCard').hidden = !doc;
    $('#viewbar').hidden = !has;
    $('#exportPNG').disabled = !has;
    $('#exportZip').disabled = !has;
    $('#removeImg').hidden = !tone && !psd;
    $('#removeLine').hidden = !lineImg;
    document.querySelectorAll('#plateList button[data-needs]').forEach((b) => { b.disabled = !has; });
    updateTiles(); thumbsSoon();
    $('#openImg').textContent = tone || psd ? '更換' : '匯入';
    $('#openLine').textContent = lineImg ? '更換' : '匯入';
    // line info
    $('#lineInfo').textContent = lineImg
      ? `${lineImg.name} · ${lineImg.data.width}×${lineImg.data.height} px · ${lineMask ? round((lineMask.count / (lineMask.w * lineMask.h)) * 100, 1) : 0}% 為線`
      : '不打網點，以單一墨色實印';
    setStatus();
    if (!doc) return;
    const m = docMm();
    $('#imName').textContent = doc.name;
    $('#imName').title = doc.name;
    const parts = [`${doc.w}×${doc.h} px`, `${round(m.w, 1)}×${round(m.h, 1)} mm`];
    if (toneBase) parts.push(`${toneBase.uniqueColors} 色`);
    if (lineMask) parts.push('含線稿');
    $('#imSize').textContent = parts.join(' · ');
    let warn = '';
    if (toneBase && S.convMode === 'block' && toneBase.inexact > 0) {
      const p = (toneBase.inexact / Math.max(1, toneBase.opaque)) * 100;
      warn = `${round(p, p < 1 ? 2 : 1)}% 不在色表內，已就近對應`;
    }
    $('#imWarn').textContent = warn;
    const th = $('#thumb'), tctx = th.getContext('2d');
    tctx.clearRect(0, 0, 64, 64);
    const im = tone || (lineImg && lineImg.data);
    if (im) {
      const c = document.createElement('canvas');
      c.width = im.width; c.height = im.height;
      c.getContext('2d').putImageData(im, 0, 0);
      const f = Math.min(64 / im.width, 64 / im.height);
      tctx.drawImage(c, (64 - im.width * f) / 2, (64 - im.height * f) / 2, im.width * f, im.height * f);
    }
  }

  /* ------------------------------------------------------- plates */
  let plateTarget = 0;
  function renderPlates() {
    const box = $('#plateList');
    box.innerHTML = '';
    const { W, H } = outPx();
    for (let i = 0; i < S.k; i++) {
      const r = document.createElement('div');
      r.className = 'plate';
      const th = document.createElement('canvas');
      th.className = 'pthumb'; th.width = 192; th.height = 144;
      th.setAttribute('role', 'img'); th.setAttribute('aria-label', L[i] + ' 版縮圖');
      const body = document.createElement('div');
      body.className = 'pbody';
      const p = plates[i];
      const head = document.createElement('div');
      head.className = 'ptxt';
      head.innerHTML = '<span class="chip"></span><b></b><span class="pcov"></span>';
      head.firstChild.style.background = S.inks[i];
      head.children[1].textContent = `${L[i]} 版`;
      if (p) { const t = document.createElement('span'); t.className = 'on'; t.textContent = p.w === W && p.h === H ? '已替換' : `已替換 ${p.w}×${p.h}`; head.appendChild(t); }
      const acts = document.createElement('div');
      acts.className = 'pacts';
      const btn = (text, title, fn, needs) => {
        const b = document.createElement('button');
        b.className = 'mini'; b.type = 'button'; b.textContent = text; if (title) b.title = title;
        if (needs) { b.dataset.needs = '1'; b.disabled = !canExport(); }
        b.addEventListener('click', fn);
        acts.appendChild(b);
      };
      btn('匯出', '黑墨、透明背景的 PNG', () => exportPlate(i), true);
      btn('匯入', '黑白或透明底的圖：有墨 = 上墨，取代這一色的網點', () => { plateTarget = i; $('#plateFile').click(); });
      btn('放大', '在主畫面只看這一版', () => showPlate(i), true);
      if (p) btn('還原', '改回自動分色的網點', () => { plates[i] = null; renderPlates(); updateSourceUI(); requestRender(); });
      body.append(head, acts);
      r.append(th, body);
      th.addEventListener('click', () => { if (canExport()) showPlate(i); });
      box.appendChild(r);
    }
    $('#plateInfo').textContent = `${S.outBg === 'transparent' ? '透明背景' : S.outBg === 'white' ? '白底' : '同預覽背景'} · ${S.dpi} dpi`;
    thumbsSoon();
  }
  function showPlate(i) {
    S.viewPlate = i; S.viewMode = 'plate';
    setSeg('#viewMode', 'plate'); setSeg('#viewPlate', i); $('#viewPlate').hidden = false;
    save();
    if (S.stage !== 'image') setStage('image'); else requestRender();
  }
  /** Plate thumbnails: ink coverage per thumbnail pixel (4 x 4 samples), drawn in the ink colour over transparency. */
  const thumbsSoon = debounce(() => drawThumbs(), 350);
  function drawThumbs() {
    if (S.panel !== 'plates') return;
    const cvs = Array.from(document.querySelectorAll('#plateList .pthumb'));
    if (!cvs.length) return;
    const has = canExport() && pal;
    const { W, H } = outPx();
    const tw = 192, th = 144, f = Math.min(tw / W, th / H), w = Math.max(1, Math.round(W * f)), h = Math.max(1, Math.round(H * f));
    const ox = Math.floor((tw - w) / 2), oy = Math.floor((th - h) / 2);
    const k = S.k, cov = new Float32Array(k * w * h), tot = new Float64Array(k);
    if (has) {
      const R = makeRenderer({ printSim: false }), sx = W / w, sy = H / h;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        for (let j = 0; j < 4; j++) for (let i2 = 0; i2 < 4; i2++) {
          const m = R.maskAt(Math.floor((x + (i2 + 0.5) / 4) * sx) + 0.5, Math.floor((y + (j + 0.5) / 4) * sy) + 0.5);
          if (m) for (let i = 0; i < k; i++) if (m & (1 << i)) cov[i * w * h + y * w + x] += 1 / 16;
        }
      }
    }
    cvs.forEach((c, i) => {
      if (i >= k) return;
      const ctx = c.getContext('2d');
      ctx.clearRect(0, 0, tw, th);
      const id = ctx.createImageData(w, h), D = id.data, col = TC.hexToRgb(S.inks[i]);
      let sum = 0;
      for (let p = 0; p < w * h; p++) {
        const a = cov[i * w * h + p];
        sum += a;
        D[p * 4] = col[0]; D[p * 4 + 1] = col[1]; D[p * 4 + 2] = col[2]; D[p * 4 + 3] = Math.round(a * 255);
      }
      tot[i] = sum / (w * h);
      ctx.putImageData(id, ox, oy);
      ctx.strokeStyle = 'rgba(255,255,255,.25)'; ctx.lineWidth = 1;
      ctx.strokeRect(ox + 0.5, oy + 0.5, w - 1, h - 1);
      const lbl = c.parentNode.querySelector('.pcov');
      if (lbl) lbl.textContent = has ? `覆蓋 ${round(tot[i] * 100, 1)}%` : '';
    });
  }
  $('#plateFile').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const data = await TC.readImageFile(f);
      const b = TC.plateBits(data);
      plates[plateTarget] = Object.assign(b, { name: f.name });
      const { W, H } = outPx();
      if (b.w !== W || b.h !== H) TC.notify(`色版是 ${b.w}×${b.h}，輸出是 ${W}×${H}，已縮放對應`);
      renderPlates(); updateSourceUI();
      if (S.stage !== 'image') setStage('image'); else requestRender();
    } catch (err) { TC.notify('讀取失敗：' + err.message); }
  });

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
          if (doc) fitImage(false);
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
      if (doc) { S.scale = 100; S.offXmm = 0; S.offYmm = 0; S.outWmm = (doc.w / REF_DPI) * 25.4; S.outHmm = (doc.h / REF_DPI) * 25.4; }
    } else if (p && p.s) {
      let [w, h] = p.s;
      if (S.outWmm > S.outHmm) [w, h] = [h, w];
      S.outWmm = w; S.outHmm = h;
      if (doc) fitImage(false);
    }
    if (!quiet) { layoutChanged(true); fitView(); }
  }
  function fitImage(fill) {
    if (!doc) return;
    const sw = mmToPx((doc.w / REF_DPI) * 25.4), sh = mmToPx((doc.h / REF_DPI) * 25.4);
    const { W, H } = outPx();
    S.scale = round((fill ? Math.max(W / sw, H / sh) : Math.min(W / sw, H / sh)) * 100, 3);
    centerImage();
  }
  function centerImage() {
    if (!doc) return;
    const m = docMm();
    S.offXmm = (S.outWmm - m.w) / 2;
    S.offYmm = (S.outHmm - m.h) / 2;
  }
  const leaveSrc = () => { if (S.sizePreset === 'src') { S.sizePreset = 'custom'; syncSizeChips(); } };
  const renderSoon = debounce(() => requestRender(), 30);
  function layoutChanged(final) {
    syncSizeChips(); updateControls(); updateInfo();
    if (final) resampleSoon();
    if (doc) { const m = docMm(); $('#imSize').textContent = $('#imSize').textContent.replace(/[\d.]+×[\d.]+ mm/, `${round(m.w, 1)}×${round(m.h, 1)} mm`); }
    if (final) { save(); renderPlates(); requestRender(); } else renderSoon();
  }
  function dotsChanged(final) {
    updateInfo(); showDetail();
    if (S.swatchMode === 'dots') drawChartSoon();
    if (final) save();
    renderSoon();
  }

  /* ------------------------------------------------------ export */
  function checkSize() {
    const { W, H } = outPx();
    if (W > 32767 || H > 32767 || W * H > 250e6) { TC.notify(`輸出 ${W}×${H} px 超過瀏覽器上限，請降低解析度或尺寸`); return null; }
    return { W, H };
  }
  const baseOut = () => `${(doc ? doc.name : 'screentoner').replace(/\.[^.]+$/, '')}_${S.dpi}dpi`;

  /** Render the output into a canvas. pick(mask) -> 0xAABBGGRR. */
  async function renderOut(W, H, pick, onP) {
    const R = makeRenderer({ printSim: false }); // the file always carries the nominal dots
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    const band = Math.max(1, Math.floor(4e6 / W));
    for (let y0 = 0; y0 < H; y0 += band) {
      const bh = Math.min(band, H - y0);
      const id = ctx.createImageData(W, bh), D = new Uint32Array(id.data.buffer);
      for (let y = 0; y < bh; y++) {
        const py = y0 + y + 0.5, row = y * W;
        for (let x = 0; x < W; x++) D[row + x] = pick(R.maskAt(x + 0.5, py));
      }
      ctx.putImageData(id, 0, y0);
      onP((y0 + bh) / H);
      await nextFrame();
    }
    return c;
  }
  function compositePick() {
    const abgr = (p) => 0xff000000 | ((p & 255) << 16) | (p & 0xff00) | ((p >> 16) & 255);
    let bgU = 0;
    if (S.outBg !== 'transparent') bgU = abgr(packHex(S.outBg === 'white' ? '#ffffff' : S.previewBg));
    const T = maskTable(0).map(abgr);
    T[0] = bgU;
    const U = new Uint32Array(T);
    return (m) => U[m];
  }
  // plates: black ink; everything else transparent (white when the output background is not transparent)
  const platePick = (i) => { const off = S.outBg === 'transparent' ? 0 : 0xffffffff; return (m) => (m & (1 << i) ? 0xff000000 : off); };

  let exporting = false;
  async function withProgress(fn) {
    if (exporting) return;
    exporting = true;
    const prog = $('#progress');
    $('#exportPNG').disabled = true; $('#exportZip').disabled = true;
    prog.hidden = false;
    const setP = (p, t) => { prog.querySelector('.bar').style.setProperty('--p', p + '%'); prog.querySelector('span').textContent = t; };
    try { await fn(setP); }
    catch (e) { TC.notify('輸出失敗：' + e.message); setP(0, '失敗'); }
    finally {
      exporting = false;
      $('#exportPNG').disabled = !canExport(); $('#exportZip').disabled = !canExport();
      setTimeout(() => { prog.hidden = true; }, 2500);
    }
  }
  function exportHalftone() {
    const sz = checkSize();
    if (!sz || !canExport()) return;
    return withProgress(async (setP) => {
      const c = await renderOut(sz.W, sz.H, compositePick(), (f) => setP(f * 90, `繪製 ${Math.round(f * 100)}%`));
      setP(95, '壓縮 PNG…');
      await TC.download(await TC.canvasPng(c, S.dpi), `${baseOut()}.png`);
      setP(100, `完成 ${sz.W}×${sz.H} px`);
    });
  }
  function exportPlate(i) {
    const sz = checkSize();
    if (!sz || !canExport()) return;
    return withProgress(async (setP) => {
      const c = await renderOut(sz.W, sz.H, platePick(i), (f) => setP(f * 90, `${L[i]} 版 ${Math.round(f * 100)}%`));
      setP(95, '壓縮 PNG…');
      await TC.download(await TC.canvasPng(c, S.dpi), `${baseOut()}_${L[i]}.png`);
      setP(100, `完成 ${L[i]} 版`);
    });
  }
  function settingsText() {
    const { W, H } = outPx();
    const lines = [
      'Screentoner', `${S.overprint ? '疊印' : '不疊印'} · 每色 ${S.N} 格 · 網點擴大 ${S.gain}`,
      `輸出 ${W}×${H} px · ${round(S.outWmm, 2)}×${round(S.outHmm, 2)} mm · ${S.dpi} dpi`, `紙 ${S.paper}`,
    ];
    for (let i = 0; i < S.k; i++) {
      const s = S.screens[S.overprint ? i : 0];
      const shape = { dot: '圓點', line: '線網', noise: '雜訊', scratch: '刮網' }[s.shape];
      const scr = s.shape === 'scratch' ? `（刮痕 ${s.scratchLen} 格 ${s.scratchAngle}° ${s.scratchAmt}%）` : '';
      lines.push(`${L[i]} 版  ${S.inks[i]}  ${shape} ${s.lpi} lpi ${s.angle}°${scr}${plates[i] ? '  (匯入的色版)' : ''}`);
    }
    if (S.blur > 0) lines.push(`模糊 ${S.blur} px（原圖像素）`);
    if (lineMask) lines.push(`線稿 → ${L[Math.min(S.lineInk, S.k - 1)]} 版`);
    return lines.join('\n') + '\n';
  }
  function exportZip() {
    const sz = checkSize();
    if (!sz || !canExport()) return;
    return withProgress(async (setP) => {
      const files = [], steps = S.k + 1, base = baseOut();
      let c = await renderOut(sz.W, sz.H, compositePick(), (f) => setP((f / steps) * 90, `合成圖 ${Math.round(f * 100)}%`));
      files.push({ name: `${base}.png`, blob: await TC.canvasPng(c, S.dpi) });
      for (let i = 0; i < S.k; i++) {
        c = await renderOut(sz.W, sz.H, platePick(i), (f) => setP(((i + 1 + f) / steps) * 90, `${L[i]} 版 ${Math.round(f * 100)}%`));
        files.push({ name: `${base}_${L[i]}.png`, blob: await TC.canvasPng(c, S.dpi) });
      }
      c = null;
      files.push({ name: `${base}_設定.txt`, blob: new Blob([settingsText()], { type: 'text/plain' }) });
      setP(95, '打包…');
      await TC.download(await TC.makeZip(files), `${base}.zip`);
      setP(100, `完成 ${files.length} 個檔案`);
    });
  }

  /* ------------------------------------------------------ info */
  function updateInfo() {
    if (!pal) return;
    updateTiles();
    const s = curScreen();
    const el = $('#dotInfo');
    const cellPx = S.dpi / s.lpi;
    if (s.shape === 'noise') {
      el.textContent = `顆粒約 ${round(Math.max(1, cellPx / 3), 1)} px（${round(25.4 / s.lpi / 3, 3)} mm）`;
    } else {
      const levels = Math.floor(cellPx * cellPx) + 1;
      el.textContent = `網點格 ${round(cellPx, 2)} px（${round(25.4 / s.lpi, 3)} mm）· ${levels} 階`;
      if (levels < S.N + 1) {
        const w = document.createElement('span');
        w.className = 'warn';
        w.textContent = `\n少於色表 ${S.N + 1} 階：提高解析度或降低線數`;
        el.appendChild(w);
      }
    }
    const { W, H } = outPx();
    let o = `${W} × ${H} px · ${round(S.outWmm, 1)} × ${round(S.outHmm, 1)} mm · ${S.dpi} dpi`;
    if (W > 32767 || H > 32767 || W * H > 250e6) o += '\n超過瀏覽器可輸出的大小';
    $('#outInfo').textContent = canExport() ? o : ' ';
  }

  /* ------------------------------------------------------ build controls */
  const unitTo = (mm) => (S.unit === 'px' ? mmToPx(mm) : S.unit === 'in' ? mm / 25.4 : mm);
  const unitFrom = (v) => (S.unit === 'px' ? pxToMm(v) : S.unit === 'in' ? v * 25.4 : v);
  const unitDigits = () => (S.unit === 'px' ? 0 : S.unit === 'in' ? 3 : 1);

  numCtl({ host: $('#ctlN'), label: '每色分格', min: 1, max: 50, step: 1, digits: 0, unit: () => `格 · ${TC.pct(1, S.N)}%`,
    presets: [5, 7, 10, 20].map((v) => ({ label: String(v), v })),
    get: () => S.N, set: (v, fin) => { if (v !== S.N || fin) { S.N = v; selected = -1; paletteChanged(fin); } } });
  numCtl({ host: $('#ctlGain'), label: '網點擴大', title: '印刷時網點會變大：色表顏色依此推算', min: 1, max: 4, step: 0.05, digits: 2, unit: 'γ',
    presets: [{ label: '無', v: 1 }, { label: '平版', v: 1.4 }, { label: '孔版', v: 2.5 }],
    get: () => S.gain, set: (v, fin) => { S.gain = v; paletteChanged(fin); } });

  numCtl({ host: $('#ctlBright'), label: '明度', min: -100, max: 100, step: 1, digits: 0,
    get: () => S.bright, set: (v, fin) => { S.bright = v; if (tone) convChanged(); else if (fin) save(); } });
  numCtl({ host: $('#ctlContrast'), label: '對比', min: -100, max: 100, step: 1, digits: 0,
    get: () => S.contrast, set: (v, fin) => { S.contrast = v; if (tone) convChanged(); else if (fin) save(); } });
  numCtl({ host: $('#ctlWeight'), label: '色相 ↔ 明度', title: '對色時優先保留色相，或優先保留明暗', min: 0, max: 100, step: 1, digits: 0,
    presets: [{ label: '色相', v: 0 }, { label: '均衡', v: 50 }, { label: '明度', v: 100 }],
    get: () => S.lightWeight, set: (v, fin) => { S.lightWeight = v; if (tone) convChanged(); else if (fin) save(); } });
  numCtl({ host: $('#ctlBlur'), label: '模糊', title: '以原圖像素為單位，讓顏色交界的網點漸變過渡', min: 0, max: 40, step: 0.5, digits: 1, unit: 'px', hardMin: 0, hardMax: 300,
    presets: [0, 2, 5, 10].map((v) => ({ label: String(v), v })),
    get: () => S.blur, set: (v) => { S.blur = v; blurChanged(); } });
  numCtl({ host: $('#ctlLineTh'), label: '線稿門檻', min: 1, max: 99, step: 1, digits: 0, unit: '%',
    get: () => S.lineTh, set: (v, fin) => { S.lineTh = v; if (lineImg) lineChanged(); else if (fin) save(); } });

  numCtl({ host: $('#ctlLpi'), label: '線數', min: () => lpiRange()[0], max: () => lpiRange()[1], hardMin: () => lpiRange()[0], hardMax: () => lpiRange()[1], step: 0.5, log: true, digits: 1, unit: 'lpi',
    presets: [60, 85, 100, 120].map((v) => ({ label: String(v), v })),
    get: () => curScreen().lpi, set: (v, fin) => { setScreen('lpi', v); dotsChanged(fin); } });
  numCtl({ host: $('#ctlAngle'), label: '角度', min: -90, max: 90, step: 0.5, digits: 1, unit: '°', hardMin: -360, hardMax: 360,
    presets: [0, 15, 45, 75].map((v) => ({ label: v + '°', v })),
    get: () => curScreen().angle, set: (v, fin) => { setScreen('angle', v); dotsChanged(fin); } });
  numCtl({ host: $('#ctlScrLen'), label: '刮痕長度', min: 1, max: 12, step: 0.5, digits: 1, unit: '格',
    get: () => curScreen().scratchLen, set: (v, fin) => { setScreen('scratchLen', v); dotsChanged(fin); } });
  numCtl({ host: $('#ctlScrAngle'), label: '刮痕角度', min: -90, max: 90, step: 1, digits: 0, unit: '°', hardMin: -360, hardMax: 360,
    get: () => curScreen().scratchAngle, set: (v, fin) => { setScreen('scratchAngle', v); dotsChanged(fin); } });
  numCtl({ host: $('#ctlScrAmt'), label: '刮除比例', title: '變淺的部分有多少是靠刮痕（其餘靠縮小網點）', min: 0, max: 100, step: 1, digits: 0, unit: '%',
    get: () => curScreen().scratchAmt, set: (v, fin) => { setScreen('scratchAmt', v); dotsChanged(fin); } });
  numCtl({ host: $('#ctlDpi'), label: '解析度', min: 150, max: 2400, step: 1, log: true, digits: 0, unit: 'dpi', hardMin: 36, hardMax: 4800,
    presets: [350, 600, 1200].map((v) => ({ label: String(v), v })),
    get: () => S.dpi, set: (v, fin) => { S.dpi = v; dotsChanged(fin); layoutChanged(fin); } });

  const sizeCtl = (host, label, key) => numCtl({ host, label, min: 10, max: 1000, log: true, hardMin: 1, hardMax: 5000,
    unit: () => S.unit, digits: unitDigits, toDisp: unitTo, fromDisp: unitFrom,
    get: () => S[key], set: (v, fin) => { S[key] = v; S.sizePreset = 'custom'; layoutChanged(fin); if (fin) fitView(); } });
  sizeCtl($('#ctlW'), '寬', 'outWmm');
  sizeCtl($('#ctlH'), '高', 'outHmm');

  numCtl({ host: $('#ctlSrcDpi'), label: '圖片解析度', min: 36, max: () => S.dpi, step: 1, log: true, digits: 0, unit: 'dpi', hardMin: 10, hardMax: () => S.dpi,
    title: '圖片印在紙上每英吋幾個像素。越高越細緻、越低越像素化；尺寸不變。超過線數約 2 倍後差別就不大，最高等於輸出解析度。',
    presets: [150, 300, 600].map((v) => ({ label: String(v), v })),
    get: () => Math.min(S.srcDpi, S.dpi), set: (v, fin) => { S.srcDpi = v; layoutChanged(fin); } });
  numCtl({ host: $('#ctlScale'), label: '縮放', min: 5, max: 800, step: 0.1, log: true, digits: 1, unit: '%', hardMin: 0.1, hardMax: 10000,
    get: () => S.scale, set: (v, fin) => { S.scale = v; leaveSrc(); layoutChanged(fin); } });
  const offRange = (key, dim) => () => Math.max(S[key], doc ? docMm()[dim] : 0);
  numCtl({ host: $('#ctlX'), label: '左右', min: () => -offRange('outWmm', 'w')(), max: offRange('outWmm', 'w'), digits: 1, unit: 'mm', hardMin: -1e5, hardMax: 1e5,
    get: () => S.offXmm, set: (v, fin) => { S.offXmm = v; leaveSrc(); layoutChanged(fin); } });
  numCtl({ host: $('#ctlY'), label: '上下', min: () => -offRange('outHmm', 'h')(), max: offRange('outHmm', 'h'), digits: 1, unit: 'mm', hardMin: -1e5, hardMax: 1e5,
    get: () => S.offYmm, set: (v, fin) => { S.offYmm = v; leaveSrc(); layoutChanged(fin); } });

  /* ------------------------------------------------------ wiring */
  onSeg('#stageTab', setStage);
  onSeg('#printMode', (v) => { S.overprint = v === 'ov'; selected = -1; syncScreenUI(); paletteChanged(true); dotsChanged(true); });
  onSeg('#screenInk', (v) => { S.editInk = +v; syncScreenUI(); });
  onSeg('#shape', (v) => { setScreen('shape', v); $('#scratchBox').hidden = v !== 'scratch'; dotsChanged(true); });
  onSeg('#lineInk', (v) => { S.lineInk = +v; save(); requestRender(); });
  onSeg('#convMode', (v) => { S.convMode = v; if (tone) convChanged(); else save(); });
  onSeg('#swatchMode', (v) => { S.swatchMode = v; save(); drawChart(); });
  onSeg('#applyMode', (v) => { S.applyMode = v; dotsChanged(true); });
  onSeg('#unit', (v) => { S.unit = v; save(); updateControls(); });
  onSeg('#viewMode', (v) => { S.viewMode = v; $('#viewPlate').hidden = v !== 'plate'; save(); requestRender(); });
  onSeg('#viewPlate', (v) => { S.viewPlate = +v; save(); requestRender(); });
  onSeg('#dragMode', (v) => { S.dragMode = v; ov.classList.toggle('moving', v === 'move'); save(); drawOverlay(); });
  onSeg('#outBg', (v) => { S.outBg = v; save(); updateTiles(); renderPlates(); outNote(); });
  function outNote() {
    $('#outNote').textContent = S.outBg === 'transparent'
      ? '合成圖、每張色版、色票 PNG 都是透明背景；色版只有上墨的像素。'
      : S.outBg === 'white' ? '合成圖與色版以白色為底。' : '合成圖以預覽背景色為底，色版為白底。';
  }

  /* ---- right pane: one settings panel at a time, tiles show the current values */
  onSeg('#tiles', (v) => setPanel(v));
  function setPanel(v) {
    S.panel = v;
    setSeg('#tiles', v);
    $$('.rscroll .panel').forEach((p) => { p.hidden = p.dataset.p !== v; });
    $('.rscroll').scrollTop = 0;
    try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* ignore */ }
    if (v === 'plates') thumbsSoon();
  }
  const SHAPE_NAME = { dot: '圓點', line: '線網', noise: '雜訊', scratch: '刮網' };
  function updateTiles() {
    const t = (v, text) => { const el = $(`#tiles button[data-v="${v}"] span`); if (el) el.textContent = text; };
    t('img', tone ? `${S.convMode === 'smooth' ? '平滑' : '色塊'}${S.blur > 0 ? ' · 模糊 ' + S.blur : ''}` : '未匯入');
    t('line', lineImg ? `${L[Math.min(S.lineInk, S.k - 1)]} 色實印` : '未匯入');
    const sc = activeScreens();
    const same = sc.every((x) => x.lpi === sc[0].lpi && x.shape === sc[0].shape);
    t('screen', same ? `${round(sc[0].lpi, 1)} lpi · ${SHAPE_NAME[sc[0].shape]}` : '各版不同');
    const pr = PRESETS.find((q) => q.id === S.sizePreset && q.id !== 'rot');
    t('layout', pr && pr.id !== 'src' ? pr.label : `${round(S.outWmm, 0)}×${round(S.outHmm, 0)} mm`);
    const n = plates.slice(0, S.k).filter(Boolean).length;
    t('plates', `${S.k} 版${n ? ` · ${n} 替換` : ''}`);
    t('out', S.outBg === 'transparent' ? '透明 PNG' : S.outBg === 'white' ? '白底 PNG' : '同預覽');
  }
  $('#resetScreens').addEventListener('click', () => {
    const shape = S.screens[0].shape;
    S.screens = JSON.parse(JSON.stringify(DEF.screens));
    S.screens.forEach((x) => { x.shape = shape; });
    syncScreenUI(); dotsChanged(true);
  });
  function syncScreenUI() {
    $('#screenInk').hidden = !(S.overprint && S.k > 1);
    if (S.editInk >= S.k) S.editInk = -1;
    setSeg('#screenInk', S.overprint && S.k > 1 ? S.editInk : -1);
    setSeg('#shape', curScreen().shape);
    $('#scratchBox').hidden = curScreen().shape !== 'scratch';
    updateControls(); updateInfo();
  }
  $('#previewBg').addEventListener('input', (e) => { S.previewBg = e.target.value; save(); renderSoon(); });
  $('#bgFromPaper').addEventListener('click', () => { S.previewBg = S.paper; $('#previewBg').value = S.paper; save(); requestRender(); });
  $('#fitImg').addEventListener('click', () => { fitImage(false); leaveSrc(); layoutChanged(true); });
  $('#fillImg').addEventListener('click', () => { fitImage(true); leaveSrc(); layoutChanged(true); });
  $('#centerImg').addEventListener('click', () => { centerImage(); leaveSrc(); layoutChanged(true); });
  $('#resetImg').addEventListener('click', () => { S.scale = 100; centerImage(); leaveSrc(); layoutChanged(true); });
  $('#cropToImg').addEventListener('click', () => {
    if (!doc) return;
    const m = docMm();
    S.outWmm = m.w; S.outHmm = m.h; S.offXmm = 0; S.offYmm = 0; S.sizePreset = 'custom';
    layoutChanged(true); fitView();
  });
  $('#exportPNG').addEventListener('click', exportHalftone);
  $('#exportZip').addEventListener('click', exportZip);
  $('#zoomIn').addEventListener('click', () => setZoom(view.zoom * 1.5));
  $('#zoomOut').addEventListener('click', () => setZoom(view.zoom / 1.5));
  $('#zoom100').addEventListener('click', () => setZoom(1));
  $('#zoomFit').addEventListener('click', fitView);

  const baseName = () => `screentoner_${S.k}c_N${S.N}${S.overprint ? '_ov' : ''}`;
  $('#expPNG').addEventListener('click', async () => {
    const c = TC.renderSwatchSheet(pal);
    TC.download(await TC.canvasPng(c), baseName() + '.png');
  });
  $('#expGPL').addEventListener('click', () => TC.download(TC.exportGPL(pal), baseName() + '.gpl'));
  $('#expACO').addEventListener('click', () => TC.download(TC.exportACO(pal), baseName() + '.aco'));
  $('#expASE').addEventListener('click', () => TC.download(TC.exportASE(pal), baseName() + '.ase'));
  const CFG_KEYS = ['k', 'paper', 'N', 'gain', 'overprint', 'dpi', 'applyMode', 'srcDpi', 'convMode', 'bright', 'contrast', 'lightWeight', 'blur', 'lineInk', 'lineTh'];
  $('#saveCfg').addEventListener('click', () => {
    const cfg = { app: 'screentoner', version: 2, inks: S.inks, screens: S.screens };
    CFG_KEYS.forEach((key) => { cfg[key] = S[key]; });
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
      CFG_KEYS.forEach((key) => { if (cfg[key] !== undefined) S[key] = cfg[key]; });
      if (Array.isArray(cfg.inks)) cfg.inks.forEach((c, i) => { if (i < 3 && isHex(c)) S.inks[i] = normHex(c); });
      if (Array.isArray(cfg.screens)) cfg.screens.forEach((s, i) => { if (i < 3 && s) Object.assign(S.screens[i], s); });
      else if (cfg.lpi) Object.assign(S.screens[0], { lpi: cfg.lpi, angle: cfg.angle || 45 }); // version 1
      S.k = clamp(S.k | 0, 1, 3); S.N = clamp(S.N | 0, 1, 50); S.overprint = !!S.overprint;
      selected = -1;
      syncStatic(); inkCountChanged();
      TC.notify('已載入設定');
    } catch (err) { TC.notify('載入失敗：' + err.message); }
  });

  // files in: click, drop, paste
  $('#dropzone').addEventListener('click', () => $('#imgFile').click());
  $('#openImg').addEventListener('click', () => $('#imgFile').click());
  $('#removeImg').addEventListener('click', removeTone);
  $('#openLine').addEventListener('click', () => $('#lineFile').click());
  $('#removeLine').addEventListener('click', removeLine);
  $('#imgFile').addEventListener('change', (e) => { loadToneFile(e.target.files[0]); e.target.value = ''; });
  $('#lineFile').addEventListener('change', (e) => { loadLineFile(e.target.files[0]); e.target.value = ''; });
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragover'); });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragover'); } });
  window.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0;
    document.body.classList.remove('dragover');
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f) return;
    if (e.target.closest && e.target.closest('#lineSec')) loadLineFile(f); else loadToneFile(f);
  });
  window.addEventListener('paste', (e) => {
    const it = Array.from(e.clipboardData ? e.clipboardData.items : []).find((i) => i.type.startsWith('image/'));
    if (it) loadToneFile(it.getAsFile());
  });

  function restoreState(o) {
    Object.assign(S, o);
    S.k = clamp(S.k | 0, 1, 3);
    selected = -1; hovered = -1;
    if (S.editInk >= S.k) S.editInk = -1;
    renderInks();
    inkColoursChanged();
    syncStatic();
    syncSizeChips();
    rebuildPalette();
    drawChart(); showDetail(); updateControls(); updateInfo(); outNote();
    if (tone || lineImg) reconvertSoon(); else requestRender();
    if (doc) { const m = docMm(); $('#imSize').textContent = $('#imSize').textContent.replace(/[\d.]+×[\d.]+ mm/, `${round(m.w, 1)}×${round(m.h, 1)} mm`); }
  }
  $('#undoBtn').addEventListener('click', () => history.go(-1));
  $('#redoBtn').addEventListener('click', () => history.go(1));

  function syncStatic() {
    setSeg('#printMode', S.overprint ? 'ov' : 'ex');
    setSeg('#swatchMode', S.swatchMode); setSeg('#applyMode', S.applyMode); setSeg('#unit', S.unit);
    setSeg('#viewMode', S.viewMode); setSeg('#dragMode', S.dragMode); setSeg('#outBg', S.outBg);
    setSeg('#convMode', S.convMode);
    setSeg('#viewPlate', S.viewPlate); $('#viewPlate').hidden = S.viewMode !== 'plate';
    ov.classList.toggle('moving', S.dragMode === 'move');
    $('#previewBg').value = S.previewBg;
    syncScreenUI();
  }

  let rzT = 0;
  new ResizeObserver(() => {
    clearTimeout(rzT);
    rzT = setTimeout(() => { if (S.stage === 'chart') drawChart(); else if (sizeCanvases()) requestRender(); }, 60);
  }).observe(document.body);

  window.screentoner = {
    state: S, plates, get palette() { return pal; }, get toneSrc() { return toneSrc; }, get toneBase() { return toneBase; }, get lineMask() { return lineMask; }, get doc() { return doc; },
    get chart() { return chart; }, loadToneFile, loadLineFile, exportHalftone, exportZip, exportPlate, fitView, setZoom, makeRenderer, setStage,
  };

  // init
  renderInks();
  inkColoursChanged();
  syncStatic();
  renderSizeChips();
  rebuildPalette();
  updateSourceUI();
  updateInfo();
  updateControls();
  showDetail();
  outNote();
  setPanel(S.panel || 'img');
  setStage(S.stage === 'image' ? 'image' : 'chart');
  history.commit();
})();
