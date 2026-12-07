import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { start as startEquipment, reader, encode } from '../tools/equipment.mjs';
import { Station } from '../src/station.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/round2.json', import.meta.url), 'utf8'));
const host = '127.0.0.1';

async function lineClient(port) {
  const socket = createConnection({ port, host });
  const queue = [];
  socket.on('data', reader('line', (msg) => queue.push(msg)));
  await once(socket, 'connect');
  return {
    socket,
    async next() {
      const stop = Date.now() + 1500;
      while (queue.length === 0 && Date.now() < stop) {
        await new Promise((r) => setTimeout(r, 4));
      }
      assert.ok(queue.length, '站点没有回应');
      return queue.shift();
    },
    send(command) { socket.write(encode(command, 'line')); },
    close() { socket.destroy(); },
  };
}

async function harness() {
  const equipment = await startEquipment(fixture);
  const station = new Station(fixture.parameters);
  await station.attachEquipment(equipment.address);
  const server = await station.serve(0);

  // 场景控制端：推进时钟，让设备把合成观测发出来
  const controller = await lineClient(equipment.address.controller);
  const advanceTo = async (to) => {
    controller.send({ op: 'advance', to });
    assert.equal((await controller.next()).type, 'advance');
    // 给事件循环一点时间把设备推送分发到网关
    await new Promise((r) => setTimeout(r, 10));
  };

  return {
    equipment, station, server, controller, advanceTo,
    async command(cmd) {
      const client = await lineClient(server.port);
      try {
        client.send(cmd);
        return await client.next();
      } finally {
        client.close();
      }
    },
    async close() {
      controller.close();
      await server.close();
      await station.close();
      await equipment.close();
    },
  };
}

test('端到端：合成观测经三种线路入账，岗位权限与证据判定闭环', async () => {
  const h = await harness();
  try {
    await h.command({ role: 'qc', op: 'carrier-in', carrier: 'c3', at: 0,
      curtain: { sealed: true, affectedZones: ['wall'] },
      totes: [
        { tote: 'w1', row: 'wall', level: 1, at: 1 },
        { tote: 'f1', row: 'outer', level: 0, at: 1 },
      ] });

    // 推进到全部合成观测发出（UDP dock-radio、line 慢盒、binary 细粒度与挡板）
    await h.advanceTo(16);
    const journal = await h.command({ role: 'qc', op: 'journal' });
    assert.equal(journal.data.verified, true);
    const kinds = new Set(journal.data.events.map((e) => e.kind));
    for (const kind of ['air', 'position', 'flap', 'fan', 'curtain']) {
      assert.ok(kinds.has(kind), `台账缺少 ${kind} 事实`);
    }

    // 每条设备事实都保留来源（设备、代次、位置），可互相追溯
    const airEvent = journal.data.events.find((e) => e.kind === 'air');
    assert.ok(airEvent.source.device && airEvent.source.boot !== undefined &&
      airEvent.source.position !== undefined);
    assert.notEqual(airEvent.at, undefined); // body.at 业务时标
    assert.notEqual(airEvent.source.injectedAt, undefined); // 外层注入时标独立

    // 权限：发货员不能发起调风
    const denied = await h.command({ role: 'warehouse', op: 'adjust-flap',
      zone: 'wall', actual: 'open', at: 17 });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /无权/);

    // 质检员判定：f1 当即够证，w1 被侧帘切断须独立验放
    const f1 = await h.command({ role: 'qc', op: 'qualify', carrier: 'c3', tote: 'f1', at: 16 });
    assert.equal(f1.data.decision, 'ready-now');
    const w1 = await h.command({ role: 'qc', op: 'qualify', carrier: 'c3', tote: 'w1', at: 16 });
    assert.equal(w1.data.decision, 'independent-verification');

    // 发货请求分层答复
    const shipment = await h.command({ role: 'warehouse', op: 'shipment-request',
      carrier: 'c3', owner: 'owner-new', requestAt: 16, totes: ['f1', 'w1'] });
    assert.equal(shipment.data.provableNow, 1);
    assert.ok(shipment.data.nextFullShipmentAt >= 16);

    // 只能扫码领取可证明的数量
    const released = await h.command({ role: 'warehouse', op: 'scan-release',
      carrier: 'c3', tote: 'f1', ticket: 'T1', actualReceiver: 'branch-a', at: 16 });
    assert.equal(released.ok, true);
    assert.equal(released.data.accepted, true);
    const blocked = await h.command({ role: 'warehouse', op: 'scan-release',
      carrier: 'c3', tote: 'w1', ticket: 'T2', actualReceiver: 'branch-a', at: 16 });
    assert.equal(blocked.data.accepted, false);
  } finally {
    await h.close();
  }
});

