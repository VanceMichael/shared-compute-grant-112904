/**
 * 本地演练端客户端。
 *
 * 计算行为由本地演练端提供：它模拟站点提交、查不到、迟到完成/失败、
 * 账单调整等报文，并通过受理台命令接口驱动核准与对账。
 * 客户端只发 HTTP，不含任何领域判定，保证服务侧口径唯一。
 */
export class DrillClient {
  constructor(origin) {
    this.origin = origin.replace(/\/$/, '');
  }

  async #request(method, path, body) {
    const response = await fetch(`${this.origin}${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(`${method} ${path} -> ${response.status}: ${payload.message ?? response.statusText}`);
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return payload;
  }

  evaluate(projectId, body = {}) {
    return this.#request('POST', `/projects/${projectId}/evaluate`, body);
  }

  commit(projectId, body = {}) {
    return this.#request('POST', `/projects/${projectId}/commitments`, body);
  }

  switchStation(segmentId, body) {
    return this.#request('POST', `/segments/${segmentId}/switch`, body);
  }

  decideSwitch(requestId, decision, as_of = null) {
    return this.#request('POST', `/switch-requests/${requestId}/decision`, { decision, as_of });
  }

  transferable(projectId, segmentId, station, window) {
    const query = new URLSearchParams({ project: projectId, station, window: window.join(',') });
    return this.#request('GET', `/segments/${segmentId}/transferable?${query}`);
  }

  sendReport(report) {
    return this.#request('POST', '/reports', report);
  }

  reconcile() {
    return this.#request('POST', '/reconcile', {});
  }

  registerReceipt(receipt) {
    return this.#request('POST', '/receipts', receipt);
  }

  view(role, principal) {
    const path = role === 'desk' ? '/views/desk' : `/views/${role}/${encodeURIComponent(principal)}`;
    return this.#request('GET', path);
  }

  events(project = null) {
    const query = project ? `?project=${encodeURIComponent(project)}` : '';
    return this.#request('GET', `/events${query}`);
  }

  rawReport(id) {
    return this.#request('GET', `/reports/raw/${id}`);
  }
}
