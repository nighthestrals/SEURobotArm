"use strict";
function createEditor(){
  const kinds={
    MOVEJ:["MoveJ","关节","各关节同步到达记录的关节角。法兰轨迹通常为曲线。"],
    MOVEL:["MoveL","直线","从当前法兰位置沿直线到达目标，姿态同步旋转。"],
    MOVEJREL:["MoveJRel","相对关节","以执行到这一行时的关节角为起点，同时叠加六个关节增量。"],
    MOVELREL:["MoveLRel","相对直线","以执行到这一行时的法兰位姿为起点，按基座坐标系输入 XYZ 和姿态增量。纯旋转的速度单位为 °/s。"],
    MOVEC:["MoveC","圆弧","以当前位置为起点，经过辅助点到达终点。三点不能共线，姿态由起止点决定。"],
    MOVES:["MoveS","样条","从当前位置出发，用平滑样条通过路线中的点。曲线可能偏离相邻点之间的直线。"],
    MOVEPATH:["MovePath","路线","从当前位置按路线顺序走折线。手绘路线含抬笔和落笔，请使用此指令。"],
    PTP:["PTP","点到点","按关节空间点到点运动，与 MoveJ 共用同步插补。"],
    DO:["DO","数字输出","等待总线返回对应的发送状态后再执行下一条指令。"],
    WAIT:["Wait","等待","等待指定的毫秒数，再执行下一条。程序调度使用反馈时钟。"],
    WAITDI:["WaitDI","等待输入","输入达到指定状态后继续。超时会停止程序，设为 0 则一直等待。"],
    IF:["IF / ELSE","条件分支","本步读取一次所选 I/O。条件成立时执行 THEN，否则执行 ELSE。两个分支均可继续嵌套。"],
    REPEAT:["Repeat","循环","按指定次数重复执行循环体，然后继续下一行。"],
    CALL:["Call","调用子程序","执行所选子程序后，返回此处继续下一行。不能直接或间接调用自身。"]
  };
  const arms=r=>r.type==="IF"?["then","else"]:r.type==="REPEAT"?["body"]:[];
  const armName=k=>k==="body"?"循环体":k.toUpperCase();
  const routineBy=id=>project.routines.find(x=>x.id===id);
  const rootOf=id=>routineBy(id)?.steps||project.steps;
  const titleOf=id=>routineBy(id)?.name||"主程序";
  const joint=t=>["MOVEJ","MOVEJREL","PTP"].includes(t);
  const speedUnit=r=>joint(r.type)||r.type==="MOVELREL"&&r.delta.slice(0,3).every(x=>x===0)?"°/s":"mm/s";
  const axes=r=>joint(r.type)?joints:names;
  const units=(r,i)=>joint(r.type)||i>=3?"°":"mm";
  const nodes=new Map(),index=new Map(),blocks=new Map(),lines=[];
  let owner=null,selected=null,insert=null,clipboard=null,undo=[],redo=[];
  let running=null,failed=null,lastError=null,drag=null,dropTarget=null;
  const current=()=>index.get(selected);
  const displayed=()=>running?running.owner:owner;
  function reindex(){
    index.clear();blocks.clear();lines.length=0;
    function visit(block,owner,depth,parent,arm){
      blocks.set(block,{owner,depth,parent,arm});
      for(const [i,r] of block.entries()){
        const item={r,block,i,owner,line:lines.length+1};
        index.set(r.id,item);lines.push(item);
        for(const key of arms(r))visit(r[key],owner,depth+1,item,key);
      }
    }
    visit(project.steps,null,0);
    for(const sub of project.routines)visit(sub.steps,sub.id,0);
    running=index.get(running?.r.id)||null;
  }
  // One snapshot preserves the reference from the insertion cursor to its branch.
  // Point and route records are immutable. Share large pose arrays between revisions.
  const snapshot=()=>({...structuredClone({steps:project.steps,routines:project.routines,owner,selected,insert}),
    points:project.points.slice(),routes:project.routes.slice(),selection:window.Points?.selected()});
  function remember(){
    undo.push(snapshot());if(undo.length>30)undo.shift();
    redo=[];failed=null;
  }
  function restore(from,to){
    if(!canEdit()||!from.length)return;
    to.push(snapshot());
    const saved=from.pop();
    project.steps=saved.steps;project.routines=saved.routines;
    project.points=saved.points;project.routes=saved.routes;
    library();nextName();window.Points?.select(saved.selection||[]);
    owner=saved.owner;selected=saved.selected;insert=saved.insert;failed=null;
    savedEdit();
  }
  function cursor(id=null,slot=null){
    selected=id;insert=slot;
  }
  function reset(){
    owner=null;cursor();undo=[];redo=[];clipboard=running=failed=lastError=null;
    render();
  }
  function savedEdit(){
    save();render();reveal(selected);
  }
  function destination(){
    const at=current();
    const block=insert||at?.block||rootOf(owner);
    return {block,i:at?at.i+1:block.length};
  }
  function location(){
    const at=current(),{block}=destination(),meta=blocks.get(block);
    const branch=meta?.parent?` · 第 ${meta.parent.line} 行 ${armName(meta.arm)}`:"";
    return titleOf(owner)+branch+(at?` · 第 ${at.line} 行之后`:" · 末尾");
  }
  function choose(id=null,slot=null){
    if(!canEdit())return;
    failed=null;cursor(id,slot);draw();window.Points?.highlight(current()?.r);
  }
  function switchTo(id){
    if(!canEdit()||(id&&!routineBy(id)))return;
    owner=id;failed=null;cursor();draw();el("steps").scrollTop=0;
  }
  function walk(r,fn,depth=0){
    fn(r,depth);
    for(const k of arms(r))for(const child of r[k])walk(child,fn,depth+1);
  }
  // Any caller of this routine, direct or transitive, would introduce recursion.
  function callTargets(forOwner=owner){
    if(!forOwner)return project.routines;
    const callers=new Map();
    for(const item of lines){
      if(item.r.type!=="CALL"||!item.owner)continue;
      const id=item.r.routine;
      if(!callers.has(id))callers.set(id,[]);
      callers.get(id).push(item.owner);
    }
    const banned=new Set([forOwner]);
    for(const id of banned)for(const caller of callers.get(id)||[])banned.add(caller);
    return project.routines.filter(x=>!banned.has(x.id));
  }
  function accepts(r,block,moving=false){
    const meta=blocks.get(block);
    if(!meta||meta.owner!==owner)return false;
    let depth=0,count=0,inside=false,invalidCall=false,targets;
    walk(r,(s,d)=>{
      count++;depth=Math.max(depth,d+Number(arms(s).length>0));
      if(arms(s).some(k=>s[k]===block))inside=true;
      if(!moving&&s.type==="CALL"){
        targets??=new Set(callTargets().map(x=>x.id));
        if(!targets.has(s.routine))invalidCall=true;
      }
    });
    if(inside)notify("不能将一条指令移入它自己的分支或循环体。",true);
    else if(invalidCall)notify("调用的子程序已删除或会形成递归，请重新选择。",true);
    else if(depth+meta.depth>24)notify("程序最多嵌套 24 层。",true);
    else if(!moving&&lines.length+count>2000)notify("程序最多包含 2000 条指令。",true);
    else return true;
    return false;
  }
  function append(r,stay=false){
    if(!canEdit())return false;
    const {block,i}=destination();
    if(!accepts(r,block))return false;
    remember();block.splice(i,0,r);cursor(r.id);save();
    render();if(!stay)changePage("flow");
    reveal(selected);return true;
  }
  function appendMany(list){
    if(!canEdit()||!list.length)return false;
    const {block,i}=destination();
    if(lines.length+list.length>2000){notify("程序最多包含 2000 条指令。",true);return false;}
    if(!list.every(r=>accepts(r,block)))return false;
    remember();block.splice(i,0,...list);cursor(list.at(-1).id);savedEdit();return true;
  }
  function make(type){
    const r={id:uid(),type},p=project.points,route=project.routes[0];
    if(["DO","IF","WAITDI"].includes(type)){
      Object.assign(r,{port:type==="DO"?workpiecePorts[0]:0,on:true});
      if(type==="IF")Object.assign(r,{source:"DI",then:[],else:[]});
      if(type==="WAITDI")r.timeout=0;
    }else if(type==="WAIT")r.ms=500;
    else if(type==="REPEAT")Object.assign(r,{count:2,body:[]});
    else if(type==="CALL")r.routine=callTargets()[0]?.id;
    else if(type==="MOVEPATH"||type==="MOVES")Object.assign(r,{route:route?.id||"",speed:route?.speed||25});
    else {
      r.speed=joint(type)?10:25;
      if(type==="MOVEJREL"||type==="MOVELREL")r.delta=Array(6).fill(0);
      else r.target=(joint(type)?p.find(x=>x.q):p[type==="MOVEC"?1:0])?.id||"";
      if(type==="MOVEC")r.via=p[0]?.id||"";
    }
    return r;
  }
  for(const [t,[label,name,tip]] of Object.entries(kinds)){
    if(t==="MOVEJ"||t==="DO")el("toolbox").append(part("h3",t==="DO"?"逻辑与 I/O":"运动控制"));
    const n=btn(label,()=>{
      if(!canEdit())return;
      const r=make(t);
      if(t==="CALL"&&!r.routine)routineDialog(null,r);else append(r,true);
    });
    n.append(part("span",name));n.title=tip;n.dataset.kind=t;el("toolbox").append(n);
  }
  function routineDialog(sub,call){
    if(!canEdit())return;
    const name=input(sub?.name??unique(project.routines,"子程序"));
    const original=project;
    dialog(sub?"重命名子程序":"新建子程序",field("子程序名称",name),
      part("p",call?"将新建子程序，并在当前位置插入对它的调用。":"主程序通过 Call 指令调用子程序。","hint"));
    commitDialog(sub?"保存":"创建",()=>{
      if(!canEdit()||project!==original)throw Error("工程已切换或正在运行，请稍后重试。");
      const text=name.value.trim(),key=s=>s.trim().normalize("NFKC").toLowerCase();
      if(!text||text.length>64||/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text))throw Error("请输入 1 至 64 个可显示字符。");
      if(key(text)==="主程序"||project.routines.some(x=>x!==sub&&key(x.name)===key(text)))throw Error("名称已使用，请换一个名称。");
      if(call&&lines.length>=2000)throw Error("程序最多包含 2000 条指令。");
      remember();
      if(sub)sub.name=text;
      else{
        const id=uid();project.routines.push({id,name:text,steps:[]});
        if(call){
          const {block,i}=destination();call.routine=id;block.splice(i,0,call);cursor(call.id);
        }else{owner=id;cursor();}
      }
      savedEdit();
    });
    name.select();
  }
  async function removeRoutine(){
    const sub=routineBy(owner);
    if(!canEdit()||!sub)return;
    const caller=lines.find(x=>x.r.type==="CALL"&&x.r.routine===owner&&x.owner!==owner);
    if(caller)return notify(`${titleOf(caller.owner)} 第 ${caller.line} 行仍在调用此子程序，请先移除调用。`,true);
    if(!await askConfirm(`删除子程序「${sub.name}」及其全部指令？`)||!canEdit()||routineBy(owner)!==sub)return;
    remember();project.routines.splice(project.routines.indexOf(sub),1);owner=null;cursor();savedEdit();
  }
  const routineBar=row();routineBar.id="routineBar";el("steps").before(routineBar);
  const create=btn("＋ 新建子程序",()=>routineDialog()),rename=btn("重命名",()=>routineDialog(routineBy(owner)),"plain");
  const remove=btn("删除",removeRoutine,"plain danger");
  function routineMenu(){
    const id=displayed();
    const menu=select([["","主程序"],...project.routines.map(x=>[x.id,x.name])],id);
    menu.id="routineSelect";menu.setAttribute("aria-label","切换主程序与子程序");
    menu.onchange=()=>switchTo(menu.value||null);
    rename.hidden=remove.hidden=!id;
    routineBar.replaceChildren(menu,create,rename,remove);
  }
  function copy(){
    if(!canEdit()||!current())return;
    clipboard=structuredClone(current().r);
    pasteButton.disabled=false;notify("已复制 "+kinds[clipboard.type][0]+"，选定位置后粘贴。");
  }
  function duplicate(r){
    if(!canEdit()||!r)return;
    const copy=structuredClone(r);walk(copy,s=>s.id=uid());append(copy,true);
  }
  function move(at,block,i){
    if(!canEdit()||!at||!accepts(at.r,block,true))return;
    if(block===at.block&&i>at.i)i--;
    if(block===at.block&&i===at.i)return;
    remember();at.block.splice(at.i,1);block.splice(i,0,at.r);cursor(at.r.id);savedEdit();
  }
  function deleteStep(){
    const at=current();
    if(!canEdit()||!at)return;
    remember();at.block.splice(at.i,1);
    if(at.i)cursor(at.block[at.i-1].id);
    else cursor(null,at.block);
    savedEdit();
  }
  function toggleBreakpoint(r){
    if(!canEdit())return;
    remember();if(r.breakpoint)delete r.breakpoint;else r.breakpoint=true;
    save();draw();
  }
  const copyButton=btn("复制",copy,"plain"),pasteButton=btn("粘贴",()=>duplicate(clipboard),"plain");
  const redoButton=btn("重做",()=>restore(redo,undo),"plain");redoButton.id="redo";
  el("undo").before(copyButton,pasteButton);el("undo").after(redoButton);
  el("undo").onclick=()=>restore(undo,redo);
  for(const [n,keys] of [[copyButton,"Ctrl+C"],[pasteButton,"Ctrl+V"],[el("undo"),"Ctrl+Z"],[redoButton,"Ctrl+Y"]])n.title=n.textContent+" · "+keys;
  copyButton.id="stepCopy";pasteButton.id="stepPaste";
  function description(r){
    const target=pointBy(r.target)?.name||"请选择目标点",status=r.on?"ON":"OFF";
    if(r.type==="DO")return `DO${r.port} → ${status}`;
    if(r.type==="WAIT")return `${r.ms} ms`;
    if(r.type==="WAITDI")return `DI${r.port} = ${status} · ${r.timeout?r.timeout+" ms":"不限时"}`;
    if(r.type==="IF")return `${r.source}${r.port} = ${status}`;
    if(r.type==="REPEAT")return `${r.count} 次`;
    if(r.type==="CALL")return routineBy(r.routine)?.name||"请选择子程序";
    const speed=` · ${r.speed??"—"} ${speedUnit(r)}`;
    if(r.type==="MOVELREL"||r.type==="MOVEJREL"){
      const changes=r.delta.map((n,i)=>n?axes(r)[i]+(n>0?"+":"")+n+units(r,i):"").filter(Boolean);
      return (changes.join("  ")||"未设置增量")+speed;
    }
    const dest=["MOVES","MOVEPATH"].includes(r.type)?routeBy(r.route)?.name||"请选择路线":
      (r.type==="MOVEC"?(pointBy(r.via)?.name||"辅助点")+" → ":"")+target;
    return dest+speed;
  }
  function clearDrop(){
    if(dropTarget)delete dropTarget.dataset.drop;
    dropTarget=null;
  }
  function droppable(n,block,i,append=false){
    const after=e=>!append&&e.clientY>n.getBoundingClientRect().top+n.offsetHeight/2;
    n.ondragover=e=>{
      if(!drag||!canEdit())return;
      e.preventDefault();e.dataTransfer.dropEffect="move";
      if(dropTarget!==n){clearDrop();dropTarget=n;}
      n.dataset.drop=append?"inside":after(e)?"after":"before";
    };
    n.ondragleave=e=>{if(!n.contains(e.relatedTarget))clearDrop();};
    n.ondrop=e=>{
      e.preventDefault();clearDrop();
      const at=index.get(drag);drag=null;
      if(at&&at.owner===owner)move(at,block,i+Number(after(e)));
    };
  }
  function tree(){
    const root=el("steps");root.replaceChildren();nodes.clear();
    function block(container,steps,label){
      if(label)container.append(part("b",label));
      for(const [i,r] of steps.entries()){
        const line=index.get(r.id).line;
        const wrap=part("div",null,"step-row");
        const bp=btn("",()=>toggleBreakpoint(r),"breakpoint");
        bp.title=(r.breakpoint?"取消":"设置")+`第 ${line} 行断点`;
        bp.setAttribute("aria-label",bp.title);bp.setAttribute("aria-pressed",String(!!r.breakpoint));
        const n=btn("",()=>choose(r.id),"node"+(selected===r.id?" selected":""));
        if(r.type==="DO")n.classList.add("io");
        if(["IF","WAIT","REPEAT","WAITDI","CALL"].includes(r.type))n.classList.add("logic");
        n.append(part("small",String(line).padStart(2,"0")),part("span",kinds[r.type][0],"op"),part("span",description(r),"desc"));
        n.draggable=true;
        n.ondragstart=e=>{
          if(!canEdit()){e.preventDefault();return;}
          drag=r.id;e.dataTransfer.effectAllowed="move";e.dataTransfer.setData("text/plain",String(line));
        };
        n.ondragend=()=>{drag=null;clearDrop();};
        droppable(n,steps,i);
        wrap.append(bp,n);container.append(wrap);nodes.set(r.id,n);
        for(const arm of arms(r)){
          const sub=part("div",null,"branch");block(sub,r[arm],armName(arm));container.append(sub);
        }
      }
      const plus=btn("＋ "+(label?"在 "+label+" 中添加":"在"+(displayed()?"子程序":"主程序")+"末尾添加"),
        ()=>choose(null,steps),"append"+(insert===steps?" selected":""));
      droppable(plus,steps,steps.length,true);container.append(plus);
    }
    const steps=rootOf(displayed());
    if(!steps.length)root.append(part("div",displayed()?"选择指令来编写子程序，再用 Call 调用。":"从指令栏选择第一步，或加载示例程序。","empty"));
    block(root,steps);
  }
  function reveal(id){
    const n=nodes.get(id),root=el("steps");
    if(!n||el("flow").hidden)return;
    const bounds=root.getBoundingClientRect(),target=n.getBoundingClientRect();
    if(target.bottom>bounds.bottom||target.top<bounds.top)root.scrollTop+=target.top-bounds.top-root.clientHeight/3;
    if(target.left<bounds.left||target.left>bounds.right-100)root.scrollLeft+=target.left-bounds.left-30;
  }
  function toolbar(){
    copyButton.disabled=!current();pasteButton.disabled=!clipboard;
    el("undo").disabled=!undo.length;redoButton.disabled=!redo.length;
    el("clearFlow").disabled=!rootOf(displayed()).length;
    el("clearFlow").title="清空当前程序";
    const tip=el("flowtip");
    tip.classList.toggle("error",!!failed&&!running);
    if(running)tip.textContent=`第 ${running.line} 行 · ${state.program?.paused?"已暂停":"执行中"} · ${titleOf(displayed())}`;
    else if(failed)tip.textContent=`请检查「${titleOf(index.get(failed).owner)}」第 ${index.get(failed).line} 行。`;
    else tip.textContent="插入位置 · "+location()+"。拖动指令调整顺序或放到分支中的 ＋，点击行号左侧圆点设置断点。";
  }
  function draw(){
    routineMenu();tree();inspect();toolbar();
    nodes.get(failed)?.classList.add("failed");
    nodes.get(running?.r.id)?.classList.add("running");
    syncRun();
  }
  function render(){
    reindex();
    if(!index.has(failed))failed=null;
    draw();reveal(running?.r.id||failed||selected);
  }
  function locate(at){
    if(!at)return;
    running=null;owner=at.owner;failed=at.r.id;cursor(failed);draw();reveal(failed);
  }
  function locateError(error){
    const match=/第\s*(\d+)\s*行/.exec(error?.message||String(error));
    if(match&&!state.program?.active)locate(lines[Number(match[1])-1]);
  }
  function syncRun(){
    runFrom.disabled=runOnly.disabled=!current()||el("run").disabled||!canEdit();
  }
  function highlight(p){
    syncRun();
    const at=p?.id?index.get(p.id):lines[p?.line-1];
    if(p?.result==="error"&&at){
      if(lastError!==at.r.id){lastError=at.r.id;locate(at);}
      return;
    }
    lastError=null;
    const active=p?.active&&at?at:null;
    if(active!==running){
      const previous=displayed();
      nodes.get(running?.r.id)?.classList.remove("running","paused");
      running=active;
      if(running){nodes.get(failed)?.classList.remove("failed");failed=null;}
      if(displayed()!==previous)draw();
      else{nodes.get(running?.r.id)?.classList.add("running");inspect();toolbar();}
      reveal(running?.r.id||selected);
    }
    if(running){
      const n=nodes.get(running.r.id);
      if(n&&n.classList.contains("paused")!==!!p.paused){
        n.classList.toggle("paused",!!p.paused);toolbar();reveal(running.r.id);
      }
    }
  }
  function runSelection(key){
    if(current()&&canEdit()&&!el("run").disabled)run(project.steps,false,{[key]:selected});
  }
  const runFrom=btn("从此行运行",()=>runSelection("startId"));
  runFrom.id="runFrom";runFrom.title="从选中行开始，跳过前面的指令和外层条件。子程序内运行到该子程序结束。";
  const runOnly=btn("只执行此行",()=>runSelection("onlyId"));
  runOnly.id="runOnly";runOnly.title="执行所选指令，包括分支、循环或调用中的完整内容。";
  function inspect(){
    const box=el("inspector"),at=running||current();
    box.replaceChildren();el("selectedType").hidden=!at;
    if(!at){box.append(part("p",insert?"选择指令即可插入选定位置。":"选中一条指令，设置目标、速度或条件。","hint"));return;}
    const {r,block,i}=at;
    el("selectedType").textContent=kinds[r.type][0]+" · "+at.line;
    function bind(label,key,control,convert=n=>n.value,container=box){
      control.onchange=()=>{
        if(!canEdit()||current()?.r!==r){inspect();return;}
        const value=convert(control);
        if(value===undefined){
          notify("请填写有效的"+label+"。",true);
          control.value=typeof key==="number"?r.delta[key]:r[key];return;
        }
        const target=typeof key==="number"?r.delta:r;
        if(value===target[key])return;
        remember();target[key]=value;
        if(key==="route"&&routeBy(value))r.speed=routeBy(value).speed;
        save();toolbar();
        el("steps").querySelector(".failed")?.classList.remove("failed");
        nodes.get(r.id).querySelector(".desc").textContent=description(r);
        if(key==="target"||key==="via")window.Points?.highlight(r);
        if(key==="route"||key==="source"||key==="routine")inspect();
        else if(typeof key==="number")box.querySelector(".speed-label").textContent="目标速度 ("+speedUnit(r)+")";
      };
      const wrap=field(label,control);
      if(key==="speed"){
        const speed=part("span",label,"speed-label");wrap.replaceChildren(speed,control);
      }
      container.append(wrap);
    }
    function numeric(label,key,min=0,max=Infinity,container=box){
      const n=input((typeof key==="number"?r.delta[key]:r[key])??"","number");
      n.dataset.default=({speed:joint(r.type)?10:25,count:2,ms:500})[key]??0;n.dataset.param=key;
      if(Number.isFinite(min))n.min=min;
      if(Number.isFinite(max))n.max=max;
      if(key==="count")n.step=1;
      bind(label,key,n,x=>{
        const v=x.valueAsNumber;
        if(Number.isFinite(v)&&v>=min&&v<=max&&(key!=="count"||Number.isInteger(v))&&(key!=="speed"||v>0))return v;
      },container);
    }
    if("target" in r){
      const ps=project.points.filter(p=>!joint(r.type)||p.q);
      const options=[["","请选择示教点"],...ps.map(p=>[p.id,p.name])];
      if(r.type==="MOVEC")bind("辅助点","via",select(options,r.via));
      bind("目标点","target",select(options,r.target));
      if(!ps.length)box.append(btn("去记录点位",()=>changePage("teach")));
    }
    if("route" in r){
      bind("路线","route",select([["","请选择路线"],...project.routes.map(x=>[x.id,x.name])],r.route));
      if(!project.routes.length)box.append(btn("去创建路线",()=>changePage("library")));
    }
    if(r.type==="MOVELREL"||r.type==="MOVEJREL"){
      const grid=part("div",null,"delta-grid");
      axes(r).forEach((axis,i)=>numeric("Δ"+axis+" ("+units(r,i)+")",i,-Infinity,Infinity,grid));
      box.append(grid);
    }
    if("speed" in r)numeric("目标速度 ("+speedUnit(r)+")","speed");
    if(r.type==="WAIT")numeric("等待时长 (ms)","ms");
    if(r.type==="REPEAT")numeric("循环次数 (1–10000)","count",1,10000);
    if(r.type==="CALL"){
      const choices=callTargets(at.owner).map(x=>[x.id,x.name]);
      bind("调用子程序","routine",select([["","请选择子程序"],...choices],r.routine));
      if(routineBy(r.routine))box.append(btn("打开子程序",()=>switchTo(r.routine)));
    }
    if(r.type==="IF")bind("条件来源","source",select([["DI","DI · 数字输入"],["DO","DO · 输出状态"]],r.source));
    if("port" in r){
      const source=r.type==="WAITDI"?"DI":r.source||"DO";
      bind("通道","port",select(Array.from({length:16},(_,i)=>[i,source+i+(source==="DO"&&bits[i]?" · "+bits[i]:"")]),r.port),n=>Number(n.value));
      bind(r.type==="DO"?"输出动作":"等于","on",select([["true","ON · 通电"],["false","OFF · 断电"]],r.on),n=>n.value==="true");
    }
    if(r.type==="WAITDI")numeric("超时 (ms，0 不限时)","timeout");
    box.append(part("p",kinds[r.type][2],"hint"));
    if(arms(r).length)box.append(row(...arms(r).map(k=>btn("＋ "+armName(k),()=>choose(null,r[k])))));
    const up=btn("↑ 上移",()=>move(at,block,i-1)),down=btn("↓ 下移",()=>move(at,block,i+2));
    up.disabled=!i;down.disabled=i===block.length-1;
    box.append(row(up,down),row(btn("创建副本",()=>duplicate(r)),btn("删除指令",deleteStep,"danger")),
      row(btn(r.breakpoint?"取消断点":"设置断点",()=>toggleBreakpoint(r),r.breakpoint?"danger":""),btn("预览本步",()=>preview(project.steps,r.id))),
      row(runFrom,runOnly));
    if(arms(r).length||r.type==="CALL")box.append(part("p","只执行此行时，会连同分支、循环或调用的内容一起执行。","hint"));
  }
  el("clearFlow").onclick=async()=>{
    const block=rootOf(owner);
    if(!canEdit()||!block.length||!await askConfirm("清空「"+titleOf(owner)+"」中的全部指令？")||
       !canEdit()||rootOf(owner)!==block)return;
    remember();block.length=0;cursor();savedEdit();
  };
  el("projectName").onchange=e=>{
    if(canEdit()){project.name=e.target.value.trim()||"未命名工程";save();}
    e.target.value=project.name;
  };
  el("run").onclick=()=>run(project.steps);
  el("single").onclick=()=>run(project.steps,true);
  el("example").onclick=async()=>{
    if(!canEdit())return;
    const original=project;
    if(!sample()||state.mode!=="simulate")return notify("示例程序仅在已连接的模拟环境中创建。",true);
    if(project.steps.length&&!await askConfirm("用示例替换主程序？已有点位、路线和子程序会保留，可撤销替换。"))return;
    const s=sample();
    if(!s||!canEdit()||project!==original||state.mode!=="simulate")return;
    remember();
    const [start,via,end]=[[0,0],[15,15],[30,0]].map(([dx,dy],i)=>{
      const pose=s.pose.slice();pose[0]+=dx;pose[1]+=dy;
      const id=uid();project.points.push({id,name:unique(project.points,["弧线起点","弧线辅助点","弧线终点"][i]),pose,q:i?null:s.q.slice(),source:"模拟示例"});return id;
    });
    const output=on=>({...make("DO"),port:6,on});
    project.steps=[{...make("PTP"),target:start},{...make("MOVEC"),via,target:end,speed:40},
      {...make("IF"),source:"DI",port:0,then:[output(true)],else:[{...make("WAIT"),ms:300}]},
      {...make("MOVEL"),target:start,speed:40},output(false)];
    library();nextName();owner=null;cursor(project.steps[1].id);savedEdit();window.Points?.select([via]);
  };
  function plot(paths){
    const canvas=part("canvas",null,"plot");
    canvas.width=1120;canvas.height=550;
    const ctx=canvas.getContext("2d");
    const view=select([["xy","俯视 · XY"],["xz","正视 · XZ"],["yz","侧视 · YZ"]],"xy");
    function draw(){
      const [a,b]=view.value.split("").map(c=>"xyz".indexOf(c));
      const range=[[Infinity,-Infinity],[Infinity,-Infinity]];
      for(const {xyz} of paths)for(const p of xyz)for(const [j,axis] of [a,b].entries()){
        range[j][0]=Math.min(range[j][0],p[axis]);range[j][1]=Math.max(range[j][1],p[axis]);
      }
      const span=range.map(([lo,hi])=>hi-lo),center=range.map(([lo,hi])=>(lo+hi)/2);
      const scale=Math.min(940/Math.max(.01,span[0]),395/Math.max(.01,span[1]));
      const xy=p=>[560+(p[a]-center[0])*scale,264-(p[b]-center[1])*scale];
      ctx.clearRect(0,0,1120,550);
      const night=document.documentElement.dataset.theme==="dark";
      ctx.lineWidth=1;ctx.strokeStyle=night?"#40445f":"#dedfeb";ctx.beginPath();
      for(let x=0;x<1120;x+=40){ctx.moveTo(x,0);ctx.lineTo(x,550);}
      for(let y=0;y<550;y+=40){ctx.moveTo(0,y);ctx.lineTo(1120,y);}
      ctx.stroke();ctx.lineWidth=5;ctx.lineJoin="round";
      for(const [i,p] of paths.entries()){
        ctx.strokeStyle=(night?["#43ceb0","#b6a1ff","#66bcff","#ffbc6d"]:["#088474","#6945d6","#3379b8","#d17727"])[i%4];ctx.beginPath();
        p.xyz.forEach((v,j)=>ctx[j?"lineTo":"moveTo"](...xy(v)));ctx.stroke();
      }
      for(const [p,color,r] of [[paths[0].xyz[0],"#087e73",13],[paths.at(-1).xyz.at(-1),"#ce3f45",8]]){
        ctx.beginPath();ctx.fillStyle=color;ctx.arc(...xy(p),r,0,2*Math.PI);ctx.fill();
      }
      ctx.fillStyle=night?"#c6cae4":"#434760";ctx.font="23px monospace";
      ctx.fillText([a,b].map((axis,i)=>names[axis]+" "+span[i].toFixed(2)+" mm").join("   "),28,522);
    }
    view.onchange=draw;draw();return [row(view,part("span","绿色为起点，红色为终点","hint")),canvas];
  }
  function details(result,onlyId){
      const {paths,trace,waitMs,inputWaits,unboundedWaits}=result;
      const ms=paths.reduce((total,p)=>total+p.ms,0);
      const seconds=value=>(value/1000).toFixed(3)+" s";
      // v1.0 has no wait summary. Keep its motion-only label instead of assuming zero.
      const timing=Number.isFinite(waitMs)?[
        part("h3","运动与固定等待合计 "+seconds(ms+waitMs)),
        part("p",`${paths.length} 段运动 ${seconds(ms)} · 固定等待 ${seconds(waitMs)}`),
      ]:[part("h3",`${paths.length} 段运动 · 规划运动用时 ${seconds(ms)}`)];
      if(inputWaits)timing.push(part("p",`等待输入 ${inputWaits} 次，其中 ${unboundedWaits} 次无超时。`));
      if(paths.length)window.GYH?.flash("preview",12000);
      dialog(onlyId?"本步轨迹预览":"轨迹预览",...(window.Planner.warning()?[part("p",window.Planner.warning(),"error")]:[]),...(paths.length?plot(paths):[]),
        ...timing,
        part("p",trace.join("  →  "),"numbers"),
        part("p","按当前关节角和输入值离线计算，未下发运动或 I/O。预览假设 WaitDI 条件可满足，不计输入等待、断点暂停和指令切换时间。实际运行按现场输入重新判断。预览不检查障碍物。","hint"));
  }
  function preview(steps,onlyId,draft,stillCurrent){
    return window.Planner?.generate(steps,onlyId,!!draft||!window.Workspace?.all(),false,draft,stillCurrent);
  }
  el("preview").onclick=()=>preview(project.steps);
  return {append,appendMany,remember,render,reset,highlight,preview,location,locateError,details,
    selected:()=>current()?.r, row:n=>lines[n-1]?.r,deleteStep,duplicate:()=>duplicate(current()?.r)};
}
