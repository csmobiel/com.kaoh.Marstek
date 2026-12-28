'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const Module=require('node:module');
const grid=require('../api/GridControl');
const devicePath=require.resolve('../drivers/venus/device');
let sample,mono=0;
const load=Module._load;
try {
  Module._load=function(request,parent,isMain){
    if(parent?.filename===devicePath){
      if(request==='homey')return {Device:class {}};
      if(request==='node:perf_hooks')return {performance:{now:()=>mono}};
      if(request==='../../api/ModbusClient')return class {on(){} setConnectionTimeout(){} async retire(){}};
      if(request==='../../api/ACEnergy')return class {};
      if(request==='../../api/GridControl')return {...grid,readP1:()=>sample()};
    }
    return load.call(this,request,parent,isMain);
  };
  var Device=require(devicePath);
} finally {Module._load=load;}

function fixture(mode='NOM'){
  const d=Object.create(Device.prototype);
  const regs=new Map([[42000,21930],[42010,0],[42011,50],[42020,0],[42021,0],[43000,1],[44003,800],[44002,2500],[32104,50]]);
  const caps={backup_mode:false,alarm_generic:null,target_power:0,force_charge_mode:'none',target_power_mode:'homey',user_work_mode:'control_mode'};
  const writes=[];
  const f={d,regs,caps,writes,house:1584,battery:0,p1Error:false,wrongSign:false};
  d.deviceVersion='v3';
  d.getCapabilityValue=k=>caps[k];
  d.setCapabilityValue=async(k,v)=>{caps[k]=v;};
  d.error=()=>{};d.log=()=>{};d.settings={poll_interval:5000};
  d._recordACEnergy=w=>{(f.samples ||= []).push(w);};
  d.apiReadRegister=async(address)=>{
    if(address===32202)return {success:true,int32:-f.battery};
    if(address===35100)return {success:true,uint16:f.battery>0?2:f.battery<0?3:1};
    if(!regs.has(address))throw Error('Unknown register '+address);
    return {success:true,uint16:regs.get(address)};
  };
  d.apiWriteRegister=async(address,value)=>{
    writes.push([address,value]);regs.set(address,value);
    const force=regs.get(42010);
    f.battery=force===1?regs.get(42020):force===2?-regs.get(42021):0;
    if(f.wrongSign && f.battery!==0)f.battery=-f.battery;
    return {success:true};
  };
  mono=0;const p1Epoch=Date.now();
  sample=async()=>{
    if(f.p1Error)throw Error('P1 missing');
    return {at:p1Epoch+mono,receivedAt:Date.now(),gridW:f.house+f.battery};
  };
  f.session={mode,ip:'192.168.50.2',validUntil:Date.now()+900000,lastTarget:0,needsStop:false,abortAfterStop:false};
  f.session.p1Freshness=new grid.P1Freshness();
  f.session.p1Freshness.observe({at:p1Epoch,receivedAt:Date.now()},mono);
  f.step=(ms=10000)=>{mono+=ms;return d._gridRun(f.session,()=>true);};
  return f;
}

