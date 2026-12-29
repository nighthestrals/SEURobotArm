"use strict";

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {plan} = require("./smart_path");
const {xyPlane, buildRoute} = require("./drawing");

const base = {imageWidth: 101, imageHeight: 101, width: 101, height: 101};
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, a + " != " + b);

test("fits the full image including whitespace, preserves aspect, margins and screen Y", () => {
  const options = {imageWidth: 10, imageHeight: 5, width: 100, height: 80, margin: 10, optimize: false};
  const line = [[0, 0], [9, 0], [9, 4]];
  const result = plan([line], options);
  const mm = result.strokes[0].map(([x, y]) => [Math.round(x * 100), Math.round(y * 80)]);
  assert.deepEqual(mm, [[14, 24], [86, 24], [86, 56]]);
  near(result.drawLength, 104);
  near(result.travelBefore, Math.hypot(36, 16));
  assert.equal(result.travelBefore, result.travelAfter);
  assert.deepEqual(plan([[[0, 0]]], options).strokes[0][0], result.strokes[0][0]);
  const vertical = plan([[[0, 0], [0, 4]]], {...options, imageWidth: 1});
  assert.equal(vertical.strokes[0][0][0], 0.5);
  near(vertical.drawLength, 48);
});

test("uses mm for simplification, retaining endpoints even at a large tolerance", () => {
  const stroke = [[0, 20], [50, 21], [100, 20]];
  const small = plan([stroke], {...base, tolerance: 1.1});
  const large = plan([stroke], {...base, width: 202, height: 202, tolerance: 1.1});
  assert.equal(small.pointCount, 2);
  assert.equal(large.pointCount, 3);
  near(small.drawLength, 100);
  assert.deepEqual(small.strokes[0], [large.strokes[0][0], large.strokes[0][2]]);
});

test("a closed outline survives even a tolerance larger than its diameter", () => {
  const square = [[5, 5], [10, 5], [10, 10], [5, 10], [5, 5]];
  const result = plan([square], {...base, tolerance: 100});
  assert.equal(result.pointCount, 5);
  assert.deepEqual(result.strokes[0][0], result.strokes[0][4]);
  near(result.drawLength, 20);
});

test("empty strokes are ignored and repeated consecutive pixels do not duplicate a dot", () => {
  assert.deepEqual(plan([[]], base), {strokes: [], pointCount: 0, drawLength: 0, travelBefore: 0, travelAfter: 0});
  assert.deepEqual(plan([[[50, 50], [50, 50]]], base).strokes, [[[0.5, 0.5]]]);
});

test("reordering and reversing save travel without editing the input or joining strokes", () => {
  const lines = [[[0, 50], [2, 50]], [[90, 50], [94, 50]], [[4, 50], [3, 50]], [[95, 50], [97, 50]]];
  const raw = JSON.stringify(lines);
  const original = plan(lines, {...base, optimize: false});
  const result = plan(lines, base);
  assert.equal(JSON.stringify(lines), raw);
  assert.equal(result.strokes.length, lines.length);
  assert.equal(result.pointCount, 8);
  assert.equal(result.drawLength, original.drawLength);
  assert.equal(result.travelBefore, original.travelAfter);
  assert.ok(result.travelAfter < result.travelBefore / 2);
  const geometry = strokes => strokes.map(line => line.map(p => p.join(",")).sort().join("|")).sort();
  assert.deepEqual(geometry(original.strokes), geometry(result.strokes));
  const lift = 6;
  const route = buildRoute(result.strokes, xyPlane([50, 20, 30, 45, 60, 90]), {...base, lift});
  near(route.distance, result.drawLength + result.travelAfter + 2 * lift * lines.length);
});

test("the best direction considers the next stroke as well as the initial approach", () => {
  const result = plan([[[49, 50], [55, 50]], [[0, 50], [1, 50]]], base);
  // Approach 55 first, finish at 49, then cross to 1 instead of crossing from 55.
  near(result.travelBefore, 56);
  near(result.travelAfter, 53);
  near(result.strokes[0][0][0], 55.5 / 101);
  near(result.strokes[1][0][0], 1.5 / 101);
});

test("thousands of strokes, coincident endpoints and zigzags remain bounded and deterministic", () => {
  const grid = Array.from({length: 4000}, (_, i) =>
    [[i % 100, i * 17 % 100], [i % 100 + 1, i * 17 % 100]]);
  const result = plan(grid, base);
  assert.equal(result.pointCount, 8000);
  assert.equal(result.strokes.length, 4000);
  near(result.drawLength, 4000);
  assert.ok(result.travelAfter <= result.travelBefore);
  assert.deepEqual(plan(grid, base), result);
  const zigzag = Array.from({length: 10000}, (_, i) => [i, i % 2]);
  const wide = plan([zigzag], {...base, imageWidth: 10000, width: 10000, tolerance: 0.2});
  assert.equal(wide.pointCount, 10000);
});

test("invalid geometry is rejected before conversion to motion", () => {
  for (const options of [{width: Infinity}, {height: 0}, {imageWidth: 1.1}, {imageHeight: -1},
    {margin: -1}, {margin: 50.5}, {tolerance: -1}, {tolerance: NaN}]) {
    assert.throws(() => plan([], {...base, ...options}));
  }
  for (const point of [[-1, 0], [50, 101], [1], [NaN, 0], [0, Infinity]]) {
    assert.throws(() => plan([[point]], base), /坐标/);
  }
});
