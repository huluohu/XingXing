<p align="center">
  <img src="brand/final/migu-icon-256.png" width="96" alt="迷谷图标">
</p>

# 迷谷 MIGU · 自己的知识库，自己说了算

[![CI](https://github.com/huluohu/Migu/actions/workflows/ci.yml/badge.svg)](https://github.com/huluohu/Migu/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android%20%7C%20iOS%20%7C%20Web-blue)

像 Notion 一样好用的知识库，但数据在你自己手里。

- **客户端独立完整**：装上就能用，不注册、不联网，功能不阉割。
- **服务端可自托管**：部署在自己的服务器上，多用户、多端同步、分享协作，同样完整。
- **单机与联机是同一个工作区**：先单机用，之后绑上服务端就开启同步，不迁移、不重建；解绑后本地照常独立使用。

名字出自《山海经·南山经》招摇之山：「有木焉，其状如谷而黑理，其华四照，其名曰迷谷，佩之不迷。」发光之木，佩之不迷——存得下，找得回，正是迷谷。

## 能做什么

| 你想做的事 | 迷谷怎么做 |
|---|---|
| 写笔记、整理知识 | 块编辑器，斜杠菜单插入标题/列表/待办/表格/代码；`[[` 双链连起页面，页底自动列出反链 |
| 管项目、任务、书单影单 | 数据库四种视图：表格 / 看板（拖拽改状态）/ 日历 / 画廊，关联与汇总属性 |
| 找以前写过的内容 | 本地全文搜索，支持中文和拼音（全拼、首字母都行），断网也能搜，毫秒出结果 |
| 收藏网页和公众号文章 | 粘贴链接一键剪藏成页面，图片自动存附件，原文快照存档，链接失效也不怕 |
| 让 AI 帮你写、帮你答 | AI 写作（润色/扩写/翻译/续写/改语气/生成标题/摘要）+ 知识库问答带引用来源；用你自己的 API Key（BYOK）、本地 Ollama 或 LM Studio，每功能可单独选模型 |
| 让 AI 助手直接读写知识库 | 内置 MCP：Claude Code 等 AI 助手能搜索、读取、新建、更新你的页面，单机也能用 |
| 和家人/团队一起用 | 自托管服务端：多用户、四种角色、页面级权限、实时协作、评论、公开分享链接 |
| 从别家搬过来 / 随时离开 | 导入 Notion / 语雀 / 思源导出包（附对账报告）；单页导出 Markdown / HTML / PDF，全工作区导出 Markdown + CSV，随时带走，不锁数据 |

## 界面一览

|  |  |
|---|---|
| ![编辑器](docs/screenshots/editor.png) **编辑器**：页面树 + 块编辑，封面、属性、双链都在一页 | ![看板](docs/screenshots/kanban.png) **看板**：数据库拖拽改状态，另有表格/日历/画廊视图 |
| ![搜索](docs/screenshots/search.png) **搜索**：`Ctrl/Cmd+K` 唤起，中文、拼音都能找 | ![移动端](docs/screenshots/mobile.png) **移动端**：底部五槽导航，速记、搜索、新建一指直达 |
| ![AI 写作](docs/screenshots/ai-assist.png) **AI 写作**：选中文本润色/扩写/翻译，流式预览再落文 | ![评论](docs/screenshots/comments.png) **评论**：页面与块级评论，@成员、解决/重开 |

浅色 / 深色 / 暖纸 / 护眼四套主题可跟随系统；另有朱砂 / 深青 / 墨松 / 藏蓝 / 暖橙 / 紫棠六种 Logo 配色与对应配色主题，设置里可选，主题默认跟随 Logo 配色。

## 下载与安装

最新版在 [GitHub Releases](https://github.com/huluohu/Migu/releases/latest)（当前 v0.2.0）：

| 平台 | 下载 | 安装 |
|---|---|---|
| Windows | `migu_0.2.0_x64-setup.exe`（推荐）或 `migu_0.2.0_x64_zh-CN.msi` | 双击安装。暂未做代码签名，SmartScreen 提示时点「更多信息 → 仍要运行」 |
| macOS | `migu_0.2.0_universal.dmg`（Intel + Apple Silicon 通用） | 拖入「应用程序」。暂未 Apple 公证，首次被拦时右键点应用 →「打开」，或到「系统设置 → 隐私与安全性」点「仍要打开」 |
| Linux | `migu_0.2.0_amd64.AppImage` / `migu_0.2.0_amd64.deb` | AppImage：`chmod +x` 后直接运行；deb：`sudo dpkg -i` |
| Android | `migu_0.2.0_arm64-v8a.apk`（绝大多数手机）或 `migu_0.2.0_x86_64.apk` | 直接安装（允许「安装未知应用」）。正式签名。0.2.0 起为全新包名（app.migu），与旧版并存安装、读不到旧版数据：先在旧版「导出工作区」存 ZIP，再到新版「导入」选择该 ZIP |
| iOS | 暂无安装包，用 PWA | Safari 打开你自托管的 Web 版（或任意迷谷 Web 地址）→ 分享 → 添加到主屏幕，即可全屏使用 |
| Web / 自托管 | Docker 镜像 `ghcr.io/huluohu/migu` 或 `migu-web-v0.2.0.tar.gz` | 见下方「自托管部署」 |

## 自托管部署

一个容器跑完：Web 客户端、同步、多用户都在里面，数据库内嵌，**不需要单独装 PostgreSQL，也没有密码要改**。数据和附件都落在 `./data` 目录。

`docker-compose.yml`：

```yaml
services:
  migu:
    image: ghcr.io/huluohu/migu:latest
    container_name: migu
    restart: unless-stopped
    ports:
      - "3210:3210"
    environment:
      TZ: Asia/Shanghai
      # ALLOW_REGISTRATION: "1"   # 持续开放注册；不设则首个用户注册后自动关闭（邀请仍可注册，管理员后台也可开关）
      # ALLOW_PRIVATE_WEBHOOKS: "1"   # 允许 Webhook 指向内网（如同局域网 n8n）；默认拒绝内网/元数据地址防 SSRF
      # TRASH_RETENTION_DAYS: "30"   # 回收站保留天数，超期自动清理；0=关闭（管理员后台也可调）
      # PUBLIC_URL: https://migu.example.com   # 公网访问时填你的域名，分享链接用
      # TRUST_PROXY: "1"   # 套了可信反向代理才开（默认不信任 X-Forwarded-*；也可填跳数/代理 IP 列表）
    volumes:
      - ./data:/app/data
```

```bash
docker compose up -d                          # 启动，浏览器打开 http://<服务器>:3210
docker compose pull && docker compose up -d   # 升级，数据在 ./data 里不会丢
```

- **备份**：停服后拷走整个 `./data` 目录即可，恢复时放回原处再启动。
- **公网访问**：请套 HTTPS 反向代理（Nginx/Caddy/Cloudflare Tunnel 均可），把 `PUBLIC_URL` 填成你的域名，并设 `TRUST_PROXY=1`（默认不信任 `X-Forwarded-*` 头，直连暴露时伪造头可污染分享/邀请链接与限速判定；只在反代确实会覆写这些头时开启）。
- 多实例/大并发才需要外部 PostgreSQL，属可选升级，见仓库 `docker-compose.yml` 的 scale profile 说明。触发条件：并发编辑 >5 人、工作区 >5 万页、或需要多实例共用一库；个人/小团队单机用默认内嵌库即可。连接池默认 10（`PG_POOL_MAX` 可调）。
- **内嵌库迁外部 PostgreSQL**：先停服，再一条命令迁移（先备份源目录、附件逐个 sha 对账、全表单事务复制失败整体回滚、自动重建搜索索引并出对账报告；目标库须为空）：

  ```bash
  node apps/server/dist/migrate-to-pg.js --to postgres://用户:密码@主机:5432/migu \
    --from-pglite ./data/pglite --attachments ./data/attachments
  ```

  成功后把 `DATABASE_URL` 指向目标库再启动；源目录与备份（`./data/backup-before-pg-migration-*`）确认无误后再自行清理。

**附件存 S3 兼容对象存储（可选，默认本地）**：服务端附件默认存 `./data/attachments`。想把附件字节放进 R2 / OSS / COS / MinIO / AWS S3，在 compose 的 app 环境变量里配置（桶须预先建好，凭据只走环境变量、不进数据库）：

| 变量 | 说明 |
|---|---|
| `S3_BUCKET` / `S3_ACCESS_KEY` / `S3_SECRET_KEY` | 三者齐全才启用；缺一按未配置运行（附件存本地） |
| `S3_ENDPOINT` | R2：`https://<account>.r2.cloudflarestorage.com`；OSS：`https://oss-cn-hangzhou.aliyuncs.com`；COS：`https://cos.ap-guangzhou.myqcloud.com`；MinIO：`http://minio:9000`；AWS 不填 |
| `S3_REGION` | R2 填 `auto`，OSS/COS 填桶所在地域，MinIO/AWS 默认 `us-east-1` |
| `S3_PUBLIC_URL` | 可选。公开桶/自定义域名直链前缀；填了读取走直链——等同公开链接，知道链接的人都能看，私有桶不要填 |
| `S3_FORCE_PATH_STYLE` | 可选。`1`=path-style、`0`=virtual-hosted；不填时 MinIO 类自建自动 path-style，云厂商自动 virtual-hosted |

启用后新附件（含剪藏图片）进桶，读取现签 1 小时预签名 URL，页面权限与分享规则不变；上传失败自动回退本地并标记待同步，服务端定期重试。存量附件在设置页「存储」面板一键迁移（本地↔S3 双向，逐个校验哈希后切换，不先删源，源副本可在一键清理里回收）。正文引用始终是本站附件 id，换后端不改文；导出工作区 ZIP 默认把附件（含 S3 附件）打包进 `assets/`，失败逐项附报告。注意 OSS/COS 有出口流量费，R2 免出口费；建议用只限该桶的受限子账号密钥。

**单机图床（可选，默认本地）**：不连服务端也能把图片存到自己的图床——设置页「图床」可配置多套并选工作区默认：S3 兼容对象存储（客户端直连、内容寻址去重、私有桶预签名读取或公开直链）、兰空 Lsky Pro、通用自定义上传接口（URL+字段名+请求头+JSON 路径）、PicGo/PicList 本地服务（默认 http://127.0.0.1:36677 可改，复用 PicGo 已配置的全部图床、凭据由 PicGo 自管零保管；仅桌面/本机可用，Web 联机形态因浏览器访问不了你电脑的 localhost 明示不可用）。正文始终只写附件引用，换图床/迁回本地不改文；上传失败自动回退本地待同步；双写留底默认开（本地留副本，离线可看、外链失效可切回，缓存可清）。外链模式图片是公开链接，启用时会强提示，私有/受限页面的图片自动分流本地或 S3、不走外链。密钥与 Token 只存本机、掩码显示，永不上传服务端，绑定服务端也不随同步带走。存量附件（含旧正文内嵌图）可在图床面板批量迁移（哈希校验、失败续跑、不先删源）；导出 ZIP 默认把外置附件下载打包，失败逐项附报告，也可保留外链展开。浏览器版直连 S3/图床需对方配 CORS，桌面版不受限。真实图床（各云厂商/真实兰空/真实 PicGo）尚未逐一实测，配置后请先用面板的「测试连接」真上传小图验证。

部署好后，在客户端侧栏「连接 / 绑定服务端」登录，即可把本地工作区绑上去开启多端同步；也可以直接用浏览器打开服务端地址当 Web 版用。

## 数据与退出

- **数据存哪**：单机版存在你设备本地——桌面版默认放在用户目录下的 `Migu` 文件夹（`~/Migu`，首次使用也可自选目录；老版本数据在旧默认位置的，升级后会弹窗问你要不要迁移过去，不会静默搬家，暂不迁移就继续用旧位置），之后在设置 → 存储里可迁移或指向已有数据目录，重启生效、原目录保留不删；移动端在系统沙盒；自托管版存在你服务器的 `./data`。迷谷没有云端账号体系，你的数据不经过任何第三方服务器。
- **随时带走**：导出时先选保存位置（桌面版弹系统保存对话框；Web 版支持的浏览器同样先选位置，不支持的按浏览器下载保存，位置由浏览器决定，可在浏览器设置里开启下载前询问）。侧栏「导出工作区」生成 ZIP——每页一个 Markdown 文件（目录镜像页面树，双链写成 `[[标题]]`）、数据库另有 CSV（Excel 可直接开）、图片（含 S3 后端附件）抽到 `assets/` 相对引用，打包失败逐项附报告。解压后用任意 Markdown 阅读器（Typora/Obsidian/VS Code）即可完整打开，不依赖迷谷。
- 导出不包含：回收站页面、评论、版本历史、权限/分享链接、账号与 API Key；外链图片保持原链接。
- **AI 数据去向**：AI 功能默认关闭；开启后内容只发往你自己配置的接口（你的 API Key 或本地 Ollama），Key 只存本机。单机/桌面端直连供应商；联机 Web 版因浏览器跨域限制，请求经你自托管的服务端转发，Key 只随请求经手、不落库、不记日志。

## 常见问题

**要注册吗？**
单机版不用，装上就写。自托管版在你自己的服务器上注册账号（第一个注册的是管理员）；默认首个用户注册后自动关闭开放注册，后续用户走邀请链接，或管理员在后台打开注册。

**要付费吗？**
不要。客户端完整免费，自托管不限用户数、不限设备数，没有座位墙。AI 功能用你自己的 Key，费用是你和模型服务商之间的事。

**和 Notion 有什么区别？**
用法相近：页面树、块编辑、数据库、双链。区别在数据归属——Notion 的数据在它的云上，迷谷在你设备或你的服务器上，离线可用，导出是开放格式。迷谷还内置 MCP，AI 助手可以直接读写你的知识库。

**离线能用吗？**
能。单机版完全离线；联机版离线可编辑，重连后自动合并，多人改同一页也不会互相覆盖。

**数据安全吗？**
数据在你手里，备份就是拷一个目录。服务端支持页面级权限（私有页连管理员都看不到）、公开分享可设密码和过期时间、API Key 可限定只读和工作区。

**能导入 Notion / 语雀 / 思源的数据吗？**
能。Notion 导出 ZIP 后导入，页面、数据库（CSV）会转换进来；语雀知识库导出包（Markdown + 附件）、思源 .sy 包 / Markdown 包也能导入，页面树与附件一并进来。导入后都给对账报告，成功、失败、跳过逐项列明。

## 还在规划中（现状说明）

下面这些还没做，写在这里免得你按图索骥找不到：通行密钥 / OIDC 登录
（现状邮箱+密码）、桌面自动更新
（现状手动下载新版）、块级引用/嵌入（现状页面级双链）、Skill 宿主执行与
官方技能库（现状技能页只作页面、官方 Skill 包给外部 Agent）、定时自动化
（现状只有数据库触发器）、浏览器扩展（现状书签小书签+粘贴链接剪藏）、
管理员配额、pgvector（现状向量 JSON 落库余弦排序）、jieba 分词
（现状汉字 bigram+拼音）、AI 整理辅助与 Agent 任务、RAG 检索范围可选
（现状全工作区）。细节与口径见 [docs/product.md](docs/product.md) 与
[docs/ai-integration.md](docs/ai-integration.md) 的「现状/规划」标注。

## 开发

架构、产品设计与各专题文档见 [`docs/`](docs/)；更新记录见 [CHANGELOG.md](CHANGELOG.md)。本地开发：`npm install && npm run dev`。

## 许可证

[MIT](LICENSE) — 可自由使用、修改、分发与二次开发，仅需保留版权与许可声明。
