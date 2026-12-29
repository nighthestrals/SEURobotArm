"use strict";
// An offline, read-only player. RobotView always draws the robot from live feedback.
window.Planner=(()=>{
  const info=el("pathInfo"),play=el("playPath"),scrub=el("scrub");
  let version=0,queued=false,auto=false,pending=false,plan=null,frame=0,start=0,t=0,total=0,points=[],origin="",only=null;
  let activeDraft=null;
  let live=[],capturing=false,lastPose=null,mini=true,nearWarning="";
  const repaint=()=>window.dispatchEvent(new Event("studioDisplay"));
  const running=()=>!!frame;
  function pause(){
    cancelAnimationFrame(frame);frame=0;play.textContent="▶";play.setAttribute("aria-label","播放离线轨迹");
  }
  function clear(text="未规划"){
    activeDraft=null;
    version++;live=[];nearWarning="";el("nearArc").hidden=true;auto=false;pending=false;clearTimeout(queued);pause();plan=null;origin="";total=t=0;
    info.textContent=text;info.title="查看分支、投影及规划用时";info.disabled=play.disabled=scrub.disabled=true;scrub.value=0;repaint();
  }
  function showClock(){
    info.textContent=plan.paths.length+" 段 · "+(total/1000).toFixed(2)+" s";
    if(t>0)info.textContent=(t/1000).toFixed(2)+" / "+(total/1000).toFixed(2)+" s";
    scrub.value=total?t*1000/total:0;repaint();
  }
  function tick(now){
    t=Math.min(total,Math.max(0,now-start));showClock();
    if(t>=total)pause();else frame=requestAnimationFrame(tick);
  }
  function toggle(){
    if(!plan||!total||busy())return;
    if(frame)return pause();
    if(t>=total)t=0;
    start=performance.now()-t;play.textContent="Ⅱ";play.setAttribute("aria-label","暂停离线轨迹");frame=requestAnimationFrame(tick);
  }
  function changed(){
    const renew=auto;
    clear(renew?"更新中…":"未规划");
    window.Workspace?.resolved();
    if(renew&&project.steps.length){
      auto=true;
      queued=setTimeout(()=>{if(auto&&sample()&&!busy()&&!pendingAction()&&!manual.holding())generate(project.steps,null,false,true);else clear();},480);
    }else if(renew)clear();
  }
  const stamp=()=>{const s=sample();return s?JSON.stringify([state.command_epoch,state.calibration,s.target_counts||s.q,s.jog_reference,s.inputs,s.outputs,multiplier()]):"";};
  function check(){
    if((plan||pending)&&(busy()||origin!==stamp()||(activeDraft&&!activeDraft())))clear("需重新生成");
    const now=sample()?.pose?.slice(0,3);
    if(!now){capturing=false;lastPose=null;return;}
    if(busy()&&!capturing){live=lastPose?[lastPose]:[];capturing=true;}
    if(capturing){
      const prev=live.at(-1);
      if(!prev||now.some((v,i)=>Math.abs(v-prev[i])>.001)){
        live.push(now);
        if(live.length>1600)live=live.filter((_,i)=>i%2===0);
        repaint();
      }
      if(!busy()){capturing=false;repaint();}
    }
    lastPose=now;
  }
  // Inspect the actual native preview start, never infer the previous instruction
  // from neighbouring rows: a call, IF or loop can change the executed path.
  function inspectArc(paths){
    for(const p of paths){
      if(p.type!=="MOVEC")continue;
      const r=editor.row(p.index),a=p.xyz[0],b=pointBy(r?.via)?.pose,c=pointBy(r?.target)?.pose;
      if(!a||!b||!c)continue;
      const u=a.map((v,i)=>b[i]-v),v=a.map((x,i)=>c[i]-x);
      const d=Math.hypot(u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0])/Math.max(Math.hypot(...v),1e-12);
      if(d<.001)return "第 "+p.index+" 行 MoveC · 三点近共线，辅助点离起终点连线不足 0.001 mm。建议移开辅助点。";
    }
    return "";
  }
  async function generate(steps=project.steps,onlyId=null,details=false,passive=false,draft=null,stillCurrent=null){
    if(!sample()||pendingAction()||busy()||manual.holding())return notify("请在连接稳定且停止运行时预览。",true);
    if(!steps?.length)return notify("流程为空。请插入运动指令或加载示例程序。",true);
    if(pending&&!passive&&!draft)return;
    if(window.Points.dirty()&&!passive)return notify("点位有待应用的修改。请点「应用」，或按 Esc 取消编辑。",true);
    clear("规划中…");auto=steps===project.steps&&!onlyId;pending=true;only=onlyId;origin=stamp();
    activeDraft=stillCurrent;
    const token=version,current=project;
    try{
      const data=draft ? {steps,routes:[draft],override:multiplier()} : payload(steps);
      if(onlyId)data.onlyId=onlyId;
      const result=await request("preview",data,35000);
      if(token!==version||current!==project)return;
      if(origin!==stamp()||busy()||(stillCurrent&&!stillCurrent()))return clear("需重新生成");
      pending=false;plan=result;
      total=result.paths.reduce((n,p)=>n+p.ms,0);
      play.disabled=scrub.disabled=!total;info.disabled=false;showClock();
      info.title="回放只计运动时间。单击查看投影、分支和用时详情。预览假设 WaitDI 可满足，未检查障碍物。";
      window.Workspace?.resolved();window.GYH?.flash("preview",8500);
      if(steps===project.steps)nearWarning=inspectArc(result.paths);
      if(nearWarning){
        el("nearArc").hidden=false;el("nearArc").title=nearWarning;
        window.Workspace?.problem(nearWarning);window.GYH?.flash("geometry",15000);
        if(!details)notify(nearWarning,true);
      }
      if(details&&!el("dlg").open&&!manual.holding())editor.details(result,onlyId);
      else if(!passive&&!nearWarning)notify("离线规划 "+result.paths.length+" 段 · 不含等待时间，未检查障碍物");
    }catch(e){
      if(token!==version||current!==project)return;
      if(stillCurrent&&!stillCurrent())return clear("需重新生成");
      pending=false;info.textContent="规划失败";info.disabled=false;
      if(steps===project.steps)editor.locateError(e);
      info.title=e.message;notify(e.name==="TimeoutError"?"规划超时，请拆分程序后重试。":e.message,true);
    }
  }
  function overlay(g,view,w,h){
    points=[];
    if(el("showPath").getAttribute("aria-pressed")==="false")return;
    const dark=document.documentElement.dataset.theme==="dark",violet=dark?"#c1acff":"#5b36ce";
    const dot=(p,r,fill,stroke,width=1.5)=>{
      g.beginPath();g.arc(p[0],p[1],r,0,Math.PI*2);g.fillStyle=fill;g.fill();g.lineWidth=width;g.strokeStyle=stroke;g.stroke();
    };
    g.save();
    let marker,markXYZ,elapsed=0;
    if(live.length>1){
      g.beginPath();let first=true;
      for(const v of live){const p=view.project(v);if(!p){first=true;continue;}
        if(first)g.moveTo(...p);else g.lineTo(...p);first=false;}
      g.strokeStyle=dark?"#60d5ff":"#147aa5";g.lineWidth=2.5;g.stroke();
    }
    for(const path of plan?.paths||[]){
      g.beginPath();let open=false;
      for(const v of path.xyz){
        const p=view.project(v);
        if(!p){open=false;continue;}
        if(open)g.lineTo(...p);else g.moveTo(...p);open=true;
      }
      g.lineWidth=5;g.strokeStyle=dark?"#28204b":"#ffffffcc";g.stroke();
      g.lineWidth=2.5;g.strokeStyle=path.type==="MOVEC"?dark?"#51dfbf":"#008d75":violet;g.stroke();
      if(!marker&&t<=elapsed+path.ms){
        const u=Math.max(0,(t-elapsed)/Math.max(1,path.ms))*(path.xyz.length-1),i=Math.floor(u);
        const a=path.xyz[i],b=path.xyz[i+1]||a;
        if(a){markXYZ=a.map((v,k)=>v+(b[k]-v)*(u-i));marker=view.project(markXYZ);}
      }
      elapsed+=path.ms;
    }
    const selected=new Set(Points.selected()),primary=Points.active();
    for(const p of project.points){
      const xy=view.project(p.pose);if(!xy||xy[0]<0||xy[1]<0||xy[0]>w||xy[1]>h)continue;
      points.push({xy,id:p.id});const chosen=selected.has(p.id);
      dot(xy,chosen?5:3,chosen?"#7b4de3":"#fff",chosen?"#fff":"#7953d9");
    }
    const xy=primary&&view.project(primary.pose);
    if(xy&&xy[0]>=0&&xy[0]<=w&&xy[1]>=0&&xy[1]<=h){
      dot(xy,9,"#8958ee22",violet,2);
      const label=primary.name.slice(0,15);g.font="600 12px Segoe UI, Microsoft YaHei";g.textBaseline="middle";
      const width=g.measureText(label).width+16,x=Math.min(w-width-4,Math.max(2,xy[0]+16)),y=Math.min(h-25,Math.max(42,xy[1]-33));
      g.fillStyle="#6340ca";g.beginPath();g.roundRect(x,y,width,22,5);g.fill();g.fillStyle="white";g.fillText(label,x+8,y+11);
    }
    if(marker&&t>0)dot(marker,5,"#ff9828","#fff",2);
    // XY detail remains legible for short courses that span just a few pixels
    // in the world view. This is a projection, not a collision check.
    const traces=plan?.paths?.length?plan.paths:live.length>1?[{xyz:live,type:"LIVE"}]:[];
    if(traces.length&&mini&&w>490&&h>205){
      const size=Math.min(155,w*.22,h*.43),x=w-size-58,y=h-size*.72-31;
      let xmin=Infinity,ymin=Infinity,xmax=-Infinity,ymax=-Infinity;
      for(const p of traces)for(const [a,b] of p.xyz){
        xmin=Math.min(a,xmin);xmax=Math.max(a,xmax);ymin=Math.min(b,ymin);ymax=Math.max(b,ymax);
      }
      const k=Math.min((size-22)/Math.max(.1,xmax-xmin),(size*.72-31)/Math.max(.1,ymax-ymin));
      const local=v=>[x+size/2+(v[0]-(xmin+xmax)/2)*k,y+size*.36+8-(v[1]-(ymin+ymax)/2)*k];
      g.fillStyle=dark?"#22243ae8":"#fffffff2";g.strokeStyle=dark?"#63617b":"#c8cae6";g.lineWidth=1;
      g.beginPath();g.roundRect(x,y,size,size*.72,7);g.fill();g.stroke();
      g.font="600 11px Segoe UI, Microsoft YaHei";g.fillStyle=dark?"#ddd9f5":"#5a5d77";g.fillText((plan?"规划":"反馈采样")+" · XY",x+8,y+12);
      for(const p of traces){
        g.beginPath();p.xyz.forEach((v,i)=>g[i?"lineTo":"moveTo"](...local(v)));
        g.strokeStyle=p.type==="LIVE"?"#299dc8":p.type==="MOVEC"?(dark?"#51dfbf":"#008d75"):violet;
        g.lineWidth=2;g.stroke();
      }
      const beg=local(traces[0].xyz[0]),end=local(traces.at(-1).xyz.at(-1));
      dot(beg,3,"#24be95","#fff",1);dot(end,2.5,"#f27a3b","#fff",1);
      if(markXYZ&&t>0)dot(local(markXYZ),4,"#ff9828","#fff",1.5);
    }
    g.restore();
  }
  function pick(x,y,e){
    const d=p=>Math.hypot(p.xy[0]-x,p.xy[1]-y);
    const hit=points.filter(p=>d(p)<10).sort((a,b)=>d(a)-d(b))[0];
    if(hit){window.Workspace?.showPoints();Points.pick(hit.id,e);}
  }
  function focus(){
    const p=Points.active()?.pose||poseNow();
    if(p)RobotView.setView("focus",p);
  }
  for(const id of ["showGrid","showAxes","showPath"])el(id).onclick=()=>{
    el(id).setAttribute("aria-pressed",String(el(id).getAttribute("aria-pressed")!=="true"));repaint();
  };
  el("camera").onchange=e=>{if(e.target.value)RobotView.setView(e.target.value);e.target.value="";};
  el("nearArc").onclick=()=>window.Workspace?.locate(nearWarning);
  el("mapToggle").onclick=()=>{mini=!mini;el("mapToggle").setAttribute("aria-pressed",String(mini));repaint();};
  el("focusPt").onclick=focus;
  el("planNow").onclick=()=>generate();
  el("override").addEventListener("input",()=>{if(plan||pending||auto)changed();});
  play.onclick=toggle;scrub.oninput=()=>{pause();t=total*Number(scrub.value)/1000;showClock();};
  info.onclick=()=>{if(plan)editor.details(plan,only);else window.Workspace?.locate(info.title);};
  return {generate,changed,clear,check,focus,overlay,pick,toggle,running,warning:()=>nearWarning};
})();
