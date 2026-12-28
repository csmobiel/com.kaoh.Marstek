'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const grid=require('../api/GridControl');
const source=fs.readFileSync(require.resolve('../drivers/venus/device.js'),'utf8');
function harness(mode='NOM'){
  let mono=0,wall=1798400000000,reading='ok',soc=60,actual=0,force=0,setW=0,fault=false,stopCalls=0,events=[],writes=[],statuses=[];
  const base=wall,mod={exports:{}};
  const FakeDate=class extends Date {static now(){return wall;}};
  vm.runInNewContext(source,{module:mod,exports:mod.exports,require:id=>{
    if(id==='homey')return {Device:class {}};
    if(id==='../../api/GridControl')return {...grid,readP1:async()=>{
      if(reading==='error')throw Error('P1 timeout');
      const at=reading==='duplicate'?base+5000:wall+5300;
      return {at,receivedAt:wall,gridW:mode==='NOM'?1300:-3000};
    }};
    if(id==='node:perf_hooks')return {performance:{now:()=>mono}};
    if(id==='../../api/ModbusClient'||id==='../../api/ACEnergy'||id==='../../api/PlannerReport')return {};
    return require(id);
  },Date:FakeDate,console,setTimeout,clearTimeout,Buffer});
  const dev=new mod.exports();
  dev.getCapabilityValue=k=>k==='backup_mode'?false:k==='alarm_generic'?false:null;
  dev._v3ReadControlRegister=async addr=>{
    if(fault)throw Error('Modbus failed');
    return ({42000:21930,42010:force,42020:Math.abs(setW),42021:Math.abs(setW),44003:800,44002:2500,32104:soc})[addr];
  };
  dev.apiReadRegister=async()=>({success:true,int32:-actual});
  dev._gridRecordAC=async()=>{};
  dev._v3WithControlLock=async fn=>fn();
  dev._pushModeEvent=(type,data)=>events.push({type,...data});
  dev._gridPublishStatus=async(s,state)=>statuses.push({state,target:s?.lastTarget,lease:s?.validUntil});
  dev._v3VerifiedStandbyUnlocked=async()=>{stopCalls++;force=0;setW=0;actual=0;};
  dev._gridApplyTarget=async(s,w)=>{writes.push(w);if(w===0)await dev._v3VerifiedStandbyUnlocked(true);else{force=w>0?1:2;setW=w;actual=w;}s.lastTarget=w;};
  let s={mode,ip:'192.168.1.1',validUntil:base+900000,lastTarget:0,p1Freshness:new grid.P1Freshness(),p1Paused:false};
  return {s,writes,events,statuses,get stops(){return stopCalls;},get target(){return setW;},setReading:x=>reading=x,setSOC:x=>soc=x,setFault:x=>fault=x,setActual:x=>actual=x,now:()=>wall,
    run:async (ms=0,current=true)=>{mono+=ms;wall+=ms;return dev._gridRun(s,()=>current);}};
}
async function started(mode){const h=harness(mode);await h.run();await h.run(10000);return h;}
test('NOM tolerates P1-only errors for 120s without repeating power writes, pauses once and resumes same session',async()=>{
  const h=await started('NOM');assert.equal(h.target,-800);assert.deepEqual(h.writes,[-800]);assert.equal(h.statuses.at(-1).state,'ACTIVE');
  h.setReading('error');
  for(let i=0;i<11;i++){assert.equal(await h.run(10000),'ok');assert.equal(h.target,-800);}
  assert.equal(h.stops,0);assert.equal(h.statuses.at(-1).state,'P1_HOLD');
  assert.equal(await h.run(10000),'ok');assert.equal(h.target,0);assert.equal(h.stops,1);assert.equal(h.statuses.at(-1).state,'P1_PAUSED');
  await h.run(10000);assert.equal(h.stops,1);
  h.setReading('ok');await h.run(10000);assert.equal(h.target,0);await h.run(10000);assert.equal(h.target,-800);assert.equal(h.stops,1);
  assert.equal(h.statuses.at(-1).state,'ACTIVE');
});
test('SOLAR_CHARGE holds for at most 60s and never discharges',async()=>{
  const h=await started('SOLAR_CHARGE');assert.equal(h.target,2500);h.setReading('error');
  for(let i=0;i<5;i++){await h.run(10000);assert.equal(h.target,2500);}
  await h.run(10000);assert.equal(h.target,0);assert.equal(h.stops,1);
});
test('SOC floor and ceiling, lease expiry and hardware faults are never held',async()=>{
  for(const [mode,soc] of [['NOM',15],['SOLAR_CHARGE',100]]){
    const h=await started(mode);h.setReading('error');h.setSOC(soc);assert.equal(await h.run(10000),'done');assert.equal(h.target,0);assert.equal(h.stops,1);
  }
  const h=await started('NOM');h.setReading('error');h.s.validUntil=h.now()+1000;assert.equal(await h.run(1000),'done');assert.equal(h.target,0);
  const a=await started('NOM');a.setFault(true);a.setReading('error');assert.equal(await a.run(10000),'done');assert.equal(a.target,0);
  const b=await started('NOM');b.setActual(500);assert.equal(await b.run(10000),'done');assert.equal(b.target,0);
});
test('no startup from a stuck telegram; cancelled session cannot issue a write',async()=>{
  const h=harness();h.setReading('duplicate');await h.run();await h.run(10000);await h.run(10000);
  assert.equal(h.target,0);assert.equal(h.writes.length,0);
  const k=harness();await k.run();assert.equal(await k.run(10000,false),'done');assert.equal(k.writes.length,0);
});
test('hardware output absent during P1 hold remains a hard fault',async()=>{
  const h=await started('NOM');h.setReading('error');h.setActual(0);
  await h.run(10000);await h.run(10000);assert.equal(await h.run(10000),'done');assert.equal(h.target,0);
});
