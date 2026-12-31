# 狌狌 Xingxing v0.1.1

首个正式版本。类 Notion 的知识库：**客户端独立完整、不依赖服务端，
装上就能用、不注册不联网功能不阉割**；服务端同样完整，多用户、
权限、分享、多端同步，自带 Web 客户端，可自托管。单机与联机是
同一工作区两种状态，绑服务端开启同步不迁移数据，解绑本地照常独立使用。

## 本版亮点

- 单机完整：页面树、块编辑、双链 `[[`/`@` 与反链、中文全文搜索
  （bigram+拼音，Cmd+K）、数据库四视图（表格/看板/日历/画廊）+
  关联/汇总、多主题、版本历史、模板、导入导出（Markdown/HTML/ZIP/
  Notion 包对账）。
- 服务端完整：默认单容器零外部依赖（内嵌 PGlite），注册登录四角色、
  Yjs 实时同步与离线合并、页面级权限、公开分享链接、邀请、API Key、
  管理员后台、Docker compose 自托管。
- AI 与集成（不锁付费墙）：AI 写作 BYOK（OpenAI 兼容/Ollama，Key 只存
  本机）、知识库问答 RAG（引用来源）、MCP Server 双端（远程 `/mcp` +
  本地 `xingxing mcp` stdio）、MCP Client、官方 Skill、Webhook 与自动化。
- 评论协作、网页/公众号剪藏（原文快照防失效）、快速记录收件箱。
- 移动端底部导航/键盘工具栏、PWA 可安装；数据导出为开放格式
  （Markdown+CSV+附件 ZIP，离开狌狌也能完整打开，见 README）。

## 下载

| 平台 | 文件 | 说明 |
|---|---|---|
| Windows | `xingxing_0.1.1_x64-setup.exe`（NSIS）/ `.msi` | 二选一，推荐 exe |
| macOS | `xingxing_0.1.1_universal.dmg` / `_aarch64.dmg` / `_x64.dmg` | 通用版，或按芯片选 arm64 / Intel 版 |
| Linux | `xingxing_0.1.1_amd64.AppImage` / `.deb` | AppImage 免安装，deb 适合 Debian/Ubuntu |
| Android | `xingxing_0.1.1_arm64-v8a.apk` / `xingxing_0.1.1_x86_64.apk` | 按设备架构选，绝大多数手机选 arm64-v8a |
| Web / 自托管 | `xingxing-web-v0.1.1.tar.gz` 或 Docker 镜像 `ghcr.io/huluohu/xingxing:v0.1.1` | 服务端 + Web 客户端同进程 |

## 安装与签名说明（如实）

- **Windows**：安装包未做代码签名，SmartScreen 会提示「未知发布者」，
  点「更多信息 → 仍要运行」。签名证书到位后此提示消失。
- **macOS**：未做 Apple 公证。首次打开若提示「无法验证开发者」，
  在「系统设置 → 隐私与安全性」里点「仍要打开」，或对 App 右键 → 打开。
- **Linux**：AppImage 需 `chmod +x` 后运行；deb 用 `sudo dpkg -i` 安装。
- **Android**：APK 为正式签名 release 包（arm64-v8a / x86_64 分包），
  需允许「安装未知应用」。从 v0.1.0 的 debug 签名版升级需先卸载旧版
  （签名不同无法覆盖，数据在本地，卸载前先导出工作区）。
- **iOS**：暂无安装包，用 PWA——Safari 打开 Web 版 → 分享 → 添加到主屏幕。
- **自托管**：`docker compose up -d` 一条即跑（内嵌数据库，零外部依赖），
  详见 README「部署（自托管）」。

## 已知问题

- S3 附件后端预留未启用，附件走本地文件系统。
- 真实 AI 供应商/Ollama、真实 MCP 客户端（Claude Code 等）、移动真机
  尚未实测；协议层已用 mock/harness 验证。
- 工作区 ZIP 导出不含评论/版本历史/权限/账号，外链与服务端附件图片
  保持原链接不打包（详见 README「导出格式」）。

## 升级说明

- 本版为发版流水线修复版（APK 分架构正式签名、macOS 三包），无数据迁移。
  本地数据在应用数据目录，覆盖安装不丢（Android debug 签名版除外，见上）；
  重要数据建议先「导出工作区」备份。
