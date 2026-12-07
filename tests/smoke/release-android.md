# Android ARM64 发布与真机冒烟

## 真实 APK 构建

使用 JDK 21、Android SDK、NDK 27+ 和锁定版本的 Tauri CLI。执行 `sdkmanager "platforms;android-36" "build-tools;36.0.0"` 安装 Tauri 2.13.0 要求的 SDK 平台和 AGP 9.5.2 要求的构建工具。可以同时安装更高版本的 SDK 平台，发布脚本选用已安装的最高版本设置应用的 `compileSdk` 和 `targetSdk`。签名使用 `build-tools;36.0.0` 中的 `apksigner`。

设置 `LYO_ANDROID_GOOGLE_MAVEN_MIRROR` 后，Gradle 使用指定的 HTTPS 镜像替换 `google()`。清空或取消设置该变量后，发布脚本会恢复 `google()`。工作区 `[profile.release]` 已启用 `strip = "symbols"`，以满足 Spike ⑤ 的 APK 体积预算（≤ 40 MiB）。构建成功时，发布脚本输出 APK 体积和 SHA-256。

配置 `JAVA_HOME`、`ANDROID_HOME`、`ANDROID_NDK_HOME` 后执行以下命令。

```sh
rustup target add aarch64-linux-android
pnpm install --frozen-lockfile
node scripts/release-android.mjs --plan
just release android
shasum -a 256 dist/android/Lyo-*-android-arm64.apk
adb install -r dist/android/Lyo-*-android-arm64.apk
```

用 `unzip -lv` 确认 APK 中的 `lib/arm64-v8a/liblyo_app_lib.so` 使用 Deflate 压缩。确认 `apksigner verify` 成功且 SHA-256 与 `dist/android/updates-latest.json` 一致。可通过环境变量 `LYO_ANDROID_KEYSTORE`、`LYO_ANDROID_KEY_ALIAS`、`LYO_ANDROID_KEY_PASSWORD` 指定发行证书。本机冒烟密钥保存在 `dist/android-signing`，重复安装使用同一证书。

## Spike ⑤ 冷启动与体积

用中端 ARM64 Android 12+ 设备记录型号、系统和 System WebView 版本。记录 APK 字节数，必须 ≤ 40 MiB。预置最近打开的 15 KB 笔记后，逐次执行 `adb shell am force-stop com.lyo.app`，用 `adb shell am start -W -n com.lyo.app/.MainActivity` 冷启动，同时录屏对齐启动动作、正文首次可读和首次可编辑的帧。连续测五次，单独记录读写耗时。首屏可读 ≤ 1.5 秒，可编辑 ≤ 2.0 秒。

用同一资料库重复打开 15 KB 文档、检索预置的 10,000 篇笔记和重开带缓存图表的笔记。打开文档 ≤ 150 ms，搜索 P95 ≤ 100 ms，命中图表缓存 ≤ 10 ms。记录测量版本、样本数和原始耗时。

## 断网与跨端渲染一致

打开飞行模式并关闭 Wi-Fi。冷启动、编辑、速记、查看附件、渲染公式与图表。用可调试构建的 WebView 检查 Console / Network，核对主帧 Loro WASM 成功、PlantUML WasmGC 或 JS 回退成功、Mermaid 为 SVG 文本、KaTeX 带本地字体和 MathML、无 CSP 错误及白名单外请求。

在 macOS、Windows、Android 打开同一综合笔记，深浅色各测一次。检查中英文标题、列表、待办、表格、代码高亮、公式、Mermaid、PlantUML、图片、附件和 Callout。核对块结构与 Markdown 导出一致。旋转手机并左右拖动宽表格/代码块，正文视口宽度保持稳定，代码复制、换行、图表模式切换及附件下载均可直接触控。

## 真机 IME 矩阵

| 输入法   | 操作                                                 | 预期                                             |
| -------- | ---------------------------------------------------- | ------------------------------------------------ |
| Gboard   | 拼音连打两句，中途改选候选，再提交；在待办末尾回车   | 只保留最终候选，光标跟随，新增待办               |
| 搜狗     | 整组提交 `# 标题` 和 `- 待办`                        | 各转换一次，中文正文完整                         |
| 百度     | 连续提交 `- [x] 完成`，回车新增空待办并退格          | 已选状态正确，空项按桌面规则退出                 |
| 三星键盘 | 在项目列表内回车和退格，组合中让另外一端更新旁边段落 | 分项、退格符合桌面规则，远端内容在上屏后合入一次 |

每个输入法重复切后台/前台、收起并重开键盘。检查软键盘格式栏始终贴合键盘并可执行 H2、待办、列表、代码、撤销、收起键盘。检查组合中的远端更新在提交之后一次合入，零重复字、吞字或光标跳动。

## Share Intent 冷启动与热唤起

1. 飞行模式下分别从浏览器、相册、文件管理器分享纯文本、独立链接、单张图片、PDF 和多张图片。每种输入测强制停止后的冷启动、后台热唤起和已有窗口的热分享。
2. 每次都只新增一个收集箱子页面，立即打开并提示「已保存到收集箱」。复查正文、链接、图片和普通附件，重启后可打开、可搜索。
3. 发送恰好 50 MiB 文件和 50 MiB + 1 字节文件。前者可入库，后者提示拒收且无子页面或 CAS 残留。多附件中单个文件超限时整条分享拒收。
4. 在待处理分享落盘后强制终止应用，再次打开。核对相同分享只生成一个子页面，后续分享仍能入库。

## 前后台与同步

恢复网络并配置 VPS 和 Koofr。确认 TLS 证书校验通过。编辑后即切后台，分别测试恢复和强停后重启，检查编辑已落盘，并验证有网络的前台恢复后 2 秒内发起增量同步。
