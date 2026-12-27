"use strict";

function createManual(){
  const settings={xyz:[1,20],abc:[1,5],axis:[1,5]};
  const hotkeys=["AD","SW","QE","JL","KI","UO"];
  const ports=[...workpiecePorts,4,5];
  let joint=false,continuous=false,key="",held=null;
  const info=()=>joint?["axis"]:["xyz","abc"];
  const valid=x=>Number.isFinite(x)&&x>0;
  function persist(){
    if(!key)return;
    try {localStorage.setItem(key,JSON.stringify({settings,joint,continuous,ratio:el("override").value}));}
    catch {notify("无法保存点动设置，本次仍可使用。",true);}
  }
  function load(mode){
    key="arm-manual."+mode;
    let data={};
    try {data=JSON.parse(localStorage.getItem(key))||{};}catch{}
    for(const k in settings){
      const v=data.settings?.[k];
      if(Array.isArray(v)&&v.length===2&&v.every(valid))settings[k]=v;
    }
    joint=data.joint===true;continuous=data.continuous===true;
    el("keyboard").checked=false;
    el("override").value=data.ratio||100;ratio();controls();
  }
  function ratio(){el("ratio").textContent=el("override").value+"%";}
  el("override").oninput=()=>{ratio();persist();};
  function cancel(stop=true){
    if(!held)return;
    clearInterval(held.timer);
    held.button.classList.remove("holding");held=null;
    if(stop)act("stop");
  }
  async function start(button,axis,sign,source){
    if(held||!canMove()||!(window.Workspace?.canJog()??(pageId==="teach"))||el("dlg").open)return;
    const [step,speed]=settings[joint?"axis":axis<3?"xyz":"abc"];
    if(!valid(speed)||(!continuous&&!valid(step)))return notify("请填写大于零的步距和速度。",true);
    const kind=joint?"JOINT":"JOG";
    if(!continuous){
      const delta=Array(6).fill(0);delta[axis]=step*sign;
      return act("run",{steps:[{type:kind,id:uid(),delta,speed}],override:multiplier()});
    }
    const h=held={source,button,token:uid(),seen:false};
    const session={token:h.token,command_epoch:state.command_epoch};
    button.classList.add("holding");
    try{
      await request("action",{op:"hold",kind,axis,sign,speed:speed*multiplier(),...session},1500);
      if(held!==h)return;
      let pending=false;
      h.timer=setInterval(async()=>{
        if(held!==h||pending)return;
        pending=true;
        try{await request("action",{op:"keep",...session},350);}
        catch{if(held===h)cancel();}
        finally{pending=false;}
      },100);
    }catch(e){
      if(held===h){cancel();notify(e.message,true);}
    }
  }
  function controls(){
    for(const [id,on] of Object.entries({cart:!joint,joint,byStep:!continuous,byHold:continuous}))
      el(id).setAttribute("aria-pressed",String(on));
    const legend=part("div",null,"settingrow hint");
    legend.append(part("span","分量"),part("span","单步步距"),part("span","目标速度"));
    el("settings").replaceChildren(legend);
    for(const k of info()){
      const label={xyz:"平移",abc:"旋转",axis:"关节"}[k],unit=k==="xyz"?"mm":"°";
      const r=part("div",null,"settingrow");r.append(part("span",label));
      ["步距","速度"].forEach((name,i)=>{
        const n=input(settings[k][i]??"","number");n.min="0";n.id=k+i;
        n.disabled=continuous&&!i;n.setAttribute("aria-label",label+name);
        n.oninput=()=>{settings[k][i]=n.valueAsNumber;presets();};
        n.dataset.default=i?(k==="xyz"?20:5):1;
        n.onchange=()=>{if(!valid(n.valueAsNumber))notify(label+name+"必须为正数。按 Alt+0 恢复默认值。",true);else persist();};
        const wrap=part("label",null,"unitwrap");
        wrap.append(n,part("span",unit+(i?"/s":""),"unit"));r.append(wrap);
      });
      el("settings").append(r);
    }
    presets();
    el("axes").replaceChildren();
    (joint?joints:names).forEach((axis,i)=>{
      const r=part("div",null,"axis"),v=part("span");
      v.append(part("strong","—"),part("small",!joint&&i<3?" mm":" °"));r.append(part("span",axis),v);
      for(const sign of [-1,1]){
        const b=btn((sign<0?"−":"+")+axis,()=>{if(!continuous)start(b,i,sign);});
        b.append(part("kbd",hotkeys[i][sign<0?0:1]));
        b.onpointerdown=e=>{
          if(!continuous||e.button!==0||!e.isPrimary||held)return;
          e.preventDefault();b.setPointerCapture(e.pointerId);start(b,i,sign,e.pointerId);
        };
        b.oncontextmenu=e=>e.preventDefault();
        b.onlostpointercapture=e=>{if(held?.source===e.pointerId)cancel();};
        r.append(b);
      }
      el("axes").append(r);
    });
    el("jogHint").textContent=continuous?"按住移动，松开停止":"每次按下移动一个步距";
    el("precision").textContent=joint?"关节峰值最高 50 °/s。":"XYZ 沿基座轴平移，保持法兰姿态。ABC 为固定轴角。";
    update();
  }
  function presets(){
    el("presets").hidden=continuous;
    el("presets").replaceChildren(part("span",joint?"步距 °":"步距 mm / °","hint"),...[.1,.5,1,5,10,20].map(n=>{
      const b=btn(n,()=>{
        for(const k of info()){settings[k][0]=n;el(k+"0").value=n;}
        persist();presets();
      });
      b.setAttribute("aria-pressed",String(info().every(k=>settings[k][0]===n)));return b;
    }));
  }
  for(const [id,set] of Object.entries({cart:()=>joint=false,joint:()=>joint=true,byStep:()=>continuous=false,byHold:()=>continuous=true})){
    el(id).onclick=()=>{cancel();set();persist();controls();};
  }
  window.addEventListener("keydown",e=>{
    if(e.defaultPrevented||e.keyCode===229||window.Workspace?.captures()||!el("keyboard").checked||e.repeat||e.isComposing||e.ctrlKey||e.metaKey||e.altKey||e.shiftKey||
      !(window.Workspace?.canJog()??(pageId==="teach"))||el("dlg").open||e.target.closest?.("input:not([type=checkbox]),textarea,select,[contenteditable]"))return;
    if(window.Workspace?.all()&&!e.target.closest?.(".jog-card"))return;
    if(!/^Key[A-Z]$/.test(e.code))return;
    const key=e.code.slice(3),axis=hotkeys.findIndex(keys=>keys.includes(key));
    if(axis<0)return;
    e.preventDefault();
    const dir=hotkeys[axis].indexOf(key);
    start(el("axes").children[axis].querySelectorAll("button")[dir],axis,dir?1:-1,e.code);
  });
  window.addEventListener("keyup",e=>{if(held?.source===e.code)cancel();});
  for(const event of ["pointerup","pointercancel"])
    window.addEventListener(event,e=>{if(held?.source===e.pointerId)cancel();},true);
  window.addEventListener("blur",()=>cancel());
  document.addEventListener("visibilitychange",()=>{if(document.hidden)cancel();});
  el("keyboard").onchange=()=>{cancel();update();};
  ports.forEach(port=>{
    const b=btn("",()=>act("out",{port,on:!(sample()?.outputs&(1<<port))}));
    b.append(part("b","DO"+port+" · "+bits[port]),part("span","—"));el("quickPorts").append(b);
  });
  function update(){
    const s=sample(),v=joint?s?.q:s?.pose;
    if(held){
      if(state.program?.token===held.token)held.seen=true;
      else if(!state.owner||!s||held.seen)cancel(false);
    }
    el("axes").classList.toggle("hotkeys",el("keyboard").checked);
    Array.from(el("axes").children).forEach((r,i)=>{
      r.querySelector("strong").textContent=fixed(v?.[i]);
      for(const b of r.querySelectorAll("button"))b.disabled=b!==held?.button&&(!canMove()||!!held);
    });
    el("insertion").textContent=editor.location();
    Array.from(el("quickPorts").children).forEach((b,i)=>{
      const on=!!(s?.outputs&(1<<ports[i]));
      b.disabled=!s?.io_ready||!state.owner||busy()||!!held||pendingAction();
      b.setAttribute("aria-pressed",s?.io_ready?String(on):"mixed");
      b.lastChild.textContent=!s?.io_ready?"—":on?"ON":"OFF";
    });
  }
  controls();
  return {load,update,cancel,holding:()=>!!held};
}
