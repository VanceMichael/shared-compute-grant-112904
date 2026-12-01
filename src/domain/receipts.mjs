import { DomainError } from './errors.mjs';
import { refreshPublicCondition } from './ledger.mjs';

/**
 * 交付与公开回执。
 *
 * 口径（承接 README 与需求）：
 * - deliveries 原始来件里 received 为空表示没有回执，公开许可不等于公开；
 * - 对课题组的内部交付（public=false）不能替资助方核销；
 * - 仅当 public=true 且存在实际接收日 received，才算“实际公开”；
 * - 部分结果不开放会让要求开放的资助失去支付条件，由 ledger 挂 blocked_public。
 */

/** 判断某项目/段/工件是否有实际公开回执。 */
export function isActuallyPublic(store, projectId, segmentId, artifact) {
  const fromSource = store
    .list('deliveries')
    .some(row =>
      row.project === projectId &&
      row.segment === segmentId &&
      row.artifact === artifact &&
      row.public === true &&
      row.received !== null &&
      row.received !== undefined);
  const fromReceipts = store
    .list('delivery_receipts')
    .some(row =>
      row.project === projectId &&
      row.segment === segmentId &&
      row.artifact === artifact &&
      row.public === true &&
      row.received !== null &&
      row.received !== undefined);
  return fromSource || fromReceipts;
}

/**
 * 登记一条交付回执（运行期）。
 * 公开回执须带实际接收日；内部交付照实记录但永不触发公开核销。
 */
export function registerReceipt(store, input) {
  const { project, segment, artifact, audience, public: isPublic, received } = input;
  const seg = store.get('segments', segment);
  if (seg.project !== project) throw new DomainError('SEGMENT_PROJECT_MISMATCH', '段不属于该项目');
  if (isPublic && (received === null || received === undefined)) {
    throw new DomainError('PUBLIC_RECEIPT_WITHOUT_DATE', '公开回执必须有实际接收日；许可或拟公开不算公开');
  }
  const id = `DR-${String(store.list('delivery_receipts').length + 1).padStart(3, '0')}`;
  const row = {
    id,
    project,
    segment,
    artifact,
    audience,
    public: Boolean(isPublic),
    received: isPublic ? received : received ?? null,
  };
  store.insert('delivery_receipts', row);
  store.recordEvent('DELIVERY_RECEIPT_REGISTERED', { id, project, segment, public: row.public });
  const refreshed = refreshPublicCondition(store);
  return { receipt: row, unblocked: refreshed };
}

/** 把原始 deliveries 来件折算为公开状态视图（不落库）。 */
export function deliveryStatus(store, projectId, segmentId) {
  return store
    .list('deliveries')
    .filter(row => row.project === projectId && row.segment === segmentId)
    .map(row => ({
      id: row.id,
      artifact: row.artifact,
      audience: row.audience,
      public_license: row.public,
      actually_public: row.public === true && row.received !== null && row.received !== undefined,
      received: row.received ?? null,
    }));
}
