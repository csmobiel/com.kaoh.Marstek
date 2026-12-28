'use strict';

// Local P1 feedback loop. No persistent battery-register writes.
// Coarse wall-clock sanity only. Freshness is proven by advancing source
// timestamps and elapsed monotonic time, not exact synchronization.
const MAX_P1_FUTURE_MS = 60000;
const MAX_P1_AGE_MS = 30000;
const P1_HOLD_MS = Object.freeze({NOM:120000,SOLAR_CHARGE:60000});
const MAX_PROGRESS_DRIFT_MS = 15000;
function validateRequest(mode, ip, expiry, now) {
  if (!['NOM','SOLAR_CHARGE'].includes(mode)) throw new Error('Unsupported Homey grid mode');
  if (typeof ip !== 'string' || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) throw new Error('P1 IP must be a private IPv4 address');
  const octets=ip.split('.').map(Number);
  if (octets.some(x=>x>255) || octets.join('.')!==ip ||
      !(octets[0]===10 || (octets[0]===192&&octets[1]===168) || (octets[0]===172&&octets[1]>=16&&octets[1]<=31))) throw new Error('P1 IP must be a private IPv4 address');
  if (!/^\d{13}$/.test(String(expiry))) throw new Error('valid_until must be Unix milliseconds');
  const validUntil=Number(expiry);
  if (!Number.isSafeInteger(validUntil)||validUntil<=now||validUntil>now+20*60*1000) throw new Error('Grid control lease must expire within 20 minutes');
  return {mode,ip,validUntil};
}

function parseTelegram(raw, now) {
  if (typeof raw!=='string') throw new Error('Missing P1 telegram');
  const ts=raw.match(/(?:^|\r?\n)0-0:1\.0\.0\((\d{12})([WS])\)(?=\r?\n|$)/);
  const imp=raw.match(/(?:^|\r?\n)1-0:1\.7\.0\((\d{1,6}\.\d{3})\*kW\)(?=\r?\n|$)/);
  const exp=raw.match(/(?:^|\r?\n)1-0:2\.7\.0\((\d{1,6}\.\d{3})\*kW\)(?=\r?\n|$)/);
  if (!ts||!imp||!exp) throw new Error('Incomplete P1 telegram');
  const [yy,mo,dd,hh,mm,ss]=ts[1].match(/../g).map(Number);
  const local=Date.UTC(2000+yy,mo-1,dd,hh,mm,ss);
  const d=new Date(local);
  if(d.getUTCFullYear()!==2000+yy||d.getUTCMonth()!==mo-1||d.getUTCDate()!==dd||d.getUTCHours()!==hh||d.getUTCMinutes()!==mm||d.getUTCSeconds()!==ss) throw new Error('Invalid P1 time');
  const at=local-(ts[2]==='S'?2:1)*3600000;
  if (!Number.isFinite(now)||at>now+MAX_P1_FUTURE_MS||now-at>MAX_P1_AGE_MS) {
    throw new Error(`Stale P1 telegram (ageMs=${now-at})`);
  }
  const gridW=Math.round((Number(imp[1])-Number(exp[1]))*1000);
  if (!Number.isSafeInteger(gridW)||Math.abs(gridW)>50000) throw new Error('Invalid P1 power');
  return {at,gridW,receivedAt:now};
}

// A first sample establishes a baseline; only a plausible advancing
// timestamp proves the source is live. Repeated samples never renew freshness.
class P1Freshness {
  constructor() { this.baseline=null; this.lastGood=null; }
  observe(sample, mono) {
    if (!Number.isFinite(mono)||!Number.isFinite(sample?.at)||!Number.isFinite(sample?.receivedAt)) return false;
    const prev=this.baseline;
    if (!prev) { this.baseline={at:sample.at,mono}; return false; }
    if (sample.at===prev.at) return false;
    const sourceDelta=sample.at-prev.at, localDelta=mono-prev.mono;
    this.baseline={at:sample.at,mono};
    if (sourceDelta<=0||localDelta<=0||Math.abs(sourceDelta-localDelta)>MAX_PROGRESS_DRIFT_MS) return false;
    this.lastGood=mono;
    return true;
  }
  canHold(mode,mono) {
    return Number.isFinite(mono)&&this.lastGood!==null&&mono>=this.lastGood&&mono-this.lastGood<P1_HOLD_MS[mode];
  }
  reset() { this.baseline=null; this.lastGood=null; }
}

