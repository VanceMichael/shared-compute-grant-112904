import { createServer } from 'node:http';
import { DomainError } from '../domain/errors.mjs';

/**
 * 受理台 HTTP 接口。计算行为不在本服务内发生，全部由本地演练端
 * 经命令接口驱动；本服务只做核准、承诺、对账与视图。
 *
 * 路由：
 *   GET  /healthz
 *   POST /projects/:id/evaluate            试算可保障路径（不落库）
 *   POST /projects/:id/commitments         正式核准落承诺
 *   POST /segments/:id/switch              提议/执行换站
 *   POST /switch-requests/:id/decision     重新同意决定
 *   GET  /segments/:id/transferable?station=&from=&to=
 *   POST /reports                          接收站点新报文
 *   POST /reconcile                        全量对账
 *   POST /receipts                         登记交付/公开回执
 *   GET  /views/:role/:principal           三方视角（desk 无 principal）
 *   GET  /events?project=
 *   GET  /reports/raw/:id                  原始站报（兼容既有 reports.mjs 口径）
 */
export function createDeskServer(service, store) {
  return createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    try {
      if (request.method === 'GET' && url.pathname === '/healthz') {
        return send(response, 200, { ok: true, revision: store.revision });
      }

      let match = url.pathname.match(/^\/projects\/([^/]+)\/evaluate$/);
      if (request.method === 'POST' && match) {
        const body = await readJson(request);
        return send(response, 200, service.evaluate(match[1], body));
      }

      match = url.pathname.match(/^\/projects\/([^/]+)\/commitments$/);
      if (request.method === 'POST' && match) {
        const body = await readJson(request);
        return send(response, 201, service.commit(match[1], body));
      }

      match = url.pathname.match(/^\/segments\/([^/]+)\/switch$/);
      if (request.method === 'POST' && match) {
        const body = await readJson(request);
        return send(response, 200, service.switchStation({ ...body, project: body.project, segment: match[1] }));
      }

      match = url.pathname.match(/^\/switch-requests\/([^/]+)\/decision$/);
      if (request.method === 'POST' && match) {
        const body = await readJson(request);
        return send(response, 200, service.decideSwitch(match[1], body.decision, { as_of: body.as_of ?? null }));
      }

      match = url.pathname.match(/^\/segments\/([^/]+)\/transferable$/);
      if (request.method === 'GET' && match) {
        const projectId = url.searchParams.get('project');
        const station = url.searchParams.get('station');
        const windowParam = url.searchParams.get('window');
        if (!projectId || !station || !windowParam) {
          throw new DomainError('BAD_QUERY', '需要 project、station、window=lo,hi 查询参数');
        }
        const window = windowParam.split(',').map(Number);
        return send(response, 200, {
          segment: match[1],
          artifacts: service.transferable(projectId, match[1], station, window),
        });
      }

      if (request.method === 'POST' && url.pathname === '/reports') {
        const body = await readJson(request);
        return send(response, 201, service.ingestReport(body));
      }

      if (request.method === 'POST' && url.pathname === '/reconcile') {
        const body = await readJson(request).catch(() => ({}));
        void body;
        return send(response, 200, service.runReconcile());
      }

      if (request.method === 'POST' && url.pathname === '/receipts') {
        const body = await readJson(request);
        return send(response, 201, service.registerReceipt(body));
      }

      match = url.pathname.match(/^\/views\/([^/]+)(?:\/([^/]+))?$/);
      if (request.method === 'GET' && match) {
        const [, role, principal] = match;
        if (role === 'desk') return send(response, 200, service.view('desk'));
        if (!principal) throw new DomainError('BAD_QUERY', `视角 ${role} 需要主体标识`);
        return send(response, 200, service.view(role, principal));
      }

      if (request.method === 'GET' && url.pathname === '/events') {
        return send(response, 200, { events: service.events(url.searchParams.get('project')) });
      }

      match = url.pathname.match(/^\/reports\/raw\/([^/]+)$/);
      if (request.method === 'GET' && match) {
        const row = store.find('station_logs', item => item.id === match[1]);
        if (!row) return send(response, 404, { error: 'NOT_FOUND', id: match[1] });
        return send(response, 200, row);
      }

      return send(response, 404, { error: 'NOT_FOUND', path: url.pathname });
    } catch (error) {
      if (error instanceof DomainError) {
        const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'GUARANTEE_NOT_FEASIBLE' ? 409 : 422;
        return send(response, status, { error: error.code, message: error.message, details: error.details });
      }
      return send(response, 500, { error: 'INTERNAL', message: error.message });
    }
  });
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new DomainError('BAD_JSON', '请求体不是合法 JSON'));
      }
    });
    request.on('error', reject);
  });
}

function send(response, status, payload) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload, null, 2));
}

export function listen(service, store, port = 0, host = '127.0.0.1') {
  const server = createDeskServer(service, store);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
