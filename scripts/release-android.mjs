import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TARGET = "aarch64-linux-android";
const CLI = ["dlx", "@tauri-apps/cli@2.13.0"];
const MIN_COMPILE_SDK = 36;
const BUILD_TOOLS = "36.0.0";
const APP = "apps/lyo-app";
const NATIVE = `${APP}/src-tauri`;
const MANIFEST = "AndroidManifest.share.xml";
const BRIDGE = "ShareIntentBridge.kt";
const ICON_MANIFEST = "app-icon.json";

const readJson = (name) => JSON.parse(fs.readFileSync(name, "utf8"));

function isDirectory(directory) {
  return Boolean(directory && fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory());
}

function highestCompileSdk(sdk) {
  const platforms = path.join(sdk, "platforms");
  if (!isDirectory(platforms)) return null;

  let compileSdk = null;
  for (const entry of fs.readdirSync(platforms)) {
    const version = Number(/^android-([1-9]\d*)$/.exec(entry)?.[1]);
    if (Number.isSafeInteger(version) && version >= MIN_COMPILE_SDK &&
        version > (compileSdk ?? 0) && isDirectory(path.join(platforms, entry))) {
      compileSdk = version;
    }
  }
  return compileSdk;
}

export function planAndroidRelease({ root, env, installedTargets, cliAvailable }) {
  const blockers = [];
  const warnings = [];
  let version = "0.0.0";
  let compileSdk = null;
  const required = [
    `${NATIVE}/tauri.android.conf.json`,
    `${NATIVE}/capabilities/mobile.json`,
    `${NATIVE}/android-templates/${MANIFEST}`,
    `${NATIVE}/android-templates/${BRIDGE}`,
    `${NATIVE}/android-templates/${ICON_MANIFEST}`,
    `${NATIVE}/icons/icon.png`,
  ];
  for (const file of required) {
    if (!fs.existsSync(path.join(root, file))) blockers.push(`恢复 ${file}`);
  }
  try {
    version = readJson(path.join(root, NATIVE, "tauri.conf.json")).version;
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) throw Error();
  } catch {
    version = "0.0.0";
    blockers.push("在 tauri.conf.json 中配置有效的发布版本");
  }
  const config = path.join(root, required[0]);
  if (fs.existsSync(config)) {
    try {
      const android = readJson(config);
      const csp = android.app.security.csp;
      if (android.bundle.android.minSdkVersion !== 26 ||
          !csp.includes("script-src 'self' 'wasm-unsafe-eval'") ||
          !csp.includes("connect-src 'self' ipc: https://sync.lyo.local https://koofr.eu;") ||
          !csp.includes("img-src 'self' blob: data:;")) throw Error();
    } catch {
      blockers.push("修复 tauri.android.conf.json 的 minSdkVersion 与 CSP");
    }
  }
  const mobileConfig = path.join(root, required[1]);
  if (fs.existsSync(mobileConfig)) {
    try {
      const mobile = readJson(mobileConfig);
      if (mobile.platforms.join() !== "android,iOS" ||
          mobile.permissions.join() !== "core:default,core:event:default") throw Error();
    } catch {
      blockers.push("修复 capabilities/mobile.json 的平台与权限");
    }
  }
  if (!isDirectory(env.ANDROID_HOME)) {
    blockers.push("设置 ANDROID_HOME 指向 Android SDK");
  } else {
    compileSdk = highestCompileSdk(env.ANDROID_HOME);
    if (!isDirectory(path.join(env.ANDROID_HOME, "platforms", `android-${MIN_COMPILE_SDK}`))) {
      blockers.push(`运行 sdkmanager "platforms;android-${MIN_COMPILE_SDK}"`);
    }
    if (!isDirectory(path.join(env.ANDROID_HOME, "build-tools", BUILD_TOOLS)))
      blockers.push(`运行 sdkmanager "build-tools;${BUILD_TOOLS}"`);
  }
  if (!isDirectory(env.ANDROID_NDK_HOME)) {
    blockers.push('运行 sdkmanager "ndk;27.2.12479018"，并设置 ANDROID_NDK_HOME');
  } else {
    const properties = path.join(env.ANDROID_NDK_HOME, "source.properties");
    const revision = fs.existsSync(properties) &&
      /^Pkg\.Revision\s*=\s*(\d+)/m.exec(fs.readFileSync(properties, "utf8"))?.[1];
    if (!revision || Number(revision) < 27) blockers.push("设置 ANDROID_NDK_HOME 指向 NDK 27 或更新版本");
  }
  const java = env.JAVA_HOME && path.join(env.JAVA_HOME, "bin", "java");
  const javaVersion = java && spawnSync(java, ["-version"], { encoding: "utf8" });
  if (!javaVersion || javaVersion.status !== 0 || !/version "21(?:[.+"])/.test(javaVersion.stderr + javaVersion.stdout))
    blockers.push("安装 JDK 21，并设置 JAVA_HOME");
  if (!installedTargets.includes(TARGET)) blockers.push(`运行 rustup target add ${TARGET}`);
  if (!cliAvailable) blockers.push(`运行 pnpm ${CLI.join(" ")} --version 并修复 CLI 安装`);
  if (env.LYO_ANDROID_KEYSTORE) {
    if (!fs.existsSync(env.LYO_ANDROID_KEYSTORE) || !env.LYO_ANDROID_KEY_ALIAS || !env.LYO_ANDROID_KEY_PASSWORD)
      blockers.push("配置可读的 LYO_ANDROID_KEYSTORE、LYO_ANDROID_KEY_ALIAS 与 LYO_ANDROID_KEY_PASSWORD");
  } else {
    warnings.push("使用 dist/android-signing 下的持久本机签名密钥");
  }
  const output = path.join(root, "dist", "android");
  return {
    version, compileSdk, blockers, warnings,
    artifacts: [
      path.join(output, `Lyo-${version}-android-arm64.apk`),
      path.join(output, "updates-latest.json"),
    ],
  };
}

