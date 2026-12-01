import { Store } from '../domain/store.mjs';
import { DomainError } from '../domain/errors.mjs';
import { dryRun, guarantee } from '../domain/guarantee.mjs';
import { decideSwitch, proposeSwitch, transferableArtifacts } from '../domain/switch.mjs';
import { applyBillAdjustment, reconcile } from '../domain/ledger.mjs';
import { registerReceipt } from '../domain/receipts.mjs';
import { deskOverview, licensorView, sponsorView, teamView } from '../domain/views.mjs';

/**
 * 受理台应用服务。
 * 所有写命令经此编排并在 events 留痕；演练端可用 onSnapshot 在隔离副本试算，
 * 不落任何真实承诺与账。
 */
export class DeskService {
  constructor(store) {
    this.store = store;
  }

  /** 在隔离快照上执行试算函数，真实库不变。 */
  onSnapshot(fn) {
    const trial = new DeskService(this.store.snapshot());
    return fn(trial);
  }

  /* ---------- 保障核准 ---------- */

  evaluate(projectId, request = {}) {
    return dryRun(this.store, projectId, request);
  }

  commit(projectId, request = {}) {
    return guarantee(this.store, projectId, request);
  }

  /* ---------- 换站与重新同意 ---------- */

  transferable(projectId, segmentId, toStation, window) {
    const segment = this.store.get('segments', segmentId);
    if (segment.project !== projectId) throw new DomainError('SEGMENT_PROJECT_MISMATCH', '段不属于该项目');
    return transferableArtifacts(this.store, segment, toStation, window);
  }

  switchStation(input) {
    return proposeSwitch(this.store, input);
  }

  decideSwitch(requestId, decision, context = {}) {
    return decideSwitch(this.store, requestId, decision, context);
  }

  /* ---------- 站点报文与对账 ---------- */

  /**
   * 接收一条新站报。仅追加到 station_logs（原始来件不改写）。
   * bill_adjustment 在追加后立即尝试调整既有账行；其余状态由 reconcile 汇总。
   */
  ingestReport(report) {
    if (!report?.id) throw new DomainError('BAD_REPORT', '站报缺少 id');
    this.store.insert('station_logs', { ...report });
    this.store.recordEvent('REPORT_INGESTED', { id: report.id, station: report.station, status: report.status });
    let adjustment = null;
    if (report.status === 'bill_adjustment') adjustment = applyBillAdjustment(this.store, report);
    return { ingested: report.id, adjustment };
  }

  runReconcile() {
    return reconcile(this.store);
  }

  /* ---------- 交付回执 ---------- */

  registerReceipt(input) {
    return registerReceipt(this.store, input);
  }

  /* ---------- 三方视图 ---------- */

  view(role, principal) {
    switch (role) {
      case 'team':
        return teamView(this.store, principal);
      case 'licensor':
        return licensorView(this.store, principal);
      case 'sponsor':
        return sponsorView(this.store, principal);
      case 'desk':
        return deskOverview(this.store);
      default:
        throw new DomainError('UNKNOWN_ROLE', `未知视角：${role}`);
    }
  }

  /** 审计事件流，可按项目过滤。 */
  events(projectId = null) {
    const rows = this.store.list('events');
    return projectId ? rows.filter(row => row.project === projectId || row.payload?.project === projectId) : rows;
  }
}
