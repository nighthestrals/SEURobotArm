"use strict";

const assert = require("node:assert/strict");
const {readFile} = require("node:fs/promises");
const {join} = require("node:path");
const {setTimeout: delay} = require("node:timers/promises");
const {after, before, test} = require("node:test");
const {chromium} = require("playwright");

const origin = "https://robot-panel.test";
const commandEpoch = 17;
const readyId = 801;
const timeout = 2500;
const files = {
  "text/html; charset=utf-8": ["index.html"],
  "text/css; charset=utf-8": [
    "panel.css", "drawing.css", "editor.css", "smart.css", "studio.css", "gyh.css", "workspace.css", "drive.css"
  ],
  "text/javascript; charset=utf-8": [
    "robot_view.js", "svgpath.js", "artwork.js", "drawing.js", "smart.js", "editor.js", "projects.js", "manual.js", "panel.js",
    "gyh-lines.js", "gyh.js", "studio.js", "points.js", "preview.js", "workspace.js"
  ],
  "image/svg+xml": ["citrus.svg"],
  "image/png": ["gyh.png"]
};
const assets = new Map();
let browser;

before(async () => {
  for (const [contentType, names] of Object.entries(files)) {
    for (const name of names) {
      const body = await readFile(join(__dirname, name)).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return readFile(join(__dirname, "..", name));
      });
      assets.set(name === "index.html" ? "/" : "/" + name, {body, contentType});
    }
  }
  const executablePath = process.env.PANEL_TEST_BROWSER;
  browser = await chromium.launch({
    ...(executablePath ? {executablePath} : {channel: "chrome"}),
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"]
  });
});
after(async () => browser?.close());

async function panel(t, {layout, owner = true, stage = "off", running = false}) {
  const context = await browser.newContext({serviceWorkers: "block"});
  const actions = [];
  const errors = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  const enabled = stage === "enabled";
  const state = {
    mode: "hardware", owner, connected: true, fresh: true, age_ms: 3,
    command_epoch: commandEpoch, events: [],
    program: running ? {active: true, line: 1, type: "MOVEJ"} : null,
    sample: {
      enabled, phase: running ? "moving" : enabled ? "idle" : "disabled",
      pose: Array(6).fill(0), q: Array(6).fill(0),
      drive: {stage, ready_id: stage === "ready" ? readyId : 0}
    }
  };

  // Mock the panel and controller before opening a page. Unknown requests are blocked.
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (request.method() === "GET") {
      if (url.pathname === "/api/state") return route.fulfill({json: state});
      const asset = assets.get(url.pathname);
      if (asset) return route.fulfill(asset);
    }
    if (url.pathname === "/api/action" && request.method() === "POST") {
      const action = request.postDataJSON();
      actions.push(action);
      if (action.op === "confirm_enable") {
        state.sample.drive.stage = "switching";
        state.sample.phase = "enabling";
      } else if (action.op === "stop") {
        state.program = null;
        state.sample.phase = enabled ? "idle" : "disabled";
      }
      return route.fulfill({json: {ok: true}});
    }
    return route.abort();
  });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(origin);
  if (layout === "全景") await page.locator("#flip").click();
  assert.equal(await page.locator("html").evaluate(root => root.classList.contains("allIn")), layout === "全景");

  const waitText = (selector, text) => page.locator(selector, {hasText: text}).waitFor({timeout});
  await waitText("#connect", owner ? "断开" : "只读");
  const waitAction = op => page.waitForRequest(request =>
    request.url() === origin + "/api/action" && request.method() === "POST" &&
    request.postDataJSON().op === op, {timeout});
  const press = async (selector, key = "Space") => {
    await page.locator(selector).focus();
    assert.equal(await page.locator(":focus").getAttribute("id"), selector.slice(1));
    await page.keyboard.press(key);
  };
  return {page, state, actions, waitText, waitAction, press};
}