function run(command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} 退出码 ${result.status}`);
}

export function syncAndroidIcons(root, project, env) {
  const manifest = path.join(root, NATIVE, "android-templates", ICON_MANIFEST);
  const staging = path.join(project, "app", "build", "lyo-icons");
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  run("pnpm", [...CLI, "icon", manifest, "--output", staging], path.join(root, APP), env);
  const source = path.join(staging, "android");
  const res = path.join(project, "app", "src", "main", "res");
  copyTree(source, res);
  // The generated project ships template drawables that would shadow the
  // adaptive icon written above.
  for (const stale of [
    path.join("drawable", "ic_launcher_background.xml"),
    path.join("drawable-v24", "ic_launcher_foreground.xml"),
  ]) {
    fs.rmSync(path.join(res, stale), { force: true });
  }
  fs.rmSync(staging, { recursive: true, force: true });
}

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    else fs.copyFileSync(source, target);
  }
}

export function syncAndroidTls(root, project) {
  const lock = fs.readFileSync(path.join(root, "Cargo.lock"), "utf8");
  const version = /name = "rustls-platform-verifier-android"\nversion = "([^"]+)"/.exec(lock)?.[1];
  if (!version) throw new Error("Cargo.lock 缺少 Android TLS 验证器");
  const app = path.join(project, "app");
  const gradle = path.join(app, "build.gradle.kts");
  const base = fs.readFileSync(gradle, "utf8")
    .replace(/\n\/\/ BEGIN Lyo TLS[\s\S]*?\/\/ END Lyo TLS\n/g, "");
  const repo = "https://raw.githubusercontent.com/rustls/rustls-platform-verifier/maven-archive/android-release-support/maven";
  fs.writeFileSync(gradle, `${base}
// BEGIN Lyo TLS
repositories {
    maven {
        url = uri("${repo}")
        content { includeGroup("org.rustls") }
    }
}
dependencies {
    implementation("org.rustls:rustls-platform-verifier:${version}")
}
android {
    buildTypes {
        getByName("release") {
            proguardFiles("lyo-tls.pro")
        }
    }
}
androidComponents {
    onVariants(selector().withBuildType("release")) { variant ->
        variant.packaging.jniLibs.useLegacyPackaging.set(true)
    }
}
// END Lyo TLS
`);
  fs.writeFileSync(path.join(app, "lyo-tls.pro"), [
    "-keep, includedescriptorclasses class org.rustls.platformverifier.** { *; }",
    "-keepclasseswithmembernames class com.lyo.app.MainActivity { native <methods>; }",
    "",
  ].join("\n"));
}

function parseGoogleMavenMirror(mirror) {
  const value = mirror?.trim();
  if (!value) return null;

  const url = URL.parse(value);
  if (!url || !/^https:\/\/[^/\\?#]/i.test(value) || /[\s\\]/.test(value))
    throw new Error("LYO_ANDROID_GOOGLE_MAVEN_MIRROR 必须是有效的 HTTPS URL");
  return url.href;
}

function syncAndroidRepositories(project, mirror) {
  // Escape Kotlin string interpolation as well as the quotes and backslashes.
  const kotlinUrl = mirror === null ? null : JSON.stringify(mirror).replaceAll("$", () => "\\$");
  for (const script of ["buildSrc/build.gradle.kts", "build.gradle.kts"]) {
    const file = path.join(project, script);
    const source = fs.readFileSync(file, "utf8");
    // Normalize both current blocks and legacy blocks followed by google().
    const base = source.replace(
      /^([ \t]*)\/\/ BEGIN Lyo Maven Mirror\r?\n[\s\S]*?^\1\/\/ END Lyo Maven Mirror([ \t]*)(\r?\n|$)(^\1google\(\)[ \t]*(?:\r?\n|$))?/gm,
      (_, indent, trailing, lineEnd, legacyGoogle) =>
        legacyGoogle ?? `${indent}google()${trailing}${lineEnd}`,
    );
    const configured = kotlinUrl === null ? base : base.replace(
      /^([ \t]*)google\(\)([ \t]*)(\r?\n|$)/gm,
      (_, indent, trailing, lineEnd) => [
        `${indent}// BEGIN Lyo Maven Mirror`,
        `${indent}maven { url = uri(${kotlinUrl}) }`,
        `${indent}// END Lyo Maven Mirror${trailing}`,
      ].join(lineEnd || "\n") + lineEnd,
    );
    if (configured !== source) fs.writeFileSync(file, configured);
  }
}

