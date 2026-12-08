/* Screentoner: files in and out (downloads, zip, PNG resolution, swatch formats, PSD). */
(function () {
  'use strict';
  const TC = (window.TC = window.TC || {});

  /*
   * Toast message (alert() is blocked inside sandboxed viewers).
   * anchor: show it right under that element instead of at the bottom of the screen.
   * action {label, fn}: a timed choice; a bar under the message shrinks from right to left until it is gone.
   */
  let toastAnchor = null;
  function placeToast(el) {
    if (!toastAnchor || !toastAnchor.isConnected) return;
    const r = toastAnchor.getBoundingClientRect();
    const w = Math.max(r.width, 220), left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left));
    el.style.left = left + 'px'; el.style.top = r.bottom + 6 + 'px'; el.style.width = w + 'px';
  }
  window.addEventListener('scroll', () => { const el = document.getElementById('toast'); if (el && toastAnchor) placeToast(el); }, true);
  window.addEventListener('resize', () => { const el = document.getElementById('toast'); if (el && toastAnchor) placeToast(el); });
  TC.notify = function (msg, ms, action, anchor) {
    let el = document.getElementById('toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
    const time = ms || (action ? 7000 : 3500);
    el.innerHTML = '<div class="row"><span class="msg"></span></div>';
    el.querySelector('.msg').textContent = msg;
    if (action) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = action.label;
      b.addEventListener('click', () => { el.classList.remove('show'); action.fn(); });
      el.firstChild.appendChild(b);
      const cd = document.createElement('div');
      cd.className = 'cd';
      el.appendChild(cd);
      requestAnimationFrame(() => requestAnimationFrame(() => { cd.style.transition = `transform ${time}ms linear`; cd.style.transform = 'scaleX(0)'; }));
    }
    toastAnchor = anchor || null;
    el.classList.toggle('act', !!action);
    el.classList.toggle('anch', !!anchor);
    if (anchor) placeToast(el); else { el.style.left = ''; el.style.top = ''; el.style.width = ''; }
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), time);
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

  /**
   * The chart in flat colours (exact, no antialiasing) with corner labels, transparent around it.
   * opt.max: fit within max x max px (no footer).
   */
  TC.renderSwatchSheet = function (pal, opt) {
    opt = opt || {};
    const model = TC.chartModel(pal);
    const max = opt.max || 0;
    const pad = max ? 34 : 64, foot = max ? 0 : 34;
    let fit, w, h;
    if (model.type === 'strip') {
      w = max ? max : Math.max(640, (pal.N + 1) * 56 + pad * 2); h = (max ? 80 : 120) + pad * 2;
      fit = TC.chartFit(model, w, h, pad);
    } else {
      const probe = TC.chartFit(model, 1000, 1000, 0);
      const sc = max ? Math.min((max - pad * 2) / probe.W, (max - pad * 2) / probe.H) : TC.chartRcFor(model, 5) / probe.Rc;
      w = Math.ceil(probe.W * sc + pad * 2); h = Math.ceil(probe.H * sc + pad * 2);
      if (max) { w = Math.min(max, w); h = Math.min(max, h); }
      fit = TC.chartFit(model, w, h, pad);
    }
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h + foot;
    const ctx = cv.getContext('2d');
    const id = ctx.createImageData(w, h);
    TC.chartPaint(model, fit, id, (e) => pal.entries[e].rgb, [0, 0, 0, 0]); // transparent around the chart
    ctx.putImageData(id, 0, 0);
    ctx.font = `600 ${max ? 13 : 15}px system-ui, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const c of model.corners) {
      const p = TC.chartCorner(model, fit, c, max ? 22 : 34);
      ctx.fillStyle = '#808080'; // readable on light and dark canvases
      ctx.fillText(c.label + ' 100%', p.x, p.y);
    }
    if (foot) {
      ctx.font = '12px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillStyle = '#808080';
      ctx.fillText(`Screentoner · ${pal.overprint ? '疊印' : '不疊印'} · ${pal.k} 色 ${pal.inks.join(' ')} · 紙 ${pal.paper} · 每色 ${pal.N} 格 · 網點擴大 ${pal.gain} · ${pal.entries.length} 色`, 14, h + foot / 2);
    }
    return cv;
  };

  /** Every palette colour as one square, in palette order, within max x max px, transparent elsewhere. */
  TC.renderSwatchGrid = function (pal, max) {
    max = max || 500;
    const n = pal.entries.length, cols = Math.ceil(Math.sqrt(n)), cell = Math.max(1, Math.min(48, Math.floor(max / cols)));
    const rows = Math.ceil(n / cols);
    const cv = document.createElement('canvas');
    cv.width = cols * cell; cv.height = rows * cell;
    const ctx = cv.getContext('2d');
    pal.entries.forEach((e, i) => { ctx.fillStyle = e.hex; ctx.fillRect((i % cols) * cell, Math.floor(i / cols) * cell, cell, cell); });
    return cv;
  };

  /** Put a canvas on the clipboard as PNG; false when the browser does not allow it. */
  TC.copyCanvas = async function (canvas) {
    if (!navigator.clipboard || !navigator.clipboard.write || !window.ClipboardItem) return false;
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': TC.canvasPng(canvas) })]);
      return true;
    } catch (e) {
      try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': await TC.canvasPng(canvas) })]); return true; } catch (e2) { return false; }
    }
  };

  /* ---- PSD (ag-psd, loaded on demand) ---- */
  let agPsdReady = null;
  const loadAgPsd = (TC.loadAgPsd = function () {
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
  });
  /* ---- PSD writer (no library): RGB 8-bit, PackBits-compressed layers and composite ---- */
  /** PackBits one row of bytes into out (array of numbers is too slow: write into a reusable buffer). */
  function packBits(src, n, buf) {
    let o = 0, i = 0;
    while (i < n) {
      let j = i + 1;
      while (j < n && j - i < 128 && src[j] === src[i]) j++;
      if (j - i >= 3) { buf[o++] = 257 - (j - i); buf[o++] = src[i]; i = j; continue; }
      // literal run until the next run of 3
      j = i;
      while (j < n && j - i < 128 && !(j + 2 < n && src[j] === src[j + 1] && src[j] === src[j + 2])) j++;
      buf[o++] = j - i - 1;
      for (let k = i; k < j; k++) buf[o++] = src[k];
      i = j;
    }
    return o;
  }
  /**
   * Compress the channels of a canvas, band by band. fill [r,g,b]: write the colour channels as that constant colour
   * (only alpha comes from the canvas). Returns {channels: [{id, parts: Uint8Array[], len}]} with RLE row counts first.
   */
  async function rleChannels(canvas, ids, fill, onRow) {
    const W = canvas.width, H = canvas.height, ctx = canvas.getContext('2d', { willReadFrequently: true });
    const row = new Uint8Array(W), buf = new Uint8Array(W + Math.ceil(W / 128) + 8);
    const chans = ids.map((id) => ({ id, counts: new Uint8Array(H * 2), parts: [], len: 0 }));
    const constRow = {};
    const band = Math.max(1, Math.floor(2e6 / W));
    for (let y0 = 0; y0 < H; y0 += band) {
      const bh = Math.min(band, H - y0);
      const needPix = ids.some((id) => id === -1 || !fill);
      const d = needPix ? ctx.getImageData(0, y0, W, bh).data : null;
      for (let y = 0; y < bh; y++) {
        for (const ch of chans) {
          let bytes;
          if (fill && ch.id >= 0) {
            if (!constRow[ch.id]) { row.fill(fill[ch.id]); const n = packBits(row, W, buf); constRow[ch.id] = buf.slice(0, n); }
            bytes = constRow[ch.id];
          } else {
            const off = ch.id === -1 ? 3 : ch.id, base = y * W * 4;
            for (let x = 0; x < W; x++) row[x] = d[base + x * 4 + off];
            const n = packBits(row, W, buf);
            bytes = buf.slice(0, n);
          }
          const yy = y0 + y;
          ch.counts[yy * 2] = bytes.length >> 8; ch.counts[yy * 2 + 1] = bytes.length & 255;
          ch.parts.push(bytes); ch.len += bytes.length;
        }
      }
      if (onRow) await onRow((y0 + bh) / H);
    }
    return chans;
  }
  const be = { u8: (v) => new Uint8Array([v & 255]), u16: (v) => new Uint8Array([(v >> 8) & 255, v & 255]), u32: (v) => new Uint8Array([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]) };
  const ascii = (t) => new Uint8Array(Array.from(t, (c) => c.charCodeAt(0) & 127));
  const size = (parts) => parts.reduce((a, p) => a + p.length, 0);
  /**
   * Write a layered PSD. layers: [{name, canvas, fill [r,g,b]?, blendMode 'normal'|'multiply'}] bottom first.
   * composite: an RGB canvas for programs that only read the flattened image. dpi sets the resolution.
   */
  TC.writePsd = async function (W, H, layers, dpi, composite, onP) {
    const out = [];
    out.push(ascii('8BPS'), be.u16(1), new Uint8Array(6), be.u16(3), be.u32(H), be.u32(W), be.u16(8), be.u16(3));
    out.push(be.u32(0)); // colour mode data
    // image resources: resolution
    const fixed = Math.round(dpi * 65536);
    const resData = [be.u32(fixed), be.u16(1), be.u16(1), be.u32(fixed), be.u16(1), be.u16(1)];
    const res = [ascii('8BIM'), be.u16(0x03ed), be.u16(0), be.u32(16)].concat(resData);
    out.push(be.u32(size(res)), ...res);
    // layers
    const recs = [], data = [];
    for (let li = 0; li < layers.length; li++) {
      const l = layers[li];
      const chans = await rleChannels(l.canvas, [-1, 0, 1, 2], l.fill, onP ? (f) => onP((li + f) / (layers.length + 1)) : null);
      const rec = [be.u32(0), be.u32(0), be.u32(H), be.u32(W), be.u16(4)];
      for (const ch of chans) rec.push(be.u16(ch.id & 0xffff), be.u32(2 + H * 2 + ch.len));
      rec.push(ascii('8BIM'), ascii(l.blendMode === 'multiply' ? 'mul ' : 'norm'), be.u8(255), be.u8(0), be.u8(0), be.u8(0));
      // extra data: no mask, no blending ranges, pascal name (padded to 4), unicode name
      const asciiName = ascii((l.name || 'Layer').replace(/[^\x20-\x7e]/g, '').slice(0, 31) || 'Layer');
      let pn = 1 + asciiName.length; const pad = (4 - (pn % 4)) % 4;
      const name = [be.u8(asciiName.length), asciiName, new Uint8Array(pad)];
      const u = l.name || 'Layer', ub = new Uint8Array(4 + u.length * 2 + (u.length % 2 ? 2 : 0));
      ub[0] = (u.length >>> 24) & 255; ub[1] = (u.length >>> 16) & 255; ub[2] = (u.length >>> 8) & 255; ub[3] = u.length & 255;
      for (let i = 0; i < u.length; i++) { const c = u.charCodeAt(i); ub[4 + i * 2] = c >> 8; ub[5 + i * 2] = c & 255; }
      const luni = [ascii('8BIM'), ascii('luni'), be.u32(ub.length), ub];
      const extra = [be.u32(0), be.u32(0)].concat(name, luni);
      rec.push(be.u32(size(extra)), ...extra);
      recs.push(...rec);
      for (const ch of chans) data.push(be.u16(1), ch.counts, ...ch.parts);
    }
    const info = [be.u16(layers.length)].concat(recs, data);
    if (size(info) % 2) info.push(new Uint8Array(1));
    const lmi = [be.u32(size(info))].concat(info, [be.u32(0)]);
    out.push(be.u32(size(lmi)), ...lmi);
    // composite (RGB)
    const comp = await rleChannels(composite, [0, 1, 2], null, onP ? (f) => onP((layers.length + f) / (layers.length + 1)) : null);
    out.push(be.u16(1));
    for (const ch of comp) out.push(ch.counts);
    for (const ch of comp) out.push(...ch.parts);
    return new Blob(out, { type: 'image/vnd.adobe.photoshop' });
  };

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
