# 训记只读 MCP 服务

这是一个部署在 **Cloudflare Workers**、使用 **Cloudflare Access for SaaS（OIDC）** 认证的第三方训记远程 MCP 服务。它只读取训练、饮食和身体数据，不提供任何写入、同步或模板功能。

> 本项目不是训记官方运营的 MCP 服务。部署者需自行负责 Cloudflare 配置、训记 API Key 和访问策略。

## 功能范围

服务只注册以下四个业务工具：

| 领域 | MCP 工具 | 能力 |
| --- | --- | --- |
| 训练 | `xunji_get_training` | 按指定日期读取训练；可选完整数据，包括 RPE、备注、未完成组、递减组及心率摘要 |
| 最近训练 | `xunji_get_latest_training` | 基准日及之前 6 天内，从近到远查找最近一个有训练的日期，返回该日全部训练 |
| 饮食 | `xunji_get_food` | 按明确日期范围读取食物、份量和接口提供的营养明细 |
| 身体数据 | `xunji_get_body` | 按日期范围和指标类型读取身体数据，支持分页 |

四个工具均声明为只读、非破坏性、幂等操作。

明确不支持：

- 训练、饮食或身体数据的新增、更新、删除和写回
- 个人训练模板读取、同步或修改
- 官方训练计划查询
- 食物搜索、自定义食物和饮食模板
- 写入预览、确认令牌、mutation 或自动同步

## ChatGPT 直接调用（无需加载 skill）

连接 MCP 服务并完成 Cloudflare Access 登录后，ChatGPT 可通过 `tools/list` 获取四个工具的用途、参数、结果解释和错误处理规则；不需要先读取本仓库的 skill 快照，也不需要在聊天中提供 API Key。原 API 文档仅作为开发参考，不是运行时依赖。

调用所需信息直接放在工具描述和参数 Schema 中，不依赖额外的 Resource、Prompt 或服务级说明。工具名称、认证方式和成功返回数据格式保持兼容。服务端继续负责参数校验、只读接口访问和凭据保护；训练和饮食使用下述历史缓存，客户端仍需遵守结果复用、限频等待和分析规则，服务端不自动翻页。

示例问题：

- “读取昨天的训练”：换算用户时区日期，查询一天的训练。
- “查看那天的 RPE 和心率”：使用 `include_full_data: true`。
- “汇总最近三天的饮食”：查询明确日期范围，避免重复累计汇总和明细。
- “看看这个月体重和腰围变化”：使用 `types: ["weight", "weist"]`，按需分页。

身体接口的 `latest` 日期范围语义尚未由上游文档明确，应核对记录日期，不能直接视作范围内最新值。饮食允许边界由当前服务按 UTC 日期计算；超范围错误给出准确边界，拆分查询不能绕过限制。

协议测试验证 `tools/list` 中的说明、参数默认值、范围、指标枚举以及未认证调用的拒绝行为。真实 ChatGPT 的工具选择仍需客户端验收：在已连接服务的新会话中，不加载外部 skill，尝试以上问题，并检查空记录、限频、超范围和部分分页结果是否被正确解释。自动测试不等同于真实聊天或线上凭据验证。

## 数据接口

### 训练

`xunji_get_training` 调用训记训练读取接口，输入：

```json
{
  "datestr": "2026-10-22",
  "include_full_data": false
}
```

`datestr` 必须是 `YYYY-MM-DD`。需要 RPE、备注、未完成组、递减组或心率摘要时，将 `include_full_data` 设为 `true`。

### 最近训练（最多回溯 7 天）

`xunji_get_latest_training` 输入：

```json
{
  "as_of_date": "2026-10-25",
  "include_full_data": false
}
```

`as_of_date` 必填，由客户端按用户时区确定；范围包含该日及之前 6 天。从近到远串行调用现有按日接口，找到非空 `res.trains` 即停止，返回该日全部训练，不处理同一天训练之间的先后顺序。最多 7 次上游请求，未新增官方 API，也不承诺减少上游请求或限频风险。

结果包含 `start_date`、`end_date`、`checked_dates`（已尝试日期）、`matched_date`、`found`、`search_complete` 和 `res`。`search_complete: true` 表示已确定查找结论，不代表扫描了全部 7 天；`found: false` 仅表示这 7 天内无记录，不推断更早历史。遇到认证、限频、网络或响应错误立即停止并返回 `isError: true`，文本中的 JSON 包含 `failed_date`、`checked_dates`、`search_complete: false` 和错误提示；不得跳过错误日期，也不自动重试。

