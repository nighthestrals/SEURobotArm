"use strict";

// Pure geometry shared by the browser worker and the offline tests.
(() => {
  const last = line => line[line.length - 1];
  const equal = (a, b) => a[0] === b[0] && a[1] === b[1];
  const squared = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
  const distance = (a, b) => Math.sqrt(squared(a, b));

  // Iterative Douglas-Peucker. For a loop, force the opposite point and the
  // widest point of each non-collinear half so coarse settings cannot erase it.
  function simplify(line, tolerance) {
    if (!tolerance || line.length < 3) return line;
    const end = line.length - 1;
    const closed = equal(line[0], line[end]);
    const keep = new Uint8Array(line.length);
    keep[0] = keep[end] = 1;
    const stack = [[0, end, 0]];
    while (stack.length) {
      const [lo, hi, depth] = stack.pop();
      const a = line[lo], b = line[hi];
      const dx = b[0] - a[0], dy = b[1] - a[1], length2 = dx * dx + dy * dy;
      let max = closed && depth < 2 ? 0 : tolerance * tolerance;
      let split = -1;
      for (let i = lo + 1; i < hi; i++) {
        const x = line[i][0] - a[0], y = line[i][1] - a[1];
        const t = length2 ? Math.max(0, Math.min(1, (x * dx + y * dy) / length2)) : 0;
        const d = (x - t * dx) ** 2 + (y - t * dy) ** 2;
        if (d > max) { max = d; split = i; }
      }
      if (split < 0) continue;
      // Bound work on adversarial zigzags. Both children still get checked.
      if (depth >= 24) split = (lo + hi) >>> 1;
      keep[split] = 1;
      stack.push([lo, split, depth + 1], [split, hi, depth + 1]);
    }
    return line.filter((_, i) => keep[i]);
  }

  // Index the two ends of each stroke in a k-d tree. Removing a stroke
  // retires both ends, and empty subtrees can be skipped on subsequent lookups.
  function nearestOrder(lines, pen) {
    const ends = lines.map(line => [{point: line[0]}, {point: last(line)}]);
    const used = new Uint8Array(lines.length);
    ends.forEach((pair, id) => pair.forEach((node, side) => Object.assign(node, {id, side})));
    function build(nodes, axis, parent) {
      if (!nodes.length) return null;
      nodes.sort((a, b) => a.point[axis] - b.point[axis]);
      const i = nodes.length >>> 1, node = nodes[i];
      node.parent = parent;
      node.count = nodes.length;
      node.left = build(nodes.slice(0, i), 1 - axis, node);
      node.right = build(nodes.slice(i + 1), 1 - axis, node);
      return node;
    }
    const root = build(ends.flat(), 0, null);
    let best, minimum;
    function search(node, axis) {
      if (!node?.count) return;
      if (!used[node.id]) {
        const d = squared(node.point, pen);
        if (d < minimum) { minimum = d; best = node; }
      }
      const delta = pen[axis] - node.point[axis];
      search(delta < 0 ? node.left : node.right, 1 - axis);
      if (delta * delta < minimum) search(delta < 0 ? node.right : node.left, 1 - axis);
    }
    const order = [];
    while (order.length < lines.length) {
      minimum = Infinity;
      search(root, 0);
      used[best.id] = 1;
      order.push(lines[best.id]);
      pen = ends[best.id][1 - best.side].point;
      for (let node of ends[best.id]) {
        while (node) { node.count--; node = node.parent; }
      }
    }
    return order;
  }

  // For a given order, dynamic programming finds the best combination of
  // directions, including the trip from the lifted center to the first stroke.
  function orient(lines, center) {
    const parent = new Uint8Array(2 * lines.length);
    let forward = 0, reverse = 0, prev = [center];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      function cost(start, side) {
        const a = forward + distance(last(prev), start);
        const b = reverse + distance(prev[0], start);
        parent[2 * i + side] = b < a ? 1 : 0;
        return Math.min(a, b);
      }
      const a = cost(line[0], 0), b = cost(last(line), 1);
      forward = a;
      reverse = b;
      prev = line;
    }
    const result = lines.slice();
    let side = reverse < forward ? 1 : 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (side) result[i] = lines[i].slice().reverse();
      side = parent[2 * i + side];
    }
    return {lines: result, travel: Math.min(forward, reverse)};
  }

  function plan(strokes, options = {}) {
    const {imageWidth, imageHeight, width, height, margin = 0, tolerance = 0, optimize = true} = options;
    if (![imageWidth, imageHeight].every(v => Number.isSafeInteger(v) && v > 0)) {
      throw new Error("图片尺寸无效。");
    }
    if (![width, height].every(v => Number.isFinite(v) && v > 0)) throw new Error("绘图宽高应为正数。");
    if (!Number.isFinite(margin) || margin < 0 || 2 * margin >= Math.min(width, height)) {
      throw new Error("边距应为非负数，且小于画布短边的一半。");
    }
    if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error("简化容差应为非负数。");
    if (!Array.isArray(strokes)) throw new Error("笔画数据无效。");
    // Integer indices denote pixel centers. Preserve the full image bounds,
    // including white space, while fitting the shorter available scale.
    const scale = Math.min((width - 2 * margin) / imageWidth, (height - 2 * margin) / imageHeight);
    if (!(scale > 0)) throw new Error("画布可用区域过小。");
    const center = [(imageWidth - 1) / 2, (imageHeight - 1) / 2];
    let draw = 0, travel = 0, pen = center, pointCount = 0;
    const lines = [];
    for (const stroke of strokes) {
      if (!Array.isArray(stroke)) throw new Error("笔画格式无效。");
      const unique = [];
      for (const p of stroke) {
        if (!Array.isArray(p) || p.length !== 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) ||
            p[0] < 0 || p[1] < 0 || p[0] > imageWidth - 1 || p[1] > imageHeight - 1) {
          throw new Error("笔画坐标无效或超出图片范围。");
        }
        if (!unique.length || !equal(p, last(unique))) unique.push(p);
      }
      if (!unique.length) continue;
      const line = simplify(unique, tolerance / scale);
      pointCount += line.length;
      travel += distance(pen, line[0]);
      pen = last(line);
      for (let i = 1; i < line.length; i++) draw += distance(line[i - 1], line[i]);
      lines.push(line);
    }
    let best = {lines, travel};
    if (optimize && lines.length) {
      // Nearest-neighbor can be worse than the input. Always keep the best route.
      for (const order of [lines, nearestOrder(lines, center)]) {
        const candidate = orient(order, center);
        if (candidate.travel < best.travel) best = candidate;
      }
    }
    const drawLength = draw * scale, travelBefore = travel * scale, travelAfter = best.travel * scale;
    if (!Number.isFinite(drawLength + travelBefore)) throw new Error("路线过长，请减小画布尺寸。");
    return {
      strokes: best.lines.map(line => line.map(([x, y]) => [
        0.5 + (x - center[0]) * scale / width,
        0.5 + (y - center[1]) * scale / height
      ])),
      drawLength, travelBefore, travelAfter, pointCount
    };
  }

  if (typeof module === "object" && module.exports) module.exports = {plan};
  else globalThis.SmartPath = {plan};
})();
