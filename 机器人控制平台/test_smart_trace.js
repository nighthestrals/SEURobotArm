"use strict";

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {trace} = require("./smart_trace");

function raster(width, height, pixel) {
  const data = new Uint8ClampedArray(4 * width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = pixel(x, y);
      data.set(Array.isArray(p) ? p : [p, p, p, 255], 4 * (y * width + x));
    }
  }
  return {width, height, data};
}

test("empty, transparent and solid images never create a page outline", () => {
  for (const color of [0, 128, 255, [0, 0, 0, 0]]) {
    const image = raster(31, 15, () => color);
    for (const mode of ["auto", "ink", "edge"]) {
      assert.deepEqual(trace(image, {mode, minLength: 0, threshold: 0}).strokes, []);
    }
  }
});

test("auto thins two broad bars into separate centred strokes without touching the input", () => {
  const image = raster(128, 80, (x, y) =>
    x >= 24 && x < 104 && (y >= 20 && y < 24 || y >= 60 && y < 64) ? 0 : 255);
  const before = image.data.slice();
  const {mode, threshold, strokes} = trace(image);
  assert.equal(mode, "ink");
  assert.equal(threshold, 127);
  assert.equal(strokes.length, 2);
  for (const [i, line] of strokes.entries()) {
    assert.equal(line.length, 2);
    assert.ok(line[1][0] - line[0][0] > 72);
    assert.ok(line.every(([, y]) => Math.abs(y - 21.5 - i * 40) <= 0.5));
  }
  assert.deepEqual(image.data, before);
});

test("alpha is composited onto white after optionally inverting light ink", () => {
  const dark = raster(27, 9, (x, y) => y === 4 ? [0, 0, 0, 128] : [0, 0, 0, 0]);
  const light = raster(27, 9, (x, y) => y === 4 ? [255, 255, 255, 128] : [0, 0, 0, 0]);
  assert.deepEqual(trace(dark).strokes, [[[0, 4], [26, 4]]]);
  assert.deepEqual(trace(light, {invert: true}), trace(dark));
  assert.deepEqual(trace(light).strokes, []);
  assert.deepEqual(trace(dark, {mode: "ink", threshold: 126}).strokes, []);
  assert.deepEqual(trace(dark, {mode: "ink", threshold: 127}).strokes, trace(dark).strokes);
});

test("two-pixel-wide diagonals remain connected through thinning", () => {
  const image = raster(61, 61, (x, y) => x === y || x === y + 1 ? 0 : 255);
  const {strokes} = trace(image, {mode: "ink"});
  assert.equal(strokes.length, 1);
  const line = strokes[0];
  assert.ok(line.every(([x, y]) => x - y === 0 || x - y === 1));
  assert.ok(line[0][0] <= 1 && line[line.length - 1][0] >= 59);
});

test("a cross produces two continuous strokes with no retracing or corner shortcuts", () => {
  const image = raster(53, 37, (x, y) => x === 26 || y === 18 ? 0 : 255);
  assert.deepEqual(trace(image, {minLength: 0}).strokes, [
    [[26, 0], [26, 36]], [[0, 18], [52, 18]]
  ]);
});

test("minimum length removes a short branch and isolated noise but preserves the main line", () => {
  const image = raster(52, 30, (x, y) => y === 15 || x === 18 && y >= 12 && y < 15 ||
    y === 5 && x > 6 && x < 10 || x === 30 && y === 3 ? 0 : 255);
  assert.equal(trace(image, {mode: "ink", minLength: 1}).strokes.length, 3);
  assert.deepEqual(trace(image, {mode: "ink", minLength: 4}).strokes, [[[0, 15], [51, 15]]]);
});

test("thin rings and solid disks produce closed loops via different auto modes", () => {
  for (const expected of ["ink", "edge"]) {
    const image = raster(112, 86, (x, y) => {
      const r = Math.hypot(x - 56, y - 43);
      return (expected === "edge" ? r < 30 : Math.abs(r - 30) < 2) ? 0 : 255;
    });
    const {strokes, mode} = trace(image);
    assert.equal(mode, expected);
    assert.equal(strokes.length, 1);
    const loop = strokes[0];
    assert.deepEqual(loop[0], loop[loop.length - 1]);
    assert.ok(loop.length > 12);
    assert.ok(loop.every(([x, y]) => Math.abs(Math.hypot(x - 56, y - 43) - 30) < 2));
  }
});

test("photo edge sensitivity accepts a literal zero and rejects weak edges at high thresholds", () => {
  const image = raster(48, 48, x => x < 24 ? 100 : 170);
  const result = trace(image, {mode: "edge", threshold: 0});
  assert.equal(result.threshold, 0);
  assert.equal(result.strokes.length, 1);
  assert.ok(result.strokes[0].every(([x]) => x === 23 || x === 24));
  assert.deepEqual(trace(image, {mode: "edge", threshold: 128}).strokes, []);
});

test("adaptive edge threshold suppresses grain around a high-contrast object", () => {
  let seed = 130;
  const image = raster(320, 200, (x, y) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const base = x > 80 && x < 240 && y > 40 && y < 160 ? 40 : 160;
    return base + 60 * seed / (2 ** 32);
  });
  const {mode, strokes} = trace(image);
  assert.equal(mode, "edge");
  assert.equal(strokes.length, 1);
  const xs = strokes[0].map(([x]) => x), ys = strokes[0].map(([, y]) => y);
  assert.ok(Math.max(...xs) - Math.min(...xs) >= 157);
  assert.ok(Math.max(...ys) - Math.min(...ys) >= 117);
});

test("the worker global and CommonJS API give identical results", () => {
  const context = {};
  const js = require("node:fs").readFileSync(require.resolve("./smart_trace"), "utf8");
  require("node:vm").runInNewContext(js, context);
  const image = raster(32, 26, (x, y) => x === 15 || y === 15 ? 0 : 255);
  assert.deepEqual(JSON.parse(JSON.stringify(context.SmartTrace.trace(image))), trace(image));
});

test("reject malformed pixels and invalid controls", () => {
  const image = raster(17, 13, () => 255);
  assert.throws(() => trace({...image, height: 1}), /RGBA/);
  assert.throws(() => trace(image, {mode: "unknown"}), /模式/);
  for (const threshold of [NaN, -1, 256, "0"]) assert.throws(() => trace(image, {threshold}), /阈值/);
  assert.throws(() => trace(image, {minLength: -1}), /长度/);
});
