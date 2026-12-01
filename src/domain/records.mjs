import { covers } from './time.mjs';

/**
 * 原始来件的生效关系解析。
 * 这里只做“事实层”判定：哪件许可当前有效、同一站运行的报文链怎么串、
 * 预约是否已确认、撤销通知的口径是什么。业务决策在 guarantee / ledger 层。
 */

/* ---------------- 许可（licenses） ---------------- */

/**
 * 许可通过 replaces 串成修订链，后发的件收窄或变更授权范围。
 * 返回 Map：licenseId -> 链首（当前生效件）。
 */
export function licenseHeads(store) {
  const rows = store.list('licenses');
  const replacedBy = new Map();
  for (const row of rows) {
    if (row.replaces) {
      if (replacedBy.has(row.replaces)) {
        throw new Error(`许可 ${row.replaces} 被多件替代，链不唯一`);
      }
      replacedBy.set(row.replaces, row.id);
    }
  }
  const heads = new Map();
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const row of rows) {
    // 沿“本件被谁替代”正向走到链首，链首即当前最新生效件。
    let head = row;
    while (replacedBy.has(head.id)) head = byId.get(replacedBy.get(head.id));
    heads.set(row.id, head.id);
  }
  return heads;
}

/**
 * 某一工作日 d 当天有效的许可件：
 * 从链首（最新件）沿“被谁替代”反向往旧件找，取第一件 issued <= d 的。
 * 链首尚未签发（issued > d）时继续回退；整条链都未签发则返回 null——
 * 授权不能提前推定。
 */
export function effectiveLicenseAt(store, headId, day) {
  const byId = new Map(store.list('licenses').map(row => [row.id, row]));

  // headId 即链首（最新件）；沿 replaces 从新到旧排列，
  // 取第一件在当天已签发的——链首都未签发则继续回退到旧件。
  const chainNewestFirst = [];
  let cursor = byId.get(headId);
  while (cursor) {
    chainNewestFirst.push(cursor);
    cursor = cursor.replaces ? byId.get(cursor.replaces) : null;
  }
  const usable = chainNewestFirst
    .filter(row => row.issued <= day)
    .sort((a, b) => b.issued - a.issued);
  return usable[0] ?? null;
}

/**
 * 为某工件在指定站、用途、窗口找有效授权。
 * 要求：工件一致、用途获准、站点获准、天数半开区间覆盖整个窗口、
 * 且该件在窗口起始日前已签发。
 * 返回 { license, head } 或带原因的未授权结果。
 */
export function authorizeArtifact(store, artifact, stationId, purpose, window) {
  const heads = licenseHeads(store);
  const headIds = new Set(heads.values());
  // 只看各修订链的链首（最新生效件）；独立许可自身就是链首。
  const candidates = store
    .list('licenses')
    .filter(row => headIds.has(row.id) && row.artifact === artifact);

  const failures = [];
  for (const headId of candidates.map(row => row.id)) {
    // 许可可能在窗口开始后才签发：取窗内（含末日）已生效的最新件，
    // 实际授权从其签发日起算；窗内全程未签发才算未授权。
    const license = effectiveLicenseAt(store, headId, window[1] - 1);
    if (!license) {
      failures.push({ head: headId, reason: 'NOT_YET_ISSUED' });
      continue;
    }
    if (license.issued > window[0]) {
      failures.push({ head: headId, reason: 'ISSUED_AFTER_WINDOW_START', effective_from: license.issued });
    }
    if (!license.purposes.includes(purpose)) {
      failures.push({ head: headId, reason: 'PURPOSE_NOT_PERMITTED', artifact });
      continue;
    }
    if (!license.sites.includes(stationId)) {
      failures.push({ head: headId, reason: 'SITE_NOT_PERMITTED', artifact });
      continue;
    }
    if (!covers(license.days, window)) {
      failures.push({ head: headId, reason: 'DAYS_NOT_COVERED', artifact, window: license.days });
      continue;
    }
    return {
      ok: true,
      license,
      head: headId,
      // 窗内晚到的许可：授权起始日不早于签发日。
      effective_from: Math.max(license.issued, window[0]),
    };
  }
  // 任一候选都未覆盖该站/用途/窗口：返回最具体的拒绝原因供补齐许可。
  return { ok: false, reason: failures[0]?.reason ?? 'NO_LICENSE', artifact, failures };
}

