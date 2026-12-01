/**
 * 站与资助额度的占用核算。
 *
 * 占用来源三类，靠状态避免重复计数：
 * 1. confirmed 预约：合作方带来的既成硬占用；proposed 不占额；
 *    已被保障分配承接（booking_cover）的预约不再单独计，同一资源不占两次；
 * 2. 保障分配 allocations：held/at_risk 计占，consumed 后让位给站账，
 *    released 不再占额（已发生消费由站账行继续占）；
 * 3. 站账核销行 ledger：真实发生的分钟，无论承诺是否撤销都占着，
 *    防止“结果未交付就默默释放已有消费风险的款额”。
 */

const HELD_ALLOCATION_STATES = new Set(['held', 'at_risk']);
const REALIZED_LEDGER_STATES = new Set(['allocated', 'settled', 'blocked_public', 'contested']);

function coveredBookingIds(store) {
  const ids = new Set();
  for (const allocation of store.list('allocations')) {
    for (const id of allocation.booking_cover ?? []) ids.add(id);
  }
  return ids;
}

function usage(store, kind, ownerId) {
  const covered = coveredBookingIds(store);
  let booked = 0;
  let held = 0;
  let realized = 0;
  for (const row of store.list('bookings')) {
    if (row[kind] === ownerId && row.status === 'confirmed' && !covered.has(row.id)) booked += row.minutes;
  }
  for (const row of store.list('allocations')) {
    if (row[kind] === ownerId && HELD_ALLOCATION_STATES.has(row.status)) held += row.minutes;
  }
  for (const row of store.list('ledger')) {
    if (row[kind] === ownerId && REALIZED_LEDGER_STATES.has(row.status)) realized += row.minutes;
  }
  return { booked, held, realized, total: booked + held + realized };
}

export function stationUsage(store, stationId) {
  return usage(store, 'station', stationId);
}

export function grantUsage(store, grantId) {
  return usage(store, 'grant', grantId);
}

export function stationRemaining(store, station) {
  return station.capacity - stationUsage(store, station.id).total;
}

export function grantRemaining(store, grant) {
  return grant.capacity - grantUsage(store, grant.id).total;
}
