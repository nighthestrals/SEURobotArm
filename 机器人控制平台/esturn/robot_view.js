"use strict";

(() => {
  const radians = Math.PI / 180;
  const xyz = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const origin = [0, 0, 0];
  const isNight = () => document.documentElement.dataset.theme === "dark";
  const axisColors = ["#e64566", "#18a879", "#3971ea"];
  // Sent by the same engine that computes feedback and trajectory previews.
  // Older ESTURN backends passed the displayed angles straight to the DH table.
  const dhSigns = (document.documentElement.dataset.dhSigns || "1,1,1,1,1,1").split(",").map(Number);
  const dh = [
    [0, 0, 0, 0], [-90, 0, 0, -90], [0, 425, 0, 0],
    [0, 330, 191, 90], [90, 0, 164, 0], [-90, 0, 166.5, 0]
  ];
  const floor = -180;
  const defaultCamera = {yaw: 0.88, pitch: 0.335, zoom: 1, center: [30, 58, 395], radius: 1900};
  const near = 30;
  const far = 4800;
  const lens = 1 / Math.tan(20 * radians);
  const shell = [.977, .978, 1.0];
  const casting = [.837, .85, .933];
  const seam = [.168, .172, .261];
  const insert = [.448, .29, .93];
  const metal = [.59, .62, .73];
  const accent = [.671, .533, 1];

  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const scale = (v, n) => [v[0] * n, v[1] * n, v[2] * n];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]
  ];
  const unit = v => scale(v, 1 / (Math.hypot(...v) || 1));
  const along = (point, axis, distance) => add(point, scale(axis, distance));
  const bounded = (v, min, max) => Math.min(max, Math.max(min, v));

  function frames(angles) {
    // Rx(alpha) Tx(a) Rz(q + offset) Tz(d), using the lab FK's mm and degrees.
    let current = {p: origin, x: xyz[0], y: xyz[1], z: xyz[2]};
    return dh.map(([alpha, a, d, offset], i) => {
      const C = Math.cos(alpha * radians), S = Math.sin(alpha * radians);
      const theta = (angles[i] * dhSigns[i] + offset) * radians;
      const c = Math.cos(theta), s = Math.sin(theta);
      const {p, x, y, z} = current;
      const twistedY = add(scale(y, C), scale(z, S));
      const axis = add(scale(y, -S), scale(z, C));
      current = {
        p: add(along(p, x, a), scale(axis, d)),
        x: add(scale(x, c), scale(twistedY, s)),
        y: add(scale(x, -s), scale(twistedY, c)),
        z: axis
      };
      return current;
    });
  }

  const keyLight = unit([.3, .7, 1]);
  const fillLight = unit([-.75, -.45, .3]);
  function triangle(vertices, a, b, c, material, normals) {
    const face = unit(cross(sub(b, a), sub(c, a)));
    [a, b, c].forEach((p, i) => {
      const normal = normals ? normals[i] : face;
      const d = dot(normal,keyLight), f = dot(normal,fillLight);
      const light = .535 + .455 * Math.max(0,d) + .226 * Math.max(0,f);
      const glint = .16*Math.pow(Math.max(0,d),14) + .15*Math.pow(Math.max(0,f),10);
      vertices.push(...p, ...material.map((v,k) => Math.min(1, v * light + glint + (k===2 ? .05:0)*(1-d))));
    });
  }

  // The meridian uses [fraction of length, radius in mm] with smooth radial normals.
  function lathe(vertices, start, end, meridian, color, hint = xyz[0], sides = 24) {
    const edge = sub(end, start);
    const z = unit(edge);
    const fallback = Math.abs(z[2]) < .95 ? xyz[2] : xyz[0];
    const reference = Math.abs(dot(hint, z)) < .95 ? hint : fallback;
    const y = unit(cross(z, reference)), x = cross(y, z);
    const radials = Array.from({length: sides}, (_, i) => {
      const t = i * 2 * Math.PI / sides;
      return add(scale(x, Math.cos(t)), scale(y, Math.sin(t)));
    });
    const sections = meridian.map(([offset, radius]) => {
      const center = add(start, scale(edge, offset));
      return {center, ring: radials.map(r => along(center, r, radius))};
    });
    for (let i = 1; i < sections.length; i++) {
      const a = sections[i - 1].ring, b = sections[i].ring;
      const [u1, r1] = meridian[i - 1], [u2, r2] = meridian[i];
      const length = (u2 - u1) * Math.hypot(...edge);
      const normals = radials.map(r => unit(add(scale(r, length), scale(z, r1 - r2))));
      for (let j = 0; j < sides; j++) {
        const k = (j + 1) % sides;
        triangle(vertices, a[j], a[k], b[k], color, [normals[j], normals[k], normals[k]]);
        triangle(vertices, a[j], b[k], b[j], color, [normals[j], normals[k], normals[j]]);
      }
    }
    const first = sections[0], last = sections[sections.length - 1];
    for (let j = 0; j < sides; j++) {
      const k = (j + 1) % sides;
      triangle(vertices, first.center, first.ring[k], first.ring[j], color);
      triangle(vertices, last.center, last.ring[j], last.ring[k], color);
    }
  }

  function cylinder(vertices, from, to, radius, material, hint, sides) {
    lathe(vertices, from, to, [[0, radius], [1, radius]], material, hint, sides);
  }
  function segment(vertices, start, end, radius, material, hint) {
    lathe(vertices, start, end, [
      [0, radius * .74], [.11, radius * .97], [.20, radius],
      [.80, radius], [.89, radius * .97], [1, radius * .74]
    ], material, hint);
  }

  function boltCircle(vertices, center, x, y, z, radius, count, boltRadius) {
    for (let i = 0; i < count; i++) {
      const angle = (i + .3) * 2 * Math.PI / count;
      const p = add(along(center, x, Math.cos(angle) * radius), scale(y, Math.sin(angle) * radius));
      cylinder(vertices, p, along(p, z, 2.4), boltRadius, seam, x, 6);
    }
  }

  function motor(vertices, p, {x, y, z}, radius, halfLength) {
    const start = along(p, z, -halfLength);
    const end = along(p, z, halfLength);
    lathe(vertices, start, end, [
      [0, radius * .79], [.06, radius * .91], [.15, radius * .98],
      [.25, radius], [.75, radius], [.85, radius * .98], [.94, radius * .91], [1, radius * .79]
    ], casting, x);
    for (const direction of [-1, 1]) {
      const n = scale(z, direction), cap = along(p, n, halfLength);
      cylinder(vertices, cap, along(cap, n, 2), radius * .78, seam, x);
      cylinder(vertices, along(cap, n, 2), along(cap, n, 6), radius * .71, insert, x);
      cylinder(vertices, along(cap, n, 6), along(cap, n, 6.8), radius * .40, accent, x);
      cylinder(vertices, along(cap, n, 6.8), along(cap, n, 7.5), radius * .34, insert, x);
      boltCircle(vertices, along(cap, n, 6), x, y, n, radius * .54, 4, radius * .055);
    }
  }

  function armTube(vertices, start, end, r1, r2, hint) {
    lathe(vertices, start, end, [
      [0, r1], [.07, r1], [.14, r1 * .82], [.84, r2 * .84], [.93, r2], [1, r2]
    ], shell, hint);
    const edge = sub(end, start);
    for (const [fraction, radius] of [[.056, r1], [.943, r2]]) {
      cylinder(vertices, along(start, edge, fraction), along(start, edge, fraction + .030),
        radius + .5, insert, hint);
    }
  }

  // The DH frame is at the far end of a wrist link. Put its label on
  // the rotary seam instead, with a witness mark on the rotating side.
  function wristSeam(mesh, {p,x,z}, offset, radius) {
    const center = along(p, z, -offset);
    cylinder(mesh, along(center,z,-5), along(center,z,5), radius+1, seam, x);
    cylinder(mesh, along(center,z,4), along(center,z,7), radius+1.5, insert, x);
    const mark = along(center, x, radius);
    cylinder(mesh, along(mark,z,7), along(mark,z,24), 3, accent, x, 8);
    return center;
  }

  function armScene(angles) {
    const mesh = [];
    if (!angles) return {mesh: new Float32Array(0), markers: [], flange: null};

    const [j1, j2, j3, j4, j5, j6] = frames(angles);
    // Physical casting centres slide along the same joint axes. The drawing in the
    // experiment guide gives the 180 mm pedestal, 182 mm shoulder and 155 mm elbow
    // offsets. They never alter the FK flange coordinates or orientation.
    const foot = [0, 0, floor], column = [0, 0, -124];
    const shoulder = along(j2.p, j2.z, 182);
    const innerElbow = along(j3.p, j3.z, 182);
    const outerElbow = along(j3.p, j3.z, 27);
    const innerWrist = along(j4.p, j4.z, -164);

    lathe(mesh, foot, column, [
      [0, 80], [.13, 80], [.20, 75], [.51, 58], [.73, 55], [1, 56]
    ], casting, xyz[0], 36);
    boltCircle(mesh, along(foot, j1.z, 10), xyz[0], xyz[1], xyz[2], 68, 6, 3.6);
    cylinder(mesh, column, along(column, j1.z, 9), 57, seam, j1.x, 36);
    cylinder(mesh, along(column, j1.z, 8), along(column, j1.z, 15), 59, insert, j1.x, 36);
    segment(mesh, along(column, j1.z, 14), along(j2.p, j1.z, 33), 61, casting, j1.x);
    segment(mesh, along(j2.p, j2.z, -45), along(shoulder, j2.z, -14), 57, shell, j2.x);
    motor(mesh, shoulder, j2, 61, 44);

    armTube(mesh, along(shoulder, j2.x, 47), along(innerElbow, j2.x, -46), 56, 48, j2.z);
    segment(mesh, along(innerElbow, j3.z, 47), along(outerElbow, j3.z, 13), 53, shell, j3.x);
    motor(mesh, outerElbow, j3, 53, 42);
    armTube(mesh, along(outerElbow, j3.x, 41), along(innerWrist, j3.x, -39), 50, 42, j3.z);

    segment(mesh, along(innerWrist, j4.z, -44), along(j4.p, j4.z, -9), 44, shell, j4.x);
    motor(mesh, j4.p, j4, 44, 36);
    segment(mesh, along(j4.p, j5.z, -30), along(j5.p, j5.z, -11), 42, shell, j5.x);
    motor(mesh, j5.p, j5, 42, 33);
    segment(mesh, along(j5.p, j6.z, -30), along(j6.p, j6.z, -28), 39, shell, j6.x);

    const end = distance => along(j6.p, j6.z, distance);
    cylinder(mesh, end(-36), end(-17), 38, seam, j6.x);
    cylinder(mesh, end(-28), end(-23), 38.5, accent, j6.x);
    lathe(mesh, end(-19), end(0), [[0, 35], [.25, 39], [.78, 39], [1, 35]], metal, j6.x);
    cylinder(mesh, end(0), end(.4), 18, seam, j6.x);
    cylinder(mesh, end(.4), end(.7), 11, insert, j6.x);
    boltCircle(mesh, end(.3), j6.x, j6.y, j6.z, 26, 4, 3);
    const markers = [along(column, j1.z, 12), shoulder, outerElbow,
      wristSeam(mesh, j4, 82, 44), wristSeam(mesh, j5, 82, 42), wristSeam(mesh, j6, 72, 39)];
    return {mesh: new Float32Array(mesh), markers, flange: j6};
  }

  // Ground remains registered to the same perspective camera in both renderers.
  function ground(g,view,width,height,scene){
    const night=isNight();
    g.clearRect(0,0,width,height);
    const horizon=view.project([0,0,floor]);
    if(!horizon)return;
    g.save();
    if(document.getElementById("showGrid")?.getAttribute("aria-pressed")!=="false")for(let i=-2200;i<=2200;i+=100){
      const major=i%500===0;
      const ink=night?(major?"#9895e747":"#9691ec26"):(major?"#8e94c469":"#949dca42");
      for(let [a,b] of [[[-2200,i,floor],[2200,i,floor]],[[i,-2200,floor],[i,2200,floor]]]){
        let p=view.cameraPoint(...a),q=view.cameraPoint(...b);
        if(p[2]<near && q[2]<near) continue;
        if(p[2]<near)p=along(p,sub(q,p),(near-p[2])/(q[2]-p[2]));
        if(q[2]<near)q=along(q,sub(p,q),(near-q[2])/(p[2]-q[2]));
        line(g,view.screen(p),view.screen(q),ink,major?1:.72);
      }
    }
    // Fade distant grid lines near the horizon.
    const fade=g.createLinearGradient(0,0,0,height);
    fade.addColorStop(0,"#0000");fade.addColorStop(.25,"#0001");
    fade.addColorStop(.72,"#000e");fade.addColorStop(1,"#000b");
    g.globalCompositeOperation="destination-in";g.fillStyle=fade;g.fillRect(0,0,width,height);
    g.restore();
    if(!scene.flange)return;
    const radius=Math.max(8,110*lens*height/(2*view.cameraPoint(0,0,floor)[2]));
    function shadow(point,w,h,color){
      g.save();g.translate(...point);g.scale(w,h);
      const grad=g.createRadialGradient(0,0,0,0,0,1);
      grad.addColorStop(0,color);grad.addColorStop(1,"#33328100");
      g.fillStyle=grad;g.fillRect(-1,-1,2,2);g.restore();
    }
    shadow(horizon,3.4*radius,1.1*radius,night?"#060711aa":"#52508554");
    shadow(horizon,1.28*radius,radius*.43,night?"#020315ff":"#27224bb8");
  }

  function basis({yaw, pitch}) {
    const normal = [Math.cos(yaw) * Math.cos(pitch), Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch)];
    const forward = scale(normal, -1), right = unit(cross(forward, xyz[2]));
    return {normal, forward, right, up: cross(right, forward)};
  }

  function fittedCamera(scene) {
    if (!scene.flange) return {...defaultCamera};
    const {normal, right, up} = basis(defaultCamera);
    const points = [];
    for (let i = 0; i < scene.mesh.length; i += 6) {
      points.push([scene.mesh[i], scene.mesh[i + 1], scene.mesh[i + 2]]);
    }
    const {p, x, y, z} = scene.flange;
    [x, y, z].forEach(axis => points.push(along(p, axis, 89)));
    const minimum = [Infinity, Infinity, Infinity], maximum = [-Infinity, -Infinity, -Infinity];
    const projected = points.map(point => {
      const local = [dot(point, right), dot(point, up), dot(point, normal)];
      local.forEach((value, i) => {
        minimum[i] = Math.min(minimum[i], value);
        maximum[i] = Math.max(maximum[i], value);
      });
      return local;
    });
    const middle = minimum.map((value, i) => (value + maximum[i]) / 2);
    const center = add(add(scale(right, middle[0]), scale(up, middle[1])), scale(normal, middle[2]));
    const radius = projected.reduce((required, [u, v, depth]) => Math.max(required,
      depth - middle[2] + lens * Math.max(Math.abs(u - middle[0]) / .82, Math.abs(v - middle[1]) / .826)
    ), 1190);
    return {...defaultCamera, center, radius};
  }

  function viewFor(camera, width, height) {
    const {center, radius, zoom} = camera;
    const {normal, forward, right, up} = basis(camera);
    const aspect = width / height;
    const distance = radius / (zoom * Math.min(1, aspect / 1.12));
    const eye = along(center, normal, distance);
    function cameraPoint(x, y, z) {
      const delta = [x - eye[0], y - eye[1], z - eye[2]];
      return [dot(right, delta), dot(up, delta), dot(forward, delta)];
    }
    function screen([x, y, depth]) {
      return [width / 2 + x * lens * height / (2 * depth), height / 2 - y * lens * height / (2 * depth)];
    }
    function project(p) {
      const point = cameraPoint(...p);
      return point[2] > near && point[2] < far ? screen(point) : null;
    }
    return {aspect, eye, forward, right, up, cameraPoint, screen, project};
  }

  function createWebGL(canvas) {
    let gl;
    try {
      gl = canvas.getContext("webgl", {alpha: true, antialias: true, depth: true});
    } catch {
      return null;
    }
    if (!gl) return null;

    function shader(type, source) {
      const stage = gl.createShader(type);
      gl.shaderSource(stage, source);
      gl.compileShader(stage);
      if (!gl.getShaderParameter(stage, gl.COMPILE_STATUS)) {
        gl.deleteShader(stage);
        return null;
      }
      return stage;
    }
    const vertex = shader(gl.VERTEX_SHADER, `
      attribute vec3 aPosition;
      attribute vec3 aColor;
      uniform vec3 uEye, uForward, uRight, uUp;
      uniform vec4 uProjection;
      varying vec3 vColor;
      void main() {
        vec3 delta = aPosition - uEye;
        float depth = dot(uForward, delta);
        gl_Position = vec4(dot(uRight, delta) * uProjection.x,
                           dot(uUp, delta) * uProjection.y,
                           depth * uProjection.z + uProjection.w, depth);
        vColor = aColor;
      }`);
    const fragment = shader(gl.FRAGMENT_SHADER, `
      precision mediump float;
      varying vec3 vColor;
      void main() { gl_FragColor = vec4(vColor, 1.0); }`);
    if (!vertex || !fragment) return null;
    const program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;

    const position = gl.getAttribLocation(program, "aPosition");
    const color = gl.getAttribLocation(program, "aColor");
    const eye = gl.getUniformLocation(program, "uEye");
    const forward = gl.getUniformLocation(program, "uForward");
    const right = gl.getUniformLocation(program, "uRight");
    const up = gl.getUniformLocation(program, "uUp");
    const projection = gl.getUniformLocation(program, "uProjection");
    const bodyBuffer = gl.createBuffer();

    let uploaded;

    function drawBuffer(buffer, mode, length) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.vertexAttribPointer(position, 3, gl.FLOAT, false, 24, 0);
      gl.vertexAttribPointer(color, 3, gl.FLOAT, false, 24, 12);
      gl.drawArrays(mode, 0, length / 6);
    }

    return {
      draw(view, scene) {
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.enable(gl.DEPTH_TEST);
        gl.enable(gl.CULL_FACE);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.useProgram(program);
        gl.enableVertexAttribArray(position);
        gl.enableVertexAttribArray(color);
        gl.uniform3fv(eye, view.eye);
        gl.uniform3fv(forward, view.forward);
        gl.uniform3fv(right, view.right);
        gl.uniform3fv(up, view.up);
        gl.uniform4f(projection, lens / view.aspect, lens, (far + near) / (far - near), -2 * far * near / (far - near));

        if (uploaded !== scene.mesh) {
          gl.bindBuffer(gl.ARRAY_BUFFER, bodyBuffer);
          gl.bufferData(gl.ARRAY_BUFFER, scene.mesh, gl.DYNAMIC_DRAW);
          uploaded = scene.mesh;
        }
        if (scene.mesh.length) drawBuffer(bodyBuffer, gl.TRIANGLES, scene.mesh.length);
      }
    };
  }

  const cssColor = rgb => "rgb(" + rgb.map(v => Math.round(255 * v)).join(",") + ")";
  function line(g, a, b, color, width) {
    g.beginPath();
    g.moveTo(...a);
    g.lineTo(...b);
    g.strokeStyle = color;
    g.lineWidth = width;
    g.stroke();
  }

  function drawSoftware(g, view, mesh) {
    const faces = [];
    for (let i = 0; i < mesh.length; i += 18) {
      const a = view.cameraPoint(mesh[i], mesh[i + 1], mesh[i + 2]);
      const b = view.cameraPoint(mesh[i + 6], mesh[i + 7], mesh[i + 8]);
      const c = view.cameraPoint(mesh[i + 12], mesh[i + 13], mesh[i + 14]);
      if (Math.min(a[2], b[2], c[2]) <= near) continue;
      const p = view.screen(a), q = view.screen(b), r = view.screen(c);
      if ((q[0] - p[0]) * (r[1] - p[1]) >= (q[1] - p[1]) * (r[0] - p[0])) continue;
      faces.push({p, q, r, i, depth: a[2] + b[2] + c[2]});
    }
    faces.sort((a, b) => b.depth - a.depth);
    for (const {p, q, r, i} of faces) {
      g.beginPath();
      g.moveTo(...p);
      g.lineTo(...q);
      g.lineTo(...r);
      g.closePath();
      g.fillStyle = cssColor([3, 4, 5].map(c => (mesh[i + c] + mesh[i + c + 6] + mesh[i + c + 12]) / 3));
      g.fill();
    }
  }

  function arrow(g, a, b, color, label) {
    const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const size = 4;
    line(g, a, b, isNight()?"#131426":"#f8f8ff", 3.6);
    line(g, a, b, color, 1.6);
    g.beginPath();
    g.moveTo(...b);
    for (const delta of [.52, -.52]) {
      g.lineTo(b[0] - Math.cos(angle + delta) * size, b[1] - Math.sin(angle + delta) * size);
    }
    g.closePath();
    g.fillStyle = color;
    g.fill();
    g.strokeStyle = isNight()?"#131426":"#f8f8ff";
    g.lineWidth = 2.6;
    g.strokeText(label, b[0] + 5, b[1]);
    g.fillText(label, b[0] + 5, b[1]);
  }

  const labelSpots = [
    [-32, 12], [32, 10], [-28, -18], [28, -16], [37, 20], [-39, -22], [0, -26], [0, 28],
    [-48, 0], [48, 0], [-30, 36], [30, 36], [-30, -36], [30, -36]
  ];
  function drawGuide(g, view, scene, width, height) {
    g.lineCap = "round";
    g.lineJoin = "round";
    g.font = "600 11px Consolas, monospace";
    g.textBaseline = "middle";
    const reserved = [];
    const compass = [37, height - 31];
    const axesVisible=document.getElementById("showAxes")?.getAttribute("aria-pressed")!=="false";
    if(axesVisible)xyz.forEach((axis, i) => {
      const point = [compass[0] + dot(view.right, axis) * 21, compass[1] - dot(view.up, axis) * 21];
      arrow(g, compass, point, axisColors[i], "XYZ"[i]);
    });
    const flange = scene.flange;
    const tip = flange && view.project(flange.p);
    if (tip && axesVisible) {
      [flange.x, flange.y, flange.z].forEach((axis, i) => {
        const end = view.project(along(flange.p, axis, 89));
        if (!end) return;
        arrow(g, tip, end, axisColors[i], "XYZ"[i]);
        reserved.push([end[0] + 7, end[1]]);
      });
      reserved.push(tip);
    }
    if(document.getElementById("labels")?.getAttribute("aria-pressed")==="false")return;
    scene.markers.forEach((marker, i) => {
      const pin = view.project(marker);
      if (!pin || pin[0] < 0 || pin[0] > width || pin[1] < 0 || pin[1] > height) return;
      const anchor = labelSpots.map(([dx, dy]) => [pin[0] + dx, pin[1] + dy]).find(([x, y]) =>
        x > 15 && x < width - 15 && y > 28 && y < height - 22 &&
        reserved.every(([rx, ry]) => Math.abs(rx - x) > 24 || Math.abs(ry - y) > 15));
      if (!anchor) return;
      reserved.push(anchor);
      const [x, y] = anchor;
      line(g, anchor, pin, isNight()?"#c6bcef":"#7767c5", 1.1);
      g.fillStyle = isNight()?"#e3dcff":"#6245da";
      g.beginPath();
      g.arc(...pin, 2, 0, 2 * Math.PI);
      g.fill();
      g.fillStyle = isNight()?"#262443fa":"#ffffffef";
      g.strokeStyle = isNight()?"#8478ce":"#b6abeb";
      g.lineWidth = 1;g.beginPath();
      if(g.roundRect)g.roundRect(x-12,y-8,24,16,4);else g.rect(x-12,y-8,24,16);
      g.fill();g.stroke();
      g.fillStyle = isNight()?"#e5e2ff":"#513cb1";
      g.fillText("J" + (i + 1), x - 6, y + .5);
    });
  }

  let currentView;
  function initialize() {
    const canvas = document.getElementById("robot");
    if (!canvas?.parentElement) return null;
    const overlay = document.createElement("canvas");
    overlay.setAttribute("aria-hidden", "true");
    Object.assign(overlay.style, {position: "absolute", inset: "0", width: "100%", height: "100%", pointerEvents: "none"});
    canvas.after(overlay);
    canvas.style.touchAction = "none";
    canvas.style.cursor = "grab";
    const base = document.createElement("canvas");
    base.setAttribute("aria-hidden","true");
    base.className="gridFloor";canvas.before(base);
    const gridContext=base.getContext("2d");
    if (!canvas.hasAttribute("tabindex")) canvas.tabIndex = 0;
    const guide = overlay.getContext("2d");
    let renderer = createWebGL(canvas);
    let angles = null, scene = armScene(null), camera = {...defaultCamera};
    let scheduled = false, viewpointChosen = false;

    function draw() {
      scheduled = false;
      const {width, height} = canvas.getBoundingClientRect();
      if (!width || !height) return;
      const dpr = Math.min(2,Math.max(1.5,window.devicePixelRatio || 1));
      for (const layer of [base, canvas, overlay]) {
        const w = Math.round(width * dpr), h = Math.round(height * dpr);
        if (layer.width !== w || layer.height !== h) {
          layer.width = w;
          layer.height = h;
        }
      }
      const view = viewFor(camera, width, height);
      if(gridContext){
        gridContext.setTransform(dpr,0,0,dpr,0,0);ground(gridContext,view,width,height,scene);
      }
      renderer?.draw(view, scene);
      if (!guide) return;
      guide.setTransform(dpr, 0, 0, dpr, 0, 0);
      guide.clearRect(0, 0, width, height);
      if (!renderer) drawSoftware(guide, view, scene.mesh);
      drawGuide(guide, view, scene, width, height);
      window.Planner?.overlay(guide,view,width,height);
    }
    function schedule() {
      if (scheduled) return;
      scheduled = true;
      window.requestAnimationFrame(draw);
    }
    function reset() {
      camera = fittedCamera(scene);
      viewpointChosen = !!angles;
      schedule();
    }
    function orbit(dx, dy) {
      viewpointChosen = true;
      camera.yaw -= dx * .009;
      camera.pitch = bounded(camera.pitch + dy * .009, -.15, 1.48);
      schedule();
    }
    function zoomBy(factor) {
      viewpointChosen = true;
      camera.zoom = bounded(camera.zoom * factor, .42, 4);
      schedule();
    }

    function setView(preset,center){
      viewpointChosen=true;
      if(preset==="focus"&&center){camera.center=center.slice(0,3);camera.zoom=1.8;}
      else if(preset){
        const [yaw,pitch]={front:[-Math.PI/2,0],top:[-Math.PI/2,Math.PI/2-.00001],side:[0,0],iso:[Math.PI/4,Math.asin(1/Math.sqrt(3))]}[preset];
        Object.assign(camera,{yaw,pitch});
      }
      schedule();
    }
    function pan(dx,dy){
      const {right,up}=basis(camera);
      const k=2*camera.radius/(lens*camera.zoom*Math.min(canvas.clientHeight,canvas.clientWidth/1.12));
      camera.center=along(along(camera.center,right,-dx*k),up,dy*k);
      viewpointChosen=true;schedule();
    }
    let startAt;
    const pointers = new Map();
    const distance = ([a, b]) => Math.hypot(a.x - b.x, a.y - b.y);
    canvas.addEventListener("pointerdown", event => {
      if (![0,1].includes(event.button) || pointers.size === 2) return;
      if(event.button===1)event.preventDefault();
      startAt=pointers.size||event.button?null:[event.clientX,event.clientY];
      pointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
      canvas.setPointerCapture(event.pointerId);
      canvas.style.cursor = "grabbing";
    });
    canvas.addEventListener("pointermove", event => {
      const previous = pointers.get(event.pointerId);
      if (!previous) return;
      const pinch = pointers.size === 2;
      const oldDistance = pinch ? distance(pointers.values()) : 0;
      const current = {x: event.clientX, y: event.clientY};
      pointers.set(event.pointerId, current);
      if (pinch) {
        if (oldDistance > 5) zoomBy(distance(pointers.values()) / oldDistance);
      } else {
        (event.shiftKey||event.buttons===4?pan:orbit)(current.x - previous.x, current.y - previous.y);
      }
    });
    function release(event) {
      if(event.type==="pointerup"&&startAt&&Math.hypot(event.clientX-startAt[0],event.clientY-startAt[1])<4){
        const rect=canvas.getBoundingClientRect();
        window.Planner?.pick(event.clientX-rect.left,event.clientY-rect.top,event);
      }
      startAt=null;pointers.delete(event.pointerId);
      if (!pointers.size) canvas.style.cursor = "grab";
    }
    ["pointerup", "pointercancel", "lostpointercapture"].forEach(type => canvas.addEventListener(type, release));
    canvas.addEventListener("wheel", event => {
      event.preventDefault();
      const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 180 : 1;
      zoomBy(Math.exp(-event.deltaY * units * .0014));
    }, {passive: false});
    canvas.addEventListener("dblclick", ()=>window.Planner?.focus());
    canvas.addEventListener("keydown", event => {
      switch (event.key) {
        case "ArrowLeft": orbit(-18, 0); break;
        case "ArrowRight": orbit(18, 0); break;
        case "ArrowUp": orbit(0, -18); break;
        case "ArrowDown": orbit(0, 18); break;
        case "+": case "=": zoomBy(1.12); break;
        case "-": zoomBy(1 / 1.12); break;
        case "Home": reset(); break;
        default: return;
      }
      event.preventDefault();
    });
    canvas.addEventListener("webglcontextlost", event => {
      event.preventDefault();
      renderer = null;
      schedule();
    });
    canvas.addEventListener("webglcontextrestored", () => {
      renderer = createWebGL(canvas);
      schedule();
    });
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(schedule);
      observer.observe(canvas);
    }
    window.addEventListener("resize", schedule);
    window.addEventListener("studioDisplay", schedule);
    document.getElementById("zoomIn")?.addEventListener("click",()=>zoomBy(1.15));
    document.getElementById("zoomOut")?.addEventListener("click",()=>zoomBy(1/1.15));
    schedule();
    return {
      reset,setView,
      render(value) {
        const next = Array.isArray(value) && value.length === 6 ? [...value] : null;
        const feedback = next?.every(Number.isFinite) ? next : null;
        if (feedback ? angles && feedback.every((angle, i) => angle === angles[i]) : !angles) return;
        angles = feedback;
        scene = armScene(angles);
        if (!viewpointChosen && feedback) {
          camera = fittedCamera(scene);
          viewpointChosen = true;
        }
        schedule();
      }
    };
  }

  window.RobotView = {
    setView:(preset,center)=>currentView?.setView(preset,center),
    pose(q) {
      const {p,x,y,z} = frames(q)[5];
      const cb = Math.hypot(x[0], x[1]);
      const a = cb < 1e-12 ? 0 : Math.atan2(y[2], z[2]);
      const b = Math.atan2(-x[2], cb);
      const c = cb < 1e-12 ? Math.atan2(-y[0], y[1]) : Math.atan2(x[1], x[0]);
      return [...p, a / radians, b / radians, c / radians];
    },
    render(value) {
      currentView ??= initialize();
      currentView?.render(value);
    },
    reset() {
      currentView ??= initialize();
      currentView?.reset();
    }
  };
})();
