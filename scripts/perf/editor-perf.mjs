import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { defaultChromePath } from "../harness/platform.mjs";

const defaultChrome = defaultChromePath(process.platform);
const chrome = process.env.LYO_CHROME || defaultChrome;
const url = process.env.LYO_PERF_URL || "http://localhost:5198/";
const jsonOutput = process.argv.includes("--json");
const thresholds = {
  perCharScriptMs: 10,
  layoutCount: 90,
  recalcStyleCount: 65,
  scrollAvgMs: 18,
  scrollP95Ms: 20,
  scrollMaxMs: 30,
  shellMs: 150,
  fcpMs: 200,
};
if (!fs.existsSync(chrome)) {
  console.error(`editor-perf: Chrome executable not found at ${chrome}. Set LYO_CHROME to a Chrome binary.`);
  process.exit(1);
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
async function fetchJson(endpoint) {
  const response = await fetch(endpoint);
  if (!response.ok) throw new Error(`${endpoint} returned HTTP ${response.status}`);
  return response.json();
}
async function waitForJson(endpoint, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { return await fetchJson(endpoint); } catch { await sleep(100); }
  }
  throw new Error(`timed out waiting for ${endpoint}`);
}

const port = 9300 + (process.pid % 500);
// The profile lives in the OS temp dir: a killed run must never leave untracked files in the repo.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "lyo-editor-perf-"));
const browser = spawn(chrome, [
  "--headless=new", "--disable-gpu", "--no-sandbox", "--no-first-run", "--no-default-browser-check",
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank",
  // stderr is not consumed anywhere, so a piped stream could fill up and block Chrome.
], { stdio: "ignore" });
let socket;
let messageId = 0;
const pending = new Map();
function send(method, params = {}) {
  const id = ++messageId;
  socket.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}
