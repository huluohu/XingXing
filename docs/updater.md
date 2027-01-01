# 版本更新：检查 + 下载（现行）与 Tauri updater 评估

## 现行路线（已实现）

启动后静默检查最新版，有新版在侧栏底部小提示、
设置「关于」页展示更新说明摘要与对应平台安装包下载；用户点下载后
用系统浏览器打开直链（Tauri 桌面/移动经 `tauri-plugin-opener`，
capability 只放行 `https://github.com/huluohu/XingXing/*`），
下载完手动打开安装包升级，应用内不静默安装。可关闭自动检查、
可跳过某个版本、也可手动「检查更新」；自动检查失败静默
（断网不打扰），手动检查才提示人话原因。

检查通道照 Ottr 路数：发版流水线生成更新清单 `latest.json`
（version/tag/notes/pub_date/assets，`scripts/gen-latest-json.py`）
作为 Release 静态资产，客户端拉
`https://github.com/huluohu/XingXing/releases/latest/download/latest.json`。
不走 GitHub API 未认证接口（60 次/小时/IP，代理共享出口必触发限流，
2027-01-01 真机实锤）。桌面/移动经 Tauri http 插件直连（带 UA +
代理设置，无 CORS 问题）；Web 版浏览器直连 github.com 被 CORS 拦，
走同源服务端代拉 `GET /api/update/latest`（服务端内存缓存 10 分钟）。
清单缺资产时客户端按发版命名规则拼下载链接。
Web/Docker 版不自动拉取，关于页给出
`docker compose pull && docker compose up -d` 命令供复制执行。

实现：`apps/client/src/components/UpdateCheck.tsx`（逻辑 + UI），
验收：`apps/client/scripts/verify-update.mjs`（mock 清单 + 平台模拟 + 真实清单可达验）。

资产选择按 `release.yml` 实际命名：

| 平台 | 主下载 | 备选 |
| --- | --- | --- |
| Windows | `xingxing_<ver>_x64-setup.exe`（nsis） | `xingxing_<ver>_x64_zh-CN.msi` |
| macOS arm64 / x64 | `xingxing_<ver>_aarch64.dmg` / `_x64.dmg` | 其余 dmg |
| macOS 架构未知 | `xingxing_<ver>_universal.dmg` | 其余 dmg |
| Linux | `xingxing_<ver>_amd64.AppImage` | `xingxing_<ver>_amd64.deb` |
| Android arm64 / x86_64 | `xingxing_<ver>_arm64-v8a.apk` / `_x86_64.apk` | 另一 ABI 的 apk |
| iOS / 未知 | 发布页 | — |

架构探测走 UA Client Hints（`architecture`/`bitness`），拿不到时
UA 兜底；Mac 探测不到给 universal 包，Android 给 arm64 包。

## Tauri updater 插件路线评估

`tauri-plugin-updater` 能做到应用内下载、验签、静默安装并重启，
体验比「浏览器下载 + 手动安装」好一截，但启用成本与风险都在
发版侧，不在客户端代码：

1. **签名密钥需用户本人保管**。更新包用 minisign 密钥对签名，
   私钥一旦泄露，任何人都能给所有已安装客户端推送恶意更新；
   私钥丢失则已发布客户端永远无法再走 updater 升级（公钥写死在
   配置里）。生成与保管必须由用户本人完成：
   `npx tauri signer generate -w ~/.tauri/xingxing.key`，
   私钥只进 GitHub Secrets（`TAURI_SIGNING_PRIVATE_KEY` +
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`），绝不入仓、不进聊天。
2. **latest.json 托管**。updater 需要一个 HTTPS endpoint 返回
   JSON（`version` / `notes` / `pub_date` /
   `platforms.<os-arch>.{url,signature}`）。可用 GitHub Release
   附带 `latest.json`，endpoint 指向
   `https://github.com/huluohu/XingXing/releases/latest/download/latest.json`；
   但当前 `release.yml` 是手写矩阵构建（非 tauri-action），
   需要自己在流水线里生成签名产物（`bundle.createUpdaterArtifacts`）
   并拼装 latest.json，三个桌面平台的产物格式还各不相同
   （Win nsis、Mac app.tar.gz、Linux AppImage），发版流水线要改一轮。
3. **覆盖面只有桌面三平台**。Android 仍走 APK 覆盖安装，
   Web/PWA 刷新即新版，服务端走 Docker 镜像——这三条现行路线
   无论如何都要保留，updater 只是把桌面端从「手动装」变「自动装」。
4. **未签名/未公证的现状**。当前 Win 未签名、Mac 未公证，
   静默安装后系统拦截（SmartScreen/Gatekeeper）依然会出现，
   updater 的体验收益要打折；先把代码签名补齐再上 updater 更顺。

### 对比

| | 检查 + 下载（现行） | Tauri updater |
| --- | --- | --- |
| 用户动作 | 点下载 → 浏览器下载 → 打开安装包 | 点更新 → 自动装完重启 |
| 密钥保管 | 无 | 私钥用户保管，丢/泄都是事故 |
| 发版流水线 | 不改 | 生成签名产物 + latest.json，矩阵改造 |
| 平台覆盖 | 全平台（含 Android/Web/Docker 提示） | 仅桌面三平台 |
| 失败面 | 浏览器下载，失败可见可重试 | 静默安装失败需回滚设计 |

### 结论

先用检查 + 下载。等桌面代码签名（Win 签名 / Mac 公证）就绪、
且用户本人生成并保管好 updater 私钥后，再按下面清单启用 updater，
届时关于页的检查逻辑可复用，只把「打开浏览器下载」换成
`check()` → `downloadAndInstall()`：

1. 用户生成密钥对，私钥进 GitHub Secrets，公钥填
   `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`，
   endpoints 指向上面的 latest.json 地址；
2. `bundle.createUpdaterArtifacts: true`，`release.yml` 桌面矩阵
   带 `TAURI_SIGNING_PRIVATE_KEY(_PASSWORD)` 环境变量，
   新增 job 拼装并上传 latest.json；
3. Rust 加 `tauri-plugin-updater`（与 tauri 2.13 精确对齐后锁定）、
   JS 加 `@tauri-apps/plugin-updater`，capabilities 加 `updater:default`；
4. 真机三平台各验一次旧版 → 新版静默升级再发布。
