"use strict";

// Run against fresh local simulator processes only, with both front ends.
// No existing server, browser profile, image files or hardware are used.
const assert = require("node:assert/strict");
const {spawn} = require("node:child_process");
const {once} = require("node:events");
const {access} = require("node:fs/promises");
const {createServer} = require("node:net");
const {join} = require("node:path");
const {createInterface} = require("node:readline");
const {test} = require("node:test");
const {chromium} = require("playwright");

async function startPanel(t, entry) {
  const windows = process.platform === "win32";
  await access(join(__dirname, windows ? "panel_sim.exe" : "panel_engine"));
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const {port} = probe.address();
  probe.close();
  await once(probe, "close");
  const origin = "http://127.0.0.1:" + port;
  const server = spawn(process.env.PANEL_TEST_PYTHON || process.env.PYTHON || (windows ? "python" : "python3"),
    ["-B", "-X", "utf8", entry, "--port", String(port)],
    {cwd: __dirname, stdio: ["ignore", "pipe", "inherit"], windowsHide: true});
  t.after(() => server.kill());
  // If the port was taken between the probe and bind, never use that server.
  const lines = createInterface({input: server.stdout});
  for await (const line of lines) {
    if (line.includes(origin)) {
      assert.equal(line, "本地模拟操作台  " + origin + "/");
      return origin;
    }
  }
  throw Error("模拟服务未启动 " + entry);
}

async function png(page, blank = false) {
  const encoded = await page.evaluate(empty => {
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 80;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, 128, 80);
    if (!empty) {
      ctx.fillStyle = "#000";
      ctx.fillRect(20, 19, 88, 4);
      ctx.fillRect(24, 57, 80, 4);
    }
    return canvas.toDataURL().split(",")[1];
  }, blank);
  return {name: blank ? "空白.png" : "两笔.png", mimeType: "image/png", buffer: Buffer.from(encoded, "base64")};
}

async function preview(page, trigger) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/api/preview")),
    page.locator(trigger).click()
  ]);
  const result = await response.json();
  assert.ok(response.ok(), result.error);
  assert.deepEqual(result.paths.map(p => p.type), ["MOVEPATH"]);
  assert.ok(result.paths[0].ms > 0);
  return {payload: response.request().postDataJSON(), path: result.paths[0]};
}

// Hold the real C++ preview until the browser receives a changed frame. Keep
// polling the simulator so its control lease stays active throughout the test.
async function preflightWithUpdate(page, change) {
  const initial = await page.evaluate(() => structuredClone(state.sample));
  let inject = false;
  const onState = async route => {
    const response = await route.fetch();
    const data = await response.json();
    if (inject) {
      if (change === "target") data.sample.target_counts[1]++;
      else {
        data.sample.actual_counts[1]++;
        data.sample.q[1] -= 360 / 524288;
      }
    }
    await route.fulfill({response, json:data});
  };
  await page.route("**/api/state", onState);
  await page.route("**/api/preview", async route => {
    const response = await route.fetch();
    inject = true;
    await page.waitForFunction(({initial,change}) => {
      const s = sample();
      return change === "target"
        ? s.target_counts[1] === initial.target_counts[1]+1 && s.q[1] === initial.q[1]
        : s.target_counts[1] === initial.target_counts[1] && s.q[1] !== initial.q[1];
    }, {initial,change});
    await route.fulfill({response});
  }, {times:1});
  try {
    const reply = await preview(page, "#smartGenerate");
    await page.waitForFunction(() => el("smartStatus").classList.contains("error") || pageId==="flow");
    const error = await page.locator("#smartStatus.error").count() > 0;
    assert.equal(error, change==="target", "preflight during " + change + " change");
    return reply;
  } finally {
    await page.unroute("**/api/state", onState);
    await page.waitForFunction(s => sample()?.q[1] === s.q[1] &&
      sample()?.target_counts[1] === s.target_counts[1], initial);
  }
}

