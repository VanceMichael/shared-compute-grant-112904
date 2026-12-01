import { DomainError, GuaranteeError } from './errors.mjs';
import { covers, intersection } from './time.mjs';
import {
  allRuns,
  authorizeArtifact,
  effectiveLicenseAt,
  grantOpenAt,
  licenseHeads,
} from './records.mjs';
import { grantRemaining, stationRemaining } from './capacity.mjs';

/**
 * 受理台保障核准。
 *
 * 对项目的每个保障组（whole_path 必须整组同时兑现；standalone 可独立核准），
 * 枚举“每段选哪个合法站、哪份资助”的全部组合，找出整条支路仍可兑现且合法
 * 的路径；全部组合都失败时逐段报告卡在资助、时段还是数据许可。
 * 同一项目某支路等待，不挡住另一条可独立的支路。
 */

/**
 * 解析段在目标站执行时所需授权的工件：
 * 段自带 input 用之；input_from 引用上游段，取上游已完成运行的实际归档件，
 * 都没有时无法给出数据许可结论。
 */
export function segmentArtifact(store, segment) {
  if (segment.input) return { artifact: segment.input, known: true };
  if (segment.input_from) {
    const upstream = store.get('segments', segment.input_from);
    const run = allRuns(store).find(
      item => item.segment === upstream.id && item.state === 'finished' && item.artifact,
    );
    if (run) return { artifact: run.artifact, known: true, via: upstream.id };
    return { artifact: null, known: false, via: upstream.id };
  }
  return { artifact: null, known: true };
}

/** 段在指定站、窗口下的数据许可检查。 */
function checkLicense(store, segment, stationId, window) {
  const { artifact, known, via } = segmentArtifact(store, segment);
  if (artifact === null) {
    return known
      ? { ok: true, noData: true }
      : { ok: false, reason: 'UPSTREAM_NOT_ARCHIVED', segment: via };
  }
  const decision = authorizeArtifact(store, artifact, stationId, segment.purpose, window);
  if (!decision.ok) return { ok: false, ...decision };

  // 许可可能在窗口结束前被收窄（replaces 链），核准只给“当前可保障”结论，
  // 把窗末仍有效的件号一并记录，供后续跟踪用途许可是否需要补齐。
  const heads = licenseHeads(store);
  const headId = heads.get(decision.license.id) ?? decision.license.id;
  const atEnd = effectiveLicenseAt(store, headId, window[1] - 1);
  const narrowing =
    atEnd && atEnd.id !== decision.license.id
      ? { current: decision.license.id, at_window_end: atEnd.id }
      : null;
  return { ok: true, license: decision.license, head: headId, artifact, narrowing };
}

/**
 * 段在指定站的缺省作业窗口：
 * 优先取该段在该站已确认预约的相争窗口；没有预约时，取站点开放窗口
 * 与覆盖该段工件/用途的许可天数窗口的交集（许可按窗口起始日生效件判定）。
 * 调用方显式给出 windows 时始终以显式窗口为准。
 */
function defaultWindow(store, segment, station, licenseCheck) {
  const booking = store.find(
    'bookings',
    row => row.segment === segment.id && row.station === station.id && row.status === 'confirmed',
  );
  if (booking) return booking.window;
  if (licenseCheck.ok && licenseCheck.license) {
    const overlap = intersection(station.window, licenseCheck.license.days);
    if (overlap) return overlap;
  }
  return station.window;
}

/**
 * 本次保障组拟承接的 confirmed 预约（同项目同段同站）。
 * 这些预约在分配落库后由 booking_cover 承接，试算时须模拟抵消，
 * 否则项目自己的预约会把自己的保障额度挤掉。
 */
function bookingsCoveredByGroup(store, groupSegments) {
  const segmentIds = new Set(groupSegments);
  return store
    .list('bookings')
    .filter(row => row.status === 'confirmed' && segmentIds.has(row.segment));
}

/**
 * 构造一个段的候选站清单（含每站的可行性原因）。
 * 每个站再枚举可用资助，形成 {station, grant, window, checks} 候选。
 */
