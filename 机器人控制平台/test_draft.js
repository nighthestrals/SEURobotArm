// End-to-end drawing checks against fresh loopback simulator processes only.
"use strict";
const assert = require("node:assert/strict");
const {spawn} = require("node:child_process");
const {once} = require("node:events");
const net = require("node:net");
const {createInterface} = require("node:readline");
const {test} = require("node:test");
const {chromium} = require("playwright");

async function simulator(entry, t) {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
  const child = spawn(python, ["-B", "-X", "utf8", entry, "--port", String(port)],
    {cwd: __dirname, windowsHide: true, stdio: ["ignore", "pipe", "inherit"]});
  t.after(() => child.kill());
  const url = "http://127.0.0.1:" + port + "/";
  for await (const line of createInterface({input: child.stdout})) {
    if (line.includes("本地模拟") && line.includes(url)) return url;
  }
  throw Error("模拟服务未能启动");
}

async function preview(page) {
  const before = await page.evaluate(() => project);
  const [response] = await Promise.all([
    page.waitForResponse("**/api/preview"), page.locator(".draw-preview").click()
  ]);
  const draft = response.request().postDataJSON();
  assert.equal(draft.routes.length, 1);
  assert.equal(draft.steps.length, 1);
  assert.equal(draft.steps[0].type, "MOVEPATH");
  assert.equal(draft.steps[0].route, draft.routes[0].id);
  const plan = await response.json();
  assert.ok(response.ok(), plan.error);
  assert.equal(plan.paths.length, 1);
  assert.ok(plan.paths[0].ms > 0);
  await page.locator("#dlg[open] #content canvas").waitFor();
  assert.equal(await page.locator("#dialogTitle").textContent(), "轨迹预览");
  assert.deepEqual(await page.evaluate(() => project), before, "试算不得修改工程");
  await page.locator("#close").click();
  return {plan, poses: draft.routes[0].poses, speed: draft.steps[0].speed};
}

// Gate only the preview response. Await the editor's own promise to check the
// negative result deterministically, even when no dialog or error should appear.
async function stalePreviews(page, plan) {
  await page.evaluate(() => {
    const preview = editor.preview;
    editor.preview = (...args) => window.draftDone = preview(...args);
  });
  async function stale(label, edit, {fail = false, replaced = false} = {}) {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route("**/api/preview", async route => {
      await gate;
      await route.fulfill(fail ? {status: 400, json: {error: "旧草稿试算失败"}} : {json: plan});
    }, {times: 1});
    await Promise.all([page.waitForRequest("**/api/preview"), page.locator(".draw-preview").click()]);
    const first = await page.evaluateHandle(() => ({done: window.draftDone}));
    try { await edit(); } finally { release(); }
    await first.evaluate(request => request.done);
    await first.dispose();
    assert.equal(await page.locator("#dlg").evaluate(d => d.open), false, label);
    assert.doesNotMatch(await page.locator("#toast").textContent(), /旧草稿试算失败/, label);
    if (await page.locator("#pathInfo").count()) {
      assert.equal(await page.locator("#pathInfo").isEnabled(), replaced, label);
      assert.equal(await page.locator("#playPath").isEnabled(), replaced, label);
      assert.doesNotMatch(await page.locator("#pathInfo").textContent(), /规划中|规划失败/, label);
    }
  }
  // Let a newer request finish and close its dialog before the older one arrives.
  await stale("再次试算", () => preview(page), {replaced: true});
  await stale("清空画布", () => page.locator(".draw-clear").click());
  await page.locator(".draw-undo").click();
  await stale("修改尺寸", () => page.locator(".draw-field-width").fill("12"));
  await stale("速度改后恢复", async () => {
    await page.locator(".draw-field-speed").fill("10");
    await page.locator(".draw-field-speed").fill("25");
  }, {fail: true});
  await stale("切换平面", () => page.locator(".draw-field-mode").selectOption("point"));
  await page.locator(".draw-field-mode").selectOption("current");
  await stale("重读位姿", () => page.locator(".draw-read-current").click(), {fail: true});
  await stale("切换平滑", () => page.locator(".draw-field-trim").selectOption("1"));
  await stale("替换笔画", () => page.locator(".draw-curve").click());
  await stale("撤销笔画", () => page.locator(".draw-undo").click(), {fail: true});
  await stale("修改倍率", () => page.locator("#override").press("ArrowLeft"));
  await stale("新笔画尚未抬笔", async () => {
    await page.locator(".draw-canvas").hover();
    await page.mouse.down();
  });
  await page.mouse.up();
}