function verifyLifts(poses) {
  const high = poses[0][2];
  const low = high - 3;
  let lifts = 0, drops = 0, inkLength = 0;
  for (const [i, pose] of poses.entries()) {
    assert.equal(pose.length, 6);
    assert.ok(pose.every(Number.isFinite));
    assert.deepEqual(pose.slice(3), poses[0].slice(3));
    assert.ok([low, high].some(z => Math.abs(z - pose[2]) < 1e-6));
    if (i === 0) continue;
    if (poses[i - 1][2] === pose[2]) {
      if (Math.abs(pose[2] - low) < 1e-6) {
        assert.ok(Math.abs(pose[1] - poses[i - 1][1]) < 0.5);
        inkLength += Math.abs(pose[0] - poses[i - 1][0]);
      }
      continue;
    }
    assert.deepEqual(pose.slice(0, 2), poses[i - 1].slice(0, 2));
    if (pose[2] > poses[i - 1][2]) lifts++;
    else drops++;
  }
  assert.deepEqual({lifts, drops}, {lifts: 2, drops: 2});
  // 168 source pixels scaled by 21/80 mm per pixel, less the thinned end caps.
  assert.ok(inkLength > 38 && inkLength < 46, "Unexpected drawing length: " + inkLength);
  assert.equal(poses.at(-1)[2], high);
}

for (const entry of ["panel_server.py", "esturn/start.py"]) {
  test(entry + " · 智能绘画 · 上传、失效、独立工程、C++ 预览和模拟执行",
  {timeout: 60000}, async t => {
    const origin = await startPanel(t, entry);
    const executablePath = process.env.PANEL_TEST_BROWSER;
    const browser = await chromium.launch(executablePath ? {executablePath} : {channel: "chrome"});
    t.after(() => browser.close());
    const page = await browser.newPage({serviceWorkers: "block", viewport: {width: 1440, height: 960}});
    page.setDefaultTimeout(10000);
    const errors = [], commands = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/api/action") commands.push(req.postDataJSON().op);
      return route.continue();
    });
    await page.goto(origin);
    await page.locator("#phase.live").waitFor();
    assert.equal(await page.locator("#mode").innerText(), "本地模拟");
    // A pre-existing step must not be copied into the generated program.
    await page.waitForFunction(() => canEdit());
    if (entry === "esturn/start.py") await page.locator("#programTools").click();
    await page.locator("#addWait").click();
    const original = await page.evaluate(() => project);
    assert.deepEqual(original.steps.map(x => x.type), ["WAIT"]);
    await page.locator('[data-page="smart"]').click();
    const file = page.locator("#smartFile"), ready = page.locator("#smartGenerate:enabled");
    const lines = await png(page);
    const blank = await png(page, true);
    await file.setInputFiles(lines);
    await ready.waitFor();
    await file.setInputFiles(blank);
    await page.locator("#smartGenerate:disabled").waitFor();
    await page.locator("#smartStatus").filter({hasText: /空白|未找到|未提取|没有|未检测|未识别/}).waitFor();
    assert.ok(await page.locator("#smartGenerate").isDisabled());

    await file.setInputFiles(lines);
    await ready.waitFor();
    await page.locator("#smartWidth").fill("0");
    await page.locator("#smartGenerate:disabled").waitFor();
    for (const [name, value] of Object.entries({Width: 40, Height: 25, Margin: 2, Lift: 3, Speed: 30})) {
      await page.locator("#smart" + name).fill(String(value));
    }
    await page.locator("#smartOptimize").uncheck();
    await ready.waitFor();
    const travel = async () => parseFloat(await page.locator("#smartTravel").innerText());
    const before = await travel();
    await page.locator("#smartOptimize").check();
    await ready.waitFor();
    const after = await travel();
    assert.ok(after > 0 && after < before, "This fixture should shorten lifted travel");
    assert.match(await page.locator("#smartCount").innerText(), /^2\D*$/);
    const canvas = page.locator("#smartCanvas");
    await canvas.waitFor();
    const pixels = () => canvas.evaluate(c => c.toDataURL());
    const ink = await pixels();
    await page.locator('[data-view="image"]').click();
    assert.ok(await pixels() !== ink);
    await page.locator('[data-view="route"]').click();
    const routes = await pixels();
    assert.ok(routes !== ink);
    await page.locator("#smartStep").press("ArrowLeft");
    assert.equal(await page.locator("#smartStepText").innerText(), "1 / 2");
    assert.ok(await pixels() !== routes);
    await page.locator("#smartStep").press("ArrowRight");
    if (process.env.SMART_SCREENSHOT) {
      await page.screenshot({path: process.env.SMART_SCREENSHOT, fullPage: true});
    }

    // With the virtual sheet 2 m below the current pose, the inverse solver
    // must reject the plan before the new project appears.
    await page.locator("#smartLift").fill("2000");
    const [rejected] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/api/preview")),
      ready.click()
    ]);
    assert.equal(rejected.status(), 400);
    await page.locator("#smartStatus.error", {hasText: "预检失败"}).waitFor();
    assert.ok(await page.locator("#flow").isHidden());
    await page.locator("#smartLift").fill("3");
    await preflightWithUpdate(page, "target");
    assert.match(await page.locator("#smartStatus").innerText(), /规划起点/);
    assert.deepEqual(await page.evaluate(() => project), original);
    assert.ok(await page.locator("#flow").isHidden());
    const generated = await preflightWithUpdate(page, "feedback");
    await page.locator("#flow").waitFor();
    const projects = await page.evaluate(() => JSON.parse(localStorage.getItem("arm-studio.v12.simulate")).entries);
    assert.deepEqual(projects[0].data, original, "绘画不能覆盖原工程");
    assert.equal(projects.length, 2);
    const {payload, path} = await preview(page, "#preview");
    assert.equal(path.ms, generated.path.ms);
    assert.deepEqual(payload.steps.map(s => s.type), ["MOVEPATH"]);
    const route = payload.routes.find(r => r.id === payload.steps[0].route);
    assert.equal(payload.steps[0].speed, 30);
    assert.deepEqual(generated.payload.routes[0].poses, route.poses);
    verifyLifts(route.poses);
    await page.locator("#dlg canvas.plot").waitFor();
    await page.locator("#close").click();
    assert.deepEqual(commands, ["connect"], "生成与预览不应触发使能或运行");
    await page.locator("#power").click();
    await page.locator("#phase", {hasText: "空闲"}).waitFor();
    const [response] = await Promise.all([
      page.waitForResponse(async r => r.url().endsWith("/api/state") &&
        ["done", "stopped", "error"].includes((await r.json()).program.result), {timeout: 20000}),
      page.locator("#run").click()
    ]);
    const state = await response.json();
    assert.equal(state.mode, "simulate");
    assert.equal(state.program.result, "done", JSON.stringify(state.events));
    assert.equal(state.sample.outputs, 0);
    assert.deepEqual(state.sample.actual_counts, state.sample.target_counts);
    assert.ok(state.sample.completed > 0);
    for (let i = 0; i < 3; i++) {
      assert.ok(Math.abs(state.sample.xyz[i] - route.poses.at(-1)[i]) < 0.02);
      assert.ok(Math.abs(state.sample.xyz[i] - path.xyz.at(-1)[i]) < 1e-5);
    }
    assert.deepEqual(commands, ["connect", "enable", "run"]);
    t.diagnostic(`2 笔，空移 ${before} → ${after} mm，${route.poses.length} 个路点，${path.ms} ms，模拟执行完成`);
    await page.locator("#connect").click();
    await page.locator("#phase", {hasText: "未连接"}).waitFor();
    assert.deepEqual(errors, []);
  });
}

