'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const Module=require('node:module');
const devicePath=require.resolve('../drivers/venus/device');
const original=Module._load;
const grid=require('../api/GridControl');
let Device;
try {
  Module._load=function(request,parent,isMain){
    if(parent?.filename===devicePath&&request==='homey')return {Device:class {}};
    if(parent?.filename===devicePath&&request==='../../api/GridControl')return {...grid,readP1:async()=>({at:Date.now(),receivedAt:Date.now(),gridW:1200})};
    return original.call(this,request,parent,isMain);
  };
  Device=require(devicePath);
} finally {Module._load=original;}
test('force mismatch is logged before verified standby, even if stop fails',async()=>{
  const d=Object.create(Device.prototype),events=[];
  d._pushModeEvent=(type,data)=>events.push({type,...data});
  d._v3WithControlLock=fn=>fn();
  d.getCapabilityValue=k=>k==='backup_mode'?false:null;
  d._v3ReadControlRegister=async a=>({42000:21930,42010:2,42021:800,44003:800,32104:99})[a];
  d.apiReadRegister=async()=>({success:true,int32:0});
  d._gridRecordAC=async()=>{};
  d.setCapabilityValue=async()=>{};
  // Induce a guaranteed hardware fault before any P1 access.
  d._v3ReadControlRegister=async a=>({42000:21930,42010:0})[a];
  d._v3VerifiedStandbyUnlocked=async()=>{throw Error('test stop failure');};
  const session={mode:'NOM',lastTarget:-800,validUntil:Date.now()+60000};
  await assert.rejects(d._gridRun(session,()=>true),/test stop failure/);
  assert.equal(events[0].type,'grid_fault');
  assert.equal(events[0].message,'Force mode changed');
  assert.equal(events[0].previousTarget,-800);
  assert.equal(session.abortAfterStop,true);
});
test('three missing output samples are logged and stop is confirmed',async()=>{
  const d=Object.create(Device.prototype),events=[];
  d._pushModeEvent=(type,data)=>events.push({type,...data});
  d._v3WithControlLock=fn=>fn();
  d.getCapabilityValue=k=>k==='backup_mode'?false:null;
  d._v3ReadControlRegister=async a=>({42000:21930,42010:2,42021:800,44003:800,32104:99})[a];
  d.apiReadRegister=async()=>({success:true,int32:0});
  d._gridRecordAC=async()=>{};
  d.setCapabilityValue=async()=>{};
  d._v3VerifiedStandbyUnlocked=async()=>{};
  d.error=()=>{};
  const session={mode:'NOM',lastTarget:-800,validUntil:Date.now()+60000,missingOutputCount:2,p1Freshness:{observe:()=>true}};
  assert.equal(await d._gridRun(session,()=>true),'done');
  assert.equal(events[0].message,'Requested battery power not delivered');
  assert.equal(events[0].actualW,0);
  assert.equal(events[0].gridW,1200);
  assert.equal(events[1].type,'grid_verified_stop');
});