function segmentCandidates(store, project, segment, requestedWindow, simulatedUsage, groupBookings) {
  const stations = segment.sites.map(id => store.get('stations', id));
  const options = [];

  for (const station of stations) {
    // 设备能力必须与段用途相符。
    if (!station.capabilities.includes(segment.purpose)) {
      options.push({ station: station.id, ok: false, reason: 'STATION_CAPABILITY', purpose: segment.purpose });
      continue;
    }

    // 先用占位窗口做许可初判，以便无预约时用许可窗与站窗求交集。
    const tentative = requestedWindow ?? station.window;
    const tentativeLicense = checkLicense(store, segment, station.id, tentative);
    const window = requestedWindow ?? defaultWindow(store, segment, station, tentativeLicense);
    if (!covers(station.window, window)) {
      options.push({ station: station.id, ok: false, reason: 'STATION_WINDOW', station_window: station.window });
      continue;
    }

    // 确定窗口后重算许可（窗口可能因预约/交集而收窄）。
    const licenseCheck = checkLicense(store, segment, station.id, window);
    if (!licenseCheck.ok) {
      options.push({ station: station.id, ok: false, ...licenseCheck });
      continue;
    }

    // 本项目本段在本站的既成预约将由新分配承接，试算时加回对应额度。
    const bookingOffset = groupBookings
      .filter(row => row.segment === segment.id && row.station === station.id)
      .reduce((sum, row) => sum + row.minutes, 0);
    const stationRoom =
      stationRemaining(store, station) + bookingOffset - (simulatedUsage?.station(station.id) ?? 0);
    if (stationRoom < segment.quantity) {
      options.push({
        station: station.id,
        ok: false,
        reason: 'STATION_CAPACITY_EXHAUSTED',
        remaining: stationRoom,
        needed: segment.quantity,
      });
      continue;
    }

    const grantOptions = [];
    for (const grant of store.list('grants')) {
      const checks = { ok: true, problems: [] };
      if (!grant.eligible.includes(station.id)) {
        checks.ok = false;
        checks.problems.push({ reason: 'GRANT_SITE_NOT_ELIGIBLE' });
      }
      if (grant.purpose !== project.purpose) {
        checks.ok = false;
        checks.problems.push({ reason: 'GRANT_PURPOSE_MISMATCH', grant_purpose: grant.purpose });
      }
      if (!intersection(grant.lock, window)) {
        checks.ok = false;
        checks.problems.push({ reason: 'GRANT_LOCK_WINDOW', lock: grant.lock });
      }
      const open = grantOpenAt(store, grant.id, window[0]);
      if (!open.open) {
        checks.ok = false;
        checks.problems.push({ reason: 'GRANT_WITHDRAWN', notice: open.notice.id });
      }
      const grantBookingOffset = groupBookings
        .filter(row => row.segment === segment.id && row.station === station.id && row.grant === grant.id)
        .reduce((sum, row) => sum + row.minutes, 0);
      const room =
        grantRemaining(store, grant) + grantBookingOffset - (simulatedUsage?.grant(grant.id) ?? 0);
      if (room < segment.quantity) {
        checks.ok = false;
        checks.problems.push({ reason: 'GRANT_CAPACITY_EXHAUSTED', remaining: room, needed: segment.quantity });
      }
      grantOptions.push({ grant: grant.id, sponsor: grant.sponsor, ...checks, remaining: room });
    }

    const usable = grantOptions.filter(item => item.ok);
    if (usable.length === 0) {
      options.push({ station: station.id, ok: false, reason: 'NO_ELIGIBLE_GRANT', grants: grantOptions });
    } else {
      options.push({
        station: station.id,
        ok: true,
        window,
        license: licenseCheck,
        grants: usable,
        all_grants: grantOptions,
      });
    }
  }

  return options;
}

/** 笛卡尔积枚举段组合。 */
function crossProduct(listOfLists) {
  return listOfLists.reduce(
    (acc, list) => acc.flatMap(prefix => list.map(item => [...prefix, item])),
    [[]],
  );
}

/** differs_from 是同一资源承诺的互斥备选：同一条保障路径内不得混用。 */
function grantsConflict(chosen, store) {
  const chosenIds = chosen.map(item => item.grantOption.grant);
  for (const id of chosenIds) {
    const grant = store.get('grants', id);
    if (grant.differs_from && chosenIds.includes(grant.differs_from)) return true;
  }
  return false;
}

/**
 * 评估一个保障组。
 * @param {string} groupId 组标识，如 P1/whole_path
 * @param {object} request {windows: {segmentId: [lo,hi]}}
 * @param {object} hooks 供演练端注入试算占用
 * @returns {{ok:true, picks}|{ok:false, diagnosis}}
 */
