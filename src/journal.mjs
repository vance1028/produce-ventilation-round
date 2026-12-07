// 追加式事实台账：任何业务事实只能追加，不能改写。
// 每条事实带序号、业务时标、来源、哈希链；封签问责、实际领走、袋装重量
// 属于锁定事实，后续通风变更只能产生新事实，不能修改或撤销它们。
import { createHash } from 'node:crypto';

const LOCKED_KINDS = new Set([
  'seal-accounted',   // 已问责的封签
  'release',          // 实际领走的筐（手持终端报告）
  'bagged',           // 袋装后的重量
]);

function hashOf(previousHash, event) {
  return createHash('sha256')
    .update(previousHash)
    .update('\u0000')
    .update(JSON.stringify(event))
    .digest('hex');
}

export class Journal {
  #events = [];
  #hash = '0'.repeat(64);
  #locked = new Map(); // 锁定键 -> 首次事实序号

  constructor(events = []) {
    for (const event of events) this.append(event, { verify: false });
  }

  /**
   * @param event {{kind:string, at:number, source:object, body:object}}
   *  source 至少给出终端类型（device/inject/station）与原始报文定位。
   */
  append(event, options = {}) {
    const kind = event?.kind;
    if (typeof kind !== 'string' || !kind) throw new TypeError('事实缺少 kind');
    if (!Number.isFinite(event.at) || event.at < 0) throw new TypeError('事实缺少业务时标 at');
    if (!event.body || typeof event.body !== 'object') throw new TypeError('事实缺少 body');

    // 锁定事实：同一键的第二次写入一律拒绝。通风/换堆事实走别的 kind，天然不可改写。
    if (LOCKED_KINDS.has(kind)) {
      const key = this.#lockKey(kind, event.body);
      if (this.#locked.has(key)) {
        throw new Error(`${kind} 为不可改写事实，${key} 已在第 ${this.#locked.get(key)} 条锁定`);
      }
      this.#locked.set(key, this.#events.length);
    }

    const stored = {
      seq: this.#events.length,
      kind,
      at: event.at,
      source: event.source ?? { type: 'station' },
      body: event.body,
    };
    this.#hash = hashOf(this.#hash, stored);
    stored.hash = this.#hash;
    this.#events.push(stored);
    return stored;
  }

  #lockKey(kind, body) {
    if (kind === 'seal-accounted') return `seal:${body.seal ?? body.tote}`;
    if (kind === 'release') return `release:${body.tote}:${body.ticket ?? ''}`;
    return `bag:${body.tote}:${body.bag ?? ''}`;
  }

  get events() {
    return this.#events;
  }

  byKind(kind) {
    return this.#events.filter((event) => event.kind === kind);
  }

  /** 重放哈希链，确认台账没有被外部改写。 */
  verify() {
    let digest = '0'.repeat(64);
    for (const event of this.#events) {
      const recorded = event.hash;
      const { hash, ...bare } = event;
      digest = hashOf(digest, bare);
      if (digest !== recorded) return false;
    }
    return true;
  }

  get head() {
    return this.#hash;
  }
}

export const LOCKED = Object.freeze({
  SEAL: 'seal-accounted',
  RELEASE: 'release',
  BAGGED: 'bagged',
});
