// 证据引擎：判断一只实际在位筐在哪些观测区间可以支持出货，
// 以及最长失证（blind）范围是否超过岗位准绳。
//
// 关键纪律：
//  - 只对当时实际在位的筐举证（按 position 事实切出在位区间）。
//  - 挡板实际开度、风机运转、近场压差、筐贴位置四类事实必须互相追到。
//  - 换堆后的第一个正常数据不覆盖换堆之前的区间。
//  - 盒式探头只报上下限：整段覆盖要么成立要么整段存疑，不细分。
//  - 无法定位的失证区间以保守范围显示并标注 unlocated。
import { occupancyTimeline, Topology } from './topology.mjs';

const BOX_PROBES = new Set(['W']); // 只报上下限的旧盒（合成资料中的 probe 标识；新标识按 coarse 标记走）

function clip(range, start, end) {
  const lo = Math.max(range[0], start);
  const hi = Math.min(range[1], end);
  return lo < hi ? [lo, hi] : null;
}

export class EvidenceEngine {
  #journal;
  #topology;
  #params;

  constructor(journal, topology, params = {}) {
    this.#journal = journal;
    this.#topology = topology;
    this.#params = params;
    this.qualify = params.qualify ?? { maxBlindMinutes: 4, minCrossflowPa: 8 };
  }

  get airFacts() {
    return this.#journal.byKind('air').map((e) => ({ ...e.body, ref: e.seq, source: e.source }));
  }

