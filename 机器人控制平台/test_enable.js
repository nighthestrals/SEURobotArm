"use strict";

const assert = require("node:assert/strict");
const {readFile} = require("node:fs/promises");
const {join} = require("node:path");
const {performance} = require("node:perf_hooks");
const {setTimeout: delay} = require("node:timers/promises");
const {after, before, test} = require("node:test");
const {chromium} = require("playwright");

const origin = "https://robot-panel.test";
const readyId = 801;
const commandEpoch = 17;
const files = {
  "text/html; charset=utf-8": ["index.html"],
  "text/css; charset=utf-8": ["panel.css", "drawing.css", "editor.css", "smart.css"],
  "text/javascript; charset=utf-8": [
    "robot_view.js", "svgpath.js", "artwork.js", "drawing.js", "smart.js", "editor.js", "projects.js", "manual.js", "panel.js"
  ]
};
const stages = {
  off: "未使能",
  ready: "六轴已就绪",
  switching: "正在上电",
  enabling: "正在使能",
  enabled: "已使能"
};
let browser;
const assets = new Map();

before(async () => {
  for (const [contentType, names] of Object.entries(files)) {
    for (const name of names) {
      assets.set(name === "index.html" ? "/" : "/" + name, {
        body: await readFile(join(__dirname, name)),
        contentType
      });
    }
  }
  const executablePath = process.env.PANEL_TEST_BROWSER;
  browser = await chromium.launch({
    ...(executablePath ? {executablePath} : {channel: "chrome"}),
    args: ["--host-resolver-rules=MAP * ~NOTFOUND"]
  });
});
after(async () => browser?.close());

async function panel(t, {owner = true, holdFirstConfirm = false} = {}) {
  const context = await browser.newContext({serviceWorkers: "block"});
  const page = await context.newPage();
  const actions = [];
  const errors = [];
  const state = {
    mode: "hardware", owner, connected: true, closing: false, fresh: true,
    command_epoch: commandEpoch, age_ms: 3, events: [],
    sample: {
      enabled: false, phase: "disabled", pose: Array(6).fill(0), q: Array(6).fill(0),
      drive: {stage: "ready", ready_id: readyId}
    }
  };
  function stage(value, id = ["off", "enabled"].includes(value) ? 0 : state.sample.drive.ready_id) {
    state.sample.drive = {stage: value, ready_id: id};
    state.sample.enabled = value === "enabled";
    state.sample.phase = state.sample.enabled ? "idle" :
      ["switching", "enabling"].includes(value) ? "enabling" : "disabled";
  }

  let releaseConfirm;
  const firstConfirm = new Promise(resolve => { releaseConfirm = resolve; });
  t.after(async () => {
    releaseConfirm();
    await context.close();
    assert.deepEqual(errors, []);
  });
  page.on("pageerror", error => errors.push(error.message));
  // Every request is fulfilled from local fixtures or aborted. No server is started.
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/state" && request.method() === "GET") {
      return route.fulfill({json: state});
    }
    if (url.pathname === "/api/action" && request.method() === "POST") {
      const body = request.postDataJSON();
      actions.push({body, start: performance.now()});
      if (body.op === "stop" || (body.op === "enable" && body.on === false)) {
        state.command_epoch++;
        stage("off");
      }
      if (holdFirstConfirm && actions.length === 1 && body.op === "confirm_enable") {
        await firstConfirm;
      }
      return route.fulfill({json: {ok: true}});
    }
    const asset = request.method() === "GET" && assets.get(url.pathname);
    return asset ? route.fulfill(asset) : route.abort();
  });
  await page.goto(origin);

  const button = page.locator("#confirmEnable");
  const bodies = () => actions.map(action => action.body);
  async function waitActions(op, count = 1) {
    const expires = Date.now() + 1800;
    while (true) {
      const matching = actions.filter(action => action.body.op === op);
      if (matching.length >= count) return matching;
      assert.ok(Date.now() < expires, "Missing " + op + " in " + JSON.stringify(bodies()));
      await delay(10);
    }
  }
  function waitStage(value) {
    return page.locator("#servoStage", {hasText: new RegExp("^" + stages[value] + "$")})
      .waitFor({timeout: 1800});
  }
  function waitButton(label) {
    return page.locator("#confirmEnable:visible:enabled", {hasText: new RegExp("^" + label + "$")})
      .waitFor({timeout: 1800});
  }
  async function assertQuiet() {
    const before = bodies();
    await delay(300);
    assert.deepEqual(bodies(), before);
  }

  await waitStage("ready");
  if (owner) await waitButton("确认使能");
  return {
    page, button, state, stage, waitStage, waitButton, waitActions, assertQuiet, bodies, releaseConfirm
  };
}

