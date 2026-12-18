'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const devicePath = require.resolve('../drivers/venus/device');
const original = Module._load;
let Device;
try {
  Module._load = function(request, parent, isMain) {
    if (parent?.filename === devicePath && request === 'homey') return {Device: class {}};
    if (parent?.filename === devicePath && request === '../../api/ModbusClient') return class {};
    return original.call(this, request, parent, isMain);
  };
  Device = require(devicePath);
} finally { Module._load = original; }

const discharge = (d, power) => d.actionSetPersistentPowerLimit(44003, 'max_discharge_power_limit', 800, {power});
const charge = (d, power) => d.actionSetPersistentPowerLimit(44002, 'max_charge_power_limit', 2500, {power});

function fixture(raw, {readback, active = false, success = true} = {}) {
  const d = Object.create(Device.prototype), writes = [], capabilities = [], store = new Map(), reads = [];
  d.deviceVersion = 'v3';
  d._gridControl = {active};
  d._gridWaitForIdle = async () => {};
  d.apiReadRegister = async address => {
    reads.push(address);
    return {success, uint16: writes.length ? (readback ?? writes.at(-1)[1]) : raw};
  };
  d.apiWriteRegister = async (address, value) => { writes.push([address, value]); };
  d.setCapabilityValue = async (key, value) => { capabilities.push([key, value]); };
  d.getStoreValue = key => store.get(key);
  d.setStoreValue = async (key, value) => { store.set(key, value); };
  return {d, writes, reads, capabilities};
}

test('firmware 148 reset value 3000 is accepted only as a discharge starting value', async () => {
  const {d, writes, reads, capabilities} = fixture(3000);
  assert.equal(await discharge(d, 800), true);
  assert.deepEqual(writes, [[44003, 800]]);
  assert.deepEqual(reads, [44003, 44003]);
  assert.deepEqual(capabilities, [['max_discharge_power_limit', 800]]);
});

test('same reset value also permits reduction to zero', async () => {
  const {d, writes} = fixture(3000);
  assert.equal(await discharge(d, 0), true);
  assert.deepEqual(writes, [[44003, 0]]);
});

test('reset exception never allows a requested discharge limit above 800', async () => {
  const {d, writes, reads} = fixture(3000);
  for (const power of [801, 2500, 3000, -1, 0.5, '800']) {
    await assert.rejects(discharge(d, power), /Invalid power limit/);
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(reads, []);
});

test('3000 is not accepted on charge register', async () => {
  const {d, writes} = fixture(3000);
  await assert.rejects(charge(d, 1500), /Cannot verify current power limit/);
  assert.deepEqual(writes, []);
});

test('unrecognized or unverified raw values still fail without writing', async () => {
  for (const raw of [2501, 2999, 3001, 65535, -1, 800.5, undefined]) {
    const {d, writes} = fixture(raw);
    await assert.rejects(discharge(d, 800), /Cannot verify current power limit/);
    assert.deepEqual(writes, []);
  }
  const {d, writes} = fixture(3000, {success: false});
  await assert.rejects(discharge(d, 800), /Cannot verify current power limit/);
  assert.deepEqual(writes, []);
});

test('active grid session must still stop before reducing the reset limit', async () => {
  const {d, writes} = fixture(3000, {active: true});
  await assert.rejects(discharge(d, 800), /Stop Homey grid control/);
  assert.deepEqual(writes, []);
});

test('read-back mismatch still rejects and never updates capability', async () => {
  const {d, writes, reads, capabilities} = fixture(3000, {readback: 3000});
  await assert.rejects(discharge(d, 800), /Power limit read-back mismatch/);
  assert.deepEqual(writes, [[44003, 800]]);
  assert.deepEqual(reads, [44003, 44003]);
  assert.deepEqual(capabilities, []);
});

test('normal 800 W limit stays unchanged, with verified no-op', async () => {
  const {d, writes, reads, capabilities} = fixture(800);
  assert.equal(await discharge(d, 800), true);
  assert.deepEqual(writes, []);
  assert.deepEqual(reads, [44003]);
  assert.deepEqual(capabilities, [['max_discharge_power_limit', 800]]);
});

test('normal 2500 W starting limit can still be reduced', async () => {
  const {d, writes} = fixture(2500);
  assert.equal(await discharge(d, 800), true);
  assert.deepEqual(writes, [[44003, 800]]);
});

test('exception is limited to the exact 800 W discharge action', async () => {
  const {d, writes} = fixture(3000);
  await assert.rejects(d.actionSetPersistentPowerLimit(44003, 'max_discharge_power_limit', 2500, {power: 800}), /Cannot verify current power limit/);
  assert.deepEqual(writes, []);
});
