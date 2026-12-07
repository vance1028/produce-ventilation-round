// 验收与倒排：按层回答发货请求（哪层当即够证、哪层须独立验放），
// 并给出每只筐下次可办出货的最早时间及其依据。
//
// 侧帘封闭后，低风口区临界位置的旧证明失效：只接受 curtain 时刻之后的空气事实。
export class Planner {
  #engine;
  #topology;
  #journal;
  #params;

  constructor(engine, topology, journal, params = {}) {
    this.#engine = engine;
    this.#topology = topology;
    this.#journal = journal;
    this.#params = params;
  }

  /** 临界低风口的证据截止时刻：侧帘封闭之前的 air 事实不再覆盖该位置。 */
  #curtainCutoff(carrier, zone) {
    const curtains = this.#journal.byKind('curtain')
      .filter((e) => e.body.carrier === carrier && e.body.affectedZones?.includes(zone))
      .map((e) => e.body.at);
    return curtains.length ? Math.max(...curtains) : null;
  }

  /**
   * 评估一只筐在请求时刻 requestAt 是否够证，并倒排最早可出货时间。
   * 返回分层答复所需的全部字段与“依据”引用，不做任何事实改写。
   */
  qualifyTote(carrier, tote, requestAt) {
    const raw = this.#engine.evaluateTote(carrier, tote, requestAt);
    if (!raw.length) {
      return { carrier, tote, decision: 'unknown', reasons: ['没有在位事实，无法定位该筐'] };
    }
    const current = raw.at(-1); // 最新一段在位区间
    const cutoff = this.#curtainCutoff(carrier, current.zones[0]);
    const evidence = cutoff === null
      ? current.evidence
      : current.evidence.filter((item) => item.range[0] >= cutoff);

    const blindRuns = cutoff === null ? current.blindRuns
      : this.#recomputeBlind(current, evidence, cutoff);
    const longestBlind = blindRuns.reduce((m, r) => Math.max(m, r.end - r.start), 0);
    const threshold = current.maxBlindMinutes;
    const immediate = evidence.length > 0 && longestBlind <= threshold;

    const layer = `${current.row}#L${current.level}`;
    const reinspect = this.#needsReinspect(current, cutoff);

    // 倒排：若仍有失证，则最早可出货 = 最后一段失证结束 + 准绳内的观察节拍。
    const basis = [];
    let nextShippable = requestAt;
    if (!immediate) {
      const lastBlind = blindRuns.at(-1);
      if (lastBlind) {
        nextShippable = Math.max(lastBlind.end, requestAt) + threshold;
        basis.push(`失证段 [${lastBlind.start}, ${lastBlind.end}) 收口后再观察 ${threshold} 分钟`);
      }
      const earliest = this.#params.prior?.earliestPartial;
      if (earliest !== undefined && nextShippable < earliest) {
        nextShippable = earliest;
        basis.push(`岗位最早部分放货时刻 earliestPartial=${earliest}`);
      }
    } else {
      basis.push(`当前可证区间最长失证 ${longestBlind} 分钟 ≤ 准绳 ${threshold} 分钟`);
    }
    if (reinspect) {
      const available = this.#params.transfer?.wallReinspectAvailable;
      basis.push(`临界位置旧证被侧帘封闭切断，须在复检位独立验放（可用时刻 ${available ?? '未定'}）`);
      if (available !== undefined) nextShippable = Math.max(nextShippable, available);
    }

    return {
      carrier,
      tote,
      layer,
      row: current.row,
      level: current.level,
      // 侧帘切断的临界筐先归独立验放；其余按证据是否够证决定当即放/暂扣。
      decision: reinspect ? 'independent-verification'
        : (immediate ? 'ready-now' : 'hold'),
      independentVerification: reinspect,
      longestBlind,
      threshold,
      evidenceCount: evidence.length,
      blindRuns,
      refs: evidence.map((item) => item.refs),
      nextShippableAt: nextShippable,
      basis,
      curtainCutoff: cutoff,
    };
  }

  #recomputeBlind(segment, evidence, cutoff) {
    const start = Math.max(segment.occupied[0], cutoff);
    const end = segment.occupied[1];
    const runs = [];
    let cursor = start;
    for (const item of evidence.sort((a, b) => a.range[0] - b.range[0])) {
      if (item.range[0] > cursor) {
        runs.push({ start: cursor, end: item.range[0], unlocated: cursor === start });
      }
      cursor = Math.max(cursor, item.range[1]);
    }
    if (cursor < end) runs.push({ start: cursor, end, unlocated: segment.openEnded });
    return runs;
  }

  #needsReinspect(segment, cutoff) {
    if (cutoff === null) return false;
    const zoneSpec = this.#topology.duct(segment.zones[0]);
    // 低风口临界位：侧帘切断后没有任何切断之后的可证事实，则须独立验放。
    return !segment.evidence.some((item) => item.range[0] >= cutoff)
      || zoneSpec?.independent === 'low';
  }

  /**
   * 处理一份发货请求：按层汇总“当即够证 / 须独立验放 / 暂扣”，
   * 并给出每层倒排时间。任意新货主标识均可。
   */
  handleShipmentRequest({ carrier, owner, requestAt, totes }) {
    const items = totes.map((tote) => this.qualifyTote(carrier, tote, requestAt));
    const byLayer = new Map();
    for (const item of items) {
      if (!byLayer.has(item.layer)) {
        byLayer.set(item.layer, { layer: item.layer, ready: [], verify: [], hold: [] });
      }
      const bucket = byLayer.get(item.layer);
      if (item.decision === 'ready-now') bucket.ready.push(item.tote);
      else if (item.decision === 'independent-verification') bucket.verify.push(item.tote);
      else bucket.hold.push(item.tote);
    }
    const provableNow = items.filter((i) => i.decision === 'ready-now').length;
    const nextAt = items.reduce((max, i) => Math.max(max, i.nextShippableAt ?? requestAt), requestAt);
    return {
      owner,
      carrier,
      requestAt,
      layers: [...byLayer.values()],
      provableNow,
      requested: totes.length,
      nextFullShipmentAt: nextAt,
      items,
    };
  }
}
