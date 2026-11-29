import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadRecords } from './inspect.mjs';

export async function listenForReports(port = 0) {
  const { station_logs: rows } = await loadRecords();
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const id = url.pathname.match(/^\/reports\/([^/]+)$/)?.[1];
    const row = id && rows.find(item => item.id === id);
    if (request.method !== 'GET' || !row) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {'content-type': 'application/json; charset=utf-8'});
    response.end(JSON.stringify(row));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const server = await listenForReports(Number(process.env.PORT ?? 8081));
  console.log(`回报样本监听 127.0.0.1:${server.address().port}`);
}
