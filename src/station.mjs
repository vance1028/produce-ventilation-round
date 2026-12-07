// 站点服务：组装台账、拓扑、证据引擎、导风罩调度、倒排与分流，
// 对外提供 JSON 行本地接口。岗位：qc（质检员）、warehouse（发货/库管）。
// 本服务只对接合成台架，不操作真实生产设备。
import { createServer } from 'node:net';
import { Journal, LOCKED } from './journal.mjs';
import { Topology } from './topology.mjs';
import { EvidenceEngine } from './evidence.mjs';
import { CoverScheduler } from './cover.mjs';
import { Planner } from './planner.mjs';
import { Dispatch } from './dispatch.mjs';
import { DeviceGateway } from './gateway.mjs';

const ROLES = Object.freeze({
  qc: new Set(['carrier-in', 'record', 'restack', 'adjust-flap', 'move-cover',
    'plan-cover', 'qualify', 'reinspect', 'journal', 'verify']),
  warehouse: new Set(['record', 'shipment-request', 'scan-release',
    'offline-intake', 'reconcile', 'quota', 'qualify', 'journal', 'verify']),
});

export class Station {
  #params;

  constructor(params = {}) {
    this.journal = new Journal();
    this.topology = new Topology(this.journal, params.zones);
    this.engine = new EvidenceEngine(this.journal, this.topology, params);
    this.cover = new CoverScheduler(this.journal, this.topology, params);
    this.planner = new Planner(this.engine, this.topology, this.journal, params);
    this.dispatch = new Dispatch(this.journal, this.planner, this.topology);
    this.gateway = new DeviceGateway(this.journal);
    this.#params = params;
  }

  get params() {
    return this.#params;
  }

  /** 接入合成台架公布的设备地址表。 */
  async attachEquipment(address) {
    const handles = [];
    for (const [id, spec] of Object.entries(address.devices ?? {})) {
      handles.push(await this.gateway.attach({ id, ...spec }));
    }
    return handles;
  }

  /** 关闭全部设备连接，保证进程可退出。 */
  async close() {
    const handles = [];
    for (const id of [...this.gateway.handles()]) {
      handles.push(this.gateway.handle(id).close());
    }
    await Promise.all(handles);
  }

  /** 站点命令统一入口，command 携带 role/op 与业务字段。 */
  async handle(command) {
    const { role, op } = command;
    if (!op) return { ok: false, error: '缺少 op' };
    const allowed = ROLES[role];
    if (!allowed) return { ok: false, error: `未知岗位 ${role}` };
    if (!allowed.has(op)) return { ok: false, error: `岗位 ${role} 无权执行 ${op}` };

    try {
      const data = await this.#dispatch(op, command);
      return { ok: true, op, data };
    } catch (error) {
      return { ok: false, op, error: error.message };
    }
  }

