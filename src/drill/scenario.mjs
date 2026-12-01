import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { buildService } from '../main.mjs';
import { listen } from '../http/server.mjs';
import { DrillClient } from './client.mjs';

/**
 * 本地演练脚本：在隔离内存库上完整走一遍
 * 核准 → 站报（受理/查不到/迟到完成/调整/重复）→ 换站 → 撤销 → 公开回执 → 对账，
 * 打印每步关键结论。可重复运行，不污染 records.json。
 */
async function main() {
  const service = await buildService();
  const server = await listen(service, service.store, Number(process.env.PORT ?? 8090));
  const client = new DrillClient(`http://127.0.0.1:${server.address().port}`);
  const log = (title, value) => console.log(`\n=== ${title} ===\n${JSON.stringify(value, null, 2)}`);

  try {
    log('P1 试算（不落库）', await client.evaluate('P1'));
    log('P1 正式核准', await client.commit('P1'));
    log('P2 试算', await client.evaluate('P2'));
    log('P2 正式核准', await client.commit('P2'));

    // 演练新增报文：在分配所在站 X 对 s3 先受理、再查不到，最后迟到完成。
    await client.sendReport({
      id: 'DR1', station: 'X', site_run: '11', segment: 's3',
      status: 'submitted', day: 3, usage: null, artifact: null, charge_line: null,
    });
    await client.sendReport({
      id: 'DR2', station: 'X', site_run: '11', segment: 's3',
      status: 'not_found', day: 4, usage: null, artifact: null, charge_line: null,
    });
    log('对账（在途不应被释放或记为已使用）', await client.reconcile());

    await client.sendReport({
      id: 'DR3', station: 'X', site_run: '11', segment: 's3',
      status: 'finished', day: 9, usage: 80, artifact: 'output-c', charge_line: 'XC-9', received: 9,
    });
    log('对账（迟到完成入账；挂在要求公开的 F-A 上，缺公开回执则 blocked_public）', await client.reconcile());

    // 换站：s2 由 Y 换到 Z，检查可流转成果与重新同意。
    log('s2 换到 Z 的可流转成果', await client.transferable('P1', 's2', 'Z', [6, 11]));
    log('s2 换站请求（许可收窄后须重新同意）', await client.switchStation('s2', { project: 'P1', to_station: 'Z', window: [6, 11], as_of: 6 }));

    // 数据出让方补入覆盖 Z 站的许可后，重新同意才生效；旧站在途风险保持占额。
    service.store.insert('licenses', {
      id: 'LI-DRILL', artifact: 'output-a', owner: 'licensor-a',
      purposes: ['compute', 'public'], sites: ['Z'], days: [6, 12], issued: 7,
    });
    log('补许可后重新同意', await client.decideSwitch('SW-s2-Z', 'approved', 7));

    // 资助 F-A 撤销后，已发生消费仍按原责任挂账；公开回执到达后解除 blocked_public。
    log('登记内部交付（不应核销公开条件）', await client.registerReceipt({
      project: 'P1', segment: 's2', artifact: 'output-b', audience: 'lab-a', public: false, received: 7,
    }));
    log('登记实际公开回执', await client.registerReceipt({
      project: 'P1', segment: 's2', artifact: 'output-b', audience: 'public-repository', public: true, received: 10,
    }));
    log('最终对账', await client.reconcile());

    log('资助人 sponsor-a 视图', await client.view('sponsor', 'sponsor-a'));
    log('课题组 lab-a 待办视图', (await client.view('team', 'lab-a')).follow_ups);
    log('数据出让方 licensor-a 视图', await client.view('licensor', 'licensor-a'));
    log('受理台总览', await client.view('desk'));
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
