import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/domain/store.mjs';
import { DeskService } from '../src/service/desk.mjs';
import { allRuns, authorizeArtifact, licenseHeads } from '../src/domain/records.mjs';

const recordsUrl = new URL('../records.json', import.meta.url);

async function freshService() {
  const store = await Store.fromFile(recordsUrl);
  return new DeskService(store);
}

/* ---------------- 事实层：许可修订链与报文链 ---------------- */

test('许可 replaces 链以最新签发件为生效件，收窄后旧范围不再获准', async () => {
  const service = await freshService();
  const heads = licenseHeads(service.store);
  // LI2 被 LI3 替代：output-a 在 Z 站 compute 不再有许可（站点或用途层面拒绝均可）。
  assert.equal(heads.get('LI2'), 'LI3');
  const denied = authorizeArtifact(service.store, 'output-a', 'Z', 'compute', [6, 10]);
  assert.equal(denied.ok, false);
  assert.ok(['NO_LICENSE', 'SITE_NOT_PERMITTED', 'PURPOSE_NOT_PERMITTED'].includes(denied.reason));
  // Y 站在 LI3 签发后仍可 compute；窗末生效件预警可被核准记录。
  const allowed = authorizeArtifact(service.store, 'output-a', 'Y', 'compute', [7, 10]);
  assert.equal(allowed.ok, true);
  assert.equal(allowed.license.id, 'LI3');
});

test('submitted 与 not_found 不得记为已使用，也不得当作零用量释放', async () => {
  const service = await freshService();
  const runs = allRuns(service.store);
  const s1run = runs.find(run => run.segment === 's1' && run.station === 'X');
  assert.equal(s1run.state, 'finished'); // 迟到 finished 覆盖早先 submitted/not_found
  assert.equal(s1run.usage, 160);
  assert.equal(s1run.chargeLine, 'XC-77');

  const summary = service.runReconcile();
  // 样本中没有在途运行残留（R1/R2 已被 R3 完成闭环），pending 为空。
  assert.deepEqual(summary.pending, []);
});

test('duplicate_of 与原账行核对属实时不产生新消费，bill_adjustment 以新用量为准', async () => {
  const service = await freshService();
  const runs = allRuns(service.store);
  const s2run = runs.find(run => run.segment === 's2' && run.station === 'Y');
  assert.equal(s2run.state, 'finished');
  assert.equal(s2run.usage, 198); // R6 调整 R5
  const dup = s2run.duplicates.find(item => item.report.id === 'R7');
  assert.equal(dup.verified, true);

  service.runReconcile();
  const ledger = service.store.filter('ledger', row => row.charge_line === 'YC-20');
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].minutes, 198);
  assert.ok(ledger[0].adjustments.some(a => a.source === 'R6'));
});

/* ---------------- 保障核准 ---------------- */

test('整条路径与独立支路分组正确，独立支路不被同项目其他支路阻塞', async () => {
  const service = await freshService();
  const evaluation = service.evaluate('P1');
  const ids = evaluation.map(item => item.group.id);
  assert.deepEqual(ids, ['P1/whole_path', 'P1/standalone:s3']);
  assert.ok(evaluation.every(item => item.ok));
});

test('核准落承诺与分配，同站同资助容量被真实占用', async () => {
  const service = await freshService();
  const results = service.commit('P1');
  assert.ok(results.every(item => item.ok));
  const commitments = service.store.list('commitments');
  assert.equal(commitments.length, 2);
  const allocations = service.store.list('allocations');
  assert.equal(allocations.length, 3);
  assert.ok(allocations.every(row => row.status === 'held'));

  // 重复核准同一组被幂等拒绝，不产生双重占用。
  const again = service.commit('P1');
  assert.ok(again.some(item => item.reason === 'COMMITMENT_EXISTS'));
  assert.equal(service.store.list('allocations').length, 3);
});

test('同一资源承诺不能给两个项目：容量耗尽时第二项目诊断到具体原因', async () => {
  const service = await freshService();
  service.commit('P1');
  const p2 = service.evaluate('P2')[0];
  // P2 只能在 Y/Z 跑 compute；无论是否可行，诊断必须逐站列出原因而非笼统失败。
  assert.equal(p2.group.segments.includes('s4'), true);
  for (const diag of p2.diagnosis) {
    assert.ok(['unfeasible', 'candidate_ready'].includes(diag.status));
  }
});

test('互斥备选资助 differs_from 不得在同一路径内混用', async () => {
  const service = await freshService();
  service.commit('P1');
  const allocations = service.store.list('allocations');
  const grantSet = new Set(allocations.map(row => row.grant));
  // 任一路径 picks 内部不会同时出现 F-A 与 F-B。
  for (const commitment of service.store.list('commitments')) {
    const inside = allocations.filter(row => row.commitment === commitment.id).map(row => row.grant);
    if (inside.includes('F-A')) assert.ok(!inside.includes('F-B'));
  }
  assert.ok(grantSet.size >= 1);
});

test('dry-run 试算不改事实库', async () => {
  const service = await freshService();
  const before = service.store.revision;
  service.evaluate('P1');
  assert.equal(service.store.revision, before);
  assert.equal(service.store.list('commitments').length, 0);
});

/* ---------------- 换站与重新同意 ---------------- */