for (const entry of ["panel_server.py", "esturn/start.py"]) {
  test(entry + " · 汉字、SVG、草稿试算失效及保存插入", {timeout: 60000}, async t => {
    const url = await simulator(entry, t);
    const browser = await chromium.launch(process.env.PANEL_TEST_BROWSER ?
      {executablePath: process.env.PANEL_TEST_BROWSER} : {channel: "chrome"});
    const page = await browser.newPage({viewport: {width: 1680, height: 1050}});
    const errors = [], actions = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(8000);
    await page.route("**/api/action", route => {
      const {op} = route.request().postDataJSON();
      actions.push(op);
      return ["connect", "disconnect"].includes(op) ? route.continue() : route.abort();
    });
    try {
      await page.goto(url);
      await page.waitForFunction(() => state.mode === "simulate" && state.owner && sample() && canEdit());
      await page.evaluate(() => changePage("drawing"));
      await page.waitForFunction(() => drawingReady);
      const fill = (name, value) => page.locator(".draw-field-" + name).fill(String(value));
      await fill("width", 0.4);
      await fill("height", 0.3);
      await fill("lift", 0.005);
      await fill("tolerance", 0);
      await page.locator(".draw-text").fill("大");
      await page.locator(".draw-write").click();
      await page.locator(".draw-stroke-count", {hasText: /^3$/}).waitFor();
      assert.ok(await page.locator(".draw-preview").isEnabled());
      assert.equal(await page.locator(".draw-status.draw-error").count(), 0);
      await fill("lift", 0);
      assert.ok(await page.locator(".draw-preview").isDisabled());
      await fill("lift", 1);
      await fill("width", 10);
      await fill("height", 8);
      await fill("name", "大");
      const word = await preview(page);
      assert.equal(word.speed, 25);
      await page.locator(".draw-save").click();
      const saved = await page.evaluate(() => project);
      assert.equal(saved.routes.length, 1);
      assert.equal(saved.routes[0].name, "大");
      assert.deepEqual(saved.routes[0].poses, word.poses);
      assert.deepEqual(saved.steps, []);

      await stalePreviews(page, word.plan);
      assert.deepEqual(await page.evaluate(() => project), saved);
      await page.locator(".draw-file").setInputFiles({
        name: "笔画.svg", mimeType: "image/svg+xml",
        buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0Q5 8 10 0M0 6H10"/></svg>')
      });
      await page.locator(".draw-stroke-count", {hasText: /^2$/}).waitFor();
      await fill("name", "SVG 曲线");
      await fill("speed", 13);
      const svg = await preview(page);
      assert.equal(svg.speed, 13);
      assert.ok(svg.poses.length > 9, "曲线应细分为多个路点");
      await page.locator(".draw-append").click();
      const {routes, steps} = await page.evaluate(() => project);
      assert.equal(routes.length, 2);
      assert.deepEqual(routes[0], saved.routes[0]);
      assert.equal(routes[1].name, "SVG 曲线");
      assert.deepEqual(routes[1].poses, svg.poses);
      assert.equal(steps.length, 1);
      assert.equal(steps[0].type, "MOVEPATH");
      assert.equal(steps[0].route, routes[1].id);
      assert.equal(steps[0].speed, svg.speed);
      assert.deepEqual(actions, ["connect"]);
      assert.deepEqual(errors, []);
    } finally {
      await page.evaluate(() => state.mode === "simulate" && state.owner && act("disconnect")).catch(() => {});
      await browser.close();
    }
  });
}

// Use a fresh server and fresh page, with no mocked HTTP calls. Exercise a
// complete saved MovePath and compare actual simulator feedback with preview.
for (const [entry, text] of [["panel_server.py", false], ["esturn/start.py", true]]) {
  test(entry+" · "+(text?"东南大学":"SVG")+" · 模拟回放至终点", {timeout: 90000}, async t => {
    const url = await simulator(entry,t);
    const browser = await chromium.launch(process.env.PANEL_TEST_BROWSER ?
      {executablePath:process.env.PANEL_TEST_BROWSER} : {channel:"chrome"});
    const page = await browser.newPage({viewport:{width:1680,height:1050}});
    page.setDefaultTimeout(8000);
    try {
      await page.goto(url);
      await page.waitForFunction(()=>state.mode==="simulate" && state.owner && sample() && canEdit());
      await page.locator("#power").click();
      await page.waitForFunction(()=>canMove());
      await page.evaluate(()=>changePage("drawing"));
      await page.waitForFunction(()=>drawingReady);
      for (const [key, value] of Object.entries({width:80,height:50,lift:5,speed:60})) {
        await page.locator(".draw-field-"+key).fill(String(value));
      }
      if (text) {
        await page.locator(".draw-text").fill("东南大学");
        await page.locator(".draw-write").click();
        await page.locator(".draw-stroke-count",{hasText:/^25$/}).waitFor();
      } else {
        await page.locator(".draw-file").setInputFiles({name:"stroke.svg",mimeType:"image/svg+xml",
          buffer:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0Q50 100 100 0M10 40H90"/></svg>')});
        await page.locator(".draw-stroke-count",{hasText:/^2$/}).waitFor();
      }
      const {plan,poses}=await preview(page);
      await page.locator(".draw-append").click();
      const path=plan.paths[0], endpoint=path.xyz.at(-1);
      assert.ok(poses.length>(text?80:10));
      await page.evaluate(()=>run(project.steps));
      await page.waitForFunction(()=>sample()?.phase==="moving" || state.program.result==="error");
      assert.equal(await page.evaluate(()=>sample().duration),path.ms);
      await page.waitForFunction(()=>["done","error","stopped"].includes(state.program.result),
        null,{timeout:path.ms*2+10000});
      const end=await page.evaluate(()=>({sample:sample(),result:state.program.result}));
      assert.equal(end.result,"done");
      assert.deepEqual(end.sample.actual_counts,end.sample.target_counts);
      assert.equal(end.sample.outputs,0);
      for(let j=0;j<3;j++){
        assert.ok(Math.abs(end.sample.xyz[j]-endpoint[j])<1e-5);
        assert.ok(Math.abs(end.sample.xyz[j]-poses.at(-1)[j])<0.02);
      }
      t.diagnostic(poses.length+" waypoints, "+path.ms+" ms");
    } finally {
      await page.evaluate(()=>state.mode==="simulate" && state.owner && act("disconnect")).catch(()=>{});
      await browser.close();
    }
  });
}
