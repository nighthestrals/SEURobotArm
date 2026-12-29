// End-to-end test. Only starts fresh loopback simulator processes. No hardware flag.
"use strict";
const assert = require("node:assert/strict");
const {spawn} = require("node:child_process");
const {once} = require("node:events");
const net = require("node:net");
const {createInterface} = require("node:readline");
const {test} = require("node:test");
const {chromium} = require("playwright");

async function simulator(entry, t, replay=false) {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
  const child = spawn(python, ["-B", "-X", "utf8", entry, "--port", String(port),
    ...(replay?["--calibration","calibration.example.json","--replay","2"]:[])],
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

// Offline profiles must reach the simulator, visual FK and preview together.
for (const entry of ["panel_server.py","esturn/start.py"]) {
  test(entry + " · 工位标定、回放、离线六向与腕部逐轴", {timeout: 55000}, async t => {
    const url=await simulator(entry,t,true);
    const browser=await chromium.launch(process.env.PANEL_TEST_BROWSER ?
      {executablePath:process.env.PANEL_TEST_BROWSER}:{channel:"chrome"});
    const page=await browser.newPage({viewport:{width:1680,height:1050}});
    const errors=[];
    page.on("pageerror",e=>errors.push(e.message));
    page.setDefaultTimeout(7000);
    try {
      await page.goto(url);
      await page.waitForFunction(()=>state.mode==="simulate" && state.owner && sample()?.q?.length===6);
      const before=await read(page);
      assert.deepEqual(before.actual_counts,[-61531,6554,-47696,125247,178404,166025]);
      assert.ok(Math.abs(before.pose[0]-404.9044)<0.001);
      await page.locator("#calibration").click();
      assert.equal(await page.locator("#content select").inputValue(),"zero_deg");
      await page.getByRole("button",{name:"计算并模拟六向"}).click();
      await page.locator(".cal-report table").waitFor();
      const rows=await page.locator(".cal-report tr").evaluateAll(items=>items.slice(1).map(tr=>
        Array.from(tr.cells,c=>c.textContent)));
      assert.equal(rows.length,6);
      rows.forEach((r,i)=>{
        for(let j=0;j<3;j++) assert.ok(Math.abs(Number(r[j+1])-(j===(i>>1) ? (i%2 ? -1:1) : 0))<0.02);
      });
      assert.ok(Number(rows[0][4].split(/\s+/)[0])<0);
      const download=page.waitForEvent("download");
      await page.getByRole("button",{name:"导出标定文件"}).click();
      const data=JSON.parse(await require("node:fs/promises").readFile(await (await download).path(),"utf8"));
      assert.deepEqual(data.samples[0].actual_counts,before.actual_counts);
      assert.deepEqual(data.zero_deg, await page.evaluate(()=>state.calibration.zero_deg));
      await page.locator("#content select").selectOption("apos_deg");
      assert.equal(await page.locator(".cal-report table").count(),0);
      await page.locator("#content input").last().fill("32,18,48,-24,90,-25");
      await page.getByRole("button",{name:"计算并模拟六向"}).click();
      await page.locator(".cal-report table").waitFor();
      assert.match(await page.locator(".cal-report b").textContent(),/反算/);
      await page.locator("#close").click();
      assert.deepEqual((await read(page)).actual_counts,before.actual_counts);
      assert.equal((await read(page)).enabled,false);
      await page.locator("#power").click();
      await page.waitForFunction(()=>canMove());
      await page.locator("#cart").click();
      await page.locator("#byStep").click();
      await page.locator("#xyz0").fill("1");
      const prediction=await page.evaluate(()=>request("preview",{steps:[{id:"s",type:"JOG",speed:20,delta:[1,0,0,0,0,0]}]}));
      await page.locator("#axes .axis").first().locator("button").nth(1).click();
      await page.waitForFunction(n=>sample().completed>n&&canMove(),before.completed);
      const after=await read(page);
      for(let i=0;i<3;i++)
        assert.ok(Math.abs(prediction.paths[0].xyz.at(-1)[i]-after.pose[i])<0.00001);
      await page.locator("#joint").click();
      await page.locator("#axis0").fill("1");
      await page.locator("#axis1").fill("10");
      for (const held of [false,true]) {
        await page.locator(held ? "#byHold" : "#byStep").click();
        for (const i of [3,4,5]) {
          const old=await read(page);
          const b=page.locator("#axes .axis").nth(i).locator("button").nth(1);
          if (held) {
            await b.hover();
            await page.mouse.down();
            try {await page.waitForFunction(({i,q})=>sample().q[i]>q+0.4,{i,q:old.q[i]});}
            finally {await page.mouse.up();}
            await page.waitForFunction(()=>canMove());
          } else {
            await b.click();
            await page.waitForFunction(n=>sample().completed>n&&canMove(),old.completed);
          }
          const curr=await read(page);
          curr.actual_counts.forEach((v,j)=>{
            if(i!==j)assert.equal(v,old.actual_counts[j]);
            else assert.ok(held ? v<old.actual_counts[j] : Math.abs(v-old.actual_counts[j]+1456)<=1);
          });
        }
      }
      // Switch only the mocked browser state. No hardware service is used.
      await page.evaluate(()=>act("disconnect"));
      await page.waitForFunction(()=>!state.connected);
      const writes=[];
      await page.route("**/api/action", route=>{
        writes.push(route.request().postData()); return route.abort();
      });
      const hardware={mode:"hardware",calibration:{station:"测试台 · 粗标",source:"本机零点表",
        zero_deg:data.zero_deg,replay:null},connected:true,owner:false,fresh:true,age_ms:7,
        command_epoch:2,program:{active:false},events:[],sample:{...before,enabled:false,phase:"disabled"}};
      await page.route("**/api/state", route=>route.fulfill({json:hardware}));
      await page.waitForFunction(()=>state.mode==="hardware" && loadedKey.startsWith("hardware.cal."));
      await page.locator("#calibration").click();
      assert.match(await page.locator("#age").textContent(),/编码器/);
      assert.match(await page.locator("#content").textContent(),/测试台/);
      const j3=await page.locator(".cal-report tr").nth(3).locator("td").allTextContents();
      assert.equal(j3[2],String(before.actual_counts[2]));
      assert.ok(Math.abs(Number(j3[3])+Number(j3[4]))<1e-6);
      assert.equal(await page.locator("#content input").count(),0);
      await page.locator("#close").click();
      const previous=await page.evaluate(()=>loadedKey);
      hardware.calibration.zero_deg[2]+=1;
      await page.waitForFunction(old=>loadedKey!==old,previous);
      assert.deepEqual(writes,[]);
      assert.deepEqual(errors,[]);
    } finally {
      await page.evaluate(()=>state.mode==="simulate" && state.owner && act("disconnect")).catch(()=>{});
      await browser.close();
    }
  });
}