export function syncAndroidTemplates(root, project, { compileSdk, googleMavenMirror }) {
  const mirror = parseGoogleMavenMirror(googleMavenMirror);
  const templates = path.join(root, NATIVE, "android-templates");
  const { identifier } = readJson(path.join(root, NATIVE, "tauri.conf.json"));
  const sources = path.join(project, "app", "src", "main");
  const activity = path.join(sources, "java", ...identifier.split("."), "MainActivity.kt");
  const code = fs.readFileSync(path.join(templates, BRIDGE), "utf8")
    .replace(/^package com\.lyo\.app$/m, `package ${identifier}`);
  fs.writeFileSync(activity, code);

  const manifest = path.join(sources, "AndroidManifest.xml");
  const start = "<!-- Lyo share filters -->";
  const end = "<!-- End Lyo share filters -->";
  const base = fs.readFileSync(manifest, "utf8")
    .replace(/<activity\b[^>]*>/, (tag) =>
      tag.includes("android:windowSoftInputMode")
        ? tag.replace(/android:windowSoftInputMode="[^"]*"/, 'android:windowSoftInputMode="adjustResize"')
        : tag.replace(">", '\n            android:windowSoftInputMode="adjustResize">'),
    );
  const filters = fs.readFileSync(path.join(templates, MANIFEST), "utf8").trim();
  const block = `${start}\n${filters}\n${end}`;
  const left = base.indexOf(start);
  const right = base.indexOf(end);
  if ((left < 0) !== (right < 0) || !base.includes("</activity>"))
    throw new Error("AndroidManifest.xml 的分享过滤器位置无效");
  fs.writeFileSync(manifest, left < 0
    ? base.replace("</activity>", `${block}\n        </activity>`)
    : `${base.slice(0, left)}${block}${base.slice(right + end.length)}`);

  const gradle = path.join(project, "app", "build.gradle.kts");
  const appBuild = fs.readFileSync(gradle, "utf8");
  const configured = appBuild.replace(
    /^([ \t]*(?:compileSdk|targetSdk)[ \t]*=[ \t]*)\d+\b/gm,
    (_, assignment) => assignment + compileSdk,
  );
  if (configured !== appBuild) fs.writeFileSync(gradle, configured);
  syncAndroidRepositories(project, mirror);
}

function apkOutputs(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return apkOutputs(file);
    return entry.name.endsWith(".apk") ? [file] : [];
  });
}

function signingKey(root, env) {
  if (env.LYO_ANDROID_KEYSTORE) {
    return {
      keystore: path.resolve(root, env.LYO_ANDROID_KEYSTORE),
      alias: env.LYO_ANDROID_KEY_ALIAS,
      password: env.LYO_ANDROID_KEY_PASSWORD,
    };
  }
  const directory = path.join(root, "dist", "android-signing");
  const keystore = path.join(directory, "release.p12");
  const passwordFile = path.join(directory, "key-password");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(passwordFile)) {
    if (fs.existsSync(keystore)) throw new Error("找不到本机签名密钥的密码文件");
    fs.writeFileSync(passwordFile, randomBytes(24).toString("hex"), { mode: 0o600, flag: "wx" });
  }
  const password = fs.readFileSync(passwordFile, "utf8");
  const alias = "lyo";
  if (!fs.existsSync(keystore)) {
    run(path.join(env.JAVA_HOME, "bin", "keytool"), [
      "-genkeypair", "-keystore", keystore, "-storetype", "PKCS12", "-alias", alias,
      "-keyalg", "RSA", "-keysize", "3072", "-validity", "10000", "-dname", "CN=Lyo",
      "-storepass:env", "LYO_LOCAL_SIGNING_PASSWORD",
    ], root, { ...env, LYO_LOCAL_SIGNING_PASSWORD: password });
  }
  return { keystore, alias, password };
}

