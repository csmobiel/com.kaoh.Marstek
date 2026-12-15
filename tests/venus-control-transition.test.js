'use strict';
// Run: node tests/venus-control-transition.test.js
const fs = require('node:fs');
const path = require('node:path');
function loadDevice(source, delay) {
 const mod={exports:{}};
 new Function("require","module","exports","setTimeout",source)(id=>id==="homey"?{Device:class {}}:class {},mod,mod.exports,delay);
 return mod.exports;
}
async function runTests(Device){
 const assert=(x,msg)=>{if(!x)throw Error(msg)};
 let n=0;
 function fixture(from,limit=800){
  const d=new Device(),auto=from==="NOM"||from==="SOLAR_CHARGE";
  const reg={42000:auto?21947:21930,42010:from==="NET_CHARGE"?1:auto?2:0,42011:auto?75:50,32104:50,43000:1,42020:1500,42021:500,44003:from==="SOLAR_CHARGE"?0:limit,44002:2500,35100:auto?3:from==="NET_CHARGE"?2:1,32202:auto?800:from==="NET_CHARGE"?-1500:0};
  const cap={user_work_mode:auto?"anti_feed":"control_mode",target_power_mode:auto?"anti_feed":"homey",target_power:from==="NET_CHARGE"?1500:0,force_charge_mode:from==="NET_CHARGE"?"target_power":"none",force_charge_target:50,measure_battery:50,onoff:from!=="HOLD"&&from!=="OFF"};
  const writes=[],store={};
  d.deviceVersion="v3";d.settings={slave_id:1,force_mode_delay:-1};d.log=()=>{};d.error=()=>{};d.connectModbus=async()=>true;
  d.apiReadRegister=async a=>({success:true,uint16:reg[a],int32:reg[a]});
  d.apiWriteRegister=async(a,v)=>{writes.push([a,v]);reg[a]=v;
    if(reg[42000]===21930&&reg[42010]===0){reg[35100]=1;reg[32202]=0;}
    return {success:true};};
  d.modbus={writeSingleRegister:async(sl,a,v)=>d.apiWriteRegister(a,v)};
  d.getCapabilityValue=k=>cap[k];d.setCapabilityValue=async(k,v)=>{cap[k]=v};d.getStoreValue=k=>store[k];d.setStoreValue=async(k,v)=>{store[k]=v};
  return {d,reg,cap,writes,store};
 }
 const modes=["OFF","HOLD","NET_CHARGE","SOLAR_CHARGE","NOM"];
 for(const from of modes)for(const to of modes){
  const {d,reg,writes,cap}=fixture(from);
  const fromAuto=["NOM","SOLAR_CHARGE"].includes(from),toAuto=["NOM","SOLAR_CHARGE"].includes(to);
  if(["OFF","HOLD"].includes(to))await d.actionVerifiedStandby();
  else if(to==="NET_CHARGE"){
   if(fromAuto)await d.actionVerifiedStandby();
   await d.onCapabilityTargetPowerMode("homey");await d.onCapabilityTargetPower(1500);
  }else{
   if(!fromAuto&&from==="NET_CHARGE")await d.actionVerifiedStandby();
   await d.actionSetPersistentPowerLimit(44003,"max_discharge_power_limit",800,{power:to==="NOM"?800:0});
   await d.onCapabilityTargetPowerMode("anti_feed");
  }
  if(["OFF","HOLD"].includes(to))assert(reg[42000]===21930&&reg[42010]===0&&reg[42011]===50&&cap.target_power===0&&reg[32202]===0,from+"->"+to);
  else if(to==="NET_CHARGE")assert(reg[42000]===21930&&reg[42010]===1&&reg[42020]===1500,from+"->"+to);
  else assert(reg[42000]===21947&&reg[43000]===1&&reg[44003]===(to==="NOM"?800:0),from+"->"+to);
  if(fromAuto&&!toAuto){
   const enable=writes.findIndex(([a,v])=>a===42000&&v===21930);
   const clear=writes.findIndex(([a,v])=>a===42010&&v===0),soc=writes.findIndex(([a,v])=>a===42011&&v===50);
   assert(enable>=0&&clear>=0&&soc>=0&&clear<enable&&soc<enable,"unsafe order");
  }
  assert(!writes.some(([a])=>a===44002),"charge limit changed");
  if(!toAuto)assert(!writes.some(([a])=>a===44003),"unneeded limit write");
  n++;
 }
 async function reject(fn,label){let failed=false;try{await fn()}catch(e){failed=true}assert(failed,label);n++;}
 {const {d,reg,writes}=fixture("NOM");d.apiWriteRegister=async(a,v)=>{writes.push([a,v]);if(a!==42010)reg[a]=v;return {success:true}};await reject(()=>d.actionVerifiedStandby(),"bad readback accepted");assert(!writes.some(([a,v])=>a===42000&&v===21930),"bad readback enabled control");}
 {const {d,writes}=fixture("HOLD");await d.actionVerifiedStandby();assert(writes.length===0,"redundant standby write");n++;}
 {const {d,reg,writes,store}=fixture("SOLAR_CHARGE");store["persistent_limit_last_attempt_44003"]=Date.now();await reject(()=>d.actionSetPersistentPowerLimit(44003,"max_discharge_power_limit",800,{power:800}),"cooldown bypass");assert(reg[44003]===0&&writes.length===0,"cooldown changed register");}
 {const {d,writes}=fixture("NOM");await d.onCapabilityTargetPower(0);await d.onCapabilityTargetPowerMode("anti_feed");assert(writes.length===0,"UI refresh changed mode");n++;}
 {const {d}=fixture("HOLD");const read=d.apiReadRegister;d.apiReadRegister=async a=>a===32202?{success:true,int32:400}:read(a);await reject(()=>d.actionVerifiedStandby(),"nonzero AC accepted");}
 {const {d}=fixture("HOLD");const read=d.apiReadRegister;d.apiReadRegister=async a=>a===35100?{success:true,uint16:2}:read(a);await reject(()=>d.actionVerifiedStandby(),"charging inverter accepted");}
 {const {d}=fixture("NOM");d._v3ControlTransitionBusy=true;await reject(()=>d.actionVerifiedStandby(),"concurrent stop not rejected");await reject(()=>d.onCapabilityTargetPower(1500),"concurrent target not rejected");}
 {const {d,reg,writes}=fixture("NOM");reg[32104]=9;await reject(()=>d.actionVerifiedStandby(),"unsupported SOC accepted");assert(!writes.some(([a,v])=>a===42000&&v===21930),"low SOC enabled control");}
 {const {d,writes}=fixture("NOM");d.deviceVersion="v2";await reject(()=>d.actionVerifiedStandby(),"non-V3 accepted");assert(writes.length===0,"non-V3 write");}
 {const {d,reg,writes}=fixture("NOM");d.apiWriteRegister=async(a,v)=>{writes.push([a,v]);if(a!==42011)reg[a]=v;return {success:true}};await reject(()=>d.actionVerifiedStandby(),"SOC target mismatch accepted");assert(!writes.some(([a,v])=>a===42000&&v===21930),"SOC mismatch enabled control");}
 return n;
}
(async()=>{const source=fs.readFileSync(path.join(__dirname,'../drivers/venus/device.js'),'utf8');const count=await runTests(loadDevice(source,fn=>fn()));console.log(count+' tests passed');})().catch(e=>{console.error(e);process.exitCode=1;});
