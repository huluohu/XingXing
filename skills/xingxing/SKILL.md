---
name: xingxing
description: 操作狌狌 Xingxing 知识库（本地优先、类 Notion）：通过 MCP 搜索、读取、新建、更新页面，查反向链接与数据库行。用户提到狌狌、Xingxing、知识库里的页面/笔记，或要求把内容存进/从知识库取时使用。
---

# 狌狌 Xingxing 知识库

狌狌是本地优先知识库：桌面端单机完整可用，绑定自托管服务端后多端同步。
外部 Agent 通过 MCP 操作它，两种连接方式工具集完全一致：

| 方式 | 适用 | 鉴权 |
|---|---|---|
| 远程 MCP（Streamable HTTP） | 联机工作区、云端 Agent | API Key（Bearer），scope 只读/读写，可限定工作区 |
| 本地 MCP（stdio） | 桌面端本地工作区、单机模式 | 免鉴权，只绑本机标准输入输出 |

集成全档开放，不锁付费墙；自托管与官方云同一端点。

## 连接配置

### 远程（服务端 /mcp + API Key）

在狌狌设置「集成/MCP」页签能看到远程地址，在「API Key」页签生成 Key
（只读 Key 只能查，读写 Key 才能建页/改页；建议限定单个工作区、最小权限）。
Claude Code / Cursor 等通用 `mcpServers` 配置：

```json
{
  "mcpServers": {
    "xingxing": {
      "type": "http",
      "url": "https://你的服务端域名/mcp",
      "headers": { "Authorization": "Bearer xxk_你的APIKey" }
    }
  }
}
```

Claude Code 也可一条命令添加：
`claude mcp add --transport http xingxing https://你的服务端域名/mcp --header "Authorization: Bearer xxk_你的APIKey"`

### 本地（桌面端 stdio）

桌面端内置，命令 `xingxing mcp` 直连本地工作区，不注册、不联网也能用：

```json
{
  "mcpServers": {
    "xingxing": { "command": "xingxing", "args": ["mcp"] }
  }
}
```

`xingxing` 不在 PATH 时把 `command` 换成桌面端可执行文件的完整路径。
特殊情况可用 `xingxing mcp --db <数据库路径>` 指定本地库文件。

## 工具

| 工具 | 用途 |
|---|---|
| `search_pages` | 全文搜索（中文分词+拼音），返回 pageId/标题/摘要。找页面先用它 |
| `list_pages` | 页面树列表（id/标题/kind/parentId），`parentId: null` 只看根级 |
| `get_page` | 读一页全文，Markdown 返回，首行 H1 为标题，双链为 `[[标题]]` |
| `create_page` | 新建页面：`title`、`markdown` 正文、可选 `parentId`、`kind`（page/skill/database） |
| `update_page` | 改页：`mode: "append"` 文末追加 / `"replace"` 整页替换，可选 `title` 改名 |
| `get_backlinks` | 谁引用了本页（双链来源与片段） |
| `query_database` | 查数据库行：`databaseId` 或 `name`（数据库标题）定位，单选/多选已解析为选项名 |
| `append_blocks` | 文末追加块：`pageId` + `markdown` |
| `update_block` | 按 `blockId` 改单块（id 来自 `get_page` 结构化结果的 `blocks`） |
| `create_database_row` | 给数据库加行：`databaseId`/`name` + `title` + `values`（按属性名，单选填选项名）+ 可选 `markdown` 行页正文 |

远程连接时各工具可传 `workspaceId`；Key 已限定工作区时传别的会被拒绝，
不传则用 Key 限定或账号默认工作区。

## 搜索礼仪

- **不要臆造 pageId**：id 一律来自 `search_pages` / `list_pages` 的结果。
- 先搜再读：用 `search_pages` 定位（中文词、拼音全拼/首字母都行），
  命中多时看摘要挑，拿不准就把候选列给用户，不要闷头读一堆全文。
- 搜不到先换词（同义词、缩写、拼音）再下结论；仍没有就明说没有，
  不要拿相近页面冒充。
- 私有/受限页面对无权 Key 不可见，搜不到不等于不存在——如实转述即可，
  不要试图绕过权限。

## 写入规范

- **写入进版本历史**：`create_page` 存初始版，`update_page` 存改前版，
  改坏了用户能从版本历史回滚。但这不是乱写的理由：`replace` 是整页替换，
  动手前先 `get_page` 读全文，保留用户原有内容与结构，只改该改的；
  增补内容优先 `append`。
- 正文用 Markdown：标题层级、列表、待办 `- [ ]`、引用、代码块、表格都支持。
  `create_page` 未给 `title` 时正文首个 H1 作标题；`update_page` 的首个 H1
  保留为正文标题，改名必须显式传 `title`。
- 双链写 `[[页面标题]]`：命中已有页自动成链，没命中保留原文——
  所以引用前先确认目标页存在（搜一下），标题要写准。
- 新建前先搜有没有同名/同主题页，避免重复建页；有就更新旧页。
- 标题起得能被搜到：具体名词在前，不要「笔记」「整理」这类空标题。
- 一次写入一件事：长内容分小节，不要把多个主题塞进一页。
- 写完向用户汇报：建了/改了哪页（标题+id）、改了什么；
  只读 Key 写入会被拒绝，遇到拒绝就告诉用户换读写 Key，不要反复重试。

## 技能页

工作区里 `kind: "skill"` 的页面是技能页（Agent Skills 格式）：
frontmatter（`name`/`description`）+ 触发场景/步骤/输出格式。
用 `create_page` 传 `kind: "skill"` 可新建；读技能页和普通页一样 `get_page`。
