import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { Journal, LOCKED } from '../src/journal.mjs';
import { Topology } from '../src/topology.mjs';
import { EvidenceEngine } from '../src/evidence.mjs';
import { CoverScheduler } from '../src/cover.mjs';
import { Planner } from '../src/planner.mjs';
import { Dispatch } from '../src/dispatch.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/round2.json', import.meta.url), 'utf8'));

function build() {
  const journal = new Journal();
  const topology = new Topology(journal, fixture.parameters.zones);
  for (const event of fixture.events) {
    journal.append({
      kind: event.kind,
      at: event.body.at ?? event.at,
      source: { type: 'device', device: event.device },
      body: event.body,
    });
  }
  const engine = new EvidenceEngine(journal, topology, fixture.parameters);
  const planner = new Planner(engine, topology, journal, fixture.parameters);
  const cover = new CoverScheduler(journal, topology, fixture.parameters);
  const dispatch = new Dispatch(journal, planner, topology);
  return { journal, topology, engine, planner, cover, dispatch };
}

test('哈希链可验证，锁定事实不能被后来的通风变更改写', () => {
  const { journal } = build();
  assert.equal(journal.verify(), true);

  journal.append({ kind: LOCKED.SEAL, at: 12, body: { seal: 's-9', tote: 'w1', at: 12 } });
  assert.throws(
    () => journal.append({ kind: LOCKED.SEAL, at: 20, body: { seal: 's-9', tote: 'w1', at: 20 } }),
    /不可改写/,
  );

  journal.append({ kind: LOCKED.RELEASE, at: 22, body: { tote: 'f1', ticket: 'P1', actualReceiver: 'b', at: 22 } });
  assert.throws(
    () => journal.append({ kind: LOCKED.RELEASE, at: 30, body: { tote: 'f1', ticket: 'P1', actualReceiver: 'b', at: 30 } }),
    /不可改写/,
  );

  journal.append({ kind: LOCKED.BAGGED, at: 23, body: { tote: 'f1', bag: 'g1', weightKg: 12.4, at: 23 } });
  assert.throws(
    () => journal.append({ kind: LOCKED.BAGGED, at: 40, body: { tote: 'f1', bag: 'g1', weightKg: 9.9, at: 40 } }),
    /不可改写/,
  );
  // 通风事实仍可继续追加，互不影响
  journal.append({ kind: 'flap', at: 25, body: { zone: 'fast', actual: 'open', at: 25 } });
  assert.equal(journal.verify(), true);
});

test('盒式探头整段不达标时不举证，细粒度探头按覆盖区间举证', () => {
  const { engine } = build();
  const wall = engine.evaluateTote('c3', 'w1', 16)[0];
  // wall 区两条盒式读数：压差下限不足 / 挡板 closed-side，均被拒
  assert.equal(wall.evidence.length, 0);
  assert.ok(wall.rejected.length >= 2);
  assert.ok(wall.rejected.some((r) => r.reasons.some((x) => x.includes('压差'))));
  assert.ok(wall.rejected.some((r) => r.reasons.some((x) => x.includes('挡板'))));
  assert.equal(wall.passes, false);
  assert.ok(wall.longestBlind > wall.maxBlindMinutes);

  const fast = engine.evaluateTote('c3', 'f1', 16)[0];
  assert.ok(fast.evidence.length >= 3);
  assert.ok(fast.evidence.every((e) => e.refs.flap !== null && e.refs.fan !== null && e.refs.position !== null));
  // 细粒度读数节拍密，最长失证不超过岗位准绳 4 分钟
  assert.ok(fast.longestBlind <= fast.maxBlindMinutes);
  assert.equal(fast.passes, true);
});

test('跨两路风的筐可由第二路证据成立，且证据引用可互相追到四类事实', () => {
  const { engine } = build();
  const w2 = engine.evaluateTote('c3', 'w2', 16)[0];
  assert.deepEqual(w2.zones.sort(), ['fast', 'wall']);
  // wall 自身证据不成立，但 fast 区间覆盖到该跨风筐
  assert.ok(w2.evidence.some((e) => e.zone === 'fast'));
  for (const item of w2.evidence) {
    assert.ok(item.refs.air !== null && item.refs.flap !== null &&
      item.refs.fan !== null && item.refs.position !== null);
  }
});