/* ---------------- 站点报文（station_logs） ---------------- */

/** 同一站运行的键：站标识 + 站内运行号 + 段。站内运行号只在站内唯一。 */
export function runKey(report) {
  return `${report.station}|${report.site_run}|${report.segment}`;
}

export function groupRuns(store) {
  const runs = new Map();
  for (const report of store.list('station_logs')) {
    const key = runKey(report);
    if (!runs.has(key)) runs.set(key, []);
    runs.get(key).push(report);
  }
  for (const reports of runs.values()) {
    reports.sort((a, b) => a.day - b.day || a.id.localeCompare(b.id));
  }
  return runs;
}

/**
 * 汇总一条站运行的当前事实。
 *
 * 口径（承接 README）：
 * - submitted 仅代表受理，不是用量；
 * - not_found 无法证明用量为零，不能释放额度；
 * - finished 记站方完成，账行以 station + charge_line 识别；
 * - bill_adjustment 经 replaces 改写前一条完成报；
 * - duplicate_of 须与同站实际尝试、账行对照，属实则不是新消费。
 */
export function summarizeRun(reports, store) {
  const byId = new Map(store.list('station_logs').map(row => [row.id, row]));
  const key = runKey(reports[0]);
  const [station, siteRun, segment] = key.split('|');

  const duplicates = [];
  const substantive = [];
  for (const report of reports) {
    if (report.duplicate_of) {
      const original = byId.get(report.duplicate_of);
      const verified =
        original &&
        original.station === report.station &&
        original.segment === report.segment &&
        original.charge_line === report.charge_line;
      duplicates.push({ report, verified, original: original ?? null });
    } else {
      substantive.push(report);
    }
  }

  // substantive 已按工作日排序，最后一条完成类报文即当前账：
  // bill_adjustment 经 replaces 改写前序完成报，其 usage/charge_line 为最新值。
  const effectiveFinish = [...substantive]
    .reverse()
    .find(row => row.status === 'finished' || row.status === 'bill_adjustment') ?? null;
  const failed = [...substantive].reverse().find(row => row.status === 'failed') ?? null;

  const hasNotFound = substantive.some(row => row.status === 'not_found');
  const hasSubmitted = substantive.some(row => row.status === 'submitted');

  let state;
  if (effectiveFinish) state = 'finished';
  else if (failed) state = 'failed';
  else if (hasNotFound) state = 'unverified'; // 查不到 ≠ 零用量
  else if (hasSubmitted) state = 'submitted';
  else state = 'unknown';

  return {
    key,
    station,
    site_run: siteRun,
    segment,
    state,
    reports: substantive,
    duplicates,
    effectiveFinish,
    failed: failed ?? null,
    chargeLine: effectiveFinish?.charge_line ?? null,
    usage: effectiveFinish?.usage ?? null,
    artifact: effectiveFinish?.artifact ?? null,
    finishedDay: effectiveFinish?.day ?? null,
    pending: state === 'submitted' || state === 'unverified',
  };
}

export function allRuns(store) {
  const grouped = groupRuns(store);
  return [...grouped.values()].map(reports => summarizeRun(reports, store));
}

/* ---------------- 预约（bookings） ---------------- */

export function confirmedBookings(store) {
  return store.list('bookings').filter(row => row.status === 'confirmed');
}

export function proposedBookings(store) {
  return store.list('bookings').filter(row => row.status === 'proposed');
}

/* ---------------- 资助撤销（grant_notices） ---------------- */

/** 每个资助取最新一条撤销通知；无通知返回 null。 */
export function withdrawalNotice(store, grantId) {
  const notices = store
    .list('grant_notices')
    .filter(row => row.grant === grantId)
    .sort((a, b) => b.day - a.day || b.id.localeCompare(a.id));
  return notices[0] ?? null;
}

/**
 * 资助在某工作日是否仍可承接新承诺。
 * withdraws_future 的通知生效后，窗口起点不早于撤销日的新占用一律拒绝。
 */
export function grantOpenAt(store, grantId, windowStartDay) {
  const notice = withdrawalNotice(store, grantId);
  if (!notice || !notice.withdraws_future) return { open: true, notice: null };
  return { open: windowStartDay < notice.day, notice };
}
