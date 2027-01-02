# 迷谷 MIGU v0.2.0

类 Notion 的知识库：**客户端独立完整、不依赖服务端，装上就能用、
不注册不联网功能不阉割**；服务端同样完整，多用户、权限、分享、
多端同步，自带 Web 客户端，可自托管。单机与联机是同一工作区两种
状态，绑服务端开启同步不迁移数据，解绑本地照常独立使用。

## 本版更新：改名迷谷 MIGU

原「狌狌 Xingxing」改名「迷谷 MIGU」（《山海经·南山经》招摇之山
发光之木，其华四照，佩之不迷）。代码、界面、app 名称、图标
（五叶树）、吉祥物（提灯叶精灵）、GitHub 仓库（huluohu/Migu）、
Docker 镜像（ghcr.io/huluohu/migu）全部换新。

- **Logo 六种配色**：朱砂（默认）/ 深青 / 墨松 / 藏蓝 / 暖橙 /
  紫棠，设置 → 通用里可选，app 内 logo 与吉祥物围巾随选变化。
  系统 Dock / 任务栏 / 安装包图标构建时固定朱砂版，运行时换不了。
- **六种配色主题**：与 logo 配色一一对应，「主题跟随 Logo 配色」
  默认开，选 logo 自动切主题；关掉后可独立选（含原浅色/深色/
  暖纸/护眼）。

## 不兼容清单（与旧版完全不混杂）

本版不保留任何旧兼容别名，桌面与 Android 均为全新应用、与旧版并存：

- identifier / Android applicationId 改 `app.migu`。
- 本地库改 `migu.db`；IndexedDB 库名改 `migu` / `migu-rag`，
  localStorage 键全改 `migu-*`（主题/收藏/AI 配置等本机设置需重设）。
- API Key 只认 `mgk_` 前缀，旧 Key 全部失效，升级后重新生成；
  Webhook 只发 `x-migu-*` 头，接收端验签请改新头。
- 环境变量只认 `MIGU_*`，旧变量不再读取。
- Docker 只推 `ghcr.io/huluohu/migu`，旧镜像名停推；
  命令只有 `migu`（含 `migu mcp`）。
- 更新检查指向 huluohu/Migu 的 latest.json。

## 旧数据迁移

- **桌面**：首次启动自动检测旧数据目录，弹窗一键导入（复制为新
  目录的 migu.db，旧目录原样保留不删；新版已有页面时拒绝整库
  覆盖，设置 → 存储仍有入口）。
- **Android**：跨包名读不到旧版沙盒。先在旧版「导出工作区」存
  ZIP，再到新版「导入」选择该 ZIP。
- **Web**：同理走导出 ZIP → 导入。

## 下载（10 件 + latest.json）

| 平台 | 文件 | 说明 |
|---|---|---|
| Windows | `migu_0.2.0_x64-setup.exe` | NSIS 安装包，推荐 |
| Windows | `migu_0.2.0_x64_zh-CN.msi` | MSI 安装包 |
| macOS | `migu_0.2.0_universal.dmg` | 通用版 |
| macOS | `migu_0.2.0_aarch64.dmg` | Apple Silicon |
| macOS | `migu_0.2.0_x64.dmg` | Intel |
| Linux | `migu_0.2.0_amd64.AppImage` | 免安装，运行前 `chmod +x` |
| Linux | `migu_0.2.0_amd64.deb` | Debian/Ubuntu |
| Android | `migu_0.2.0_arm64-v8a.apk` | 绝大多数手机选这个 |
| Android | `migu_0.2.0_x86_64.apk` | x86_64 设备/模拟器 |
| Web / 自托管 | `migu-web-v0.2.0.tar.gz` | 服务端 + Web 客户端 |

另附 `latest.json` 更新清单（客户端更新检查自动拉取）。
Docker 镜像：`ghcr.io/huluohu/migu:v0.2.0`（同时更新 `latest`）。

## 安装与签名说明（如实）

- **Windows**：安装包未做代码签名，SmartScreen 会提示「未知发布者」，
  点「更多信息 → 仍要运行」。
- **macOS**：ad-hoc 签名、未做 Apple 公证。首次打开提示「无法验证
  开发者」时，对 App 右键 → 打开，或在「系统设置 → 隐私与安全性」
  里点「仍要打开」（只需一次）。
- **Linux**：AppImage 需 `chmod +x` 后运行；deb 用 `sudo dpkg -i` 安装。
- **Android**：APK 为正式签名 release 包（arm64-v8a / x86_64 分架构），
  需允许「安装未知应用」。包名已改，与旧版并存安装，数据按上节迁移。
- **iOS**：暂无安装包，用 PWA——Safari 打开 Web 版 → 分享 → 添加到主屏幕。
- **自托管**：`docker compose up -d` 一条即跑（内嵌数据库，零外部依赖），
  详见 README「部署（自托管）」。

## 已知限制

- Windows 未签名、macOS 未公证；iOS 使用 PWA。
- 系统图标固定朱砂版，六配色只换 app 内 logo 与主题。
- 桌面旧数据一键导入与 Android ZIP 迁移路径未真机实测
  （自动化单测与文案就位）；各平台安装包尚未在真机逐一安装验证。
- 服务端未显式设置 `ALLOW_REGISTRATION` 时，首个用户注册后自动
  关闭开放注册；需要持续开放时显式设置 `ALLOW_REGISTRATION=1`。
- 未达标如实：全量搜索索引构建约 31.6s（目标 15–25s 未达，
  不阻塞使用）；5000 行×20 属性数据库首窗 0.99–1.78s（<1s
  目标未达）；大页滚动 31–37fps 未达 60。
- 真实云厂商 S3/兰空/PicGo 未实测（mock 全流程验证），配置后
  请先测试连接。