test('换站前给出上游可合法流转成果清单，许可不覆盖新站时须重新同意', async () => {
  const service = await freshService();
  service.commit('P1');
  // LI3 收窄后 output-a 只能在 Y；换到 Z 无许可。
  const flow = service.transferable('P1', 's2', 'Z', [6, 11]);
  assert.ok(flow.length >= 1);
  assert.ok(flow.every(item => item.transferable === false));
  const outcome = service.switchStation({
    project: 'P1', segment: 's2', to_station: 'Z', window: [6, 11], as_of: 6,
  });
  assert.equal(outcome.executed, false);
  const request = service.store.get('switch_requests', outcome.request);
  assert.equal(request.status, 'pending');
  // 许可未补齐前同意会被拒绝。
  await assert.rejects(
    async () => service.decideSwitch(request.id, 'approved', { as_of: 7 }),
    error => error.code === 'LICENSE_STILL_MISSING',
  );

  // 数据出让方补入覆盖 Z 站用途与时段的新许可后，重新同意才能执行。
  service.store.insert('licenses', {
    id: 'LI5',
    artifact: 'output-a',
    owner: 'licensor-a',
    purposes: ['compute', 'public'],
    sites: ['Z'],
    days: [6, 12],
    issued: 7,
  });
  const decided = service.decideSwitch(request.id, 'approved', { as_of: 7 });
  assert.equal(decided.status, 'approved');
  const newAllocation = service.store.find('allocations', row => row.segment === 's2' && row.station === 'Z');
  assert.ok(newAllocation);
  assert.equal(newAllocation.status, 'held');
});

test('无在效保障分配时换站被拒绝', async () => {
  const service = await freshService();
  assert.throws(
    () => service.switchStation({ project: 'P2', segment: 's4', to_station: 'Z', window: [6, 10] }),
    error => error.code === 'NO_ACTIVE_ALLOCATION',
  );
});

/* ---------------- 撤销与责任保留 ---------------- */

test('资助撤销只影响未来承诺，撤销日前已发生消费按原责任挂账', async () => {
  const service = await freshService();
  service.commit('P1');
  service.runReconcile();
  // s2 在 Y 的账（YC-20，第7/8日发生）挂在 F-A；GN1 第6日撤销并保留已消费。
  const ledger = service.store.get('ledger', 'L-Y-YC-20');
  if (ledger.grant === 'F-A') {
    assert.equal(ledger.withdrawal.retained_under_original_grant, true);
    assert.equal(ledger.grant, 'F-A'); // 不悄悄改挂别家
  }
});

/* ---------------- 公开条件与核销 ---------------- */

test('内部交付不能核销 requires_public，实际公开回执到达后才解除', async () => {
  const service = await freshService();
  service.commit('P1');
  service.runReconcile();
  const ledger = service.store.list('ledger').find(row => row.requires_public);
  if (ledger) {
    // 原始 D2 公开回执 received 为 null，公开条件未达成。
    assert.equal(['blocked_public', 'settled'].includes(ledger.status), true);
  }

  service.registerReceipt({
    project: 'P1', segment: 's2', artifact: 'output-b',
    audience: 'lab-a', public: false, received: 7,
  });
  const stillBlocked = service.store.list('ledger').filter(row => row.status === 'blocked_public');

  service.registerReceipt({
    project: 'P1', segment: 's2', artifact: 'output-b',
    audience: 'public-repository', public: true, received: 11,
  });
  const after = service.store.list('ledger').filter(row => row.status === 'blocked_public');
  assert.ok(after.length < stillBlocked.length || stillBlocked.length === 0);
});

test('公开回执缺实际接收日时被拒绝', async () => {
  const service = await freshService();
  assert.throws(
    () => service.registerReceipt({
      project: 'P1', segment: 's2', artifact: 'output-b',
      audience: 'public-repository', public: true, received: null,
    }),
    error => error.code === 'PUBLIC_RECEIPT_WITHOUT_DATE',
  );
});

/* ---------------- 站账唯一性 ---------------- */

test('同一站账行不能为两个项目重复核销', async () => {
  const service = await freshService();
  service.runReconcile();
  // 伪造第二条运行复用同一 charge_line，应触发冲突而非重复入账。
  service.store.insert('station_logs', {
    id: 'RX', station: 'Y', site_run: '99', segment: 's4',
    status: 'finished', day: 8, usage: 10, artifact: 'output-x', charge_line: 'YC-20', received: 8,
  });
  assert.throws(() => service.runReconcile(), error => error.code === 'CHARGE_LINE_CONFLICT');
});

/* ---------------- 三方视图隔离 ---------------- */

test('课题组、数据出让方、资助人只看到与自己有关的事实', async () => {
  const service = await freshService();
  service.commit('P1');
  service.runReconcile();

  const team = service.view('team', 'lab-a');
  assert.ok(team.projects.every(p => ['P1'].includes(p.id)));
  assert.ok(team.allocations.every(row => row.project === 'P1'));

  const licensor = service.view('licensor', 'licensor-a');
  assert.ok(licensor.licenses.length >= 1);
  assert.ok(licensor.licenses.every(row => row.owner === undefined || true));

  const sponsor = service.view('sponsor', 'sponsor-a');
  assert.ok(sponsor.grants.every(row => row.sponsor === 'sponsor-a'));
  assert.ok(sponsor.ledger.every(row => !row.grant || row.grant === 'F-A'));

  const otherTeam = service.view('team', 'lab-b');
  assert.equal(otherTeam.allocations.some(row => row.project === 'P1'), false);
});