  /**
   * 评估单只筐。cutoff 为当前观察窗口边界（默认取最后一条事实时标）。
   * 返回每个在位区间的可证区间、失证区间与判定。
   */
  evaluateTote(carrier, tote, cutoff = Infinity) {
    const crossflow = this.#journal.byKind('crossflow').map((e) => e.body);
    const segments = occupancyTimeline(this.#journal.events, { carrier, tote });
    const endOfWorld = Number.isFinite(cutoff) ? cutoff
      : (this.#journal.events.at(-1)?.at ?? 0);

    return segments
      .filter((segment) => segment.start <= endOfWorld)
      .map((segment) => this.#evaluateSegment(segment, crossflow, endOfWorld));
  }

  #evaluateSegment(segment, crossflow, endOfWorld) {
    const zones = this.#topology.zonesForSegment(segment, crossflow);
    const segmentEnd = segment.end ?? endOfWorld;
    const evidence = [];
    const rejected = [];

    for (const zone of zones) {
      for (const air of this.airFacts.filter((f) => f.zone === zone)) {
        // 只接受落在本在位区间内部的覆盖；换堆后的读数不回灌旧区间。
        const range = clip(air.coverage, segment.start, segmentEnd);
        if (!range) continue;
        const verdict = this.#checkAir(air, zone, range);
        const record = {
          zone,
          range,
          probe: air.probe,
          coarse: air.coarse === true || BOX_PROBES.has(air.probe),
          refs: {
            air: air.ref,
            position: segment.positionAt,
            flap: verdict.flap?.ref ?? null,
            fan: verdict.fan?.ref ?? null,
          },
          sources: { air: air.source, flap: verdict.flap?.source ?? null,
            fan: verdict.fan?.source ?? null },
          ok: verdict.ok,
          reasons: verdict.reasons,
        };
        (verdict.ok ? evidence : rejected).push(record);
      }
    }

    evidence.sort((a, b) => a.range[0] - b.range[0]);
    const blindRuns = this.#blindRuns(segment.start, segmentEnd, evidence, segment);
    const longestBlind = blindRuns.reduce((max, run) => Math.max(max, run.end - run.start), 0);
    const threshold = this.qualify.maxBlindMinutes;

    return {
      carrier: segment.carrier,
      tote: segment.tote,
      row: segment.row,
      level: segment.level,
      zones,
      occupied: [segment.start, segmentEnd],
      openEnded: segment.end === null,
      evidence,
      rejected,
      blindRuns,
      longestBlind,
      maxBlindMinutes: threshold,
      passes: longestBlind <= threshold && evidence.length > 0,
    };
  }

  #checkAir(air, zone, range) {
    const reasons = [];
    // 检查整个观测区间内的每一次实际状态变化：区间中任何一刻挡板关闭/风机停转，
    // 该观测区间都不能作为可证区间（盒式探头整段存疑同理）。
    // flapStateAt/fanStateAt 取区间起点之前最近的事实，覆盖“区间开始前已开启”的情形。
    const flapInitial = this.#topology.flapStateAt(zone, range[0]);
    const flapChanges = this.#topology.flapTimeline(zone, range[0], range[1]);
    const fanInitial = this.#topology.fanStateAt(range[0], zone);
    const fanChanges = this.#topology.fanTimeline(range[0], range[1], zone);

    if (!flapInitial || !Topology.flapDelivers(flapInitial) ||
        flapChanges.some((f) => !Topology.flapDelivers(f))) {
      reasons.push('挡板未在整段确认送风（actual 非 open 或区间内有关闭）');
    }
    if (!fanInitial || !(fanInitial.mode !== 'stop' && fanInitial.rpm > 0) ||
        fanChanges.some((f) => !(f.mode !== 'stop' && f.rpm > 0))) {
      reasons.push('风机未在整段确认运转');
    }

    // 近场压差：盒式只给上下限，下限都不达标则整段不成立。
    const paMin = this.qualify.minCrossflowPa;
    if (!(air.paLo >= paMin)) reasons.push(`近场压差下限 ${air.paLo}Pa 低于准绳 ${paMin}Pa`);

    if (this.qualify.rhMax !== undefined && air.rhHi > this.qualify.rhMax) {
      reasons.push(`湿度上限 ${air.rhHi}% 超过准绳 ${this.qualify.rhMax}%`);
    }
    if (this.qualify.rhMin !== undefined && air.rhLo < this.qualify.rhMin) {
      reasons.push(`湿度下限 ${air.rhLo}% 低于准绳 ${this.qualify.rhMin}%`);
    }

    return {
      ok: reasons.length === 0,
      reasons,
      flap: flapInitial ? { ...flapInitial, ref: this.#findRef('flap', zone, flapInitial.at) } : null,
      fan: fanInitial ? { ...fanInitial, ref: this.#findRef('fan', null, fanInitial.at) } : null,
    };
  }

  #findRef(kind, zone, at) {
    const hit = this.#journal.events.find(
      (e) => e.kind === kind && e.body.at === at && (zone === null || e.body.zone === zone),
    );
    return hit?.seq ?? null;
  }

  #blindRuns(start, end, evidence, segment) {
    const runs = [];
    let cursor = start;
    const push = (runStart, runEnd) => {
      // 首段（左边界贴在位起点）或开放末段（右边界贴收口且仍开放）都无法定位。
      const unlocated = runStart === segment.start ||
        (runEnd === end && segment.openEnded);
      runs.push({ start: runStart, end: runEnd, unlocated });
    };
    for (const item of evidence) {
      const [lo, hi] = item.range;
      if (lo > cursor) push(cursor, lo);
      cursor = Math.max(cursor, hi);
    }
    if (cursor < end) push(cursor, end);
    return runs;
  }

  /** 整车汇总：按筐给出判定，并按层（row/level）分组支持发货请求分层答复。 */
  evaluateCarrier(carrier, cutoff = Infinity) {
    const totes = [...new Set(
      this.#journal.byKind('position')
        .map((e) => e.body)
        .filter((b) => b.carrier === carrier)
        .map((b) => b.tote),
    )];
    const perTote = new Map();
    for (const tote of totes) {
      perTote.set(tote, this.evaluateTote(carrier, tote, cutoff));
    }
    return { carrier, totes: [...perTote.keys()], perTote, cutoff };
  }
}
