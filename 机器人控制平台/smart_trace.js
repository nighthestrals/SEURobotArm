"use strict";

// Raster -> pixel-centre polylines. The same implementation runs in a worker and in Node.
(() => {
  function grayscale({width, height, data}, invert) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
        width < 1 || height < 1 || !data || data.length !== width * height * 4) {
      throw new Error("图片尺寸或 RGBA 像素数据无效。");
    }
    const gray = new Uint8Array(width * height);
    const histogram = new Uint32Array(256);
    for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
      const value = (77 * data[j] + 150 * data[j + 1] + 29 * data[j + 2] + 128) >> 8;
      // Composite onto white *after* inversion so transparent margins never become ink.
      gray[i] = 255 - Math.round((invert ? value : 255 - value) * data[j + 3] / 255);
      histogram[gray[i]]++;
    }
    return {gray, histogram};
  }

  // Otsu split. Use the middle of an empty gap so a two-colour image gives a
  // useful slider position. The variance ratio measures how bimodal the image is.
  function splitLevels(histogram, count) {
    let sum = 0, squares = 0;
    for (let i = 0; i < 256; i++) {
      sum += histogram[i] * i;
      squares += histogram[i] * i * i;
    }
    let best = 0, threshold = 127, leftCount = 0, leftSum = 0;
    for (let i = 0; i < 255; i++) {
      if (!histogram[i]) continue;
      leftCount += histogram[i];
      leftSum += i * histogram[i];
      if (leftCount === count) break;
      const score = (leftCount * sum - count * leftSum) ** 2 / (leftCount * (count - leftCount));
      if (score > best) {
        best = score;
        let next = i + 1;
        while (!histogram[next]) next++;
        threshold = (i + next) >> 1;
      }
    }
    return {threshold, separation: best ? best / (count * squares - sum * sum) : 0};
  }

  // A filled silhouette needs an outline. Thinning a solid disk would leave a dot.
  function looksLikeInk(gray, width, height, split) {
    if (split.separation < 0.82) return false;
    let area = 0, perimeter = 0;
    for (let i = 0; i < gray.length; i++) {
      if (gray[i] > split.threshold) continue;
      area++;
      perimeter += 4;
      if (i % width && gray[i - 1] <= split.threshold) perimeter -= 2;
      if (i >= width && gray[i - width] <= split.threshold) perimeter -= 2;
    }
    const lineWidth = 2 * area / perimeter;
    return area < 0.55 * gray.length && lineWidth <= Math.max(7, 0.13 * Math.min(width, height));
  }

  function blur(gray, w, h) {
    // Separable 5-tap binomial kernel, replicating border pixels.
    const horizontal = new Float32Array(gray.length), smooth = new Float32Array(gray.length);
    for (let y = 0; y < h; y++) {
      const start = y * w, end = start + w - 1;
      for (let i = start; i <= end; i++) {
        horizontal[i] = (gray[Math.max(start, i - 2)] + gray[Math.min(end, i + 2)] +
          4 * (gray[Math.max(start, i - 1)] + gray[Math.min(end, i + 1)]) + 6 * gray[i]) / 16;
      }
    }
    for (let y = 0; y < h; y++) {
      const a = w * Math.max(0, y - 2), b = w * Math.max(0, y - 1);
      const c = w * Math.min(h - 1, y + 1), d = w * Math.min(h - 1, y + 2);
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        smooth[i] = (horizontal[a + x] + horizontal[d + x] +
          4 * (horizontal[b + x] + horizontal[c + x]) + 6 * horizontal[i]) / 16;
      }
    }
    return smooth;
  }

  function edgeThreshold(gray, w, h, histogram, peakCount) {
    // The median absolute mixed difference estimates fine-grain noise while
    // rejecting smooth lighting gradients. Keep noisy texture out of hysteresis.
    const highPass = new Uint32Array(511);
    for (let y = 1; y < h; y++) {
      for (let i = y * w + 1; i < (y + 1) * w; i++) {
        highPass[Math.abs(gray[i] - gray[i - 1] - gray[i - w] + gray[i - w - 1])]++;
      }
    }
    let count = (w - 1) * (h - 1) / 2, noise = 0;
    while (count > highPass[noise]) count -= highPass[noise++];
    let remaining = peakCount * 0.05, p95 = peakCount ? 255 : 0;
    while (remaining > histogram[p95]) remaining -= histogram[p95--];
    return Math.min(255, Math.round(Math.max(14, 1.7 * noise, 0.7 * p95)));
  }

  function edgeMask(gray, w, h, mask, threshold, offsets) {
    const g = blur(gray, w, h);
    const magnitude = new Float32Array(g.length);
    const dx = new Float32Array(g.length), dy = new Float32Array(g.length);
    for (let y = 1; y < h - 1; y++) {
      for (let i = y * w + 1; i < (y + 1) * w - 1; i++) {
        const a = g[i + w + 1] - g[i - w - 1], b = g[i - w + 1] - g[i + w - 1];
        dx[i] = a + b + 2 * (g[i + 1] - g[i - 1]);
        dy[i] = a - b + 2 * (g[i + w] - g[i - w]);
        magnitude[i] = Math.sqrt(dx[i] ** 2 + dy[i] ** 2) * 0.4;
      }
    }

    // Suppress non-maxima along the gradient, interpolating between neighbours.
    const peaks = new Uint8Array(mask.length), histogram = new Uint32Array(256);
    let peakCount = 0;
    for (let i = 0; i < g.length; i++) {
      const m = magnitude[i];
      if (!m) continue;
      const ax = Math.abs(dx[i]), ay = Math.abs(dy[i]);
      const step = ax >= ay ? 1 : w;
      const cross = (ax >= ay ? w : 1) * (dx[i] * dy[i] < 0 ? -1 : 1);
      const t = Math.min(ax, ay) / Math.max(ax, ay);
      const ahead = magnitude[i + step] * (1 - t) + magnitude[i + step + cross] * t;
      const behind = magnitude[i - step] * (1 - t) + magnitude[i - step - cross] * t;
      if (m <= ahead || m < behind) continue;
      const level = Math.min(255, Math.round(m));
      peaks[i + 2 * Math.floor(i / w) + w + 3] = level;
      if (level >= 6) {
        histogram[level]++;
        peakCount++;
      }
    }
    threshold ??= edgeThreshold(gray, w, h, histogram, peakCount);

    // Hysteresis keeps faint continuations of strong edges without tracing every speck.
    const queue = new Int32Array(g.length);
    let tail = 0;
    for (let i = 0; i < peaks.length; i++) {
      if (peaks[i] && peaks[i] >= threshold) {
        mask[i] = 1;
        queue[tail++] = i;
      }
    }
    const low = Math.max(1, threshold * 0.4);
    for (let head = 0; head < tail; head++) {
      for (const delta of offsets) {
        const i = queue[head] + delta;
        if (!mask[i] && peaks[i] >= low) {
          mask[i] = 1;
          queue[tail++] = i;
        }
      }
    }
    return threshold;
  }

  // Neighbours are numbered clockwise starting at north. Precompute both
  // Guo-Hall thinning passes and pair the straightest continuations at each junction.
  const remove = [new Uint8Array(256), new Uint8Array(256)];
  const partner = new Int8Array(256 * 8).fill(-1);
  for (let bits = 0; bits < 256; bits++) {
    const [n, ne, e, se, s, sw, w, nw] = Array.from({length: 8}, (_, i) => (bits >> i) & 1);
    const components = (!n && (ne || e)) + (!e && (se || s)) + (!s && (sw || w)) + (!w && (nw || n));
    const degree = Math.min((nw | n) + (ne | e) + (se | s) + (sw | w),
                            (n | ne) + (e | se) + (s | sw) + (w | nw));
    if (components === 1 && degree >= 2 && degree <= 3) {
      remove[0][bits] = !(w && (s || sw || !nw));
      remove[1][bits] = !(e && (n || ne || !se));
    }
    let free = bits;
    for (let span = 4; span > 0; span--) {
      for (let d = 0; d < 8; d++) {
        const e = (d + span) & 7;
        if (!(free & (1 << d)) || !(free & (1 << e))) continue;
        partner[bits * 8 + d] = e;
        partner[bits * 8 + e] = d;
        free &= ~((1 << d) | (1 << e));
      }
    }
  }

  function neighbours(mask, i, s) {
    return mask[i - s] | mask[i - s + 1] << 1 | mask[i + 1] << 2 | mask[i + s + 1] << 3 |
      mask[i + s] << 4 | mask[i + s - 1] << 5 | mask[i - 1] << 6 | mask[i - s - 1] << 7;
  }

  function thin(mask, s) {
    // Only the boundary can be removed. A newly exposed neighbour joins the next pass.
    const boundary = new Int32Array(mask.length), deleted = new Int32Array(mask.length);
    const queued = new Uint8Array(mask.length);
    let size = 0;
    function add(i) {
      if (mask[i] && !queued[i]) {
        boundary[size++] = i;
        queued[i] = 1;
      }
    }
    for (let i = s + 1; i < mask.length - s - 1; i++) {
      if (mask[i] && !(mask[i + 1] && mask[i - 1] && mask[i + s] && mask[i - s])) add(i);
    }
    let changed;
    do {
      changed = false;
      for (const rule of remove) {
        let keep = 0, n = 0;
        for (let j = 0; j < size; j++) {
          const i = boundary[j];
          if (rule[neighbours(mask, i, s)]) deleted[n++] = i;
          else boundary[keep++] = i;
        }
        size = keep;
        if (n) changed = true;
        for (let j = 0; j < n; j++) {
          const i = deleted[j];
          mask[i] = 0;
          add(i - 1); add(i + 1); add(i - s); add(i + s);
        }
      }
    } while (changed);
  }

  function polylines(mask, s, offsets, minLength) {
    const links = new Uint8Array(mask.length), pending = new Uint8Array(mask.length);
    const strokes = [];
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      const bits = neighbours(mask, i, s);
      // Reject diagonal shortcuts through the inside of a 90-degree corner.
      const axial = bits & 0x55;
      links[i] = pending[i] = bits & ~(axial << 1 | axial >> 1 | axial << 7);
    }
    function walk(i, d) {
      const chain = [i];
      let length = 0;
      while (d >= 0 && (pending[i] & (1 << d))) {
        pending[i] &= ~(1 << d);
        length += d & 1 ? Math.SQRT2 : 1;
        i += offsets[d];
        const incoming = d ^ 4;
        pending[i] &= ~(1 << incoming);
        const next = partner[links[i] * 8 + incoming];
        if (next !== d) chain.push(i); // collapse collinear runs losslessly
        d = next;
      }
      if (chain[chain.length - 1] !== i) chain.push(i);
      if (length >= minLength) strokes.push(chain.map(k => [k % s - 1, Math.floor(k / s) - 1]));
    }
    // Open ends first, then cycles. Each undirected edge is consumed exactly once.
    for (const closed of [false, true]) {
      for (let i = 0; i < pending.length; i++) {
        if (!pending[i]) continue;
        for (let d = 0; d < 8; d++) {
          if (pending[i] & (1 << d) && (closed || partner[links[i] * 8 + d] < 0)) walk(i, d);
        }
      }
    }
    return strokes;
  }

  function trace(image, options = {}) {
    const {width: w, height: h} = image;
    const {minLength = 6, invert = false} = options;
    let {mode = "auto", threshold = null} = options;
    if (!["auto", "ink", "edge"].includes(mode)) throw new Error("未知提线模式。");
    if (threshold != null && !(Number.isFinite(threshold) && threshold >= 0 && threshold <= 255)) {
      throw new Error("提线阈值应在 0 到 255 之间。");
    }
    if (!Number.isFinite(minLength) || minLength < 0) throw new Error("最短笔画长度必须为非负数。");
    const {gray, histogram} = grayscale(image, invert);
    const split = splitLevels(histogram, gray.length);
    if (mode === "auto") mode = !split.separation || looksLikeInk(gray, w, h, split) ? "ink" : "edge";
    if (!split.separation) return {strokes: [], mode, threshold: threshold ?? split.threshold};
    const s = w + 2, mask = new Uint8Array(s * (h + 2));
    const offsets = [-s, 1 - s, 1, 1 + s, s, s - 1, -1, -1 - s];
    if (mode === "ink") {
      threshold ??= split.threshold;
      let count = 0;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (gray[y * w + x] <= threshold) {
            mask[(y + 1) * s + x + 1] = 1;
            count++;
          }
        }
      }
      if (!count || count === gray.length) return {strokes: [], mode, threshold};
    } else {
      threshold = edgeMask(gray, w, h, mask, threshold, offsets);
    }
    thin(mask, s);
    return {strokes: polylines(mask, s, offsets, minLength), mode, threshold};
  }

  const api = {trace};
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.SmartTrace = api;
})();