### 饮食

`xunji_get_food` 输入：

```json
{
  "start_date": "2026-10-20",
  "end_date": "2026-10-22",
  "include_detail": true
}
```

开始日期不能晚于结束日期。查询范围限制为调用当日之前一年到之后三个月；单日查询时传入相同的开始和结束日期。

饮食明细在 `res.days[].foods.records[]`。每条记录新增 `totalCal: number | null`，表示实际摄入总热量（kcal，四舍五入保留两位小数）：

```text
totalCal = 实际摄入克数 / 100 × ntr.cal
```

例如 120 g、276 kcal/100 g 的贝果，`totalCal` 为 `331.2`。`amount`、`ntr.cal` 支持非负有限数值或十进制数字字符串；零是有效值，空字符串和无效值不当作零。单位 `g`/`克` 直接计算；其他单位仅匹配 `ntr.foodUnit[]` 的相同 `unit`，使用明确的每单位 `gram`，不猜测大小、密度或相似单位。`count` 缺省或为 1 时可换算，其他值因文档未明确关系不换算；缺失、无效或冲突的换算均返回 `null`。

原有字段和 `ntr.foodUnit` 全部保留，已有的记录级 `totalCal` 也不覆盖。历史兼容字段 `cals` 不参与计算；每日 `res.days[].totals.totalCal` 保持上游值及其含义，不用新增明细字段重新计算覆盖。上游营养异常（例如脂肪超过 100 g/100 g）保留原值，不静默修正，也不额外添加数据质量标记。未返回明细时不构造记录。

### 身体数据

`xunji_get_body` 输入：

```json
{
  "start_date": "2026-10-01",
  "end_date": "2026-10-22",
  "types": ["weight", "bodyfat"],
  "include_latest": true,
  "include_records": true,
  "limit": 500,
  "offset": 0
}
```

省略 `types` 时读取全部指标。`records` 按日期倒序返回；`latest` 是各类型最新记录；`by_type` 按类型归组。体重单位为 kg，体脂率为 %，围度为 cm。腰围字段沿用官方历史拼写 `weist`。

身体指标属于个人健康数据，调用方应谨慎描述趋势，不应据此进行医疗诊断。

## 历史数据缓存

训练及饮食按需使用 Cloudflare D1，身体数据保持实时上游查询。边界固定按服务端 **Asia/Shanghai** 日期计算：T-0、T-1、T-2 查询上游，**T-3 当天及更早**允许缓存。例如上海日期为 12 月 2 日时，11 月 29 日及更早允许缓存；latest training 的 `as_of_date` 不决定缓存边界。

每行保存一个日期、数据类型和有效参数版本的完整业务 JSON；训练的完整数据选项和饮食的明细选项分别隔离。`fetched_at` 为 Unix 毫秒，仅供排查。不设置 TTL，不预先同步，也不自动更新或删除历史缓存；正常空结果也会缓存。训练保存完整 `res`；饮食保存每日对象，无记录日保存 JSON `null`，区别于不存在缓存行。`totalCal` 等本地派生字段在读取后计算，不存储派生结果，上游原有字段及每日汇总保留。

饮食合并连续的实时日期和未命中日期回源，按日期升序合并每日对象；已验证的 v1 范围字段为 `schema`、`schema_version`、`start_date`、`end_date`、`window`、`days`，其中日期和 `window` 根据当前请求及现有 UTC 查询边界重建。发现额外范围字段、重复或乱序日期、不兼容结构时，不将其拆分写入；若已使用部分缓存，则重新查询原始完整范围并原样返回，可能额外产生一次请求及限频。上游请求失败立即停止，不重试或把错误存为空记录。

登录、参数和饮食日期范围检查先于缓存读取。命中直接返回，不请求上游检查 Key 或会员状态；被 Access 放行的用户均可读取同一账号的缓存。历史修改、删除或补录不会自动反映，重复调用工具也不能强制刷新，需维护者先手动失效。更换训记账号前必须清空全部缓存或切换数据库。

