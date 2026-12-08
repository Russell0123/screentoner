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
    stage: 'chart', swatchMode: 'flat', panel: 'img', viewPlate: -1,
    dpi: 600, applyMode: 'cell',
    convMode: 'block', bright: 0, contrast: 0, lightWeight: 50, blur: 0, lineInk: 0, lineTh: 50,
    srcDpi: 600, sampleV: 2, sizePreset: 'src', outWmm: 182, outHmm: 257, unit: 'mm', lockRatio: true,
    basePx: null, // pixel size of the first image (or PSD document): the "same as original" size
    layers: [],   // [{id, name, role: tone|line|off, iw, ih, x, y, w, h}] top first; x/y/w/h in mm on the canvas
    selLayer: null,
    previewBg: '#ffffff', outBg: 'transparent',
  };
  const S = JSON.parse(JSON.stringify(DEF));
  try {
    const cur = localStorage.getItem(STORE);
    if (cur) {
      const o = JSON.parse(cur);
      // the image dpi used to set the print size; now it is a sampling density, so start from the new default
      if (o.sampleV !== 2) { delete o.srcDpi; o.sampleV = 2; }
      ['layers', 'basePx', 'selLayer', 'viewMode', 'editInk', 'scale', 'offXmm', 'offYmm'].forEach((k) => delete o[k]);
      if (o.panel === 'line') o.panel = 'img';
      if (o.panel === 'plates') o.panel = 'screen';
      if (typeof o.viewPlate === 'number' && o.viewPlate >= 0 && o.panel !== 'screen') o.viewPlate = -1;
      Object.assign(S, o);
    }
  } catch (e) { /* storage unavailable */ }
  S.inks = (S.inks || DEF.inks).slice(0, 3);
  while (S.inks.length < 3) S.inks.push(DEF.inks[S.inks.length]);
  if (!Array.isArray(S.screens)) S.screens = JSON.parse(JSON.stringify(DEF.screens));
  for (let i = 0; i < 3; i++) S.screens[i] = Object.assign({}, DEF.screens[i], S.screens[i] || {});
  if (!['img', 'screen', 'layout', 'out'].includes(S.panel)) S.panel = 'img';
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* ignore */ } history.commit(); };

  /* ---- undo / redo of settings and layer placement (Ctrl+Z, Ctrl+Shift+Z). Image pixels and imported plates are not part of it. */
  const VIEW_KEYS = ['stage', 'swatchMode', 'panel', 'viewPlate', 'unit', 'selLayer'];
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
  let doc = null;        // {name, w, h}: pixel size of the composited canvas
  let tone = null;       // composited ImageData of the halftone layers
  let toneBase = null;   // converted planes
  let toneSrc = null;    // converted planes after blur and resampling
  let lineImg = null;    // {name, data: ImageData}: composited line-art layers
  let lineMask = null;   // {w, h, bits, count}
  const imgs = new Map(); // layer id -> {data: ImageData, canvas}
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
  /** Print density of an image at 100 %: "same as original" prints the pixels at this density. */
  const REF_DPI = 350;
  /** Output px per composited px. */
  const srcScale = () => (doc ? outPx().W / doc.w : 1);
  /** Composited px per output px after resampling to the image dpi (never above the output dpi). */
  const sampleRatio = () => (Math.min(S.srcDpi, S.dpi) / S.dpi) * srcScale();
  const dpr = () => window.devicePixelRatio || 1;
  const anyPlate = () => plates.slice(0, S.k).some(Boolean);
  const canExport = () => !!doc || anyPlate();
  function debounce(fn, ms) { let t = 0; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
  const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const themeBg = () => TC.hexToRgb(cssVar('--bg') || '#f1f1ef');
  const ACCENT = () => cssVar('--accent') || '#ff1f8f';
  const multi = () => S.overprint && S.k > 1;

  /** Set a screen value on one plate (i) or, without i, on every plate (angles rotate together, keeping their spacing). */
  function setScreen(key, v, i) {
    if (i !== undefined) { S.screens[i][key] = v; return; }
    if (key === 'angle' || key === 'scratchAngle') {
      const d = v - S.screens[0][key];
      S.screens.forEach((sc) => { sc[key] = Math.round((sc[key] + d) * 10) / 10; });
    } else S.screens.forEach((sc) => { sc[key] = v; });
  }
  /** One plate's lpi stays within -20% .. +25% of the other plates' mean. */
  function lpiRange(i) {
    if (i === undefined || !multi()) return [10, 200];
    const o = S.screens.slice(0, S.k).filter((_, j) => j !== i), m = o.reduce((a, b) => a + b.lpi, 0) / o.length;
    return [Math.max(10, m * 0.8), Math.min(200, m * 1.25)];
  }
  const activeScreens = () => (S.overprint ? S.screens.slice(0, S.k) : [S.screens[0]]);

  /* ---- segmented toggles: a highlight slides to the chosen option */
  const segRO = new ResizeObserver((es) => es.forEach((e) => segInd(e.target)));
  function segInd(box) {
    if (!box || !box.classList || !box.classList.contains('seg')) return;
    let ind = box.querySelector(':scope > .seg-ind');
    if (!ind) {
      ind = document.createElement('span');
      ind.className = 'seg-ind';
      box.prepend(ind);
      box.classList.add('has-ind');
      segRO.observe(box);
    }
    const on = box.querySelector(':scope > button.on');
    if (!on || !box.offsetWidth) { ind.style.opacity = 0; return; }
    ind.style.width = on.offsetWidth + 'px';
    ind.style.transform = `translateX(${on.offsetLeft}px)`;
    ind.style.opacity = 1;
    if (!ind.classList.contains('ready')) { void ind.offsetWidth; ind.classList.add('ready'); }
  }
  function setSeg(sel, v) {
    const box = typeof sel === 'string' ? $(sel) : sel;
    if (!box) return;
    box.querySelectorAll(':scope > button').forEach((b) => b.classList.toggle('on', b.dataset.v === String(v)));
    segInd(box);
  }
  function onSeg(sel, fn) { $(sel).addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b || !b.dataset.v || b.parentNode !== $(sel)) return; setSeg(sel, b.dataset.v); fn(b.dataset.v); }); }
  function inkSeg(sel, cur, all) {
    const box = $(sel);
    box.innerHTML = '';
    if (all) {
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.v = '-1'; b.textContent = '全部';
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
    setSeg(box, cur);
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
      src: toneSrc, docW: doc ? doc.w : 1, docH: doc ? doc.h : 1, scale: srcScale(), offX: 0, offY: 0,
      line: lineMask ? { w: lineMask.w, h: lineMask.h, bits: lineMask.bits, ink: Math.min(S.lineInk, S.k - 1) } : null,
      plates: plates.slice(0, S.k), outW: W, outH: H, printSim: false,
    }, extra || {}));
  }

  /* ----------------------------------- number field with steppers (+ optional slider) */
  let controls = [];
  let uid = 0;
  const ARROW = (up) => `<svg viewBox="0 0 8 5" aria-hidden="true"><path d="${up ? 'M0 5L4 0l4 5z' : 'M0 0l4 5 4-5z'}"/></svg>`;
  function numCtl(o) {
    const id = 'n' + (++uid);
    const val = (x) => (typeof x === 'function' ? x() : x);
    const toD = o.toDisp || ((v) => v), fromD = o.fromDisp || ((v) => v);
    const dig = () => (o.digits === undefined ? 2 : val(o.digits));
    const el = document.createElement('div');
    el.className = 'ctl';
    el.innerHTML = `<div class="ctl-top"><label for="${id}"></label><span class="presets"></span>` +
      `<span class="numbox"><input type="number" id="${id}" step="any" inputmode="decimal"><span class="u"></span>` +
      `<span class="step"><button type="button" tabindex="-1" aria-label="加">${ARROW(true)}</button><button type="button" tabindex="-1" aria-label="減">${ARROW(false)}</button></span></span></div>` +
      (o.noBar ? '' : `<input type="range" class="bar" min="0" max="1000" step="1">`);
    el.querySelector('label').textContent = o.label;
    if (o.title) el.querySelector('label').title = o.title;
    const num = el.querySelector('input[type=number]'), bar = el.querySelector('.bar'), u = el.querySelector('.u');
    if (bar) bar.setAttribute('aria-label', o.label);
    const pre = el.querySelector('.presets');
    if (!(o.presets || []).length) pre.remove();
    (o.presets || []).forEach((p) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = p.label; b.dataset.v = p.v;
      b.addEventListener('click', () => { o.set(p.v, true); update(); });
      pre.appendChild(b);
    });
    const lo = () => val(o.min), hi = () => val(o.max);
    const hmin = () => (o.hardMin !== undefined ? val(o.hardMin) : lo()), hmax = () => (o.hardMax !== undefined ? val(o.hardMax) : hi());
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
      if (bar) {
        const p = val2pos(v);
        bar.value = p;
        bar.style.setProperty('--p', p / 10 + '%');
      }
      if (pre.isConnected) pre.querySelectorAll('button').forEach((b) => b.classList.toggle('on', Math.abs(+b.dataset.v - v) < 1e-6));
    }
    function update() {
      const v = o.get();
      if (document.activeElement !== num) num.value = round(toD(v), dig());
      u.textContent = val(o.unit) || '';
      paint(v);
    }
    if (bar) {
      bar.addEventListener('input', () => {
        const v = pos2val(+bar.value);
        o.set(v, false);
        num.value = round(toD(v), dig());
        bar.style.setProperty('--p', bar.value / 10 + '%');
      });
      bar.addEventListener('change', () => { o.set(pos2val(+bar.value), true); update(); });
    }
    num.addEventListener('change', () => {
      if (num.value === '' || !isFinite(+num.value)) { update(); return; }
      let v = clamp(fromD(+num.value), hmin(), hmax());
      if (o.step) v = Math.round(v / o.step) * o.step;
      o.set(v, true);
      num.blur();
      update();
    });
    // nudge by one display unit (Shift: ten)
    const nudge = () => (o.nudge !== undefined ? val(o.nudge) : 1);
    let pending = false;
    function stepBy(dir, big, fin) {
      let d = round(toD(o.get()), dig()) + dir * nudge() * (big ? 10 : 1);
      d = round(d, Math.max(dig(), 3));
      let v = clamp(fromD(d), hmin(), hmax());
      if (o.step) v = clamp(Math.round(v / o.step) * o.step, hmin(), hmax());
      o.set(v, !!fin);
      pending = !fin;
      update();
    }
    num.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') num.blur();
      else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); stepBy(e.key === 'ArrowUp' ? 1 : -1, e.shiftKey, true); num.value = round(toD(o.get()), dig()); }
    });
    el.querySelectorAll('.step button').forEach((b, bi) => {
      let t = 0;
      const dir = bi === 0 ? 1 : -1;
      const stop = () => { clearTimeout(t); t = 0; if (pending) { pending = false; o.set(o.get(), true); update(); } };
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        b.setPointerCapture(e.pointerId);
        stepBy(dir, e.shiftKey, false);
        const rep = (ms) => { t = setTimeout(() => { stepBy(dir, e.shiftKey, false); rep(60); }, ms); };
        rep(400);
      });
      b.addEventListener('pointerup', stop);
      b.addEventListener('pointercancel', stop);
      b.addEventListener('lostpointercapture', stop);
    });
    o.host.appendChild(el);
    const c = { update, el };
    controls.push(c);
    update();
    return c;
  }
  const updateControls = () => { controls = controls.filter((c) => c.el.isConnected || c.keep); controls.forEach((c) => c.update()); };

  /* ------------------------------------------------------------ inks */
  const PALETTE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5c-4.9 0-8.5 3.6-8.5 8.2 0 4.5 3.6 8.8 8.2 8.8 1.2 0 1.8-.8 1.8-1.7 0-1.2-1-1.6-1-2.6 0-1 .8-1.7 1.8-1.7h2.2c2.6 0 4-1.8 4-4.3 0-3.7-3.8-6.7-8.5-6.7z"/><rect class="dot" x="7" y="10" width="2.4" height="2.4"/><rect class="dot" x="10" y="6.6" width="2.4" height="2.4"/><rect class="dot" x="14.2" y="7.4" width="2.4" height="2.4"/></svg>';
  function renderInks() {
    const box = $('#inkList');
    box.innerHTML = '';
    const row = (tag, value, onSet, removable, cls) => {
      const r = document.createElement('div');
      r.className = 'ink' + (cls ? ' ' + cls : '');
      r.innerHTML = `<span class="tag"></span><input type="color"><label class="hexbox"><input type="text" class="hex" maxlength="7" spellcheck="false"><span class="iname"></span></label><button class="lib" type="button" title="常用墨色">${PALETTE_ICON}</button><span></span>`;
      r.querySelector('.tag').textContent = tag;
      const cp = r.querySelector('input[type=color]'), hx = r.querySelector('.hex');
      cp.value = value; hx.value = value;
      r.querySelector('.iname').textContent = TC.inkName(value);
      r.querySelector('.lib').setAttribute('aria-label', tag + ' 從常用墨色挑選');
      r.querySelector('.lib').addEventListener('click', (e) => openInkPop(e.currentTarget, (hex) => { cp.value = hex; hx.value = hex; onSet(hex, true); renderInks(); }));
      cp.setAttribute('aria-label', tag + ' 顏色');
      hx.setAttribute('aria-label', tag + ' 色碼');
      cp.addEventListener('input', () => { hx.value = cp.value; onSet(cp.value, false); });
      cp.addEventListener('change', () => { onSet(cp.value, true); r.querySelector('.iname').textContent = TC.inkName(cp.value); });
      hx.addEventListener('change', () => { if (isHex(hx.value)) { cp.value = normHex(hx.value); hx.value = cp.value; onSet(cp.value, true); r.querySelector('.iname').textContent = TC.inkName(cp.value); } else hx.value = cp.value; });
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
    if (S.viewPlate >= S.k) S.viewPlate = -1;
    S.lineInk = Math.min(S.lineInk, S.k - 1);
    renderInks();
    inkColoursChanged();
    paletteChanged(true);
    syncScreenUI();
  }
  // everything that shows ink chips
  function inkColoursChanged() {
    inkSeg('#lineInk', Math.min(S.lineInk, S.k - 1));
    renderPlates();
    renderOutPlates();
    paneTags();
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
  const reconvertSoon = debounce(async () => { if (tone && tone.width * tone.height > 2e6) await busy('分色中…'); reconvert(); renderAll(); thumbsSoon(); setStatus(); }, 250);
  function paletteChanged(final) {
    rebuildPalette();
    drawChart();
    showDetail();
    updateControls();
    if (final) save();
    if (tone || lineImg) reconvertSoon(); else renderAll();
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
    const bgc = themeBg().concat(255);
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
      c.inks.forEach((i) => { ctx.fillStyle = S.inks[i]; ctx.fillRect(x, p.y - 5 * d, 10 * d, 10 * d); ctx.strokeStyle = 'rgba(0,0,0,.18)'; ctx.lineWidth = d; ctx.strokeRect(x + 0.5 * d, p.y - 4.5 * d, 9 * d, 9 * d); x += 14 * d; });
      ctx.fillStyle = '#4a463f'; ctx.textAlign = 'left';
      ctx.fillText(label, x + 2 * d, p.y);
      ctx.textAlign = 'center';
    }
    const mark = (e, colour, wid) => {
      const loc = TC.chartLocate(model, fit, e);
      if (!loc) return;
      ctx.beginPath();
      if (loc.rect) ctx.rect(loc.rect[0], loc.rect[1], loc.rect[2], loc.rect[3]);
      else { hexPath(ctx, loc.x, loc.y, loc.outer); if (loc.inner > 0) hexPath(ctx, loc.x, loc.y, loc.inner); }
      ctx.lineJoin = 'miter';
      ctx.lineWidth = wid * d * 2.2; ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.stroke();
      ctx.lineWidth = wid * d; ctx.strokeStyle = colour; ctx.stroke();
    };
    if (hovered >= 0 && hovered !== selected) mark(hovered, '#1f1d1a', 1.5);
    if (selected >= 0) mark(selected, ACCENT(), 2);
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
    if (navigator.clipboard) navigator.clipboard.writeText(e.hex).then(() => TC.notify('已複製 ' + e.hex, 1600, null, $('#dCopy')), () => {});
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

  /* ---- copy the chart / the swatch grid as PNG (fallback: download) */
  const baseName = () => `screentoner_${S.k}c_N${S.N}${S.overprint ? '_ov' : ''}`;
  async function copyImage(canvas, btn, name) {
    if (await TC.copyCanvas(canvas)) TC.notify(`已複製 ${canvas.width}×${canvas.height} PNG`, 1800, null, btn);
    else { await TC.download(await TC.canvasPng(canvas), name); TC.notify('瀏覽器不允許複製圖片，已改為下載', 2800, null, btn); }
  }
  $('#copyGrid').addEventListener('click', (e) => copyImage(TC.renderSwatchGrid(pal, 500), e.currentTarget, baseName() + '_色票.png'));
  $('#copyChart').addEventListener('click', (e) => copyImage(TC.renderSwatchSheet(pal, { max: 500 }), e.currentTarget, baseName() + '_色表.png'));

  /* ------------------------------------------------------- layers */
  let lid = 0;
  const newId = () => 'L' + (++lid) + '_' + Math.random().toString(36).slice(2, 6);
  const layerById = (id) => S.layers.find((l) => l.id === id) || null;
  const selLayer = () => (S.panel === 'img' ? layerById(S.selLayer) : null);
  function layerCanvas(id) {
    const im = imgs.get(id);
    if (!im) return null;
    if (!im.canvas) {
      const c = document.createElement('canvas');
      c.width = im.data.width; c.height = im.data.height;
      c.getContext('2d').putImageData(im.data, 0, 0);
      im.canvas = c;
    }
    return im.canvas;
  }
  /** Layers whose pixels are gone (e.g. after a reload) cannot be shown. */
  const liveLayers = () => S.layers.filter((l) => imgs.has(l.id));
  /** mm per pixel of the first image as it sits on the canvas, so later images line up pixel for pixel. */
  function mmPerPx() {
    if (!S.basePx) return 25.4 / REF_DPI;
    return Math.min(S.outWmm / S.basePx.w, S.outHmm / S.basePx.h);
  }
  /** Place a w x h px group on the canvas: the first fills it; later ones keep the first image's density, shrunk to fit. */
  function placeGroup(w, h) {
    if (!S.layers.length || !S.basePx) {
      S.basePx = { w, h };
      applySizePreset(PRESETS.some((q) => q.id === S.sizePreset) ? S.sizePreset : 'src', true);
      return { x: 0, y: 0, w: S.outWmm, h: S.outHmm };
    }
    let f = mmPerPx();
    f = Math.min(f, S.outWmm / w, S.outHmm / h);
    const gw = w * f, gh = h * f;
    return { x: (S.outWmm - gw) / 2, y: (S.outHmm - gh) / 2, w: gw, h: gh };
  }
  const lineRe = /線|line|ink|主線|輪廓|lineart/i;
  /** Read files into new layers on top. role: 'tone' or 'line' (PSD layers get their role from their names). */
  async function importFiles(files, role) {
    files = Array.from(files || []).filter(Boolean);
    if (!files.length) return;
    const hadTone = S.layers.some((l) => l.role === 'tone' && imgs.has(l.id));
    let firstTone = null;
    for (const file of files) {
      const isPsd = TC.isPsd(file);
      if (!isPsd && !/^image\//.test(file.type)) { TC.notify(`${file.name || '這個檔案'} 不是圖片檔`); continue; }
      try {
        await busy(isPsd ? '讀取 PSD…' : '讀取圖片…');
        if (isPsd) {
          const p = await TC.readPsd(file);
          if (!p.layers.length) throw new Error('PSD 裡沒有可用的圖層');
          const g = placeGroup(p.width, p.height), fx = g.w / p.width, fy = g.h / p.height;
          const add = p.layers.map((l) => {
            const id = newId();
            const d = l.imageData, data = new ImageData(new Uint8ClampedArray(d.data), d.width, d.height);
            if (l.opacity < 1) for (let i = 3; i < data.data.length; i += 4) data.data[i] = Math.round(data.data[i] * l.opacity);
            imgs.set(id, { data });
            const r = l.hidden ? 'off' : role === 'line' || lineRe.test(l.name) ? 'line' : 'tone';
            if (r === 'tone' && !firstTone) firstTone = data;
            return { id, name: l.name, role: r, iw: d.width, ih: d.height, x: g.x + l.left * fx, y: g.y + l.top * fy, w: d.width * fx, h: d.height * fy };
          });
          S.layers = add.concat(S.layers);
        } else {
          const data = await TC.readImageFile(file);
          const id = newId();
          imgs.set(id, { data });
          const g = placeGroup(data.width, data.height);
          S.layers.unshift({ id, name: file.name || '貼上的圖片', role: role || 'tone', iw: data.width, ih: data.height, x: g.x, y: g.y, w: g.w, h: g.h });
          if ((role || 'tone') === 'tone' && !firstTone) firstTone = data;
        }
      } catch (e) { TC.notify('讀取失敗：' + e.message); }
    }
    S.selLayer = null;
    renderLayers();
    if (firstTone && !hadTone) await recommendFor(firstTone, false);
    await recompose(true);
    save();
    if (S.stage !== 'image') setStage('image');
    fitViews();
  }
  function removeLayer(id) {
    S.layers = S.layers.filter((l) => l.id !== id);
    if (S.selLayer === id) S.selLayer = null;
    if (!S.layers.length) S.basePx = null;
    layersChanged();
  }
  /** After any change to the layer list or placement: redraw the list, recompose, save. */
  function layersChanged() {
    renderLayers();
    save();
    recompose(false);
  }

  /* ---- composite: all halftone layers into one image, line layers into another, at the densest layer's resolution */
  let compSig = '';
  function compDpi() {
    let d = 0;
    for (const l of liveLayers()) if (l.role !== 'off' && l.w > 0 && l.h > 0) d = Math.max(d, l.iw / (l.w / 25.4), l.ih / (l.h / 25.4));
    if (!d) return 0;
    const win = S.outWmm / 25.4, hin = S.outHmm / 25.4;
    return Math.min(d, S.dpi, Math.sqrt(16e6 / (win * hin)));
  }
  /** Returns true when the composited pixels changed. */
  function composeAll() {
    const d = compDpi();
    if (!d) {
      const had = !!doc;
      doc = null; tone = null; lineImg = null; compSig = '';
      return had;
    }
    const W = Math.max(1, Math.round((S.outWmm / 25.4) * d)), H = Math.max(1, Math.round((S.outHmm / 25.4) * d));
    const f = d / 25.4;
    const box = (l) => [l.x * f, l.y * f, l.w * f, l.h * f];
    const live = liveLayers();
    const sig = JSON.stringify([W, H, live.map((l) => [l.id, l.role].concat(box(l).map((v) => Math.round(v * 20) / 20)))]);
    if (sig === compSig) return false;
    compSig = sig;
    const draw = (role) => {
      const ls = live.filter((l) => l.role === role);
      if (!ls.length) return null;
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      for (let i = ls.length - 1; i >= 0; i--) {
        const l = ls[i], [x, y, w, h] = box(l), src = layerCanvas(l.id);
        if (Math.abs(w - l.iw) < 0.5 && Math.abs(h - l.ih) < 0.5) { ctx.imageSmoothingEnabled = false; ctx.drawImage(src, Math.round(x), Math.round(y)); }
        else { ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.drawImage(src, x, y, w, h); }
      }
      return ctx.getImageData(0, 0, W, H);
    };
    const base = live.slice().reverse().find((l) => l.role === 'tone') || live[live.length - 1];
    doc = { name: base ? base.name : 'screentoner', w: W, h: H };
    tone = draw('tone');
    const ld = draw('line');
    lineImg = ld ? { name: '線稿', data: ld } : null;
    return true;
  }
  /** Recompose; re-separate when the pixels changed (or force), otherwise only resample for the new size. */
  async function recompose(force) {
    const changed = composeAll();
    if (changed || force) {
      if (tone && tone.width * tone.height > 1e6) await busy(S.convMode === 'smooth' ? '平滑分色計算中…' : '分色中…');
      reconvert();
    } else applyResample();
    updateSourceUI(); updateInfo(); renderAll(); thumbsSoon(); setStatus();
  }
  const recomposeSoon = debounce(() => recompose(false), 150);

  function reconvert() {
    toneBase = tone && pal ? TC.convertImage(pal, tone, { mode: S.convMode, bright: S.bright, contrast: S.contrast, lightWeight: S.lightWeight / 100 }) : null;
    applyBlur();
    lineMask = lineImg ? TC.lineMask(lineImg.data, S.lineTh) : null;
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
    const cap = Math.sqrt(24e6 / (toneBlur.w * toneBlur.h));
    if (r > cap) r = cap;
    const rw = Math.max(1, Math.round(toneBlur.w * r)), rh = Math.max(1, Math.round(toneBlur.h * r));
    const key = rw + 'x' + rh;
    if (key === sampledAt && toneSrc) return;
    sampledAt = key;
    toneSrc = Math.abs(rw - toneBlur.w) <= 1 && Math.abs(rh - toneBlur.h) <= 1 ? toneBlur : TC.resamplePlanes(toneBlur, rw, rh, pal.overprint);
  }
  const blurChanged = debounce(async () => {
    if (!toneBase) { save(); return; }
    if (toneBase.w * toneBase.h > 2e6) await busy('模糊中…');
    applyBlur(); renderAll(); thumbsSoon(); save(); setStatus();
  }, 160);
  const convChanged = debounce(async () => {
    if (tone) await busy(S.convMode === 'smooth' ? '平滑分色計算中…' : '分色中…');
    reconvert(); renderAll(); thumbsSoon(); save(); setStatus();
  }, 220);
  const lineChanged = debounce(() => { lineMask = lineImg ? TC.lineMask(lineImg.data, S.lineTh) : null; renderAll(); save(); }, 120);

  /* ---- layer list: drag to reorder, role per layer, click to select */
  const GRIP = '<svg viewBox="0 0 8 14" aria-hidden="true"><rect x="0" y="0" width="3" height="3"/><rect x="5" y="0" width="3" height="3"/><rect x="0" y="5.5" width="3" height="3"/><rect x="5" y="5.5" width="3" height="3"/><rect x="0" y="11" width="3" height="3"/><rect x="5" y="11" width="3" height="3"/></svg>';
  function renderLayers() {
    const box = $('#layerList');
    box.innerHTML = '';
    if (S.selLayer && !layerById(S.selLayer)) S.selLayer = null;
    liveLayers().forEach((l) => {
      const r = document.createElement('div');
      r.className = 'layer' + (l.role === 'off' ? ' off' : '') + (S.selLayer === l.id ? ' sel' : '');
      r.dataset.id = l.id;
      r.innerHTML = `<span class="grip" title="拖曳調整前後順序">${GRIP}</span><canvas width="56" height="56"></canvas><div class="lname"></div>`;
      r.querySelector('.lname').textContent = l.name;
      r.querySelector('.lname').title = l.name;
      const th = r.querySelector('canvas'), src = layerCanvas(l.id), tctx = th.getContext('2d');
      const f = Math.min(56 / l.iw, 56 / l.ih);
      tctx.drawImage(src, (56 - l.iw * f) / 2, (56 - l.ih * f) / 2, l.iw * f, l.ih * f);
      const seg = document.createElement('div');
      seg.className = 'seg sm';
      [['tone', '網點'], ['line', '線稿'], ['off', '隱藏']].forEach(([v, t]) => {
        const b = document.createElement('button');
        b.type = 'button'; b.dataset.v = v; b.textContent = t;
        b.classList.toggle('on', l.role === v);
        seg.appendChild(b);
      });
      seg.addEventListener('click', (e) => {
        e.stopPropagation();
        const b = e.target.closest('button');
        if (!b || l.role === b.dataset.v) return;
        l.role = b.dataset.v;
        setSeg(seg, l.role);
        r.classList.toggle('off', l.role === 'off');
        save(); recompose(false);
      });
      const rm = document.createElement('button');
      rm.type = 'button'; rm.className = 'rm'; rm.textContent = '×'; rm.title = '移除這個圖層'; rm.setAttribute('aria-label', '移除 ' + l.name);
      rm.addEventListener('click', (e) => { e.stopPropagation(); removeLayer(l.id); });
      r.append(seg, rm);
      r.addEventListener('click', () => { S.selLayer = S.selLayer === l.id ? null : l.id; renderLayers(); drawOverlays(); updateCard(); });
      gripDrag(r.querySelector('.grip'), r, l.id);
      box.appendChild(r);
      segInd(seg);
    });
    $('#alignBox').hidden = !layerById(S.selLayer);
    updateTiles();
  }
  function gripDrag(grip, row, id) {
    grip.addEventListener('click', (e) => e.stopPropagation());
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault(); e.stopPropagation();
      grip.setPointerCapture(e.pointerId);
      row.classList.add('dragging');
      const rows = () => Array.from($('#layerList').children);
      let target = null, after = false;
      const mv = (ev) => {
        rows().forEach((x) => x.classList.remove('drop-before', 'drop-after'));
        target = null;
        for (const x of rows()) {
          const rr = x.getBoundingClientRect();
          if (ev.clientY < rr.top + rr.height / 2) { target = x; after = false; break; }
          target = x; after = true;
        }
        if (target && target !== row) target.classList.add(after ? 'drop-after' : 'drop-before');
      };
      const up = () => {
        grip.removeEventListener('pointermove', mv);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
        row.classList.remove('dragging');
        rows().forEach((x) => x.classList.remove('drop-before', 'drop-after'));
        if (!target || target === row) return;
        const from = S.layers.findIndex((l) => l.id === id);
        const [it] = S.layers.splice(from, 1);
        let to = S.layers.findIndex((l) => l.id === target.dataset.id);
        if (after) to++;
        S.layers.splice(to, 0, it);
        layersChanged();
      };
      grip.addEventListener('pointermove', mv);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
    });
  }
  // align the selected layer on the canvas
  $('#alignBox').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    const l = layerById(S.selLayer);
    if (!b || !l) return;
    const W = S.outWmm, H = S.outHmm;
    switch (b.dataset.a) {
      case 'l': l.x = 0; break;
      case 'ch': l.x = (W - l.w) / 2; break;
      case 'r': l.x = W - l.w; break;
      case 't': l.y = 0; break;
      case 'cv': l.y = (H - l.h) / 2; break;
      case 'b': l.y = H - l.h; break;
      case 'fit': { const f = Math.min(W / l.w, H / l.h); l.w *= f; l.h *= f; l.x = (W - l.w) / 2; l.y = (H - l.h) / 2; break; }
      default: return;
    }
    layersChanged(); drawOverlays(); updateCard();
  });

  /* ---- canvas size: presets, width / height (ratio lock), layers follow */
  const PRESETS = [
    { id: 'src', label: '同原圖' }, { id: 'A4', label: 'A4', s: [210, 297] }, { id: 'B4', label: 'B4', s: [257, 364] },
    { id: 'A5', label: 'A5', s: [148, 210] }, { id: 'B5', label: 'B5', s: [182, 257] }, { id: 'post', label: '明信片', s: [100, 148] },
  ];
  /** New canvas size; with scale the layers grow with it, otherwise they keep their size and stay centred. */
  function resizeCanvasTo(cw, ch, scale) {
    const ow = S.outWmm, oh = S.outHmm;
    cw = Math.max(1, cw); ch = Math.max(1, ch);
    const s = scale ? Math.min(cw / ow, ch / oh) : 1;
    const dx = (cw - ow * s) / 2, dy = (ch - oh * s) / 2;
    S.layers.forEach((l) => { l.x = l.x * s + dx; l.y = l.y * s + dy; l.w *= s; l.h *= s; });
    S.outWmm = cw; S.outHmm = ch;
  }
  function applySizePreset(id, quiet) {
    S.sizePreset = id;
    const p = PRESETS.find((q) => q.id === id);
    const b = S.basePx;
    if (b) {
      let cw, ch;
      if (p && p.s) { // the first image, turned to match the paper, fitted inside it
        let [w, h] = p.s;
        if ((b.w > b.h) !== (w > h)) [w, h] = [h, w];
        cw = Math.min(w, h * (b.w / b.h)); ch = cw * (b.h / b.w);
      } else { cw = (b.w / REF_DPI) * 25.4; ch = (b.h / REF_DPI) * 25.4; }
      resizeCanvasTo(cw, ch, true);
    } else if (p && p.s) { S.outWmm = p.s[0]; S.outHmm = p.s[1]; }
    if (!quiet) { layoutChanged(true); fitViews(); }
  }
  function renderSizeChips() {
    const box = $('#sizeChips');
    box.innerHTML = '';
    for (const p of PRESETS) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = p.label; b.dataset.id = p.id;
      b.title = p.s ? `第一張圖等比例放進 ${p.s[0]}×${p.s[1]} mm（自動配合直橫）` : `第一張圖的像素以 ${REF_DPI} dpi 印出的大小`;
      b.addEventListener('click', () => applySizePreset(p.id));
      box.appendChild(b);
    }
    syncSizeChips();
  }
  function syncSizeChips() { $$('#sizeChips button').forEach((b) => b.classList.toggle('on', b.dataset.id === S.sizePreset)); }
  const renderSoon = debounce(() => renderAll(), 30);
  function layoutChanged(final) {
    syncSizeChips(); updateControls(); updateInfo(); updateCard();
    if (final) { save(); renderPlates(); recomposeSoon(); } else { drawOverlays(); renderSoon(); }
  }
  function dotsChanged(final) {
    updateInfo(); showDetail();
    if (S.swatchMode === 'dots') drawChartSoon();
    if (final) save();
    renderSoon();
    thumbsSoon();
  }

  /* ------------------------------------------------------- image in */
  function busy(msg) { $('#status').textContent = msg; return nextFrame().then(nextFrame); }
  /**
   * Swap in the library inks that best reproduce the image. Skipped (unless forced) when the picture
   * was drawn with the current palette. The note appears under the 自動選色 button with a 7 s undo.
   */
  async function recommendFor(img, force) {
    const btn = $('#recommendInks');
    if (!force && TC.paletteShare(pal, img) >= 0.9) return false;
    await busy('挑選墨色…');
    const rec = TC.recommendInks(img, { k: S.k, paper: S.paper, overprint: S.overprint, gain: S.gain, lightWeight: S.lightWeight / 100 });
    setStatus();
    if (!rec) return false;
    const prev = S.inks.slice();
    if (rec.every((h, i) => h === prev[i])) { if (force) TC.notify('目前的墨色已是最佳組合', 2500, null, btn); return false; }
    rec.forEach((h, i) => { S.inks[i] = h; });
    renderInks(); inkColoursChanged(); rebuildPalette(); drawChart(); showDetail(); updateInfo(); save();
    const names = rec.map((h) => TC.inkName(h) || h).join(' · ');
    TC.notify(`已換成 ${names}`, 7000, { label: '復原', fn: () => {
      prev.forEach((h, i) => { S.inks[i] = h; });
      renderInks(); inkColoursChanged(); paletteChanged(true);
    } }, btn);
    return true;
  }
  $('#recommendInks').addEventListener('click', async () => {
    if (!tone) { TC.notify('先匯入圖片', 2500, null, $('#recommendInks')); return; }
    if (await recommendFor(tone, true)) { reconvert(); renderAll(); thumbsSoon(); }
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

  /* ---- what the preview shows, the card, the tiles */
  function updateSourceUI() {
    const has = canExport();
    document.body.classList.toggle('hasimg', S.layers.length > 0);
    $('#dropzone').hidden = has;
    panes.forEach((p) => { p.bar.hidden = !has; });
    $('#exportPNG').disabled = !has;
    $('#exportPsd').disabled = !has; $('#exportPngs').disabled = !has;
    $$('#outPlates button').forEach((b) => { b.disabled = !has; });
    updateTiles(); updateCard(); thumbsSoon();
    setStatus();
  }
  function cardLayer() {
    const live = liveLayers();
    return layerById(S.selLayer) || live.slice().reverse().find((l) => l.role === 'tone') || live[live.length - 1] || null;
  }
  function updateCard() {
    const l = cardLayer();
    $('#imgCard').hidden = !l;
    if (!l) return;
    $('#imName').textContent = l.name;
    $('#imSize').textContent = `${l.iw}×${l.ih} px · ${round(l.w, 1)}×${round(l.h, 1)} mm`;
    const th = $('#thumb'), tctx = th.getContext('2d');
    tctx.clearRect(0, 0, 64, 64);
    const src = layerCanvas(l.id);
    if (src) { const f = Math.min(64 / l.iw, 64 / l.ih); tctx.drawImage(src, (64 - l.iw * f) / 2, (64 - l.ih * f) / 2, l.iw * f, l.ih * f); }
  }

  /* ------------------------------------------------------- preview: two panes */
  // left: the whole result; right: follows the panel being edited. Each pane zooms, pans and rotates on its own.
  const wrap = $('#previewWrap');
  const panes = [mkPane($('#pvL'), 'L'), mkPane($('#pvR'), 'R')];
  let spaceDown = false, lastPane = panes[0];
  function mkPane(host, side) {
    const cv = document.createElement('canvas'), ov = document.createElement('canvas');
    ov.className = 'ov';
    host.prepend(cv, ov);
    const bar = document.createElement('div');
    bar.className = 'viewbar';
    bar.innerHTML = '<button class="icon" data-z="out" title="縮小（−）" aria-label="縮小">−</button><span class="zoomlbl">100%</span><button class="icon" data-z="in" title="放大（+）" aria-label="放大">+</button>' +
      '<button class="mini" data-z="1" title="1:1（1）">1:1</button><button class="mini" data-z="fit" title="整頁（0）">整頁</button><span class="vsep"></span>' +
      '<button class="icon" data-r="-15" title="向左轉 15°（Alt＋滾輪微調）" aria-label="向左轉"><svg viewBox="0 0 24 24"><path d="M4 4v5h5"/><path d="M4.6 9A8 8 0 1 1 4 13"/></svg></button>' +
      '<label class="rotbox" title="預覽旋轉角度，不影響輸出"><input type="number" step="any" aria-label="預覽旋轉角度"><span>°</span></label>' +
      '<button class="icon" data-r="15" title="向右轉 15°" aria-label="向右轉"><svg viewBox="0 0 24 24"><path d="M20 4v5h-5"/><path d="M19.4 9A8 8 0 1 0 20 13"/></svg></button><span class="vsep"></span>' +
      `<button class="mini" data-sync="1" title="${side === 'L' ? '改成和右邊相同的縮放、位置與角度' : '改成和左邊相同的縮放、位置與角度'}">${side === 'L' ? '同右' : '同左'}</button>`;
    host.appendChild(bar);
    const p = { side, host, cv, ov, bar, tag: host.querySelector('.pvtag'), view: { zoom: 0.2, panX: 0, panY: 0, rot: 0 }, job: null, fitted: false };
    bar.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.z === 'in') setZoom(p, p.view.zoom * 1.5);
      else if (b.dataset.z === 'out') setZoom(p, p.view.zoom / 1.5);
      else if (b.dataset.z === '1') setZoom(p, 1);
      else if (b.dataset.z === 'fit') fitView(p);
      else if (b.dataset.r) rotateTo(p, p.view.rot + +b.dataset.r);
      else if (b.dataset.sync) { const o = panes.find((q) => q !== p); Object.assign(p.view, o.view); requestRender(p); }
    });
    const rin = bar.querySelector('.rotbox input');
    rin.addEventListener('change', () => { if (rin.value !== '' && isFinite(+rin.value)) rotateTo(p, +rin.value); else syncBar(p); rin.blur(); });
    rin.addEventListener('keydown', (e) => { if (e.key === 'Enter') rin.blur(); });
    paneEvents(p);
    return p;
  }
  function paneMode(p) {
    if (p.side === 'L') return 'dots';
    if (S.panel === 'img') return 'avg';
    if (S.panel === 'screen' && S.viewPlate >= 0 && S.viewPlate < S.k) return 'plate';
    return 'press';
  }
  function paneTags() {
    panes.forEach((p) => {
      const m = paneMode(p);
      p.tag.textContent = m === 'dots' ? '總體' : m === 'avg' ? '色表色' : m === 'plate' ? `${L[S.viewPlate]} 版` : '印刷模擬';
      p.tag.classList.toggle('hot', p.side === 'R');
    });
  }
  const renderAll = () => panes.forEach((p) => requestRender(p));
  function sizeCanvases(p) {
    const w = Math.max(1, Math.round(p.host.clientWidth * dpr())), h = Math.max(1, Math.round(p.host.clientHeight * dpr()));
    if (p.cv.width !== w || p.cv.height !== h) { p.cv.width = w; p.cv.height = h; p.ov.width = w; p.ov.height = h; return true; }
    return false;
  }
  const rotCS = (deg) => { const a = (deg * Math.PI) / 180; return [Math.cos(a), Math.sin(a)]; };
  /** Screen (canvas px) <-> output px. screen = pan + zoom * R(rot) * out */
  function toOut(p, sx, sy) {
    const [c, s] = rotCS(p.view.rot), z = p.view.zoom, dx = sx - p.view.panX, dy = sy - p.view.panY;
    return { x: (c * dx + s * dy) / z, y: (-s * dx + c * dy) / z };
  }
  function toScreen(p, ox, oy) {
    const [c, s] = rotCS(p.view.rot), z = p.view.zoom;
    return { x: p.view.panX + z * (c * ox - s * oy), y: p.view.panY + z * (s * ox + c * oy) };
  }
  function fitView(p) {
    if (wrap.hidden) return;
    sizeCanvases(p);
    const { W, H } = outPx(), d = dpr();
    const [c, s] = rotCS(p.view.rot), bw = Math.abs(W * c) + Math.abs(H * s), bh = Math.abs(W * s) + Math.abs(H * c);
    const padTop = 64 * d, padBottom = 60 * d;
    const z = Math.max(0.001, Math.min((p.cv.width - 32 * d) / bw, (p.cv.height - padTop - padBottom) / bh));
    p.view.zoom = z;
    const cx = p.cv.width / 2, cy = padTop + (p.cv.height - padTop - padBottom) / 2;
    p.view.panX = cx - z * (c * W / 2 - s * H / 2);
    p.view.panY = cy - z * (s * W / 2 + c * H / 2);
    p.fitted = true;
    requestRender(p);
  }
  const fitViews = () => panes.forEach(fitView);
  function setZoom(p, nz, cx, cy) {
    nz = clamp(nz, 0.002, 64);
    if (cx === undefined) { cx = p.cv.width / 2; cy = p.cv.height / 2; }
    p.view.panX = cx - (cx - p.view.panX) * (nz / p.view.zoom);
    p.view.panY = cy - (cy - p.view.panY) * (nz / p.view.zoom);
    p.view.zoom = nz;
    requestRender(p);
  }
  function rotateTo(p, deg, cx, cy) {
    deg = round(((((deg + 180) % 360) + 360) % 360) - 180, 2);
    if (cx === undefined) { cx = p.cv.width / 2; cy = p.cv.height / 2; }
    const [c, s] = rotCS(deg - p.view.rot), dx = p.view.panX - cx, dy = p.view.panY - cy;
    p.view.panX = cx + c * dx - s * dy;
    p.view.panY = cy + s * dx + c * dy;
    p.view.rot = deg;
    requestRender(p);
  }
  function syncBar(p) {
    const z = p.view.zoom;
    p.bar.querySelector('.zoomlbl').textContent = (z >= 1 ? round(z * 100, 0) : round(z * 100, 1)) + '%';
    const rin = p.bar.querySelector('.rotbox input');
    if (document.activeElement !== rin) rin.value = round(p.view.rot, 1);
  }

  // overlay: page edge, selected layer with corner handles, the layer being dragged
  let drag = null;
  const drawOverlays = () => panes.forEach(drawOverlay);
  function drawOverlay(p) {
    const ctx = p.ov.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, p.ov.width, p.ov.height);
    syncBar(p);
    if (!canExport()) return;
    const d = dpr(), { W, H } = outPx(), z = p.view.zoom, [c, s] = rotCS(p.view.rot);
    ctx.setTransform(z * c, z * s, -z * s, z * c, p.view.panX, p.view.panY);
    ctx.lineWidth = d / z;
    ctx.strokeStyle = 'rgba(0,0,0,.18)';
    ctx.strokeRect(0, 0, W, H);
    const l = selLayer();
    if (l && S.stage === 'image') {
      const x = mmToPx(l.x), y = mmToPx(l.y), w = mmToPx(l.w), h = mmToPx(l.h);
      if (drag && (drag.mode === 'move' || drag.mode === 'size')) {
        ctx.globalAlpha = 0.7;
        const src = layerCanvas(l.id);
        if (src) { ctx.imageSmoothingEnabled = z * (w / l.iw) < 2; ctx.drawImage(src, x, y, w, h); }
        ctx.globalAlpha = 1;
      }
      ctx.lineWidth = 1.5 * d / z;
      ctx.strokeStyle = ACCENT();
      ctx.strokeRect(x, y, w, h);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const hs = 4 * d;
      ctx.fillStyle = '#fff'; ctx.strokeStyle = ACCENT(); ctx.lineWidth = 1.5 * d;
      for (const [hx, hy] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
        const q = toScreen(p, hx, hy);
        ctx.fillRect(q.x - hs, q.y - hs, hs * 2, hs * 2); ctx.strokeRect(q.x - hs, q.y - hs, hs * 2, hs * 2);
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  function requestRender(p) {
    if (!pal || wrap.hidden) return;
    if (p.job) p.job.cancel = true;
    const j = (p.job = { cancel: false });
    runRender(p, j);
  }
  async function runRender(p, j) {
    sizeCanvases(p);
    drawOverlay(p);
    const cv = p.cv, w = cv.width, h = cv.height;
    const ctx = cv.getContext('2d');
    if (!canExport()) { ctx.clearRect(0, 0, w, h); return; }
    const image = ctx.createImageData(w, h);
    const D = new Uint32Array(image.data.buffer);
    const toU32 = (q) => 0xff000000 | ((q & 255) << 16) | (q & 0xff00) | ((q >> 16) & 255);
    const { W, H } = outPx();
    const z = p.view.zoom, panX = p.view.panX, panY = p.view.panY, [rc, rs] = rotCS(p.view.rot);
    const mode = paneMode(p);
    const R = makeRenderer({ printSim: mode === 'press' });
    const bg = packHex(S.previewBg), wb = themeBg(), WS = pack(wb[0], wb[1], wb[2]);
    const T = maskTable(bg);
    let colorAt;
    if (mode === 'avg') colorAt = (x, y) => { const v = R.avgRgbAt(x, y); return v === -1 ? bg : v < -1 ? T[-1 - v] : v; };
    else if (mode === 'plate') { const bit = 1 << S.viewPlate, ink = T[bit]; colorAt = (x, y) => (R.maskAt(x, y) & bit ? ink : bg); }
    else colorAt = (x, y) => T[R.maskAt(x, y)];
    const LIN = TC.LIN, iz = 1 / z;
    const passes = [{ b: w * h > 1.5e6 ? 4 : 2, ss: 1 }, { b: 1, ss: 1 }];
    if (z < 0.98) passes.push({ b: 1, ss: Math.min(4, Math.ceil(1 / z)) });
    for (const ps of passes) {
      const b = ps.b, ss = ps.ss;
      let y = 0;
      while (y < h) {
        const t0 = performance.now(), yStart = y;
        while (y < h && performance.now() - t0 < 16) {
          let lastPx = NaN, lastPy = NaN, last = 0;
          for (let x = 0; x < w; x += b) {
            let col;
            if (ss === 1) {
              const dx = x + b / 2 - panX, dy = y + b / 2 - panY;
              const ox = (rc * dx + rs * dy) * iz, oy = (-rs * dx + rc * dy) * iz;
              if (ox < 0 || oy < 0 || ox >= W || oy >= H) col = WS;
              else {
                const px = Math.floor(ox) + 0.5, py = Math.floor(oy) + 0.5;
                if (px === lastPx && py === lastPy) col = last;
                else { col = colorAt(px, py); lastPx = px; lastPy = py; last = col; }
              }
            } else {
              let r = 0, g = 0, bb = 0;
              for (let j2 = 0; j2 < ss; j2++) {
                const dy = y + (j2 + 0.5) / ss - panY;
                for (let i2 = 0; i2 < ss; i2++) {
                  const dx = x + (i2 + 0.5) / ss - panX;
                  const ox = (rc * dx + rs * dy) * iz, oy = (-rs * dx + rc * dy) * iz;
                  const cc2 = ox < 0 || oy < 0 || ox >= W || oy >= H ? WS : colorAt(Math.floor(ox) + 0.5, Math.floor(oy) + 0.5);
                  r += LIN[(cc2 >> 16) & 255]; g += LIN[(cc2 >> 8) & 255]; bb += LIN[cc2 & 255];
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

  // pointer: drag pans; in 影像調整 the selected layer moves (drag inside it) or scales (drag a corner); a click selects a layer
  function layerAt(ox, oy) {
    const xm = pxToMm(ox), ym = pxToMm(oy);
    return liveLayers().find((l) => l.role !== 'off' && xm >= l.x && ym >= l.y && xm <= l.x + l.w && ym <= l.y + l.h) || null;
  }
  function paneEvents(p) {
    const ov = p.ov;
    const local = (ev) => { const r = ov.getBoundingClientRect(); return { x: (ev.clientX - r.left) * dpr(), y: (ev.clientY - r.top) * dpr() }; };
    ov.addEventListener('pointerdown', (ev) => {
      if (!canExport()) return;
      ov.setPointerCapture(ev.pointerId);
      lastPane = p;
      const sp = local(ev), op = toOut(p, sp.x, sp.y);
      drag = { p, mode: 'pan', sx: sp.x, sy: sp.y, lx: sp.x, ly: sp.y, moved: false, op };
      const l = selLayer();
      if (l && !spaceDown && S.stage === 'image') {
        const x = mmToPx(l.x), y = mmToPx(l.y), w = mmToPx(l.w), h = mmToPx(l.h);
        const corners = [[x, y, x + w, y + h], [x + w, y, x, y + h], [x, y + h, x + w, y], [x + w, y + h, x, y]];
        for (const [cx, cy, ax, ay] of corners) {
          const q = toScreen(p, cx, cy);
          if (Math.abs(q.x - sp.x) <= 8 * dpr() && Math.abs(q.y - sp.y) <= 8 * dpr()) {
            drag.mode = 'size'; drag.l = l; drag.anchor = { x: pxToMm(ax), y: pxToMm(ay) }; drag.box = { x: l.x, y: l.y, w: l.w, h: l.h };
            break;
          }
        }
        if (drag.mode === 'pan' && pxToMm(op.x) >= l.x && pxToMm(op.y) >= l.y && pxToMm(op.x) <= l.x + l.w && pxToMm(op.y) <= l.y + l.h) {
          drag.mode = 'move'; drag.l = l; drag.box = { x: l.x, y: l.y, w: l.w, h: l.h };
        }
      }
      ov.classList.add(drag.mode === 'pan' ? 'grabbing' : drag.mode === 'move' ? 'moving' : 'sizing');
    });
    ov.addEventListener('pointermove', (ev) => {
      const sp = local(ev);
      if (drag && drag.p === p) {
        if (Math.abs(sp.x - drag.sx) + Math.abs(sp.y - drag.sy) > 3 * dpr()) drag.moved = true;
        if (drag.mode === 'pan') {
          p.view.panX += sp.x - drag.lx; p.view.panY += sp.y - drag.ly;
          drag.lx = sp.x; drag.ly = sp.y;
          requestRender(p);
          return;
        }
        const op = toOut(p, sp.x, sp.y), l = drag.l, b = drag.box;
        const snap = pxToMm((8 * dpr()) / p.view.zoom);
        const near = (v, cands) => { for (const c of cands) if (Math.abs(v - c) < snap) return c; return v; };
        if (drag.mode === 'move') {
          let nx = b.x + pxToMm(op.x - drag.op.x), ny = b.y + pxToMm(op.y - drag.op.y);
          if (!ev.altKey) {
            nx = near(nx, [0, S.outWmm - b.w, (S.outWmm - b.w) / 2]);
            ny = near(ny, [0, S.outHmm - b.h, (S.outHmm - b.h) / 2]);
          }
          l.x = nx; l.y = ny;
        } else {
          const a = drag.anchor, mx = pxToMm(op.x), my = pxToMm(op.y);
          const f = Math.max(Math.abs(mx - a.x) / b.w, Math.abs(my - a.y) / b.h, 1 / Math.max(b.w, b.h));
          l.w = b.w * f; l.h = b.h * f;
          l.x = mx < a.x ? a.x - l.w : a.x;
          l.y = my < a.y ? a.y - l.h : a.y;
        }
        drawOverlays(); updateCard();
        return;
      }
      lastPane = p;
      hoverStatus(p, sp);
    });
    const end = (ev) => {
      if (!drag || drag.p !== p) return;
      const d0 = drag;
      drag = null;
      ov.classList.remove('grabbing', 'moving', 'sizing');
      if ((d0.mode === 'move' || d0.mode === 'size') && d0.moved) { layersChanged(); drawOverlays(); return; }
      if (!d0.moved && S.panel === 'img' && S.stage === 'image' && ev.type === 'pointerup') {
        const hit = layerAt(d0.op.x, d0.op.y);
        const id = hit ? hit.id : null;
        if (id !== S.selLayer) { S.selLayer = id; renderLayers(); updateCard(); }
      }
      drawOverlays();
    };
    ov.addEventListener('pointerup', end);
    ov.addEventListener('pointercancel', end);
    ov.addEventListener('mouseleave', () => setStatus());
    ov.addEventListener('wheel', (ev) => {
      if (!canExport()) return;
      ev.preventDefault();
      const sp = local(ev);
      if (ev.altKey) rotateTo(p, p.view.rot + (ev.deltaY > 0 ? 1 : -1) * (ev.shiftKey ? 15 : 1), sp.x, sp.y);
      else setZoom(p, p.view.zoom * Math.exp(-ev.deltaY * 0.0015), sp.x, sp.y);
    }, { passive: false });
  }
  function hoverStatus(p, sp) {
    if (!canExport()) return;
    const o = toOut(p, sp.x, sp.y), { W, H } = outPx();
    if (o.x < 0 || o.y < 0 || o.x >= W || o.y >= H) { setStatus(); return; }
    const st = makeRenderer().stepsAt(Math.floor(o.x) + 0.5, Math.floor(o.y) + 0.5);
    const parts = st.steps.map((s, i) => (s ? `${L[i]} ${round((s / st.Q) * 100, 1)}%` : '')).filter(Boolean).join(' · ');
    const what = st.line ? `線稿（${L[Math.min(S.lineInk, S.k - 1)]} 實色）` : parts || '紙';
    $('#status').textContent = `${round(pxToMm(o.x), 1)}, ${round(pxToMm(o.y), 1)} mm　(${Math.floor(o.x)}, ${Math.floor(o.y)} px)　→　${what}`;
  }
  function setStatus() {
    if (S.stage === 'chart') { chartStatus(); return; }
    $('#status').textContent = canExport() ? (S.panel === 'img' && S.layers.length ? '點選圖層後可在預覽上拖曳移動、拉角縮放 · 滾輪縮放 · Alt＋滾輪旋轉' : '滾輪縮放 · 拖曳平移 · Alt＋滾輪旋轉 · 0 整頁 · 1 為 1:1') : ' ';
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
    const l = selLayer();
    if (ev.key === 'Escape' && l) { S.selLayer = null; renderLayers(); drawOverlays(); updateCard(); return; }
    if (l && /^Arrow/.test(ev.key)) {
      ev.preventDefault();
      const st = ev.shiftKey ? 10 : 1;
      if (ev.key === 'ArrowLeft') l.x -= st; else if (ev.key === 'ArrowRight') l.x += st;
      else if (ev.key === 'ArrowUp') l.y -= st; else l.y += st;
      drawOverlays(); updateCard();
      nudgeDone();
      return;
    }
    const p = lastPane;
    if (ev.key === '0') fitView(p);
    else if (ev.key === '1') setZoom(p, 1);
    else if (ev.key === '+' || ev.key === '=') setZoom(p, p.view.zoom * 1.5);
    else if (ev.key === '-') setZoom(p, p.view.zoom / 1.5);
  });
  const nudgeDone = debounce(() => layersChanged(), 300);
  window.addEventListener('keyup', (ev) => { if (ev.code === 'Space') spaceDown = false; });

  /* ------------------------------------------------------- stage tabs */
  function setStage(v) {
    S.stage = v;
    setSeg('#stageTab', v);
    chartWrap.hidden = v !== 'chart';
    wrap.hidden = v !== 'image';
    save();
    if (v === 'chart') drawChart();
    else panes.forEach((p) => (p.fitted ? requestRender(p) : fitView(p)));
    setStatus();
  }

  /* ------------------------------------------------------- plates (in 網點色版) */
  let plateTarget = 0;
  function renderPlates() {
    const box = $('#plateList');
    box.innerHTML = '';
    const { W, H } = outPx();
    for (let i = 0; i < S.k; i++) {
      const r = document.createElement('div');
      r.className = 'plate' + (S.viewPlate === i ? ' sel' : '');
      r.title = '點一下在右邊預覽只看這一版';
      const th = document.createElement('canvas');
      th.className = 'pthumb'; th.width = 168; th.height = 126;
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
      body.appendChild(head);
      if (multi()) {
        const f = document.createElement('div');
        f.className = 'pfields';
        numCtl({ host: f, label: '線數', noBar: true, min: () => lpiRange(i)[0], max: () => lpiRange(i)[1], step: 0.5, digits: 1, unit: 'lpi', nudge: 1,
          get: () => S.screens[i].lpi, set: (v, fin) => { setScreen('lpi', v, i); dotsChanged(fin); updateTiles(); } });
        numCtl({ host: f, label: '角度', noBar: true, min: -360, max: 360, step: 0.5, digits: 1, unit: '°', nudge: 1,
          get: () => S.screens[i].angle, set: (v, fin) => { setScreen('angle', v, i); dotsChanged(fin); } });
        body.appendChild(f);
      }
      const acts = document.createElement('div');
      acts.className = 'pacts';
      const btn = (text, title, fn) => {
        const b = document.createElement('button');
        b.className = 'mini'; b.type = 'button'; b.textContent = text; if (title) b.title = title;
        b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
        acts.appendChild(b);
      };
      btn('匯入', '黑白或透明底的圖：有墨 = 上墨，取代這一色的網點', () => { plateTarget = i; $('#plateFile').click(); });
      if (p) btn('還原', '改回自動分色的網點', () => { plates[i] = null; renderPlates(); updateSourceUI(); renderAll(); });
      body.appendChild(acts);
      r.append(th, body);
      r.addEventListener('click', (e) => {
        if (e.target.closest('.numbox, button, input')) return;
        S.viewPlate = S.viewPlate === i ? -1 : i;
        $$('#plateList .plate').forEach((x, j) => x.classList.toggle('sel', j === S.viewPlate));
        try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (err) { /* ignore */ }
        paneTags(); requestRender(panes[1]);
      });
      box.appendChild(r);
    }
    updateControls();
    thumbsSoon();
  }
  /** Plate thumbnails: ink coverage per thumbnail pixel (4 x 4 samples), drawn in the ink colour over transparency. */
  const thumbsSoon = debounce(() => drawThumbs(), 350);
  function drawThumbs() {
    if (S.panel !== 'screen') return;
    const cvs = Array.from(document.querySelectorAll('#plateList .pthumb'));
    if (!cvs.length || !pal) return;
    const has = canExport();
    const { W, H } = outPx();
    const tw = 168, th = 126, f = Math.min(tw / W, th / H), w = Math.max(1, Math.round(W * f)), h = Math.max(1, Math.round(H * f));
    const ox = Math.floor((tw - w) / 2), oy = Math.floor((th - h) / 2);
    const k = S.k, cov = new Float32Array(k * w * h), tot = new Float64Array(k);
    if (has) {
      const R = makeRenderer(), sx = W / w, sy = H / h;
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
      for (let q = 0; q < w * h; q++) {
        const a = cov[i * w * h + q];
        sum += a;
        D[q * 4] = col[0]; D[q * 4 + 1] = col[1]; D[q * 4 + 2] = col[2]; D[q * 4 + 3] = Math.round(a * 255);
      }
      tot[i] = sum / (w * h);
      ctx.putImageData(id, ox, oy);
      ctx.strokeStyle = 'rgba(0,0,0,.18)'; ctx.lineWidth = 1;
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
      if (S.stage !== 'image') setStage('image'); else renderAll();
    } catch (err) { TC.notify('讀取失敗：' + err.message); }
  });

  /* ------------------------------------------------------ export (all in 輸出) */
  function renderOutPlates() {
    const box = $('#outPlates');
    box.innerHTML = '';
    for (let i = 0; i < S.k; i++) {
      const b = document.createElement('button');
      b.type = 'button'; b.title = `${L[i]} 版：黑色網點、${S.outBg === 'transparent' ? '透明' : '白色'}背景的 PNG`;
      b.innerHTML = '<span class="chip"></span>';
      b.firstChild.style.background = S.inks[i];
      b.append(`${L[i]} 版`);
      b.disabled = !canExport();
      b.addEventListener('click', () => exportPlate(i));
      box.appendChild(b);
    }
  }
  function checkSize() {
    const { W, H } = outPx();
    if (W > 32767 || H > 32767 || W * H > 250e6) { TC.notify(`輸出 ${W}×${H} px 超過瀏覽器上限，請降低解析度或尺寸`); return null; }
    return { W, H };
  }
  const baseOut = () => `${(doc ? doc.name : 'screentoner').replace(/\.[^.]+$/, '')}_${S.dpi}dpi`;
  /** Render the output into a canvas. pick(mask) -> 0xAABBGGRR. */
  async function renderOut(W, H, pick, onP) {
    const R = makeRenderer(); // the file always carries the nominal dots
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
  const abgr = (q) => (0xff000000 | ((q & 255) << 16) | (q & 0xff00) | ((q >> 16) & 255)) >>> 0;
  function compositePick() {
    let bgU = 0;
    if (S.outBg !== 'transparent') bgU = abgr(packHex(S.outBg === 'white' ? '#ffffff' : S.previewBg));
    const T = maskTable(0).map(abgr);
    T[0] = bgU;
    const U = new Uint32Array(T);
    return (m) => U[m];
  }
  // plates: black ink; everything else transparent (white when the output background is not transparent)
  const platePick = (i) => { const off = S.outBg === 'transparent' ? 0 : 0xffffffff; return (m) => (m & (1 << i) ? 0xff000000 : off); };
  // PSD layers: the ink colour where it prints, transparent elsewhere
  const inkPick = (i) => { const on = abgr(packHex(S.inks[i])); return (m) => (m & (1 << i) ? on : 0); };

  let exporting = false;
  const exportBtns = () => [$('#exportPNG'), $('#exportPsd'), $('#exportPngs')].concat($$('#outPlates button'));
  async function withProgress(fn) {
    if (exporting) return;
    exporting = true;
    const prog = $('#progress');
    exportBtns().forEach((b) => { b.disabled = true; });
    prog.hidden = false;
    const setP = (q, t) => { prog.querySelector('.bar').style.setProperty('--p', q + '%'); prog.querySelector('span').textContent = t; };
    try { await fn(setP); }
    catch (e) { TC.notify('輸出失敗：' + e.message); setP(0, '失敗'); }
    finally {
      exporting = false;
      exportBtns().forEach((b) => { b.disabled = !canExport(); });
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
  function exportPngs() {
    const sz = checkSize();
    if (!sz || !canExport()) return;
    return withProgress(async (setP) => {
      for (let i = 0; i < S.k; i++) {
        const c = await renderOut(sz.W, sz.H, platePick(i), (f) => setP(((i + f) / S.k) * 95, `${L[i]} 版 ${Math.round(f * 100)}%`));
        await TC.download(await TC.canvasPng(c, S.dpi), `${baseOut()}_${L[i]}.png`);
      }
      setP(100, `完成 ${S.k} 張色版`);
    });
  }
  function exportPsd() {
    const sz = checkSize();
    if (!sz || !canExport()) return;
    return withProgress(async (setP) => {
      const layers = [];
      if (S.outBg !== 'transparent') {
        const c = document.createElement('canvas');
        c.width = sz.W; c.height = sz.H;
        const ctx = c.getContext('2d'), hex = S.outBg === 'white' ? '#ffffff' : S.previewBg;
        ctx.fillStyle = hex;
        ctx.fillRect(0, 0, sz.W, sz.H);
        layers.push({ name: '背景', canvas: c, fill: TC.hexToRgb(hex) });
      }
      const steps = S.k + 2;
      for (let i = S.k - 1; i >= 0; i--) {
        const c = await renderOut(sz.W, sz.H, inkPick(i), (f) => setP(((S.k - 1 - i + f) / steps) * 100, `${L[i]} 版 ${Math.round(f * 100)}%`));
        layers.push({ name: `${L[i]} 版 ${TC.inkName(S.inks[i]) || S.inks[i]}`, canvas: c, fill: TC.hexToRgb(S.inks[i]), blendMode: 'multiply' });
      }
      // flattened image for programs that do not read layers (on white when transparent)
      const bgHex = S.outBg === 'transparent' || S.outBg === 'white' ? '#ffffff' : S.previewBg;
      const T = maskTable(packHex(bgHex)).map(abgr), U = new Uint32Array(T);
      const comp = await renderOut(sz.W, sz.H, (m) => U[m], (f) => setP(((S.k + f) / steps) * 100, `合成 ${Math.round(f * 100)}%`));
      const blob = await TC.writePsd(sz.W, sz.H, layers, S.dpi, comp, async (f) => { setP(((S.k + 1 + f) / steps) * 100, `寫入 PSD ${Math.round(f * 100)}%`); await nextFrame(); });
      await TC.download(blob, `${baseOut()}.psd`);
      setP(100, `完成 ${S.k} 個色版圖層`);
    });
  }

  /* ------------------------------------------------------ info */
  function updateInfo() {
    if (!pal) return;
    updateTiles();
    const s = S.screens[0];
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
    $('#outInfo').textContent = canExport() ? o : ' ';
  }
  const SHAPE_NAME = { dot: '圓點', line: '線網', noise: '雜訊', scratch: '刮網' };
  function updateTiles() {
    const t = (v, text) => { const el = $(`#tiles button[data-v="${v}"] span`); if (el) el.textContent = text; };
    const n = liveLayers().length;
    t('img', n ? `${n} 圖層 · ${S.convMode === 'smooth' ? '平滑' : '色塊'}` : '未匯入');
    const sc = activeScreens();
    const same = sc.every((x) => x.lpi === sc[0].lpi && x.shape === sc[0].shape);
    const np = plates.slice(0, S.k).filter(Boolean).length;
    t('screen', (same ? `${round(sc[0].lpi, 1)} lpi · ${SHAPE_NAME[sc[0].shape]}` : '各版不同') + (np ? ` · ${np} 替換` : ''));
    const pr = PRESETS.find((q) => q.id === S.sizePreset);
    t('layout', pr && pr.id !== 'src' ? pr.label : `${round(S.outWmm, 0)}×${round(S.outHmm, 0)} mm`);
    t('out', S.outBg === 'transparent' ? '透明 PNG' : S.outBg === 'white' ? '白底 PNG' : '同預覽');
  }

  /* ------------------------------------------------------ build controls */
  const unitTo = (mm) => (S.unit === 'px' ? mmToPx(mm) : S.unit === 'in' ? mm / 25.4 : mm);
  const unitFrom = (v) => (S.unit === 'px' ? pxToMm(v) : S.unit === 'in' ? v * 25.4 : v);
  const unitDigits = () => (S.unit === 'px' ? 0 : S.unit === 'in' ? 3 : 1);
  const keep = (c) => { c.keep = true; return c; };

  keep(numCtl({ host: $('#ctlN'), label: '每色分格', min: 1, max: 50, step: 1, digits: 0, unit: () => `格 · ${TC.pct(1, S.N)}%`,
    presets: [5, 7, 10, 20].map((v) => ({ label: String(v), v })),
    get: () => S.N, set: (v, fin) => { if (v !== S.N || fin) { S.N = v; selected = -1; paletteChanged(fin); } } }));
  keep(numCtl({ host: $('#ctlGain'), label: '網點擴大', title: '印刷時網點會變大：色表顏色依此推算', min: 1, max: 4, step: 0.05, digits: 2, unit: 'γ', nudge: 0.05,
    presets: [{ label: '無', v: 1 }, { label: '平版', v: 1.4 }, { label: '孔版', v: 2.5 }],
    get: () => S.gain, set: (v, fin) => { S.gain = v; paletteChanged(fin); } }));

  const convSet = (key) => (v, fin) => { S[key] = v; if (tone) convChanged(); else if (fin) save(); };
  keep(numCtl({ host: $('#ctlBright'), label: '明度', min: -100, max: 100, step: 1, digits: 0, get: () => S.bright, set: convSet('bright') }));
  keep(numCtl({ host: $('#ctlContrast'), label: '對比', min: -100, max: 100, step: 1, digits: 0, get: () => S.contrast, set: convSet('contrast') }));
  keep(numCtl({ host: $('#ctlWeight'), label: '色相 ↔ 明度', title: '對色時優先保留色相，或優先保留明暗', min: 0, max: 100, step: 1, digits: 0,
    presets: [{ label: '色相', v: 0 }, { label: '均衡', v: 50 }, { label: '明度', v: 100 }],
    get: () => S.lightWeight, set: convSet('lightWeight') }));
  keep(numCtl({ host: $('#ctlBlur'), label: '模糊', title: '以原圖像素為單位，讓顏色交界的網點漸變過渡', min: 0, max: 40, step: 0.5, digits: 1, unit: 'px', hardMin: 0, hardMax: 300, nudge: 0.5,
    presets: [0, 2, 5, 10].map((v) => ({ label: String(v), v })),
    get: () => S.blur, set: (v) => { S.blur = v; blurChanged(); } }));
  keep(numCtl({ host: $('#ctlLineTh'), label: '線稿門檻', min: 1, max: 99, step: 1, digits: 0, unit: '%',
    get: () => S.lineTh, set: (v, fin) => { S.lineTh = v; if (lineImg) lineChanged(); else if (fin) save(); } }));

  keep(numCtl({ host: $('#ctlLpi'), label: '線數', title: '所有色版一起改', min: 10, max: 200, step: 0.5, log: true, digits: 1, unit: 'lpi',
    presets: [60, 85, 100, 120].map((v) => ({ label: String(v), v })),
    get: () => S.screens[0].lpi, set: (v, fin) => { setScreen('lpi', v); dotsChanged(fin); updateControls(); } }));
  keep(numCtl({ host: $('#ctlAngle'), label: '角度', title: '所有色版一起轉，保持彼此的間距', min: -90, max: 90, step: 0.5, digits: 1, unit: '°', hardMin: -360, hardMax: 360,
    presets: [0, 15, 45, 75].map((v) => ({ label: v + '°', v })),
    get: () => S.screens[0].angle, set: (v, fin) => { setScreen('angle', v); dotsChanged(fin); updateControls(); } }));
  keep(numCtl({ host: $('#ctlScrLen'), label: '刮痕長度', min: 1, max: 12, step: 0.5, digits: 1, unit: '格', nudge: 0.5,
    get: () => S.screens[0].scratchLen, set: (v, fin) => { setScreen('scratchLen', v); dotsChanged(fin); } }));
  keep(numCtl({ host: $('#ctlScrAngle'), label: '刮痕角度', min: -90, max: 90, step: 1, digits: 0, unit: '°', hardMin: -360, hardMax: 360,
    get: () => S.screens[0].scratchAngle, set: (v, fin) => { setScreen('scratchAngle', v); dotsChanged(fin); } }));
  keep(numCtl({ host: $('#ctlScrAmt'), label: '刮除比例', title: '變淺的部分有多少是靠刮痕（其餘靠縮小網點）', min: 0, max: 100, step: 1, digits: 0, unit: '%',
    get: () => S.screens[0].scratchAmt, set: (v, fin) => { setScreen('scratchAmt', v); dotsChanged(fin); } }));
  keep(numCtl({ host: $('#ctlDpi'), label: '解析度', min: 150, max: 2400, step: 1, log: true, digits: 0, unit: 'dpi', hardMin: 36, hardMax: 4800, nudge: 10,
    presets: [350, 600, 1200].map((v) => ({ label: String(v), v })),
    get: () => S.dpi, set: (v, fin) => { S.dpi = v; dotsChanged(fin); layoutChanged(fin); } }));

  const sizeCtl = (host, label, key) => keep(numCtl({ host, label, noBar: true, min: 1, max: 5000, hardMin: 1, hardMax: 5000,
    unit: () => S.unit, digits: unitDigits, toDisp: unitTo, fromDisp: unitFrom, nudge: () => (S.unit === 'px' ? 10 : S.unit === 'in' ? 0.1 : 1),
    get: () => S[key], set: (v, fin) => {
      const ow = S.outWmm, oh = S.outHmm;
      let cw = key === 'outWmm' ? v : ow, ch = key === 'outHmm' ? v : oh;
      if (S.lockRatio) { if (key === 'outWmm') ch = cw * (oh / ow); else cw = ch * (ow / oh); }
      resizeCanvasTo(cw, ch, S.lockRatio);
      S.sizePreset = 'custom';
      layoutChanged(fin); if (fin) fitViews();
    } }));
  sizeCtl($('#ctlW'), '寬', 'outWmm');
  sizeCtl($('#ctlH'), '高', 'outHmm');
  $('#lockRatio').addEventListener('click', () => { S.lockRatio = !S.lockRatio; $('#lockRatio').setAttribute('aria-pressed', String(S.lockRatio)); save(); });

  keep(numCtl({ host: $('#ctlSrcDpi'), label: '圖片解析度', min: 36, max: () => S.dpi, step: 1, log: true, digits: 0, unit: 'dpi', hardMin: 10, hardMax: () => S.dpi, nudge: 10,
    title: '圖片印在紙上每英吋幾個像素，尺寸不變。越高像素越多、越平滑；高於原圖時平滑放大。最高等於輸出解析度。',
    presets: [150, 300, 600, 1200].map((v) => ({ label: String(v), v })),
    get: () => Math.min(S.srcDpi, S.dpi), set: (v, fin) => { S.srcDpi = v; layoutChanged(fin); } }));

  /* ------------------------------------------------------ wiring */
  onSeg('#stageTab', setStage);
  onSeg('#printMode', (v) => { S.overprint = v === 'ov'; selected = -1; syncScreenUI(); renderPlates(); paletteChanged(true); dotsChanged(true); });
  onSeg('#shape', (v) => { setScreen('shape', v); $('#scratchBox').hidden = v !== 'scratch'; dotsChanged(true); });
  onSeg('#lineInk', (v) => { S.lineInk = +v; save(); renderAll(); });
  onSeg('#convMode', (v) => { S.convMode = v; updateTiles(); if (tone) convChanged(); else save(); });
  onSeg('#swatchMode', (v) => { S.swatchMode = v; save(); drawChart(); });
  onSeg('#applyMode', (v) => { S.applyMode = v; dotsChanged(true); });
  onSeg('#unit', (v) => { S.unit = v; save(); updateControls(); });
  onSeg('#outBg', (v) => { S.outBg = v; save(); updateTiles(); renderOutPlates(); });

  /* ---- right pane: one settings panel at a time, tiles show the current values */
  onSeg('#tiles', (v) => setPanel(v));
  function setPanel(v) {
    S.panel = v;
    setSeg('#tiles', v);
    $$('.rscroll .panel').forEach((p) => { p.hidden = p.dataset.p !== v; });
    $('.rscroll').scrollTop = 0;
    try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* ignore */ }
    $$('.rscroll .panel:not([hidden]) .seg').forEach(segInd);
    if (v === 'screen') thumbsSoon();
    paneTags(); requestRender(panes[1]); drawOverlays(); setStatus();
  }
  $('#resetScreens').addEventListener('click', () => {
    const shape = S.screens[0].shape;
    S.screens = JSON.parse(JSON.stringify(DEF.screens));
    S.screens.forEach((x) => { x.shape = shape; });
    syncScreenUI(); dotsChanged(true);
  });
  function syncScreenUI() {
    setSeg('#shape', S.screens[0].shape);
    $('#scratchBox').hidden = S.screens[0].shape !== 'scratch';
    updateControls(); updateInfo();
  }
  $('#previewBg').addEventListener('input', (e) => { S.previewBg = e.target.value; save(); renderSoon(); });
  $('#bgFromPaper').addEventListener('click', () => { S.previewBg = S.paper; $('#previewBg').value = S.paper; save(); renderAll(); });
  $('#exportPNG').addEventListener('click', exportHalftone);
  $('#exportPsd').addEventListener('click', exportPsd);
  $('#exportPngs').addEventListener('click', exportPngs);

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
      TC.notify('已載入設定', 2500, null, $('#loadCfg'));
    } catch (err) { TC.notify('載入失敗：' + err.message); }
  });

  // files in: click, drop, paste (every file becomes a layer)
  $('#dropzone').addEventListener('click', () => $('#imgFile').click());
  $('#openImg').addEventListener('click', () => $('#imgFile').click());
  $('#openLine').addEventListener('click', () => $('#lineFile').click());
  $('#imgFile').addEventListener('change', (e) => { const fs = Array.from(e.target.files); e.target.value = ''; importFiles(fs, 'tone'); });
  $('#lineFile').addEventListener('change', (e) => { const fs = Array.from(e.target.files); e.target.value = ''; importFiles(fs, 'line'); });
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; document.body.classList.add('dragover'); });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragover'); } });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); dragDepth = 0;
    document.body.classList.remove('dragover');
    const fs = Array.from(e.dataTransfer.files || []);
    if (!fs.length) return;
    importFiles(fs, e.target.closest && e.target.closest('#lineSec') ? 'line' : 'tone');
  });
  window.addEventListener('paste', (e) => {
    const it = Array.from(e.clipboardData ? e.clipboardData.items : []).find((i) => i.type.startsWith('image/'));
    if (it) importFiles([it.getAsFile()], 'tone');
  });

  function restoreState(o) {
    Object.assign(S, o);
    S.k = clamp(S.k | 0, 1, 3);
    selected = -1; hovered = -1;
    if (S.viewPlate >= S.k) S.viewPlate = -1;
    renderInks();
    inkColoursChanged();
    syncStatic();
    syncSizeChips();
    rebuildPalette();
    drawChart(); showDetail(); updateControls(); updateInfo();
    renderLayers(); updateCard();
    recompose(true);
  }
  $('#undoBtn').addEventListener('click', () => history.go(-1));
  $('#redoBtn').addEventListener('click', () => history.go(1));

  function syncStatic() {
    setSeg('#printMode', S.overprint ? 'ov' : 'ex');
    setSeg('#swatchMode', S.swatchMode); setSeg('#applyMode', S.applyMode); setSeg('#unit', S.unit);
    setSeg('#outBg', S.outBg);
    setSeg('#convMode', S.convMode);
    $('#previewBg').value = S.previewBg;
    $('#lockRatio').setAttribute('aria-pressed', String(!!S.lockRatio));
    syncScreenUI();
  }

  let rzT = 0;
  new ResizeObserver(() => {
    clearTimeout(rzT);
    rzT = setTimeout(() => { if (S.stage === 'chart') drawChart(); else panes.forEach((p) => { if (sizeCanvases(p)) requestRender(p); }); }, 60);
  }).observe(document.body);

  window.screentoner = {
    state: S, plates, imgs, panes, get palette() { return pal; }, get toneSrc() { return toneSrc; }, get toneBase() { return toneBase; }, get lineMask() { return lineMask; }, get doc() { return doc; },
    get chart() { return chart; }, importFiles, exportHalftone, exportPlate, exportPngs, exportPsd, fitViews, setZoom, rotateTo, makeRenderer, setStage, setPanel, recompose,
  };

  // init
  renderInks();
  inkColoursChanged();
  syncStatic();
  renderSizeChips();
  rebuildPalette();
  renderLayers();
  updateSourceUI();
  updateInfo();
  updateControls();
  showDetail();
  setPanel(S.panel || 'img');
  setStage(S.stage === 'image' ? 'image' : 'chart');
  $$('.seg').forEach(segInd);
  history.commit();
})();
