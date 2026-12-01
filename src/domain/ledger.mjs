import { DomainError } from './errors.mjs';
import { allRuns } from './records.mjs';
import { withdrawalNotice } from './records.mjs';

/**
 * 站账核销。
 *
 * 铁律：
 * 1. 一条真实站账行（station + charge_line 全局唯一）最多核销一次，
 *    不能同一份站账为两家同时核销；duplicate_of 经核对属实不产生新账。
 * 2. submitted/not_found 不记账、不释放：用量既不能写成已使用，
 *    也不能当作可重新使用的额度。
 * 3. bill_adjustment 沿 replaces 找原账行，只做行内调整并留痕。
 * 4. 资助撤销只处理它可撤的未来承诺；撤销日前已获准且已发生、
 *    又不允许抵消的算时，仍按原资助责任挂账。
 * 5. requires_public 的资助，以实际公开回执为核销前提；内部交付不算。
 */

function findLedgerByChargeLine(store, station, chargeLine) {
  return store.find('ledger', row => row.station === station && row.charge_line === chargeLine);
}

/** 为一条完成态站运行找对应在效分配（同段同站，未释放）。 */
function matchAllocation(store, run) {
  return store
    .filter('allocations', row => row.segment === run.segment && row.station === run.station)
    .filter(row => row.status === 'held' || row.status === 'at_risk' || row.status === 'consumed_pending_ledger')
    .sort((a, b) => a.id.localeCompare(b.id))[0] ?? null;
}

function publicReceiptExists(store, projectId, segmentId, artifact) {
  const receipts = store.list('delivery_receipts');
  return receipts.some(
    row =>
      row.project === projectId &&
      row.segment === segmentId &&
      row.artifact === artifact &&
      row.public === true &&
      row.received !== null,
  );
}

/** 处理单条完成态运行，返回新建或更新的账行；不该建账时返回 null。 */
function settleRun(store, run) {
  if (!run.chargeLine) {
    throw new DomainError('FINISHED_WITHOUT_CHARGE_LINE', `运行 ${run.key} 完成但缺站账行号，无法核销`);
  }

  const existing = findLedgerByChargeLine(store, run.station, run.chargeLine);
  if (existing && existing.run !== run.key) {
    throw new DomainError(
      'CHARGE_LINE_CONFLICT',
      `站账行 ${run.station}/${run.chargeLine} 已核销给运行 ${existing.run}，不得重复核销`,
      { charge_line: run.chargeLine, existing_run: existing.run, new_run: run.key },
    );
  }

  const segment = store.get('segments', run.segment);
  const project = store.get('projects', segment.project);
  const allocation = matchAllocation(store, run);
  const grantId = allocation?.grant ?? null;
  const sponsor = allocation?.sponsor ?? null;

  // 撤销口径：若挂账资助已撤销，判定该消费是否属于撤销前保留责任。
  let withdrawal = null;
  if (grantId) {
    const notice = withdrawalNotice(store, grantId);
    if (notice) {
      const retained = notice.retains_consumed && run.finishedDay !== null && run.finishedDay < notice.day;
      withdrawal = { notice: notice.id, retained_under_original_grant: retained };
    }
  }

  const requiresPublic = allocation?.requires_public
    ?? (grantId ? store.get('grants', grantId)?.requires_public : false)
    ?? false;
  const isPublic = publicReceiptExists(store, project.id, segment.id, run.artifact);
  let status;
  if (!grantId) status = 'contested'; // 无在效资助可挂：保留消费风险，不释放
  else if (requiresPublic && !isPublic) status = 'blocked_public';
  else status = 'settled';

  if (existing) {
    // 同一运行的重复入账（迟到完成报）只做幂等校验，不新建。
    if (existing.minutes === run.usage) return existing;
    existing.adjustments.push({ day: run.finishedDay, minutes: run.usage, source: run.effectiveFinish.id });
    existing.minutes = run.usage;
    existing.updated_by = run.effectiveFinish.id;
    store.recordEvent('LEDGER_ADJUSTED', { ledger: existing.id, minutes: run.usage });
    return existing;
  }

  const ledgerId = `L-${run.station}-${run.chargeLine}`;
  // 若建账时最新事实已是账单调整件，把它对原完成报的修订留痕在案。
  const initialAdjustments =
    run.effectiveFinish.status === 'bill_adjustment'
      ? [{
          day: run.effectiveFinish.day,
          minutes: run.effectiveFinish.usage,
          source: run.effectiveFinish.id,
          replaces: run.effectiveFinish.replaces,
        }]
      : [];
  const row = {
    id: ledgerId,
    run: run.key,
    project: project.id,
    segment: segment.id,
    station: run.station,
    charge_line: run.chargeLine,
    minutes: run.usage,
    artifact: run.artifact,
    day: run.finishedDay,
    grant: grantId,
    sponsor,
    allocation: allocation?.id ?? null,
    status,
    requires_public: requiresPublic,
    public_receipt: isPublic,
    withdrawal,
    source_report: run.effectiveFinish.id,
    adjustments: initialAdjustments,
  };
  store.insert('ledger', row);

  if (allocation) {
    allocation.status = 'consumed';
    allocation.ledger = ledgerId;
    allocation.consumed_minutes = run.usage;
    if (run.usage > allocation.minutes) {
      allocation.over_minutes = run.usage - allocation.minutes;
    }
  }
  store.recordEvent('LEDGER_CREATED', {
    ledger: ledgerId,
    run: run.key,
    grant: grantId,
    status,
  });
  return row;
}

