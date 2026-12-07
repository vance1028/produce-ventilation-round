// 库管分流：发货员按实际扫码领取“可证明的数量”。
// 手持机隔离时仍可收取另一个独立过风区的实物，先记离线收件；
// 归站后按真实原始证据复查归属，释放未办额度或说明还缺什么记录。
//
// release 是锁定事实：实际领走的筐不能被后来任何通风变更改写。
import { LOCKED } from './journal.mjs';

export class Dispatch {
  #journal;
  #planner;
  #topology;

  constructor(journal, planner, topology) {
    this.#journal = journal;
    this.#planner = planner;
    this.#topology = topology;
  }

  /**
   * 在线扫码领取：只允许领取当时判定 ready-now 的数量。
   * 实际领取以手持终端回报的 release 事实为准（含 actualReceiver）。
   */
  scanRelease({ carrier, tote, ticket, actualReceiver, at, requestAt = at, source }) {
    const verdict = this.#planner.qualifyTote(carrier, tote, requestAt);
    if (verdict.decision !== 'ready-now') {
      return {
        accepted: false,
        tote,
        reason: `该筐当前不可证明出货（${verdict.decision}），最长失证 ${verdict.longestBlind}/${verdict.threshold} 分钟`,
        needed: verdict.basis,
      };
    }
    const event = this.#journal.append({
      kind: LOCKED.RELEASE, at,
      source: source ?? { type: 'station', device: 'scan' },
      body: { carrier, tote, ticket, actualReceiver, at },
    });
    return { accepted: true, tote, ticket, seq: event.seq, verdict };
  }

  /**
   * 手持机隔离期间在另一个独立过风区收取实物：只登记离线收件，
   * 不做合格判定、不占正式额度。隔离结束后必须复查。
   */
  offlineIntake({ carrier, tote, zone, receiver, at, handheld, source }) {
    const duct = this.#topology.duct(zone);
    const event = this.#journal.append({
      kind: 'offline-intake', at,
      source: source ?? { type: 'station', device: handheld ?? 'handheld' },
      body: { carrier, tote, zone, receiver, at, handheld, independentZone: duct?.independent ?? null },
    });
    return { accepted: true, intakeSeq: event.seq, pending: true };
  }

  /**
   * 归站复查：逐条核对离线收件的原始证据。
   *  - 证据成立：补登 release（实际领取时刻保留为离线当时的 at）。
   *  - 证据不足：不发筐，释放该笔预占额度，并列出还须的记录。
   */
  reconcile({ at }) {
    const results = [];
    const released = new Set(
      this.#journal.byKind(LOCKED.RELEASE).map((e) => `${e.body.carrier}:${e.body.tote}`),
    );
    for (const intake of this.#journal.byKind('offline-intake')) {
      const key = `${intake.body.carrier}:${intake.body.tote}`;
      if (released.has(key)) {
        results.push({ intakeSeq: intake.seq, tote: intake.body.tote, outcome: 'already-released' });
        continue;
      }
      // 证据是否成立按“实际收件时刻”回看原始事实；归站时刻只用于留痕，
      // 不能用归站之后才产生的新通风事实给当时的领取补证。
      const verdict = this.#planner.qualifyTote(
        intake.body.carrier, intake.body.tote, intake.body.at,
      );
      if (verdict.decision === 'ready-now') {
        const event = this.#journal.append({
          kind: LOCKED.RELEASE, at: intake.body.at, // 保留实际领走时刻，不用归站时刻改写
          source: { type: 'reconcile', device: intake.body.handheld, intakeSeq: intake.seq },
          body: {
            carrier: intake.body.carrier, tote: intake.body.tote,
            ticket: `reconcile-${intake.seq}`, actualReceiver: intake.body.receiver,
            at: intake.body.at, reconciledAt: at,
          },
        });
        results.push({ intakeSeq: intake.seq, tote: intake.body.tote,
          outcome: 'released', seq: event.seq, refs: verdict.refs });
      } else {
        this.#journal.append({
          kind: 'quota-release', at,
          source: { type: 'reconcile', intakeSeq: intake.seq },
          body: { carrier: intake.body.carrier, tote: intake.body.tote, at,
            reason: verdict.decision, needed: verdict.basis },
        });
        results.push({ intakeSeq: intake.seq, tote: intake.body.tote,
          outcome: 'quota-released', needed: verdict.basis });
      }
    }
    return results;
  }

  /** 发货请求的可领取额度：只数 ready-now 且未被实际领走的筐。 */
  availableQuota(shipment) {
    const taken = new Set(
      this.#journal.byKind(LOCKED.RELEASE).map((e) => e.body.tote),
    );
    return shipment.items
      .filter((i) => i.decision === 'ready-now' && !taken.has(i.tote))
      .map((i) => ({ tote: i.tote, layer: i.layer, refs: i.refs }));
  }
}