test("工件快捷键与数字 I/O 提示使用同一对物理端口", async t => {
  const p = await panel(t, {layout:"标准"});
  Object.assign(p.state.sample, {io_ready:true, outputs:0});
  assert.equal(await p.page.locator("#workpiecePair").textContent(), "DO8 / DO9");
  assert.deepEqual(await p.page.locator("#quickPorts b").allTextContents(),
    ["DO8 · 吸工件", "DO9 · 放工件", "DO4 · 吸气", "DO5 · 放气"]);
  for (const button of await p.page.locator("#quickPorts button").all())
    await Promise.all([p.waitAction("out"), button.click({timeout})]);
  assert.deepEqual(p.actions.map(action=>action.port), [8,9,4,5]);
});

for (const layout of ["标准", "全景"]) {
  test(layout + " · Space 在停止按钮只发送停止指令", async t => {
    const p = await panel(t, {layout, stage: "enabled", running: true});
    await p.waitText("#runstate", "第 1 行 MOVEJ · 执行中");
    await Promise.all([p.waitAction("stop"), p.press("#stop")]);
    await p.waitText("#phase", "空闲");
    assert.deepEqual(p.actions, [{op: "stop", command_epoch: commandEpoch}]);
  });

  test(layout + " · Space 取消正在等待的使能并停止续期", async t => {
    const p = await panel(t, {layout, stage: "ready"});
    await Promise.all([p.waitAction("keep_enable"), p.page.locator("#confirmEnable").click()]);
    await p.waitText("#confirmEnable", "取消使能");
    await Promise.all([p.waitAction("enable"), p.press("#confirmEnable")]);
    await delay(350);
    const [confirm, ...remaining] = p.actions;
    const cancel = remaining.pop();
    assert.ok(confirm.token);
    assert.deepEqual(confirm, {op: "confirm_enable", ready_id: readyId, token: confirm.token, command_epoch: commandEpoch});
    assert.ok(remaining.length > 0);
    for (const keep of remaining) {
      assert.deepEqual(keep, {op: "keep_enable", token: confirm.token, command_epoch: commandEpoch});
    }
    assert.deepEqual(cancel, {op: "enable", on: false, command_epoch: commandEpoch});
  });

  test(layout + " · Space 不能发起复位或确认使能", async t => {
    const p = await panel(t, {layout});
    await p.waitText("#power", "复位并准备");
    await p.press("#power");
    assert.equal(await p.page.locator("#dlg").isVisible(), false);
    p.state.sample.drive = {stage: "ready", ready_id: readyId};
    await p.waitText("#confirmEnable", "确认使能");
    await p.press("#confirmEnable");
    await delay(200);
    assert.deepEqual(p.actions, []);
  });
}

test("全景 · 键盘点动仅在点动卡片内生效", async t => {
  const p = await panel(t, {layout: "全景", stage: "enabled"});
  await p.page.locator("#keyboard").check();
  await p.page.locator("#run:enabled").waitFor({timeout});
  await p.press("#run", "d");
  await delay(200);
  assert.deepEqual(p.actions, []);

  await Promise.all([p.waitAction("run"), p.press("#keyboard", "d")]);
  assert.equal(p.actions.length, 1);
  const [{op, steps}] = p.actions;
  assert.equal(op, "run");
  assert.equal(steps.length, 1);
  assert.equal(steps[0].type, "JOG");
  assert.deepEqual(steps[0].delta, [1, 0, 0, 0, 0, 0]);
});

test("只读面板的 Space 不发送控制指令", async t => {
  const p = await panel(t, {layout: "全景", owner: false, stage: "ready"});
  await p.waitText("#confirmEnable", "确认使能");
  for (const id of ["stop", "power", "confirmEnable"]) {
    assert.equal(await p.page.locator("#" + id).isDisabled(), true);
    await p.page.locator("#" + id).focus();
    await p.page.keyboard.press("Space");
  }
  await delay(200);
  assert.deepEqual(p.actions, []);
});
