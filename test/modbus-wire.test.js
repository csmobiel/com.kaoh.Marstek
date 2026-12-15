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

test('retire actually destroys the socket and rejects late and queued requests',async()=>{
 const m=new ModbusClient({serializeRequests:true});let release;let writes=0;let destroyed=false;
 const socket={destroyed:false,destroy(){this.destroyed=true;destroyed=true;}};
 m.connected=true;m.client={_port:{_client:socket},close(cb){cb();},setID(){},readHoldingRegisters:async()=>{await new Promise(r=>release=r);return {buffer:[]};},writeRegister:async()=>{writes++;}};
 const r=m.readHoldingRegisters(1,32202,2);const w=m.writeSingleRegister(1,42010,0);
 const rr=assert.rejects(r);const ww=assert.rejects(w);await Promise.resolve();
 await m.retire();assert.equal(destroyed,true);assert.equal(m.client,null);
 release();await rr;await ww;assert.equal(writes,0);assert.equal(await m.connect({ip:'127.0.0.1'}),false);
});
test('simultaneous Venus E connects share one attempt',async()=>{
 const m=new ModbusClient({serializeRequests:true});let release;let attempts=0;
 m._connect=async()=>{attempts++;await new Promise(r=>release=r);return true;};
 const a=m.connect({ip:'127.0.0.1'}),b=m.connect({ip:'127.0.0.1'});
 assert.equal(attempts,1);release();assert.equal(await a,true);assert.equal(await b,true);
});
