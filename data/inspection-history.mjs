import {archiveMonths,monthLabel,calendarSchedule,INSPECTION_BRANCHES} from './inspection-history-model.mjs?v=20261109-latest';
const app=window.InspectionApp,tab=document.getElementById('tab-plan');
const $=id=>document.getElementById(id);
let archive=null,loading=false,monthSelectedByUser=false;
function el(tag,className,text){const e=document.createElement(tag);if(className)e.className=className;if(text!==undefined)e.textContent=text;return e;}
const controls=el('div','space-y-2 p-3 rounded-xl bg-slate-950 border border-slate-800');
const label=el('label','block text-xs font-bold text-slate-200','조회할 점검계획');label.htmlFor='inspection-month';
const select=el('select','w-full rounded-lg bg-slate-900 border border-slate-700 p-2 text-xs text-white');select.id='inspection-month';select.append(new Option('현재 점검계획','current'));
const branchLabel=el('label','block text-xs text-slate-300','지사');branchLabel.htmlFor='inspection-history-branch';
const branch=el('select','w-full rounded-lg bg-slate-900 border border-slate-700 p-2 text-xs text-white');branch.id='inspection-history-branch';branch.append(new Option('동서울·경기광주 전체','ALL'),...Object.keys(INSPECTION_BRANCHES).map(b=>new Option(b,b)));
const source=el('p','text-[11px] text-slate-400');source.id='inspection-history-source';source.setAttribute('aria-live','polite');
const retry=el('button','text-xs text-cyan-300 underline','이전 달 자료 다시 불러오기');retry.type='button';retry.hidden=true;
controls.append(label,select,branchLabel,branch,source,retry);
tab.insertBefore(controls,$('inspection-calendar-panel'));
function selectedMonth(){return archive?.months.find(m=>m.month===select.value);}
function currentPackMonth(){
  return Object.keys(app.data.inspection_schedule||{}).filter(k=>/^\d{4}-\d{2}-\d{2}$/.test(k)).sort().at(-1)?.slice(0,7);
}
function labels(){
  const month=selectedMonth(),key=currentPackMonth(),displayMonth=month?.month||key;
  $('inspection-plan-heading').textContent=month?`${monthLabel(month.month)} ITS 점검계획표`:key?`${monthLabel(key)} ITS 점검계획표`:'ITS 점검계획표';
  const headerLabel=displayMonth?`${Number(displayMonth.slice(5))}월 점검계획`:'점검계획';
  const headerText=$('btn-plan-header')?.querySelector('span');
  if(headerText)headerText.textContent=headerLabel;
  if($('btn-plan-mobile'))$('btn-plan-mobile').title=headerLabel;
  select.options[0].textContent=key?`${monthLabel(key)} · 현재 데이터팩`:'현재 점검계획';
  branch.hidden=branchLabel.hidden=!month;
  source.textContent=month?`${month.source} · 동서울·경기광주${month.source_kind==='1팀'?' · 1팀 자료':' · 총괄파일 기준'}`:loading?'이전 달 자료를 불러오는 중입니다.':archive?'이전 달도 위 목록에서 선택해 달력으로 확인하세요.':'이전 달 자료를 아직 불러오지 못했습니다.';
}
function applyMonth(){
  const month=selectedMonth();
  app.setSchedule(month?calendarSchedule(month,app.data,branch.value):null,month?.month||null);
  labels();
}
function applyDefaultMonth(){
  if(!archive||!app.data.branch_code)return;
  if(!monthSelectedByUser){
    const now=new Date();
    const todayMonth=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`;
    select.value=archive.months.some(m=>m.month===todayMonth)?todayMonth:'current';
  }
  if(selectedMonth()||app.scheduleOverride)applyMonth();
  else labels();
}
select.addEventListener('change',()=>{monthSelectedByUser=true;applyMonth();});branch.addEventListener('change',applyMonth);
window.addEventListener('inspection:render',labels);
window.addEventListener('highway:datachange',()=>{
  branch.value=INSPECTION_BRANCHES[app.data.branch_name]?app.data.branch_name:'ALL';
  applyDefaultMonth();
});
async function load(){
  if(loading)return;loading=true;retry.hidden=true;labels();
  try{
    const response=await fetch(new URL('./inspection-history.enc.json?v=20261030-november',import.meta.url));
    if(!response.ok)throw new Error('archive download');
    let data=await app.decrypt(await response.json());
    if(data?.version!==1||!data.months?.length)throw new Error('archive format');
    // Keep April-November unchanged and add the separately encrypted December source.
    try{
      const resp=await fetch(new URL('./inspection-history-december.enc.json?v=20261203-december',import.meta.url));
      if(!resp.ok)throw new Error('December download');
      const cipher=await resp.json();
      if(!cipher?.encrypted||cipher.packing!=='gzip-json'||typeof cipher.ciphertext_base64!=='string')throw new Error('December cipher');
      const ciphertext=Array.from(atob(cipher.ciphertext_base64),c=>c.charCodeAt(0));
      const wrapper=await app.decrypt({encrypted:true,iv:cipher.iv,ciphertext});
      if(wrapper?.format!=='gzip-json')throw new Error('December archive format');
      const gzip=Uint8Array.from(atob(wrapper.payload),c=>c.charCodeAt(0));
      const inflated=new Blob([gzip]).stream().pipeThrough(new DecompressionStream('gzip'));
      const month=JSON.parse(await new Response(inflated).text());
      if(month?.month!=='2026-12'||month.groups?.length!==45||month.cell_count!==160||month.branches?.join('|')!=='경기광주지사|동서울지사')throw new Error('December validation');
      data={...data,months:[...data.months.filter(m=>m.month!=='2026-12'),month]};
    }catch(error){console.warn('[InspectionHistory] December unavailable:',error);}
    // ITS monthly v1
    const monthlyKeys = ["2027-01"];
    const additions=await Promise.all(monthlyKeys.map(async key=>{
      try{
        const r=await fetch(new URL('./inspection-history-'+key+'.enc.json',import.meta.url));
        if(!r.ok)throw new Error('monthly download');
        const raw=await r.json();
        if(!raw.encrypted||raw.packing!=='gzip-json')throw new Error('monthly file');
        const ciphertext=Array.from(atob(raw.ciphertext_base64),c=>c.charCodeAt(0));
        const packed=await app.decrypt({encrypted:true,iv:raw.iv,ciphertext});
        if(packed?.format!=='gzip-json')throw new Error('monthly format');
        const bytes=Uint8Array.from(atob(packed.payload),c=>c.charCodeAt(0));
        const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        const m=await new Response(stream).json();
        if(m.month!==key||m.branches.join('|')!=='경기광주지사|동서울지사'||
           !m.groups.length||m.groups.some(g=>!g.date.startsWith(key+'-')||!m.branches.includes(g.branch))||
           m.groups.reduce((n,g)=>n+g.items.length,0)!==m.cell_count)throw new Error('monthly validation');
        return m;
      }catch(err){console.warn('[InspectionHistory]',key,err);return null;}
    }));
    data={...data,months:[...data.months,...additions.filter(m=>m&&!data.months.some(old=>old.month===m.month))]};
    // End ITS monthly v1
    const previous=select.value;
    archive=data;select.replaceChildren(new Option(select.options[0].textContent,'current'),...archiveMonths(archive).map(m=>new Option(`${monthLabel(m.month)} · ${m.source_kind}`,m.month)));
    if(monthSelectedByUser)select.value=previous;
    if(INSPECTION_BRANCHES[app.data.branch_name]&&!app.scheduleOverride)branch.value=app.data.branch_name;
    applyDefaultMonth();
  }catch{retry.hidden=false;}finally{loading=false;labels();}
}
retry.addEventListener('click',load);void load();
