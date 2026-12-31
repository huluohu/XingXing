# 狌狌 Xingxing v0.1.1

类 Notion 的知识库：**客户端独立完整、不依赖服务端，装上就能用、
不注册不联网功能不阉割**；服务端同样完整，多用户、权限、分享、
多端同步，自带 Web 客户端，可自托管。单机与联机是同一工作区两种
状态，绑服务端开启同步不迁移数据，解绑本地照常独立使用。

## 本版更新

- **公式、图表与代码**：块/行内 LaTeX 公式、Mermaid 图表、代码高亮、
  语言选择、行号与复制；相关库按需懒加载，不拖慢首屏。
- **日记**：日历入口、今日一键建页、心情/习惯打卡、年历热力图，
  快速记录可追加到今日日记。
- **PDF 阅读批注**：导入、虚拟滚动阅读、大纲与全文搜索、四色高亮、
  批注笔记、转笔记页并双链回原文、批注导出 Markdown。
- **白板画布**：文本卡、页面卡、形状、连线、手绘、图片、小地图、
  框选多选、撤销重做、对齐分布，导出 PNG/Markdown。
- **AI 连接修复**：Docker 版 Web 客户端经自己的服务端代理转发 AI 请求，
  解决供应商接口浏览器跨域问题；桌面/移动端直连。新增智谱 Coding
  预设和分类错误提示。AI 仍为 BYOK，Key 只随请求经手，不在服务端落库。
- **Review 与安全加固**：修复被移除成员权限、附件/链接 XSS、导入可见性、
  保存失败误报、Webhook SSRF、越权信息泄漏等问题；新增 CSP 与安全头、
  回收站自动清理、AI 代理超时、快照沙箱、改密失效旧会话等防护。
- **性能与文档**：万页级工作区搜索、分页、虚拟滚动与索引优化；
  README 改为面向用户的下载、部署、数据退出与常见问题说明。
- **发版包**：Android 改为 arm64-v8a / x86_64 分架构正式签名 release 包；
  macOS 提供 universal、Apple Silicon、Intel 三个 dmg。

## 下载（10 件）

| 平台 | 文件 | 说明 |
|---|---|---|
| Windows | `xingxing_0.1.1_x64-setup.exe` | NSIS 安装包，推荐 |
| Windows | `xingxing_0.1.1_x64_zh-CN.msi` | MSI 安装包 |
| macOS | `xingxing_0.1.1_universal.dmg` | 通用版 |
| macOS | `xingxing_0.1.1_aarch64.dmg` | Apple Silicon |
| macOS | `xingxing_0.1.1_x64.dmg` | Intel |
| Linux | `xingxing_0.1.1_amd64.AppImage` | 免安装，运行前 `chmod +x` |
| Linux | `xingxing_0.1.1_amd64.deb` | Debian/Ubuntu |
| Android | `xingxing_0.1.1_arm64-v8a.apk` | 绝大多数手机选这个 |
| Android | `xingxing_0.1.1_x86_64.apk` | x86_64 设备/模拟器 |
| Web / 自托管 | `xingxing-web-v0.1.1.tar.gz` | 服务端 + Web 客户端 |

Docker 镜像：`ghcr.io/huluohu/xingxing:v0.1.1`（同时更新 `latest`）。

## 安装与签名说明（如实）

- **Windows**：安装包未做代码签名，SmartScreen 会提示「未知发布者」，
  点「更多信息 → 仍要运行」。
- **macOS**：未做 Apple 公证。首次打开若提示「无法验证开发者」，
  在「系统设置 → 隐私与安全性」里点「仍要打开」，或对 App 右键 → 打开。
- **Linux**：AppImage 需 `chmod +x` 后运行；deb 用 `sudo dpkg -i` 安装。
- **Android**：APK 为正式签名 release 包，需允许「安装未知应用」。
  从 v0.1.0 的 debug 签名版升级需先卸载旧版（签名不同无法覆盖；
  卸载前先导出工作区）。
- **iOS**：暂无安装包，用 PWA——Safari 打开 Web 版 → 分享 → 添加到主屏幕。
- **自托管**：`docker compose up -d` 一条即跑（内嵌数据库，零外部依赖），
  详见 README「部署（自托管）」。

## 行为变化与已知限制

- **注册默认关闭**：服务端未显式设置 `ALLOW_REGISTRATION` 时，首个用户
  注册后自动关闭开放注册；需要持续开放注册时显式设置
  `ALLOW_REGISTRATION=1`，或在管理员后台开启。
- Windows 未签名、macOS 未公证；iOS 使用 PWA。
- 真机、真实 AI 供应商/Ollama、真实 MCP 客户端尚未全面实测；
  协议与核心流程已由自动化测试验证。
- S3 附件后端预留未启用，附件走本地文件系统。
- 工作区 ZIP 导出不含评论、版本历史、权限与账号；外链与服务端附件
  图片保持原链接不打包（详见 README「导出格式」）。

## 升级说明

- 桌面与 Docker 覆盖升级不丢本地/挂载数据；重要数据仍建议先导出备份。
- Android 从 v0.1.0 debug 签名版升级需先卸载，见上。
