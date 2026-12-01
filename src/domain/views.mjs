import { allRuns, withdrawalNotice } from './records.mjs';
import { grantUsage, stationUsage } from './capacity.mjs';
import { isActuallyPublic, deliveryStatus } from './receipts.mjs';

/**
 * 三方视图：课题组、数据出让方、资助人各自只能看到与自己有关的
 * 承诺、实际用量、待补用途许可或账单证据。视图只读，不回写事实库。
 */

export function teamView(store, team) {
  const projects = store.filter('projects', row => row.team === team);
  const projectIds = new Set(projects.map(row => row.id));
  const segments = store.filter('segments', row => projectIds.has(row.project));
  const segmentIds = new Set(segments.map(row => row.id));

  const commitments = store.filter('commitments', row => projectIds.has(row.project));
  const allocations = store.filter('allocations', row => projectIds.has(row.project));
  const ledger = store.filter('ledger', row => projectIds.has(row.project));
  const runs = allRuns(store).filter(run => segmentIds.has(run.segment));

  // 还需补齐的用途许可：被阻断的换站、许可收窄预警、blocked_public 账行。
  const missingConsents = store
    .filter('switch_requests', row => projectIds.has(row.project) && row.status === 'pending')
    .map(row => ({ request: row.id, segment: row.segment, to_station: row.to_station, license_check: row.license_check }));
  const narrowing = allocations
    .filter(row => row.license_narrowing)
    .map(row => ({ allocation: row.id, segment: row.segment, ...row.license_narrowing }));
  const awaitingPublic = ledger
    .filter(row => row.status === 'blocked_public')
    .map(row => ({ ledger: row.id, segment: row.segment, artifact: row.artifact, reason: '公开回执缺失，资助支付条件未达成' }));

  return {
    role: 'team',
    team,
    projects: projects.map(({ id, purpose, allow_switch }) => ({ id, purpose, allow_switch })),
    commitments,
    allocations,
    runs: runs.map(run => ({
      run: run.key,
      segment: run.segment,
      station: run.station,
      state: run.state,
      usage: run.usage,
      charge_line: run.chargeLine,
      pending: run.pending,
    })),
    ledger,
    deliveries: [...projectIds].flatMap(pid =>
      store
        .filter('segments', row => row.project === pid)
        .flatMap(seg => deliveryStatus(store, pid, seg.id)),
    ),
    follow_ups: { missing_consents: missingConsents, license_narrowing: narrowing, awaiting_public: awaitingPublic },
  };
}

export function licensorView(store, owner) {
  // 数据出让方视角：自己签发的许可（含修订链）、许可支撑的站使用与交付公开情况。
  const licenses = store.filter('licenses', row => row.owner === owner);
  const licenseIds = new Set(licenses.map(row => row.id));
  const artifacts = new Set(licenses.map(row => row.artifact));

  const usages = [];
  for (const run of allRuns(store)) {
    if (run.state !== 'finished' || !artifacts.has(run.artifact)) continue;
    const segment = store.get('segments', run.segment);
    usages.push({
      run: run.key,
      station: run.station,
      segment: run.segment,
      project: segment.project,
      artifact: run.artifact,
      purpose: segment.purpose,
      day: run.finishedDay,
      charge_line: run.chargeLine,
    });
  }

  const awaitingConsent = store
    .filter('switch_requests', row => row.status === 'pending')
    .flatMap(row =>
      row.transferable
        .filter(item => !item.transferable && artifacts.has(item.artifact))
        .map(item => ({ request: row.id, artifact: item.artifact, to_station: row.to_station, reason: item.block.reason })),
    );

  const publicStatus = store
    .list('deliveries')
    .filter(row => artifacts.has(row.artifact))
    .map(row => ({
      delivery: row.id,
      artifact: row.artifact,
      audience: row.audience,
      actually_public: row.public === true && row.received !== null && row.received !== undefined,
    }));

  return {
    role: 'licensor',
    owner,
    licenses: licenses.map(({ id, artifact, purposes, sites, days, issued, replaces }) => ({
      id, artifact, purposes, sites, days, issued, replaces: replaces ?? null,
    })),
    usages,
    awaiting_consent: awaitingConsent,
    public_status: publicStatus,
    license_ids_in_scope: [...licenseIds],
  };
}

export function sponsorView(store, sponsor) {
  const grants = store.filter('grants', row => row.sponsor === sponsor);
  const grantIds = new Set(grants.map(row => row.id));

  const grantLines = grants.map(grant => {
    const usage = grantUsage(store, grant.id);
    const notice = withdrawalNotice(store, grant.id);
    return {
      grant: grant.id,
      sponsor: sponsor,
      capacity: grant.capacity,
      eligible: grant.eligible,
      lock: grant.lock,
      requires_public: grant.requires_public,
      differs_from: grant.differs_from,
      remaining: grant.capacity - usage.total,
      usage,
      withdrawal: notice
        ? { notice: notice.id, day: notice.day, withdraws_future: notice.withdraws_future, retains_consumed: notice.retains_consumed }
        : null,
    };
  });

  const allocations = store.filter('allocations', row => grantIds.has(row.grant));
  const ledger = store.filter('ledger', row => grantIds.has(row.grant)).map(row => ({
    ...row,
    // 资助人核销只认真实公开回执，内部交付不改变支付条件。
    public_condition_met: row.requires_public
      ? isActuallyPublic(store, row.project, row.segment, row.artifact)
      : null,
  }));

  const evidenceNeeded = ledger
    .filter(row => row.status === 'blocked_public' || row.status === 'contested')
    .map(row => ({ ledger: row.id, status: row.status, charge_line: row.charge_line, segment: row.segment }));

  return {
    role: 'sponsor',
    sponsor,
    grants: grantLines,
    allocations,
    ledger,
    evidence_needed: evidenceNeeded,
  };
}

/** 受理台自身的全局稽核视图：站真实用量与占额总览。 */
export function deskOverview(store) {
  return {
    role: 'desk',
    stations: store.list('stations').map(station => ({ station: station.id, capacity: station.capacity, ...stationUsage(store, station.id) })),
    grants: store.list('grants').map(grant => ({ grant: grant.id, sponsor: grant.sponsor, capacity: grant.capacity, ...grantUsage(store, grant.id) })),
    commitments: store.list('commitments'),
    pending_runs: allRuns(store).filter(run => run.pending).map(run => ({ run: run.key, state: run.state })),
    contested_ledger: store.filter('ledger', row => row.status === 'contested' || row.status === 'blocked_public'),
  };
}
