// 现场拓扑与时间线：堆位（row/level）、独立风道（zone）、跨风筐，
// 以及挡板实际开度、风机状态与侧帘封闭的时间线。
// 所有状态都从追加式台账实时查询，不维护第二份副本，避免设备链路漏喂数据。

/**
 * 生成一只筐的实际在位区间。position 事实携带 entered 与业务时标 at；
 * 同一 carrier/tote 再次入位会产生新区间，换堆后的区间与旧区间互不借用读数。
 */
export function occupancyTimeline(events, { carrier, tote }) {
  const moves = events
    .filter((e) => e.kind === 'position')
    .map((e) => e.body)
    .filter((b) => b.carrier === carrier && b.tote === tote)
    .sort((a, b) => a.at - b.at);

  const segments = [];
  let open = null;
  for (const move of moves) {
    if (move.entered) {
      if (open) open.end = move.at; // 未显式离场即被新入位顶掉
      open = {
        carrier,
        tote,
        row: move.row,
        level: move.level,
        start: move.at,
        end: null,
        positionAt: move.at,
      };
      segments.push(open);
    } else if (open) {
      open.end = move.at;
      open = null;
    }
  }
  return segments;
}

export class Topology {
  #journal;
  #zoneByRow = new Map();
  #zoneSpecs;
  #ducts = new Map();

  /**
   * @param journal 追加式台账，挡板/风机/侧帘/风道登记都从这里查询。
   * @param zones 参数 parameters.zones：row -> { rack, independent }，
   *   以及复检位等 { air: 'confirmed' } 的特殊风道。
   */
  constructor(journal, zones = {}) {
    this.#journal = journal;
    this.#zoneSpecs = zones;
    for (const [zone, spec] of Object.entries(zones)) {
      if (spec.rack) this.#zoneByRow.set(spec.rack, zone);
    }
  }

  /** 录入独立风道定义，允许现场出现任意新标识。 */
  registerDuct(zone, spec = {}) {
    this.#ducts.set(zone, { zone, ...spec });
    return this.#ducts.get(zone);
  }

  duct(zone) {
    return this.#ducts.get(zone) ?? this.#zoneSpecs[zone] ?? null;
  }

  get ducts() {
    return [...this.#ducts.values()];
  }

  zoneForRow(row) {
    return this.#zoneByRow.get(row) ?? row; // 未登记的新 row 按同名 zone 保守处理
  }

  /** 一只筐在某个在位区间内受风的风道集合；跨两路风时返回多个。 */
  zonesForSegment(segment, crossflow = []) {
    const direct = this.zoneForRow(segment.row);
    // 跨风登记必须同时命中本车与本筐，row 仅作辅助核对，不能把别的筐的跨风算过来。
    const extra = crossflow
      .filter((c) => c.carrier === segment.carrier && c.tote === segment.tote)
      .map((c) => c.zone);
    return [...new Set([direct, ...extra])];
  }

  get #flapFacts() {
    return this.#journal.byKind('flap').map((e) => e.body);
  }

  get #fanFacts() {
    return this.#journal.byKind('fan').map((e) => e.body);
  }

  get #curtainFacts() {
    return this.#journal.byKind('curtain').map((e) => e.body);
  }

  /** t 时刻某风道挡板的“实际”开度；只认 actual 字段，不认控制器指令。 */
  flapStateAt(zone, t) {
    const facts = this.#flapFacts
      .filter((f) => f.zone === zone && f.at <= t)
      .sort((a, b) => a.at - b.at);
    return facts.length ? facts[facts.length - 1] : null;
  }

  /** 列出某风道在区间 [start, end] 内的全部实际开度变化（含区间起点状态）。 */
  flapTimeline(zone, start, end) {
    const initial = this.flapStateAt(zone, start);
    const changes = this.#flapFacts
      .filter((f) => f.zone === zone && f.at >= start && f.at <= end)
      .sort((a, b) => a.at - b.at);
    if (!initial) return changes;
    const rest = changes.filter((f) => f.at !== initial.at);
    return [initial, ...rest];
  }

  /** t 时刻风机是否在运转（mode 非 stop 且有转速）。zone 缺省的事实视为全局。 */
  fanStateAt(t, zone = null) {
    const facts = this.#fanFacts
      .filter((f) => f.at <= t && (f.zone === undefined || f.zone === null || f.zone === zone))
      .sort((a, b) => a.at - b.at);
    if (!facts.length) return null;
    const latest = facts[facts.length - 1];
    return { ...latest, running: latest.mode !== 'stop' && latest.rpm > 0 };
  }

  /** 区间 [start, end] 内风机状态变化（含区间起点状态）。 */
  fanTimeline(start, end, zone = null) {
    const initial = this.fanStateAt(start, zone);
    const changes = this.#fanFacts
      .filter((f) => f.at >= start && f.at <= end &&
        (f.zone === undefined || f.zone === null || f.zone === zone))
      .sort((a, b) => a.at - b.at);
    if (!initial) return changes;
    const rest = changes.filter((f) => f.at !== initial.at);
    return [initial, ...rest];
  }

  /** 侧帘封闭情况：到站车给出封闭时刻，临界低风口的旧证明在此时刻失效。 */
  curtainStateAt(carrier, t) {
    const facts = this.#curtainFacts
      .filter((f) => f.carrier === carrier && f.at <= t)
      .sort((a, b) => a.at - b.at);
    return facts.length ? facts[facts.length - 1] : null;
  }

  /** 挡板开度是否对该风道形成有效送风。open 类状态才算数。 */
  static flapDelivers(flap) {
    if (!flap) return false;
    const actual = String(flap.actual);
    return actual.startsWith('open') || actual === 'open';
  }
}
