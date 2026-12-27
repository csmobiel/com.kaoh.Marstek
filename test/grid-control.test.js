'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {validateRequest,parseTelegram,computeTarget,validateActual,shouldWrite,GridControl}=require('../api/GridControl');
const t=Date.UTC(2026,11,15,13,25,44);
const raw='\r\n0-0:1.0.0(261215142544W)\r\n1-0:1.7.0(01.584*kW)\r\n1-0:2.7.0(00.000*kW)\r\n';
const c=(gridW,batteryW,soc=50,mode='NOM',limit=2500)=>computeTarget({mode,gridW,batteryW,soc,limit});
test('P1 freshness and signed readings',()=>{
  assert.equal(parseTelegram(raw,t).gridW,1584);
  assert.equal(parseTelegram(raw.replace('01.584','00.000').replace('2.7.0(00.000','2.7.0(02.000'),t).gridW,-2000);
  assert.throws(()=>parseTelegram(raw,t+16000));
  assert.throws(()=>parseTelegram(raw,t-6000));
  assert.throws(()=>parseTelegram(raw.replace('1-0:2.7.0','x'),t));
  assert.throws(()=>parseTelegram(raw.replace('261215','261232'),t));
  assert.equal(parseTelegram(raw.replace('261215142544W','260715152544S'),Date.UTC(2026,6,15,13,25,44)).at,Date.UTC(2026,6,15,13,25,44));
});
test('P1 measured clock lead is accepted, without weakening past freshness',()=>{
  for(const lead of [4428,4935,5038,5070,5167,5295,5999]) {
    const sample=parseTelegram(raw,t-lead);
    assert.equal(sample.at,t);
    assert.equal(sample.gridW,1584);
  }
  assert.throws(()=>parseTelegram(raw,t-6000),/ageMs=-6000/);
  assert.throws(()=>parseTelegram(raw,t-7000),/ageMs=-7000/);
  assert.equal(parseTelegram(raw,t+15000).at,t);
  assert.throws(()=>parseTelegram(raw,t+15001),/ageMs=15001/);
  assert.throws(()=>parseTelegram(raw,NaN));
});
test('NOM uses actual AC feedback, no charging, reserve and cap',()=>{
  assert.equal(c(1584,0),-800);
  assert.equal(c(784,-800),-800);
  assert.equal(c(-300,-750),-400);
  assert.equal(c(1500,0,15),0);
  assert.equal(c(-500,0),0);
  assert.equal(c(900,800),-50);
  assert.equal(c(1500,0,50,'NOM',400),-400);
  assert.throws(()=>c(NaN,0));
});
test('Solar follows surplus and cannot discharge',()=>{
  assert.equal(c(-1000,0,50,'SOLAR_CHARGE'),950);
  assert.equal(c(-50,950,50,'SOLAR_CHARGE'),950);
  assert.equal(c(300,950,50,'SOLAR_CHARGE'),600);
  assert.equal(c(-1000,0,100,'SOLAR_CHARGE'),0);
  assert.equal(c(1000,0,50,'SOLAR_CHARGE'),0);
  assert.equal(c(-4000,0,50,'SOLAR_CHARGE'),2500);
});
test('deadband with immediate zero and export/import correction',()=>{
  assert.equal(shouldWrite('NOM',-500,-520,100),false);
  assert.equal(shouldWrite('NOM',-20,0,0),true);
  assert.equal(shouldWrite('NOM',-500,-490,-1),true);
  assert.equal(shouldWrite('SOLAR_CHARGE',500,490,1),true);
});
test('unexpected measured power aborts rather than charging in NOM',()=>{
  assert.doesNotThrow(()=>validateActual('NOM',-800,-790,800));
  assert.doesNotThrow(()=>validateActual('NOM',-800,0,800));
  assert.throws(()=>validateActual('NOM',-800,797,800));
  assert.throws(()=>validateActual('NOM',-800,-900,800));
  assert.throws(()=>validateActual('NOM',0,-100,800));
  assert.throws(()=>validateActual('SOLAR_CHARGE',500,-200,2500));
  assert.doesNotThrow(()=>validateActual('SOLAR_CHARGE',500,490,2500));
});
test('lease and private IP validation',()=>{
  assert.equal(validateRequest('NOM','192.168.50.2',String(t+900000),t).validUntil,t+900000);
  assert.throws(()=>validateRequest('NOM','192.168.50.2',String(t),t));
  assert.throws(()=>validateRequest('NOM','192.168.50.2',String(t+1200001),t));
  assert.throws(()=>validateRequest('NOM','8.8.8.8',String(t+900000),t));
});
test('scheduler serializes ticks, renews lease, waits on cancellation',async()=>{
  let pending,resolve,called=0;
  const controller=new GridControl({now:()=>t,schedule:(fn,delay)=>{pending={fn,delay};return pending;},clear:()=>{pending=null;},onError:e=>{throw e;},run:async(s,current)=>{called++; await new Promise(r=>resolve=r);return current()?'ok':'done';}});
  controller.start({mode:'NOM',ip:'192.168.50.2',validUntil:t+900000});
  const first=pending.fn();await Promise.resolve();
  assert.equal(called,1);
  assert.equal(controller.refresh({mode:'NOM',ip:'192.168.50.2',validUntil:t+950000}),true);
  assert.throws(()=>controller.start({}));
  const stopped=controller.cancel();assert.equal(controller.active,false);
  resolve();await first;await stopped;
  assert.equal(called,1);assert.equal(controller.inFlight,null);
});
test('busy retry and regular cadence',async()=>{
  let pending;let count=0;
  const controller=new GridControl({now:()=>t,schedule:(fn,delay)=>{pending={fn,delay};return pending;},clear:()=>{},onError:e=>{throw e;},run:async()=>++count===1?'busy':count===2?'ok':'done'});
  controller.start({mode:'NOM',ip:'192.168.50.2',validUntil:t+900000});
  await pending.fn();assert.equal(pending.delay,250);
  await pending.fn();assert.equal(pending.delay,10000);
  await pending.fn();assert.equal(controller.active,false);
});
