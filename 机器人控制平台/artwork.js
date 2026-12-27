"use strict";

// All coordinates returned to the drawing editor are normalized to its paper.
const Artwork = (() => {
  function lettering(text, characters, width, height) {
    const rows = text.trim().split(/\r?\n/).map(line => Array.from(line.trim()));
    const columns = Math.max(...rows.map(row => row.length));
    const letters = rows.flat().filter(c => !/\s/.test(c));
    if (!letters.length) throw Error("请先输入汉字。");
    if (letters.length > 32 || columns > 32 || rows.length > 8)
      throw Error("每次最多排版 32 个字、8 行。");
    const missing = [...new Set(letters.filter(c => !characters[c]))];
    if (missing.length) throw Error("字库暂不支持：" + missing.join("、"));
    const cell = 0.92*Math.min(width/columns, height/rows.length);
    const strokes = [];
    rows.forEach((row,j) => row.forEach((c,i) => {
      if (/\s/.test(c)) return;
      for (const stroke of characters[c]) {
        strokes.push(stroke.map(([x,y]) => [
          0.5 + (i-row.length/2+x/1024)*cell/width,
          0.5 + (j-rows.length/2+(900-y)/1024)*cell/height
        ]));
      }
    }));
    return strokes;
  }

  function geometry(node) {
    const attr = (key, fallback=0) => {
      const raw = node.getAttribute(key);
      if (raw === null) return fallback;
      const value = Number(raw.trim().replace(/px$/,""));
      if (!Number.isFinite(value)) throw Error("SVG 尺寸请使用数字或 px。");
      return value;
    };
    const tag = node.localName;
    if (tag === "path") return node.getAttribute("d") || "";
    if (tag === "line") return "M"+[attr("x1"),attr("y1")]+"L"+[attr("x2"),attr("y2")];
    if (tag === "polygon" || tag === "polyline") {
      const points = node.getAttribute("points") || "";
      if (/[^\d.,+eE\s-]/.test(points)) throw Error("SVG 折线坐标格式无效。");
      return "M"+points+(tag==="polygon"?"Z":"");
    }
    if (tag === "rect") {
      const x=attr("x"), y=attr("y"), w=attr("width"), h=attr("height");
      if (w<=0 || h<=0) throw Error("矩形宽高须为正数。");
      const a=Math.min(w/2,attr("rx",attr("ry"))), b=Math.min(h/2,attr("ry",attr("rx")));
      if (!a || !b) return "M"+[x,y]+"h"+w+"v"+h+"h"+(-w)+"Z";
      const arc="a"+[a,b,0,0,1]+",";
      return "M"+[x+a,y]+"h"+(w-2*a)+arc+[a,b]+"v"+(h-2*b)+arc+[-a,b]+
        "h"+(2*a-w)+arc+[-a,-b]+"v"+(2*b-h)+arc+[a,-b]+"Z";
    }
    if (tag === "circle" || tag === "ellipse") {
      const x=attr("cx"), y=attr("cy"), a=attr("rx",attr("r")), b=attr("ry",attr("r"));
      if (a<=0 || b<=0) throw Error("椭圆半径须为正数。");
      const arc="A"+[a,b,0,0,1]+",";
      return "M"+[x-a,y]+arc+[x+a,y]+arc+[x-a,y]+"Z";
    }
    throw Error("不支持 SVG 元素 "+tag+"，请先转为普通路径。");
  }

  function bezierExtrema(values) {
    const d0=values[1]-values[0], d1=values[2]-values[1];
    if (values.length===3) return d0===d1 ? [] : [d0/(d0-d1)];

    const d2=values[3]-values[2];
    let a=d0-2*d1+d2, b=2*(d1-d0), c=d0;
    if (!a) return b ? [-c/b] : [];
    const scale=Math.max(Math.abs(a),Math.abs(b),Math.abs(c));
    a/=scale;b/=scale;c/=scale;
    const discriminant=b*b-4*a*c;
    if (discriminant<0) return [];
    const root=Math.sqrt(discriminant);
    // Calculate the two roots without subtracting nearly equal values.
    const q=-(b+(b<0 ? -root : root))/2;
    return q ? [q/a,c/q] : [-b/(2*a)];
  }

  function bezierAt(values,t) {
    while (values.length>1) {
      values=values.slice(1).map((value,i)=>(1-t)*values[i]+t*value);
    }
    return values[0];
  }

  function svg(text,width,height) {
    if (text.length>1048576 || /<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(text))
      throw Error("仅支持 1 MB 以内、无外部声明的 SVG。");
    // The parsed document is never inserted into the live page.
    const doc=new DOMParser().parseFromString(text,"image/svg+xml");
    const root=doc.documentElement;
    if (root.localName!=="svg" || doc.querySelector("parsererror")) throw Error("SVG 文件格式错误。");
    const paths=[];
    let commands=0, xmin=Infinity, xmax=-Infinity, ymin=Infinity, ymax=-Infinity;
    function include([x,y]) {
      xmin=Math.min(xmin,x);xmax=Math.max(xmax,x);ymin=Math.min(ymin,y);ymax=Math.max(ymax,y);
    }
    function includeSegment(start,controls) {
      include(start);
      include(controls[controls.length-1]);
      if (controls.length===1) return;
      const curve=[start,...controls];
      // Find extrema in paper axes after applying the SVG transform.
      const xs=curve.map(p=>p[0]), ys=curve.map(p=>p[1]);
      for (const t of [...bezierExtrema(xs),...bezierExtrema(ys)]) {
        if (t>0 && t<1) include([bezierAt(xs,t),bezierAt(ys,t)]);
      }
    }
    function visit(node,parent,depth) {
      if (depth>32) throw Error("SVG 嵌套过深。");
      if (["title","desc","metadata","defs"].includes(node.localName)) return;
      if (node.getAttribute("display")==="none" || node.getAttribute("visibility")==="hidden" ||
          /display\s*:\s*none|visibility\s*:\s*hidden/i.test(node.getAttribute("style")||"")) return;
      if (node.hasAttribute("clip-path") || node.hasAttribute("mask") ||
          /(?:transform|clip-path|mask)\s*:/i.test(node.getAttribute("style")||""))
        throw Error("请先将 SVG 剪裁、蒙版和样式变换转换为路径。");
      let matrix=parent;
      if (node.hasAttribute("transform")) {
        const g=document.createElementNS("http://www.w3.org/2000/svg","g");
        g.setAttribute("transform",node.getAttribute("transform"));
        const tr=g.transform.baseVal.consolidate();
        if (!tr) throw Error("SVG 变换无效。");
        matrix=parent.multiply(tr.matrix);
      }
      if (node===root || node.localName==="g") {
        for (const child of node.children) visit(child,matrix,depth+1);
        return;
      }
      const path=window.SvgPath(geometry(node));
      if (path.err) throw Error("SVG 路径无效："+path.err);
      let stroke, current, hasDrawing, x=0, y=0, startX=0, startY=0;
      const point=(u,v)=>{
        const {x,y}=matrix.transformPoint({x:u,y:v});
        if (!Number.isFinite(x+y) || Math.max(Math.abs(x),Math.abs(y))>1e10) throw Error("SVG 坐标越界。");
        return [x,y];
      };
      for (const [op,...args] of path.abs().unshort().unarc().segments) {
        if (++commands>20000) throw Error("SVG 指令过多，请简化后导入。");
        if (op==="M") {
          startX=x=args[0];startY=y=args[1];current=point(x,y);
          stroke=[[current]];hasDrawing=false;
        } else if (op==="Z" || op==="z") {
          if (hasDrawing) stroke.push(stroke[0]);
          current=stroke[0][0];
          x=startX;y=startY;
        } else {
          if (op==="H") args.push(y);
          if (op==="V") args.unshift(x);
          const controls=[];
          for (let i=0;i<args.length;i+=2) controls.push(point(args[i],args[i+1]));
          if (controls.some(([a,b])=>a!==current[0] || b!==current[1])) {
            includeSegment(current,controls);
            if (!hasDrawing) paths.push(stroke);
            hasDrawing=true;
          }
          stroke.push(controls);
          current=controls[controls.length-1];
          x=args[args.length-2];y=args[args.length-1];
        }
      }
    }
    visit(root,new DOMMatrix(),0);
    const dx=xmax-xmin, dy=ymax-ymin;
    if (!(dx>0 || dy>0)) throw Error("SVG 中没有可绘制的路径。");
    const scale=.92*Math.min(width/dx,height/dy);
    const map=([x,y])=>[(x-xmin-dx/2)*scale,(y-ymin-dy/2)*scale];
    let count=0;
    const strokes=[];
    for (const path of paths) {
      if (path.length<2) continue;
      const points=[];
      function append(p) {
        if (++count>20000) throw Error("SVG 采样超过 20000 点，请先简化。");
        points.push(p);
      }
      // Subdivide in millimetres until the control polygon is close to the chord.
      function flatten(curve,depth) {
        const [x,y]=curve[0], [ex,ey]=curve[curve.length-1], u=ex-x, v=ey-y;
        if (curve.slice(1,-1).every(([a,b])=>{
          const t=Math.max(0,Math.min(1,((a-x)*u+(b-y)*v)/(u*u+v*v||1)));
          return Math.hypot(a-x-t*u,b-y-t*v)<=.1;
        })) return append([ex,ey]);
        if (depth>=18) throw Error("SVG 曲线过于复杂。");
        const left=[],right=[];
        while (curve.length) {
          left.push(curve[0]); right.push(curve[curve.length-1]);
          curve=curve.slice(1).map(([a,b],i)=>[(a+curve[i][0])/2,(b+curve[i][1])/2]);
        }
        flatten(left,depth+1);flatten(right.reverse(),depth+1);
      }
      append(map(path[0][0]));
      for (const controls of path.slice(1)) flatten([points[points.length-1],...controls.map(map)],0);
      strokes.push(points.map(([x,y])=>[.5+x/width,.5+y/height]));
    }
    if (!strokes.length) throw Error("SVG 中没有可绘制的路径。");
    return strokes;
  }

  let data;
  async function write(text,width,height) {
    if (!data) data=fetch("/hanzi.json").then(r=>{
      if (!r.ok) throw Error();
      return r.json();
    }).catch(()=>{data=null;throw Error("本地笔画数据读取失败，请检查 hanzi.json。");});
    return lettering(text,(await data).characters,width,height);
  }
  function attach(find,state,commit,notify) {
    const file=find("file"), writeButton=find("write"), importButton=find("svg");
    async function load(source) {
      writeButton.disabled=importButton.disabled=true;
      try {
        const before=state();
        if (before.active) throw Error("请先结束当前笔画。");
        const {width,height}=before;
        if (source && source.size>1048576) throw Error("SVG 文件不能超过 1 MB。");
        const next=source ? svg(await source.text(),width,height)
                          : await write(find("text").value,width,height);
        const now=state();
        if (now.active || now.revision!==before.revision || now.width!==width || now.height!==height)
          throw Error("画布已改变，请重新生成。");
        commit(next);
      } catch (e) { notify(e.message,true); }
      finally { writeButton.disabled=importButton.disabled=false; }
    }
    writeButton.onclick=()=>load(null);
    importButton.onclick=()=>file.click();
    file.onchange=()=>{
      const source=file.files[0]; file.value="";
      if (source) load(source);
    };
  }
  return {lettering,write,svg,attach};
})();
if (typeof module!=="undefined") module.exports=Artwork;