try {
  const version = await waitForJson(`http://127.0.0.1:${port}/json/version`);
  const pages = await waitForJson(`http://127.0.0.1:${port}/json/list`);
  const page = pages.find((entry) => entry.type === "page") || (await (async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
    return response.json();
  })());
  socket = new WebSocket(page.webSocketDebuggerUrl || version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true }); });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Performance.enable");
  // Same viewport as the F-043 baseline measurements (1440x900 @2x), otherwise the numbers
  // are not comparable to the recorded baseline.
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  // The app does not publish shell timing on its own, so record it here: first paint plus the
  // moment the workspace shell and the editor appear in the DOM.
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      window.__lyoMarks = { t0: performance.now() };
      try {
        new PerformanceObserver((list) => { for (const entry of list.getEntries()) window.__lyoMarks[entry.name] = entry.startTime; }).observe({ type: "paint", buffered: true });
      } catch {}
      const timer = setInterval(() => {
        if (!window.__lyoMarks.shell && document.querySelector(".lyo-sidebar, .lyo-workspace")) window.__lyoMarks.shell = performance.now();
        if (!window.__lyoMarks.editor && document.querySelector(".ProseMirror")) { window.__lyoMarks.editor = performance.now(); clearInterval(timer); }
      }, 4);
    `,
  });
  const evaluate = async (expression, awaitPromise = true) => (await send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true })).result?.value;
  await send("Page.navigate", { url });
  await evaluate("(async () => { while (document.readyState === 'loading') await new Promise(resolve => setTimeout(resolve, 25)); return document.readyState; })()");
  await sleep(250);
  // The app opens on the home view, which has no editor. Create a page first so the run
  // measures a real document instead of an empty editor.
  await evaluate(`(() => { if (document.querySelector('.ProseMirror')) return true; const button = [...document.querySelectorAll('button')].filter((entry) => (entry.textContent || '').trim() === '新建页面').pop(); button?.click(); return !!button; })()`);
  const editorReady = await evaluate(`(async () => { const deadline = performance.now() + 10000; while (!document.querySelector('.ProseMirror') && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50)); return !!document.querySelector('.ProseMirror'); })()`);
  if (!editorReady) throw new Error("no .ProseMirror editor mounted; the perf run needs a document editor");
  // Same document shape as the F-043 baseline run (1501 blocks: headings, paragraphs, bullet
  // lists, code blocks and quotes), so the numbers stay comparable to the recorded baseline.
  const markdown = (() => {
    const parts = ["# 性能巡检文档\n"];
    for (let section = 1; section <= 300; section += 1) {
      parts.push(`\n## 第 ${section} 节 标题\n`);
      parts.push(`\n这是第 ${section} 节的正文段落，用来撑大文档体积，观察输入与滚动性能。Lyo 是一款本地优先的多端笔记应用。\n`);
      parts.push(`\n- 第 ${section} 节列表项 A\n- 第 ${section} 节列表项 B\n- 第 ${section} 节列表项 C\n`);
      parts.push(`\n\`\`\`js\nconst section${section} = ${section};\nfunction run${section}() {\n  return section${section} * 2;\n}\n\`\`\`\n`);
      parts.push(`\n> 第 ${section} 节引用文字。\n`);
    }
    return parts.join("");
  })();
  await evaluate(`(() => { const target = document.querySelector('.ProseMirror'); target.focus(); const data = new DataTransfer(); data.setData('text/plain', ${JSON.stringify(markdown)}); target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); return true; })()`);
  // The paste keeps saving and refreshing in the background for about three seconds; measuring
  // earlier would mix that work into the typing numbers, so wait for it to settle.
  await sleep(3000);
  const blocks = await evaluate(`document.querySelectorAll('.ProseMirror > *').length`);
  if (!(blocks >= 300)) throw new Error(`paste produced ${blocks} blocks; expected the 300-section document, so the run would measure an empty editor`);
  // Put a collapsed caret at the start of the first block and make sure the editor really has
  // focus, otherwise Input.insertText lands in the title input and the run measures nothing.
  await evaluate(`(() => { const target = document.querySelector('.ProseMirror'); const first = target.querySelector('p, h1'); const range = document.createRange(); range.setStart(first.firstChild || first, 0); range.collapse(true); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); target.focus(); return true; })()`);
  await sleep(300);
  const focused = await evaluate(`(() => { const target = document.querySelector('.ProseMirror'); const active = document.activeElement; return !!active && (active === target || target.contains(active)); })()`);
  if (!focused) throw new Error("the editor lost focus before typing; Input.insertText would not reach the document");
  const charsBefore = await evaluate(`document.querySelector('.ProseMirror').textContent.length`);
  const before = await send("Performance.getMetrics");
  const beforeMetrics = Object.fromEntries((before.metrics || []).map((metric) => [metric.name, metric.value]));
  for (let index = 0; index < 40; index += 1) await send("Input.insertText", { text: "字" });
  await sleep(600);
  const after = await send("Performance.getMetrics");
  const afterMetrics = Object.fromEntries((after.metrics || []).map((metric) => [metric.name, metric.value]));
  const metricDelta = (name) => (afterMetrics[name] ?? 0) - (beforeMetrics[name] ?? 0);
  const charsAfter = await evaluate(`document.querySelector('.ProseMirror').textContent.length`);
  if (!(charsAfter - charsBefore >= 40)) throw new Error(`typing inserted ${charsAfter - charsBefore} characters; expected 40, so the measurement is invalid`);
  // Same scroll method as the F-043 baseline: 120 animation frames, frame-to-frame deltas,
  // first sample dropped. Jumping a few percent of the document per sample measures two frames
  // of a much larger step and is not comparable to the recorded baseline.
  const scroll = await evaluate(`(async () => { const editor = document.querySelector('.ProseMirror'); let target = editor.parentElement; while (target && target.scrollHeight <= target.clientHeight + 4) target = target.parentElement; if (!target) return { samples: [], missing: true }; const samples = []; let last = performance.now(); const start = target.scrollTop; const max = target.scrollHeight - target.clientHeight; await new Promise((resolve) => { let step = 0; const tick = () => { const now = performance.now(); samples.push(now - last); last = now; step += 1; target.scrollTop = start + (max - start) * (step / 120); if (step < 120) requestAnimationFrame(tick); else resolve(); }; requestAnimationFrame(tick); }); samples.shift(); samples.sort((a, b) => a - b); return { samples, missing: false, scrollHeight: target.scrollHeight }; })()`);
  const sortedScroll = scroll.samples || [];
  const percentile = (items, ratio) => items.length ? items[Math.min(items.length - 1, Math.ceil(items.length * ratio) - 1)] : Number.NaN;
  const startup = await evaluate(`(() => { const paints = performance.getEntriesByType('paint'); const fcp = paints.find(entry => entry.name === 'first-contentful-paint')?.startTime ?? NaN; const marks = window.__lyoMarks; const values = marks && typeof marks === 'object' ? Object.entries(marks).flatMap(([name, value]) => typeof value === 'number' ? [{name, value}] : []) : []; const shell = values.find(entry => /shell/i.test(entry.name))?.value ?? performance.getEntriesByName('lyo-shell').at(-1)?.startTime ?? NaN; return {fcp, shell}; })()`);
  const result = {
    url,
    blocks,
    perCharScriptMs: metricDelta("ScriptDuration") * 1000 / 40,
    layoutCount: metricDelta("LayoutCount"),
    recalcStyleCount: metricDelta("RecalcStyleCount"),
    scrollAvgMs: sortedScroll.length ? sortedScroll.reduce((sum, value) => sum + value, 0) / sortedScroll.length : Number.NaN,
    scrollP95Ms: percentile(sortedScroll, 0.95),
    scrollMaxMs: sortedScroll.length ? sortedScroll.at(-1) : Number.NaN,
    scrollFrames: sortedScroll.length,
    scrollHeight: scroll.scrollHeight,
    shellMs: startup?.shell,
    fcpMs: startup?.fcp,
    thresholds,
    baseline: "F-043 input 8.15–8.47 ms/character, scroll max 18.7–20.3 ms",
  };
  const failures = Object.entries(thresholds).filter(([key, limit]) => !Number.isFinite(result[key]) || result[key] > limit).map(([key, limit]) => `${key}: measured ${result[key]} ms/count vs threshold ${limit}`);
  if (jsonOutput) console.log(JSON.stringify(result, null, 2));
  else {
    console.table(Object.fromEntries(Object.entries(result).filter(([key]) => key !== "thresholds" && key !== "baseline")));
  }
  if (failures.length) console.error(`editor-perf: ${failures.join("; ")} (baseline ${result.baseline})`);
  if (failures.length) process.exitCode = 1;
} catch (error) {
  console.error(`editor-perf: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  socket?.close();
  browser.kill();
  // Chrome keeps writing to the profile directory for a moment after SIGTERM.
  await new Promise((resolve) => {
    if (browser.exitCode !== null || browser.signalCode !== null) resolve(undefined);
    else { browser.once("exit", resolve); setTimeout(resolve, 3000); }
  });
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