export function evaluateGroup(store, project, groupId, segmentIds, request = {}, hooks = {}) {
  const segments = segmentIds.map(id => store.get('segments', id));
  const groupBookings = bookingsCoveredByGroup(store, segmentIds);
  const perSegment = segments.map(segment => {
    const requested = request.windows?.[segment.id] ?? null;
    if (requested && (!Array.isArray(requested) || requested.length !== 2)) {
      throw new DomainError('BAD_WINDOW', `段 ${segment.id} 的窗口须为 [起, 止) 两元素`);
    }
    return {
      segment,
      options: segmentCandidates(store, project, segment, requested, hooks.simulatedUsage, groupBookings),
    };
  });

  const diagnosis = [];
  for (const { segment, options } of perSegment) {
    const feasible = options.filter(option => option.ok);
    if (feasible.length === 0) {
      diagnosis.push({
        segment: segment.id,
        status: 'unfeasible',
        reasons: options.map(option => ({ station: option.station, ...stripStation(option) })),
      });
    } else {
      diagnosis.push({ segment: segment.id, status: 'candidate_ready', stations: feasible.map(o => o.station) });
    }
  }

  const feasibleLists = perSegment.map(({ segment, options }) =>
    options
      .filter(option => option.ok)
      .flatMap(option =>
        option.grants.map(grantOption => ({ segment: segment.id, option, grantOption })),
      ),
  );

  if (feasibleLists.some(list => list.length === 0)) {
    return { ok: false, group: groupId, diagnosis };
  }

  const combos = crossProduct(feasibleLists);
  const viable = [];
  const rejected = [];
  for (const chosen of combos) {
    const stationPlan = new Map(chosen.map(item => [item.segment, item.option.station]));
    if (grantsConflict(chosen, store)) {
      rejected.push({ picks: brief(chosen), reason: 'GRANTS_DIFFER' });
      continue;
    }
    // 同组合内若多段落在同一站/同一资助，合并后复核容量。
    const stationLoad = new Map();
    const grantLoad = new Map();
    for (const item of chosen) {
      const segment = store.get('segments', item.segment);
      stationLoad.set(item.option.station, (stationLoad.get(item.option.station) ?? 0) + segment.quantity);
      grantLoad.set(item.grantOption.grant, (grantLoad.get(item.grantOption.grant) ?? 0) + segment.quantity);
    }
    let overflow = false;
    const chosenStationBySegment = new Map(chosen.map(item => [item.segment, item.option.station]));
    const chosenGrantBySegment = new Map(chosen.map(item => [item.segment, item.grantOption.grant]));
    for (const [stationId, minutes] of stationLoad) {
      const station = store.get('stations', stationId);
      // 仅抵消本组合实际承接（段+站相符）的预约额度。
      const offset = groupBookings
        .filter(row => row.station === stationId && chosenStationBySegment.get(row.segment) === stationId)
        .reduce((sum, row) => sum + row.minutes, 0);
      const used =
        stationRemaining(store, station) + offset - (hooks.simulatedUsage?.station(stationId) ?? 0);
      if (used < minutes) {
        overflow = true;
        rejected.push({ picks: brief(chosen), reason: 'COMBINED_STATION_CAPACITY', station: stationId });
      }
    }
    for (const [grantId, minutes] of grantLoad) {
      const grant = store.get('grants', grantId);
      const offset = groupBookings
        .filter(row => row.grant === grantId && chosenGrantBySegment.get(row.segment) === grantId)
        .reduce((sum, row) => sum + row.minutes, 0);
      const used =
        grantRemaining(store, grant) + offset - (hooks.simulatedUsage?.grant(grantId) ?? 0);
      if (used < minutes) {
        overflow = true;
        rejected.push({ picks: brief(chosen), reason: 'COMBINED_GRANT_CAPACITY', grant: grantId });
      }
    }
    if (!overflow) viable.push({ picks: chosen, stationPlan });
  }

  if (viable.length === 0) {
    return { ok: false, group: groupId, diagnosis, rejected };
  }
  return { ok: true, group: groupId, viable, diagnosis };
}

function brief(chosen) {
  return chosen.map(item => ({
    segment: item.segment,
    station: item.option.station,
    grant: item.grantOption.grant,
  }));
}

function stripStation(option) {
  const { ok, ...rest } = option;
  void ok;
  return rest;
}

