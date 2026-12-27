"use strict";

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {xyPlane, threePointPlane, mapPoint, simplifyStroke, buildRoute} = require("./drawing");

const center = [100, 200, 300, 11, 22, 33];

function assertVector(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) < 1e-12);
  }
}

test("the XY canvas uses the center pose and inverts browser Y", () => {
  const plane = xyPlane(center);
  assert.deepEqual(mapPoint([0.5, 0.5], plane, 120, 80), [100, 200, 300]);
  assert.deepEqual(mapPoint([0, 0], plane, 120, 80), [40, 240, 300]);
  assert.deepEqual(mapPoint([1, 1], plane, 120, 80), [160, 160, 300]);
  assert.deepEqual(plane.angles, center.slice(3));
  assert.throws(() => xyPlane([100, 200, 300]), /中心位姿/);
});

test("three points set an orthonormal drawing plane and lift in the positive normal", () => {
  const right = [100, 220, 300, 0, 0, 0];
  const up = [100, 210, 315, 0, 0, 0];
  const plane = threePointPlane(center, right, up);
  assertVector(plane.x, [0, 1, 0]);
  assertVector(plane.y, [0, 0, 1]);
  assertVector(plane.normal, [1, 0, 0]);
  assert.deepEqual(mapPoint([1, 0], plane, 18, 12), [100, 209, 306]);

  const route = buildRoute([[[1, 0]]], plane, {width: 18, height: 12, lift: 5});
  assert.deepEqual(route.poses, [
    [105, 200, 300, 11, 22, 33],
    [105, 209, 306, 11, 22, 33],
    [100, 209, 306, 11, 22, 33],
    [105, 209, 306, 11, 22, 33]
  ]);
  const reversed = threePointPlane(center, up, right);
  assertVector(reversed.normal, [-1, 0, 0]);
});

test("missing, identical and near-collinear direction points are rejected", () => {
  const right = [100, 220, 300, 0, 0, 0];
  assert.throws(() => threePointPlane(center, right, null), /三个示教点/);
  assert.throws(() => threePointPlane(center, center, right), /位置不同/);
  assert.throws(() => threePointPlane(center, right, [100, 300, 300.001, 0, 0, 0]), /形成一个平面/);
});

test("the first approach and inter-stroke transfers stay lifted", () => {
  const route = buildRoute([
    [[0, 0.5], [0.5, 0.5]],
    [[1, 0.5], [1, 0]],
    [[1, 0]]
  ], xyPlane(center), {width: 40, height: 20, lift: 5});
  assert.deepEqual(route.poses, [
    [100, 200, 305, 11, 22, 33],
    [80, 200, 305, 11, 22, 33],
    [80, 200, 300, 11, 22, 33],
    [100, 200, 300, 11, 22, 33],
    [100, 200, 305, 11, 22, 33],
    [120, 200, 305, 11, 22, 33],
    [120, 200, 300, 11, 22, 33],
    [120, 210, 300, 11, 22, 33],
    [120, 210, 305, 11, 22, 33],
    [120, 210, 300, 11, 22, 33],
    [120, 210, 305, 11, 22, 33]
  ]);
  assert.equal(route.distance, 100);
  assert.deepEqual(JSON.parse(JSON.stringify(route)), route);
});

test("empty strokes and duplicate waypoints add no motion", () => {
  const plane = xyPlane(center);
  const settings = {width: 40, height: 20, lift: 5};
  assert.deepEqual(buildRoute([[]], plane, settings), {poses: [], distance: 0});
  const route = buildRoute([[], [[0.5, 0.5], [0.5, 0.5]], []], plane, settings);
  assert.deepEqual(route.poses.map(pose => pose[2]), [305, 300, 305]);
  assert.equal(route.distance, 10);
});

test("simplification uses physical tolerance and preserves endpoints and corners", () => {
  const straight = [[0, 0.5], [0.5, 0.51], [1, 0.5]];
  assert.deepEqual(simplifyStroke(straight, 200, 20, 0.5), [straight[0], straight[2]]);
  assert.deepEqual(simplifyStroke(straight, 20, 200, 0.5), straight);
  assert.deepEqual(simplifyStroke(straight, 200, 20, 0), straight);

  const corner = [[0, 0], [0.2, 0], [0.5, 0], [0.5, 0.2], [0.5, 0.5]];
  assert.deepEqual(simplifyStroke(corner, 80, 50, 0.5), [corner[0], corner[2], corner[4]]);
});

test("waypoint cap applies to the generated route including pen lifts", () => {
  const path = Array.from({length: 19997}, (_, i) => [i % 2, 0]);
  const plane = xyPlane(center);
  const settings = {width: 40, height: 20, lift: 5};
  assert.equal(buildRoute([path], plane, settings).poses.length, 20000);
  path.push([1, 0]);
  assert.throws(() => buildRoute([path], plane, settings), /20,000/);
});

for (const moduleName of ["./drawing", "./esturn/drawing"]) {
  const {smoothStroke, exampleStrokes} = require(moduleName);
  test(moduleName + " blends in mm without cutting sharp corners or moving endpoints", () => {
    const bend = [[0,0], [.5,0], [1,.5]];
    assert.deepEqual(smoothStroke(bend,100,50,0), bend);
    const blend = smoothStroke(bend,100,50,3);
    assert.equal(blend.length,7);
    assertVector(blend[0],bend[0]);
    assertVector(blend.at(-1),bend.at(-1));
    assertVector(blend[1],[.47,0]);
    assert.ok(blend[3][1]>0);
    const corner = [[0,0],[1,0],[1,0],[1,1],[0,1]];
    assert.deepEqual(smoothStroke(corner,100,50,3),corner);
    assert.deepEqual(smoothStroke([[.5,.5]],100,50,3),[[.5,.5]]);
    assertVector(smoothStroke(bend,4,2,3)[1],[.375,0]);
  });
  test(moduleName + " handwriting lifts after every stroke and the curve closes", () => {
    const strokes = exampleStrokes("words").map(s=>smoothStroke(s,160,100,3));
    assert.equal(strokes.length,8);
    const {poses} = buildRoute(strokes,xyPlane(center),{width:160,height:100,lift:15});
    assert.equal(poses.filter((p,i)=>i && p[2]===315 && poses[i-1][2]===300).length,8);
    assert.equal(poses.at(-1)[2],315);
    const [curve] = exampleStrokes("curve");
    assertVector(curve[0],curve.at(-1));
  });
}

test("离线汉字按笔顺分行居中，缺字或超量不生成残缺路线", () => {
  const {lettering}=require("./artwork");
  const {characters}=require("./hanzi.json");
  assert.equal(Object.keys(characters).length,9574);
  const strokes=lettering("东南\n大学",characters,160,100);
  assert.equal(strokes.length,25);
  for(const [x,y] of strokes.flat())assert.ok(x>=0&&x<=1&&y>=0&&y<=1);
  assert.ok(strokes[0][0][1]<.5 && strokes.at(-1)[0][1]>.5);
  const [first]=lettering("一",characters,100,100);
  assert.ok(first[0][0]<first.at(-1)[0]);
  assert.throws(()=>lettering("东A",characters,100,100),/不支持/);
  assert.throws(()=>lettering("东".repeat(33),characters,100,100),/32/);
  assert.throws(()=>lettering(" ",characters,100,100),/输入汉字/);
});
