# 联合作业受理台（shared-compute-grant）

面向大学团队跨机构公共算时的受理服务：接收联合作业段、核准校际承诺、跟踪站点真实用量并把站账核销到单个项目。计算行为不在本服务内发生，由本地演练端（`src/drill`）通过命令接口驱动；本服务只负责**核准、承诺、对账与三方视图**。

## 目录结构

```
src/
  domain/           纯领域逻辑，无 HTTP、无 IO 副作用（除只读装载 records.json）
    errors.mjs        DomainError / GuaranteeError
    time.mjs          半开窗口 [lo, hi) 的区间运算
    store.mjs         只追加内存事实库 + 审计事件 + 快照
    records.mjs       许可修订链、站报运行链、预约、撤销通知的生效关系
    capacity.mjs      站点/资助额度占用核算
    guarantee.mjs     保障组评估与正式核准（核心引擎）
    switch.mjs        换站、重新同意、在途风险责任
    ledger.mjs        站账核销、账单调整、撤销责任、公开条件
    receipts.mjs      交付与实际公开回执
    views.mjs         课题组/数据出让方/资助人/受理台视图
  service/desk.mjs  应用服务：命令编排、隔离试算
  http/server.mjs   HTTP 路由与结构化错误
  drill/            本地演练端：客户端 + 完整场景脚本
  main.mjs          服务入口
test/               领域与 HTTP 测试（node:test）
```

## 运行

```bash
npm test                 # 全部 31 个测试
npm start                # 受理台，默认 127.0.0.1:8080（PORT 可改）
npm run drill            # 本地演练端到端场景（隔离内存库，不改 records.json）
npm run reports          # 既有原始站报回报服务（8081）
npm run records          # 查看合成记录类别
```

## HTTP 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/healthz` | 存活与事实库版本号 |
| POST | `/projects/:id/evaluate` | 试算各保障组可兑现路径，**不落库** |
| POST | `/projects/:id/commitments` | 正式核准，落承诺与分配 |
| POST | `/segments/:id/switch` | 提议/自动执行换站 |
| POST | `/switch-requests/:id/decision` | 数据出让方重新同意决定 |
| GET | `/segments/:id/transferable?project=&station=&window=lo,hi` | 上游可合法流转成果 |
| POST | `/reports` | 接收站点新报文（submitted/not_found/finished/bill_adjustment/failed） |
| POST | `/reconcile` | 全量对账，幂等可重复 |
| POST | `/receipts` | 登记交付/公开回执 |
| GET | `/views/team/:team` | 课题组视图 |
| GET | `/views/licensor/:owner` | 数据出让方视图 |
| GET | `/views/sponsor/:sponsor` | 资助人视图 |
| GET | `/views/desk` | 受理台总览 |
| GET | `/events?project=` | 审计事件流 |
| GET | `/reports/raw/:id` | 原始站报（与既有 reports 服务同口径） |

错误统一返回 `{error, message, details}`，业务冲突 422、保障不可行 409、未找到 404。

## 关键业务口径

### 保障组与独立支路
- 项目用 `whole_path` 声明必须整组同时保障的段，`standalone` 声明可独立完成的段；未声明的段各自成独立支路，完全无声明时整路径一起保障。
- 核准按组枚举「每段选哪个合法站、哪份资助」的全部组合，逐站逐资助给出未满足原因（设备能力、站点/许可窗口、数据许可、资助资格、锁期、撤销、容量）。
- 同项目某支路等待不阻塞另一可独立支路；`strict` 模式下任一组不可行才整体抛错。
- `grants.differs_from` 表示同一资源承诺的互斥备选，同一条保障路径内不得混用。
- 同一资源承诺不能给两个项目：站点与资助容量全局核算，已确认预约由对应分配承接（`booking_cover`），不重复占额。

### 数据许可（licenses）
- `replaces` 串成修订链，链首为最新生效件；窗口内按 `issued` 取当天有效件，授权不能提前推定。
- 许可须同时覆盖工件、用途、站点与整个半开天数窗口；窗内晚到的许可从其签发日起生效。
- 换站时若新站无覆盖许可，进入 `switch_requests` 等待重新同意；补齐许可前同意会被拒绝。

### 站点报文与在途风险
- `submitted` 仅代表受理、`not_found` 无法证明零用量：二者都**不记账也不释放额度**，分配转 `at_risk` 并记录责任人与资助方。
- `finished` 才产生站账；`failed` 确认未发生算时才释放分配。
- `bill_adjustment` 经 `replaces` 改写同账行用量并留痕；`duplicate_of` 与同站账行核对属实时不产生新消费。
- 旧站迟到的完成/失败回执在换站后仍被处理，旧分配保持 `at_risk` 直到闭环。

### 站账核销（ledger）
- 一条真实站账行以 `station + charge_line` 全局唯一，最多核销一次；复用账行会报 `CHARGE_LINE_CONFLICT`。
- 无在效资助可挂的已发生消费进 `contested`，保留消费风险，不静默释放。
- 资助撤销（`grant_notices`）只挡未来承诺；撤销日前已获准且已发生、不允许抵消的算时按原资助责任挂账（`withdrawal.retained_under_original_grant`）。
- `requires_public` 的资助以**实际公开回执**为核销前提：仅公开许可、对团队内部交付、拟公开都不算；未达成则 `blocked_public`，公开回执到达后自动转 `settled`。

### 三方视图
- 课题组：自己的承诺、分配、运行、账行、交付，以及待补的换站同意、许可收窄预警、缺失公开回执。
- 数据出让方：自己签发的许可、许可支撑的站点使用、待同意的流转、成果公开状态。
- 资助人：自己各资助的额度/剩余/占用、分配、账行与仍需补齐的公开或账单证据。
- 所有状态变化写入只增的 `events`，可按项目复查。