/** 项目的保障组定义；未在 whole_path/standalone 列明的段各自成独立支路。 */
export function guaranteeGroups(store, project) {
  const segments = store.filter('segments', row => row.project === project.id).map(row => row.id);
  const declared = [...(project.whole_path ?? []), ...(project.standalone ?? [])];
  const undeclared = segments.filter(id => !declared.includes(id));
  const groups = [];
  if (project.whole_path?.length) groups.push({ id: `${project.id}/whole_path`, kind: 'whole_path', segments: [...project.whole_path] });
  if (project.standalone?.length) {
    for (const id of project.standalone) groups.push({ id: `${project.id}/standalone:${id}`, kind: 'standalone', segments: [id] });
  }
  for (const id of undeclared) groups.push({ id: `${project.id}/standalone:${id}`, kind: 'standalone', segments: [id] });
  // 无任何分组声明的项目，整路径一起保障（避免静默拆弱保障）。
  if (groups.length === 0 && segments.length) {
    groups.push({ id: `${project.id}/whole_path`, kind: 'whole_path', segments });
  }
  return groups;
}

/** 仅试算不落库：返回每组可保障结论与未满足原因。 */
export function dryRun(store, projectId, request = {}) {
  const project = store.get('projects', projectId);
  const groups = guaranteeGroups(store, project);
  return groups.map(group => {
    const result = evaluateGroup(store, project, group.id, group.segments, request);
    return { group, ...(result.ok
      ? { ok: true, viable_count: result.viable.length, options: result.viable.map(v => brief(v.picks)) }
      : { ok: false, diagnosis: result.diagnosis, rejected: result.rejected ?? [] })};
  });
}

/** 正式核准：为指定组（或全部可独立组）落承诺与分配。 */
export function guarantee(store, projectId, request = {}) {
  const project = store.get('projects', projectId);
  const groups = guaranteeGroups(store, project);
  const onlyGroups = request.only_groups ?? null;
  const targets = onlyGroups ? groups.filter(group => onlyGroups.includes(group.id)) : groups;
  const results = [];

  for (const group of targets) {
    const result = evaluateGroup(store, project, group.id, group.segments, request);
    if (!result.ok) {
      if (request.strict) throw new GuaranteeError(group.id, result.diagnosis);
      results.push({ group, ok: false, diagnosis: result.diagnosis, rejected: result.rejected ?? [] });
      continue;
    }

    // 选择策略：优先让 requires_public 的资助留给确有公开条件的项目，
    // 样本规模下取“占用非公开资助优先、其次按编号稳定”的确定性方案。
    const chosen = selectViable(store, result.viable);
    const commitmentId = `C-${group.id.replace(/[:/]/g, '-')}`;
    if (store.list('commitments').some(row => row.id === commitmentId)) {
      results.push({ group, ok: false, reason: 'COMMITMENT_EXISTS', commitment: commitmentId });
      continue;
    }

    const allocations = chosen.picks.map(item => {
      const segment = store.get('segments', item.segment);
      const grant = store.get('grants', item.grantOption.grant);
      // 该段在该站已确认的预约由本分配承接，容量核算时不再单独计预约。
      const bookingCover = store
        .filter('bookings', row =>
          row.segment === segment.id &&
          row.station === item.option.station &&
          row.status === 'confirmed')
        .map(row => row.id);
      return {
        id: `A-${group.id.replace(/[:/]/g, '-')}-${segment.id}`,
        commitment: commitmentId,
        project: project.id,
        segment: segment.id,
        station: item.option.station,
        grant: grant.id,
        sponsor: grant.sponsor,
        minutes: segment.quantity,
        window: item.option.window,
        booking_cover: bookingCover,
        license_head: item.option.license.head ?? null,
        license_narrowing: item.option.license.narrowing ?? null,
        requires_public: grant.requires_public,
        status: 'held',
      };
    });

    store.insert('commitments', {
      id: commitmentId,
      project: project.id,
      group: group.id,
      kind: group.kind,
      segments: group.segments,
      status: 'active',
      created_day: request.as_of ?? null,
      requires_public: allocations.some(a => a.requires_public),
    });
    for (const allocation of allocations) store.insert('allocations', allocation);
    store.recordEvent('COMMITMENT_GUARANTEED', {
      project: project.id,
      group: group.id,
      commitment: commitmentId,
      picks: brief(chosen.picks),
    });
    results.push({ group, ok: true, commitment: commitmentId, picks: brief(chosen.picks) });
  }
  return results;
}

function selectViable(store, viable) {
  const score = plan =>
    plan.picks.reduce((sum, item) => {
      const grant = store.get('grants', item.grantOption.grant);
      return sum + (grant.requires_public ? 1 : 0);
    }, 0);
  return [...viable]
    .sort((a, b) => score(a) - score(b) || JSON.stringify(brief(a.picks)).localeCompare(JSON.stringify(brief(b.picks))))
    [0];
}
