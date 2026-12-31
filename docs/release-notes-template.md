# 狌狌 Xingxing v0.1.3

类 Notion 的知识库：**客户端独立完整、不依赖服务端，装上就能用、
不注册不联网功能不阉割**；服务端同样完整，多用户、权限、分享、
多端同步，自带 Web 客户端，可自托管。单机与联机是同一工作区两种
状态，绑服务端开启同步不迁移数据，解绑本地照常独立使用。

## 本版更新

- **性能优化一二三期**：画廊虚拟化、大页分段挂载、增量保存只写
  变更块、搜索索引多 Worker 并行、版本/快照压缩、数据库窗口
  游标加载；服务端支持外部 PostgreSQL 并带嵌入式迁移工具。
  万页量级实测见仓库 docs/performance.md。
- **图床接入三期**：服务端 S3 附件后端（R2/OSS/COS/MinIO）、
  单机 S3+外链模式（兰空/自定义接口，私有页不走外链、凭据只
  存本机）、PicGo/PicList 本地服务对接。正文引用不变、导出
  默认打包附件、默认本地显式开启。
- **真机三问题修复+全界面复查**：快速记录弹窗不再竖排挤压；
  存储盘点加超时不再无限转圈；桌面首次使用可选数据存放目录，
  设置里可迁移。119 张三视口截图复查另修 8 处挤压/遮挡。

## 下载（10 件）

| 平台 | 文件 | 说明 |
|---|---|---|
| Windows | `xingxing_0.1.3_x64-setup.exe` | NSIS 安装包，推荐 |
| Windows | `xingxing_0.1.3_x64_zh-CN.msi` | MSI 安装包 |
| macOS | `xingxing_0.1.3_universal.dmg` | 通用版 |
| macOS | `xingxing_0.1.3_aarch64.dmg` | Apple Silicon |
| macOS | `xingxing_0.1.3_x64.dmg` | Intel |
| Linux | `xingxing_0.1.3_amd64.AppImage` | 免安装，运行前 `chmod +x` |
| Linux | `xingxing_0.1.3_amd64.deb` | Debian/Ubuntu |
| Android | `xingxing_0.1.3_arm64-v8a.apk` | 绝大多数手机选这个 |
| Android | `xingxing_0.1.3_x86_64.apk` | x86_64 设备/模拟器 |
| Web / 自托管 | `xingxing-web-v0.1.3.tar.gz` | 服务端 + Web 客户端 |

Docker 镜像：`ghcr.io/huluohu/xingxing:v0.1.3`（同时更新 `latest`）。

## 安装与签名说明（如实）

- **Windows**：安装包未做代码签名，SmartScreen 会提示「未知发布者」，
  点「更多信息 → 仍要运行」。
- **macOS**：未做 Apple 公证。首次打开若提示「无法验证开发者」，
  在「系统设置 → 隐私与安全性」里点「仍要打开」，或对 App 右键 → 打开；
  若提示「已损坏」，终端运行 `xattr -dr com.apple.quarantine /Applications/狌狌.app` 后再打开。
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
- 未达标如实：全量搜索索引构建约 31.6s（目标 15–25s 未达，
  不阻塞使用）；5000 行×20 属性数据库首窗 0.99–1.78s（<1s
  目标未达）；大页滚动 31–37fps 未达 60。
- 真实云厂商 S3/兰空/PicGo 未实测（mock 全流程验证），配置后
  请先测试连接。

## 升级说明

- 桌面与 Docker 覆盖升级不丢本地/挂载数据；重要数据仍建议先导出备份。
- Android 从 v0.1.0 debug 签名版升级需先卸载，见上；v0.1.1 正式
  签名版可直接覆盖升级。
