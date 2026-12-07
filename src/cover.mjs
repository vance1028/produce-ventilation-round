// 唯一可移动导风罩的调度与观察方案。
// 互斥：同一时刻只能给一条风道送风；换位产生的几分钟暴露按当时在位的筐归责，
// 实物换入之后的新鲜读数不能套给旧位。
import { occupancyTimeline } from './topology.mjs';

export class CoverScheduler {
  #journal;
  #topology;
  #params;

  constructor(journal, topology, params = {}) {
    this.#journal = journal;
    this.#topology = topology;
    this.#params = params;
  }

  get coverParams() {
    return this.#params.oneCover ?? {
      ready: 0, windowEnd: Infinity, wallTrialMinutes: 10, sweepHoldMinutes: 9,
    };
  }

  /** 导风罩当前落在哪个风道（取最后一条 cover 事实）。 */
  locationAt(t) {
    const ordered = this.#journal.byKind('cover').filter((e) => e.body.at <= t);
    if (!ordered.length) return null;
    const last = ordered[ordered.length - 1].body;
    return { zone: last.zone, since: last.at, exposureMinutes: last.exposureMinutes ?? 0 };
  }

  /** 已落账的导风罩移动与规划窗口是否冲突（互斥）。 */
  #conflicts(start, end, ignoreSeq = -1) {
    return this.#journal.byKind('cover')
      .filter((e) => e.seq !== ignoreSeq)
      .map((e) => e.body)
      .filter((b) => b.start !== undefined && b.start < end && (b.end ?? b.at) > start)
      .map((b) => ({ zone: b.zone, window: [b.start, b.end] }));
  }

  /**
   * 方案一：在剩余观察窗口内给临界筐做有对照的送风观察。
   * exposureMinutes 是换位必然产生的暴露，归到被让开风道上当时在位的筐。
   */
  planWallTrial({ criticalZone = 'wall', now, trialMinutes, controlZone = null,
      exposureMinutes = 0, fromZone = null } = {}) {
    const cp = this.coverParams;
    const trial = trialMinutes ?? cp.wallTrialMinutes;
    const ready = Math.max(now, cp.ready);
    const start = ready + exposureMinutes;
    const end = start + trial;
    const conflicts = this.#conflicts(ready, end);
    return {
      option: 'wall-trial',
      feasible: end <= cp.windowEnd && conflicts.length === 0,
      zone: criticalZone,
      controlZone,
      fromZone,
      ready,
      exposureMinutes,
      window: [start, end],
      windowEnd: cp.windowEnd,
      conflicts,
      exposureAttribution: this.#attributeExposure(ready, ready + exposureMinutes),
      reason: conflicts.length ? '导风罩在该时段已被占用'
        : (end > cp.windowEnd ? `观察结束 ${end} 超出剩余窗口 ${cp.windowEnd}`
          : '可在窗口内完成对照送风观察'),
    };
  }

  /**
   * 方案二：导风罩继续给装满待运筐的通路保持已有效的吹扫时长，
   * 之后把临界筐换到复检位。
   */
  planSweepThenReinspect({ sweepZone = 'fast', criticalZone = 'wall', now,
      holdMinutes, reinspectAvailable, exposureMinutes = 0, fromZone = null } = {}) {
    const cp = this.coverParams;
    const hold = holdMinutes ?? cp.sweepHoldMinutes;
    const due = this.#params.prior?.fastSweepDue ?? cp.windowEnd;
    const reinspectAt = reinspectAvailable
      ?? this.#params.transfer?.wallReinspectAvailable
      ?? cp.windowEnd;
    const ready = Math.max(now, cp.ready);
    const sweepStart = ready + exposureMinutes;
    const sweepEnd = sweepStart + hold;
    const conflicts = this.#conflicts(ready, sweepEnd);
    return {
      option: 'sweep-then-reinspect',
      feasible: sweepEnd <= due && conflicts.length === 0 && reinspectAt >= sweepEnd,
      sweepZone,
      criticalZone,
      fromZone,
      ready,
      exposureMinutes,
      sweepWindow: [sweepStart, sweepEnd],
      sweepDue: due,
      reinspectAvailableAt: reinspectAt,
      conflicts,
      exposureAttribution: this.#attributeExposure(ready, ready + exposureMinutes),
      reason: conflicts.length ? '导风罩在吹扫时段已被占用'
        : (sweepEnd > due ? `吹扫结束 ${sweepEnd} 晚于应完成时刻 ${due}`
          : '可保持吹扫并在复检位可用后换堆'),
    };
  }

  /**
   * 站点确认一次真实（合成台架上的）导风罩调整。
   * 落账时同时记录规划窗口与实测暴露，暴露归责清单一并留痕。
   */
  recordMove({ zone, at, start, end, exposureMinutes = 0, source }) {
    const attribution = this.#attributeExposure(at, at + exposureMinutes);
    return this.#journal.append({
      kind: 'cover', at, source: source ?? { type: 'station' },
      body: {
        zone, at, start: start ?? at + exposureMinutes, end,
        exposureMinutes, exposureAttribution: attribution,
      },
    });
  }

  /**
   * 暴露归责：换位时段 [start, end) 内实际在位的筐（按 position 时间线精确求交）。
   * 换入后的新鲜读数不会算给旧筐，因为旧筐的在位区间在换堆事实处已收口。
   */
  #attributeExposure(start, end) {
    if (!(end > start)) return [];
    const positions = this.#journal.byKind('position').map((e) => e.body);
    const carriers = new Set(positions.map((p) => p.carrier));
    const attributed = [];
    for (const carrier of carriers) {
      const totes = new Set(positions.filter((p) => p.carrier === carrier).map((p) => p.tote));
      for (const tote of totes) {
        for (const seg of occupancyTimeline(this.#journal.events, { carrier, tote })) {
          const lo = Math.max(start, seg.start);
          const hi = Math.min(end, seg.end ?? Infinity);
          if (hi > lo) {
            attributed.push({
              carrier, tote, row: seg.row, level: seg.level,
              window: [lo, hi], minutes: hi - lo,
            });
          }
        }
      }
    }
    return attributed;
  }
}
