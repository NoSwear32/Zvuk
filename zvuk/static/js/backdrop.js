// The moving background of the full-screen player, coloured from the album art.
import { h } from './ui.js';
import { coverUrl } from './api.js';

/** Up to three clearly different colours from RGBA pixels, the most present and colourful first. */
export function palette(data) {
  const buckets = new Map();
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
    const max = Math.max(r, g, b);
    if (a < 128 || max < 50) continue; // nearly black would not show
    const key = ((r >> 6) << 4) | ((g >> 6) << 2) | (b >> 6);
    const weight = 1 + (max - Math.min(r, g, b)) / 32; // colour counts for more than grey
    const sum = buckets.get(key) || [0, 0, 0, 0];
    buckets.set(key, [sum[0] + r * weight, sum[1] + g * weight, sum[2] + b * weight, sum[3] + weight]);
  }
  const picked = [];
  for (const [r, g, b, w] of [...buckets.values()].sort((x, y) => y[3] - x[3])) {
    const c = [r, g, b].map((v) => Math.round(v / w));
    if (picked.every((p) => Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]) > 70)) picked.push(c);
    if (picked.length === 3) break;
  }
  return picked.map((c) => `rgb(${c.join(', ')})`);
}

/** { el, paint(song) }. Without art, or with art too dark to use, it keeps Zvuk's own colours. */
export function backdrop() {
  const el = h('div', { class: 'np-bg', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'));
  let wanted = null;
  const use = (colours) => [1, 2, 3].forEach((n) => (colours.length
    ? el.style.setProperty(`--c${n}`, colours[(n - 1) % colours.length])
    : el.style.removeProperty(`--c${n}`)));
  const paint = (song) => {
    const id = song?.coverArt || null;
    wanted = id;
    if (!id) { use([]); return; }
    const img = new Image();
    img.onload = () => {
      if (wanted !== id) return; // the song changed while this loaded
      const canvas = h('canvas', { width: 32, height: 32 });
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, 32, 32);
      use(palette(ctx.getImageData(0, 0, 32, 32).data));
    };
    img.onerror = () => { if (wanted === id) use([]); };
    img.src = coverUrl(id, 100);
  };
  return { el, paint };
}
