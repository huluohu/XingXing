# Android 构建说明

包名 `app.migu`（0.2.0 起全新包名，与旧版并存安装、互不读数据；
旧版数据迁移走旧版「导出工作区」ZIP → 新版「导入」，界面与
README 均有说明），应用名「迷谷」，minSdk 24 / targetSdk 34
（`src-tauri/gen/android/app/build.gradle.kts`，Tauri 生成默认 37，
本机 SDK 只有 platform-34 故降到 34；CI 的 setup-android 可装 37 后改回）。

## 正常路线（CI / 本地有完整工具链时）

```bash
export ANDROID_HOME=<sdk> NDK_HOME=<sdk>/ndk/27.2.12479018 JAVA_HOME=<jdk17>
cd apps/client
npx tauri android build --debug --apk --target aarch64 --target x86_64
# 产物：src-tauri/gen/android/app/build/outputs/apk/**/debug/*.apk（debug 签名）
```

正式签名：生成 keystore 后在 `gen/android/keystore.properties` 填
`storeFile/storePassword/keyAlias/keyPassword`（该文件已 gitignore），
并在 `app/build.gradle.kts` 的 release signingConfig 引用；
CI Secrets 名见 `.github/workflows/release.yml` 注释。

## 本机云电脑的卡点（2026-12-30 实测）

- NDK 原缺失，已装 r27c 到 `~/workspace/android-tools/sdk/ndk/27.2.12479018`
  （借用用户保留的 android-tools，增量添加未破坏原有 SDK/模拟器）。
- Gradle wrapper 下载与依赖下载走出口代理：Java 需代理 + 代理 CA 信任库
  （`~/.gradle/gradle.properties` + `GRADLE_OPTS`，含
  `jdk.http.auth.tunneling.disabledSchemes=` 空值放行 Basic 隧道认证）。
- **Gradle daemon 连不上**：沙盒拦截跨进程原始 TCP（daemon 握手被注入
  明文，报 `Peer did not prove it holds the expected connection token`），
  `--no-daemon` 的单次 daemon 同样走 socket，无解。这是本机环境限制，
  不是工程问题；CI（GitHub Actions）无此限制。
- 模拟器无 KVM：x86_64 AVD 直接拒绝启动
  （`x86_64 emulation currently requires hardware acceleration`），
  本机无法冒烟。真机/CI 模拟器待验。

## 本机手工打包路线（已实测出包）

绕开 Gradle，用 SDK 工具链手工组装（脚本与中间产物在
`~/workspace/apk-manual-work/`，依赖解析脚本在 `/tmp/apk-manual/`）：

1. Rust 侧：`tauri android build --debug --target <arch>` 编出
   `libmigu_lib.so`（在 Gradle 步骤失败前完成）。
2. 依赖：解析 5 个直接依赖的 POM 传递闭包（68 个 AAR/JAR）从
   dl.google.com / Maven Central 下载；Kotlin stdlib 旧版
   jdk7/jdk8/common 与 2.2.10 重复类，dex 时排除。
3. `aapt2 compile/link`（build-tools 35，34 的 d8 对新 class 文件 NPE；
   资源用 `-R` overlay 语义、app 最后）生成 base.apk + R.java。
4. `kotlinc` 2.2.10 编 Kotlin 源码（`app.tauri.plugin.PluginManager`
   无插件时用空实现占位，正常 Gradle 构建由插件生成）。
5. `d8` dex、`zip` 塞入 dex + `lib/<abi>/libmigu_lib.so`、
   `zipalign`、`apksigner` debug 签名。

产物（debug 签名，可直接安装，不能上架）：
`~/workspace/apk-manual-work/migu-arm64-debug.apk`、
`migu-x86_64-debug.apk`，约 42MB（含 debug 符号的 .so，未 strip）。