test('real driver methods: NOM power, no redundant writes, actual load change, stop and no persistent writes',async()=>{
  const f=fixture();
  assert.equal(await f.step(),'ok');assert.equal(f.battery,-800);assert.equal(f.regs.get(42010),2);
  assert.equal(f.caps.target_power,-800);const n=f.writes.length;
  assert.equal(await f.step(),'ok');assert.equal(f.writes.length,n);
  f.house=450;assert.equal(await f.step(),'ok');assert.equal(f.battery,-400);
  f.house=10;assert.equal(await f.step(),'ok');assert.equal(f.battery,0);assert.equal(f.regs.get(42010),0);
  assert.ok(f.writes.every(([a])=>a!==44002&&a!==44003));
});
test('real driver methods: solar charge, cap, SOC cutoff, no reverse',async()=>{
  const f=fixture('SOLAR_CHARGE');f.house=-1000;
  assert.equal(await f.step(),'ok');assert.equal(f.battery,950);assert.equal(f.regs.get(42010),1);
  f.house=-4000;assert.equal(await f.step(),'ok');assert.equal(f.battery,2500);
  f.regs.set(32104,100);assert.equal(await f.step(),'done');assert.equal(f.battery,0);
});
test('real driver methods: P1 outage holds, pauses once at timeout, then resumes; expired lease stops',async()=>{
  const f=fixture();await f.step();f.p1Error=true;
  const n=f.writes.length;
  assert.equal(await f.step(),'ok');assert.equal(f.battery,-800);assert.equal(f.writes.length,n);
  assert.equal(await f.step(110000),'ok');assert.equal(f.battery,0);
  const stoppedWrites=f.writes.length;await f.step();assert.equal(f.writes.length,stoppedWrites);
  f.p1Error=false;assert.equal(await f.step(),'ok');assert.equal(f.battery,0);assert.equal(await f.step(),'ok');assert.equal(f.battery,-800);
  f.session.validUntil=Date.now()-1;assert.equal(await f.step(),'done');assert.equal(f.battery,0);
});
test('real driver methods: inverted physical response stops and aborts session',async()=>{
  const f=fixture();f.wrongSign=true;
  await f.step();assert.equal(f.battery,800);
  assert.equal(await f.step(),'done');assert.equal(f.battery,0);assert.equal(f.session.abortAfterStop,true);
});
test('real driver methods: SOC reserve, busy polling and manual verified standby',async()=>{
  const f=fixture();f.d._pollInFlight=true;
  assert.equal(await f.step(),'busy');assert.equal(f.writes.length,0);f.d._pollInFlight=false;
  await f.step();f.regs.set(32104,15);
  assert.equal(await f.step(),'done');assert.equal(f.battery,0);
  f.regs.set(32104,50);f.session.abortAfterStop=false;await f.step();
  let cancelled=false;f.d._gridControl={active:true,cancel:async()=>{cancelled=true;}};
  await f.d.actionVerifiedStandby();assert.equal(cancelled,true);assert.equal(f.battery,0);
});
test('real driver methods: reject invalid limit before arming, then arm and refresh',async()=>{
  const f=fixture();let started;
  f.d._gridControl={refresh:()=>false,cancel:async()=>{},start:r=>{started=r;}};
  const args={mode:'NOM',p1_ip:'192.168.50.2',valid_until:String(Date.now()+900000)};
  f.regs.set(44003,0);await assert.rejects(f.d.actionSetHomeyGridControl(args));assert.equal(started,undefined);
  f.regs.set(44003,800);await f.d.actionSetHomeyGridControl(args);assert.equal(started.mode,'NOM');
  f.d._gridControl.refresh=()=>true;const n=f.writes.length;
  await f.d.actionSetHomeyGridControl(args);assert.equal(f.writes.length,n);
});

