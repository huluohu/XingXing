# 狌狌 Xingxing v0.1.2

类 Notion 的知识库：**客户端独立完整、不依赖服务端，装上就能用、
不注册不联网功能不阉割**；服务端同样完整，多用户、权限、分享、
多端同步，自带 Web 客户端，可自托管。单机与联机是同一工作区两种
状态，绑服务端开启同步不迁移数据，解绑本地照常独立使用。

## 本版更新

- **左侧布局改造**：页面树成为侧栏主体，桌面可见行数从约 5 行增至
  16 行，移动端抽屉从几乎看不到页面增至 11 行。顶部只留搜索/主页，
  速记、剪藏、收件箱、日记、AI 问答收进图标行；收藏可折叠；新建
  页面/数据库/白板/技能页/模板进新建菜单，连接、导入、导出、主题
  进「更多」菜单。原入口一个不丢，快捷键不变。
- **版本更新检查与下载**：启动后静默检查 GitHub 最新版，有新版在
  侧栏底部提示，设置/关于页可看更新说明并按平台与架构下载对应
  安装包；可关闭自动检查、可跳过此版本。Docker 版给出镜像更新
  命令。下载经系统浏览器完成、手动安装，不会静默安装。
- **存储管理**：设置里可看存储占用分类并一键清理，孤儿附件回收、
  保留策略开关；性能与架构评估见仓库 docs/performance.md。

## 下载（10 件）

| 平台 | 文件 | 说明 |
|---|---|---|
| Windows | `xingxing_0.1.2_x64-setup.exe` | NSIS 安装包，推荐 |
| Windows | `xingxing_0.1.2_x64_zh-CN.msi` | MSI 安装包 |
| macOS | `xingxing_0.1.2_universal.dmg` | 通用版 |
| macOS | `xingxing_0.1.2_aarch64.dmg` | Apple Silicon |
| macOS | `xingxing_0.1.2_x64.dmg` | Intel |
| Linux | `xingxing_0.1.2_amd64.AppImage` | 免安装，运行前 `chmod +x` |
| Linux | `xingxing_0.1.2_amd64.deb` | Debian/Ubuntu |
| Android | `xingxing_0.1.2_arm64-v8a.apk` | 绝大多数手机选这个 |
| Android | `xingxing_0.1.2_x86_64.apk` | x86_64 设备/模拟器 |
| Web / 自托管 | `xingxing-web-v0.1.2.tar.gz` | 服务端 + Web 客户端 |

Docker 镜像：`ghcr.io/huluohu/xingxing:v0.1.2`（同时更新 `latest`）。

## 安装与签名说明（如实）

- **Windows**：安装包未做代码签名，SmartScreen 会提示「未知发布者」，
  点「更多信息 → 仍要运行」。
- **macOS**：未做 Apple 公证。首次打开若提示「无法验证开发者」，
  在「系统设置 → 隐私与安全性」里点「仍要打开」，或对 App 右键 → 打开。
- **Linux**：AppImage 需 `chmod +x` 后运行；deb 用 `sudo dpkg -i` 安装。
- **Android**：APK 为正式签名 release 包（arm64-v8a / x86_64 分架构），
  需允许「安装未知应用」。从 v0.1.0 的 debug 签名版升级需先卸载
  旧版（签名不同无法覆盖；卸载前先导出工作区）。
- **iOS**：暂无安装包，用 PWA——Safari 打开 Web 版 → 分享 → 添加到主屏幕。
- **自托管**：`docker compose up -d` 一条即跑（内嵌数据库，零外部依赖），
  详见 README「部署（自托管）」。

## 已知限制

- Windows 未签名、macOS 未公证；iOS 使用 PWA。
- 各平台安装包尚未在真机逐一安装验证；真实 AI 供应商/Ollama、
  真实 MCP 客户端尚未全面实测，核心流程已由自动化测试验证。
- 服务端未显式设置 `ALLOW_REGISTRATION` 时，首个用户注册后自动
  关闭开放注册；需要持续开放时显式设置 `ALLOW_REGISTRATION=1`。
- S3 附件后端预留未启用，附件走本地文件系统。

## 升级说明

- 桌面与 Docker 覆盖升级不丢本地/挂载数据；重要数据仍建议先导出备份。
- Android 从 v0.1.0 debug 签名版升级需先卸载，见上；v0.1.1 正式
  签名版可直接覆盖升级。
