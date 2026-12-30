# 自动更新（Tauri updater）预留说明

状态：**未启用**。当前版本没有假更新入口，设置页「检查更新」只做说明。
启用需要三件东西齐了再开，缺一不可：

1. **签名密钥对**（更新包签名，防中间人替换）：
   ```bash
   npx tauri signer generate -w ~/.tauri/xingxing.key
   ```
   私钥只放 GitHub Secrets（`TAURI_SIGNING_PRIVATE_KEY` +
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`），绝不入仓；公钥填进配置（见下）。
2. **更新清单托管**：一个 HTTPS 地址返回 Tauri updater 的 JSON
   （`version` / `notes` / `pub_date` / `platforms.<os-arch>.{url,signature}`）。
   可用 GitHub Release 附带 `latest.json`，endpoint 指向
   `https://github.com/huluohu/xingxing/releases/latest/download/latest.json`。
3. **插件接入**：`tauri-plugin-updater`（Rust）+ `@tauri-apps/plugin-updater`（JS），
   版本与 tauri 2.13 精确对齐后锁定；`capabilities` 加 `updater:default`。

启用时 `src-tauri/tauri.conf.json` 增加：

```json
{
  "bundle": { "createUpdaterArtifacts": true },
  "plugins": {
    "updater": {
      "pubkey": "<signer generate 输出的公钥>",
      "endpoints": [
        "https://github.com/huluohu/xingxing/releases/latest/download/latest.json"
      ]
    }
  }
}
```

并在 release workflow 的 tauri-action 步骤加环境变量
`TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
（tauri-action 会自动生成并上传 `latest.json` 与签名文件）。

注意：updater 只覆盖桌面三平台；Android 走应用商店/APK 覆盖安装，
Web/PWA 刷新即新版，服务端走 Docker 镜像更新。