function computeTarget({mode,gridW,batteryW,soc,limit}) {
  if(!['NOM','SOLAR_CHARGE'].includes(mode)||!Number.isFinite(gridW)||Math.abs(gridW)>50000||
    !Number.isFinite(batteryW)||Math.abs(batteryW)>3000||!Number.isInteger(soc)||soc<0||soc>100||
    !Number.isInteger(limit)||limit<0||limit>2500) throw new Error('Invalid grid control sample');
  // Positive batteryW means charge. P1 is positive import, negative export.
  const houseW=gridW-batteryW;
  if(mode==='NOM') return soc<=15?0:-Math.floor(Math.min(800,limit,Math.max(0,houseW-50)))||0;
  return soc>=100?0:Math.floor(Math.min(2500,limit,Math.max(0,-houseW-50)));
}

function validateActual(mode, previous, batteryW, limit) {
  if (!Number.isFinite(batteryW) || !Number.isInteger(limit)) throw new Error('Invalid battery measurement');
  if ((mode==='NOM'&&batteryW>30)||(mode==='SOLAR_CHARGE'&&batteryW<-30) ||
      Math.abs(batteryW)>limit+50 || (previous===0&&Math.abs(batteryW)>30)) {
    throw new Error('Unexpected measured battery direction or power');
  }
}

function shouldWrite(mode, previous, target, gridW) {
  if(target===previous) return false;
  return target===0||Math.abs(target-previous)>=30||
    (Math.abs(target)<Math.abs(previous)&&(mode==='NOM'?gridW<0:gridW>0));
}

function readP1(ip, http) {
  return new Promise((resolve,reject)=>{
    let settled=false, req, timer;
    const finish=(err,data)=>{if(settled)return;settled=true;clearTimeout(timer);if(err)reject(err);else resolve(data);};
    timer=setTimeout(()=>{if(req)req.destroy();finish(new Error('P1 request timed out'));},3000);
    try {
      req=http.get({hostname:ip,port:80,path:'/api/v1/telegram',agent:false,headers:{'Cache-Control':'no-cache','Accept':'text/plain'}},res=>{
        if(res.statusCode!==200){finish(new Error('P1 HTTP '+res.statusCode));req.destroy();return;}
        let size=0; const chunks=[];
        res.on('data',chunk=>{size+=chunk.length;if(size>65536){finish(new Error('P1 telegram too large'));req.destroy();}else chunks.push(chunk);});
        res.on('end',()=>{try{finish(null,parseTelegram(Buffer.concat(chunks).toString('utf8'),Date.now()));}catch(e){finish(e);}});
        res.on('aborted',()=>finish(new Error('P1 response aborted')));
        res.on('error',finish);
      });
      req.on('error',finish);
    }catch(e){finish(e);}
  });
}

class GridControl {
  constructor({run,onError,schedule=setTimeout,clear=clearTimeout,now=Date.now}) {
    Object.assign(this,{run,onError,schedule,clear,now});
    this.session=null;this.timer=null;this.inFlight=null;
  }
  get active(){return this.session!==null;}
  start(request){
    if(this.session||this.inFlight)throw new Error('Grid control is already running');
    this.session={...request,lastTarget:0,needsStop:false,abortAfterStop:false};
    this._schedule(this.session,0);
  }
  refresh(request){
    const s=this.session;
    if(!s||s.mode!==request.mode||s.ip!==request.ip||s.validUntil<=this.now())return false;
    s.validUntil=request.validUntil;
    return true;
  }
  async cancel(){
    this.session=null;
    if(this.timer!==null){this.clear(this.timer);this.timer=null;}
    if(this.inFlight)await this.inFlight.catch(()=>{});
  }
  _schedule(s,delay){
    if(this.session!==s)return;
    this.timer=this.schedule(()=>{this.timer=null;return this._tick(s);},delay);
  }
  async _tick(s){
    if(this.session!==s||this.inFlight)return;
    const started=this.now();
    const p=Promise.resolve().then(()=>this.run(s,()=>this.session===s));
    this.inFlight=p;
    let result;
    try{result=await p;}catch(e){this.onError(e);}
    finally{
      if(this.inFlight===p)this.inFlight=null;
      if(this.session===s){
        if(result==='done')this.session=null;
        else this._schedule(s,result==='busy'?250:Math.max(1000,10000-(this.now()-started)));
      }
    }
  }
}

module.exports = {validateRequest,parseTelegram,computeTarget,validateActual,shouldWrite,readP1,GridControl,P1Freshness,P1_HOLD_MS};