test('regression: same persistent limit verified without write, change blocked while active',async()=>{
 const f=fixture();f.d._gridControl={active:true};
 assert.equal(await f.d.actionSetPersistentPowerLimit(44003,'max_discharge_power_limit',800,{power:800}),true);
 assert.equal(f.writes.length,0);
 await assert.rejects(f.d.actionSetPersistentPowerLimit(44003,'max_discharge_power_limit',800,{power:0}));
 assert.equal(f.writes.length,0);
});
test('regression: AC energy uses real power samples and zero at stop',async()=>{
 const f=fixture();await f.step();await f.step();f.house=0;await f.step();
 assert.ok(f.samples.includes(-800));assert.equal(f.samples.at(-1),0);
 assert.equal(f.caps.measure_power,0);assert.equal(f.caps['measure_power.exported'],0);
});
test('regression: standby blocks other commands and waits for poll to end',async()=>{
 const f=fixture();let release;f.d._gridControl={active:true,cancel:async function(){this.active=false;await new Promise(r=>release=r);}};
 await f.step();f.d._pollInFlight=true;
 const stop=f.d.actionVerifiedStandby();assert.throws(()=>f.d._gridAssertIdle());
 release();await Promise.resolve();assert.equal(f.battery,-800);
 f.d._pollInFlight=false;await stop;assert.equal(f.battery,0);assert.doesNotThrow(()=>f.d._gridAssertIdle());
});
test('regression: missing output for three samples aborts session',async()=>{
 const f=fixture();await f.step();f.battery=0;
 assert.equal(await f.step(),'ok');assert.equal(await f.step(),'ok');
 assert.equal(await f.step(),'done');assert.equal(f.regs.get(42010),0);
});
test('regression: grid priority interrupts ordinary poll between reads and expiry stops',async()=>{
 const f=fixture();await f.step();f.session.validUntil=Date.now()-1;f.d._pollInFlight=true;
 assert.equal(await f.step(),'busy');assert.equal(f.d._gridWaiting,true);
 assert.equal(await f.d._readSafe(1,32202,2,'AC'),null);assert.equal(f.d._pollYielded,true);
 f.d._pollInFlight=false;assert.equal(await f.step(),'done');assert.equal(f.battery,0);
 assert.equal(f.d._gridWaiting,false);
});
test('regression: diagnostic access blocked during active session',async()=>{
 const f=fixture();f.d._gridControl={active:true};let called=false;
 await assert.rejects(f.d._gridWithDiagnostic(async()=>{called=true;}));assert.equal(called,false);
});

test('review: stale poll retired despite grid priority; late poll rejected and session stops',async()=>{
 const f=fixture();await f.step();f.d._pollInFlight=true;f.d._pollStartedAt=Date.now()-120000;f.d._pollGeneration=1;
 let retired=false;const old={retire:async()=>{retired=true;}};f.d.modbus=old;
 f.session.validUntil=Date.now()-1000;
 assert.equal(await f.step(),'busy');assert.equal(retired,true);
 assert.equal(f.d._pollInFlight,false);assert.equal(f.d._pollGeneration,2);
 assert.ok(f.d.modbus!==old);
 await assert.rejects(f.d._readSafe(1,32202,2,'AC',1));
 assert.equal(await f.step(),'done');assert.equal(f.battery,0);
});
test('review: failed Homey telemetry cannot invalidate verified physical standby',async()=>{
 const f=fixture();await f.step();f.d._gridControl={active:true,cancel:async()=>{}};
 const set=f.d.setCapabilityValue;f.d.setCapabilityValue=async(k,v)=>{
   if(['measure_power','force_charge_target','onoff'].includes(k))throw Error('Homey rejected telemetry');
   return set(k,v);
 };
 assert.equal(await f.d.actionVerifiedStandby(),true);
 assert.equal(f.regs.get(42010),0);assert.equal(f.battery,0);
});
test('review: idle power limit waits for ordinary poll and yields between reads',async()=>{
 const f=fixture();f.d._pollInFlight=true;f.d._pollStartedAt=Date.now();let overlap=false;
 const read=f.d.apiReadRegister;f.d.apiReadRegister=async(...a)=>{if(f.d._pollInFlight)overlap=true;return read(...a);};
 const pending=f.d.actionSetPersistentPowerLimit(44003,'max_discharge_power_limit',800,{power:800});
 assert.equal(f.d._persistentPowerLimitBusy,true);
 assert.equal(await f.d._readSafe(1,32202,2,'AC'),null);
 f.d._pollInFlight=false;assert.equal(await pending,true);assert.equal(overlap,false);
 assert.equal(f.writes.length,0);
});
test('review: late result from old poll cannot be published',async()=>{
 const f=fixture();f.d._pollGeneration=4;f.d._unsupportedRegisters=new Set();let finish;
 f.d.modbus={readHoldingRegisters:()=>new Promise(r=>finish=r)};
 const late=f.d._readSafe(1,32202,2,'AC',4);f.d._pollGeneration=5;finish([]);
 await assert.rejects(late);assert.equal(f.d._pollReadsOk,undefined);
});