test('侧帘封闭后低风口旧证失效，临界筐须独立验放并给出倒排依据', () => {
  const { planner } = build();
  const verdict = planner.qualifyTote('c3', 'w1', 16);
  assert.equal(verdict.curtainCutoff, 2);
  assert.equal(verdict.independentVerification, true);
  assert.notEqual(verdict.decision, 'ready-now');
  assert.ok(verdict.basis.some((b) => b.includes('侧帘')));
  assert.ok(verdict.nextShippableAt >= fixture.parameters.transfer.wallReinspectAvailable);
});

test('发货请求按层答复：当即够证、须独立验放、暂扣，并倒排下次可办时间', () => {
  const { planner } = build();
  const reply = planner.handleShipmentRequest({
    carrier: 'c3', owner: 'new-owner-7', requestAt: 16, totes: ['w1', 'w2', 'f1'],
  });
  const flat = reply.layers.flatMap((l) => [...l.ready, ...l.verify, ...l.hold]);
  assert.deepEqual(flat.sort(), ['f1', 'w1', 'w2']);
  const f1 = reply.items.find((i) => i.tote === 'f1');
  assert.equal(f1.decision, 'ready-now');
  const w1 = reply.items.find((i) => i.tote === 'w1');
  assert.equal(w1.decision, 'independent-verification');
  assert.ok(reply.nextFullShipmentAt >= 16);
  assert.ok(reply.items.every((i) => i.basis.length > 0));
});

test('导风罩两套方案都在观察窗口内给结论，暴露归到当时在位的筐', () => {
  const { cover } = build();
  // 换位需要 2 分钟暴露，归到 15 时刻仍在 wall 位的 w1/w2
  const trial = cover.planWallTrial({ now: 15, exposureMinutes: 2, fromZone: 'wall' });
  assert.equal(trial.option, 'wall-trial');
  assert.equal(trial.feasible, 15 + 2 + 10 <= 26);
  assert.deepEqual(trial.window, [17, 27]);
  assert.equal(trial.feasible, false); // 27 超出 windowEnd=26
  assert.ok(trial.exposureAttribution.some((a) => a.tote === 'w1' || a.tote === 'w2'));

  // 零暴露时窗口为 [15,25]，方案一可行
  const noExposure = cover.planWallTrial({ now: 15 });
  assert.equal(noExposure.feasible, true);
  assert.deepEqual(noExposure.window, [15, 25]);

  const sweep = cover.planSweepThenReinspect({ now: 15 });
  assert.equal(sweep.feasible, 15 + 9 <= 24);
  assert.deepEqual(sweep.sweepWindow, [15, 24]);

  // 落账一次移动，再规划同一时段必须报互斥冲突
  cover.recordMove({ zone: 'fast', at: 15, start: 15, end: 24,
    exposureMinutes: 0, source: { type: 'station' } });
  const conflicted = cover.planWallTrial({ now: 16 });
  assert.equal(conflicted.feasible, false);
  assert.ok(conflicted.conflicts.length > 0);
});