function main() {
  const root = process.cwd();
  const env = process.env;
  const googleMavenMirror = parseGoogleMavenMirror(env.LYO_ANDROID_GOOGLE_MAVEN_MIRROR);
  const app = path.join(root, APP);
  const installedTargets = spawnSync("rustup", ["target", "list", "--installed"], { encoding: "utf8" })
    .stdout?.trim().split(/\s+/) ?? [];
  const cliAvailable = spawnSync("pnpm", [...CLI, "--version"], { cwd: app, stdio: "ignore" }).status === 0;
  const plan = planAndroidRelease({ root, env, installedTargets, cliAvailable });
  if (process.argv.includes("--plan")) {
    console.log(JSON.stringify(plan, null, 2));
    if (plan.blockers.length) process.exitCode = 1;
    return;
  }
  if (plan.blockers.length) throw new Error(plan.blockers.join("\n"));
  const buildEnv = { ...env, NDK_HOME: env.ANDROID_NDK_HOME, ANDROID_SDK_ROOT: env.ANDROID_HOME };
  run("pnpm", ["--filter", "@lyo/app", "build"], root, buildEnv);
  const project = path.join(root, NATIVE, "gen", "android");
  if (!fs.existsSync(path.join(project, "gradlew")))
    run("pnpm", [...CLI, "android", "init", "--ci", "--skip-targets-install"], app, buildEnv);
  syncAndroidTemplates(root, project, { compileSdk: plan.compileSdk, googleMavenMirror });
  syncAndroidIcons(root, project, buildEnv);
  syncAndroidTls(root, project);
  const outputs = path.join(project, "app", "build", "outputs", "apk");
  // Limit cleanup to generated APKs; the freshly initialized Gradle setup
  // has no plugin metadata until the Tauri CLI has built once.
  fs.rmSync(outputs, { recursive: true, force: true });
  run("pnpm", [...CLI, "android", "build", "--target", "aarch64", "--apk", "--split-per-abi", "--ci"], app, buildEnv);
  const candidates = apkOutputs(outputs).filter((file) =>
    /arm64/i.test(path.basename(file)) && /release/i.test(path.basename(file)),
  );
  if (candidates.length !== 1) throw new Error(`预期一个 ARM64 APK，找到 ${candidates.length}`);
  const [apk, manifest] = plan.artifacts;
  const output = path.dirname(apk);
  fs.mkdirSync(output, { recursive: true });
  const key = signingKey(root, buildEnv);
  const tools = path.join(env.ANDROID_HOME, "build-tools", BUILD_TOOLS);
  const temporary = `${apk}.tmp`;
  try {
    run(path.join(tools, "apksigner"), [
      "sign", "--ks", key.keystore, "--ks-key-alias", key.alias,
      "--ks-pass", "env:LYO_LOCAL_SIGNING_PASSWORD", "--out", temporary, candidates[0],
    ], root, { ...buildEnv, LYO_LOCAL_SIGNING_PASSWORD: key.password });
    run(path.join(tools, "apksigner"), ["verify", temporary], root, buildEnv);
    const signedApk = fs.readFileSync(temporary);
    const sha256 = createHash("sha256").update(signedApk).digest("hex");
    const apkMiB = (signedApk.length / (1024 * 1024)).toFixed(2);
    const update = {
      version: plan.version,
      sha256,
      signature: null,
      published_at: Date.now(),
      url: `https://sync.lyo.local/updates/${path.basename(apk)}`,
    };
    fs.writeFileSync(`${manifest}.tmp`, `${JSON.stringify(update, null, 2)}\n`);
    fs.renameSync(temporary, apk);
    fs.renameSync(`${manifest}.tmp`, manifest);
    console.log(`release-android: ${apk} (${apkMiB} MiB, ${sha256})`);
  } finally {
    for (const file of [temporary, `${temporary}.idsig`, `${manifest}.tmp`]) {
      fs.rmSync(file, { force: true });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`release-android: ${error.message}`);
    process.exitCode = 1;
  }
}
