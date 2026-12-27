// End-to-end test. Only starts fresh loopback simulator processes. No hardware flag.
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
    {cwd: __dirname, windowsHide: true, stdio: ["ignore","pipe","inherit"]});
  t.after(() => child.kill());
  const url = "http://127.0.0.1:" + port + "/";
  for await (const line of createInterface({input: child.stdout})) {
    if (line.includes("本地模拟") && line.includes(url)) return url;
  }
  throw Error("模拟服务未能启动");
}

async function read(page) {
  const {s, view} = await page.evaluate(() => ({s: sample(), view: RobotView.pose(sample().q)}));
  assert.deepEqual(s.actual_counts, s.target_counts);
  for (let i=0; i<6; i++) assert.ok(Math.abs(view[i]-s.pose[i]) < 0.00001, "3D FK differs from feedback");
  return s;
}

for (const entry of ["panel_server.py","esturn/start.py"]) {
  test(entry + " · 基座 XYZ 六向单步、长按、释放和旧点位导入", {timeout: 60000}, async t => {
    const url = await simulator(entry,t);
    const browser = await chromium.launch(process.env.PANEL_TEST_BROWSER ?
      {executablePath:process.env.PANEL_TEST_BROWSER} : {channel:"chrome"});
    const page = await browser.newPage({viewport:{width:1680,height:1050}});
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(6000);
    try {
      await page.goto(url);
      await page.waitForFunction(() => state.mode==="simulate" && state.owner && sample()?.q?.length===6);
      assert.equal(await page.locator("html").getAttribute("data-dh-signs"), "1,1,-1,1,1,1");
      await page.locator("#power").click();
      await page.waitForFunction(() => canMove());
      await page.locator("#cart").click();
      for (const held of [false,true]) {
        await page.locator(held ? "#byHold" : "#byStep").click();
        if (!held) await page.locator("#xyz0").fill("3");
        await page.locator("#xyz1").fill("20");
        for (let axis=0; axis<3; axis++) for (const sign of [1,-1]) {
          const before = await read(page);
          const button = page.locator("#axes .axis").nth(axis).locator("button").nth(sign>0 ? 1 : 0);
          if (held) {
            await button.hover();
            await page.mouse.down();
            try {
              await page.waitForFunction(({axis,start,sign}) => sample().phase==="moving" &&
                sign*(sample().pose[axis]-start)>1, {axis,start:before.pose[axis],sign});
            } finally { await page.mouse.up(); }
            await page.waitForFunction(() => canMove());
          } else {
            await button.click();
            await page.waitForFunction(prev => sample()?.completed>prev && canMove(),before.completed);
          }
          const after = await read(page);
          for (let j=0;j<6;j++) {
            const diff = after.pose[j]-before.pose[j];
            if (axis!==j) assert.ok(Math.abs(diff)<0.02,"off-axis "+diff);
            else assert.ok(held ? sign*diff>1 : Math.abs(diff-sign*3)<0.02,"travel "+diff);
          }
          if (held) {
            await page.waitForTimeout(210);
            assert.deepEqual((await read(page)).actual_counts,after.actual_counts);
          }
        }
      }
      // A short move was previously dropped by the recording deadband.
      await page.locator("#byStep").click();
      await page.locator("#xyz0").fill("0.02");
      await page.locator("#override").press("Home");
      assert.equal(await page.evaluate(()=>multiplier()),0.01);
      const prev = (await read(page)).completed;
      await page.evaluate(()=>el("record").click());
      await page.locator("#axes .axis").first().locator("button").last().click();
      await page.waitForFunction(id=>sample()?.completed>id && canMove(),prev);
      const poses=await page.evaluate(()=>{
        liveRecording();liveRecording();el("record").click();
        return project.routes.at(-1)?.poses;
      });
      assert.ok(poses?.length>=2,"0.02 mm move lost while recording");
      assert.ok(Math.abs(poses.at(-1)[0]-poses[0][0]-0.02)<0.01);
      for(let i=1;i<poses.length;i++)assert.notDeepEqual(poses[i],poses[i-1]);
      await page.locator("#override").press("End");
      const drawing=await page.evaluate(()=>{
        changePage("drawing");
        const set=(key,value)=>{
          const field=document.querySelector(".draw-field-"+key);
          field.value=value;
          field.dispatchEvent(new Event("input",{bubbles:true}));
          return document.querySelector(".draw-status").classList.contains("draw-error");
        };
        return [set("width",0.4),set("height",0.3),set("lift",0.005),set("tolerance",0),
          set("height",0),set("height",0.3),set("lift",-1)];
      });
      assert.deepEqual(drawing,[false,false,false,false,true,false,true]);
      const record = {name:"old",joint_angles_deg:[41.730194,-10.849686,97.256469,2.956695,-85.55809,-39.06807],
        flange_position_in_base_mm:{x:174.130845,y:428.522199,z:273.916993}};
      await page.locator("#upload").setInputFiles({name:"old.json",mimeType:"application/json",
        buffer:Buffer.from(JSON.stringify(record))});
      await page.locator("#dialogActions .primary").click();
      await page.waitForFunction(() => project.points.some(p=>p.name==="old"));
      const point = await page.evaluate(() => project.points.find(p=>p.name==="old"));
      assert.equal(point.q[2],-record.joint_angles_deg[2]);
      assert.ok(Math.abs(point.pose[2]-record.flange_position_in_base_mm.z)<0.001);
      // A mismatched legacy coordinate may be measured or rounded. The user
      // can retain the original joint values, even if flipping J3 fits better.
      record.name="keep";
      record.flange_position_in_base_mm.x+=2;
      await page.locator("#upload").setInputFiles({name:"keep.json",mimeType:"application/json",
        buffer:Buffer.from(JSON.stringify(record))});
      await page.getByRole("button",{name:"保留原角度"}).click();
      await page.waitForFunction(()=>project.points.some(p=>p.name==="keep"));
      assert.deepEqual(await page.evaluate(()=>project.points.find(p=>p.name==="keep").q),
        record.joint_angles_deg);
      assert.deepEqual(errors,[]);
    } finally {
      await page.evaluate(() => state.mode==="simulate" && state.owner && act("disconnect")).catch(()=>{});
      await browser.close();
    }
  });
}
