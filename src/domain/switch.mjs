import { DomainError } from './errors.mjs';
import { covers } from './time.mjs';
import { allRuns, authorizeArtifact } from './records.mjs';
import { grantOpenAt } from './records.mjs';
import { grantRemaining, stationRemaining } from './capacity.mjs';
import { segmentArtifact } from './guarantee.mjs';

/**
 * 换站与重新同意。
 *
 * 规则：
 * - 项目 allow_switch 且新站设备、数据许可、资助条件全部相符时，换站可直接执行；
 * - 否则进入 switch_requests 等待数据出让方重新同意，旧分配不释放、不记账；
 * - 旧站已有在途尝试（submitted/not_found）时，旧分配转 at_risk，
 *   明确责任人和占额状态，等旧站迟到的完成/失败回执再处理；
 * - 换站前必须能说明上一站哪些已归档成果可以合法流转到新站。
 */

export function transferableArtifacts(store, segment, toStationId, window) {
  /**
   * 上游段已完成运行产生的归档件，凡有许可覆盖新站用途与窗口的，
   * 即为可合法流转件；许可不覆盖的件列出阻断原因，供补用途许可。
   */
  const result = [];
  if (!segment.input_from) return result;
  const upstream = store.get('segments', segment.input_from);
  for (const run of allRuns(store).filter(item => item.segment === upstream.id && item.state === 'finished')) {
    const decision = authorizeArtifact(store, run.artifact, toStationId, segment.purpose, window);
    result.push({
      artifact: run.artifact,
      from_station: run.station,
      run: run.key,
      transferable: decision.ok,
      license: decision.ok ? { id: decision.license.id, head: decision.head } : null,
      block: decision.ok ? null : { reason: decision.reason },
    });
  }
  return result;
}

function oldRunState(store, segment, fromStation) {
  return allRuns(store).find(run => run.segment === segment.id && run.station === fromStation);
}

/**
 * 提议换站。返回可直接执行的方案或待同意请求编号。
 * @returns {{executed:boolean, request?:string, ...}}
 */
export function proposeSwitch(store, input) {
  const { project: projectId, segment: segmentId, to_station, window, as_of = null } = input;
  const project = store.get('projects', projectId);
  const segment = store.get('segments', segmentId);
  if (segment.project !== projectId) throw new DomainError('SEGMENT_PROJECT_MISMATCH', '段不属于该项目');
  if (!segment.sites.includes(to_station)) {
    throw new DomainError('STATION_NOT_CANDIDATE', `段 ${segmentId} 未声明可用站 ${to_station}`);
  }
  const station = store.get('stations', to_station);
  if (!station.capabilities.includes(segment.purpose)) {
    throw new DomainError('STATION_CAPABILITY', `站 ${to_station} 不具备 ${segment.purpose} 能力`);
  }
  if (!covers(station.window, window)) {
    throw new DomainError('STATION_WINDOW', '换站窗口超出站点开放窗口');
  }

  const allocation = store.find('allocations', row => row.segment === segmentId && row.status !== 'released');
  if (!allocation) throw new DomainError('NO_ACTIVE_ALLOCATION', `段 ${segmentId} 没有在效保障分配`);
  const fromStation = allocation.station;
  if (fromStation === to_station) throw new DomainError('SAME_STATION', '新旧站相同，无须换站');

  const licenseDecision = authorizeArtifact(
    store,
    segmentArtifact(store, segment).artifact,
    to_station,
    segment.purpose,
    window,
  );
  const flow = transferableArtifacts(store, segment, to_station, window);

  const requestId = `SW-${segmentId}-${to_station}`;
  if (store.list('switch_requests').some(row => row.id === requestId && row.status === 'pending')) {
    throw new DomainError('SWITCH_PENDING', `换站请求待决：${requestId}`);
  }

  const grant = store.get('grants', allocation.grant);
  const grantOk =
    grant.eligible.includes(to_station) &&
    grantOpenAt(store, grant.id, window[0]).open &&
    grantRemaining(store, grant) >= segment.quantity;
  const stationOk = stationRemaining(store, station) >= segment.quantity;
  const autoApprovable = project.allow_switch && licenseDecision.ok && grantOk && stationOk;

  store.insert('switch_requests', {
    id: requestId,
    project: projectId,
    segment: segmentId,
    from_station: fromStation,
    to_station,
    window,
    status: autoApprovable ? 'approved' : 'pending',
    license_check: licenseDecision.ok ? { head: licenseDecision.head } : { reason: licenseDecision.reason },
    grant_ok: grantOk,
    station_ok: stationOk,
    transferable: flow,
    created_day: as_of,
    decided_day: autoApprovable ? as_of : null,
  });

  if (!autoApprovable) {
    // 旧站若已有在途尝试，占额转风险态并写明责任人；没有在途尝试则保留 held。
    const run = oldRunState(store, segment, fromStation);
    if (run?.pending) {
      allocation.status = 'at_risk';
      allocation.risk = {
        reason: `旧站 ${fromStation} 报 ${run.state}，用量未证实，等待迟到回执`,
        responsible: project.team,
        sponsor: allocation.sponsor,
      };
      store.recordEvent('ALLOCATION_AT_RISK', { allocation: allocation.id, run: run.key });
    }
    store.recordEvent('SWITCH_AWAITING_CONSENT', { request: requestId, project: projectId, segment: segmentId });
    return { executed: false, request: requestId, reason: licenseDecision.ok ? 'GRANT_OR_CAPACITY' : 'LICENSE_RECONSENT_REQUIRED' };
  }

  executeSwitch(store, requestId, { as_of });
  return { executed: true, request: requestId };
}

