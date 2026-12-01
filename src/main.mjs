import { pathToFileURL } from 'node:url';
import { Store } from './domain/store.mjs';
import { DeskService } from './service/desk.mjs';
import { listen } from './http/server.mjs';

/** 受理台服务入口：从合成记录装载事实库并监听。 */
export async function buildService(recordsUrl = new URL('../records.json', import.meta.url)) {
  const store = await Store.fromFile(recordsUrl);
  return new DeskService(store);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const service = await buildService();
  const port = Number(process.env.PORT ?? 8080);
  const server = await listen(service, service.store, port);
  console.log(`联合作业受理台监听 http://127.0.0.1:${server.address().port}`);
}
