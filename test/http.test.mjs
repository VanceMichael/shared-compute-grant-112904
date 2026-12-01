import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { Store } from '../src/domain/store.mjs';
import { DeskService } from '../src/service/desk.mjs';
import { listen } from '../src/http/server.mjs';
import { DrillClient } from '../src/drill/client.mjs';

const recordsUrl = new URL('../records.json', import.meta.url);

async function harness() {
  const store = await Store.fromFile(recordsUrl);
  const service = new DeskService(store);
  const server = await listen(service, store);
  const client = new DrillClient(`http://127.0.0.1:${server.address().port}`);
  return {
    store,
    service,
    client,
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

test('HTTP 全链路：试算、核准、报文、对账、回执、视图', async () => {
  const h = await harness();
  try {
    const evaluation = await h.client.evaluate('P1');
    assert.ok(evaluation.every(item => item.ok));

    const committed = await h.client.commit('P1');
    assert.ok(committed.every(item => item.ok));

    // 在途报文：受理与查不到都不产生账。
    await h.client.sendReport({
      id: 'HT1', station: 'X', site_run: '12', segment: 's3',
      status: 'submitted', day: 2, usage: null, artifact: null, charge_line: null,
    });
    await h.client.sendReport({
      id: 'HT2', station: 'X', site_run: '12', segment: 's3',
      status: 'not_found', day: 3, usage: null, artifact: null, charge_line: null,
    });
    const reconcile1 = await h.client.reconcile();
    assert.ok(reconcile1.pending.some(item => item.run.includes('s3')));
    assert.equal(reconcile1.settled.some(id => id.includes('X')), true); // 样本 R3 仍正常入账

    // 迟到完成：在途风险解除并建账；若挂在要求公开的资助上则 blocked_public。
    await h.client.sendReport({
      id: 'HT3', station: 'X', site_run: '12', segment: 's3',
      status: 'finished', day: 8, usage: 70, artifact: 'output-c', charge_line: 'XC-90', received: 8,
    });
    const reconcile2 = await h.client.reconcile();
    const allBooked = [...reconcile2.settled, ...reconcile2.blocked_public];
    assert.ok(allBooked.includes('L-X-XC-90'));
    assert.equal(reconcile2.pending.some(item => item.run.includes('12')), false);

    // 公开回执到达后，blocked_public 账行解除为 settled。
    const wasBlocked = reconcile2.blocked_public.includes('L-X-XC-90');
    if (wasBlocked) {
      await h.client.registerReceipt({
        project: 'P1', segment: 's3', artifact: 'output-c',
        audience: 'public-repository', public: true, received: 12,
      });
      const reconcile3 = await h.client.reconcile();
      assert.ok(reconcile3.settled.includes('L-X-XC-90'));
    }

    const overview = await h.client.view('desk');
    assert.ok(overview.stations.some(row => row.station === 'X' && row.realized > 0));

    const events = await h.client.events('P1');
    assert.ok(events.events.length > 0);
  } finally {
    await h.close();
  }
});

test('原始站报接口按外部原样返回，未知编号 404', async () => {
  const h = await harness();
  try {
    const raw = await h.client.rawReport('R1');
    assert.equal(raw.id, 'R1');
    await assert.rejects(() => h.client.rawReport('nope'), error => error.status === 404);
  } finally {
    await h.close();
  }
});

test('错误输入返回结构化 DomainError，不污染库', async () => {
  const h = await harness();
  try {
    const before = h.store.revision;
    await assert.rejects(
      () => h.client.registerReceipt({
        project: 'P1', segment: 's2', artifact: 'output-b',
        audience: 'public-repository', public: true, received: null,
      }),
      error => error.status === 422 && error.payload.error === 'PUBLIC_RECEIPT_WITHOUT_DATE',
    );
    assert.equal(h.store.revision, before);
  } finally {
    await h.close();
  }
});

test('演练端试算与正式库隔离：onSnapshot 不改变真实承诺', async () => {
  const h = await harness();
  try {
    const trial = h.service.onSnapshot(trialService => trialService.commit('P1'));
    assert.ok(trial.every(item => item.ok));
    assert.equal(h.store.list('commitments').length, 0);
  } finally {
    await h.close();
  }
});
