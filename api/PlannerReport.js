'use strict';
const REPORT_IDS = ["report_expected_today","report_yesterday","report_month","report_year","report_total","report_recovered","report_payback","report_mode","report_next_mode","report_next_time","report_midnight_soc","report_status"];
const TEXT_IDS = new Set(['report_mode','report_next_mode','report_next_time','report_status']);
const MODES = new Set(['OFF','HOLD','NOM','NET_CHARGE','SOLAR_CHARGE','EMERGENCY_CHARGE','—']);
function validateReport(body, now=Date.now()) {
  if (!body || body.schema!==1 || !Number.isFinite(body.generatedAt) || body.generatedAt>now+10000 || now-body.generatedAt>120000 || !body.values || typeof body.values!=='object' || Array.isArray(body.values)) throw new Error('Invalid planner report');
  const v=body.values;
  if(Object.keys(v).length!==REPORT_IDS.length||REPORT_IDS.some(k=>!Object.prototype.hasOwnProperty.call(v,k))) throw new Error('Unexpected report fields');
  for(const k of REPORT_IDS) {
    const x=v[k];
    if(TEXT_IDS.has(k)) {if(typeof x!=='string'||x.length>80||!x.length)throw new Error('Invalid text '+k);}
    else if(x!==null && (!Number.isFinite(x)||Math.abs(x)>1e8)) throw new Error('Invalid number '+k);
  }
  if(!MODES.has(v.report_mode)||!MODES.has(v.report_next_mode))throw new Error('Invalid mode');
  if(v.report_midnight_soc!==null&&(v.report_midnight_soc<0||v.report_midnight_soc>100))throw new Error('Invalid SOC');
  if(v.report_payback!==null&&v.report_payback<=0)throw new Error('Invalid payback');
  return {...v};
}
async function ensureReportCapabilities(device) {
  for(const id of ['report_soc',...REPORT_IDS]) if(!device.hasCapability(id)) await device.addCapability(id);
}
async function applyReport(device, body, now=Date.now()) {
  const values=validateReport(body,now);
  // Serialized per device; only the fixed read-only report allowlist is writable.
  if(device._plannerReportAt && body.generatedAt<=device._plannerReportAt)return false;
  await ensureReportCapabilities(device);
  for(const id of REPORT_IDS) {
    if(device.getCapabilityValue(id)!==values[id])await device.setCapabilityValue(id,values[id]);
  }
  device._plannerReportAt=body.generatedAt;
  return true;
}
module.exports={REPORT_IDS,validateReport,ensureReportCapabilities,applyReport};