/**
 * 应用一条账单调整报（status=bill_adjustment，带 replaces）。
 * 目标账行可能已建也可能因处理顺序尚未建；已建则行内调整。
 */
export function applyBillAdjustment(store, report) {
  const run = allRuns(store).find(item => item.key === `${report.station}|${report.site_run}|${report.segment}`);
  if (!run || run.state !== 'finished') {
    return { applied: false, reason: 'RUN_NOT_FINISHED', report: report.id };
  }
  const ledger = findLedgerByChargeLine(store, report.station, report.charge_line);
  if (!ledger) {
    const created = settleRun(store, run);
    return { applied: true, ledger: created.id, via: 'settle' };
  }
  ledger.adjustments.push({ day: report.day, minutes: report.usage, source: report.id, replaces: report.replaces });
  ledger.minutes = report.usage;
  ledger.updated_by = report.id;
  store.recordEvent('LEDGER_ADJUSTED', { ledger: ledger.id, minutes: report.usage, source: report.id });
  return { applied: true, ledger: ledger.id, via: 'adjust' };
}

/**
 * 全量对账：遍历全部站运行，建账、标记在途风险、暴露争议。
 * 可重复执行（幂等）：已建账行不重复，状态按最新事实刷新。
 */
export function reconcile(store) {
  const runs = allRuns(store);
  const summary = { settled: [], pending: [], failed: [], contested: [], blocked_public: [] };

  for (const run of runs) {
    if (run.duplicates.length) {
      for (const dup of run.duplicates) {
        if (!dup.verified) {
          summary.contested.push({ run: run.key, duplicate: dup.report.id, reason: 'DUPLICATE_NOT_VERIFIED' });
        }
      }
    }

    if (run.state === 'finished') {
      const row = settleRun(store, run);
      if (row.status === 'settled') summary.settled.push(row.id);
      else if (row.status === 'blocked_public') summary.blocked_public.push(row.id);
      else summary.contested.push(row.id);
      continue;
    }

    if (run.state === 'failed') {
      const allocation = matchAllocation(store, run);
      if (allocation && allocation.status !== 'released') {
        allocation.status = 'released';
        allocation.released = { day: run.failed?.day ?? null, reason: '站方确认失败，未发生算时' };
        store.recordEvent('ALLOCATION_RELEASED_AFTER_FAILURE', { allocation: allocation.id, run: run.key });
      }
      summary.failed.push(run.key);
      continue;
    }

    // submitted / unverified：在途占额必须有明确责任人与占额状态。
    const allocation = matchAllocation(store, run);
    if (allocation) {
      allocation.status = 'at_risk';
      allocation.risk = {
        reason: run.state === 'unverified' ? '站方查不到，无法证明零用量' : '站方仅受理，用量未证实',
        responsible: store.get('projects', allocation.project).team,
        sponsor: allocation.sponsor,
        run: run.key,
      };
      store.recordEvent('ALLOCATION_AT_RISK', { allocation: allocation.id, run: run.key, state: run.state });
    }
    summary.pending.push({ run: run.key, state: run.state, allocation: allocation?.id ?? null });
  }
  return summary;
}

/**
 * 登记公开回执后，重新评估被 blocked_public 挂起的账行：
 * 公开条件达成即转 settled（内部交付不会触发，见 receipts 模块）。
 */
export function refreshPublicCondition(store) {
  const refreshed = [];
  for (const row of store.list('ledger')) {
    if (row.status !== 'blocked_public') continue;
    if (publicReceiptExists(store, row.project, row.segment, row.artifact)) {
      row.status = 'settled';
      row.public_receipt = true;
      refreshed.push(row.id);
      store.recordEvent('LEDGER_SETTLED_AFTER_PUBLIC_RECEIPT', { ledger: row.id });
    }
  }
  return refreshed;
}
