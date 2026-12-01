import { readFile } from 'node:fs/promises';
import { DomainError } from './errors.mjs';

/**
 * 内存事实库。
 *
 * 原始来件（projects/stations/segments/licenses/grants/station_logs/
 * bookings/deliveries/grant_notices）保持追加与修订语义：
 * 不就地改写，替代件以 replaces 指向旧件，由领域层判定哪件当前生效。
 *
 * 运行期实体（commitments/allocations/ledger/delivery_receipts/
 * switch_requests/events）由受理台在核准与对账过程中产生，
 * 同样只追加，并在 events 里留审计轨迹。
 */
const SOURCE_KINDS = [
  'projects',
  'stations',
  'segments',
  'licenses',
  'grants',
  'station_logs',
  'bookings',
  'deliveries',
  'grant_notices',
];

const RUNTIME_KINDS = [
  'commitments', // 整条路径/支路的保障承诺
  'allocations', // 承诺内逐段的站-资助-额度占用
  'ledger', // 站账核销行（一条站账行最多一条）
  'delivery_receipts', // 交付/公开回执登记
  'switch_requests', // 换站重新同意请求
  'events', // 审计事件
];

export class Store {
  constructor() {
    this.kinds = new Set([...SOURCE_KINDS, ...RUNTIME_KINDS]);
    for (const kind of this.kinds) this[kind] = [];
    this.revision = 0;
  }

  static async fromFile(fileUrl) {
    const raw = JSON.parse(await readFile(fileUrl, 'utf8'));
    const store = new Store();
    for (const kind of SOURCE_KINDS) {
      if (!Array.isArray(raw[kind])) {
        throw new DomainError('BAD_RECORD_FILE', `记录文件缺少数组字段：${kind}`);
      }
      store[kind] = raw[kind].map(row => ({ ...row }));
    }
    return store;
  }

  list(kind) {
    this.#assertKind(kind);
    return this[kind];
  }

  find(kind, predicate) {
    return this.list(kind).find(predicate);
  }

  filter(kind, predicate) {
    return this.list(kind).filter(predicate);
  }

  get(kind, id) {
    const row = this.find(kind, item => item.id === id);
    if (!row) throw new DomainError('NOT_FOUND', `${kind} 不存在：${id}`, { kind, id });
    return row;
  }

  /** 追加一条带唯一编号的记录。 */
  insert(kind, row) {
    this.#assertKind(kind);
    if (!row || typeof row.id !== 'string' || !row.id) {
      throw new DomainError('BAD_RECORD', `${kind} 记录缺少 id`);
    }
    if (this[kind].some(item => item.id === row.id)) {
      throw new DomainError('DUPLICATE_ID', `${kind} 编号已存在：${row.id}`, { kind, id: row.id });
    }
    this[kind].push({ ...row });
    this.revision += 1;
    return this[kind].at(-1);
  }

  /**
   * 追加审计事件。事件只增不删，所有状态变化都应经此留痕，
   * 便于课题、数据出让方与资助人各自复查与自己有关的决定。
   */
  recordEvent(type, payload = {}) {
    const id = `E${String(this.events.length + 1).padStart(4, '0')}`;
    this.events.push({ id, seq: this.events.length + 1, type, at: new Date().toISOString(), ...payload });
    this.revision += 1;
    return this.events.at(-1);
  }

  /** 深快照，供演练端在隔离副本上试算。 */
  snapshot() {
    const copy = new Store();
    for (const kind of this.kinds) copy[kind] = structuredClone(this[kind]);
    copy.revision = this.revision;
    return copy;
  }

  #assertKind(kind) {
    if (!this.kinds.has(kind)) throw new DomainError('UNKNOWN_KIND', `未知资料类别：${kind}`);
  }
}
