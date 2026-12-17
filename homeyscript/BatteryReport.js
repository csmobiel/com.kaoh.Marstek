// Read-only Battery_Plan -> Marstek report. No actuator or Logic writes.
const COST=825;
const ids=['OFF','HOLD','NOM','NET_CHARGE','SOLAR_CHARGE','EMERGENCY_CHARGE'];
const num=x=>typeof x==='number'&&Number.isFinite(x);
const round=(x,n=2)=>num(x)?Math.round(x*10**n)/10**n:null;
const day=t=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Amsterdam',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(t));
const previousDay=d=>new Date(Date.parse(d+'T00:00:00Z')-86400000).toISOString().slice(0,10);
function buildReport(p,now){
  const today=day(now),yesterday=previousDay(today),f=p?.finance,r=p?.financeReport,q=p?.decision;
  const validFinance=f?.schema===1&&f.daily&&num(f.total?.savings)&&!p.financeError;
  const fresh=q&&num(q.at)&&q.at<=now+10000&&num(q.validUntil)&&now<q.validUntil;
  const current=fresh&&ids.includes(q.mode)?q.mode:'—';
  const fallback=fresh&&(p.inputs?.planningDataFallback||String(q.reason).startsWith('DATA_INVALID_'));
  const validForecast=fresh&&!fallback&&r?.day===today&&r.remainingTodayComplete===true&&num(r.expectedToday)&&!r.accountingError;
  const todayBucket=f?.daily?.[today];
  const old=Object.entries(f?.daily||{}).filter(([k,v])=>k<today&&num(v?.savings));
  const archive=Object.entries(f?.archivedByMonth||{}).filter(([k,v])=>/^\d{4}-\d{2}$/.test(k)&&num(v?.savings));
  const sum=(entries,predicate)=>entries.filter(([k])=>predicate(k)).reduce((a,[,v])=>a+v.savings,0);
  const completed=validFinance?old.reduce((a,[,v])=>a+v.savings,0)+archive.reduce((a,[,v])=>a+v.savings,0):null;
  // Total from the ledger minus the still-open calendar day; archive guards
  // against loss of monthly/yearly history as detailed daily data is pruned.
  const total=validFinance?f.total.savings-(num(todayBucket?.savings)?todayBucket.savings:0):null;
  const month=validFinance?sum(old,k=>k.startsWith(today.slice(0,7)))+sum(archive,k=>k===today.slice(0,7)):null;
  const year=validFinance?sum(old,k=>k.startsWith(today.slice(0,4)))+sum(archive,k=>k.startsWith(today.slice(0,4))):null;
  const schedule=Array.isArray(p?.schedule)?p.schedule:[];
  const usable=fresh&&!fallback&&schedule.length>0&&schedule.every(x=>ids.includes(x.mode)&&num(Date.parse(x.start))&&num(Date.parse(x.end)));
  const next=usable?schedule.find(x=>Date.parse(x.start)>now&&x.mode!==current):null;
  const midnight=usable?schedule.find(x=>day(Date.parse(x.end)-1)===today&&day(Date.parse(x.end))!==today):null;
  const fullDays=validFinance?old.reduce((a,[,v])=>a+(num(v.coverageMs)&&v.coverageMs>=23*3600000&&v.missingIntervals===0?1:0),0)+archive.reduce((a,[,v])=>a+(num(v.fullDays)?v.fullDays:0),0):0;
  // Don't annualize a winter week. Require a full year of sufficiently covered completed days.
  const fullDaysSavings=validFinance?old.filter(([,v])=>num(v.coverageMs)&&v.coverageMs>=23*3600000&&v.missingIntervals===0).reduce((a,[,v])=>a+v.savings,0)+archive.reduce((a,[,v])=>a+(num(v.fullDaysSavings)?v.fullDaysSavings:0),0):null;
  const payback=validFinance&&fullDays>=365&&num(fullDaysSavings)&&fullDaysSavings>0&&num(completed)&&Math.abs(completed-total)<.01&&f.total.missingIntervals===0?COST/(fullDaysSavings/fullDays*365):null;
  const missingToday=validFinance&&(todayBucket?.missingIntervals>0||r?.qualityToday?.unpricedChargeKWh>0||r?.qualityToday?.unpricedDischargeKWh>0);
  const missing=validFinance&&(f.total.missingIntervals>0||missingToday);
  const stoppedCurrent=fresh&&['NOM','SOLAR_CHARGE','NET_CHARGE','EMERGENCY_CHARGE'].includes(q.mode)&&p.lastSafetyStop?.id===q.id&&p.lastSafetyStop?.at>=q.at;
  const status=stoppedCurrent?(p.lastSafetyStop.verified?'Veiligheidsstop - uitvoering onderbroken':'STOP niet bevestigd'):!fresh?'Planning verouderd':p.financeError||!validFinance?'Rapportage onbeschikbaar':fallback?(p.planningQuality?.invalidCount>=2?'Fout / gegevensstoring':'Tijdelijke gegevensstoring'):/BATTERY|INVALID|ERROR|EXPIRED|FAULT/i.test(String(q.reason))?'Fout / gegevensstoring':missing?'Financiële data onvolledig':p.execution?.verified===false?'Uitvoering niet bevestigd':'Normaal';
  return {schema:1,generatedAt:now,values:{
    report_expected_today:validForecast&&validFinance&&!missingToday?round(r.expectedToday):null,
    report_yesterday:validFinance&&num(f.daily?.[yesterday]?.savings)?round(f.daily[yesterday].savings):null,
    report_month:round(month),report_year:round(year),report_total:round(total),
    report_recovered:num(total)?round(total/COST*100):null,report_payback:round(payback,1),
    report_mode:current,report_next_mode:next?.mode||'—',
    report_next_time:next?new Intl.DateTimeFormat('nl-NL',{timeZone:'Europe/Amsterdam',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(next.start)):'—',
    report_midnight_soc:midnight&&num(midnight.socEnd)?round(midnight.socEnd,0):null,report_status:status
  }};
}

async function publish(Homey){
  const app=await Homey.apps.getApp({id:'com.kaoh.marstek'});
  const ver=String(app.version||'').split('.').map(Number);
  if(!app.enabled||ver.length!==3||ver.some(x=>!Number.isInteger(x))||ver[0]<1||ver[0]===1&&(ver[1]<5||ver[1]===5&&ver[2]<25))return 'WACHT_OP_MARSTEK_1.5.25';
  const vars=Object.values(await Homey.logic.getVariables());
  const v=vars.find(x=>x.name==='Battery_Plan'&&x.type==='string');
  if(!v)throw Error('Battery_Plan ontbreekt');
  const p=JSON.parse(v.value);
  const devices=await app.get({path:'/devices'});
  const device=devices.devices?.find(d=>d.id==='venus_battery_mxnelk7z'&&d.driver==='venus');
  if(!device)throw Error('Gekoppelde Venus E niet gevonden');
  const report=buildReport(p,Date.now());
  const result=await app.post({path:'/plannerReport',body:{...report,deviceId:device.id}});
  if(result?.success!==true)throw Error(result?.error||'Rapportage niet bevestigd');
  return 'OK';
}

return await publish(Homey);
