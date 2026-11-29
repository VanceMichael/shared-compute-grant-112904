import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRecords } from './inspect.mjs';

const all = await loadRecords();

test('来件各自有可复查的原始记录编号', () => {
  for (const [kind, rows] of Object.entries(all)) {
    assert.ok(Array.isArray(rows) && rows.length > 0, kind);
    assert.equal(new Set(rows.map(row => row.id)).size, rows.length, kind);
    for (const row of rows) assert.ok(typeof row.id === 'string' && row.id, kind);
  }
});

const references = [["segments", "project", "projects"], ["station_logs", "station", "stations"], ["station_logs", "segment", "segments"], ["licenses", "replaces", "licenses"], ["bookings", "grant", "grants"], ["bookings", "segment", "segments"], ["deliveries", "segment", "segments"], ["grant_notices", "grant", "grants"], ["station_logs", "replaces", "station_logs"]];
for (const [source, field, target] of references) {
  test(`${source}.${field} 的标识在 ${target} 中有来源`, () => {
    const ids = new Set(all[target].map(row => row.id));
    const linked = all[source].map(row => row[field]).filter(id => id !== null && id !== undefined);
    assert.ok(linked.length > 0);
    for (const id of linked) assert.ok(ids.has(id), `${source}.${field}：${id}`);
  });
}

import { once } from 'node:events';
import { listenForReports } from './reports.mjs';

test('本地回报接口按外部原样交付报文', async () => {
  const server = await listenForReports();
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const expected = all.station_logs.at(-1);
    const response = await fetch(`${origin}/reports/${expected.id}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), expected);
    assert.equal((await fetch(`${origin}/reports/not-present`)).status, 404);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

test('合成来件含可以交叉核对的原始事实', () => {
  const pending = all.station_logs.find(item => item.status === 'not_found');
  const finished = all.station_logs.find(item => item.station === pending.station && item.site_run === pending.site_run && item.status === 'finished');
  assert.ok(finished.received > pending.day);
  assert.ok(all.station_logs.some(item => item.station !== pending.station && item.site_run === pending.site_run));
  assert.ok(all.deliveries.some(item => item.public && item.received === null));
  const updated = all.licenses.find(item => item.replaces);
  assert.equal(updated.artifact, finished.artifact);
});
