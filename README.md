# 公共算时项目、外发许可、跨站尝试与结算行

业务样本由合成记录组成，`records.json` 按收件来源分组，每条原始记录有 `id`。各组会保留晚到、部分确认或有争议的原始来件。

以整分钟为资助额度单位。`capacity` 是站点可承诺的窗口量。用途分别为 `prepare`、`compute` 和 `public`，缺少的用途不能推定。站点内部运行号只在各站内唯一，报单状态 `submitted` 仅代表受理，`not_found` 无法证明实际用量为零，`finished` 记站方完成。对账行以站标识和站账行号共同识别。额度窗口和可外发时段均为工作日序数的半开范围。

- `projects` 包含 `id`, `team`, `purpose`, `allow_switch`。
- `stations` 包含 `id`, `capabilities`, `window`, `capacity`。
- `segments` 包含 `id`, `project`, `requires`, `sites`, `quantity`, `purpose`。
- `licenses` 包含 `id`, `artifact`, `owner`, `purposes`, `sites`, `days`, `issued`。
- `grants` 包含 `id`, `sponsor`, `capacity`, `eligible`, `purpose`, `requires_public`, `differs_from`。
- `station_logs` 包含 `id`, `station`, `site_run`, `segment`, `status`, `day`, `usage`, `artifact`, `charge_line`。

使用 Node.js 22.23.4。`npm run records` 查看资料类别和数量，`npm run records -- projects` 查看一组原始内容，`npm test` 检查记录编号及引用。

`npm run reports` 在本机 8081 端口提供回报资料。`GET /reports/R1` 读取一条 `station_logs` 原始报文。`PORT` 可改监听端口。接口逐条提供原始事实，编号不存在时返回 404。

`bookings` 是合作方带来的原预约，提议尚未占用已确认权益。`lock` 是资助保留的日序范围。`grant_notices` 可撤回未来资助，仍有在途但无法确认用量的尝试还须核定发生日和原条款。`deliveries.received` 是接收方实际收到的时间，空值表示没有回执。仅有公开许可、对团队交付或提议公开均不能视作已经公开。站账更正通过 `replaces` 标识旧记录。

预约的 `window` 指本次确实相争的用量窗口。站点可补送原来的关闭回执，`duplicate_of` 是对方声明的原编号，还要与该站的实际尝试、账行及事实对照。
