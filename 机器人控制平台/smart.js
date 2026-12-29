"use strict";

window.SmartDrawing = (() => {
  const markup = `
    <section class="card art-preview">
      <div class="title">
        <h2>智能绘画</h2>
        <div class="row">
          <input id="smartFile" type="file" accept="image/png,image/jpeg,image/webp,image/bmp" hidden>
          <button id="smartDemo">试用 SEU 示例</button>
          <button id="smartUpload" class="primary">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V3m-6 6 6-6 6 6M4 15v5h16v-5"/></svg>上传图片
          </button>
        </div>
      </div>
      <div class="art-toolbar">
        <div class="segment" id="smartViews" role="group" aria-label="预览视图">
          <button data-view="image">原图</button>
          <button data-view="ink" aria-pressed="true">绘画效果</button>
          <button data-view="route">移动路径</button>
        </div>
        <span id="smartSource">图片仅在本机处理</span>
      </div>
      <div id="smartDrop">
        <canvas id="smartCanvas" aria-label="绘画预览"></canvas>
        <button id="smartEmpty">
          <svg viewBox="0 0 48 48" aria-hidden="true"><rect x="5" y="8" width="38" height="32" rx="6"/><circle cx="16" cy="18" r="3"/><path d="m6 34 11-9 6 5 9-12 11 14"/></svg>
          <strong>拖放图片到这里，或点击选择</strong>
          <span>PNG、JPG、WebP、BMP · 最大 20 MB</span>
        </button>
        <span id="smartSize" hidden></span>
      </div>
      <div id="smartSequence" hidden>
        <div class="row art-key">
          <span><i></i>绘制</span><span><i></i>抬笔移动</span><span>绿点起步，红点停笔</span>
        </div>
        <div class="row">
          <label for="smartStep">查看笔顺</label>
          <input id="smartStep" type="range" min="1" max="1" value="1">
          <output for="smartStep" id="smartStepText"></output>
        </div>
      </div>
      <dl class="art-stats">
        <div><dt>笔画数</dt><dd id="smartCount">—</dd></div>
        <div><dt>绘制长度</dt><dd id="smartLength">—</dd></div>
        <div><dt>平面空移</dt><dd id="smartTravel">—</dd></div>
        <div><dt>空移节省</dt><dd id="smartSaving">—</dd></div>
      </dl>
      <p id="smartStatus" role="status"></p>
    </section>
    <aside class="card art-options">
      <div class="title"><h2>线稿提取</h2><button id="smartReset" class="plain">重置参数</button></div>
      <div class="art-pair">
        <label>提取方式<select id="smartMode"><option value="auto">自动识别</option><option value="ink">线稿中心线</option><option value="edge">照片边缘</option></select></label>
        <label>最短笔画 (px)<input id="smartMin" type="number" min="0" max="2000" value="8"></label>
      </div>
      <div class="art-threshold">
        <label class="art-check"><input id="smartAuto" type="checkbox" checked>自动阈值</label>
        <input id="smartThreshold" type="range" min="0" max="255" value="128" aria-label="提取阈值" disabled>
        <output id="smartValue" for="smartThreshold">—</output>
      </div>
      <div class="row art-switches">
        <label class="art-check"><input id="smartInvert" type="checkbox">深底浅线</label>
        <label class="art-check"><input id="smartOptimize" type="checkbox" checked>优化笔顺与方向</label>
      </div>
      <div class="title art-section"><h2>画纸与运动</h2><span id="smartPoints"></span></div>
      <div class="art-pair">
        <label>宽度 (mm)<input id="smartWidth" type="number" min="1" step="any" value="100"></label>
        <label>高度 (mm)<input id="smartHeight" type="number" min="1" step="any" value="70"></label>
        <label>留白 (mm)<input id="smartMargin" type="number" min="0" step="any" value="5"></label>
        <label>简化容差 (mm)<input id="smartTolerance" type="number" min="0" step="any" value="0.2"></label>
        <label>抬笔高度 (mm)<input id="smartLift" type="number" min="0.01" step="any" value="5"></label>
        <label>速度 (mm/s)<input id="smartSpeed" type="number" min="0.01" step="any" value="25"></label>
      </div>
      <div class="art-plane">
        <label>绘图平面<select id="smartPlane">
          <option value="virtual">虚拟纸面 · 当前位姿下方</option>
          <option value="point">基座 XY · 示教点居中</option>
          <option value="three">三点示教平面</option>
        </select></label>
        <button class="plain" id="smartRead">重读位姿</button>
      </div>
      <label id="smartCenterRow" hidden>中心点 · 姿态来源<select id="smartCenter"></select></label>
      <div id="smartDirections" class="art-pair" hidden>
        <label>右侧方向点<select id="smartRight"></select></label>
        <label>上侧方向点<select id="smartUp"></select></label>
      </div>
      <p id="smartInfo"></p>
      <button class="primary" id="smartGenerate" disabled>预检并生成运动程序</button>
      <p class="hint" id="smartHint">生成独立工程，保留当前程序。不会自动使能或运行。</p>
    </aside>`;

  function mount(root, api) {
    root.innerHTML = markup;
    const ui = key => root.querySelector("#smart" + key);
    const canvas = ui("Canvas"), context = canvas.getContext("2d");
    const settings = root.querySelector(".art-options");
    let source = null, plan = null, route = null, view = "ink";
    let timer, worker, fileId = 0, revision = 0, checking = false;
    let snapshot = null, mode = "", resultLabel = "";
    const status = (message, error = false) => {
      ui("Status").textContent = message;
      ui("Status").classList.toggle("error", error);
    };
    function number(name) {
      const input = ui(name);
      if (!input.validity.valid || !Number.isFinite(input.valueAsNumber))
        throw Error("请检查" + input.parentElement.firstChild.textContent + "。");
      return input.valueAsNumber;
    }
    function options() {
      const width = number("Width"), height = number("Height"), margin = number("Margin");
      if (2 * margin >= Math.min(width, height)) throw Error("留白应小于纸张短边的一半。");
      return {width, height, margin, tolerance:number("Tolerance"), optimize:ui("Optimize").checked,
        mode:ui("Mode").value, invert:ui("Invert").checked, minLength:number("Min"),
        threshold:ui("Auto").checked ? null : number("Threshold")};
    }
    function setView(next) {
      view = next;
      for (const b of ui("Views").children) b.setAttribute("aria-pressed", String(b.dataset.view === view));
      paint();
    }
    function paint() {
      const {width:w, height:h} = canvas.getBoundingClientRect();
      if (w < 40 || h < 40) return;
      const scale = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = w * scale;
      canvas.height = h * scale;
      context.scale(scale, scale);
      const showPaths = plan && view === "route";
      ui("Sequence").hidden = !showPaths;
      ui("Size").hidden = !plan || view === "image";
      if (!source) return;
      const image = source.image;
      const raw = !plan || view === "image";
      const {width, height} = raw ? image : plan;
      const ratio = Math.min((w - 40) / width, (h - 40) / height);
      const pw = ratio * width, ph = ratio * height;
      context.translate((w - pw) / 2, (h - ph) / 2);
      context.fillStyle = "white";
      context.shadowColor = "#213b5021";
      context.shadowBlur = 12;
      context.fillRect(0, 0, pw, ph);
      context.shadowBlur = 0;
      if (raw) {
        context.drawImage(image, 0, 0, pw, ph);
        return;
      }
      ui("Size").textContent = `${width} × ${height} mm`;
      const n = showPaths ? number("Step") : plan.strokes.length;
      ui("StepText").textContent = `${n} / ${plan.strokes.length}`;
      context.lineCap = context.lineJoin = "round";
      let last = [0.5, 0.5];
      if (showPaths) {
        context.strokeStyle = "#c17328";
        context.lineWidth = 1.3;
        context.setLineDash([4, 4]);
        context.beginPath();
        for (let i=0; i<n; i++) {
          const s = plan.strokes[i];
          context.moveTo(last[0]*pw,last[1]*ph);
          context.lineTo(s[0][0]*pw,s[0][1]*ph);
          last = s.at(-1);
        }
        context.stroke();
        context.setLineDash([]);
      }
      context.lineWidth = Math.max(1.2, Math.min(3, 0.36*ratio));
      context.strokeStyle = showPaths ? "#087e73" : "#15293b";
      context.beginPath();
      for (let i=0; i<n; i++) {
        const s = plan.strokes[i];
        context.moveTo(s[0][0]*pw,s[0][1]*ph);
        for (let j=1; j<s.length; j++) context.lineTo(s[j][0]*pw,s[j][1]*ph);
      }
      context.stroke();
      if (showPaths) {
        for (const [p,color] of [[[0.5,0.5],"#179661"], [last,"#cc3643"]]) {
          context.beginPath();
          context.fillStyle=color;
          context.arc(p[0]*pw,p[1]*ph,4,0,2*Math.PI);
          context.fill();
        }
      }
    }
    new ResizeObserver(paint).observe(canvas);
    ui("Step").oninput = paint;
    for (const b of ui("Views").children) b.onclick = () => setView(b.dataset.view);

    function plane() {
      const kind = ui("Plane").value;
      ui("Read").hidden = kind !== "virtual";
      ui("CenterRow").hidden = kind === "virtual";
      ui("Directions").hidden = kind !== "three";
      if (kind === "virtual") {
        if (mode !== "simulate" || !snapshot) throw Error("等待模拟器反馈，或选择示教点。");
        const center = snapshot.slice();
        center[2] -= number("Lift");
        return Drawing.xyPlane(center);
      }
      const pose = field => api.points().find(p => p.id === ui(field).value)?.pose;
      if (kind === "point") return Drawing.xyPlane(pose("Center"));
      return Drawing.threePointPlane(pose("Center"),pose("Right"),pose("Up"));
    }
    function sync() {
      if (api.mode() !== mode) { refresh(); return; }
      if (mode === "simulate" && !snapshot && api.current()) {
        snapshot = api.current();
        updateRoute();
        return;
      }
      const dirty = api.dirty(), ready = api.ready() && !dirty;
      ui("Generate").disabled = checking || !route || !ready;
      const hint = dirty ? "请先应用或取消点表中的修改，再生成绘画工程。" :
        route && !ready ? "请在有控制权的页面连接控制器，结束录制并等待空闲。" :
        "生成独立工程，保留当前程序。不会自动使能或运行。";
      if (ui("Hint").textContent !== hint) ui("Hint").textContent = hint;
      ui("Read").disabled = !api.current();
    }
    function invalidate() {
      revision++;
      checking = false;
    }
    function updateRoute() {
      invalidate();
      route = null;
      ui("Points").textContent = "";
      try {
        const basis = plane();
        const xyz = basis.center.map(x=>x.toFixed(1)).join(", ");
        const normal = basis.normal.map(x=>x.toFixed(2)).join(", ");
        const hint = ui("Plane").value === "virtual" ? "仅模拟 · 沿 +Z 抬笔" :
          `抬笔方向 (${normal})，请确认法向朝外、进场路径有净空。`;
        ui("Info").textContent = `中心 (${xyz}) mm · ${hint}`;
        if (plan) {
          const speed = number("Speed");
          const result = Drawing.buildRoute(plan.strokes, basis,
            {width:plan.width, height:plan.height, lift:number("Lift")});
          route = {speed, poses:result.poses};
          ui("Points").textContent = `${route.poses.length} 个路点`;
          status(`${resultLabel} · 含抬落笔共 ${result.distance.toFixed(1)} mm（不含进场）`);
        }
      } catch (e) {
        ui("Info").textContent = e.message;
        if (plan) status(e.message, true);
      }
      sync();
    }
    function refresh() {
      if (mode !== api.mode()) {
        mode = api.mode();
        snapshot = null;
        ui("Plane").options[0].disabled = mode !== "simulate";
        ui("Plane").value = mode === "simulate" ? "virtual" : "point";
      }
      if (!snapshot) snapshot = api.current();
      for (const field of ["Center","Right","Up"]) {
        const control = ui(field), previous = control.value;
        control.replaceChildren(new Option("请选择示教点",""),
          ...api.points().map(p=>new Option(p.name,p.id)));
        if (api.points().some(p=>p.id === previous)) control.value = previous;
      }
      updateRoute();
      paint();
    }
    function clearResult() {
      invalidate();
      clearTimeout(timer);
      worker?.terminate();
      worker = plan = route = null;
      for (const key of ["Count","Length","Travel","Saving"]) ui(key).textContent = "—";
      ui("Travel").removeAttribute("title");
      ui("Points").textContent = "";
      ui("Value").textContent = ui("Auto").checked ? "—" : ui("Threshold").value;
      sync();
      paint();
    }
    function analyze() {
      ui("Threshold").disabled = ui("Auto").checked;
      clearResult();
      if (!source) return;
      let opts;
      try { opts = options(); }
      catch (e) { status(e.message, true); return; }
      status("正在提取线稿并计算笔顺…");
      timer = setTimeout(() => {
        try {
          const task = worker = new Worker("/smart_worker.js");
          function finish(data) {
            if (worker !== task) return;
            task.terminate();
            worker = null;
            if (data.error) { status(data.error, true); return; }
            const result = data.result;
            plan = {...result, width:opts.width, height:opts.height};
            ui("Step").max = String(plan.strokes.length);
            ui("Step").value = ui("Step").max;
            ui("Count").textContent = String(plan.strokes.length);
            ui("Length").textContent = plan.drawLength.toFixed(1) + " mm";
            ui("Travel").textContent = plan.travelAfter.toFixed(1) + " mm";
            const saving = plan.travelBefore ? 100*(1-plan.travelAfter/plan.travelBefore) : 0;
            ui("Saving").textContent = opts.optimize ? saving.toFixed(1)+"%" : "未优化";
            ui("Travel").title = "优化前 " + plan.travelBefore.toFixed(1) + " mm";
            ui("Value").textContent = String(Math.round(data.threshold));
            if (opts.threshold === null) ui("Threshold").value = data.threshold;
            resultLabel = (data.mode === "ink" ? "线稿中心线" : "照片边缘") +
              ` · 空移 ${plan.travelBefore.toFixed(1)} → ${plan.travelAfter.toFixed(1)} mm`;
            updateRoute();
            paint();
          }
          task.onmessage = e => finish(e.data);
          task.onerror = () => finish({error:"图像处理模块加载失败，请检查本地服务并刷新。"});
          const image = source.image.getContext("2d").getImageData(0,0,source.image.width,source.image.height);
          task.postMessage({image, options:opts}, [image.data.buffer]);
        } catch (e) {
          clearResult();
          status("无法处理图片，请重新选择。"+e.message,true);
        }
      }, 170);
    }
    function startFile() {
      fileId++;
      source = null;
      ui("Source").textContent = "图片仅在本机处理";
      ui("Source").removeAttribute("title");
      ui("Empty").hidden = false;
      clearResult();
      return fileId;
    }
    function useImage(image, name) {
      source = {image, name};
      ui("Empty").hidden = true;
      ui("Source").textContent = `${name} · ${image.width} × ${image.height} px`;
      ui("Source").title = ui("Source").textContent;
      setView("ink");
      analyze();
    }
    async function load(file) {
      if (!file) return;
      const id = startFile();
      if (!["image/jpeg","image/png","image/bmp","image/webp"].includes(file.type) || file.size>20*1024*1024)
        return status("请选择不超过 20 MB 的 PNG、JPG、WebP 或 BMP 图片。",true);
      status("正在读取图片…");
      let bitmap;
      try {
        bitmap = await createImageBitmap(file);
        if (id !== fileId) return;
        const image = document.createElement("canvas");
        const factor = Math.min(1,900/Math.max(bitmap.width,bitmap.height));
        image.width = Math.max(1,Math.round(bitmap.width*factor));
        image.height = Math.max(1,Math.round(bitmap.height*factor));
        const ctx = image.getContext("2d", {willReadFrequently:true});
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(bitmap,0,0,image.width,image.height);
        useImage(image,file.name);
      } catch {
        if (id === fileId) status("图片无法解码，请检查文件并重试。",true);
      } finally { bitmap?.close(); }
    }
    ui("Upload").onclick = ui("Empty").onclick = () => ui("File").click();
    ui("File").onchange = e => { load(e.target.files[0]); e.target.value = ""; };
    const drop = ui("Drop");
    drop.ondragover = e => {e.preventDefault();drop.classList.add("over");};
    drop.ondragleave = () => drop.classList.remove("over");
    drop.ondrop = e => {
      e.preventDefault();
      drop.classList.remove("over");
      load(e.dataTransfer.files[0]);
    };
    ui("Demo").onclick = () => {
      startFile();
      const image = document.createElement("canvas");
      image.width = 800; image.height = 440;
      const ctx = image.getContext("2d",{willReadFrequently:true});
      ctx.fillStyle = "white";
      ctx.fillRect(0,0,image.width,image.height);
      ctx.lineWidth=12;
      ctx.lineCap=ctx.lineJoin="round";
      ctx.stroke(new Path2D("M230 100 C180 20 0 80 90 160 L190 210 C310 290 120 370 60 280 " +
        "M490 70 H320 V320 H490 M320 195 H460 M560 70 V230 C560 350 740 350 740 230 V70 M740 380 H60"));
      useImage(image, "SEU 示例.png");
    };
    settings.oninput = e => {
      if (["smartLift","smartSpeed","smartPlane","smartCenter","smartRight","smartUp"].includes(e.target.id))
        updateRoute();
      else analyze();
    };
    ui("Read").onclick = () => { snapshot = api.current(); updateRoute(); };
    ui("Reset").onclick = () => {
      for (const input of settings.querySelectorAll("input")) {
        if (input.type === "checkbox") input.checked = input.defaultChecked;
        else input.value = input.defaultValue;
      }
      ui("Mode").value = "auto";
      analyze();
      updateRoute();
    };
    ui("Generate").onclick = async () => {
      if (checking || !route || !api.ready() || api.dirty()) return;
      const version = revision, origin = api.origin(), override = api.multiplier();
      const name = source.name.replace(/\.[^.]+$/,"").slice(0,44) || "图片";
      const fields = {virtual:[],point:["Center"],three:["Center","Right","Up"]}[ui("Plane").value];
      const references = fields.map(key=>ui(key).value);
      const points = structuredClone(api.points().filter(p=>references.includes(p.id)));
      const program = {
        version:1, name:name+" · 智能绘画"+(mode==="simulate"?"（仅模拟）":""), points, routines:[],
        routes:[{name:name+" · 绘画路线",id:api.uid(),...route}],
        steps:[]
      };
      program.steps.push({id:api.uid(),type:"MOVEPATH",route:program.routes[0].id,speed:route.speed});
      checking = true;
      sync();
      status("正在从规划起点检查整条轨迹…");
      try {
        const result = await api.preview({...program, override});
        if (version !== revision) return;
        if (!api.ready()) throw Error("控制状态已变化，请在控制页空闲时重新预检。");
        if (api.dirty()) throw Error("点表有未应用的修改，请先应用或取消再预检。");
        if (api.multiplier() !== override) throw Error("速度倍率已变化，请重新预检。");
        if (api.origin() !== origin) throw Error("规划起点或控制会话已变化，请重新预检。");
        const paths = result?.paths;
        if (!Array.isArray(paths) || paths.length !== 1 || !Number.isFinite(paths[0]?.ms) || paths[0].ms <= 0)
          throw Error("未获得有效的绘画轨迹和用时，请检查预览结果。");
        api.publish(program,paths[0].ms/1000);
      } catch (e) {
        if (version === revision) status("预检失败 · "+e.message,true);
      } finally {
        if (version === revision) { checking = false; sync(); }
      }
    };
    status("选择图片后自动提线。可在「移动路径」中查看每笔的起落位置。");
    return {refresh, sync, leave:invalidate};
  }
  return {mount};
})();