test('端到端：设备断链后 read 回读标记 gap，重启代次变化按保守处理', async () => {
  const h = await harness();
  try {
    await h.advanceTo(10);
    const handle = h.station.gateway.handle('probe-detail');
    // 隔离 binary 细粒度探头：台架断开，网关侧连接随之失效
    h.controller.send({ op: 'isolate', device: 'probe-detail' });
    assert.equal((await h.controller.next()).type, 'control');
    // 隔离期间推进的观测不会到达
    await h.advanceTo(14);
    h.controller.send({ op: 'connect', device: 'probe-detail' });
    assert.equal((await h.controller.next()).type, 'control');
    // 网关必须显式重连才能继续收发
    await handle.reconnect();
    // 归链后回读：保留深度内的 notice 补账，gap 留痕
    const reply = await h.station.gateway.readback('probe-detail', { after: 0 });
    assert.ok(typeof reply.gap === 'boolean');
    const gapKinds = h.station.journal.events.filter((e) => e.kind === 'gap');
    if (reply.gap) assert.ok(gapKinds.length >= 1);

    // 重启：boot 代次变化，旧代次回读 gap=true 且 notice 为空
    h.controller.send({ op: 'restart', device: 'probe-detail' });
    const restarted = await h.controller.next();
    await handle.reconnect();
    const stale = await h.station.gateway.readback('probe-detail',
      { after: 0, boot: restarted.boot - 1 });
    assert.equal(stale.gap, true);
    assert.deepEqual(stale.notice, []);
  } finally {
    await h.close();
  }
});

test('端到端：注入任意新标识来件可正常受理，未知 kind 原样留档', async () => {
  const h = await harness();
  try {
    await h.advanceTo(5);
    // 现场人员通过控制端注入一台“新标识”探头的正常来件
    h.controller.send({ op: 'inject', device: 'probe-detail', kind: 'air',
      body: { probe: 'NEW-99', zone: 'fast', coverage: [4, 8], at: 8,
        rhLo: 55, rhHi: 60, paLo: 9.4, paHi: 11 } });
    assert.equal((await h.controller.next()).type, 'injected');
    await new Promise((r) => setTimeout(r, 30));
    const logged = h.station.journal.events.filter((e) =>
      e.kind === 'air' && e.body.probe === 'NEW-99');
    assert.equal(logged.length, 1);

    // 未知 kind 也不丢件
    h.controller.send({ op: 'inject', device: 'scan', kind: 'strange-sheet',
      body: { code: 'x', at: 9 } });
    assert.equal((await h.controller.next()).type, 'injected');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(h.station.journal.events.some((e) => e.kind === 'raw:strange-sheet'));
    assert.equal(h.station.journal.verify(), true);
  } finally {
    await h.close();
  }
});

test('端到端：手持机隔离离线收取，归站按原始证据复查并保留实际领取时刻', async () => {
  const h = await harness();
  try {
    await h.command({ role: 'qc', op: 'carrier-in', carrier: 'c3', at: 0,
      totes: [{ tote: 'f1', row: 'outer', level: 0, at: 1 }] });
    await h.advanceTo(16);
    // 隔离期间在独立过风区离线收取
    const intake = await h.command({ role: 'warehouse', op: 'offline-intake',
      carrier: 'c3', tote: 'f1', zone: 'fast', receiver: 'branch-b',
      at: 17, handheld: 'hh-isolated' });
    assert.equal(intake.data.pending, true);
    // 归站复查
    const result = await h.command({ role: 'warehouse', op: 'reconcile', at: 29 });
    const row = result.data.find((r) => r.tote === 'f1');
    assert.equal(row.outcome, 'released');
    const release = h.station.journal.events
      .find((e) => e.kind === 'release' && e.body.tote === 'f1');
    assert.equal(release.body.at, 17);       // 实际领取时刻
    assert.equal(release.body.reconciledAt, 29); // 归站时刻只留痕
  } finally {
    await h.close();
  }
});
