"use strict";

(() => {
  const maxWaypoints = 20000;
  const defaults = {width: 160, height: 100, lift: 15, tolerance: 0.8, speed: 25};
  const add = (a, b) => a.map((v, i) => v + b[i]);
  const subtract = (a, b) => a.map((v, i) => v - b[i]);
  const scale = (v, factor) => v.map(value => value * factor);
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

  function validPose(pose) {
    return Array.isArray(pose) && pose.length === 6 && pose.every(Number.isFinite);
  }

  function xyPlane(pose) {
    if (!validPose(pose)) throw new Error("请选择可用的中心位姿。");
    return {center: pose.slice(0, 3), angles: pose.slice(3), x: [1, 0, 0], y: [0, 1, 0], normal: [0, 0, 1]};
  }

  function threePointPlane(centerPose, rightPose, upPose) {
    if (![centerPose, rightPose, upPose].every(validPose)) {
      throw new Error("请选择中心、向右和向上三个示教点。");
    }

    const center = centerPose.slice(0, 3);
    const right = subtract(rightPose.slice(0, 3), center);
    const up = subtract(upPose.slice(0, 3), center);
    const rightLength = Math.hypot(...right);
    const upLength = Math.hypot(...up);
    if (rightLength < 1e-6 || upLength < 1e-6) throw new Error("方向点需要与中心点位置不同。");

    const x = scale(right, 1 / rightLength);
    const perpendicular = cross(x, scale(up, 1 / upLength));
    const normalLength = Math.hypot(...perpendicular);
    if (normalLength < 1e-4) throw new Error("三个示教点需要形成一个平面，请拉开右侧和上侧方向。");

    const normal = scale(perpendicular, 1 / normalLength);
    return {center, angles: centerPose.slice(3), x, y: cross(normal, x), normal};
  }

  function distanceToSegment(point, start, end, width, height) {
    const dx = (end[0] - start[0]) * width;
    const dy = (end[1] - start[1]) * height;
    const px = (point[0] - start[0]) * width;
    const py = (point[1] - start[1]) * height;
    const lengthSquared = dx * dx + dy * dy;
    const fraction = lengthSquared ? clamp((px * dx + py * dy) / lengthSquared, 0, 1) : 0;
    return Math.hypot(px - fraction * dx, py - fraction * dy);
  }

  function simplifyStroke(stroke, width, height, tolerance) {
    if (stroke.length <= 2 || tolerance === 0) return stroke.slice();

    const keep = new Uint8Array(stroke.length);
    const last = stroke.length - 1;
    keep[0] = 1;
    keep[last] = 1;
    const ranges = [[0, last]];
    while (ranges.length) {
      const [start, end] = ranges.pop();
      let furthest = tolerance;
      let index = start;
      for (let i = start + 1; i < end; i++) {
        const distance = distanceToSegment(stroke[i], stroke[start], stroke[end], width, height);
        if (distance > furthest) {
          furthest = distance;
          index = i;
        }
      }
      if (index !== start) {
        keep[index] = 1;
        ranges.push([start, index], [index, end]);
      }
    }
    return stroke.filter((_, i) => keep[i]);
  }

  // Round shallow bends in physical units. Trim at most a quarter of
  // either edge, so adjacent blends never overlap or cross a pen lift.
  function smoothStroke(points, width, height, trim) {
    if (!trim || points.length < 3) return points;
    const result = [points[0]];
    for (let i = 1; i < points.length - 1; ++i) {
      const a = points[i-1], b = points[i], c = points[i+1];
      const ux = (b[0]-a[0])*width, uy = (b[1]-a[1])*height;
      const vx = (c[0]-b[0])*width, vy = (c[1]-b[1])*height;
      const u = Math.hypot(ux,uy), v = Math.hypot(vx,vy);
      const cosine = (ux*vx+uy*vy)/(u*v);
      if (!(cosine > 0.5 && cosine < 0.99999)) {
        result.push(b);
        continue;
      }
      const d = Math.min(trim, u/4, v/4);
      for (let j = 0; j <= 4; ++j) {
        const t = j/4;
        result.push(b.map((x,k) => x + (a[k]-x)*(1-t)**2*d/u + (c[k]-x)*t*t*d/v));
      }
    }
    result.push(points[points.length-1]);
    return result;
  }

  function exampleStrokes(kind) {
    if (kind === "curve") return [Array.from({length: 161}, (_,i) => {
      const t = i*Math.PI/80;
      return [0.5+0.38*Math.sin(t), 0.5+0.31*Math.sin(2*t)];
    })];
    // Single-line handwriting in normalized paper coordinates.
    return [
      [[.09,.28],[.44,.28]], [[.27,.12],[.13,.53],[.44,.53]],
      [[.29,.35],[.29,.84],[.25,.79]], [[.20,.63],[.11,.79]], [[.36,.62],[.44,.79]],
      [[.56,.38],[.91,.38]], [[.74,.13],[.73,.39],[.70,.55],[.64,.71],[.55,.84]],
      [[.73,.39],[.78,.58],[.84,.72],[.93,.84]]
    ];
  }

  function mapPoint(point, plane, width, height) {
    const x = (point[0] - 0.5) * width;
    const y = (0.5 - point[1]) * height;
    return add(add(plane.center, scale(plane.x, x)), scale(plane.y, y));
  }

  function buildRoute(strokes, plane, {width, height, lift}) {
    const drawable = strokes.filter(stroke => stroke.length);
    if (!drawable.length) return {poses: [], distance: 0};

    const poses = [];
    let distance = 0;
    let previous = null;
    const offset = scale(plane.normal, lift);
    function push(position) {
      const step = previous ? Math.hypot(...subtract(position, previous)) : 0;
      if (previous && step === 0) return;
      distance += step;
      if (!Number.isFinite(distance) || !position.every(Number.isFinite)) {
        throw new Error("路线坐标超出可表示范围，请缩小画布尺寸或抬笔距离。");
      }
      if (poses.length >= maxWaypoints) {
        throw new Error("路线最多 20,000 个路点，请增大简化容差或减少笔画。");
      }
      poses.push([...position, ...plane.angles]);
      previous = position;
    }

    push(add(plane.center, offset));
    for (const stroke of drawable) {
      const positions = stroke.map(point => mapPoint(point, plane, width, height));
      push(add(positions[0], offset));
      positions.forEach(push);
      push(add(positions[positions.length - 1], offset));
    }
    return {poses, distance};
  }

  const markup = `
    <div class="draw-layout">
      <section class="draw-card draw-workspace" aria-label="手绘工作区">
        <div class="draw-card-heading">
          <div>
            <h2>手绘路径</h2>
            <p>按下拖动绘制，可重复落笔。</p>
          </div>
          <div class="draw-tools" role="group" aria-label="笔画编辑">
            <button class="draw-curve" type="button">曲线示例</button>
            <button class="draw-words" type="button">东大示例</button>
            <button class="draw-undo" type="button" title="Ctrl/⌘ + Z">撤销</button>
            <button class="draw-redo" type="button" title="Ctrl + Y 或 Ctrl/⌘ + Shift + Z">重做</button>
            <button class="draw-clear" type="button">清空</button>
          </div>
        </div>
        <div class="draw-tools draw-import">
          <textarea class="draw-text" rows="2" maxlength="256" aria-label="书写汉字" placeholder="输入汉字，回车换行">东南大学</textarea>
          <button class="draw-write" type="button">生成笔画</button>
          <button class="draw-svg" type="button">导入 SVG</button>
          <input class="draw-file" type="file" accept=".svg,image/svg+xml" hidden>
        </div>
        <p class="draw-note">按当前画布等比排版，替换后可撤销。字库 © 1999 Arphic Technology，无担保，可依<a href="/ARPHICPL.TXT" target="_blank" rel="noopener">许可</a>再分发。</p>
        <div class="draw-board">
          <div class="draw-board-meta">
            <span>绘图面</span>
            <span class="draw-dimension"></span>
          </div>
          <canvas class="draw-canvas" tabindex="0" aria-label="手绘画布，可用鼠标、触控或手写笔绘制"></canvas>
          <div class="draw-legend" aria-label="路线图例">
            <span><i></i>绘制</span>
            <span><i class="draw-travel"></i>抬笔移动</span>
            <span><i class="draw-origin"></i>画布中心</span>
          </div>
        </div>
        <dl class="draw-stats">
          <div><dt>笔画</dt><dd class="draw-stroke-count">0</dd></div>
          <div><dt>路点</dt><dd class="draw-point-count">—</dd></div>
          <div><dt>路线长度</dt><dd class="draw-distance">—</dd></div>
        </dl>
        <p class="draw-status" role="status"></p>
      </section>
      <div class="draw-sidebar">
        <section class="draw-card draw-settings" aria-label="绘图设置">
          <h3>绘图设置</h3>
          <label class="draw-control">绘图平面
            <select class="draw-field-mode">
              <option value="current">基座 XY · 当前位姿居中</option>
              <option value="point">基座 XY · 示教点居中</option>
              <option value="three">三点平面</option>
            </select>
          </label>
          <button class="draw-read-current" type="button">读取当前位姿</button>
          <label class="draw-control draw-center-row" hidden>中心点 · 姿态来源
            <select class="draw-field-center"></select>
          </label>
          <div class="draw-field-grid draw-plane-points" hidden>
            <label class="draw-control">右侧方向点
              <select class="draw-field-right"></select>
            </label>
            <label class="draw-control">上侧方向点
              <select class="draw-field-up"></select>
            </label>
          </div>
          <div class="draw-plane-info">
            <p class="draw-plane-summary"></p>
            <p class="draw-plane-explain"></p>
          </div>
          <div class="draw-field-grid">
            <label class="draw-control">画布宽度（mm）
              <input class="draw-field-width" type="number" min="0" step="any" value="${defaults.width}" required>
            </label>
            <label class="draw-control">画布高度（mm）
              <input class="draw-field-height" type="number" min="0" step="any" value="${defaults.height}" required>
            </label>
            <label class="draw-control">抬笔距离（mm）
              <input class="draw-field-lift" type="number" min="0" step="any" value="${defaults.lift}" required>
            </label>
            <label class="draw-control">简化容差（mm）
              <input class="draw-field-tolerance" type="number" min="0" step="any" value="${defaults.tolerance}" required aria-describedby="draw-tolerance-note">
            </label>
          </div>
          <label class="draw-control">弯道平滑
            <select class="draw-field-trim">
              <option value="0">关闭 · 保留折线</option>
              <option value="1">轻度 · 最多截取 1 mm</option>
              <option value="3">柔和 · 最多截取 3 mm</option>
            </select>
          </label>
          <p class="draw-note" id="draw-tolerance-note">容差越大，保留的路点越少。设为 0 保留采样点。</p>
        </section>
        <section class="draw-card draw-output" aria-label="保存路线">
          <h3>保存路线</h3>
          <div class="draw-field-grid draw-name-speed">
            <label class="draw-control">名称
              <input class="draw-field-name" type="text" placeholder="手绘路线名称" value="手绘路线" required>
            </label>
            <label class="draw-control">速度（mm/s）
              <input class="draw-field-speed" type="number" min="0" step="any" value="${defaults.speed}" required>
            </label>
          </div>
          <div class="draw-actions">
            <button class="draw-preview" type="button">试算轨迹</button>
            <button class="draw-save" type="button">保存路线</button>
            <button class="primary draw-append" type="button">保存并插入程序</button>
          </div>
        </section>
      </div>
    </div>
  `;

  function mount(root, api) {
    root.innerHTML = markup;
    const find = name => root.querySelector(".draw-" + name);
    const canvas = find("canvas");
    const context = canvas.getContext("2d");
    const fields = Object.fromEntries(["mode", "center", "right", "up", "width", "height", "lift", "tolerance", "trim", "name", "speed"]
      .map(name => [name, find("field-" + name)]));
    const undo = find("undo");
    const redo = find("redo");
    const clear = find("clear");
    const save = find("save");
    const append = find("append");
    const status = find("status");

    let strokes = [];
    const history = [];
    const future = [];
    let active = null;
    let points = new Map();
    let current = null;
    let route = null;
    // Preview also depends on the plane, settings and speed, unlike artwork imports.
    let previewRevision = 0;
    let sketch = [];
    let size = {width: defaults.width, height: defaults.height};
    let frame = 0;

    function getNumber(field, label) {
      const value = field.valueAsNumber;
      if (!Number.isFinite(value) || !field.validity.valid || (field !== fields.tolerance && value <= 0)) {
        throw new Error("请输入有效的" + label + "。");
      }
      return value;
    }

    function paintingPlane() {
      if (fields.mode.value === "current") {
        if (!current) throw new Error("当前位姿尚未读取，可选择已保存的示教点。");
        return xyPlane(current);
      }
      const center = points.get(fields.center.value)?.pose;
      if (fields.mode.value === "point") return xyPlane(center);
      if (new Set([fields.center.value, fields.right.value, fields.up.value]).size < 3) {
        throw new Error("请选择三个不同的示教点。");
      }
      return threePointPlane(center, points.get(fields.right.value)?.pose, points.get(fields.up.value)?.pose);
    }

    function update() {
      ++previewRevision;
      const mode = fields.mode.value;
      find("read-current").hidden = mode !== "current";
      find("center-row").hidden = mode === "current";
      find("plane-points").hidden = mode !== "three";
      find("plane-explain").textContent = mode === "three"
        ? "右侧方向 × 上侧方向决定抬笔的正法向，沿用中心点的姿态。"
        : "画布向右为基座 +X，向上为基座 +Y，沿 +Z 抬笔。";
      undo.disabled = history.length === 0;
      redo.disabled = future.length === 0;
      clear.disabled = strokes.length === 0;

      let message = "";
      let plane = null;
      let planeLabel = "等待中心位姿";
      let tolerance = defaults.tolerance;
      let lift = defaults.lift;
      try {
        size = {width: getNumber(fields.width, "画布宽度"), height: getNumber(fields.height, "画布高度")};
        tolerance = getNumber(fields.tolerance, "简化容差");
        lift = getNumber(fields.lift, "抬笔距离");
        plane = paintingPlane();
        const xyz = plane.center.map(value => value.toLocaleString("zh-CN", {maximumFractionDigits: 1}));
        planeLabel = "中心 (" + xyz.join(", ") + ") mm";
        if (mode === "three") {
          planeLabel += " · 抬笔法向 (" + plane.normal.map(value => value.toFixed(2)).join(", ") + ")";
        }
      } catch (error) {
        message = error.message;
      }

      sketch = strokes.map(stroke => smoothStroke(
        simplifyStroke(stroke, size.width, size.height, tolerance),
        size.width, size.height, Number(fields.trim.value)));
      route = null;
      if (plane) {
        try {
          route = buildRoute(sketch, plane, {...size, lift});
        } catch (error) {
          message = error.message;
        }
      }
      const ready = Boolean(route?.poses.length);
      find("preview").disabled = !ready;
      save.disabled = !ready;
      append.disabled = !ready;
      find("dimension").textContent = size.width + " × " + size.height + " mm";
      find("plane-summary").textContent = planeLabel;
      find("stroke-count").textContent = String(strokes.length);
      find("point-count").textContent = route ? route.poses.length.toLocaleString("zh-CN") : "—";
      find("distance").textContent = route
        ? route.distance.toLocaleString("zh-CN", {maximumFractionDigits: 1}) + " mm"
        : "—";
      status.textContent = message || (ready ? "已生成 MovePath · 速度为上限，请先试算轨迹。" : "在画布上落笔后，这里会显示路线。");
      status.classList.toggle("draw-error", Boolean(message));
      schedulePaint();
    }

    function readCurrent() {
      const pose = api.current();
      current = validPose(pose) ? pose.slice() : null;
    }

    function refresh() {
      if (!current || (!strokes.length && !active)) readCurrent();
      points = new Map(api.points().filter(point => validPose(point.pose)).map(point => [String(point.id), point]));
      for (const field of [fields.center, fields.right, fields.up]) {
        const selection = field.value;
        const options = [new Option("选择示教点", "")];
        for (const [id, point] of points) options.push(new Option(point.name, id));
        field.replaceChildren(...options);
        if (points.has(selection)) field.value = selection;
      }
      update();
    }

    function paperArea(width, height) {
      const availableWidth = width - 40;
      const availableHeight = height - 40;
      const ratio = size.width / size.height;
      const paperWidth = Math.min(availableWidth, availableHeight * ratio);
      const paperHeight = Math.min(availableHeight, availableWidth / ratio);
      return {x: (width - paperWidth) / 2, y: (height - paperHeight) / 2, width: paperWidth, height: paperHeight};
    }

    function render() {
      frame = 0;
      const {width, height} = canvas.getBoundingClientRect();
      if (!context || width <= 40 || height <= 40) return;
      const pixelRatio = Math.min(2, window.devicePixelRatio || 1);
      const pixelWidth = Math.round(width * pixelRatio);
      const pixelHeight = Math.round(height * pixelRatio);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      context.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
      context.clearRect(0, 0, width, height);
      const paper = paperArea(width, height);
      if (paper.width < 1 || paper.height < 1) return;

      const pixel = point => [paper.x + point[0] * paper.width, paper.y + point[1] * paper.height];
      const line = (points, color, lineWidth) => {
        if (!points.length) return;
        const first = pixel(points[0]);
        context.beginPath();
        if (points.length === 1) {
          context.arc(first[0], first[1], lineWidth, 0, Math.PI * 2);
          context.fillStyle = color;
          context.fill();
          return;
        }
        context.moveTo(...first);
        for (let i = 1; i < points.length; i++) context.lineTo(...pixel(points[i]));
        context.strokeStyle = color;
        context.lineWidth = lineWidth;
        context.stroke();
      };

      const night=document.documentElement.dataset.theme==="dark";
      const ink=night?"#b6a0ff":"#6945d6";
      context.fillStyle = night?"#1d1f31":"#ffffff";
      context.fillRect(paper.x, paper.y, paper.width, paper.height);
      for (let i = 1; i < 10; i++) {
        const tick = i / 10;
        const color = i===5?(night?"#656782":"#bfbed6"):(night?"#32344a":"#ebebf5");
        line([[tick, 0], [tick, 1]], color, 1);
        line([[0, tick], [1, tick]], color, 1);
      }
      context.strokeStyle = night?"#515470":"#d3d5e2";
      context.lineWidth = 1;
      context.strokeRect(paper.x, paper.y, paper.width, paper.height);

      const center = [0.5, 0.5];
      line([center], night?"#aeabc6":"#9997b4", 3);
      if (paper.width >= 85 && paper.height >= 55) {
        context.font = "11px system-ui, sans-serif";
        context.fillStyle = night?"#c4c4df":"#666883";
        context.textAlign = "right";
        context.textBaseline = "bottom";
        context.fillText(fields.mode.value === "three" ? "右" : "+X", paper.x + paper.width - 5, paper.y + paper.height / 2 - 4);
        context.textAlign = "left";
        context.textBaseline = "top";
        context.fillText(fields.mode.value === "three" ? "上" : "+Y", paper.x + paper.width / 2 + 5, paper.y + 4);
      }

      context.lineCap = "round";
      context.lineJoin = "round";
      context.setLineDash([5, 5]);
      let previous = center;
      for (const stroke of sketch) {
        line([previous, stroke[0]], "#ba702e", 1.6);
        previous = stroke[stroke.length - 1];
      }
      context.setLineDash([]);
      for (const stroke of sketch) line(stroke, ink, 2.6);
      if (active) line(active.points, ink, 2.6);
    }

    window.addEventListener("studioDisplay",schedulePaint);
    function schedulePaint() {
      if (!frame) frame = window.requestAnimationFrame(render);
    }

    function pointerPosition(event, keepInPaper) {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 40 || rect.height <= 40) return null;
      const paper = paperArea(rect.width, rect.height);
      if (paper.width < 1 || paper.height < 1) return null;
      const x = (event.clientX - rect.left - paper.x) / paper.width;
      const y = (event.clientY - rect.top - paper.y) / paper.height;
      if (!keepInPaper && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
      return [clamp(x, 0, 1), clamp(y, 0, 1)];
    }

    let revision = 0;
    function commit(next) {
      ++revision;
      history.push(strokes);
      strokes = next;
      future.length = 0;
      update();
    }

    function goBack() {
      if (!history.length || active) return;
      future.push(strokes);
      ++revision;
      strokes = history.pop();
      update();
    }

    function goForward() {
      if (!future.length || active) return;
      history.push(strokes);
      ++revision;
      strokes = future.pop();
      update();
    }

    function collect(event, last = false) {
      const position = pointerPosition(event, true);
      if (!position) return;
      const prior = active.points[active.points.length - 1];
      const distance = Math.hypot((position[0] - prior[0]) * active.width, (position[1] - prior[1]) * active.height);
      if (distance >= 1.2 || (last && distance > 0)) active.points.push(position);
    }

    canvas.addEventListener("pointerdown", event => {
      if (active || event.button !== 0) return;
      const position = pointerPosition(event, false);
      if (!position) return;
      canvas.focus({preventScroll: true});
      canvas.setPointerCapture(event.pointerId);
      const rect = canvas.getBoundingClientRect();
      const paper = paperArea(rect.width, rect.height);
      active = {id: event.pointerId, points: [position], width: paper.width, height: paper.height};
      ++previewRevision;
      schedulePaint();
    });
    canvas.addEventListener("pointermove", event => {
      if (active?.id !== event.pointerId) return;
      const samples = event.getCoalescedEvents?.();
      if (samples?.length) samples.forEach(sample => collect(sample));
      else collect(event);
      schedulePaint();
    });
    canvas.addEventListener("pointerup", event => {
      if (active?.id !== event.pointerId) return;
      collect(event, true);
      const stroke = active.points;
      active = null;
      commit([...strokes, stroke]);
    });
    function cancel(event) {
      if (active?.id !== event.pointerId) return;
      active = null;
      schedulePaint();
    }
    canvas.addEventListener("pointercancel", cancel);
    canvas.addEventListener("lostpointercapture", cancel);
    canvas.addEventListener("keydown", event => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "z") {
        event.preventDefault();
        if (event.shiftKey) goForward();
        else goBack();
      } else if (key === "y") {
        event.preventDefault();
        goForward();
      }
    });
    if (typeof ResizeObserver === "function") new ResizeObserver(schedulePaint).observe(canvas);
    else window.addEventListener("resize", schedulePaint);

    if (typeof Artwork === "undefined") {
      // The optional ESTURN directory also runs against older controller packages.
      find("import").hidden = true;
      find("import").nextElementSibling.hidden = true;
    } else Artwork.attach(find, () => ({
      width: getNumber(fields.width,"画布宽度"),
      height: getNumber(fields.height,"画布高度"), revision, active: !!active
    }), commit, api.notify);
    for (const kind of ["curve", "words"]) {
      find(kind).addEventListener("click", () => {
        if (!active) commit(exampleStrokes(kind));
      });
    }
    undo.addEventListener("click", goBack);
    redo.addEventListener("click", goForward);
    clear.addEventListener("click", () => { if (!active && strokes.length) commit([]); });
    find("read-current").addEventListener("click", () => {
      readCurrent();
      update();
    });
    fields.mode.addEventListener("input", () => {
      if (fields.mode.value === "current") readCurrent();
      update();
    });
    for (const name of ["center", "right", "up", "width", "height", "lift", "tolerance", "trim"]) {
      fields[name].addEventListener("input", update);
    }

    fields.speed.addEventListener("input", () => { ++previewRevision; });
    find("preview").addEventListener("click", async () => {
      if (!route?.poses.length || active) return;
      const id = ++previewRevision;
      const isCurrent = () => id === previewRevision;
      try {
        const speed = getNumber(fields.speed, "路线速度");
        await api.preview(route.poses, speed, isCurrent);
      } catch (error) {
        if (isCurrent()) api.notify(error.message, true);
      }
    });

    function store(addToProgram) {
      if (!route?.poses.length) return;
      try {
        const name = fields.name.value.trim();
        if (!name) {
          fields.name.focus();
          throw new Error("请输入路线名称。");
        }
        const speed = getNumber(fields.speed, "路线速度");
        api.save({name, poses: route.poses, speed}, addToProgram);
        api.notify(addToProgram ? "手绘路线已保存并插入程序。" : "手绘路线已保存。");
      } catch (error) {
        api.notify(error.message, true);
      }
    }

    save.addEventListener("click", () => store(false));
    append.addEventListener("click", () => store(true));
    refresh();
    return {refresh};
  }

  if (typeof module === "object" && module.exports) {
    module.exports = {xyPlane, threePointPlane, simplifyStroke, smoothStroke, exampleStrokes, mapPoint, buildRoute};
  }
  if (typeof window !== "undefined") window.Drawing = {mount, xyPlane, threePointPlane, buildRoute};
})();
