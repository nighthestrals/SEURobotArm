"use strict";

// One frozen six-axis frame. Only POST to the offline calculator, never /api/action.
window.Calibration = (() => {
  const fmt = (values, places=4) => values.map(v => v.toFixed(places)).join("   ");
  const vector = (node, title) => {
    const words = node.value.trim().split(/[\s,，]+/);
    if (words.length !== 6 || words.some(s => !s || !Number.isFinite(Number(s))))
      throw Error(title+"应为 J1 至 J6 共六个数，可用空格或逗号分隔。");
    return words.map(Number);
  };

  function show() {
    if (state.mode !== "simulate") return;
    const profile = state.calibration;
    const station = input(profile?.station || "模拟工位");
    const raw = input(sample()?.actual_counts?.join(" ") || "");
    const basis = select([["raw","仅复现旧表"],["apos_deg","原厂 APOS（°）"],
      ["dh_deg","课程 DH 角（°）"],["zero_deg","已有编码器零点（°）"]],
      profile?.zero_deg.length ? "zero_deg" : "raw");
    const angles = input(profile?.zero_deg.join(" ") || "");
    for (const n of [raw, angles]) n.removeAttribute("maxlength");
    const reference = field("六轴参考值 · J1 至 J6", angles);
    const status = part("div", "", "cal-report");
    const note = part("p", "输入同一台机械臂、同一静止姿势的计数与独立角度。请勿把面板关节角当作原厂 APOS。计算只在模拟器中进行。");
    const source = profile ? profile.station+" · "+profile.source+
      (profile.replay ? " · 起始样本 "+profile.replay : "") : "当前使用实验二零点表";
    const hint = part("p",source+"。下方是打开窗口时的模拟反馈，点动后会与起始样本不同。","hint");
    const save = btn("导出标定文件", () => {
      const a=part("a");
      a.download="station.local.json";
      a.href=URL.createObjectURL(new Blob([JSON.stringify(checked,null,2)],{type:"application/json"}));
      a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),1000);
    });
    let checked=null, revision=0;
    function reset() {
      revision++; checked=null; save.disabled=true; status.replaceChildren();
      reference.hidden=basis.value==="raw";
    }
    for (const n of [station, raw, angles, basis]) n.oninput=reset;
    basis.onchange=()=>{angles.value="";reset();};
    reset();
    const run = btn("计算并模拟六向", async () => {
      reset();
      const current=revision;
      try {
        const row = {actual_counts:vector(raw,"计数")};
        const data = {station:station.value.trim(),samples:[row]};
        if (basis.value==="zero_deg") data.zero_deg=vector(angles,"零点");
        else if (basis.value!=="raw") row[basis.value]=vector(angles,"关节角");
        run.disabled=true;
        status.textContent="正在离线计算…";
        const result=await request("calibration",data,30000);
        if (revision!==current) return;
        checked=data; save.disabled=false;
        status.replaceChildren(part("b",result.source),
          part("code","零点 °  "+fmt(result.zero_deg,6)),
          part("code","DH °   "+fmt(result.dh_deg,3)),
          part("code","XYZ mm "+fmt(result.xyz,3)),
          part("code","法兰 +Z  "+fmt(result.flange_z)));
        if (result.current) {
          const table=part("table");
          const header=table.insertRow();
          for (const label of ["1 mm","ΔX","ΔY","ΔZ",...(result.legacy?["旧表指令的 ΔXYZ"]:[])])
            header.append(part("th",label));
          result.current.forEach((v,i)=>{
            const tr=table.insertRow();
            tr.insertCell().textContent=["+X","−X","+Y","−Y","+Z","−Z"][i];
            if(typeof v==="string") {
              const cell=tr.insertCell();
              cell.colSpan=3; cell.className="error"; cell.textContent=v;
            } else for (const a of v) tr.insertCell().textContent=a.toFixed(4);
            if(result.legacy) {
              const old=result.legacy[i];
              tr.insertCell().textContent=typeof old==="string" ? old : fmt(old,3);
            }
          });
          status.append(table);
        }
        status.append(part("p","位移均按上方零点回算。模型位移不能代表实机精度。导出不会切换当前配置。","hint"));
      } catch(e) {
        if (revision===current) status.replaceChildren(part("p",e.message,"error"));
      } finally { run.disabled=false; }
    }, "primary");
    dialog("工位标定与六向模拟",hint,note,field("工位名",station),
      field("原始计数 · actual_counts",raw),field("参考数据",basis),reference,status);
    el("dialogActions").append(btn("关闭",closeDialog),save,run);
  }

  function showStation() {
    const p=state.calibration, frame=sample();
    if (state.mode!=="hardware" || !p) return;
    const table=part("table"), header=table.insertRow();
    for(const name of ["轴","编码器零点 °","实测计数","面板角 °","课程 DH 角 °"])
      header.append(part("th",name));
    const signs=document.documentElement.dataset.dhSigns.split(",").map(Number);
    p.zero_deg.forEach((z,i)=>{
      const tr=table.insertRow(), q=frame?.q?.[i];
      for(const v of ["J"+(i+1),z.toFixed(6),frame?.actual_counts?.[i]??"—",
        Number.isFinite(q)?q.toFixed(4):"—", Number.isFinite(q)?(q*signs[i]).toFixed(4):"—"])
        tr.insertCell().textContent=v;
    });
    const report=part("div",null,"cal-report");
    report.append(part("b",p.station), table,
      part("p",frame?"计数和角度取自打开窗口时的反馈。":"尚无实时反馈。零点已从本机配置载入。","hint"),
      part("p","本页只读。更换机械臂后请先核对本机零点。旧工程和导入点位不会自动换算。"));
    dialog("实机工位零点",report);
    el("dialogActions").append(btn("关闭",closeDialog));
  }

  return {render() {
    const button=el("calibration");
    if (state.mode==="hardware" && state.calibration) {
      button.hidden=false;
      button.textContent=state.calibration.station.includes("粗标")?"工位粗标":"工位零点";
      button.title=state.calibration.station+" · 只读查看实机零点和反馈";
      button.onclick=showStation;
      return;
    }
    button.hidden=state.mode!=="simulate";
    button.textContent="离线标定";
    button.onclick=show;
    button.title=state.calibration ? state.calibration.station+" · "+state.calibration.source : "核对六轴原始计数和工位零点";
    if (state.calibration)
      el("age").textContent=state.calibration.zero_deg.length ? "离线候选表" : "旧表回放";
  }};
})();
