# 狌狌 Xingxing v0.1.4

类 Notion 的知识库：**客户端独立完整、不依赖服务端，装上就能用、
不注册不联网功能不阉割**；服务端同样完整，多用户、权限、分享、
多端同步，自带 Web 客户端，可自托管。单机与联机是同一工作区两种
状态，绑服务端开启同步不迁移数据，解绑本地照常独立使用。

## 本版更新

- **设置页重新设计**：顶部页签改左侧导航分组（个人/功能/数据/
  服务端/其他），设置项级搜索直达；关于页净化（版本只显示一遍、
  更新检查置顶、桌面端不再出现「安装到桌面」）；评论作者名/主题
  归通用、回收站保留归存储；危险操作补确认；移动端胶囊导航。
- **更新检查修复**：桌面端请求改走系统代理并带 User-Agent，
  不再误报「连不上 GitHub」；错误区分限流/403/网络真实原因。
- **桌面网络代理设置**：AI 直连、图床、更新检查兜底共用代理
  配置（跟随系统/手动填写/直连），本地服务（Ollama/PicGo）
  永远绕过；Web 形态走浏览器代理并明示。

## 下载（10 件）

| 平台 | 文件 | 说明 |
|---|---|---|
| Windows | `xingxing_0.1.4_x64-setup.exe` | NSIS 安装包，推荐 |
| Windows | `xingxing_0.1.4_x64_zh-CN.msi` | MSI 安装包 |
| macOS | `xingxing_0.1.4_universal.dmg` | 通用版 |
| macOS | `xingxing_0.1.4_aarch64.dmg` | Apple Silicon |
| macOS | `xingxing_0.1.4_x64.dmg` | Intel |
| Linux | `xingxing_0.1.4_amd64.AppImage` | 免安装，运行前 `chmod +x` |
| Linux | `xingxing_0.1.4_amd64.deb` | Debian/Ubuntu |
| Android | `xingxing_0.1.4_arm64-v8a.apk` | 绝大多数手机选这个 |
| Android | `xingxing_0.1.4_x86_64.apk` | x86_64 设备/模拟器 |
| Web / 自托管 | `xingxing-web-v0.1.4.tar.gz` | 服务端 + Web 客户端 |

Docker 镜像：`ghcr.io/huluohu/xingxing:v0.1.4`（同时更新 `latest`）。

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
