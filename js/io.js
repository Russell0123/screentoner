/* Screentoner: files in and out (downloads, zip, PNG resolution, swatch formats, PSD). */
(function () {
  'use strict';
  const TC = (window.TC = window.TC || {});

  /* Toast message (alert() is blocked inside sandboxed viewers). */
  TC.notify = function (msg, ms, action) {
    let el = document.getElementById('toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
    el.textContent = msg;
    if (action) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = action.label;
      b.addEventListener('click', () => { el.classList.remove('show'); action.fn(); });
      el.appendChild(b);
    }
    el.classList.toggle('act', !!action);
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), ms || (action ? 9000 : 4000));
  };

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  /* Store-only ZIP. */
  TC.makeZip = async function (files) {
    const enc = new TextEncoder();
    const parts = [], central = [];
    let offset = 0;
    for (const f of files) {
      const data = new Uint8Array(await f.blob.arrayBuffer());
      const name = enc.encode(f.name), crc = crc32(data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(12, 0x21, true);
      h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, name.length, true);
      parts.push(h.buffer, name, data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(14, 0x21, true);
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
  if (window.claude && window.claude.use) getHostDownloads();

  /** Save a file: through the hosting viewer when embedded (zipping uncommon types), else a normal download. */
  TC.download = async function (blob, name) {
    const host = await getHostDownloads();
    if (host) {
      const fail = (e) => { if (!e || e.code !== 'declined') TC.notify('存檔失敗：' + ((e && e.message) || e)); };
      try { await host.save({ filename: name, data: blob }); }
      catch (err) {
        if (err && err.code === 'rejected_extension') {
          try { await host.save({ filename: name.replace(/\.[^.]+$/, '') + '.zip', data: await TC.makeZip([{ name, blob }]) }); TC.notify('這裡不能直接存 .' + name.split('.').pop() + '，已包成 zip'); }
          catch (e2) { fail(e2); }
        } else fail(err);
      }
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  /** Add a pHYs (resolution) chunk to a PNG blob. */
  TC.pngWithDpi = async function (blob, dpi) {
    const src = new Uint8Array(await blob.arrayBuffer());
    const ppm = Math.round(dpi / 0.0254);
    const chunk = new Uint8Array(21), dv = new DataView(chunk.buffer);
    dv.setUint32(0, 9);
    chunk.set([0x70, 0x48, 0x59, 0x73], 4);
    dv.setUint32(8, ppm); dv.setUint32(12, ppm); chunk[16] = 1;
    dv.setUint32(17, crc32(chunk.subarray(4, 17)));
    const out = new Uint8Array(src.length + 21);
    out.set(src.subarray(0, 33), 0); out.set(chunk, 33); out.set(src.subarray(33), 54);
    return new Blob([out], { type: 'image/png' });
  };
  TC.canvasPng = (canvas, dpi) => new Promise((res, rej) => canvas.toBlob((b) => (b ? res(dpi ? TC.pngWithDpi(b, dpi) : b) : rej(new Error('PNG 編碼失敗'))), 'image/png'));

  /* ---- swatch formats ---- */
  const uniq = (pal) => pal.entries.filter((e) => e.dupOf === undefined);
  TC.exportGPL = function (pal) {
    const lines = ['GIMP Palette', `Name: Screentoner ${pal.k}ink N${pal.N}${pal.overprint ? ' overprint' : ''}`, 'Columns: ' + (pal.N + 1), '#'];
    for (const e of uniq(pal)) lines.push(`${String(e.rgb[0]).padStart(3)} ${String(e.rgb[1]).padStart(3)} ${String(e.rgb[2]).padStart(3)}\t${e.name}`);
    return new Blob([lines.join('\n') + '\n'], { type: 'text/plain' });
  };
  TC.exportACO = function (pal) {
    const es = uniq(pal);
    let size = 8 + es.length * 10;
    for (const e of es) size += 14 + (e.name.length + 1) * 2;
    const buf = new ArrayBuffer(size), dv = new DataView(buf);
    let o = 0;
    const u16 = (v) => { dv.setUint16(o, v); o += 2; };
    const col = (e) => { u16(0); u16(e.rgb[0] * 257); u16(e.rgb[1] * 257); u16(e.rgb[2] * 257); u16(0); };
    u16(1); u16(es.length); for (const e of es) col(e);
    u16(2); u16(es.length);
    for (const e of es) { col(e); dv.setUint32(o, e.name.length + 1); o += 4; for (let i = 0; i < e.name.length; i++) u16(e.name.charCodeAt(i)); u16(0); }
    return new Blob([buf], { type: 'application/octet-stream' });
  };
  TC.exportASE = function (pal) {
    const es = uniq(pal);
    let size = 12;
    for (const e of es) size += 6 + 2 + (e.name.length + 1) * 2 + 18;
    const buf = new ArrayBuffer(size), dv = new DataView(buf);
    let o = 0;
    const u16 = (v) => { dv.setUint16(o, v); o += 2; };
    const asc = (s) => { for (const c of s) dv.setUint8(o++, c.charCodeAt(0)); };
    asc('ASEF'); u16(1); u16(0); dv.setUint32(o, es.length); o += 4;
    for (const e of es) {
      const nl = e.name.length + 1;
      u16(1); dv.setUint32(o, 2 + nl * 2 + 18); o += 4; u16(nl);
      for (let i = 0; i < e.name.length; i++) u16(e.name.charCodeAt(i));
      u16(0); asc('RGB ');
      for (let i = 0; i < 3; i++) { dv.setFloat32(o, e.rgb[i] / 255); o += 4; }
      u16(2);
    }
    return new Blob([buf], { type: 'application/octet-stream' });
  };

  /** One-image swatch sheet: the chart in flat colours (exact, no antialiasing) plus corner labels. */
  TC.renderSwatchSheet = function (pal) {
    const model = TC.chartModel(pal);
    const pad = 64, foot = 34;
    let fit, w, h;
    if (model.type === 'strip') {
      w = Math.max(640, (pal.N + 1) * 56 + pad * 2); h = 120 + pad * 2;
      fit = TC.chartFit(model, w, h, pad);
    } else {
      const Rc = TC.chartRcFor(model, 5);
      const probe = TC.chartFit(model, 1000, 1000, 0);
      const sc = Rc / probe.Rc;
      w = Math.ceil(probe.W * sc + pad * 2); h = Math.ceil(probe.H * sc + pad * 2);
      fit = TC.chartFit(model, w, h, pad);
    }
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h + foot;
    const ctx = cv.getContext('2d');
    const id = ctx.createImageData(w, h);
    TC.chartPaint(model, fit, id, (e) => pal.entries[e].rgb, [0, 0, 0, 0]); // transparent around the chart
    ctx.putImageData(id, 0, 0);
    ctx.font = '600 15px system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const c of model.corners) {
      const p = TC.chartCorner(model, fit, c, 34);
      ctx.fillStyle = '#808080'; // readable on light and dark canvases
      ctx.fillText(c.label + ' 100%', p.x, p.y);
    }
    ctx.font = '12px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#808080';
    ctx.fillText(`Screentoner · ${pal.overprint ? '疊印' : '不疊印'} · ${pal.k} 色 ${pal.inks.join(' ')} · 紙 ${pal.paper} · 每色 ${pal.N} 格 · 網點擴大 ${pal.gain} · ${pal.entries.length} 色`, 14, h + foot / 2);
    return cv;
  };

  /* ---- PSD (ag-psd, loaded on demand) ---- */
  let agPsdReady = null;
  function loadAgPsd() {
    if (window.agPsd) return Promise.resolve();
    if (agPsdReady) return agPsdReady;
    agPsdReady = new Promise((res, rej) => {
      const sc = document.createElement('script');
      sc.src = 'https://cdn.jsdelivr.net/npm/ag-psd@31.0.2/dist/bundle.js';
      sc.crossOrigin = 'anonymous';
      sc.onload = res;
      sc.onerror = () => { agPsdReady = null; rej(new Error('讀取 PSD 元件失敗（需要網路）')); };
      document.head.appendChild(sc);
    });
    return agPsdReady;
  }
  /**
   * Read a PSD into its flat list of drawable layers (groups flattened, with their path).
   * Each layer: {name, path, hidden, opacity, left, top, imageData}. Plus the document size.
   */
  TC.readPsd = async function (file) {
    await loadAgPsd();
    const psd = window.agPsd.readPsd(await file.arrayBuffer(), { skipThumbnail: true, useImageData: true });
    const out = [];
    const walk = (list, path, hiddenUp, opUp) => {
      for (const l of list || []) {
        const hidden = hiddenUp || !!l.hidden, op = opUp * (l.opacity === undefined ? 1 : l.opacity);
        if (l.children) walk(l.children, path.concat(l.name || ''), hidden, op);
        else if (l.imageData && l.right > l.left && l.bottom > l.top) {
          out.push({ name: l.name || '圖層', path: path.join(' / '), hidden, opacity: op, left: l.left || 0, top: l.top || 0, imageData: l.imageData });
        }
      }
    };
    walk(psd.children, [], false, 1);
    return { width: psd.width, height: psd.height, layers: out.reverse() }; // top layer first
  };

  /** Composite chosen PSD layers (bottom to top, normal blending) into ImageData of the document size. */
  TC.compositeLayers = function (doc, layers) {
    const cv = document.createElement('canvas');
    cv.width = doc.width; cv.height = doc.height;
    const ctx = cv.getContext('2d');
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i];
      const tmp = document.createElement('canvas');
      tmp.width = l.imageData.width; tmp.height = l.imageData.height;
      tmp.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(l.imageData.data), l.imageData.width, l.imageData.height), 0, 0);
      ctx.globalAlpha = l.opacity;
      ctx.drawImage(tmp, l.left, l.top);
    }
    return ctx.getImageData(0, 0, doc.width, doc.height);
  };

  /** Any image file (not PSD) to ImageData. */
  TC.readImageFile = function (file) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(file);
      const im = new Image();
      im.onload = () => {
        const c = document.createElement('canvas');
        c.width = im.naturalWidth; c.height = im.naturalHeight;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(im, 0, 0);
        URL.revokeObjectURL(url);
        res(ctx.getImageData(0, 0, c.width, c.height));
      };
      im.onerror = () => { URL.revokeObjectURL(url); rej(new Error('無法讀取這個圖片檔')); };
      im.src = url;
    });
  };
  TC.isPsd = (file) => /\.psd$/i.test(file.name || '') || file.type === 'image/vnd.adobe.photoshop';
})();