test('换堆后的新鲜读数不回灌旧位：新位证据从入场时刻起算', () => {
  const { journal, topology, engine } = build();
  // w1 在 17 时刻从 wall 换到 outer（fast 风道），暴露 2 分钟
  journal.append({ kind: 'position', at: 17,
    body: { carrier: 'c3', tote: 'w1', row: 'wall', level: 1, entered: false, at: 17 },
    source: { type: 'station' } });
  journal.append({ kind: 'position', at: 19,
    body: { carrier: 'c3', tote: 'w1', row: 'outer', level: 1, entered: true, at: 19 },
    source: { type: 'station' } });
  // 换堆之后才产生的新读数，覆盖新位区间
  journal.append({ kind: 'air', at: 20,
    body: { probe: 'H', zone: 'fast', coverage: [19, 20], at: 20,
      rhLo: 58, rhHi: 62, paLo: 9.2, paHi: 10.1 },
    source: { type: 'device' } });
  const segments = engine.evaluateTote('c3', 'w1', 20);
  assert.equal(segments.length, 2);
  const [oldSeg, newSeg] = segments;
  assert.equal(oldSeg.row, 'wall');
  assert.deepEqual(oldSeg.occupied, [1, 17]);
  assert.equal(newSeg.row, 'outer');
  assert.deepEqual(newSeg.occupied, [19, 20]);
  // 旧位区间不得借用 fast 的新读数
  assert.equal(oldSeg.evidence.filter((e) => e.zone === 'fast').length, 0);
  // 新位区间可以使用换堆之后的读数
  assert.ok(newSeg.evidence.some((e) => e.zone === 'fast'));
});

test('无法定位的失证区间以保守范围显示并标注 unlocated', () => {
  const { engine } = build();
  const wall = engine.evaluateTote('c3', 'w1', 16)[0];
  assert.ok(wall.blindRuns.some((r) => r.unlocated));
  // 保守范围直接取在位边界
  const first = wall.blindRuns.find((r) => r.unlocated);
  assert.equal(first.start, 1);
});

test('发货员只能扫码领取可证明的数量，不可证的筐被拒绝', () => {
  const { dispatch } = build();
  const denied = dispatch.scanRelease({
    carrier: 'c3', tote: 'w1', ticket: 'P9', actualReceiver: 'branch-z', at: 16,
  });
  assert.equal(denied.accepted, false);
  assert.ok(denied.needed.length > 0);

  const ok = dispatch.scanRelease({
    carrier: 'c3', tote: 'f1', ticket: 'P9', actualReceiver: 'branch-z', at: 16,
  });
  assert.equal(ok.accepted, true);
});

test('手持机隔离时离线收取，归站按原始证据复查：成立补登，不足释放额度', () => {
  const { journal, dispatch, planner } = build();
  // 隔离期间在独立过风区收了两只：f1 证据成立，w1 不成立
  dispatch.offlineIntake({ carrier: 'c3', tote: 'f1', zone: 'fast', receiver: 'branch-a', at: 17, handheld: 'hh-2' });
  dispatch.offlineIntake({ carrier: 'c3', tote: 'w1', zone: 'wall', receiver: 'branch-a', at: 17, handheld: 'hh-2' });
  const results = dispatch.reconcile({ at: 29 });
  const byTote = Object.fromEntries(results.map((r) => [r.tote, r.outcome]));
  assert.equal(byTote.f1, 'released');
  assert.equal(byTote.w1, 'quota-released');

  // 补登的 release 保留实际领走时刻 17，而不是归站时刻 29
  const release = journal.byKind(LOCKED.RELEASE).find((e) => e.body.tote === 'f1');
  assert.equal(release.body.at, 17);
  assert.equal(release.body.reconciledAt, 29);
  // 额度释放事实列明还缺的记录
  const quota = journal.byKind('quota-release').find((e) => e.body.tote === 'w1');
  assert.ok(quota.body.needed.length > 0);
});

test('任意新标识的正常来件可以入账，未知 kind 原样留档不报错', () => {
  const { journal, topology, engine } = build();
  journal.append({ kind: 'position', at: 21,
    body: { carrier: 'c9', tote: 'brand-new-tote', row: 'outer', level: 0, entered: true, at: 21 },
    source: { type: 'device', device: 'dock-radio' } });
  journal.append({ kind: 'observation', at: 22,
    body: { tote: 'brand-new-tote', note: '现场观察单：筐底贴壁', at: 22 },
    source: { type: 'station' } });
  const report = engine.evaluateCarrier('c9', 22);
  assert.deepEqual(report.totes, ['brand-new-tote']);
  assert.equal(report.perTote.get('brand-new-tote')[0].passes, false); // 新筐无空气证据，保守暂扣
  assert.ok(topology.zoneForRow('outer') === 'fast');
});
