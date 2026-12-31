# 错误处理口径与静默吞错审计（P2）

## 人话映射

- 全局映射在 `apps/client/src/errors.ts`：`humanizeError(e, fallback?)`。
- 英文原始错误（`Failed to fetch`、HTTP 状态、服务端/第三方英文
  message）不直出 UI，按分类映射：网络 / 登录失效 / 无权限 /
  不存在 / 冲突 / 校验 / 服务端 / 未知；错误码以「（错误码 HTTP
  403）」保留句尾，toast 里小字渲染。
- 已是中文的业务错误原样保留（服务端 message 多为中文人话）。
- 带状态码的错误在抛出点附 `status`（`storage/api.ts`、
  `InviteAccept`），供映射分类；AI/MCP 上游英文错误在
  `ai/client.ts`、`ai/mcpClient.ts` 抛出点先映射。
- 公式/Mermaid 语法错误显示「语法有误，请检查源码」，不直出
  KaTeX/Mermaid 英文报错。

## 静默吞错审计销账

口径：用户可见的失败必须出声（toast/状态）；内部降级不打扰用户
但必须留日志（`logDegraded` → console.warn，带作用域）；纯解析
回退（URL/JSON 解析失败走默认值）经审计保留，不算吞错。

### 补 toast（用户可见失败原被吞）

| 位置 | 原状 | 现状 |
|---|---|---|
| SharePanel 复制链接 | clipboard 失败仍显示「已复制」 | 失败 toast「复制失败，请手动复制链接」，不显示已复制 |
| Whiteboard 删除元素同步 | `.catch(() => {})` | toast「白板删除同步失败」 |
| PdfViewer 批注载入 | `.catch(() => {})` | toast「批注载入失败」 |
| AutomationPane 选库拉定义 | `.catch(() => {})` | toast「数据库定义载入失败…」 |
| DatabaseView 关联库载入 | 空 catch | toast「关联数据载入失败…」+ 日志 |
| SettingsPanel 管理员信息 | 全部吞掉隐藏页签 | 403（非管理员）预期隐藏；其余 toast |

### 补日志（内部降级原静默）

- 本地镜像全线（`storage/linked.ts`）：fire-and-forget 镜像统一走
  `bg()` 留日志；评论/白板/PDF 镜像跳过、全量镜像离线失败、
  镜像删页/删模板失败均留痕。
- 评论实时刷新/载入、成员拉取、反向链接载入（`App.tsx`）。
- 回收站超期单页清理失败（`trash.ts`）；SW 注册失败（`pwa.ts`）；
  搜索索引更新失败（`storage/idb.ts`、`storage/tauri.ts`）；
  解绑前镜像/登出通知失败（`ServerConnect`）。
- AI 配置/MCP 配置保存失败（存储不可用）、RAG 索引更新/残留清理/
  关键词检索失败、自动化规则定义读取失败。
- 登录态刷新、文档种子化 claim、附件地址解析、离线队列损坏/重放
  失败（`storage/api.ts`）；绑定上行 Y.Doc 转换、评论/白板读取
  失败（`sync/bind.ts`，该页对应数据未上行有据可查）。
- 同步坏帧、PDF 大纲解析失败：`console.debug` 留痕不刷屏。

### 审计保留（解析回退，非吞错）

- URL 解析失败回退原文（来源链接、AI host）；JSON 解析失败走
  默认配置/空列表（收藏、AI/MCP 配置、会话、队列外层已另行留痕）。
- 代码高亮失败回退转义原文；流 reader 已释放、PDF 渲染任务取消
  的 noop catch；标题保存失败已有 toast + 自动重试 + 保存状态。
- `resp.json().catch(() => ({}))` 类：非 JSON 响应体按空对象走
  状态码分支，错误由状态码映射出声。