  async #dispatch(op, c) {
    switch (op) {
      case 'carrier-in':
        return this.#carrierIn(c);
      case 'record':
        return this.journal.append({
          kind: c.kind, at: c.at, body: c.body,
          source: c.source ?? { type: 'station', role: c.role },
        });
      case 'restack':
        return this.#restack(c);
      case 'adjust-flap':
        return this.#adjustFlap(c);
      case 'plan-cover':
        return c.option === 'sweep-then-reinspect'
          ? this.cover.planSweepThenReinspect(c)
          : this.cover.planWallTrial(c);
      case 'move-cover':
        return this.cover.recordMove(c);
      case 'qualify':
        return c.tote
          ? this.planner.qualifyTote(c.carrier, c.tote, c.at)
          : this.engine.evaluateCarrier(c.carrier, c.at);
      case 'reinspect':
        return this.#reinspect(c);
      case 'shipment-request':
        return this.planner.handleShipmentRequest(c);
      case 'scan-release':
        return this.dispatch.scanRelease(c);
      case 'offline-intake':
        return this.dispatch.offlineIntake(c);
      case 'reconcile':
        return this.dispatch.reconcile(c);
      case 'quota':
        return this.dispatch.availableQuota(
          this.planner.handleShipmentRequest(c),
        );
      case 'journal':
        return { events: this.journal.events, verified: this.journal.verify(),
          head: this.journal.head };
      case 'verify':
        return { verified: this.journal.verify(), head: this.journal.head };
      default:
        throw new Error(`未知操作 ${op}`);
    }
  }

  #carrierIn({ carrier, at, curtain = null, ducts = [], crossflow = [], totes = [] }) {
    const out = [];
    if (curtain) {
      out.push(this.journal.append({
        kind: 'curtain', at, source: { type: 'station' },
        body: { carrier, at, ...curtain },
      }));
    }
    for (const duct of ducts) {
      this.topology.registerDuct(duct.zone, duct);
      out.push(this.journal.append({
        kind: 'duct', at, source: { type: 'station' },
        body: { at, ...duct },
      }));
    }
    for (const flow of crossflow) {
      out.push(this.journal.append({
        kind: 'crossflow', at: flow.at ?? at, source: { type: 'station' },
        body: { carrier, at: flow.at ?? at, ...flow },
      }));
    }
    for (const tote of totes) {
      out.push(this.journal.append({
        kind: 'position', at: tote.at ?? at, source: { type: 'station' },
        body: { carrier, entered: true, ...tote },
      }));
    }
    return { carrier, registered: out.map((e) => e.seq) };
  }

  /** 换堆：离场+入场两条独立 position 事实；暴露分钟归到当时在位的筐。 */
  #restack({ carrier, tote, fromRow, toRow, level, at, exposureMinutes = 0 }) {
    const leave = this.journal.append({
      kind: 'position', at, source: { type: 'station', op: 'restack' },
      body: { carrier, tote, row: fromRow, level, entered: false, at },
    });
    const enter = this.journal.append({
      kind: 'position', at: at + exposureMinutes, source: { type: 'station', op: 'restack' },
      body: { carrier, tote, row: toRow, level, entered: true, at: at + exposureMinutes },
    });
    if (exposureMinutes > 0) {
      this.journal.append({
        kind: 'exposure', at, source: { type: 'station', op: 'restack' },
        body: { carrier, tote, row: fromRow, window: [at, at + exposureMinutes],
          minutes: exposureMinutes },
      });
    }
    return { leaveSeq: leave.seq, enterSeq: enter.seq,
      evidenceStartsFreshAt: at + exposureMinutes };
  }

  /**
   * 发起一次真实调风：先向挡板设备发命令（只拿收件确认），
   * 物理结果以随后到达的 flap 事实为准，二者分别留痕。
   */
  async #adjustFlap({ device = 'flap', zone, controller, actual, at }) {
    const handle = this.gateway.handle(device);
    let accepted = null;
    if (handle) {
      accepted = await handle.request({ op: 'flap', id: `flap-${zone}-${at}`,
        body: { zone, controller, target: actual, at } });
    }
    return {
      accepted: accepted?.type ?? 'no-device',
      note: '收件确认不等于物理动作；请以 flap 实际开度事实作为送风证据',
      expectKind: 'flap',
    };
  }

  /** 临界筐换到复检位：登记位置并标注该风道要求 air=confirmed。 */
  #reinspect({ carrier, tote, row, level, at, zone = 'reinspect' }) {
    const spec = this.topology.duct(zone);
    return {
      moved: this.#restack({ carrier, tote, fromRow: row, toRow: zone, level, at }),
      requirement: spec?.air === 'confirmed'
        ? '复检位要求独立确认送风后才可验放'
        : '复检位未登记 confirmed 要求，按常规证据判定',
    };
  }

  /** 启动本地 JSON 行控制端口。 */
  serve(port = 0, host = '127.0.0.1') {
    const server = createServer((socket) => {
      let buffer = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        let nl;
        while ((nl = buffer.indexOf(10)) >= 0) {
          const line = buffer.subarray(0, nl).toString('utf8');
          buffer = buffer.subarray(nl + 1);
          if (!line.trim()) continue;
          let command;
          try {
            command = JSON.parse(line);
          } catch {
            socket.write(JSON.stringify({ ok: false, error: 'JSON 无法解析' }) + '\n');
            continue;
          }
          this.handle(command).then((reply) => {
            socket.write(JSON.stringify(reply) + '\n');
          });
        }
      });
      socket.on('error', () => {});
    });
    return new Promise((resolve) => {
      server.listen(port, host, () => resolve({
        port: server.address().port,
        close: () => new Promise((done) => server.close(done)),
      }));
    });
  }
}

export { LOCKED };
