# 狌狌 Xingxing vX.Y.Z

> 发布时把本模板内容改成本版说明；CI 会把此文件作为 Release 正文（草稿），
> 发布前在 GitHub 上编辑确认后再 Publish。

## 本版亮点

- （一句话一条，写用户能感知到的变化，不写内部重构）

## 下载

| 平台 | 文件 | 说明 |
|---|---|---|
| Windows | `狌狌_X.Y.Z_x64-setup.exe`（NSIS）/ `.msi` | 二选一，推荐 exe |
| macOS | `狌狌_X.Y.Z_universal.dmg` | Intel + Apple Silicon 通用 |
| Linux | `狌狌_X.Y.Z_amd64.AppImage` / `.deb` | AppImage 免安装，deb 适合 Debian/Ubuntu |
| Android | `app-universal-debug.apk` 等 | 见下方签名说明 |
| Web / 自托管 | `xingxing-web-vX.Y.Z.tar.gz` 或 Docker 镜像 `ghcr.io/huluohu/xingxing:vX.Y.Z` | 服务端 + Web 客户端同进程 |

## 安装与签名说明（如实）

- **Windows**：安装包未做代码签名，SmartScreen 会提示「未知发布者」，
  点「更多信息 → 仍要运行」。签名证书到位后此提示消失。
- **macOS**：未做 Apple 公证。首次打开若提示「无法验证开发者」，
  在「系统设置 → 隐私与安全性」里点「仍要打开」，或对 App 右键 → 打开。
- **Linux**：AppImage 需 `chmod +x` 后运行；deb 用 `sudo dpkg -i` 安装。
- **Android**：当前 APK 为 debug 签名，可直接安装使用（需允许「安装未知应用」），
  不能上架应用商店；正式签名包在配置签名密钥后由同一流水线产出。
  从 debug 签名换到正式签名时需先卸载旧版（数据在本地，卸载前先导出工作区）。
- **自托管**：`docker compose up -d` 一条即跑（内嵌数据库，零外部依赖），
  详见 README「部署（自托管）」。

## 已知问题

- （本版已知缺陷与绕法，没有就写「无」）

## 升级说明

- 本地数据格式如有迁移在此说明；一般情况下覆盖安装即可，数据不丢。