test("智能绘画 · 实机模式使用示教平面，不提供模拟纸面或发送动作", async t => {
  const p = await panel(t);
  await p.page.locator('nav [data-page="smart"]').click();
  assert.equal(await p.page.locator("#smartPlane").inputValue(), "point");
  const virtual = p.page.locator('#smartPlane option[value="virtual"]');
  assert.ok(await virtual.evaluate(option => option.disabled && option.matches(":disabled")));
  assert.ok(await p.page.locator("#smartRead").isHidden());
  await p.page.locator("#smartPlane").selectOption("three");
  assert.ok(await p.page.locator("#smartDirections").isVisible());
  assert.ok(await p.page.locator("#smartGenerate").isDisabled());
  assert.deepEqual(p.bodies(), []);
});

test("工件快捷键按物理 DO8/DO9 控制，气路仍为 DO4/DO5", async t => {
  const p = await panel(t);
  Object.assign(p.state.sample, {io_ready:true, outputs:1 << 8});
  assert.deepEqual(await p.page.locator("#quickPorts b").allTextContents(),
    ["DO8 · 吸工件", "DO9 · 放工件", "DO4 · 吸气", "DO5 · 放气"]);
  const buttons = p.page.locator("#quickPorts button");
  await buttons.nth(0).click({timeout:3000});
  await p.waitActions("out");
  await buttons.nth(1).click({timeout:3000});
  await p.waitActions("out", 2);
  assert.deepEqual(p.bodies().map(({op,port,on})=>[op,port,on]), [["out",8,false],["out",9,true]]);
});

function assertConfirmation(command, id = readyId, epoch = commandEpoch) {
  assert.equal(typeof command.token, "string");
  assert.ok(command.token.length > 0);
  assert.deepEqual(command, {op: "confirm_enable", ready_id: id, token: command.token, command_epoch: epoch});
}

function heartbeat(command) {
  return {op: "keep_enable", token: command.token, command_epoch: command.command_epoch};
}

function disable(epoch = commandEpoch) {
  return {op: "enable", on: false, command_epoch: epoch};
}

test("单击后松开仍续期，阶段切换和退使能共用同一按钮", async t => {
  const p = await panel(t);
  assert.equal(await p.button.innerText(), "确认使能");
  await p.button.click();
  const [{body: command}] = await p.waitActions("confirm_enable");
  assertConfirmation(command);

  for (const stage of ["switching", "enabling"]) {
    p.stage(stage);
    await p.waitStage(stage);
    assert.equal(await p.button.innerText(), "取消使能");
    assert.equal(await p.button.isEnabled(), true);
  }

  const keeps = await p.waitActions("keep_enable", 3);
  for (const keep of keeps) assert.deepEqual(keep.body, heartbeat(command));
  for (let i = 1; i < keeps.length; i++) {
    const interval = keeps[i].start - keeps[i - 1].start;
    assert.ok(interval >= 70 && interval <= 250, "Expected a 100 ms heartbeat, got " + interval + " ms");
  }

  p.stage("enabled");
  await p.waitButton("退使能");
  assert.equal(await p.button.innerText(), "退使能");
  await p.assertQuiet();
  const beforeDisable = p.bodies();
  assert.deepEqual(beforeDisable, [command, ...beforeDisable.slice(1).map(() => heartbeat(command))]);
  assert.ok(beforeDisable.length >= 4);
  await p.button.click();
  await p.waitStage("off");
  await p.assertQuiet();
  assert.deepEqual(p.bodies(), [...beforeDisable, disable()]);
});

