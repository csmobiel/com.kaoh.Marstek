'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const ModbusClient=require('../api/ModbusClient');
test('Venus E wire queue serializes read and write',async()=>{
 const m=new ModbusClient({serializeRequests:true});let release;const calls=[];
 m.connected=true;m.client={setID(){},readHoldingRegisters:async()=>{calls.push('read');await new Promise(r=>release=r);return {buffer:[]};},writeRegister:async()=>{calls.push('write');}};
 const r=m.readHoldingRegisters(1,32202,2);const w=m.writeSingleRegister(1,42010,0);
 await Promise.resolve();assert.equal(calls.join(','),'read');release();await r;await w;assert.equal(calls.join(','),'read,write');
});
test('Retired transport cannot replay queued request or retry on a new handle',async()=>{
 const m=new ModbusClient({serializeRequests:true});let release;let writes=0;
 m.connected=true;m.client={setID(){},readHoldingRegisters:async()=>{await new Promise(r=>release=r);throw Error('old socket');},writeRegister:async()=>{writes++;}};
 const r=m.readHoldingRegisters(1,32202,2);const w=m.writeSingleRegister(1,42010,0);
 const rr=assert.rejects(r);const ww=assert.rejects(w);await Promise.resolve();
 m._retired=true;m.client={setID(){},writeRegister:async()=>{writes++;}};release();
 await rr;await ww;assert.equal(writes,0);assert.equal(await m.connect({ip:'127.0.0.1'}),false);
});
