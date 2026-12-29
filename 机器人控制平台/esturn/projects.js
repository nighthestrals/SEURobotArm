"use strict";

// One writer per mode and origin. A stale client can still export its draft.
function projectShelf() {
  let key="", book=null, writing=false, release=null, acquiring=false, issue="", dirty=false;
  let lastAttempt=0, unreadable=false;
  const active=()=>book.entries.find(x=>x.id===book.active);
  const entry=p=>({id:uid(),updated:Date.now(),data:p,versions:[]});
  const eligible=()=>key && state.mode && !state.closing && (!state.connected||state.owner);
  function info(){
    if(!key)return "正在载入工程";
    if(issue)return issue;
    if(!eligible()||!writing)return "只读页面 · 工程由控制页或另一个标签页编辑，可导出当前副本。";
    return "";
  }
  function showStatus(){
    const n=el("sessionInfo"),msg=info();
    n.textContent=msg;n.hidden=!msg;n.classList.toggle("error",!!issue);
    if(book)el("storage").textContent=issue?"未保存 · 请导出工程":`${project.name} · 修订 ${book.revision} · ${writing?"浏览器本地":"只读"}`;
  }
  function read(){
    if(!key||dirty)return;
    try{
      const source=localStorage.getItem(key);
      if(source){
        const stored=JSON.parse(source);
        if(!Array.isArray(stored.entries)||!stored.entries.length||!stored.entries.some(x=>x.id===stored.active))throw Error("工程目录无效");
        for(const item of stored.entries){
          if(!item.id||!Array.isArray(item.versions))throw Error("工程条目无效");
          validate(item.data);
        }
        book=stored;project=active().data;
      }else{
        const legacy=state.calibration ? null : localStorage.getItem("arm-studio.v1."+state.mode);
        project=legacy?validate(JSON.parse(legacy)):emptyProject();
        const item=entry(project);
        book={revision:0,active:item.id,entries:[item]};
      }
      issue="";unreadable=false;
    }catch(e){
      unreadable=true;
      const item=entry(emptyProject());book={revision:0,active:item.id,entries:[item]};project=item.data;
      issue="浏览器工程无法恢复，已保留原数据。请导出新工程。";
    }
    refreshProject();showStatus();
  }
  function stopWriting(){
    writing=false;
    if(release){release();release=null;}
  }
  function reconcile(){
    if(!eligible()){
      if(writing)stopWriting();
      showStatus();return;
    }
    if(writing||acquiring||Date.now()-lastAttempt<400)return;
    const name=key;
    lastAttempt=Date.now();
    const grant=()=>{
      if(name!==key||!eligible())return;
      read();writing=true;
      if(dirty)persist();else showStatus();
    };
    if(!navigator.locks){grant();return;}
    acquiring=true;
    navigator.locks.request(key,{ifAvailable:true},async lock=>{
      if(!lock)return;
      grant();
      if(writing)await new Promise(resolve=>{release=resolve;});
    }).catch(()=>{issue="无法取得工程写入权，请关闭重复的控制页后重新打开。";}).finally(()=>{acquiring=false;});
  }
  function load(mode){
    stopWriting();key="arm-studio.v12."+mode;lastAttempt=0;dirty=false;read();reconcile();
  }
  function persist(){
    if(!eligible()||!writing||!book){
      if(book){
        dirty=true;issue="工程暂存在内存中，恢复写入权后将重试保存。可先导出工程。";showStatus();
      }
      notify(issue||"此页面没有工程写入权。",true);return false;
    }
    try{
      if(unreadable)throw Error("本地工程读取失败，已保留原数据，请导出当前工程。");
      const current=JSON.parse(localStorage.getItem(key)||"null");
      if((current?.revision??0)!==book.revision)throw Error("工程已被其他页面更新，请导出本页草稿后刷新。");
      Object.assign(active(),{updated:Date.now(),data:project});
      const next={...book,revision:book.revision+1};
      localStorage.setItem(key,JSON.stringify(next));
      book=next;dirty=false;issue="";showStatus();return true;
    }catch(e){
      dirty=true;
      issue=e.name==="QuotaExceededError"?"存储空间已满，本次修改仅在内存中。请立即导出工程。":"未保存 · "+e.message;
      showStatus();notify(issue,true);return false;
    }
  }
  function switchTo(item){
    if(!canEdit()||recording)return notify("请先结束录制或当前程序。",true);
    const next=validate(item.data);
    book.active=item.id;project=next;
    refreshProject();persist();closeDialog();
  }
  function manage(){
    if(!book)return;
    if(window.Points?.dirty())return notify("请先应用或取消点表草稿，再打开工程管理。",true);
    const locked=!canEdit()||!!recording;
    const current=active(),name=input(project.name);
    const controls=row();controls.classList.add("compact");
    const list=part("div",null,"shelf-list");
    function button(label,fn,css){
      const b=btn(label,()=>{if(canEdit()&&!recording)fn();},css);b.disabled=locked;return b;
    }
    function create(copy){
      const p=copy?structuredClone(project):emptyProject();
      const base=name.value.trim();
      p.name=unique(book.entries.map(x=>x.data),base&&base!==project.name?base:(copy?project.name+" 副本":"新工程"));
      const item=entry(p);book.entries.push(item);switchTo(item);
    }
    controls.append(button("新建空工程",()=>create(false)),button("另存为副本",()=>create(true)),
      button("重命名",()=>{if(!name.value.trim())return;project.name=name.value.trim();el("projectName").value=project.name;persist();manage();}),
      button("保存版本",()=>{
        current.versions.unshift({at:Date.now(),data:structuredClone(project)});
        current.versions=current.versions.slice(0,5);persist();manage();
      },"primary"));
    for(const item of [...book.entries].sort((a,b)=>b.updated-a.updated)){
      const p=item.data,info=part("div");
      info.append(part("h3",p.name+(item===current?" · 当前":"")),part("small",`${p.points.length} 点 · ${p.routes.length} 条路线 · ${p.steps.length} 条主流程指令`,"hint"));
      const group=row(info);group.className="item compact";
      if(item!==current)group.append(row(button("打开",()=>switchTo(item)),button("删除",async()=>{
        if(await askConfirm("删除本机工程「"+p.name+"」及其版本？")&&canEdit()){
          book.entries=book.entries.filter(x=>x.id!==item);persist();manage();
        }
      },"danger")));
      list.append(group);
    }
    const versions=part("div",null,"shelf-list");
    for(const v of current.versions){
      const g=row(part("span",v.data.name+" · "+new Date(v.at).toLocaleString()),button("恢复为副本",()=>{
        const p=structuredClone(v.data);p.name=unique(book.entries.map(x=>x.data),p.name+" 恢复");
        const item=entry(p);book.entries.push(item);switchTo(item);
      }));
      g.className="item compact";versions.append(g);
    }
    name.disabled=locked;
    dialog("工程管理",field("工程名称",name),controls,
      part("p",locked?"当前处于只读、执行或录制状态。":"模拟和实机分开保存。每个工程保留最近 5 个手动版本，跨设备使用请导出 JSON。","hint"),
      list,...(current.versions.length?[part("h3","当前工程的历史版本"),versions]:[]));
  }
  window.addEventListener("storage",e=>{
    if(key&&e.key===key&&!dirty&&!writing&&!busy())read();
  });
  window.addEventListener("pagehide",stopWriting);
  el("projects").onclick=manage;
  return {load,reconcile,persist,
    create(copy=false){
      if(window.Points?.dirty())return notify("请先应用或取消点表草稿，再切换工程。",true);
      if(!book||!canEdit()||recording)return notify("请先停止运行或录制，并确认写入权限。",true);
      const p=copy?structuredClone(project):emptyProject();
      p.name=unique(book.entries.map(i=>i.data),copy?project.name+" 副本":"新工程");
      const next=entry(p);book.entries.push(next);switchTo(next);
    },unsaved:()=>dirty,canWrite:()=>!!writing&&!!eligible(),info,
    importProject(p){const item=entry(p);book.entries.push(item);switchTo(item);}};
}