test("确认尚未收到 HTTP 回执时可取消，旧回执不会恢复旧会话", async t => {
  const p = await panel(t, {holdFirstConfirm: true});
  await p.button.click();
  const [{body: first}] = await p.waitActions("confirm_enable");
  assertConfirmation(first);
  assert.equal(await p.button.innerText(), "取消使能");
  assert.equal(await p.button.isEnabled(), true);
  await p.button.click();
  await p.waitStage("off");
  assert.deepEqual(p.bodies(), [first, disable()]);

  p.stage("ready", readyId + 1);
  await p.waitButton("确认使能");
  await p.button.click();
  const [, {body: second}] = await p.waitActions("confirm_enable", 2);
  assertConfirmation(second, readyId + 1, commandEpoch + 1);
  assert.notEqual(second.token, first.token);
  const previousResponse = p.page.waitForResponse(response => {
    if (new URL(response.url()).pathname !== "/api/action") return false;
    const body = response.request().postDataJSON();
    return body.op === "confirm_enable" && body.token === first.token;
  }, {timeout: 1800});
  p.releaseConfirm();
  await previousResponse;
  await p.waitActions("keep_enable", 3);
  p.stage("enabling");
  await p.waitStage("enabling");
  assert.equal(await p.button.innerText(), "取消使能");
  await p.button.click();
  await p.waitStage("off");
  await p.assertQuiet();

  const keeps = p.bodies().slice(3, -1);
  assert.ok(keeps.length >= 3);
  assert.deepEqual(p.bodies(), [first, disable(), second, ...keeps.map(() => heartbeat(second)),
    disable(commandEpoch + 1)]);
});

for (const interrupt of ["blur", "stop"]) {
  test("使能等待期间停止续期并取消 · " + interrupt, async t => {
    const p = await panel(t);
    await p.button.click();
    const [{body: command}] = await p.waitActions("confirm_enable");
    p.stage("switching");
    await p.waitStage("switching");
    await p.waitActions("keep_enable");
    if (interrupt === "blur") {
      await p.page.evaluate(() => window.dispatchEvent(new Event("blur")));
    } else {
      await p.page.locator("#stop").click();
    }
    await p.waitStage("off");
    await p.assertQuiet();
    const keeps = p.bodies().slice(1, -1);
    assert.ok(keeps.length >= 1);
    assert.deepEqual(p.bodies(), [
      command, ...keeps.map(() => heartbeat(command)),
      interrupt === "blur" ? disable() : {op: "stop", command_epoch: commandEpoch}
    ]);
  });
}

test("普通停止等待回执时，已使能的伺服仍可退使能", async t => {
  const p = await panel(t);
  p.state.stopping = true;
  p.stage("enabled");
  await p.waitStage("enabled");
  assert.equal(await p.button.innerText(), "退使能");
  assert.equal(await p.button.isEnabled(), true);
  await p.button.click();
  await p.waitStage("off");
  assert.deepEqual(p.bodies(), [disable()]);
});

test("检查通信时可取消连接，不能确认使能或操作输出", async t => {
  const p = await panel(t);
  Object.assign(p.state, {linking: true, sample: null, fresh: false});
  const cancel = p.page.getByRole("button", {name: "取消连接", exact: true});
  await cancel.waitFor({timeout: 1800});
  assert.equal(await p.page.locator("#phase").innerText(), "检查通信");
  assert.equal(await p.page.locator("#power").isDisabled(), true);
  assert.equal(await p.button.isVisible(), false);
  assert.equal(await p.page.locator("#clear").isDisabled(), true);
  await cancel.click();
  await p.waitActions("disconnect");
  assert.deepEqual(p.bodies(), [{op: "disconnect", command_epoch: commandEpoch}]);
});

