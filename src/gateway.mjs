// 设备网关：把合成台架上的设备来件接入业务台账，并向设备下发命令。
// 纪律：
//  - 设备“accepted”只表示收到命令；真实物理结果必须等后续观测事实（flap/fan/air）。
//  - read 回读带 gap 时，无法定位的区间记 gap 事实，证据引擎按保守范围处理。
//  - 设备重启（boot 变化）后旧代次不可回读，位置序号不得跨设备推断顺序。
//  - body.at 是业务时标，外层 at 是设备注入时间，两者独立保存。
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { encode, reader } from '../tools/equipment.mjs';

const BUSINESS_KINDS = new Set([
  'air', 'position', 'flap', 'fan', 'release', 'curtain',
  'crossflow', 'seal', 'bagged', 'observation',
]);

export class DeviceGateway {
  #journal;
  #devices = new Map();
  #seen = new Map(); // device -> Set(boot:position)
  #gaps = [];

  constructor(journal) {
    this.#journal = journal;
  }

  /**
   * 接入一台设备。address = { port, wire, id, boot? }
   * 返回句柄，含 send/close/readback。
   */
  async attach(address) {
    const handle = new DeviceHandle(address, this);
    await handle.connect();
    this.#devices.set(address.id, handle);
    this.#seen.set(address.id, new Set());
    return handle;
  }

  handle(id) {
    return this.#devices.get(id);
  }

  handles() {
    return this.#devices.keys();
  }

  get gaps() {
    return this.#gaps;
  }

  /** 处理一条设备报文（在线推送或 read 回读的 notice 都走这里，自动去重）。 */
  ingest(message, address) {
    if (message.type) return message; // online/accepted/read 等回执，不做业务事实
    const key = `${message.boot}:${message.position}`;
    const seen = this.#seen.get(address.id);
    if (seen?.has(key)) return null; // 重复来件只保留第一次
    seen?.add(key);

    if (BUSINESS_KINDS.has(message.kind)) {
      const kind = message.kind === 'seal' ? 'seal-accounted' : message.kind;
      return this.#journal.append({
        kind,
        at: message.body.at ?? message.at,
        source: {
          type: 'device', device: address.id, wire: address.wire,
          boot: message.boot, position: message.position, injectedAt: message.at,
        },
        body: message.body,
      });
    }
    // 未知 kind：任意新标识的正常来件也要收，原样留档但不参与既有判定。
    return this.#journal.append({
      kind: `raw:${message.kind}`,
      at: message.body?.at ?? message.at,
      source: { type: 'device', device: address.id, wire: address.wire,
        boot: message.boot, position: message.position },
      body: message.body ?? {},
    });
  }

  /** read 回读：gap=true 时登记无法定位区间，notice 去重入账。 */
  async readback(id, { after = 0, boot, at = Date.now() } = {}) {
    const handle = this.#devices.get(id);
    const reply = await handle.request({ op: 'read', id: `read-${at}-${after}`, after, boot });
    if (reply.gap) {
      const record = { device: id, boot: reply.boot, after, at };
      this.#gaps.push(record);
      this.#journal.append({
        kind: 'gap', at,
        source: { type: 'readback', device: id },
        body: record,
      });
    }
    for (const notice of reply.notice ?? []) {
      this.ingest(notice, handle.address);
    }
    return reply;
  }
}

class DeviceHandle {
  #gateway;
  #socket;
  #pending = new Map();
  #closed = false;
  #idCounter = 0;

  constructor(address, gateway) {
    this.address = address;
    this.#gateway = gateway;
  }

  connect() {
    const { port, wire } = this.address;
    if (wire === 'udp') return this.#connectUdp(port);
    return this.#connectTcp(port, wire);
  }

  #connectTcp(port, wire) {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ port, host: '127.0.0.1' });
      socket.once('connect', () => {
        socket.on('data', reader(wire, (msg) => this.#onMessage(msg)));
        socket.on('error', () => {});
        this.#socket = socket;
        resolve(this);
      });
      socket.once('error', reject);
    });
  }

  #connectUdp(port) {
    return new Promise((resolve) => {
      const socket = createSocket('udp4');
      socket.on('message', reader('udp', (msg) => this.#onMessage(msg)));
      socket.on('error', () => {});
      socket.bind(0, '127.0.0.1', () => {
        this.#socket = socket;
        this.send({ op: 'listen', id: this.#nextId('listen') }).then(resolve);
      });
    });
  }

  #onMessage(message) {
    if (message.id && this.#pending.has(message.id)) {
      const { resolve } = this.#pending.get(message.id);
      this.#pending.delete(message.id);
      resolve(message);
      return;
    }
    if (message.type === 'online') return;
    this.#gateway.ingest(message, this.address);
  }

  #nextId(prefix) {
    this.#idCounter += 1;
    return `${prefix}-${this.address.id}-${this.#idCounter}`;
  }

  /** 发命令并等收件确认；确认不代表物理执行，调用方需另等观测事实。 */
  request(command, timeoutMs = 2000) {
    const id = command.id ?? this.#nextId(command.op ?? 'cmd');
    const payload = { ...command, id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`设备 ${this.address.id} 命令 ${id} 超时未确认`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (msg) => { clearTimeout(timer); resolve(msg); },
        reject,
      });
      this.send(payload);
    });
  }

  send(message) {
    const buffer = encode(message, this.address.wire);
    if (this.address.wire === 'udp') {
      this.#socket.send(buffer, this.address.port, '127.0.0.1');
    } else {
      this.#socket.write(buffer);
    }
    return Promise.resolve();
  }

  async reconnect() {
    if (this.#socket && !this.#closed) {
      await new Promise((done) => {
        if (this.address.wire === 'udp') this.#socket.close(done);
        else { this.#socket.destroy(); done(); }
      }).catch(() => {});
    }
    this.#pending.clear();
    await this.connect();
  }

  close() {
    this.#closed = true;
    for (const { reject } of this.#pending.values()) {
      reject(new Error('设备连接已关闭'));
    }
    this.#pending.clear();
    return new Promise((done) => {
      if (this.address.wire === 'udp') this.#socket.close(done);
      else { this.#socket.destroy(); done(); }
    });
  }

  get closed() {
    return this.#closed;
  }
}