/** 数据出让方/受理台对待决换站请求作出决定；同意时须已补入覆盖新站的许可。 */
export function decideSwitch(store, requestId, decision, { as_of = null } = {}) {
  const request = store.get('switch_requests', requestId);
  if (request.status !== 'pending') throw new DomainError('SWITCH_DECIDED', `请求已决：${requestId}`);
  if (decision === 'rejected') {
    request.status = 'rejected';
    request.decided_day = as_of;
    store.recordEvent('SWITCH_REJECTED', { request: requestId });
    return request;
  }
  const segment = store.get('segments', segmentIdOf(request));
  const recheck = authorizeArtifact(
    store,
    segmentArtifact(store, segment).artifact,
    request.to_station,
    segment.purpose,
    request.window,
  );
  if (!recheck.ok) {
    throw new DomainError('LICENSE_STILL_MISSING', '重新同意前须补入覆盖新站用途与时段的许可', recheck);
  }
  request.status = 'approved';
  request.decided_day = as_of;
  request.license_check = { head: recheck.head };
  executeSwitch(store, requestId, { as_of });
  return request;
}

function segmentIdOf(request) {
  return request.segment;
}

function executeSwitch(store, requestId, { as_of }) {
  const request = store.get('switch_requests', requestId);
  const segment = store.get('segments', request.segment);
  const oldAllocation = store.find(
    'allocations',
    row => row.segment === segment.id && row.station === request.from_station && row.status !== 'released',
  );
  const run = oldRunState(store, segment, request.from_station);

  if (run?.pending) {
    // 在途未证实：旧分配维持 at_risk 占额，等迟到回执，绝不静默释放。
    oldAllocation.status = 'at_risk';
    oldAllocation.risk = {
      reason: `换站后旧站 ${request.from_station} 仍有 ${run.state} 尝试`,
      responsible: store.get('projects', request.project).team,
      sponsor: oldAllocation.sponsor,
    };
  } else if (run?.state === 'finished') {
    // 旧站真完成：消费走站账核销，旧分配让位（ledger 模块负责建账）。
    oldAllocation.status = 'consumed_pending_ledger';
  } else {
    oldAllocation.status = 'released';
    oldAllocation.released = { day: as_of, reason: `换站至 ${request.to_station}` };
  }

  const grant = store.get('grants', oldAllocation.grant);
  const newId = `A-${segment.id}-${request.to_station}`;
  store.insert('allocations', {
    id: newId,
    commitment: oldAllocation.commitment,
    project: request.project,
    segment: segment.id,
    station: request.to_station,
    grant: grant.id,
    sponsor: grant.sponsor,
    minutes: segment.quantity,
    window: request.window,
    license_head: request.license_check.head,
    requires_public: grant.requires_public,
    status: 'held',
    replaces_allocation: oldAllocation.id,
  });
  store.recordEvent('SWITCH_EXECUTED', {
    request: requestId,
    segment: segment.id,
    from: request.from_station,
    to: request.to_station,
    old_allocation: oldAllocation.id,
    new_allocation: newId,
  });
}