test("ESTURN · SEU 示例、过期预检、全景与示教平面、模拟回放", {timeout: 95000}, async t => {
  const origin = await startPanel(t, "esturn/start.py");
  const executablePath = process.env.PANEL_TEST_BROWSER;
  const browser = await chromium.launch(executablePath ? {executablePath} : {channel: "chrome"});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:1366, height:768}});
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.goto(origin + "/#smart");
    await page.waitForFunction(() => state.mode === "simulate" && state.owner && canEdit() && sample());
    assert.equal(await page.locator("html").getAttribute("data-dh-signs"), "1,1,-1,1,1,1");
    const ready = page.locator("#smartGenerate:enabled");
    await page.locator("#smartDemo").click();
    await ready.waitFor();
    assert.equal(await page.locator("#smartCount").innerText(), "5");
    await page.locator("#flip").click();
    await page.locator('[data-tool="smart"][aria-pressed="true"]').waitFor();

    // Hold a real preview response until the user changes the draft or switches tools.
    const original = await page.evaluate(() => project);
    async function stale(edit) {
      let release, fetched;
      const gate = new Promise(r => release = r);
      const captured = new Promise(r => fetched = r);
      await page.route("**/api/preview", async route => {
        const response = await route.fetch();
        fetched();
        await gate;
        await route.fulfill({response});
      }, {times:1});
      await ready.waitFor();
      await page.evaluate(() => { window.preflight = document.getElementById("smartGenerate").onclick(); });
      await captured;
      try { await edit(); } finally { release(); }
      await page.evaluate(() => window.preflight);
      assert.deepEqual(await page.evaluate(() => project), original);
    }
    await stale(() => page.locator("#smartSpeed").fill("35"));
    await stale(() => page.locator('[data-tool="drawing"]').click());
    await page.locator('[data-tool="smart"]').click();
    await page.locator("#smartSpeed").fill("25");
    await stale(() => page.locator("#override").press("ArrowLeft"));
    await page.locator("#smartStatus.error", {hasText: "速度倍率已变化"}).waitFor();
    await page.locator("#override").press("End");

    // Derive a small tilted sheet from the current pose. Edit its centre like
    // the point table does and make sure the new geometry replaces the old one.
    await page.evaluate(() => {
      const center = poseNow();
      center[2] -= 5;
      project.points = [["origin",0,0,0],["right",40,0,0],["top",0,40,4]].map(([id,x,y,z]) =>
        ({id, name:id, pose:[center[0]+x,center[1]+y,center[2]+z,...center.slice(3)]}));
      library();
    });
    await page.locator("#smartPlane").selectOption("three");
    for (const [field,id] of [["Center","origin"],["Right","right"],["Up","top"]])
      await page.locator("#smart"+field).selectOption(id);
    await ready.waitFor();
    await page.evaluate(() => {
      for (const p of project.points) p.pose[0] += 2;
      library();
    });
    const {payload} = await preview(page, "#smartGenerate");
    const center = payload.points[0].pose;
    const actual = await page.evaluate(() => sample().pose);
    assert.equal(center[0],actual[0]+2);
    assert.equal(payload.points.length,3);
    const heights = payload.routes[0].poses.map(p => {
      assert.deepEqual(p.slice(3),center.slice(3));
      return (p[2]-center[2]-0.1*(p[1]-center[1]))/Math.hypot(1,0.1);
    });
    assert.ok(heights.some(h => Math.abs(h)<1e-6));
    assert.ok(heights.every(h => Math.min(Math.abs(h),Math.abs(h-5))<1e-6));
    await page.locator('[data-tool="flow"][aria-pressed="true"]').waitFor();

    await page.locator('[data-tool="smart"]').click();
    await page.locator("#smartPlane").selectOption("virtual");
    const {payload:program,path} = await preview(page, "#smartGenerate");
    await page.locator('[data-tool="flow"][aria-pressed="true"]').waitFor();
    const poses = program.routes[0].poses;
    const demo = require("./模拟示例-SEU智能绘画.json");
    assert.deepEqual(demo.steps.map(x => x.type), ["MOVEPATH"]);
    const archived = await page.evaluate(data => request("preview", {...validate(data),override:1},35000),demo);
    assert.equal(archived.paths.length,1);
    assert.ok(archived.paths[0].ms>0);
    assert.equal(demo.routes[0].poses.length,64);
    assert.deepEqual(poses[0],actual);
    assert.deepEqual(demo.routes[0].poses[0],actual);
    assert.ok(poses.length > 30);
    assert.ok(await page.evaluate(() => !sample().enabled && sample().outputs===0));
    await page.locator("#power").click();
    await page.waitForFunction(() => canMove());
    await page.locator("#run").click();
    await page.waitForFunction(() => sample()?.phase === "moving" || state.program.result === "error");
    assert.equal(await page.evaluate(() => sample().duration), path.ms);
    await page.waitForFunction(() => ["done","error","stopped"].includes(state.program.result), null,
      {timeout:2*path.ms+10000});
    const end = await page.evaluate(() => ({sample:sample(),result:state.program.result}));
    assert.equal(end.result,"done");
    assert.deepEqual(end.sample.actual_counts,end.sample.target_counts);
    assert.equal(end.sample.outputs,0);
    for (let i=0; i<3; i++) assert.ok(Math.abs(end.sample.xyz[i]-path.xyz.at(-1)[i]) < 1e-5);
    assert.deepEqual(errors,[]);
    t.diagnostic("SEU " + poses.length + " 路点，预览与模拟执行 " + path.ms +
      " ms，随附工程预览 " + archived.paths[0].ms + " ms");
  } finally {
    await page.evaluate(() => state.mode==="simulate" && state.owner && act("disconnect")).catch(()=>{});
  }
});