test("只读页面无法确认、取消或退使能", async t => {
  const p = await panel(t, {owner: false});
  assert.equal(await p.page.locator("#connect").innerText(), "只读");
  for (const stage of ["ready", "switching", "enabling", "enabled"]) {
    p.stage(stage);
    await p.waitStage(stage);
    if (await p.button.isVisible()) assert.equal(await p.button.isEnabled(), false);
    await p.button.evaluate(button => button.click());
  }
  await p.assertQuiet();
  assert.deepEqual(p.bodies(), []);
});

test("SVG 几何导入保留子路径、圆弧、分组变换和闭合，不发送运动", async t => {
  const {page,bodies}=await panel(t);
  const result=await page.evaluate(()=>{
    const svg=body=>Artwork.svg('<svg xmlns="http://www.w3.org/2000/svg">'+body+'</svg>',100,100);
    const lines=svg('<path d="M0 0L10 0m0 10h-10"/><g transform="translate(10,0)"><line x2="10"/></g>');
    const curves=svg('<path d="M0 0Q10 20 20 0T40 0A5 5 0 0 1 50 0Z"/><ellipse rx="9" ry="4"/><polygon points="1,1 3,2 5,1"/>');
    const invalid=['<path d="M?"/>','<image href="invalid"/>','<text>东</text>','<script>throw 1</script>'];
    return {lines,curves,rejected:invalid.map(s=>{try{svg(s);return false;}catch{return true;}})};
  });
  assert.equal(result.lines.length,3);
  assert.deepEqual(result.lines[0][1],result.lines[2][0]);
  assert.ok(result.lines[1][0][1]>result.lines[0][0][1]);
  assert.ok(result.curves[0].length>10);
  for(const curve of result.curves)assert.deepEqual(curve[0],curve.at(-1));
  assert.ok(result.rejected.every(Boolean));
  assert.deepEqual(bodies(),[]);
});

test("SVG 用变换后的曲线极值居中并忽略空路径", async t => {
  const {page}=await panel(t);
  const result=await page.evaluate(()=>{
    const svg=body=>Artwork.svg('<svg xmlns="http://www.w3.org/2000/svg">'+body+'</svg>',100,100);
    const quadratic='<path d="M0 0Q50 100 100 0"/>';
    const empty='<path d="M500 -500 M600 600Z M700 700l0 0 M800 800q0 0 0 0"/>';
    const reject=body=>{
      try { svg(body); return ""; } catch (error) { return error.message; }
    };
    return {
      quadratic:svg(quadratic)[0],
      cubic:svg('<path d="M0 0C0 100 100 100 100 0"/>')[0],
      inflected:svg('<path d="M0 0C0 120 100 -120 100 0"/>')[0],
      transformed:svg('<g transform="matrix(1,0,1,1,10,-20)">'+quadratic+'</g>')[0],
      mixed:svg(empty+'<path d="M0 0Q50 100 100 0 M-900 -900Z"/>'),
      emptyError:reject(empty),
      coordinateError:reject('<path d="M0 0Q1.5e10 0 1 0"/>')
    };
  });
  const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<.001,`${actual} expected near ${expected}`);
  const maxY=points=>Math.max(...points.map(p=>p[1]));
  near(result.quadratic[0][1],.27);
  near(maxY(result.quadratic),.73);
  near(result.cubic[0][1],.155);
  near(maxY(result.cubic),.845);
  near(Math.min(...result.inflected.map(p=>p[1])),.5-.184*Math.sqrt(3));
  near(maxY(result.inflected),.5+.184*Math.sqrt(3));
  near(result.inflected[0][0],.04);
  near(result.transformed[0][1],.5-25*.92/112.5);
  near(result.transformed.at(-1)[0],.5+43.75*.92/112.5);
  near(Math.max(...result.transformed.map(p=>p[0])),.96);
  assert.deepEqual(result.mixed,[result.quadratic]);
  assert.match(result.emptyError,/没有可绘制的路径/);
  assert.match(result.coordinateError,/坐标越界/);
});
