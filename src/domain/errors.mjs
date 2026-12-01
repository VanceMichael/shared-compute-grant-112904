/** 业务冲突：命令在当前状态下不合法，附带可读原因与可机读代码。 */
export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

/** 引用的实体不存在。 */
export class NotFoundError extends DomainError {
  constructor(kind, id) {
    super('NOT_FOUND', `${kind} 不存在：${id}`, { kind, id });
  }
}

/**
 * 保障评估失败的聚合错误：一条支路可能有多个候选站/资助组合，
 * 每个组合都附带未满足条件，调用方需要知道到底卡在哪一段。
 */
export class GuaranteeError extends DomainError {
  constructor(groupId, optionResults) {
    super('GUARANTEE_NOT_FEASIBLE', `支路 ${groupId} 没有可整体兑现的合法路径`, {
      group: groupId,
      options: optionResults,
    });
  }
}
