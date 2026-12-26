'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { collectProbes, selectConnectedProbe } = require('../probes');
const { probeArguments } = require('../openocd');

const fireDap = 'USB\\VID_0416&PID_5021\\0123456789AB';
const hid = 'USB\\VID_1209&PID_DE01\\one';
const secondHid = 'USB\\VID_1209&PID_DE01\\two';
const bulk = 'USB\\VID_0D28&PID_0204\\three';
const serialless = 'USB\\VID_1209&PID_DE01\\6&DEADBEEF&0&2';
const unrelated = 'USB\\VID_1209&PID_DE02\\device';
const tool = { scripts: 'C:/OpenOCD/scripts' };

function scan(ids, interfaces = []) {
  return collectProbes({ usbIds: ids, interfaces });
}

function interfaceFor(id, values = {}) {
  return { id, backend: 'hid', product: 'Test CMSIS-DAP', serial: 'device-1', descriptorRead: true, ...values };
}

test('ordinary FireDAP keeps the former detection and OpenOCD HID settings', () => {
  const [probe] = scan([fireDap], [interfaceFor(fireDap, { backend: 'usb_bulk', usbInterface: 2 })]);
  assert.equal(probe.name, 'FireDAP CMSIS-DAP');
  assert.equal(probe.kind, 'firedap');
  assert.deepEqual(probeArguments(tool, probe), [
    '-s', tool.scripts, '-f', 'interface/cmsis-dap.cfg', '-c', 'cmsis-dap backend hid',
    '-c', 'cmsis-dap vid_pid 0x0416 0x5021', '-c', 'adapter serial 0123456789AB',
    '-c', 'transport select swd'
  ]);
});

test('v1 uses the probe VID/PID and exact USB serial, and ignores ordinary HID devices', () => {
  const [probe] = scan([hid, unrelated], [interfaceFor(hid), interfaceFor(unrelated, { product: 'Keyboard' })]);
  assert.equal(probe.name, 'Test CMSIS-DAP');
  const args = probeArguments(tool, probe);
  assert(args.includes('cmsis-dap vid_pid 0x1209 0xDE01'));
  assert(args.includes('adapter serial device-1'));
  assert(args.includes('cmsis-dap backend hid'));
});

test('a dual-mode adapter is listed once and a readable v2 interface is preferred', () => {
  const v2 = interfaceFor(bulk, { backend: 'usb_bulk', usbInterface: 3, product: 'Bulk Probe', serial: 'v2-exact' });
  for (const interfaces of [[interfaceFor(bulk), v2], [v2, interfaceFor(bulk)]]) {
    const found = scan([bulk], interfaces);
    assert.equal(found.length, 1);
    const args = probeArguments(tool, found[0]);
    assert(args.includes('cmsis-dap backend usb_bulk'));
    assert(args.includes('cmsis-dap usb interface 3'));
    assert(args.includes('adapter serial v2-exact'));
  }
  const notReadable = { ...v2, descriptorRead: false };
  assert.equal(scan([bulk], [interfaceFor(bulk), notReadable])[0].backend, 'hid');
  assert.equal(scan([bulk], [notReadable])[0].backend, 'usb_bulk');
});

test('ambiguous or removed probes are blocked before an OpenOCD operation', () => {
  const missing = scan([hid], []);
  assert.throws(() => selectConnectedProbe(missing, hid.toUpperCase()), /已经断开/);
  const duplicate = scan([hid, secondHid], [interfaceFor(hid), interfaceFor(secondHid)]);
  assert.throws(() => selectConnectedProbe(duplicate, hid.toUpperCase()), /无法唯一识别/);
  const withoutSerial = scan([hid, serialless], [interfaceFor(hid), interfaceFor(serialless, { serial: '' })]);
  assert.throws(() => selectConnectedProbe(withoutSerial, hid.toUpperCase()), /无法唯一识别/);
  const one = scan([serialless], [interfaceFor(serialless, { serial: '' })]);
  assert(!probeArguments(tool, selectConnectedProbe(one, serialless)).some(arg => arg.startsWith('adapter serial')));
  const two = scan([hid, secondHid], [interfaceFor(hid), interfaceFor(secondHid, { serial: 'device-2' })]);
  assert.equal(selectConnectedProbe(two, secondHid.toUpperCase()).selectorSerial, 'device-2');
});

test('USB descriptor strings are never interpolated as executable OpenOCD statements', () => {
  const [probe] = scan([hid], [interfaceFor(hid, { serial: 'a; shutdown' })]);
  assert.equal(probe.selectorSerial, '');
  assert(!probeArguments(tool, probe).some(arg => arg.includes('shutdown')));
});
