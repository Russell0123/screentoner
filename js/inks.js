/* Screentoner: common ink colours (approximate) and ink recommendation for an image. */
(function () {
  'use strict';
  const TC = (window.TC = window.TC || {});

  /** Common stencil / spot inks. Colour codes are screen approximations; fluorescent inks use the most saturated sRGB values. */
  TC.INK_LIBRARY = [
    ['黑', '#000000'], ['炭灰', '#70747c'], ['淺灰', '#88898a'], ['金', '#bb8b41'], ['銅', '#bd6439'], ['棕', '#925f52'],
    ['藍', '#0078bf'], ['中藍', '#3255a4'], ['聯邦藍', '#3d5588'], ['天藍', '#4982cf'], ['矢車菊藍', '#62a8e5'], ['水藍', '#5ec8e5'],
    ['海藍', '#0074a2'], ['湖藍', '#235ba8'], ['靛藍', '#484d7a'], ['青綠', '#00838a'], ['淺青', '#009da5'], ['土耳其藍', '#00aa93'],
    ['薄荷', '#82d8d5'], ['綠', '#00a95c'], ['翡翠', '#19975d'], ['草綠', '#397e58'], ['獵人綠', '#407060'], ['黃綠', '#67b346'],
    ['螢光綠', '#3dff2a'], ['螢光黃', '#eaff00'], ['黃', '#ffe800'], ['向日葵', '#ffb511'], ['橘', '#ff6c2f'], ['南瓜', '#ff6f4c'], ['螢光橘', '#ff5a1f'],
    ['亮紅', '#f15060'], ['猩紅', '#f65058'], ['紅', '#ff665e'], ['螢光紅', '#ff2d55'], ['海軍紅', '#d2515e'], ['蔓越莓', '#d1517a'],
    ['勃根地', '#914e72'], ['李子', '#845991'], ['紫', '#765ba7'], ['紫羅蘭', '#9d7ad2'], ['蘭花', '#aa60bf'], ['螢光粉', '#ff1fa6'],
    ['泡泡糖', '#f984ca'], ['珊瑚', '#ff8e91'],
  ].map(([name, hex]) => ({ name, hex }));

  TC.inkName = function (hex) {
    const h = String(hex).toLowerCase();
    const e = TC.INK_LIBRARY.find((x) => x.hex === h);
    return e ? e.name : '';
  };

  /** Up to `max` representative colours of an image, with weights (opaque pixels only). */
  function sampleColours(id, max) {
    const { width: w, height: h, data } = id;
    const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 20000)));
    const buckets = new Map();
    for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) {
      const o = (y * w + x) * 4;
      if (data[o + 3] < 128) continue;
      const key = ((data[o] >> 3) << 10) | ((data[o + 1] >> 3) << 5) | (data[o + 2] >> 3);
      let b = buckets.get(key);
      if (!b) { b = [0, 0, 0, 0]; buckets.set(key, b); }
      b[0] += data[o]; b[1] += data[o + 1]; b[2] += data[o + 2]; b[3]++;
    }
    const list = Array.from(buckets.values()).sort((a, b) => b[3] - a[3]).slice(0, max);
    return list.map((b) => ({ lab: TC.rgbToLab(Math.round(b[0] / b[3]), Math.round(b[1] / b[3]), Math.round(b[2] / b[3])), w: b[3] }));
  }

  /** Share of the image's opaque pixels that are exactly palette colours. */
  TC.paletteShare = function (pal, id) {
    const d = id.data;
    const step = Math.max(1, Math.floor((id.width * id.height) / 50000));
    let hit = 0, n = 0;
    for (let p = 0; p < id.width * id.height; p += step) {
      const o = p * 4;
      if (d[o + 3] < 128) continue;
      n++;
      if (pal.exact.has((d[o] << 16) | (d[o + 1] << 8) | d[o + 2])) hit++;
    }
    return n ? hit / n : 1;
  };

  /**
   * Pick k inks from the library that best reproduce the image with the current paper and mode.
   * o: {k, paper, overprint, gain, lightWeight 0..1}. Returns hex strings, darkest first.
   */
  TC.recommendInks = function (id, o) {
    const cols = sampleColours(id, 160);
    if (!cols.length) return null;
    const lib = TC.INK_LIBRARY.map((e) => TC.hexToRgb(e.hex));
    const paperRgb = TC.hexToRgb(o.paper);
    const t = o.lightWeight === undefined ? 0.5 : o.lightWeight;
    const wL = 0.25 + 1.75 * t, wC = 1.75 - 1.5 * t;
    const grids = {};
    const grid = (n) => {
      if (grids[n]) return grids[n];
      const L = o.overprint ? (n === 3 ? 5 : 6) : 6, out = [];
      const rec = (i, acc, used) => {
        if (i === n) { out.push(acc.map((s) => s / L)); return; }
        for (let s = 0; s <= L; s++) { if (!o.overprint && used + s > L) break; acc[i] = s; rec(i + 1, acc, used + s); }
      };
      rec(0, new Array(n).fill(0), 0);
      return (grids[n] = out);
    };
    const lin = [0, 0, 0];
    function cost(set) {
      const mixer = TC.makeMixer(set.map((i) => lib[i]), paperRgb, !!o.overprint, o.gain || 1);
      const labs = grid(set.length).map((f) => { mixer.mixLin(f, lin); return TC.labFromLin(lin[0], lin[1], lin[2], [0, 0, 0]); });
      let total = 0;
      for (const c of cols) {
        let best = Infinity;
        for (const l of labs) {
          const d = wL * (l[0] - c.lab[0]) ** 2 + wC * ((l[1] - c.lab[1]) ** 2 + (l[2] - c.lab[2]) ** 2);
          if (d < best) best = d;
        }
        total += c.w * best;
      }
      return total;
    }
    let set = [];
    for (let j = 0; j < o.k; j++) {
      let bi = -1, bc = Infinity;
      for (let i = 0; i < lib.length; i++) { if (set.includes(i)) continue; const c = cost(set.concat(i)); if (c < bc) { bc = c; bi = i; } }
      set.push(bi);
    }
    let cur = cost(set);
    for (let pass = 0; pass < 2; pass++) {
      let changed = false;
      for (let j = 0; j < set.length; j++) {
        for (let i = 0; i < lib.length; i++) {
          if (set.includes(i)) continue;
          const trial = set.slice(); trial[j] = i;
          const c = cost(trial);
          if (c < cur - 1e-9) { cur = c; set = trial; changed = true; }
        }
      }
      if (!changed) break;
    }
    const lum = (i) => TC.rgbToLab(lib[i][0], lib[i][1], lib[i][2])[0];
    return set.sort((a, b) => lum(a) - lum(b)).map((i) => TC.INK_LIBRARY[i].hex);
  };
})();
