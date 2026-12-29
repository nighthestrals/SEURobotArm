"use strict";
// Arrangement and input routing only. No controller API calls in this module.
window.Workspace=(()=>{
  const root=document.documentElement,menu=el("displayMenu"),desk=el("desk"),media=matchMedia("(prefers-color-scheme: dark)");
  const query=s=>document.querySelector(s),each=(s,fn)=>document.querySelectorAll(s).forEach(fn);
  const load=(key,fallback)=>{try{return JSON.parse(localStorage.getItem("esturn.ws."+key))??fallback;}catch{return fallback;}};
  const store=(key,value)=>{try{localStorage.setItem("esturn.ws."+key,JSON.stringify(value));}catch{}};
  const pref=Object.assign({skin:"light",layout:"standard",density:"normal",mini:false},load("prefs",{}));
  let sizes=load("panels",{}),active="teach",dock=pageId==="smart"?"smart":"flow",topic="welcome",failedText="",lastNonInput=null;
  const all=()=>pref.layout==="all";
  const visible=id=>all()&&(["teach","library","history"].includes(id)||dock===id&&!sizes.southOff);
  const region=id=>{active=id;};
  const captures=()=>!menu.hidden||!el("ptMenu").hidden||!el("gyhPanel").hidden||root.classList.contains("focusScene");
  const canJog=()=>all()?!sizes.westOff&&!root.classList.contains("focusScene"):pageId==="teach"&&!root.classList.contains("focusScene");
  const arc=()=>editor.selected()?.type==="MOVEC";
  const pressed=(b,on)=>b.setAttribute("aria-pressed",String(on));
  const buddy=query(".buddy"),home=buddy.parentElement;
  function measure(){
    const w=desk.clientWidth||innerWidth,h=desk.clientHeight||innerHeight;
    const clamp=(v,lo,hi)=>Math.max(lo,Math.min(v,hi));
    const narrow=w<1120;
    const minW=narrow?238:276,minE=narrow?270:320;
    const mid=w<1040?304:Math.min(520,w*.34);
    const x=sizes.westOff?0:clamp(Number(sizes.west)||w*.235,minW,Math.min(w*.37,w-mid-16-(sizes.eastOff?0:minE)));
    const y=sizes.eastOff?0:clamp(Number(sizes.east)||w*.266,minE,Math.min(w*.4,w-x-mid-16));
    const z=sizes.southOff?0:clamp(Number(sizes.south)||Math.max(206,h*.335),h<570?134:174,h-(h<570?298:396));
    for(const [key,n] of Object.entries({west:x,east:y,south:z})){
      desk.style.setProperty("--"+key,Math.round(n)+"px");
      desk.style.setProperty("--"+key+"Gap",n?"8px":"0px");
      root.classList.toggle(key+"Off",!n);
      each("[data-panel="+key+"]",b=>pressed(b,!!n));
    }
    desk.classList.toggle("shallow",h-z<484);
    desk.classList.toggle("micro",h-z<390);
    desk.classList.toggle("shortDock",z<195);
    desk.classList.toggle("thinView",w-x-y<490);
    desk.classList.toggle("smallPoints",y<330);
  }
  function panel(k,closed=!sizes[k+"Off"]){
    if(manual.holding()||el("dlg").open)return;
    if(k==="south"&&closed&&dock==="smart")smart.leave();
    sizes[k+"Off"]=closed;
    if(k==="west"&&closed)el("keyboard").checked=false;
    store("panels",sizes);measure();
  }
  function reset(){
    if(manual.holding())return;
    sizes={};store("panels",sizes);measure();
  }
  each("[data-panel]",n=>n.onclick=()=>panel(n.dataset.panel));
  each("[data-grip]",n=>{
    const k=n.dataset.grip;
    n.ondblclick=()=>{delete sizes[k];store("panels",sizes);measure();};
    n.onpointerdown=e=>{
      if(e.button!==0||manual.holding())return;
      e.preventDefault();n.setPointerCapture(e.pointerId);
      const rect=desk.getBoundingClientRect();
      n.onpointermove=ev=>{
        if(!n.hasPointerCapture(ev.pointerId))return;
        sizes[k]=Math.round(k==="south"?rect.bottom-ev.clientY:k==="west"?ev.clientX-rect.left:rect.right-ev.clientX);
        measure();
      };
      n.onlostpointercapture=()=>{n.onpointermove=null;store("panels",sizes);};
    };
  });
  new ResizeObserver(()=>{if(all())measure();}).observe(desk);
  new ResizeObserver(([entry])=>{
    root.style.setProperty("--drive-h",entry.target.offsetHeight+"px");
  }).observe(el("servoPanel"));
  function skin(next){
    pref.skin=next;store("prefs",pref);
    window.studioTheme(next==="auto"?(media.matches?"dark":"light"):next);
    each("[data-skin]",b=>pressed(b,b.dataset.skin===next));
  }
  function density(name){
    pref.density=name;store("prefs",pref);root.dataset.density=name;
    each("[data-density]",b=>pressed(b,b.dataset.density===name));
  }
  function mini(value){
    pref.mini=value;store("prefs",pref);root.classList.toggle("miniGyh",value);pressed(el("miniGyh"),value);
  }
  const hideMenu=()=>{menu.hidden=true;el("displayBtn").setAttribute("aria-expanded","false");};
  function showMenu(){
    if(el("dlg").open||manual.holding())return;
    if(!menu.hidden)return hideMenu();
    menu.hidden=false;el("displayBtn").setAttribute("aria-expanded","true");
    menu.style.left=Math.max(6,Math.min(innerWidth-menu.offsetWidth-8,el("displayBtn").getBoundingClientRect().left))+"px";
  }
  el("displayBtn").onclick=showMenu;el("dismissLayout").onclick=hideMenu;
  document.addEventListener("pointerdown",e=>{
    if(!menu.contains(e.target)&&!el("displayBtn").contains(e.target))hideMenu();
    const n=e.target.closest("#library,.viewport,#flow,#drawing,#smart,.jog-card");
    if(n)region(n.id==="library"||n.classList.contains("viewport")?"points":n.id||"teach");
  },true);
  function paint(){
    const is=all();
    root.classList.toggle("allIn",is);
    if(is)el("gyhSlot").append(buddy);else home.insertBefore(buddy,query(".appearance"));
    for(const n of document.querySelectorAll(".page"))n.hidden=is?!["teach","library","history","flow",dock].includes(n.id):n.id!==pageId;
    root.dataset.dock=dock;
    each("[data-layout]",b=>pressed(b,b.dataset.layout===pref.layout));
    each("[data-tool]",b=>pressed(b,b.dataset.tool===dock));
    el("flip").textContent=is?"标准":"全景";
    el("flip").setAttribute("aria-label",is?"切换到标准模式":"切换到单页全景");
    el("wsMode").textContent=is?"单页全景":"标准";
    if(is){measure();if(dock==="drawing")drawing.refresh();}
    if(!is&&pageId==="drawing")drawing.refresh();
    if(smart){
      if((is?dock:pageId)==="smart")smart.refresh();
      else smart.leave();
    }
    window.dispatchEvent(new Event("studioDisplay"));
  }
  function layout(name){
    if(manual.holding()||el("dlg").open||enableSession)return;
    if(pref.layout!==name){
      if(root.classList.contains("focusScene"))el("expand").click();
      if(name==="all")dock=["drawing","smart","io"].includes(pageId)?pageId:"flow";
      el("keyboard").checked=false;
      pref.layout=name;store("prefs",pref);paint();
      if(!failedText)window.GYH.page(all()?(dock==="flow"?"teach":dock):pageId);
      region(all()?"points":pageId==="library"?"points":pageId);
    }
    hideMenu();
  }
  const flip=()=>layout(all()?"standard":"all");
  function showPoints(){if(all()&&sizes.eastOff)panel("east",false);}
  function visit(id){
    if(!all())return changePage(id);
    if(manual.holding())return;
    if(["flow","drawing","smart","io"].includes(id)){
      dock=id;panel("south",false);paint();
    }else if(id==="teach")panel("west",false);
    else if(["history","library"].includes(id))showPoints();
    if(id==="history"){panel("south",false);el("log").scrollTop=0;}
    region(id==="library"?"points":id);window.GYH.page(id);
  }
  function navigate(id){region(id==="library"?"points":id);}
  function fullscreen(){
    try{(document.fullscreenElement?document.exitFullscreen():root.requestFullscreen()).catch(()=>notify("全屏受浏览器限制，可用浏览器的全屏菜单。",true));}
    catch{notify("当前浏览器未开放全屏。",true);}
    hideMenu();
  }
  el("fullScreen").onclick=fullscreen;
  el("tinyGyh").onclick=()=>assistant();
  el("flip").onclick=flip;el("miniGyh").onclick=()=>mini(!pref.mini);
  el("fitLayout").onclick=el("resetLayout").onclick=reset;
  media.addEventListener("change",()=>{if(pref.skin==="auto")skin("auto");});
  each("[data-tool]",b=>b.onclick=()=>visit(b.dataset.tool));
  each("[data-layout]",b=>b.onclick=()=>layout(b.dataset.layout));
  each("[data-skin]",b=>b.onclick=()=>skin(b.dataset.skin));
  each("[data-density]",b=>b.onclick=()=>density(b.dataset.density));
  for(const id of ["light","dark"])el(id).onclick=()=>skin(id);
  function assistant(){
    if(el("dlg").open||manual.holding())return;
    hideMenu();el("gyhButton").click();help(topic);
  }
  const lineOf=text=>Number(/第\s*(\d+)\s*行/.exec(text)?.[1]);
  function related(text=failedText){return editor.row(lineOf(text))||editor.selected();}
  function locate(text=failedText,kind="point"){
    if(manual.holding()||busy()||el("dlg").open)return;
    el("gyhPanel").hidden=true;el("gyhButton").setAttribute("aria-expanded","false");
    const r=related(text);
    if(lineOf(text))editor.locateError(text);
    const p=pointBy(r?.via)||pointBy(r?.target);
    if(kind==="point"&&p){
      visit("library");Points.select([p.id]);Planner.focus();
      el("ptEdit").querySelector("input[type=number]")?.focus({preventScroll:all()});
    }else{
      visit("flow");query("#inspector select,#inspector input")?.focus();
    }
  }
  function example(){
    const fig=part("div",null,"arcSample");
    fig.append(part("span","起点  (0, 0)"),part("span","辅助点  (15, 15)"),part("span","终点  (30, 0)"));
    dialog("MoveC · 非共线三点",fig,part("p","以起点为局部原点，Z 与姿态不变。沿 X 正向取终点，辅助点向 Y 偏移 15 mm。"),
      part("p","MoveC 从上一条运动的终点出发。辅助点决定弯曲方向，终点决定结束位置。示意仅说明几何关系，实际位置还须核对工作空间和限位。","hint"));
  }
  function fixes(){
    return [btn("定位示教点",()=>locate()),btn("重选路径点",()=>locate(failedText,"edit")),btn("正确示例",example)];
  }
  function help(key){
    topic=key;
    const box=el("gyhFix");
    if(!box)return;
    const jump=(name,id)=>btn(name,()=>{el("gyhClose").click();visit(id);});
    const buttons=key==="geometry"||key==="arc"?fixes():
      ["offline","fault","stale","error","done","moving","history"].includes(key)?
      [jump("查看运行记录","history"),jump("检查流程","flow")]:
      [jump("查看点位","library"),jump("编辑流程","flow"),btn("快捷键",()=>commands(true))];
    box.replaceChildren(...buttons);
  }
  function resolved(){
    failedText="";el("diagnosis").hidden=true;el("toast").classList.remove("canLocate");
    if(el("toast").classList.contains("error"))el("toast").hidden=true;
    if(topic==="geometry")window.GYH?.flash("flow",800);
  }
  function problem(text){
    const geo=/共线|重合|圆弧/.test(text);
    if(!lineOf(text)&&!geo)return;
    failedText=text;
    const box=el("diagnosis");box.hidden=false;
    const msg=btn(text,()=>locate(text),"diagMsg");msg.title="定位错误 · "+text;
    box.replaceChildren(msg,...(geo?fixes():[btn("定位指令",()=>locate(text,"edit"))]));
    if(all()){showPoints();panel("south",false);}
    el("toast").classList.add("canLocate");
    el("toast").onclick=()=>{if(el("toast").textContent===text)locate(text);};
  }
  const keys=[
    ["新建工程","Ctrl+N",()=>shelf.create()],["打开工程与版本","Ctrl+O",()=>el("projects").click()],
    ["保存当前工程","Ctrl+S",()=>{if(canEdit()&&saveLocal())notify("已保存到当前浏览器。");}],
    ["另存为本地副本","Ctrl+Shift+S",()=>shelf.create(true)],
    ["导入 JSON","",()=>el("import").click()],["导出 JSON","",()=>el("export").click()],
    ["撤销","Ctrl+Z",()=>el("undo").click()],["重做","Ctrl+Y",()=>el("redo").click()],
    ["复制点位 / 指令","Ctrl+C",()=>context("ptCopy","stepCopy")],
    ["粘贴点位 / 指令","Ctrl+V",()=>context("ptPaste","stepPaste")],
    ["复制为新对象","Ctrl+D",()=>context("ptDup",editor.duplicate)],
    ["全选示教点","Ctrl+A",()=>context(Points.all)],["删除选中对象","Delete",()=>context("ptDrop",editor.deleteStep)],
    ["重命名示教点 / 工程","F2",()=>{if(active==="points"&&Points.active()){visit("library");Points.rename();}else if(all()){
      el("projects").click();const name=query("#content input");name?.focus();name?.select();
    }else{visit("flow");el("projectName").focus();el("projectName").select();}}],
    ["退出弹层 / 取消编辑","Esc",null],
    ["记录当前点","Ctrl+Shift+P",()=>el("teachPoint").click()],
    ["聚焦选中点或法兰","F",()=>scene(Planner.focus)],["恢复默认视角","Home",()=>scene(RobotView.reset)],
    ["播放或暂停离线轨迹","Space",()=>scene(Planner.toggle)],
    ["生成并预览轨迹","Ctrl+Enter",()=>Planner.generate(project.steps,null,!all()&&pageId!=="teach")],
    ["全局功能搜索","Ctrl+K",()=>commands(false)],["柑柚绘 · 助手风格","F1",assistant],
    ["全屏切换","F11",fullscreen],["切换工作区","Ctrl+Shift+L",flip],
    ["快捷键总览","Ctrl+/",()=>commands(true)],["显示与布局","",showMenu],
    ["数值细调 / 粗调","Alt / Shift + ↑↓",null],["焦点数值微调","Alt + 滚轮",null],
    ["恢复参数默认值","Alt+0",null],["平移视角","Shift + 拖动",null],
    ["关节点动设置","",()=>{visit("teach");el("joint").click();}],
    ["笛卡尔点动设置","",()=>{visit("teach");el("cart").click();}],
    ["手动输入示教点","",()=>{visit("library");el("newPoint").click();}],
    ...pages.map(([id,name])=>[name,"",()=>visit(id)]),
    ...Array.from(el("toolbox").querySelectorAll("button"),b=>["插入 "+b.textContent,"",()=>{visit("flow");b.click();}])
  ];
  function saveLocal(){
    if(Points.dirty()){notify("点表有待应用的修改，请先应用或按 Esc 取消。",true);return false;}
    return shelf.persist();
  }
  const aliases=load("aliases",{});
  const custom=keys.filter(([name,_,fn])=>fn&&["聚焦选中点或法兰","恢复默认视角","生成并预览轨迹","切换工作区","全局功能搜索","显示与布局","柑柚绘 · 助手风格",...pages.map(p=>p[1])].includes(name));
  const hot=new Map(keys.filter(k=>k[1]).map(([_,key,run])=>[key.toLowerCase(),run]));
  hot.set("ctrl+shift+z",hot.get("ctrl+y"));
  function context(pt,flow){
    const action=active==="points"?pt:active==="flow"?flow:null;
    if(!action||!canEdit())return;
    if(Points.dirty())return notify("请先应用点位修改，或按 Esc 取消。",true);
    if(typeof action==="string")el(action).click();else action();
  }
  function scene(fn){if(!all()&&pageId!=="teach")changePage("teach");fn();}
  function commands(shortcuts){
    if(manual.holding())return;
    hideMenu();el("gyhClose").click();
    const filter=input(""),list=part("div",null,"cmdList");
    filter.placeholder=shortcuts?"输入功能名或组合键":"查找工程、视角、指令…";filter.setAttribute("aria-label","搜索命令");
    const render=()=>{
      list.replaceChildren();
      const q=filter.value.trim().toLowerCase(),recent=load("recent",[]);
      const order=([name])=>recent.includes(name)?recent.indexOf(name):99;
      const candidates=keys.filter(([name,key,fn])=>(shortcuts?key:fn)&&(name+" "+key).toLowerCase().includes(q));
      if(!shortcuts)candidates.sort((a,b)=>order(a)-order(b));
      for(const [name,key,fn] of candidates){
        const b=btn(name,()=>{
          closeDialog();store("recent",[name,...recent.filter(n=>n!==name)].slice(0,5));fn?.();
        });
        if(key)b.append(part("kbd",key));else if(recent.includes(name))b.append(part("small","最近使用"));
        b.disabled=!fn;list.append(b);
      }
      if(!list.children.length)list.append(part("p","没有匹配项，试试输入 Move 或点位。","hint"));
      list.scrollTop=0;
    };
    const bindings=part("details",null,"bindings");
    bindings.append(part("summary","自定义快捷键 · Ctrl + Shift + 数字"));
    function build(){
      for(const el of bindings.querySelectorAll("label"))el.remove();
      for(let i=1;i<=9;i++){
        const choose=select([["","未分配"],...custom.map(([name])=>[name,name])],aliases[i]||"");
        choose.onchange=()=>{aliases[i]=choose.value;store("aliases",aliases);render();};
        bindings.append(field(String(i),choose));
      }
    }
    if(shortcuts)build();
    filter.oninput=render;
    filter.onkeydown=e=>{if(!e.isComposing&&e.keyCode!==229&&e.key==="Enter"){e.preventDefault();list.querySelector("button:enabled")?.click();}};
    render();dialog(shortcuts?"快捷键总览":"搜索功能",filter,...(shortcuts?[bindings]:[]),list,part("small","焦点在文本框时保留原生编辑键。浏览器可能优先处理 Ctrl+N、Ctrl+O 等，请用搜索或工程菜单。","hint"));filter.focus();
  }
  el("keyList").onclick=()=>commands(true);el("searchCmd").onclick=()=>commands(false);
  el("ptAll").title="全选示教点";
  const hover={projects:"Ctrl+O",teachPoint:"Ctrl+Shift+P",capture:"Ctrl+Shift+P",preview:"Ctrl+Enter",viewReset:"Home",ptCopy:"Ctrl+C",ptPaste:"Ctrl+V",ptDrop:"Delete",ptAll:"Ctrl+A",ptDup:"Ctrl+D",keyList:"Ctrl+/",fullScreen:"F11"};
  for(const [id,key] of Object.entries(hover)){const n=el(id);n.title=(n.title||n.textContent)+" · "+key;}
  function range(n){
    const positive=!!n.closest("#settings")||n.dataset.param==="speed";
    return (positive?"须大于 0":n.min!==""?"最小 "+n.min:"可输入正负数")+(n.max!==""?"，最大 "+n.max:"")+(n.step==="1"?"，仅限整数":"");
  }
  const number=n=>n instanceof HTMLInputElement&&n.type==="number";
  function nudge(n,sign,e){
    if(n.disabled||n.readOnly||n.closest("[inert]"))return;
    const step=n.step==="any"?1:Number(n.step)||1;
    const delta=step*(e.shiftKey?10:e.altKey&&n.step!=="1" ? .1 : 1);
    let value=Number(((n.valueAsNumber||0)+sign*delta).toFixed(8));
    if(!sign)value=Number(n.dataset.default??n.dataset.initial??0);
    if(n.min!=="")value=Math.max(value,Number(n.min));
    if(n.max!=="")value=Math.min(value,Number(n.max));
    if((n.closest("#settings")||n.dataset.param==="speed")&&value<=0)value=.1;
    n.value=value;n.dispatchEvent(new Event("input",{bubbles:true}));n.dispatchEvent(new Event("change",{bubbles:true}));
  }
  document.addEventListener("focusin",e=>{
    const n=e.target;
    if(n.matches("input,textarea")){lastNonInput=n.value;n.dataset.initial??=n.value;}
    if(number(n)){
      n.title=(n.getAttribute("aria-label")||"参数")+" · "+range(n)+" · Alt 细调 / Shift 粗调 / Alt+0 复位";
    }
  });
  document.addEventListener("input",e=>{
    const n=e.target;
    if(!number(n))return;
    const bad=!n.validity.valid||!Number.isFinite(n.valueAsNumber)||((n.closest("#settings")||n.dataset.param==="speed")&&n.valueAsNumber<=0);
    n.setAttribute("aria-invalid",String(!!bad));
    if(bad)n.title="无效数值 · "+range(n);
  });
  document.addEventListener("wheel",e=>{
    if(e.altKey&&!e.ctrlKey&&number(e.target)&&document.activeElement===e.target){
      e.preventDefault();nudge(e.target,-Math.sign(e.deltaY),e);
    }
  },{passive:false,capture:true});
  document.addEventListener("keydown",e=>{
    if(e.defaultPrevented||e.isComposing||e.keyCode===229)return;
    const n=e.target,key=e.key.toLowerCase(),ctrl=e.ctrlKey||e.metaKey;
    if(number(n)&&!ctrl&&(["arrowup","arrowdown"].includes(key)||e.altKey&&e.code==="Digit0")){
      e.preventDefault();nudge(n,key==="arrowup"?1:key==="arrowdown"?-1:0,e);return;
    }
    // The stop button keeps its native keyboard action, including during a jog.
    if(key===" "&&n.closest("#stop"))return;
    if(el("dlg").open||manual.holding())return;
    if(key==="escape"){
      if(captures()){hideMenu();el("ptMenu").hidden=true;return;}
      if(n.closest("#ptEdit")||active==="points"&&Points.dirty())Points.cancel();
      else if(n.matches("input,textarea")&&lastNonInput!==null&&n.type!=="checkbox"){
        n.value=lastNonInput;n.dispatchEvent(new Event("input",{bubbles:true}));n.blur();
      }else if(active==="points")Points.select([]);
      return;
    }
    if(e.altKey)return;
    if(n.closest("input:not([type=checkbox]),textarea,select,[contenteditable]")&&!["f1","f11"].includes(key)){
      if(ctrl&&key==="s"){
        e.preventDefault();
        if(!e.repeat&&canEdit()){
          if(n.closest("#ptEdit")&&Points.dirty())el("applyPoint").click();
          else {n.blur();if(!e.shiftKey&&shelf.persist())notify("已保存到当前浏览器。");}
          if(e.shiftKey&&!Points.dirty())shelf.create(true);
        }
      }
      return;
    }
    if(n.closest("#drawing")&&ctrl&&["z","y"].includes(key))return;
    if(ctrl&&["c","a"].includes(key)&&(key==="c"&&getSelection()?.toString()||key==="a"&&active!=="points"))return;
    if(key===" "&&n.matches("input[type=checkbox]"))return;
    if(key===" "&&n.closest("button")){
      if(ctrl||e.shiftKey)return;
      e.preventDefault();e.stopPropagation();
      if(e.repeat)return;
      const button=n.closest("button");
      // Cancel on keydown, while the button still represents the same request.
      // Never turn a late keyup into a new connection, power request or motion.
      if(button.id==="connect"){
        if(state.linking&&state.connected)button.click();
        return;
      }
      if(button.id==="power"||button.id==="confirmEnable"){
        const stage=activeDrive()?.stage;
        const pending=enableSession||stage==="switching"||stage==="enabling";
        const preparing=button.id==="power"&&["resetting","preparing","ready"].includes(stage);
        if(!sample()?.enabled&&(pending||preparing))button.click();
        return;
      }
      if(!captures())scene(Planner.toggle);
      return;
    }
    if(captures()&&["delete","f2"," "].includes(key))return;
    const combo=(ctrl?"ctrl+":"")+(e.shiftKey?"shift+":"")+(key===" "?"space":e.code==="Slash"?"/":key);
    const customName=ctrl&&e.shiftKey&&/^Digit[1-9]$/.test(e.code)?aliases[e.code.at(-1)]:null;
    const fn=customName?custom.find(([name])=>name===customName)?.[2]:hot.get(combo);
    if(!fn)return;
    if(Points.dirty()&&["ctrl+z","ctrl+y","ctrl+shift+z","ctrl+shift+s","ctrl+n","ctrl+o"].includes(combo)){
      e.preventDefault();notify("请先应用或取消点表草稿。",true);return;
    }
    if(key==="delete"&&active==="points"&&(all()?sizes.eastOff:pageId!=="library"))return;
    if(key==="delete"&&active==="flow"&&(all()?sizes.southOff||dock!=="flow":pageId!=="flow"))return;
    e.preventDefault();e.stopPropagation();if(!e.repeat)fn();
  },true);
  function update(){
    Planner.check();
    el("planNow").disabled=el("preview").disabled;
    el("ptUndo").disabled=el("undo").disabled;el("ptRedo").disabled=el("redo").disabled;
    if(el("dlg").open)hideMenu();
    if(el("ptMenu").hidden===false){
      for(const b of el("ptMenu").querySelectorAll(".go"))b.disabled=!canMove()||!canEdit();
    }
    const hint=sample()?.enabled?"请核对步距和坐标系。":"点动需手动使能，离线规划无需使能。";
    if(el("axes").title!==hint)el("axes").title=hint;
    if(busy()&&all()&&dock!=="flow"&&!sizes.southOff)el("wsMode").textContent="全景 · 执行";
    else if(!busy()&&all()&&el("wsMode").textContent!=="单页全景")el("wsMode").textContent="单页全景";
  }
  query('[data-tool="smart"]').hidden=!smart;
  skin(pref.skin);density(pref.density);mini(pref.mini);paint();Points.render();help(topic);navigate(pageId);
  return {all,visible,canJog,captures,visit,navigate,region,showPoints,problem,resolved,locate,arc,help,update};
})();