D1 未绑定、读取故障、损坏或不兼容缓存会回源；写入失败仍返回正常上游结果。写入前脱敏已知凭据及凭据字段，并按 UTF-8 检查单行大小（含键列并预留行开销），超过 [D1 的 2,000,000 bytes 限制](https://developers.cloudflare.com/d1/platform/limits/)时跳过写入。

### 手动失效

仅维护者通过 D1 管理操作失效，不新增 MCP 工具或 HTTP 入口。先核对目标数据库和日期；以下命令操作远程缓存，删除条件覆盖所有参数版本，下次查询重新获取并完整保存每日对象：

```sh
# 单日训练：同时删除普通/完整数据及历史 schema 版本
npx wrangler d1 execute xunji-mcp-d1 --remote --command "DELETE FROM xunji_cache WHERE data_type = 'training' AND data_date = '2026-11-29'"
# 饮食日期范围：同时删除有/无明细及历史 schema 版本
npx wrangler d1 execute xunji-mcp-d1 --remote --command "DELETE FROM xunji_cache WHERE data_type = 'food' AND data_date BETWEEN '2026-11-27' AND '2026-11-29'"
# 更换训记账号前清空全部历史数据
npx wrangler d1 execute xunji-mcp-d1 --remote --command "DELETE FROM xunji_cache"
```

本地验证时将 `--remote` 换成 `--local`。失效与正在进行的查询应错开，避免请求将失效前已取得的数据重新写回。

## 架构与认证

- **Cloudflare Workers** 托管 `/mcp` Streamable HTTP 端点。
- **Cloudflare Access for SaaS** 提供 OIDC 登录和访问控制。
- **Workers OAuth Provider** 向 MCP 客户端提供授权、令牌和客户端注册端点。
- **Cloudflare KV（`OAUTH_KV`）** 保存 OAuth 状态和令牌数据。
- **Cloudflare D1（`xunji-mcp-d1`）** 保存单账号训练及饮食历史业务数据。
- 三个独立的训记 Worker Secret 分别访问固定的官方读取接口。

当前是单个训记账号的个人实例：同一 Worker 配置一组个人训记 Key，所有被 Access 策略放行的用户共用这组凭证。因此只应允许本人或明确受信任的用户登录。

## API 文档快照

[xunji-all-skills_20261023.md](./docs/xunji-all-skills_20261023.md) 是从训记 App 导出的完整 skill／Open API 说明快照，包含本项目没有实现的写入和模板接口。保留该文件只为核对官方接口，不表示这些能力已被实现或授权。

本项目只需要：

| Secret | 用途 |
| --- | --- |
| `XUNJI_TRAIN_API_KEY` | 训练记录查询 |
| `XUNJI_FOOD_API_KEY` | 饮食记录查询 |
| `XUNJI_BODY_API_KEY` | 身体数据查询 |

不需要模板 Key 或食物搜索 Key。

## 部署配置

### Cloudflare 资源

将仓库导入 Cloudflare Workers，或使用 Wrangler 部署。部署前检查 `wrangler.jsonc`：

- Worker 名称与实际项目一致。
- 创建自己的 KV namespace，并将其绑定为 `OAUTH_KV`。
- 不要复用仓库示例中的 KV namespace ID。
- 创建或选择自己的 D1 数据库，将其绑定为 `xunji-mcp-d1`，填写对应 `database_id`，不要复用示例 ID；OAuth 仍使用原 KV。

在 Cloudflare Access 中配置 Access for SaaS OIDC 应用和登录策略。生产回调地址为：

```text
https://<worker-name>.<subdomain>.workers.dev/callback
```

本地开发可使用 `http://localhost:8788/callback`。

### Worker Secrets

认证配置：

| Secret | 内容 |
| --- | --- |
| `ACCESS_CLIENT_ID` | Access for SaaS Client ID |
| `ACCESS_CLIENT_SECRET` | Access for SaaS Client secret |
| `ACCESS_TOKEN_URL` | OIDC Token endpoint |
| `ACCESS_AUTHORIZATION_URL` | OIDC Authorization endpoint |
| `ACCESS_JWKS_URL` | OIDC JWKS endpoint |
| `ACCESS_ISSUER` | Access for SaaS OIDC 配置或 discovery 元数据中的完整 issuer，必须精确匹配 |
| `COOKIE_ENCRYPTION_KEY` | 高强度随机密钥 |

`ACCESS_ISSUER` 必须来自可信的 Access for SaaS 配置或 OIDC discovery 元数据，不能从待验证 Token 推导，也不要用 Token/JWKS endpoint 代替。尾部斜杠等差异会导致校验失败。已有部署升级前必须新增此 Worker Secret；本地填入 `.dev.vars`。

ID Token 使用 `jose` 和配置的远程 JWKS 校验，只接受 `RS256` 和存在且匹配的 `kid`。校验 issuer、包含 `ACCESS_CLIENT_ID` 的 audience（字符串或字符串数组）；多 audience 时必须有匹配的 `azp`，单 audience 若有 `azp` 也必须匹配。`exp`、`iat` 必填，`nbf` 可选，时间允许 30 秒偏差；拒绝超出偏差的过期、尚未生效或未来签发 Token。`sub`、`email` 必须为非空字符串；`name` 可省略并回退至 email，提供时必须为非空字符串。认证失败统一返回安全错误，不返回或记录 Token、身份数据或上游错误正文。

#### 获取训记 API Key

打开训记 App，依次进入 **我的 → 数据导入和导出**，申请本服务所需的训练、饮食和身体数据 Key，然后分别配置为对应的 Worker Secret：

| 训记 Key | Worker Secret |
| --- | --- |
| 训练数据 Key | `XUNJI_TRAIN_API_KEY` |
| 饮食数据 Key | `XUNJI_FOOD_API_KEY` |
| 身体数据 Key | `XUNJI_BODY_API_KEY` |

三个 Key 分别用于对应的数据查询，请勿混用；无需申请模板 Key 或食物搜索 Key。

Key 只填写原始值，不添加 `Bearer ` 前缀，不要写入仓库、聊天、工具参数或 `wrangler.jsonc`。

### 部署

```sh
npm install
npx wrangler d1 migrations apply xunji-mcp-d1 --remote
npm run deploy
```

升级现有部署时先在已核对的数据库上执行迁移，再部署 Worker。[迁移](https://developers.cloudflare.com/d1/reference/migrations/)位于 `migrations/`，仅创建缓存表，不读取或修改训记记录。未应用迁移时缓存查询会回退上游，不能视为缓存已启用。

MCP 地址：

```text
https://<worker-name>.<subdomain>.workers.dev/mcp
```

连接并完成 Cloudflare Access 登录后，工具列表中应当只出现四个训记工具。

## 本地开发与验证

```sh
npm install
cp .dev.vars.example .dev.vars
npx wrangler d1 migrations apply xunji-mcp-d1 --local
npm run dev
```

验证：

```sh
npm test
npm run type-check
npx wrangler deploy --dry-run
```

自动测试使用合成数据及本地 D1，不读取或修改真实训记记录；覆盖上海日期边界、命中及缺口合并、参数隔离、空结果、故障回退、脱敏、超大行和全参数失效。本地测试不等同于远程 Workers + D1 验收。

## 安全和错误处理

- API Key 只从 Worker Secret 获取并通过 `Authorization: Bearer` 请求头发送。
- 请求只发送至代码中固定的训记 HTTPS 读取接口。
- 使用手动重定向模式并拒绝上游重定向，避免转发凭证。
- 支持 JSON 和 gzip 响应，包括缺少压缩响应头的 gzip 数据。
- 设置请求超时和 10 MiB 解压上限。
- 不输出 API Key、上游原始异常或私人错误正文。
- 不自动重试失败请求；遇到限频时遵守接口返回的等待时间。
- 查询结果会进入调用方 AI 客户端的会话上下文，后续保存与处理受该客户端的数据政策约束。

## 开发与致谢

本仓库基于 Cloudflare 官方示例项目开发，实现了部分训记（Xunji）MCP 服务能力。

- 感谢 Cloudflare 提供基础设施和示例项目。
- 感谢训记提供 API 接口和原始 skill 文档。
- 感谢 G老师（ChatGPT）提供技术支持；本仓库代码均由 G老师根据项目维护者提出的需求编写，项目维护者负责配置、部署和实际使用验证。

## 许可证

本项目代码采用 [MIT License](./LICENSE)，允许使用、修改、分发和商用；分发时须保留版权及许可声明。软件按原样提供，不作担保。

本项目基于 Cloudflare 官方的 [remote-mcp-cf-access 示例](https://github.com/cloudflare/ai/tree/e64009349c9af37cd3820a16ff4448103148b0f1/demos/remote-mcp-cf-access) 开发，保留其 MIT 许可证和 `Copyright (c) 2025 Cloudflare, Inc.` 声明；本项目新增代码的版权署名为 `Copyright (c) 2026 loke-duan`。

第三方依赖遵循各自许可证。[训记 API 文档快照](./docs/xunji-all-skills_20261023.md) 不纳入本项目的 MIT 授权，相关权利归原权利人所有。代码许可不授予训记 API 或 Cloudflare 服务的访问权限，使用者仍需自行配置凭据并遵守相关服务条款。

## 参考资料

- [Cloudflare：Secure MCP servers](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/)
- [训记 App skill／Open API 说明（2026-10-23）](./docs/xunji-all-skills_20261023.md)
