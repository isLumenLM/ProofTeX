// 阅读页冒烟测试：在本机启动 ProofTeX 服务和无头 Edge/Chrome，用 DevTools 协议模拟真实鼠标操作。
// 只访问 127.0.0.1；浏览器使用临时配置目录并关闭同步、扩展和后台联网。不需要安装任何 npm 包（Node ≥ 22）。
//
// 用法（Windows）：
//   set PROOFTEX_PYTHON=C:\path\to\python.exe
//   set PROOFTEX_BROWSER=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe
//   node scripts\ui_smoke.mjs        四个部分同时运行；加 1 到 4 只运行其中一部分
// 产物：.tmp-ui/shots/*.png 截图与 result-*.json；其余临时文件在结束时删除。
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PY = process.env.PROOFTEX_PYTHON || "python";
const BROWSER = process.env.PROOFTEX_BROWSER;
const PART = Number(process.argv[2] || 0); // 各部分用各自的目录和端口，互不影响
const PORT = Number(process.env.PROOFTEX_UI_PORT || 8765) + PART * 10;
const CDP_PORT = Number(process.env.PROOFTEX_CDP_PORT || 9333) + PART * 10;
const WORK = path.join(REPO, ".tmp-ui", `part${PART}`);
const PAPER = path.join(WORK, "我的 论文"); // 含中文和空格的路径
const SHOTS = path.join(REPO, ".tmp-ui", "shots");

if (!PART) {
  const runs = await Promise.all([1, 2, 3, 4].map((n) => new Promise((resolve) => {
    const p = spawn(process.execPath, [fileURLToPath(import.meta.url), String(n)], { env: process.env });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { out += d; });
    p.on("exit", (code) => { console.log(`==== 第 ${n} 部分\n${out}`); resolve({ code, ok: (out.match(/^PASS /gm) || []).length, bad: (out.match(/^FAIL /gm) || []).length }); });
  })));
  const [ok, bad] = [runs.reduce((s, r) => s + r.ok, 0), runs.reduce((s, r) => s + r.bad, 0)];
  console.log(`合计 ${ok}/${ok + bad} 通过${runs.some((r) => r.code && !r.bad) ? "（中途出错）" : ""}`);
  process.exit(runs.some((r) => r.code) ? 1 : 0);
}

const env = { ...process.env, PROOFTEX_HOME: path.join(WORK, "home"), PYTHONIOENCODING: "utf-8",
  GIT_AUTHOR_NAME: "smoke", GIT_AUTHOR_EMAIL: "smoke@example.invalid", GIT_COMMITTER_NAME: "smoke", GIT_COMMITTER_EMAIL: "smoke@example.invalid" };
delete env.PROOFTEX_REMOTE_HOST;
const checks = [];
const pageErrors = [];
const procs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const step = (msg) => console.log(`... ${msg}`);

function check(ok, msg, detail) {
  checks.push({ ok: !!ok, msg, ...(detail !== undefined ? { detail } : {}) });
  console.log(`${ok ? "PASS" : "FAIL"} ${msg}${detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`);
}

function cli(...args) {
  const r = spawnSync(PY, ["-B", "-m", "prooftex", ...args, "--project", PAPER], { cwd: REPO, env, encoding: "utf-8" });
  try { return JSON.parse(r.stdout); } catch { throw new Error(`CLI 输出无法解析：${r.stdout}\n${r.stderr}`); }
}

/** 编译一次。编译不过时命令行也返回 ok，要看编译的状态；失败的原因直接写进测试结果。 */
function compiles() {
  const b = cli("build"), ok = b.build?.status === "ok";
  if (!ok) console.log("编译没有通过", JSON.stringify(b).slice(0, 4000));
  return ok;
}

function copySample(dest) {
  fs.cpSync(path.join(REPO, "prooftex", "sample"), dest, {
    recursive: true, filter: (src) => !/[\\/]build([\\/]|$)|\.log$/.test(path.relative(REPO, src)),
  });
}

function prepare() {
  fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  fs.mkdirSync(SHOTS, { recursive: true });
  copySample(PAPER);
}

// ---------- 最小 CDP 客户端 ----------
class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.handlers = [];
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method) {
        for (const h of this.handlers) h(msg);
      }
    };
  }
  open() { return new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; }); }
  send(method, params = {}, timeout = 20000) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP 超时：${method}`)); }, timeout);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
    });
  }
  async eval(expr) {
    const r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  async waitFor(expr, timeout = 15000, label = expr) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try { if (await this.eval(expr)) return true; } catch { /* 页面尚未就绪 */ }
      await sleep(150);
    }
    throw new Error(`等待超时：${label}`);
  }
  async shot(name) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
  }
  // modifiers：1 = Alt，8 = Shift
  async mouse(type, x, y, buttons = 1, modifiers = 0) {
    await this.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: 1, modifiers });
  }
  async drag([x0, y0], [x1, y1], steps = 8, modifiers = 0) {
    await this.mouse("mouseMoved", x0, y0, 0, modifiers);
    await this.mouse("mousePressed", x0, y0, 1, modifiers);
    for (let i = 1; i <= steps; i++) await this.mouse("mouseMoved", x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, 1, modifiers);
    await this.mouse("mouseReleased", x1, y1, 0, modifiers);
  }
  async clickAt(x, y, modifiers = 0) {
    await this.mouse("mouseMoved", x, y, 0, modifiers);
    await this.mouse("mousePressed", x, y, 1, modifiers);
    await this.mouse("mouseReleased", x, y, 0, modifiers);
  }
  async click(selector) {
    const ok = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; e.click(); return true; })()`);
    if (!ok) throw new Error(`找不到元素：${selector}`);
  }
  async type(selector, text) {
    await this.eval(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    await this.send("Input.insertText", { text });
  }
  /** 输入法正在组字：text 是还没变成汉字的拼音；接着 Input.insertText 就是选好了字。 */
  compose(text) { return this.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length }); }
}

async function startServer(args = ["--project", PAPER], port = PORT, extra = {}) {
  const p = spawn(PY, ["-B", "-m", "prooftex", "serve", ...args, "--port", String(port)], { cwd: REPO, env: { ...env, ...extra } });
  procs.push(p);
  p.stderr.on("data", (d) => { if (String(d).trim()) console.log(`SERVER ${String(d).trim()}`); });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("服务启动超时")), 20000);
    p.stdout.on("data", (d) => { if (String(d).includes("http://127.0.0.1")) { clearTimeout(t); resolve(); } });
    p.on("exit", (c) => reject(new Error(`服务退出：${c}`)));
  });
  return p;
}

async function startBrowser() {
  if (!BROWSER) throw new Error("请设置 PROOFTEX_BROWSER 为 Edge 或 Chrome 的路径");
  const p = spawn(BROWSER, [
    // 通过 SSH 等非交互会话运行时 GPU 进程无法工作，必须这样组合才能正常出帧、截图
    "--headless=new", "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4", /* 有鼠标：指着才出现的按钮按真实情况测 */ "--disable-gpu", "--disable-gpu-compositing", "--in-process-gpu", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(WORK, "profile")}`,
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-sync",
    "--disable-extensions", "--disable-component-update", "--disable-features=msEdgeSidebar,Translate",
    "--window-size=1500,1000", "--force-device-scale-factor=1", "about:blank",
  ], { stdio: "ignore" });
  procs.push(p);
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* 浏览器尚未就绪 */ }
    await sleep(200);
  }
  throw new Error("浏览器调试端口未就绪");
}

// 页面内：在 PDF 文本层中找到一段文字（可跨多个 span），返回起止坐标
const locate = (text, pageNum = null) => `(() => {
  const want = ${JSON.stringify(text)};
  for (const page of document.querySelectorAll(".page")) {
    if (${JSON.stringify(pageNum)} !== null && page.dataset.page !== String(${JSON.stringify(pageNum)})) continue;
    const nodes = [...page.querySelectorAll(".textLayer span")].map((s) => s.firstChild).filter((n) => n && n.nodeType === 3);
    let all = "", map = [];
    for (const n of nodes) for (let i = 0; i < n.data.length; i++) { all += n.data[i]; map.push([n, i]); }
    const k = all.indexOf(want);
    if (k < 0) continue;
    map[k][0].parentElement.scrollIntoView({ block: "center" });
    const box = (j) => { const r = document.createRange(); r.setStart(map[j][0], map[j][1]); r.setEnd(map[j][0], map[j][1] + 1); return r.getBoundingClientRect(); };
    const a = box(k), z = box(k + want.length - 1);
    return { start: [a.left + 0.5, a.top + a.height / 2], end: [z.right - 0.5, z.top + z.height / 2], mid: [(a.left + a.right) / 2, a.top + a.height / 2], top: a.top };
  }
  return null;
})()`;


const marks = `({ bars: document.querySelectorAll("#pages .chg-bar").length, ins: document.querySelectorAll("#pages .chg-ins").length,
  del: [...document.querySelectorAll("#pages .chg-del")].map((x) => x.dataset.deleted), hl: document.querySelectorAll("#pages .hl").length,
  balloons: document.querySelectorAll(".balloon").length })`;

async function waitRendered(cdp, n = 1) {
  await cdp.waitFor(`document.querySelector('.page[data-page="${n}"]')?.dataset.rendered === "1"`, 30000, `第 ${n} 页渲染`);
}

/** 启动服务和浏览器，打开阅读页。 */
async function openPage() {
  step("启动服务");
  const server = await startServer();
  step("启动浏览器");
  const cdp = new CDP(await startBrowser());
  globalThis.cdpForDebug = cdp;
  await cdp.open();
  cdp.handlers.push((m) => {
    if (m.method === "Runtime.exceptionThrown") pageErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(m.params.type)) {
      pageErrors.push(`console.${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description).join(" ")}`);
    }
    if (m.method === "Log.entryAdded" && m.params.entry.level === "error") pageErrors.push(`log: ${m.params.entry.text} ${m.params.entry.url || ""}`);
    if (m.method === "Page.javascriptDialogOpening") { // 页面弹出对话框：记下内容并关闭，避免页面卡住
      pageErrors.push(`dialog(${m.params.type}): ${m.params.message}`);
      cdp.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
    }
  });
  await Promise.all(["Runtime.enable", "Page.enable", "Log.enable"].map((m) => cdp.send(m)));
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] }); // 截图不随测试机的外观变化
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await waitRendered(cdp, 1);
  cdp.key = async (k, code = "", modifiers = 0) => {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, modifiers, ...(k === "Enter" ? { text: "\r" } : {}), windowsVirtualKeyCode: k.length === 1 ? k.toUpperCase().charCodeAt(0) : { Enter: 13, Escape: 27 }[k] || 0 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, modifiers });
  };
  cdp.find = async (t) => { // 修订稿正要换上时先等它换好，免得取到旧页面上的位置
    await cdp.waitFor(`!document.getElementById("btn-marks").classList.contains("busy")`, 60000, "修订稿排好");
    for (let i = 0; i < 60; i++) {
      const a = await cdp.eval(locate(t));
      await sleep(200);
      const b = a && await cdp.eval(locate(t));
      if (b && Math.hypot(a.start[0] - b.start[0], a.start[1] - b.start[1]) < 1) return b;
    }
    throw new Error(`等待超时：找到文字 ${t}`);
  };
  cdp.text = (sel) => cdp.eval(`document.querySelector(${JSON.stringify(sel)}).textContent`);
  return { server, cdp };
}

const SIDE = `!document.body.classList.contains("side-hidden")`;

function noErrors() {
  const unexpected = pageErrors.filter((e) => !/favicon|status of 409/.test(e));
  check(unexpected.length === 0, "页面无脚本错误或控制台报错", unexpected.slice(0, 10));
}

async function part1() {
  prepare();
  const init = cli("version", "init");
  check(init.ok && init.commit?.subject === "初始版本", "命令行用 git 初始化稿件并提交初始版本", init.error);
  const b = cli("build");
  check(b.ok && b.build.status === "ok", "命令行编译样例", b.build?.status);
  const { cdp } = await openPage();
  const first = await cdp.eval(`({
    pages: document.querySelectorAll(".page").length,
    textview: !!document.querySelector("#textview, #view-switch, .tv-paper"),
    tabs: [...document.querySelectorAll(".tabs button")].map((x) => x.textContent.trim()),
    versions: document.querySelectorAll("#ver-list .ver").length,
    zh: document.querySelector('.page[data-page="1"] .textLayer').textContent.replace(/\\s+/g, "") })`);
  check(first.pages === 2 && !first.textview && first.zh.includes("该提升在三个合成数据集上保持一致"), "只用 PDF 显示（没有文字视图）", first);
  check(first.tabs.length === 3 && first.tabs[0].startsWith("批注") && first.tabs[1].startsWith("修改"), "右侧为“批注 / 修改 / 译文”三个页签", first.tabs);
  check(first.versions === 1, "版本列表来自 git（初始版本）", first.versions);
  await cdp.shot("01-pdf");

  const { find, text, key } = cdp;
  const mfile = path.join(PAPER, "sections", "method.tex");
  const src = () => fs.readFileSync(mfile, "utf-8");
  const fit = await cdp.eval(`(() => { const v = document.getElementById("viewer"); return [v.scrollWidth, v.clientWidth]; })()`);
  check(fit[0] <= fit[1], "默认适合宽度，没有横向滚动条", fit);

  step("翻阅，论文里的链接");
  {
    const top = () => cdp.eval(`Math.round(document.getElementById("viewer").scrollTop)`);
    const page = (k, code) => async () => { // 滚动由浏览器自己做，要发原始的按键
      await cdp.send("Input.dispatchKeyEvent", { type: k === " " ? "keyDown" : "rawKeyDown", key: k, windowsVirtualKeyCode: code, ...(k === " " ? { text: " " } : {}) });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, windowsVirtualKeyCode: code });
      await sleep(500);
      return top();
    };
    const [pgdn, space, home] = [page("PageDown", 34), page(" ", 32), page("Home", 36)];
    const read = [await top(), await pgdn(), await home()];
    await cdp.clickAt(...await cdp.eval(`(() => { const r = document.getElementById("zoom-label").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`)); // 用鼠标点过顶栏的按钮
    await sleep(300);
    read.push(await space(), await home());
    check(read[1] > read[0] + 200 && read[2] === 0 && read[3] > 200 && read[4] === 0, "打开就能用 PageDown、空格翻；点过顶栏的按钮之后也一样", read);
    const ref = (await find("examples [1")).end, from = await top();
    await cdp.mouse("mouseMoved", ref[0] - 90, ref[1] - 40, 0);
    await cdp.mouse("mouseMoved", ref[0] - 2, ref[1], 0);
    await cdp.waitFor(`!document.getElementById("peek").hidden && document.querySelector("#peek canvas")`, 6000, "链接的预览");
    const seen = await cdp.eval(`(() => { const c = document.querySelector("#peek canvas"), d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let ink = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 128) ink++; return [c.width, c.height, ink, document.getElementById("peek").textContent, document.querySelectorAll(".link-hot").length]; })()`);
    check(seen[0] > 200 && seen[1] < 160 && seen[2] > 300 && seen[3] === "第 2 页" && seen[4] === 1, "指向引用，就地看到那条文献", seen);
    await cdp.shot("01b-peek");
    await cdp.clickAt(ref[0] - 2, ref[1]);
    await cdp.waitFor(`!document.getElementById("btn-back").hidden && document.getElementById("page-input").value === "2"`, 5000, "点引用跳过去");
    await sleep(500);
    const went = [await top(), await text("#btn-back"), await cdp.eval(`document.getElementById("peek").hidden && document.getElementById("composer").hidden`)];
    await cdp.eval(`document.getElementById("viewer").scrollTop = 0`);
    await sleep(300);
    check(await text("#btn-back") === "返回", "自己滚回了出发的那一页，返回按钮不写“第 1 页”");
    await cdp.click("#btn-back");
    await cdp.waitFor(`document.getElementById("btn-back").hidden`, 5000, "回到刚才的位置");
    await sleep(700);
    check(went[0] > from + 200 && went[1] === "第 1 页" && went[2] && Math.abs(await top() - from) < 3, "点引用跳到文献，再一步回到刚才读的地方", [from, went, await top()]);
    await cdp.mouse("mouseMoved", 20, 500, 0);
    await cdp.eval(`document.getElementById("viewer").scrollTop = 0`);
  }
  await cdp.click("#btn-left");
  await sleep(500);
  await cdp.waitFor(`document.querySelectorAll("#out-list .out-final").length >= 2`, 10000, "左侧的章节");
  const heads = await cdp.eval(`(() => { return [...document.querySelectorAll("#out-list .out-name")].map((o) => o.textContent.trim()).filter((t) => t !== "摘要"); })()`);
  check(heads.length === 2 && heads[0].includes("Introduction") && heads[1].includes("Method"), "章节目录", heads);
  const centered = `(() => { const v = document.getElementById("viewer"), a = v.getBoundingClientRect(), b = document.querySelector(".page").getBoundingClientRect(); return Math.abs((b.left - a.left) - (a.left + v.clientWidth - b.right)); })()`;
  check(await cdp.eval(centered) < 3, "没有批注时页面居中", await cdp.eval(centered));
  await cdp.eval(`[...document.querySelectorAll("#out-list .out-go")].find((b) => b.textContent.includes("Method")).click()`);
  const cur = `document.querySelector('#out-list [aria-current="true"]')?.textContent.includes("Method")`;
  await cdp.waitFor(cur, 3000, "左侧跟着阅读位置走").catch(() => {});
  check(await cdp.eval(cur), "点一节就跳过去，左侧标出正在读的一节");
  const sum0 = await text("#out-sum");
  await cdp.click(`#out-list .out-final[data-key^="Introduction"], #out-list .out-final[data-key*="Introduction"]`);
  await cdp.waitFor(`document.querySelector("#out-list .s-final .out-final")?.getAttribute("aria-pressed") === "true"`, 8000, "标定稿").catch(() => {});
  await cdp.shot("01-progress");
  const dots = await cdp.eval(`[...document.querySelectorAll("#out-list .out-text")].map((n) => getComputedStyle(n).backgroundClip)`);
  const reach = await cdp.eval(`["#edge-left button", "#edge-side button"].map((s) => { const e = document.querySelector(s), b = e.getBoundingClientRect(); return document.elementFromPoint(b.right + 5, b.top + b.height / 2) === e; })`);
  check(reach.every(Boolean), "栏边的窄按钮，点偏几个像素也算点中", reach);
  check(dots.length && dots.every((c) => c === "content-box"), "目录的点线不会铺到编号底下，标题折行后也不露出来", dots);
  const prog = [sum0, await text("#out-sum"), cli("progress", "--json").sections.map((s) => [s.title, s.words, s.state])];
  check(/^已定稿 0 \/ \d+ 节，共 [\d,]+ [字词]$/.test(prog[0]) && prog[1].startsWith("已定稿 1 /") && prog[2].some(([t, , s]) => t.includes("Introduction") && s === "final"), "左侧能看进度、标定稿，命令行读到的一致", prog);
  const wide = (s) => cdp.eval(`document.querySelector("${s}").offsetWidth`);
  const pull = async (s, dx) => {
    const [x, y] = await cdp.eval(`(() => { const r = document.querySelector("${s}").getBoundingClientRect(); return [r.left + r.width / 2, r.top + 400]; })()`);
    await cdp.drag([x, y], [x + dx, y]);
    await sleep(400);
  };
  const w0 = [await wide("#left"), await wide("#sidebar"), await wide("#viewer")];
  await pull("#split-left", 60);
  await pull("#split-side", -80);
  const mid = async (s) => { await cdp.clickAt(...await cdp.eval(`(() => { const r = document.querySelector("${s} button").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`)); await sleep(400); return Promise.all([wide("#left"), wide("#sidebar")]); };
  const mids = [await mid("#edge-left"), await mid("#edge-side")];
  await cdp.shot("01-edges");
  mids.push(await mid("#edge-left"), await mid("#edge-side"));
  check(JSON.stringify(mids) === "[[0,452],[0,0],[348,0],[348,452]]", "边线正中的按钮收起、打开两侧栏", mids);
  const w1 = [await wide("#left"), await wide("#sidebar"), await wide("#viewer")];
  await cdp.shot("01-resized");
  check(w1[0] === w0[0] + 60 && w1[1] === w0[1] + 80 && w1[2] === w0[2] - 140 && await cdp.eval(centered) < 3 && await cdp.eval(`document.getElementById("composer").hidden && !String(getSelection())`), "拖动两侧栏的边线调整宽度，论文跟着重新排布", { w0, w1 });
  await pull("#split-side", 2000);
  const shut = await cdp.eval(`document.body.classList.contains("side-hidden")`);
  await key("\\");
  check(shut && await wide("#sidebar") === w1[1], "拖到很窄就关上，再打开还是原来的宽度", [shut, await wide("#sidebar")]);
  await cdp.eval(`document.getElementById("split-side").dispatchEvent(new MouseEvent("dblclick"))`);
  await cdp.eval(`localStorage.removeItem("prooftex.panel")`);
  await key("[");
  await sleep(400);
  check(await wide("#left") === 0 && await wide("#sidebar") === 372, "按 [ 关闭左侧栏；双击边线恢复默认宽度", [await wide("#left"), await wide("#sidebar")]);

  step("选中文字直接批注");
  const sel = await find("all three synthetic datasets");
  await cdp.clickAt(...sel.mid);
  await sleep(300);
  check(await cdp.eval(`document.getElementById("composer").hidden`), "单击不会打开批注框");
  await cdp.drag(sel.start, sel.end);
  await cdp.waitFor(`!document.getElementById("composer").hidden`, 5000, "选中后批注框直接出现");
  check((await text("#composer-quote")) === "all three synthetic datasets", "选中文字后批注框立即出现，引用选中的文字");
  await cdp.type("#composer-body", "表格里只有两个数据集，请改成一致。");
  await cdp.shot("02-composer");
  await cdp.click('#composer button[type="submit"]');
  await cdp.waitFor(`document.getElementById("composer").hidden && document.querySelector('#comment-list .item[data-id="C001"]')`, 8000, "C001 保存");
  const c1 = cli("comments", "get", "C001");
  check(c1.anchor?.file === "sections/method.tex" && c1.anchor?.line_start === 15, "批注定位到源码 method.tex:15", c1.anchor?.line_start);
  await cdp.waitFor(`document.querySelector('.balloon[data-id="C001"]') && document.querySelector('.leader[data-id="C001"]') && document.querySelector('#pages .hl[data-id="C001"]')`, 5000, "页边气泡");
  check(true, "批注在 PDF 上高亮，并以页边气泡和引线标出位置");
  await sleep(500);
  const rail = await cdp.eval(`({ open: ${SIDE}, n: document.getElementById("rail-comment-count").textContent, w: document.getElementById("rail").offsetWidth })`);
  await sleep(400);
  check(await cdp.eval(centered) < 3 && await cdp.eval(`!document.getElementById("pages").classList.contains("bare")`), "有页边批注时，论文本身仍然居中", await cdp.eval(centered));
  await cdp.shot("02a-centered");
  check(!rail.open && rail.n === "1" && rail.w > 30 && rail.w < 70, "写好第一条批注后，右侧收成窄条，只显示数量", rail);
  await cdp.shot("02a-rail");
  await cdp.click("#rail-comments");
  await cdp.waitFor(`${SIDE} && document.getElementById("tab-comments").classList.contains("on")`, 3000, "点窄条展开列表");
  await sleep(500);

  step("悬停公式：批注整体");
  const eqObj = await cdp.eval(`(async () => {
    const token = document.querySelector('meta[name="prooftex-token"]').content;
    const objs = (await (await fetch("/api/objects/" + document.body.dataset.build, { headers: { "X-ProofTeX-Token": token } })).json()).objects;
    const o = objs.find((x) => x.kind === "equation");
    const page = document.querySelector('.page[data-page="' + o.page + '"]');
    const s = parseFloat(page.style.getPropertyValue("--scale-factor"));
    const v = document.getElementById("viewer");
    v.scrollBy(0, page.getBoundingClientRect().top + (o.bbox[1] + o.bbox[3]) / 2 * s - innerHeight / 2);
    await new Promise((r) => setTimeout(r, 200));
    const r2 = page.getBoundingClientRect();
    return [r2.left + (o.bbox[0] + o.bbox[2]) / 2 * s, r2.top + (o.bbox[1] + o.bbox[3]) / 2 * s];
  })()`);
  await cdp.mouse("mouseMoved", eqObj[0], eqObj[1], 0);
  await cdp.waitFor(`document.querySelector(".obj-btn")`, 3000, "悬停公式时出现按钮");
  const ob = await cdp.eval(`(() => { const r = document.querySelector(".obj-btn").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  await cdp.mouse("mouseMoved", ob[0], ob[1], 0);
  await cdp.clickAt(...ob);
  await cdp.waitFor(`!document.getElementById("composer").hidden`, 5000, "点按钮后批注框出现");
  await cdp.type("#composer-body", "请说明 N 的含义。");
  await cdp.click('#composer button[type="submit"]');
  await cdp.waitFor(`document.getElementById("composer").hidden && document.querySelector('#comment-list .item[data-id="C002"]')`, 8000, "C002 保存");
  const frame = await cdp.eval(`(() => { const f = document.querySelector('#pages .hl.region[data-id="C002"]').getBoundingClientRect();
    const t = [...document.querySelectorAll("#pages .textLayer span")].filter((s) => s.textContent.includes("The loss is")).map((s) => s.getBoundingClientRect())[0];
    return { top: Math.round(f.top), bottom: Math.round(f.bottom), above: Math.round(t.bottom) }; })()`);
  check(frame.top >= frame.above - 2 && frame.bottom - frame.top > 30, "公式批注的外框不压上一行正文", frame);
  const c2 = cli("comments", "get", "C002");
  check(c2.anchor?.line_start === 5 && c2.anchor?.line_end === 8, "批注整个公式（equation 环境 5–8 行）", [c2.anchor?.line_start, c2.anchor?.line_end]);
  const which = `document.querySelector('#comment-list [data-id="C002"] blockquote')`;
  await cdp.waitFor(`${which}?.querySelector(".both")`, 5000, "列表里的公式").catch(() => {});
  check(await cdp.eval(`${which}?.textContent`) === "L(θ) = −1/N\u2009∑Ni=1 log pθ(yi | xi).", "批注整个公式时，列表里写出是哪个公式", await cdp.eval(`${which}?.textContent`));

  await cdp.drag([eqObj[0] - 70, eqObj[1]], [eqObj[0], eqObj[1]]);
  await cdp.waitFor(`!document.getElementById("composer").hidden`, 5000, "公式里拖动后批注框出现");
  const part = [await text("#composer-where"), await text("#composer-quote")];
  check(part[0].includes("公式的一部分") && part[1] && !/The loss|损失/.test(part[1]), "可以只批注公式的一部分", part);
  await cdp.click("#composer-cancel");

  step("行首的“+”：批注整句");
  const plusAt = async (needle, rest = 0) => {
    const w = await find(needle);
    await cdp.mouse("mouseMoved", ...w.mid, 0);
    await cdp.waitFor(`document.querySelector(".line-add")`, 3000, "行首的“+”");
    if (rest) await sleep(rest);
    const b = await cdp.eval(`(() => { const r = document.querySelector(".line-add").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await cdp.mouse("mouseMoved", b[0] + 18, b[1], 0);
    await cdp.mouse("mouseMoved", ...b, 0);
    await sleep(100);
    const marked = await cdp.eval(`document.querySelectorAll("#pages .preview").length`);
    await cdp.shot("02b-line-add");
    await cdp.clickAt(...b);
    await cdp.waitFor(`!document.getElementById("composer").hidden`, 5000, "点“+”后批注框出现");
    const q = await text("#composer-quote");
    await cdp.click("#composer-cancel");
    return [marked, q];
  };
  const whole = await plusAt("all three synthetic datasets");
  check(whole[0] > 0 && whole[1].includes("The improvement is consistent across all three synthetic datasets."), "点行首的“+”自动选中完整的句子", whole);
  check(await cdp.eval(`!document.querySelector(".line-add, #pages .preview")`), "打开批注框后“+”和预览消失");
  const one = await plusAt("examples", 300);
  check(one[1] === "Toy classifiers are widely used as teaching examples [1].", "鼠标停在哪一句上，“+”就只取那一句", one);

  const upto = await plusAt("The loss is defined as");
  check(upto[0] === 2 && upto[1] === "The loss is defined as 〔公式〕", "句子止于独立公式时，公式一起选中", upto);

  step("Alt+拖动框选；整篇批注");
  const p1 = await cdp.eval(`(() => { const p = document.querySelector('.page[data-page="1"]'); p.scrollIntoView({ block: "start" }); const r = p.getBoundingClientRect(); return [r.left, r.top]; })()`);
  await sleep(200);
  await cdp.drag([p1[0] + 120, p1[1] + 120], [p1[0] + 300, p1[1] + 180], 8, 1);
  await cdp.waitFor(`!document.getElementById("composer").hidden`, 5000, "框选后批注框出现");
  check((await text("#composer-where")).includes("框选区域"), "Alt+拖动框选区域可批注");
  await cdp.click("#composer-cancel");
  await cdp.click("#btn-general");
  await cdp.type("#general-body", "全文语气更克制一些。");
  await cdp.click('#general-form button[type="submit"]');
  await cdp.waitFor(`document.querySelector('#comment-list .item[data-id="C003"]') && document.getElementById("comment-list").textContent.includes("整篇稿件")`, 5000, "整篇批注");
  check(true, "可以对整篇稿件提要求");

  step("AI 用命令行读批注、回复");
  const ai = (...a) => spawnSync(PY, ["-B", "-m", "prooftex", ...a, "--project", PAPER], { cwd: REPO, env, encoding: "utf-8" });
  check(await cdp.eval(`!document.getElementById("ai-hint").hidden && !document.getElementById("btn-ai")`), "提示直接对 AI 说，不需要复制");
  await cdp.click("#ai-hint-open");
  await cdp.waitFor(`document.getElementById("ai-dialog").open && document.getElementById("ai-cmd-install").textContent.includes("prooftex.cmd skill --install")`, 5000, "连接 AI");
  await cdp.shot("03-ai-dialog");
  await cdp.click("#ai-dialog-close");
  const read = ai("comments").stdout;
  check(["C001", "C002", "C003", "全文语气更克制一些", "all three synthetic datasets"].every((x) => read.includes(x)), "AI 用 comments 读到全部批注和原文");
  ai("reply", "C003", "想先确认：摘要也要改吗？$x_1$ 是否保留？", "--agent", "Codex");
  await cdp.waitFor(`document.querySelector('#comment-list .item[data-id="C003"] .thread')?.textContent.includes("摘要也要改吗") && document.getElementById("toast-text").textContent.includes("Codex 回复了")`, 10000, "AI 的回复出现在界面上");
  check(true, "AI 用 reply 回复，界面立即显示");
  await cdp.shot("03b-ai-reply");
  const said = await cdp.eval(`(() => { const t = document.getElementById("toast-text"); return [t.textContent, t.querySelector("sub")?.textContent]; })()`);
  check(!said[0].includes("$") && said[1] === "1", "提示里的公式也排好，不露原始记号", JSON.stringify(said));
  await cdp.click("#toast-go");
  await cdp.waitFor(`document.getElementById("toast").hidden && document.querySelector('#comment-list .item[data-id="C003"].active')`, 3000, "去看");
  check(true, "点提示上的“去看”，直接到那条批注");
  await cdp.type('#comment-list .item[data-id="C003"] textarea', "要改");
  await cdp.click('#comment-list .item[data-id="C003"] button.primary');
  await sleep(800);
  check(ai("comments").stdout.includes("作者后续说：要改"), "作者回复后，AI 能读到");
  const groups = await cdp.eval(`(() => { const out = []; for (const n of document.querySelectorAll("#comment-list > li")) if (n.matches(".sec-head")) out.push([n.textContent]); else out.at(-1).push(n.dataset.id); return out; })()`);
  check(JSON.stringify(groups) === JSON.stringify([["2Method and Results 方法与结果第 1 页", "C002", "C001"], ["整篇稿件", "C003"]]), "批注也按论文的章节分开，整篇的单列", groups);
  await cdp.eval(`document.getElementById("viewer").scrollTop = 1e6`);
  await sleep(500);
  await cdp.click("#comment-list .sec-go");
  check(await cdp.waitFor(`(() => { const v = document.getElementById("viewer").getBoundingClientRect(), n = [...document.querySelectorAll('.page[data-page="1"] .textLayer span')].find((x) => x.textContent.startsWith("Method and")); const y = n.getBoundingClientRect().top - v.top; return y > -5 && y < 260; })()`, 4000, "到那一节").catch(() => false), "点章节标题，论文翻到那一节");
  const tags = await cdp.eval(`[...document.querySelectorAll("#comment-list .item")].map((n) => { const b = n.querySelector(".badge"); return [n.dataset.id, b.textContent, b.offsetWidth > 1]; })`);
  check(tags.length === 3 && tags.every(([, t, seen]) => seen === (t !== "待处理")), "没动过的批注不写“待处理”，有变化的才标出来", JSON.stringify(tags));
  const startOut = ai("start", "--agent", "Codex").stdout;
  check(["C001", "C002", "C003"].every((x) => startOut.includes(x)), "AI 用 start 领取全部批注");
  await cdp.waitFor(`document.getElementById("ai-bar").className === "running" && document.getElementById("ai-title").textContent.includes("Codex")`, 10000, "显示正在处理");
  await cdp.shot("04-ai-running");
  fs.writeFileSync(mfile, src().replace("all three", "both").replace("74.9", "79.9"));
  ai("reply", "C001", "答复 C001", "--done");
  ai("reply", "C002", "答复 C002");
  ai("reply", "C003", "答复 C003");
  const handed = cli("finish", "-m", "数据集数量改为两个");
  check(handed.ok && handed.version, "外部 AI 用 finish 编译并交回", handed.error);
  await cdp.waitFor(`document.getElementById("ai-bar").className === "done" && document.getElementById("change-count").textContent === "2" && document.querySelectorAll("#pages .chg-bar").length >= 2 && document.getElementById("tab-changes").classList.contains("on") && document.body.dataset.view && document.querySelector('.page[data-page="2"]')?.dataset.rendered === "1"`, 120000, "AI 完成并标出修改");
  const done = await cdp.eval(`({ title: document.getElementById("ai-title").textContent, text: document.getElementById("ai-text").textContent,
    tab: document.getElementById("tab-changes").classList.contains("on"), open: document.getElementById("comment-count").textContent })`);
  check(done.tab && done.text.includes("数据集数量改为两个") && done.text.includes("2 条批注等你回复") && done.open === "3",
    "AI 改完后自动编译、存为新版本并跳到修改；批注都还在", done);
  check(cli("comments", "get", "C001").replies[0]?.text === "答复 C001", "AI 的说明写回批注");
  await cdp.waitFor(`document.querySelector('#pages .hl.handled[data-id="C001"]')`, 10000, "改好的批注仍标在新版本上").catch(() => {});
  const stay = await cdp.eval(`(() => { const i = document.querySelector('#comment-list .item[data-id="C001"]'), b = document.querySelector('.balloon[data-id="C001"]'), m = document.querySelector('#pages .hl.handled[data-id="C001"]'), c = document.querySelector("#pages .chg-bar");
    return { item: i?.querySelector(".badge").textContent, note: b?.textContent || null, mark: !!m, all: document.getElementById("btn-close-all").textContent }; })()`);
  check(stay.item === "AI 已改，等你确认" && stay.mark && stay.note?.includes("答复 C001") && stay.all === "确认已改的 1 条", "AI 改好的批注留在新版本里，标着等作者确认", stay);
  const m1 = await cdp.eval(marks);
  const pageText = `[...document.querySelectorAll("#pages .textLayer")].map((x) => x.textContent).join(" ").replace(/\\s+/g, " ")`;
  const t1 = await cdp.eval(pageText);
  check((await cdp.eval("document.body.dataset.view")) && /all three ?both/.test(t1) && /79\.9/.test(t1) && !/74\.9/.test(t1) && m1.bars >= 2 && m1.ins === 0,
    "修改排进正文：删除的和新增的文字都在 PDF 里，左侧有竖线；表格只排新的数值", m1);
  const cell = await cdp.eval(`(() => { const s = [...document.querySelectorAll("#pages .textLayer span")].find((x) => x.textContent.includes("79.9")); s.scrollIntoView({ block: "center" }); const r = s.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  await sleep(400);
  await cdp.clickAt(...cell);
  await cdp.waitFor(`!document.getElementById("chg-pop").hidden`, 3000, "表格里的修改");
  const pop = await cdp.text("#chg-pop");
  check(pop.includes("74.9") && pop.includes("79.9") && !pop.includes("null"), "点表格里改过的数值，能看到原来的数值", pop);
  await cdp.key("Escape");
  await cdp.shot("05-changes");
  await cdp.click("#btn-marks");
  await cdp.waitFor(`document.body.dataset.view === "" && document.getElementById("btn-marks").getAttribute("aria-pressed") === "false"`, 10000, "隐藏修订");
  await waitRendered(cdp);
  const t2 = await cdp.eval(pageText);
  check(!t2.includes("all three") && t2.includes("both") && (await cdp.eval(marks)).bars >= 1, "关掉“显示修订”后是干净的 PDF，只留竖线");
  await cdp.eval(`(() => { const f = window.fetch; window.fetch = (u, o) => String(u).startsWith("/api/markup") ? Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: "markup_failed", message: "测试" } }), { status: 400, headers: { "Content-Type": "application/json" } })) : f(u, o); window.realFetch = f; })()`);
  await cdp.click("#btn-marks");
  await cdp.waitFor(`document.getElementById("mark-state").textContent.includes("没能") && document.querySelector("#pages .chg-ins")`, 10000, "退回页面标记");
  const m2 = await cdp.eval(marks);
  check(m2.ins >= 1 && m2.del.some((x) => x.includes("all three")), "排不出修订稿时，退回在页面上标出位置", m2);
  await cdp.click("#btn-marks");
  await cdp.waitFor(`document.getElementById("btn-marks").getAttribute("aria-pressed") === "false"`, 5000, "再次隐藏");
  await cdp.eval(`window.fetch = window.realFetch`);
  await cdp.click("#btn-marks");
  await cdp.waitFor(`document.body.dataset.view !== "" && document.querySelectorAll("#pages .chg-bar").length >= 2`, 60000, "再次显示修订");
  await waitRendered(cdp);
  await cdp.click("#tab-comments");
  check((await text('#comment-list .item[data-id="C002"] .badge')) === "AI 已回复" && JSON.stringify(await cdp.eval(marks)) === JSON.stringify(m1),
    "有疑问的批注单独标明；切换页签不改变 PDF 上的标记");
  await cdp.shot("06-question");

  step("保留修改、查找、快捷键、编辑批注");
  await cdp.eval(`document.activeElement.blur()`);
  await cdp.key("Escape");
  await key("j");
  await cdp.waitFor(`document.querySelector("#comment-list .item.active")`, 3000, "J 选中批注");
  const walk1 = await cdp.eval(`document.querySelector("#comment-list .item.active").dataset.id`);
  await key("j");
  const walk2 = await cdp.eval(`document.querySelector("#comment-list .item.active").dataset.id`);
  await key("k");
  check(walk1 !== walk2 && await cdp.eval(`document.querySelector("#comment-list .item.active").dataset.id`) === walk1, "右侧在“批注”时，J、K 逐条看批注", [walk1, walk2]);
  await cdp.click("#tab-changes");
  await key("j");
  await cdp.waitFor(`document.querySelector("#change-list .item.active")`, 3000, "J 选中修改");
  const order = await cdp.eval(`[...document.querySelectorAll("#change-list .item")].map((x) => x.dataset.id)`);
  const lit = async () => cdp.eval(`(() => { const a = document.querySelector("#change-list .item.change:not(.active, .kept) > .actions"); return [getComputedStyle(a).opacity, a.parentElement.getBoundingClientRect().left + 40, a.parentElement.getBoundingClientRect().top + 20]; })()`);
  await cdp.mouse("mouseMoved", 5, 400, 0);
  await sleep(500); // 选中的那条正在展开，等列表停稳
  const dim = await lit();
  await cdp.mouse("mouseMoved", dim[1], dim[2], 0);
  await sleep(150);
  check(dim[0] === "0" && (await lit())[0] === "1", "鼠标指到一处修改，那一处才出现按钮", dim);
  await cdp.click(`#change-list .item[data-id="${order[0]}"] .keep`);
  await cdp.waitFor(`document.getElementById("change-count").textContent === "1" && document.querySelector("#change-list .item.kept") && document.querySelector("#pages .chg-bar.kept")`, 3000, "保留一处");
  check(await cdp.eval(`document.querySelector("#change-list .item.active")?.dataset.id === ${JSON.stringify(order[1])}`), "保留一处修改后自动转到下一处");
  check(await cdp.eval(`document.body.dataset.view && document.querySelectorAll("#pages .settled").length > 0`), "保留后，页面上那一处立刻褪掉红绿色，不等重新排版");
  await sleep(500);
  await cdp.shot("06b-kept");
  await cdp.click(`#change-list .item.kept`);
  await cdp.waitFor(`document.querySelector("#change-list .item.kept.active .keep")`, 3000, "选中已保留的修改");
  const still = await cdp.eval(`(() => { const top = () => document.getElementById("change-list").getBoundingClientRect().top, m = document.getElementById("mark-state"), was = m.hidden, a = (m.hidden = true, top()), b = (m.hidden = false, top()); m.hidden = was; return [a, b]; })()`);
  check(still[0] === still[1], "排修订稿的进度出现时，修改列表不跟着往下跳", still);
  await cdp.click(`#change-list .item.kept .keep`);
  await cdp.waitFor(`document.getElementById("change-count").textContent === "2"`, 3000, "取消保留");
  check(await cdp.eval(`document.querySelectorAll("#pages .settled").length === 0`), "取消保留，颜色还回来");
  await key("f", "KeyF", 2);
  await cdp.waitFor(`!document.getElementById("find-bar").hidden`, 3000, "查找栏");
  await cdp.type("#find-text", "synthetic accuracy");
  await cdp.waitFor(`document.getElementById("find-count").textContent === "1 / 1" && CSS.highlights.get("find-now").size === 1`, 8000, "查找结果");
  check(await cdp.eval(`document.getElementById("page-input").value === "2" || document.querySelector('.page[data-page="2"]').getBoundingClientRect().top < innerHeight`), "全文查找跳到第 2 页的匹配处");
  await cdp.shot("06c-find");
  {
    const seek = async (t) => {
      await cdp.eval(`document.getElementById("find-text").select()`);
      await cdp.type("#find-text", t);
      await sleep(600);
      return cdp.eval(`({ n: document.getElementById("find-count").textContent, now: [...CSS.highlights.get("find-now")].map(String), all: [...CSS.highlights.get("find")].map(String), ruler: document.querySelectorAll("#ruler .hit").length })`);
    };
    const the = await seek("the"), none = await seek("zzzz");
    check([...the.now, ...the.all].length > 3 && [...the.now, ...the.all].every((x) => x.toLowerCase() === "the") && the.ruler > 1 && none.n === "没有找到" && !none.ruler, "查找不跨过空格拼出词来，滚动条旁标出每一处", { the, none });
    const look = () => cdp.eval(`[document.getElementById("find-count").textContent, Math.round(document.getElementById("viewer").scrollTop)]`), was = await look(), mid = [];
    await cdp.eval(`document.getElementById("find-text").select()`);
    for (const t of ["s", "sh", "shu ju"]) { await cdp.compose(t); await sleep(350); mid.push(await look()); }
    await cdp.send("Input.insertText", { text: "数据" });
    await sleep(600);
    const done = await look();
    check(mid.every((x) => x.join() === was.join()) && /^\d+ \/ \d+$/.test(done[0]), "用拼音查找：选好字才去找，论文不跟着半截拼音乱跳", { was, mid, done });
    const fit = await cdp.eval(`(() => { const all = [...document.querySelectorAll(".page .textLayer span")].filter((s) => s.textContent.trim().split(" ").length > 4); return [all.length, all.filter((s) => /g_d\\d+_f\\d+/.test(s.style.fontFamily) && s.style.wordSpacing).length]; })()`);
    check(fit[0] > 5 && fit[1] >= fit[0] * 0.8, "选字的一层用论文自己的字体排，空隙只分给空格", fit);
  }
  await key("Escape");
  check(await cdp.eval(`document.getElementById("find-bar").hidden`), "Esc 关闭查找");

  step("在页边便签里回复");
  await cdp.click("#btn-side");
  await sleep(600);
  const NOTE2 = `(() => { const v = document.getElementById("viewer"), b = v.getBoundingClientRect(), all = [...document.querySelectorAll(".margin:not(.left) .balloon:not(.gone)")].map((n) => n.getBoundingClientRect()).sort((x, y) => x.top - y.top), n = document.querySelector('.balloon[data-id="C002"]').getBoundingClientRect();
    return { x: n.left + 40, y: n.top + 12, above: Math.round(n.top - b.top), below: Math.round(b.bottom - n.bottom), scroll: Math.round(v.scrollTop), hit: all.filter((r, i) => i && r.top < all[i - 1].bottom - 1).length }; })()`;
  await cdp.eval(`(() => { const v = document.getElementById("viewer"); v.scrollTop -= v.getBoundingClientRect().bottom - 60 - document.querySelector('.balloon[data-id="C002"]').getBoundingClientRect().top; })()`); // 只露出头两行
  await sleep(500);
  const low = await cdp.eval(NOTE2);
  await cdp.clickAt(low.x, low.y);
  await cdp.waitFor(`document.querySelector('.balloon[data-id="C002"] textarea')`, 5000, "便签里的回复框");
  await sleep(500);
  const opened = await cdp.eval(NOTE2);
  check(opened.above >= 0 && opened.below >= 0 && opened.scroll === low.scroll && !opened.hit, "点开屏幕最下面的便签：整张都看得见，页面不动，不压别的便签", { low, opened });
  await cdp.eval(`document.querySelector('.balloon[data-id="C002"] textarea').focus({ preventScroll: true })`);
  await cdp.send("Input.insertText", { text: "写得很长的一段回复。".repeat(20) });
  await sleep(500);
  const longer = await cdp.eval(NOTE2);
  check(longer.above >= 0 && longer.below >= 0 && !longer.hit, "回复越写越长：整张仍然看得见，别的便签让开", { opened, longer });
  await cdp.eval(`(() => { const t = document.querySelector('.balloon[data-id="C002"] textarea'); t.value = ""; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  check(await cdp.eval(`!(${SIDE}) && document.querySelector('.balloon[data-id="C002"]').textContent.includes("答复 C002")`), "右侧收起时，点便签就能看到完整的往来并回复，不展开右侧栏");
  await cdp.type('.balloon[data-id="C002"] textarea', "先写半句");
  await cdp.eval(`document.getElementById("show-closed").click()`);
  await sleep(300);
  check(await cdp.eval(`(() => { const t = document.activeElement; return t.value === "先写半句" && !!t.closest('.balloon[data-id="C002"]'); })()`), "页面标记刷新时，便签里正在写的内容和光标都还在");
  await cdp.compose("zai bu");
  await cdp.eval(`document.getElementById("show-closed").click()`);
  await sleep(300);
  check(await cdp.eval(`document.activeElement.value === "先写半句zai bu"`), "拼音打到一半时界面刷新，不打断输入");
  await cdp.send("Input.insertText", { text: "，再补半句" });
  await cdp.shot("06d-note-reply");
  await cdp.click('.balloon[data-id="C002"] button.primary');
  await cdp.waitFor(`document.querySelector('.balloon[data-id="C002"]')?.textContent.includes("先写半句，再补半句") && document.querySelector('.balloon[data-id="C002"] textarea')?.value === ""`, 8000, "便签里的回复保存");
  check(cli("comments", "get", "C002").replies.at(-1).text === "先写半句，再补半句", "便签里写的回复存进批注，AI 能读到");
  const N2 = '.balloon[data-id="C002"]';
  const says = await cdp.eval(`document.querySelectorAll('${N2} .thread li').length`);
  check(await cdp.eval(`document.querySelectorAll('${N2} .re-btn').length`) === says + 1, "批注本身、AI 的回复和自己的回复，每一句都有“回复”");
  await cdp.click(`${N2} .thread li.agent .re-btn`);
  check(await cdp.eval(`document.activeElement?.dataset?.draft === "reply:C002" && document.querySelector('${N2} .re-to').textContent.includes("答复 C002")`), "点 AI 某一句的回复，回复框上写明在回复哪一句");
  await cdp.send("Input.insertText", { text: "这句再具体些" });
  await cdp.shot("06e-reply-to");
  await cdp.click(`${N2} button.primary`);
  await cdp.waitFor(`document.querySelector('${N2} .thread li:last-child')?.textContent.includes("这句再具体些") && !document.querySelector('${N2} .re-to')`, 8000, "针对一句的回复");
  check(await cdp.eval(`document.querySelector('${N2} .thread li:last-child .re')?.textContent.includes("答复 C002")`) && /针对AI说的“[^”]*答复 C002/.test(ai("comments").stdout), "回复里注明针对的是哪一句，AI 也能读到");
  await cdp.click(`${N2} .b-body .re-btn`);
  await cdp.key("Escape");
  check(await cdp.eval(`!document.querySelector('${N2} .re-to') && !!document.querySelector('${N2} textarea')`), "Esc 取消针对这一句，回复框还在");
  await cdp.click("#rail-comments");
  await sleep(600);
  check(await cdp.eval(`document.querySelectorAll('[data-draft="reply:C002"]').length === 1 && !!document.querySelector('${N2} textarea')`), "展开右侧列表后，回复框留在正在用的便签里，只有一处");
  await cdp.click('#comment-list .item[data-id="C002"] .body');
  await cdp.waitFor(`document.querySelector('#comment-list .item[data-id="C002"] textarea') && !document.querySelector(".balloon textarea")`, 3000, "从列表点开就在列表里处理");
  // 点哪一条，哪一条就在原地展开：上面那条收起、便签打开，手指着的字都不能跑掉
  const rowTop = `document.querySelectorAll("#comment-list .item")[1].getBoundingClientRect().top`;
  await cdp.key("Escape");
  check(await cdp.waitFor(`!document.querySelector("#comment-list .item.active")`, 2000, "收起").catch(() => false), "Esc 收起列表里展开的一条");
  await cdp.eval(`(() => { const l = document.getElementById("comment-list"); l.style.paddingBottom = "1500px"; l.scrollTop = 0; l.querySelector(".item").click(); })()`);
  await sleep(400);
  await cdp.eval(`(() => { const l = document.getElementById("comment-list"); l.scrollTop += ${rowTop} - l.getBoundingClientRect().top - 70; })()`); // 章节标题停在顶上，占 46
  await sleep(200);
  const rowWas = [await cdp.eval(rowTop), await cdp.eval(`document.getElementById("comment-list").scrollTop`), await cdp.eval(`document.querySelectorAll("#comment-list .item")[0].classList.contains("active")`)];
  await cdp.eval(`document.querySelectorAll("#comment-list .item")[1].click()`);
  await sleep(500);
  const rowNow = [await cdp.eval(rowTop), await cdp.eval(`document.getElementById("comment-list").scrollTop`)];
  check(await cdp.eval(`(() => { const l = document.getElementById("comment-list"), w = l.clientWidth, was = l.style.cssText; l.style.cssText = "flex:none;height:4000px"; const wide = l.clientWidth; l.style.cssText = was; return Math.abs(wide - w) < 1; })()`), "列表出不出滚动条，条目都一样宽，不会重新换行");
  check(rowWas[1] > 60 && rowWas[2] && (Math.abs(rowNow[0] - rowWas[0]) < 2 || rowNow[1] < 2), "点列表里的一条：上面那条收起，点的这条留在原地（列表已到顶时除外）", { rowWas, rowNow });
  await cdp.eval(`document.getElementById("comment-list").style.cssText = ""`);
  await cdp.key("Escape");
  await sleep(400);
  const words = `(() => { const out = []; for (const e of document.querySelectorAll('${N2} :is(.b-body, .b-reply, .thread li:last-child)')) for (const t of e.childNodes) if (t.nodeType === 3 && t.data.trim()) { const r = document.createRange(); r.selectNodeContents(t); const b = r.getClientRects()[0]; out.push([Math.round(b.left), Math.round(b.top)]); } return out; })()`;
  await cdp.eval(`document.querySelector('${N2}').scrollIntoView({ block: "center" })`);
  await sleep(500);
  const wordsWas = await cdp.eval(words);
  await cdp.click(`${N2} .b-body`);
  await cdp.waitFor(`document.querySelector('${N2} textarea')`, 3000, "列表开着时点便签");
  await sleep(500);
  const wordsNow = await cdp.eval(words);
  check(wordsWas.length && wordsWas[0].every((v, i) => Math.abs(v - wordsNow[0][i]) <= 1), "点便签本身：在原地展开，批注的字不挪位", { wordsWas, wordsNow });
  const desk = await cdp.eval(`({ note: [...document.querySelectorAll('${N2} .actions button')].map((b) => b.textContent), list: document.querySelectorAll('#comment-list .item[data-id="C002"] :is(textarea, .actions button, .re-btn)').length, open: ${SIDE} })`);
  check(desk.open && ["回复", "解决", "编辑", "删除"].every((t) => desk.note.includes(t)) && desk.list === 0, "右侧列表开着时，点便签也能在便签里回复、解决、编辑、删除", desk);
  const bodyAt = await cdp.eval(`(() => { const r = document.createRange(), b = document.querySelector('${N2} .b-body'); r.selectNodeContents([...b.childNodes].find((n) => n.nodeType === 3)); const q = r.getClientRects()[0]; return [q.left, q.top + q.height / 2]; })()`);
  await cdp.eval(`[...document.querySelectorAll('${N2} .actions button')].find((b) => b.textContent === "编辑").click()`);
  check(await cdp.eval(`document.activeElement?.dataset?.draft === "edit:C002" && !!document.activeElement.closest('${N2}') && document.querySelectorAll('[data-draft="edit:C002"]').length === 1`), "在便签里编辑，光标就在便签里");
  await sleep(400);
  const editAt = await cdp.eval(`(() => { const t = document.querySelector('${N2} textarea.in-place'), r = t.getBoundingClientRect(), s = getComputedStyle(t); return [r.left + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft), r.top + parseFloat(s.borderTopWidth) + parseFloat(s.paddingTop) + parseFloat(s.lineHeight) / 2, r.bottom <= document.querySelector('${N2} .thread').getBoundingClientRect().top]; })()`);
  check(Math.abs(bodyAt[0] - editAt[0]) <= 1.5 && Math.abs(bodyAt[1] - editAt[1]) <= 2 && editAt[2], "编辑批注就在原话的位置上改，字不挪动，往来留在下面", { bodyAt, editAt });
  await cdp.shot("06f-note-with-list");
  await cdp.key("Escape");
  await cdp.waitFor(`!document.querySelector('[data-draft="edit:C002"]')`, 3000, "取消编辑");
  await cdp.eval(`[...document.querySelectorAll('${N2} .actions button')].find((b) => b.textContent === "删除").click()`);
  await cdp.waitFor(`!document.querySelector('.balloon[data-id="C002"], #comment-list .item[data-id="C002"]') && !document.getElementById("toast").hidden`, 3000, "删掉");
  await cdp.shot("06g-deleted");
  await cdp.eval(`document.activeElement.blur()`);
  await key("z", "KeyZ", 2);
  await cdp.waitFor(`document.querySelector('.balloon[data-id="C002"]') && document.querySelector('#comment-list .item[data-id="C002"]')`, 8000, "撤销删除");
  check(cli("comments", "get", "C002").status === "pending" && await cdp.eval(`!document.getElementById("ask").open`), "删除不再问一遍；按 Ctrl+Z 就回来");
  await cdp.eval(`document.activeElement.blur(); document.querySelector('#comment-list .item[data-id="C002"]').click()`);
  await sleep(300);
  await cdp.key("Delete");
  check(await cdp.waitFor(`!document.querySelector('#comment-list .item[data-id="C002"]')`, 3000, "Delete 删除").catch(() => false), "选中批注后按 Delete 删除");
  ai("reply", "C003", "补充一句说明", "--agent", "Codex");
  await cdp.waitFor(`document.querySelector('#comment-list .item[data-id="C003"]')?.textContent.includes("补充一句说明")`, 10000, "删除后来了回复");
  check(await cdp.eval(`!document.getElementById("toast-undo").hidden && document.getElementById("toast-text").textContent === "已删除批注"`), "这时 AI 来了回复，也不把“撤销”顶掉");
  await key("z", "KeyZ", 2);
  await cdp.waitFor(`document.querySelector('.balloon[data-id="C002"]') && document.querySelector('#comment-list .item[data-id="C002"]')`, 8000, "撤销 Delete");
  await cdp.eval(`document.getElementById("toast").dispatchEvent(new PointerEvent("pointerleave"))`);
  check(await cdp.waitFor(`!document.getElementById("toast-go").hidden && document.getElementById("toast-text").textContent.includes("补充一句说明")`, 6000, "随后再说").catch(() => false), "“撤销”用完了，再告诉作者有回复");
  await cdp.click("#tab-comments");
  await cdp.click('#comment-list .item[data-id="C002"]');
  await cdp.waitFor(`document.querySelector('#comment-list .item[data-id="C002"] textarea')`, 3000, "回复框");
  await cdp.type('#comment-list .item[data-id="C002"] textarea', "N 是样本数");
  await cdp.eval(`document.getElementById("show-closed").click()`);
  await sleep(300);
  check(await cdp.eval(`(() => { const t = document.querySelector('#comment-list .item[data-id="C002"] textarea'); return t.value === "N 是样本数"; })()`), "列表刷新不会丢掉正在写的回复");
  await cdp.eval(`document.getElementById("show-closed").click()`);
  await cdp.eval(`[...document.querySelectorAll('#comment-list .item[data-id="C002"] button')].find((b) => b.textContent === "编辑").click()`);
  await cdp.waitFor(`document.activeElement?.dataset?.draft === "edit:C002"`, 3000, "编辑批注");
  await cdp.type('[data-draft="edit:C002"]', "（用一句话）");
  await cdp.click('#comment-list .item[data-id="C002"] button.primary');
  await cdp.waitFor(`document.querySelector('#comment-list .item[data-id="C002"] .body')?.textContent.includes("用一句话")`, 5000, "保存编辑");
  check(cli("comments", "get", "C002").body.includes("用一句话"), "可以修改已写的批注");

  step("撤回一处、撤销、直接改源码");
  const w = await find("both synthetic");
  await cdp.eval(`document.getElementById("viewer").scrollBy(0, ${w.top - 400})`);
  await sleep(300);
  await cdp.clickAt(...(await find("both synthetic")).mid);
  await cdp.waitFor(`!document.getElementById("chg-pop").hidden`, 3000, "改动详情");
  await cdp.shot("07-change-pop");
  check(await cdp.eval(`!document.querySelector("#chg-pop .diff") && document.getElementById("chg-pop").textContent.includes("按批注改")`), "修改的小窗写明缘由，不重复正文里已有的改前改后");
  await cdp.click("#chg-pop .revert");
  check(await cdp.waitFor(`document.querySelector("#change-list .item.going") && document.querySelector("#pages .settled")`, 2000, "撤回中").catch(() => false), "按下撤回，页面和列表上那一处马上淡下来");
  await cdp.waitFor(`document.body.dataset.build === "3" && document.getElementById("change-count").textContent === "1"`, 60000, "撤回后重新编译");
  check(await cdp.eval(`!document.querySelector("#change-list .item.going") && document.querySelector("#change-list .item.active")?.textContent.includes("79.9")`), "撤回后选中留下的那一处，它不受影响");
  check(src().includes("all three") && src().includes("79.9"), "只撤回选中的一处，另一处保留");
  await cdp.click("#toast-undo");
  await cdp.waitFor(`document.body.dataset.build === "4" && document.getElementById("change-count").textContent === "2"`, 60000, "撤销撤回");
  check(!src().includes("all three") && await cdp.waitFor(`document.querySelector("#change-list .item.active .diff")?.textContent.includes("both")`, 3000, "回到那处").catch(() => false), "撤回可以撤销，撤销后回到那一处");

  const why = await cdp.eval(`[...document.querySelectorAll("#change-list .item")].map((x) => [x.querySelector(".diff").textContent.includes("both"), x.querySelector(".why")?.textContent || ""])`);
  check(why.some(([b, t]) => b && t.includes("表格里只有两个数据集")) && why.every(([b, t]) => b || !t), "修改卡片写明是按哪条批注改的，无关的修改不写", why);

  step("评论一处修改");
  const card = `#change-list .item.active`;
  await cdp.eval(`document.activeElement.blur()`);
  await key("j");
  await cdp.waitFor(`document.querySelector("${card}")`, 3000, "选中修改");
  await key("c");
  await cdp.waitFor(`document.activeElement?.dataset.draft?.startsWith("chg:")`, 3000, "评论框");
  check(await cdp.eval(`document.activeElement.value === ""`), "按 C 打开修改的评论框，不会把 c 打进去");
  await cdp.type(`${card} textarea`, "这样改不合适，换个说法。");
  await cdp.click(`${card} .chg-comments .primary`);
  await cdp.waitFor(`document.querySelector("#change-list .chg-comments .thread")`, 8000, "评论显示在修改下面");
  const cid = await cdp.eval(`[...document.querySelectorAll("#comment-list .item")].map((x) => x.dataset.id).sort().at(-1)`);
  const gone = await cdp.eval(`document.querySelector("${card} .diff del").textContent.trim()`);
  const heard = ai("comments").stdout;
  check(heard.includes(cid) && heard.includes("作者评论的是稿件中的一处修改") && heard.includes("改之前") && gone && heard.includes(gone), "AI 用 comments 读到评论，以及那处修改的改前和改后", { cid, gone });
  ai("reply", cid, "原文和表格对不上，所以改了。", "--agent", "Codex");
  await cdp.waitFor(`document.querySelector("#change-list .chg-comments .thread")?.textContent.includes("原文和表格对不上")`, 10000, "AI 的回复显示在修改下面");
  check(await cdp.eval(`document.getElementById("change-count").textContent === "2" && !!document.querySelector('#comment-list .item[data-id="${cid}"] .diff del')`), "AI 的回复显示在修改卡片里；批注列表里也能看到是哪处修改");
  await cdp.shot("07b-change-comment");
  await cdp.click(`${card} .comment`);
  await cdp.type(`${card} textarea`, "那就保留。");
  await cdp.click(`${card} .chg-comments .primary`);
  await cdp.waitFor(`document.querySelectorAll("#change-list .chg-comments .thread li").length === 3`, 8000, "继续讨论");
  check(await cdp.eval(`document.querySelectorAll("#change-list .chg-comments .thread").length === 1`), "对同一处修改继续说，接在原来的讨论后面");
  cli("author", "resolve", cid);
  await cdp.waitFor(`!document.querySelector("#change-list .chg-comments .thread")`, 10000, "关闭评论");
  const s2 = await find("both synthetic datasets");
  await cdp.drag(s2.start, s2.end);
  await cdp.waitFor(`!document.getElementById("composer").hidden`, 5000, "批注框");
  const chosen = await cdp.eval(`({ quote: document.getElementById("composer-quote").textContent, where: document.getElementById("composer-where").textContent, marks: [...document.querySelectorAll("#pages .pending-new")].map((n) => { const r = n.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); }), view: document.body.dataset.view })`);
  check(chosen.quote === "both synthetic datasets", "从两段文字之间的缝里开始拖，也只选中拖过的字", chosen.quote.slice(0, 80));
  await cdp.key("Escape");
  await cdp.waitFor(`document.getElementById("composer").hidden`, 3000, "取消");
  const edge = await cdp.eval(`document.querySelector('.page[data-page="1"]').getBoundingClientRect().left + 40`);
  await cdp.drag([edge, s2.start[1]], s2.end);
  await cdp.waitFor(`!document.getElementById("composer").hidden`, 5000, "从页边开始选");
  const fromEdge = await cdp.eval(`document.getElementById("composer-quote").textContent`);
  check(fromEdge.startsWith("The improvement is") && fromEdge.endsWith("both synthetic datasets"), "从页边空白处开始拖，从这一行的行首选起", fromEdge.slice(0, 80));
  await cdp.shot("08a-selected");
  await cdp.key("Escape");
  await cdp.waitFor(`document.getElementById("composer").hidden`, 3000, "取消");
  await cdp.drag(s2.start, s2.end);
  await cdp.waitFor(`!document.getElementById("composer").hidden`, 5000, "批注框");
  await cdp.click("#composer-edit");
  await cdp.waitFor(`!document.getElementById("editor").hidden`, 5000, "源码编辑框");
  check((await cdp.eval(`document.getElementById("editor-text").value`)).includes("both synthetic datasets"), "从 PDF 选区直接打开对应源码", { ...chosen, drag: [s2.start, s2.end].map((x) => x.map(Math.round)) });
  await cdp.shot("08-editor");
  check(await cdp.eval(`document.getElementById("editor").getBoundingClientRect().right <= document.getElementById("ruler").getBoundingClientRect().left`), "改源码的框不压在滚动条旁的位置图上");
  {
    const now = () => cdp.eval(`(() => { const t = document.getElementById("editor-text"), p = document.getElementById("editor-ink"); return { same: p.textContent.replace("\u200b", "") === t.value, high: Math.abs(t.offsetHeight - p.offsetHeight) + Math.max(0, t.scrollHeight - t.offsetHeight), said: [...(CSS.highlights.get("editor-said") || [])].map(String).join(""), bad: p.querySelectorAll(".bad").length, error: document.getElementById("editor-error").textContent }; })()`);
    const a = await now();
    check(a.same && a.high < 2 && a.said && !a.bad && !a.error, "源码框：上色的一层和输入的字对齐，衬出刚才选中的字", a);
    await cdp.compose("mei xie");
    const ime = await cdp.eval(`[[...(CSS.highlights.get("editor-ime") || [])].map(String).join(""), getComputedStyle(document.getElementById("editor-ink")).zIndex, document.getElementById("editor-ink").textContent.includes("mei xie")]`);
    check(ime.join() === "mei xie,1,true", "源码框里打拼音，正在组的字看得见，下面画着线", ime);
    await cdp.send("Input.insertText", { text: "\\emph{没写完 " });
    check(await cdp.eval(`!CSS.highlights.has("editor-ime") && !document.getElementById("editor-text").value.includes("mei xie")`), "选好了字，线就收起来");
    const b = await now();
    check(b.same && b.high < 2 && !b.said && b.bad === 1 && b.error.includes("没有配对"), "少了右花括号，当场标出来", b);
    await cdp.key("Escape", "Escape");
    await cdp.waitFor(`document.getElementById("editor").hidden && !document.getElementById("toast").hidden`, 3000, "按 Esc 收起源码框");
    await cdp.key("z", "KeyZ", 2);
    await cdp.waitFor(`!document.getElementById("editor").hidden && document.getElementById("editor-text").value.includes("没写完")`, 3000, "Ctrl+Z 找回没保存的源码");
    check((await now()).same, "Esc 不弹确认框，Ctrl+Z 把没保存的源码找回来");
    await cdp.eval(`(() => { const t = document.getElementById("editor-text"); t.value = t.value.replace("\\\\emph{没写完 ", ""); t.dispatchEvent(new Event("input")); })()`);
  }
  await cdp.eval(`(() => { const t = document.getElementById("editor-text"); t.value = t.value.replace("both synthetic datasets", "both datasets"); })()`);
  await cdp.click('#editor button[type="submit"]');
  await cdp.waitFor(`document.body.dataset.build === "5" && document.getElementById("change-summary").textContent.includes("还没有保存")`, 60000, "改源码后重新编译");
  check(src().includes("both datasets"), "作者直接改源码并看到结果");
  await cdp.click("#btn-commit");
  await cdp.waitFor(`!document.getElementById("commit-form").hidden`, 3000, "提交表单");
  await cdp.type("#commit-msg", "作者：删去 synthetic");
  await cdp.click('#commit-form button[type="submit"]');
  await cdp.waitFor(`document.getElementById("commit-form").hidden && document.querySelectorAll("#ver-list .ver").length === 3`, 10000, "提交完成");
  check(cli("comments", "get", "C002").status === "pending", "作者自己提交版本不会关掉 AI 还没处理的批注");

  step("正在写批注时，别处改了稿件");
  const before = Number(await cdp.eval(`document.body.dataset.build`));
  const s3 = await find("teaching examples");
  await cdp.drag(s3.start, s3.end);
  await cdp.waitFor(`!document.getElementById("composer").hidden`, 5000, "批注框");
  await cdp.type("#composer-body", "写到一半");
  fs.appendFileSync(path.join(PAPER, "sections", "intro.tex"), "\nAn extra sentence.\n");
  await cdp.waitFor(`(async () => { const t = document.querySelector('meta[name="prooftex-token"]').content; const s = await (await fetch("/api/state", { headers: { "X-ProofTeX-Token": t } })).json(); return s.shown_build.id > ${before} && !document.getElementById("btn-build").classList.contains("busy"); })()`, 60000, "自动编译");
  await sleep(500);
  check(await cdp.eval(`document.getElementById("composer-body").value === "写到一半" && document.body.dataset.build === "${before}"`), "在别处改稿后自动编译；正在写的批注不被打断");
  const top0 = await cdp.eval(`document.getElementById("viewer").scrollTop`);
  await cdp.click("#composer-cancel");
  await cdp.click("#toast-undo");
  await cdp.waitFor(`!document.getElementById("composer").hidden && document.getElementById("composer-body").value === "写到一半"`, 3000, "撤销放弃");
  check(await cdp.eval(`document.body.dataset.build === "${before}"`), "放弃写了一半的批注不用确认，撤销就回来");
  await cdp.shot("08b-back");
  await cdp.key("Escape");
  await cdp.eval(`document.getElementById("toast").hidden = true`);
  await cdp.waitFor(`Number(document.body.dataset.build) > ${before}`, 60000, "写完后换上新结果");
  check(Math.abs((await cdp.eval(`document.getElementById("viewer").scrollTop`)) - top0) < 40, "换上新的 PDF 时停在原来的位置");
  fs.writeFileSync(path.join(PAPER, "sections", "intro.tex"), fs.readFileSync(path.join(PAPER, "sections", "intro.tex"), "utf-8").replace("\nAn extra sentence.\n", ""));

  step("在别处运行的 AI：只用 git 提交");
  const ifile = path.join(PAPER, "sections", "intro.tex");
  fs.writeFileSync(ifile, fs.readFileSync(ifile, "utf-8").replace("Toy classifiers", "Small classifiers"));
  const gc = spawnSync("git", ["commit", "-qam", "改用 Small\n\nC003: 语气已调整"], { cwd: PAPER, env, encoding: "utf-8" });
  check(gc.status === 0, "外部提交", gc.stderr);
  await cdp.waitFor(`Number(document.body.dataset.build) >= 6 && document.getElementById("change-summary").textContent.includes("改用 Small") && document.querySelector('#comment-list .item[data-id="C003"] .badge')?.textContent === "AI 已改，等你确认"`, 60000, "外部提交后自动更新");
  check(cli("comments", "get", "C003").replies.at(-1)?.text === "语气已调整", "提交说明中的逐条说明写回批注，等作者确认");
  await cdp.click("#tab-comments");
  await cdp.click('#comment-list .item[data-id="C003"]');
  await cdp.waitFor(`[...document.querySelectorAll('#comment-list .item[data-id="C003"] button')].some((b) => b.textContent === "确认")`, 5000, "确认按钮");
  await cdp.shot("08c-handled");
  await cdp.eval(`[...document.querySelectorAll('#comment-list .item[data-id="C003"] button')].find((b) => b.textContent === "确认").click()`);
  await cdp.waitFor(`!document.querySelector('#comment-list .item[data-id="C003"]')`, 8000, "确认后关闭");
  check(cli("comments", "get", "C003").status === "resolved", "作者点“确认”才关闭");
  await cdp.click("#btn-versions");
  await cdp.waitFor(`!document.getElementById("ver-menu").hidden && document.getElementById("ver-list").textContent.includes("改了 1 处")`, 8000, "版本列表");
  const vers = await cdp.eval(`[...document.querySelectorAll("#ver-list .ver")].map((x) => x.innerText.replace(/\\s+/g, " "))`);
  check(vers[0].includes("改用 Small") && vers[0].includes("最新") && vers[0].includes("改了 1 处") && vers[0].includes("全文语气更克制一些") && vers.at(-1).includes("最早的一版"),
    "版本列表写明每一版的时间、改了几处、处理了哪些批注", vers);
  await cdp.shot("09a-versions");
  await cdp.click("#ver-list li:last-child .ver");
  await cdp.waitFor(`Number(document.getElementById("change-count").textContent) >= 3`, 10000, "与初始版本对比");
  const labels = await cdp.eval(`[...document.querySelectorAll("#change-list .sec-head")].map((x) => [x.querySelector(".name").textContent, x.querySelector(".where").textContent])`);
  check(labels.length >= 2 && new Set(labels.map(([name]) => name)).size === labels.length && labels.every(([name, page]) => name && /^第 \d+ 页$/.test(page)), "可以选择与任一版本对比；新修订稿排好之前，页码也不出错", labels);
  await cdp.shot("09-compare-initial");
  const tidyList = await cdp.eval(`(() => { const l = document.getElementById("change-list"); return [l.scrollWidth - l.clientWidth, [...l.querySelectorAll(".diff")].map((d) => d.textContent).filter((t) => /…\\s|\\s…/.test(t)), [...l.querySelectorAll(".item:not(.active) .where")].map((x) => x.textContent).filter((t) => /\\.tex/.test(t))]; })()`);
  check(tidyList[0] <= 0 && !tidyList[1].length && !tidyList[2].length, "修改按论文的章节分开列，卡片里只有那句话；列表不左右滚", JSON.stringify(tidyList));

  step("修改分级：只看一类，批量保留，撤销");
  const codes = await cdp.eval(`[...document.querySelectorAll("#change-list .diff")].map((x) => x.textContent).filter((x) => /\\\\(?:item|section|caption|label|footnote|frac)|\\$/.test(x))`);
  check(codes.length === 0, "修改列表里读到的是论文内容，不露出排版命令", codes);
  const total = Number(await text("#change-count"));
  await cdp.click('#filter-kinds [data-kind="number"]');
  const only = await cdp.eval(`({ items: document.querySelectorAll("#change-list .item").length, facts: document.querySelectorAll("#change-list .item .facts").length, keep: document.getElementById("btn-keep-all").textContent, chips: document.getElementById("filter-kinds").innerText })`);
  const facts = await cdp.eval(`[...document.querySelectorAll("#change-list .facts")].map((x) => x.textContent)`);
  check(facts.some((x) => x.includes("改为")), "只看“数字”时，每处先写明从多少改成多少", facts);
  check(only.items > 0 && only.items < total && only.facts === only.items && only.keep === `保留这 ${only.items} 处`, "点“数字”只列出改了数字的修改", only);
  await cdp.shot("09c-filter");
  await cdp.click("#btn-keep-all");
  await cdp.waitFor(`document.getElementById("change-count").textContent === "${total - only.items}"`, 3000, "批量保留");
  await cdp.click("#toast-undo");
  await cdp.waitFor(`document.getElementById("change-count").textContent === "${total}"`, 3000, "撤销批量保留");
  check(true, "只保留列出的这一类，并且可以撤销");
  await cdp.click('#filter-kinds [data-kind=""]');
  await cdp.eval(`(() => { const s = document.getElementById("filter-section"); s.value = [...s.options].find((o) => o.text.startsWith("Method")).value; s.dispatchEvent(new Event("change")); })()`);
  const sec = await cdp.eval(`[...document.querySelectorAll("#change-list .sec-head")].map((x) => x.textContent)`), some = await cdp.eval(`document.querySelectorAll("#change-list .item").length`);
  check(some > 0 && some < total && sec.length === 1 && sec[0].startsWith("2Method"), "可以只看某一节的修改", sec);
  await cdp.eval(`(() => { const s = document.getElementById("filter-section"); s.value = "*"; s.dispatchEvent(new Event("change")); })()`);

  step("外部 AI 通过命令行交回");
  await cdp.click("#tab-comments");
  const st = ai("start", "C002");
  check(st.stdout.includes("C002") && st.stdout.includes(" finish -m"), "AI 用 start 领取批注和说明");
  await cdp.waitFor(`document.querySelector('#comment-list .item[data-id="C002"] .badge')?.textContent === "AI 处理中"`, 15000, "显示处理中");
  fs.writeFileSync(ifile, fs.readFileSync(ifile, "utf-8").replace("Small classifiers", "Compact classifiers"));
  ai("reply", "C002", "N 指训练样本吗？");
  const fin = cli("finish", "-m", "补充说明");
  check(fin.ok && fin.version, "外部 AI 用 finish 编译并交回新版本", fin.error);
  await cdp.waitFor(`document.getElementById("tab-changes").classList.contains("on") && document.querySelector("#change-list .item.active")?.textContent.includes("Compact")`, 60000, "界面跳到外部 AI 的修改");
  check(true, "交回后界面自动更新并跳到修改处");

  step("接连撤回几处，不等编译");
  {
    await cdp.click("#btn-versions");
    await cdp.waitFor(`document.querySelectorAll("#ver-list .ver").length >= 5`, 8000, "版本列表");
    await cdp.click("#ver-list li:last-child .ver");
    await cdp.waitFor(`Number(document.getElementById("change-count").textContent) >= 3`, 10000, "与初始版本对比");
    await sleep(2500);
    const here = () => cdp.eval(`(() => { const a = document.querySelector("#change-list .item.active"); return a ? { id: a.dataset.id, text: a.querySelector(".diff").textContent, top: Math.round(a.getBoundingClientRect().top) } : null; })()`);
    const sum = Number(await text("#change-count")), from = await cdp.eval(`document.body.dataset.build`);
    await cdp.click("#change-list .item"); // 从第一处开始，后面的才会重新编号
    await sleep(300);
    const one = await here();
    await cdp.key("r", "KeyR");
    await cdp.waitFor(`document.querySelector("#change-list .item.active") && document.querySelector("#change-list .item.active").dataset.id !== "${one.id}"`, 2000, "下一处");
    const two = await here();
    await cdp.key("r", "KeyR");
    await cdp.waitFor(`document.querySelectorAll("#change-list .item.going").length === 2`, 2000, "两处都淡下来");
    check(await cdp.eval(`document.body.dataset.build`) === from && Number(await text("#change-count")) === sum - 2, "不等编译就能接着撤回下一处，待确认的数目马上减少", { one, two, sum });
    await sleep(400);
    const three = await here();
    await cdp.waitFor(`Number(document.body.dataset.build) > ${from} && !document.querySelector("#change-list .item.going") && document.querySelectorAll("#change-list .item").length === ${sum - 2}`, 60000, "一起编译好");
    await sleep(400);
    const still = await here();
    check(three && still?.text === three.text && (Math.abs(still.top - three.top) < 3 || await cdp.eval(`(() => { const l = document.getElementById("change-list"); return l.scrollHeight <= l.clientHeight; })()`)), "编译后修改重新编号，选中的还是原来那处；列表滚得动时位置不变", { three, still });
    check(await cdp.eval(`![...document.querySelectorAll("#change-list .diff")].some((x) => ${JSON.stringify([one.text, two.text])}.includes(x.textContent))`), "接连撤回的几处都恢复了");
    const bars = await cdp.eval(`(() => { const by = {}; for (const b of document.querySelectorAll('.page[data-page="1"] .chg-bar')) { const r = b.getBoundingClientRect(); (by[Math.round(r.left / 20)] ||= []).push([r.left, r.width]); } return Object.values(by).every((c) => c.every(([x, w]) => Math.abs(x - c[0][0]) < 0.1 && Math.abs(w - c[0][1]) < 0.1)); })()`);
    check(bars, "同一栏的修改竖线左边对齐、粗细一样");
    await cdp.eval(`document.getElementById("toast").hidden = true`); // 提示条收了以后也能撤销
    for (let i = 0; i < 2; i++) { await cdp.key("z", "KeyZ", 2); await sleep(500); }
    await cdp.waitFor(`document.getElementById("change-count").textContent === "${sum}" && !document.querySelector("#change-list .item.going")`, 60000, "逐步撤销");
    check((await cdp.eval(`[...document.querySelectorAll("#change-list .diff")].map((x) => x.textContent)`)).join("|").includes(one.text), "连按 Ctrl+Z，接连撤回的几处一步步退回来");
  }

  noErrors();
}

/** 外观、窄窗口、引用检查和编译失败。 */
async function part4() {
  prepare();
  const ifile = path.join(PAPER, "sections", "intro.tex");
  check(cli("version", "init").ok, "准备稿件");
  fs.writeFileSync(ifile, fs.readFileSync(ifile, "utf-8").replace("Toy classifiers", "Compact classifiers"));
  check(cli("version", "commit", "-m", "改用 Compact").ok && compiles(), "准备第二版");
  const { cdp } = await openPage();
  const { text } = cdp;
  const ai = (...a) => spawnSync(PY, ["-B", "-m", "prooftex", ...a, "--project", PAPER], { cwd: REPO, env, encoding: "utf-8" });
  await cdp.waitFor(`!document.getElementById("btn-marks").hidden && document.body.dataset.view`, 60000, "修订稿");

  step("外观与窄窗口");
  {
    const lamp = () => cdp.eval(`[document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor, document.getElementById("btn-light").title.slice(0, 2), localStorage.getItem("prooftex.look")].join(" ")`);
    const seen = [await lamp()];
    await cdp.click("#btn-light"); seen.push(await lamp());
    await cdp.eval(`location.reload()`); await sleep(400);
    await cdp.waitFor(`window.booted && document.getElementById("btn-light").title`, 20000, "重新打开");
    seen.push(await lamp());
    await cdp.click("#btn-light"); seen.push(await lamp());
    check(seen[0].startsWith("dark rgb(0, 0, 0) 开灯") && seen[1].startsWith("light rgb(228, 228, 228) 关灯") && seen[2] === seen[1] && seen[3].startsWith("dark rgb(0, 0, 0) 开灯"), "默认黑底，点灯泡换成浅色，重新打开还记得", seen);
    const type = await cdp.eval(`(async () => { await document.fonts.ready; const f = [...document.fonts].filter((x) => x.status === "loaded").map((x) => x.family.replaceAll('"', "")); return [f.includes("ProofTeX Sans"), f.includes("ProofTeX Latin"), [...document.querySelectorAll("use")].filter((u) => !document.querySelector(u.getAttribute("href"))).map((u) => u.getAttribute("href")).join()]; })()`);
    check(type[0] && type[1] && !type[2], "界面字体都载入了，每个图标都有图形", type);
    await cdp.waitFor(`!document.getElementById("btn-marks").hidden && document.body.dataset.view`, 60000, "修订稿");
  }
  await cdp.click("#btn-more");
  await cdp.click('[data-theme-set="dark"]');
  await sleep(300);
  await cdp.shot("09b-dark");
  const focused = () => cdp.eval(`document.activeElement.id || document.activeElement.textContent.trim()`);
  const press = async (k, vk, text) => { await cdp.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: k, code: k, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) }); await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: vk }); await sleep(80); };
  await cdp.eval(`document.getElementById("m-settings").focus()`);
  const trail = [];
  for (const [k, vk] of [["ArrowDown", 40], ["ArrowUp", 38], ["ArrowUp", 38], ["Home", 36]]) { await press(k, vk); trail.push(await focused()); }
  await cdp.eval(`document.getElementById("m-keys").focus()`);
  await press("Enter", 13, "\r");
  await cdp.waitFor(`document.getElementById("keys-dialog").open`, 3000, "用键盘打开快捷键说明");
  await press("Escape", 27);
  trail.push(await focused());
  check(trail[0] === "m-download" && trail[1] === "m-settings" && !/viewer|m-settings/.test(trail[2]) && trail[3] === "m-settings" && trail[4] === "btn-more", "只用键盘：菜单里上下键逐项走，弹窗关掉后回到打开它的按钮", trail);
  await cdp.click('[data-theme-set="light"]');
  await cdp.eval(`document.getElementById("more-menu").hidden = true`);
  const overlap = `(() => { const r = [...document.querySelectorAll("header button, header select")].filter((x) => x.offsetWidth).map((x) => x.getBoundingClientRect()).sort((a, b) => a.left - b.left); return r.some((x, i) => i && x.left < r[i - 1].right - 1); })()`;
  for (const [w, h] of [[1280, 720], [820, 900]]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await sleep(1200);
    const o = await cdp.eval(`(() => { const t = document.getElementById("toolbar"), v = document.getElementById("viewer"); return [t.scrollWidth - t.clientWidth, v.scrollWidth - v.clientWidth]; })()`);
    check(o[0] <= 0 && o[1] <= 0 && !(await cdp.eval(overlap)), `窗口宽 ${w} 时工具栏和页面不溢出、按钮不重叠`, o);
    await cdp.shot(`09c-width-${w}`);
  }
  check(await cdp.eval(`document.body.classList.contains("side-hidden") && document.body.classList.contains("left-hidden") && document.getElementById("rail").offsetWidth > 0`), "窗口拖窄后两侧栏自动收起，不盖住论文");
  await cdp.shot("09d-narrow-page");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false });
  await sleep(600);

  step("审稿意见：导入、标位置、AI 回复、导出");
  await cdp.click("#m-review");
  await cdp.type("#rvd-text", "Dear Author,\nthanks.\n\nReviewer 1:\n1. Only two datasets are used, not three.\n2. What is N?\n\nIt is unclear.\n\nReviewer 2:\nNice paper.\n\nPlease fix typos.");
  await cdp.click("#rvd-split");
  await cdp.waitFor(`document.querySelectorAll("#rvd-list li").length === 4`, 5000, "拆成四条");
  await cdp.shot("09d-review-import");
  await cdp.click("#rvd-list li:last-child .quiet"); // 合并到上一条
  check(await cdp.eval(`document.querySelectorAll("#rvd-list li").length === 3 && document.querySelector("#rvd-list li:last-child textarea").value === "Nice paper.\\n\\nPlease fix typos."`), "审稿意见按审稿人和序号拆开，拆错的可以合并");
  const cut = `[...document.querySelectorAll("#rvd-list textarea")].map((t) => t.value.slice(0, 8)).join("|")`, merged = await cdp.eval(cut);
  await cdp.click("#rvd-list li:first-child .quiet"); // 去掉
  const less = await cdp.eval(cut), said1 = await text("#rvd-undo");
  await cdp.key("z", "KeyZ", 2);
  const back = await cdp.eval(cut), said2 = await text("#rvd-undo");
  await cdp.key("Escape", "Escape");
  await sleep(200);
  check(await cdp.eval(`!document.querySelector("button:focus-visible")`), "关掉弹窗后，按钮上不留焦点框", await cdp.eval(`document.activeElement.id`));
  await cdp.click("#m-review");
  check(less === merged.split("|").slice(1).join("|") && said1 === "撤销去掉" && back === merged && said2 === "撤销合并" && await cdp.eval(cut) === merged, "去掉错了能撤销；没导入就关掉，再打开接着核对", [less, said1, back, said2]);
  await cdp.click("#rvd-add");
  await cdp.waitFor(`document.querySelectorAll("#comment-list .item").length === 3 && document.querySelectorAll("#comment-list .rv-head").length === 2`, 8000, "导入");
  const list0 = await text("#comment-list");
  check(!/整篇稿件|还没写回复/.test(list0) && await cdp.eval(`[...document.querySelectorAll("#comment-list .badge")].every((b) => b.offsetWidth <= 1)`), "刚导入的审稿意见，不条条都写同样的状态", list0);
  const rid = await cdp.eval(`document.querySelector("#comment-list .item").dataset.id`);
  await cdp.click("#comment-list .item");
  await cdp.waitFor(`document.querySelector("#comment-list .item.active .resp button")`, 3000, "选中一条审稿意见");
  await cdp.eval(`[...document.querySelectorAll("#comment-list .item.active .resp button")].find((b) => b.textContent === "标出位置").click()`);
  await sleep(500);
  const spot = await cdp.find("all three synthetic datasets");
  await cdp.drag(spot.start, spot.end);
  await cdp.waitFor(`document.querySelector('#pages .hl[data-id="${rid}"]')`, 8000, "标出位置");
  const placed = cli("comments", "get", rid);
  check(placed.anchor?.file === "sections/method.tex" && placed.body.startsWith("Only two") && await cdp.eval(`document.getElementById("composer").hidden`), "给审稿意见标出论文里的位置，不另开批注框", placed.anchor?.line_start);
  const asked = ai("comments").stdout;
  check(asked.includes("审稿意见：Reviewer 1，意见 1") && asked.includes(`respond ${rid}`), "AI 读到审稿意见，以及怎么写给审稿人的回复");
  const said = cli("respond", rid, "We now say “both”.", "--where", "sections/method.tex:15", "--agent", "Codex");
  check(said.ok, "AI 写给审稿人的回复", said.error);
  await cdp.waitFor(`document.querySelector("#comment-list .item.active .resp-text")?.textContent.includes("both")`, 10000, "回复显示出来");
  await cdp.shot("09e-review");
  const ends = `(() => { const v = document.getElementById("viewer"), r = v.getBoundingClientRect().left + v.clientWidth, b = [...document.querySelectorAll(".balloon")].map((n) => Math.round(n.getBoundingClientRect().right - r)); return { zoom: document.getElementById("zoom-label").textContent, notes: b.length, lines: document.querySelectorAll(".leader").length, out: b.filter((d) => d > 0).length }; })()`;
  const seen = [await cdp.eval(ends)];
  for (let i = 0; i < 6; i++) { await cdp.click("#zoom-in"); await sleep(900); seen.push(await cdp.eval(ends)); }
  check(seen[0].notes > 0 && seen.every((x) => !x.out) && seen.at(-1).lines === 0 && seen.at(-1).notes === 0, "手动放大：页边的批注要么整张看得见，要么收起，不画连到窗口外面的线", seen);
  await cdp.click("#zoom-label");
  await cdp.waitFor(`document.querySelectorAll(".balloon").length === ${seen[0].notes}`, 5000, "回到适合宽度，批注回到页边");
  await sleep(600);
  await cdp.eval(`[...document.querySelectorAll("#comment-list .item.active .resp button")].find((b) => b.textContent === "改回复").click()`);
  await cdp.type(`#sidebar [data-draft="resp:${rid}"]`, " Thank you.");
  await cdp.click("#comment-list .item.active .resp .primary");
  await cdp.waitFor(`document.querySelector("#comment-list .item.active .resp-head")?.textContent.includes("你写的") && document.getElementById("rv-progress").textContent === "已回复 1 / 3"`, 8000, "作者改回复");
  const none = await cdp.eval(`[...document.querySelectorAll("#comment-list .item")].map((n) => !!n.querySelector(".resp-none"))`), walked = [];
  for (let i = 0; i < 3; i++) { await cdp.click("#rv-progress"); await sleep(250); walked.push(await cdp.eval(`[...document.querySelectorAll("#comment-list .item")].findIndex((n) => n.classList.contains("active"))`)); }
  check(none.join() === "false,true,true" && walked.join() === "1,2,1", "有的写了回复，才标出还没写的；点一下进度，逐条去没写的", [none, walked]);
  await cdp.click("#comment-list .item");
  check(cli("respond", rid, "again").error?.code === "author_edited", "作者改过的回复，AI 不会直接盖掉");
  await cdp.click("#btn-letter");
  await cdp.shot("09f-letter");
  const letter = await cdp.eval(`(async () => { const r = await fetch("/api/letter?format=tex", { headers: { "X-ProofTeX-Token": document.querySelector('meta[name="prooftex-token"]').content } }); return r.text(); })()`);
  check((await text("#letter-info")).includes("还有 2 条") && letter.includes("Thank you.") && letter.includes("all three synthetic datasets") && letter.includes("page 1"), "回复信里有意见、回复、改动后的文字和页码");
  await cdp.click("#letter-blank");
  await sleep(300);
  check(await cdp.eval(`!document.getElementById("letter-dialog").open && document.querySelector("#comment-list .item.active .resp") !== null && !document.querySelector("#comment-list .item.active .resp-text")`), "导出前发现有没写回复的，一步就到那一条");
  await cdp.click("#rv-all");

  step("引用检查");
  fs.appendFileSync(ifile, "\nSee \\cite{nosuch2020}.\n");
  await cdp.click("#btn-build");
  await cdp.waitFor(`!document.getElementById("undef-warning").hidden`, 60000, "未定义引用提示");
  check((await text("#undef-warning")).includes("nosuch2020"), "引用了不存在的文献时提示");
  await cdp.waitFor(`!document.querySelector("#btn-build.busy") && !document.querySelector("#btn-marks.busy")`, 60000, "修订稿排好");
  await cdp.eval(`document.getElementById("viewer").scrollTop = 1e6`);
  await sleep(300);
  await cdp.click("#undef-warning button");
  const at = `[...document.querySelectorAll("#pages .textLayer span")].find((x) => x.textContent.startsWith("See"))?.getBoundingClientRect().top`;
  check(await cdp.waitFor(`${at} > 100 && ${at} < innerHeight - 40`, 5000, "跳到问号处").catch(() => false), "点提示里的条目，跳到它用在的地方", await cdp.eval(at));

  step("编译失败");
  const main = path.join(PAPER, "main.tex");
  fs.writeFileSync(main, fs.readFileSync(main, "utf-8").replace("\\maketitle", "\\maketitle\n\\undefinedcommandforsmoketest"));
  await cdp.click("#btn-build");
  await cdp.waitFor(`!document.getElementById("build-warning").hidden`, 120000, "编译失败提示");
  const warn = await cdp.eval(`document.getElementById("build-warning-text").textContent`);
  check(warn.includes("main.tex 第") && warn.includes("没有 \\undefinedcommandforsmoketest 这个命令") && warn.includes("仍是上一次") && (await cdp.eval(`document.querySelectorAll(".page").length === 2`)), "编译失败时指出文件、行号和原因，并保留上一次结果", warn);
  check(ai("comments").stdout.includes("Undefined control sequence"), "AI 用 comments 就能看到编译错误");
  const t0 = Date.now();
  const settled = await cdp.waitFor(`document.getElementById("mark-state").hidden && document.body.dataset.view && document.querySelector('.page[data-page="1"]')?.dataset.rendered === "1" && [...document.querySelectorAll("#pages .textLayer span")].some((x) => x.textContent.includes("See"))`, 60000, "编译失败后修订稿更新").catch(() => false);
  check(settled, "编译失败后，上一次结果的修订稿照常排好", { ms: Date.now() - t0 });
  check(await cdp.eval(`document.querySelector("#change-list .sec-head .where").textContent === "第 1 页" && document.querySelectorAll("#pages .chg-bar").length === 1`), "文件末尾新增的段落也能定位");
  await cdp.shot("10-build-failed");
  await cdp.click("#build-fix");
  await cdp.waitFor(`!document.getElementById("editor").hidden`, 5000, "打开出错的几行");
  const fix = await cdp.eval(`(() => { const t = document.getElementById("editor-text"); return [t.value.slice(t.selectionStart, t.selectionEnd), document.getElementById("editor-where").textContent, document.activeElement === t]; })()`);
  await cdp.shot("10b-fix");
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", windowsVirtualKeyCode: 46 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Delete", windowsVirtualKeyCode: 46 });
  await cdp.key("Enter", "", 2);
  const mended = await cdp.waitFor(`document.getElementById("editor").hidden && document.getElementById("build-warning").hidden && !document.querySelector("#btn-build.busy")`, 60000, "改好后编译通过").catch(() => false);
  check(mended && fix[0] === "\\undefinedcommandforsmoketest" && fix[1].startsWith("main.tex") && fix[2] && !fs.readFileSync(main, "utf-8").includes("undefinedcommand"), "编译失败时打开出错的几行，原处改好", fix);

  step("没用 hyperref 的论文，也能指着编号看");
  const had = Number(await cdp.eval(`document.body.dataset.build`));
  fs.writeFileSync(main, fs.readFileSync(main, "utf-8").replace("\\usepackage{hyperref}\n", ""));
  await cdp.click("#btn-build");
  await cdp.waitFor(`Number(document.body.dataset.build) > ${had} && document.body.dataset.view?.startsWith(document.body.dataset.build + "-") && !document.querySelector("#btn-marks.busy")`, 60000, "去掉 hyperref 后重新编译");
  await sleep(600);
  const point = async (what, side = "end", by = -2) => { // 把鼠标移到这几个字的末尾（或开头之前），说出看到了什么
    await cdp.mouse("mouseMoved", 20, 500, 0);
    let to = (await cdp.find(what))[side];
    await cdp.eval(`document.getElementById("viewer").scrollBy(0, ${to[1] - 420})`);
    await sleep(400);
    to = (await cdp.find(what))[side];
    await cdp.mouse("mouseMoved", to[0] + by, to[1], 0);
    await cdp.waitFor(`document.querySelector(".link-hot") && (!document.getElementById("peek").hidden || document.querySelector(".link-to"))`, 2500, what).catch(() => {});
    return { to, seen: await cdp.eval(`[document.querySelectorAll(".link-hot").length, document.getElementById("peek").hidden ? "" : document.getElementById("peek").textContent, document.querySelectorAll(".link-to").length]`) };
  };
  const [ref, tab, own] = [await point("examples [1"), await point("in Table 1"), await point("Synthetic accuracy", "start", -14)];
  check(tab.seen[0] === 1 && (tab.seen[2] === 1 || tab.seen[1].startsWith("第")) && own.seen[0] === 0, "没有链接的论文里，指到“Table 1”也能看到那张表；表题自己的编号不算", [tab.seen, own.seen]);
  const again = await point("examples [1");
  await cdp.shot("10c-no-hyperref");
  await cdp.clickAt(again.to[0] - 2, again.to[1]);
  const moved = await cdp.waitFor(`document.getElementById("page-input").value === "2" && !document.getElementById("btn-back").hidden`, 5000, "点引用跳过去").catch(() => false);
  check(ref.seen[0] === 1 && ref.seen[1] === "第 2 页" && moved, "指到 [1] 看到那条文献，点一下跳过去", [ref.seen, again.seen, moved]);
  check(cli("reply", rid, "已和表 1 核对过，写法跟第一节一致；第 9 页没有这一段。").ok, "AI 回复里提到论文的几处");
  await cdp.waitFor(`document.querySelectorAll("#comment-list .spoken.to").length === 2 && document.querySelectorAll("#comment-list .spoken").length === 3`, 10000, "回复里的编号").catch(() => {});
  const word = async (k) => cdp.eval(`(() => { const n = document.querySelectorAll("#comment-list .spoken.to")[${k}]; n.scrollIntoView({ block: "nearest" }); const r = n.getClientRects()[0]; return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  await cdp.eval(`document.getElementById("viewer").scrollTop = 1e6`);
  await sleep(700);
  await cdp.mouse("mouseMoved", ...await word(1), 0);
  const shown = await cdp.waitFor(`!document.getElementById("peek").hidden && document.querySelector("#peek canvas")`, 3000, "回复里的编号：预览").catch(() => false);
  await cdp.shot("10d-spoken");
  await cdp.clickAt(...await word(1));
  const there = await cdp.waitFor(`document.getElementById("page-input").value === "1" && document.getElementById("peek").hidden`, 4000, "点过去").catch(() => false);
  check(shown && there && await cdp.eval(`[...document.querySelectorAll("#comment-list .spoken:not(.to)")].map((n) => n.textContent).join()`) === "第 9 页", "AI 回复里的“表 1”“第一节”也能指着看、点过去；没有的页不画线", [shown, there]);
  check(cli("reply", rid, "**两种**都行：\n\n- 用 $\\frac{\\lambda}{2}\\|\\theta\\|_2^2$\n- 见表 1 和 `a_b`\n\n| 甲 | 乙 |\n|---|---|\n| 1 | 2 |").ok, "AI 回复里有列表、公式和表格");
  await cdp.waitFor(`document.querySelector("#comment-list .thread .say-table")`, 10000, "排好的回复").catch(() => null);
  const laid = await cdp.eval(`(() => { const li = [...document.querySelectorAll("#comment-list .thread li.agent")].find((x) => x.querySelector(".say-table")); return li && [li.querySelector("b").textContent, li.querySelectorAll(".say-li").length, li.querySelector(".math").textContent, li.querySelectorAll(".math .both > span").length, li.querySelector("code").textContent, li.querySelectorAll(".say-table td").length, li.querySelectorAll(".spoken").length, /[$*|]|\\\\/.test(li.textContent)]; })()`);
  check(JSON.stringify(laid) === JSON.stringify(["两种", 2, "λ/2\u2009‖θ‖22", 2, "a_b", 2, 1, false]), "回复排成列表、公式和表格，不露记号，里面的“表 1”照样能点", laid);

  step("连着写批注");
  await cdp.eval(`document.activeElement.blur(), document.getElementById("viewer").scrollTop = 0`);
  await sleep(500);
  const write = async (text) => { await cdp.send("Input.insertText", { text }); await sleep(60); };
  const pick = async (what) => { const w = await cdp.find(what); await cdp.drag(w.start, w.end); await sleep(120); };
  const desk = () => cdp.eval(`[!document.getElementById("composer").hidden, document.getElementById("composer-body").value, document.getElementById("composer-quote").textContent, document.activeElement.id]`);
  const bodies = () => cli("comments", "list").comments.filter((c) => c.status !== "resolved").map((c) => c.body);
  await pick("widely used");
  await cdp.eval(`(() => { window.__most = 0; new MutationObserver(() => { const n = [...document.querySelectorAll(".balloon")].filter((x) => x.textContent.includes("连写一")).length; window.__most = Math.max(window.__most, n); }).observe(document.getElementById("pages"), { childList: true, subtree: true }); })()`);
  await write("连写一");
  await pick("improves accuracy");
  const beside = await cdp.eval(`[document.querySelector(".next-here")?.textContent, String(getSelection())]`);
  check((await desk())[1] === "连写一" && beside[0] === "批注这里" && beside[1] === "improves accuracy", "写到一半去选别处：不打断，选区还能复制，旁边出现“批注这里”", beside);
  await cdp.shot("10e-next-here");
  await cdp.key("Enter", "Enter", 2);
  await sleep(1500);
  check(JSON.stringify(await desk()) === JSON.stringify([true, "", "improves accuracy", "composer-body"]) && bodies().includes("连写一"), "按 Ctrl+Enter 或点它：上一条存好，接着写这一处", await desk());
  check(await cdp.eval(`window.__most`) === 1, "存好的便签一直是同一张，不闪出两张", await cdp.eval(`window.__most`));
  await cdp.eval(`window.__fetch = fetch; window.fetch = (u, o) => (String(u).endsWith("/api/comments") && o?.method === "POST" ? new Promise((_, no) => setTimeout(() => no(new Error("断了")), 1500)) : __fetch(u, o))`);
  const later = await cdp.find("consistent across");
  await write("没存上的一条");
  await cdp.key("Enter", "Enter", 2);
  await sleep(100);
  await cdp.drag(later.start, later.end);
  await sleep(150);
  await write("又一条");
  await sleep(1800);
  const busy = await desk();
  await cdp.eval(`window.fetch = __fetch`);
  await cdp.key("Enter", "Enter", 2);
  await cdp.waitFor(`document.getElementById("composer-body").value === "没存上的一条" && document.getElementById("composer-error").textContent`, 5000, "没存上的回来").catch(() => {});
  check(busy[1] === "又一条" && (await desk())[1] === "没存上的一条", "上一条没存上时不打断手上这条，写完它带着原来的字回来", [busy, await desk()]);
  await cdp.key("Enter", "Enter", 2);
  await sleep(1500);
  check(["连写一", "又一条", "没存上的一条"].every((x) => bodies().includes(x)), "一条都没丢", bodies());
  await cdp.key("z", "KeyZ", 2);
  await sleep(1200);
  check((await desk())[1] === "没存上的一条" && !bodies().includes("没存上的一条"), "刚存好就按 Ctrl+Z：收回来接着写", await desk());
  await cdp.eval(`document.getElementById("viewer").focus()`);
  await cdp.key("j", "KeyJ");
  check((await desk())[3] === "composer-body", "点过别处再打字，字还是写进纸条，不当快捷键", await desk());
  await cdp.key("Escape", "Escape");

  step("换页时，旧页面的查询晚到");
  await cdp.eval(`document.getElementById("toast").hidden = true`); // 还能撤销时，页面先不换
  await cdp.waitFor(`document.body.dataset.view && !document.querySelector("#btn-marks.busy")`, 30000, "修订稿排好");
  await cdp.eval(`window.__late = 0; window.__old = 0; window.fetch = async (u, o) => {
    if (window.__late || !String(u).includes("/api/state?view=")) return __fetch(u, o);
    window.__late = 1;
    const r = await __fetch(u, o), d = await r.json();
    for (const c of d.comments) c.body = "旧页面上的";
    await new Promise((done) => setTimeout(done, 3000));
    window.__late = 2;
    return new Response(JSON.stringify(d), { status: r.status, headers: r.headers });
  }; new MutationObserver(() => { if (document.getElementById("pages").textContent.includes("旧页面上的")) window.__old++; }).observe(document.getElementById("pages"), { childList: true, subtree: true });`);
  await cdp.waitFor(`window.__late === 1`, 15000, "查询发出去了");
  await cdp.click("#btn-marks");
  await cdp.waitFor(`document.body.dataset.view === ""`, 15000, "换成原来的 PDF");
  const early = await cdp.eval(`window.__late`);
  await cdp.waitFor(`window.__late === 2`, 15000, "旧查询回来了");
  await sleep(600);
  check(early === 1 && await cdp.eval(`window.__old`) === 0, "旧页面的查询在换页之后才回来：不用它，批注的方框和引线不会跑到旧位置", [early, await cdp.eval(`window.__old`)]);
  await cdp.eval(`window.fetch = __fetch`);

  noErrors();
}

async function part2() {
  prepare();
  check(cli("version", "init").ok && compiles(), "准备第一份稿件");
  const { server, cdp } = await openPage();
  step("打开没有 git 的稿件");
  const paper2 = path.join(WORK, "paper2");
  copySample(paper2);
  await cdp.click("#m-settings");
  const setOk = await cdp.waitFor(`document.getElementById("settings-dialog").open && document.getElementById("main-select").value === "main.tex" && document.getElementById("engine-select").value === "xelatex" && document.getElementById("extra-list").textContent.includes("没有发现")`, 5000, "稿件设置").catch(() => false);
  check(setOk, "稿件设置显示主文件、引擎和稿件文件夹以外的文件");
  await cdp.shot("11-settings");
  await cdp.click("#settings-close");
  await cdp.click("#pm-open");
  await cdp.waitFor(`document.getElementById("project-dialog").open && document.querySelectorAll("#browse-list li").length`, 5000, "稿件对话框打开");
  check(await cdp.eval(`[...document.querySelectorAll("#browse-list li.tex .dir")].some((x) => x.textContent === "paper2") && document.getElementById("open-path").value.endsWith("part2")`), "可以浏览文件夹，含 .tex 的有标记");
  await cdp.shot("12-open");
  await cdp.eval(`document.getElementById("open-path").value = ${JSON.stringify(`"${paper2}"`)}`);
  await cdp.click("#btn-open");
  await cdp.waitFor(`document.getElementById("project-name").textContent === "paper2" && document.body.dataset.build === "1" && document.querySelector('.page[data-page="1"]')?.dataset.rendered === "1"`, 120000, "切换到新稿件并编译");
  const ng = await cdp.eval(`({ init: !document.getElementById("btn-git-init").hidden, ver: document.getElementById("ver-box").hidden, items: document.querySelectorAll("#sidebar .item[data-id]").length, marks: document.querySelectorAll("#pages .hl, #pages .chg-bar").length })`);
  check(ng.init && ng.ver && ng.items === 0 && ng.marks === 0, "没有 git 的稿件显示“用 git 管理版本”，批注互不混用", ng);
  await cdp.click("#btn-git-init");
  await cdp.waitFor(`document.getElementById("ask").open`, 3000, "确认框");
  await cdp.click("#ask-yes");
  await cdp.waitFor(`!document.getElementById("ver-box").hidden && document.querySelectorAll("#ver-list .ver").length === 1`, 10000, "初始化 git");
  await cdp.waitFor(`document.getElementById("change-summary").textContent.includes("对比")`, 10000, "初始化后对比完成");
  check(fs.existsSync(path.join(paper2, ".git")) && fs.readFileSync(path.join(paper2, ".gitignore"), "utf-8").includes("/build/"), "界面一键初始化 git，并忽略编译输出");

  step("导入 zip");
  const zipPath = path.join(WORK, "overleaf.zip");
  const z = spawnSync(PY, ["-c", `import sys, zipfile, pathlib
src = pathlib.Path(sys.argv[1]); out = zipfile.ZipFile(sys.argv[2], "w")
[out.write(f, "my-paper/" + f.relative_to(src).as_posix()) for f in src.rglob("*") if f.is_file() and "build" not in f.parts]
out.close()`, path.join(REPO, "prooftex", "sample"), zipPath], { encoding: "utf-8" });
  check(z.status === 0, "生成测试用 zip", z.stderr);
  await cdp.click("#pm-open");
  await cdp.waitFor(`document.getElementById("project-dialog").open`, 5000, "稿件对话框打开");
  const { root } = await cdp.send("DOM.getDocument", {});
  const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#zip-file" });
  await cdp.send("DOM.setFileInputFiles", { nodeId, files: [zipPath] });
  const zipDest = path.join(WORK, "unzipped");
  await cdp.eval(`document.getElementById("zip-dest").value = ${JSON.stringify(zipDest)}`);
  await cdp.click("#btn-import");
  await cdp.waitFor(`document.getElementById("project-name").textContent === "unzipped" && document.body.dataset.build === "1" && document.querySelector('.page[data-page="1"]')?.dataset.rendered === "1"`, 120000, "zip 导入后编译");
  check(fs.existsSync(path.join(zipDest, "main.tex")) && fs.existsSync(path.join(zipDest, "sections", "method.tex")), "zip 解压时去掉了唯一的顶层文件夹");

  step("切换稿件");
  const opened = (name) => `document.getElementById("project-name").textContent === ${JSON.stringify(name)} && document.querySelector('.page[data-page="2"]') && document.body.dataset.build`;
  await cdp.eval(`(() => { const v = document.getElementById("viewer"); v.scrollTop += document.querySelector('.page[data-page="2"]').getBoundingClientRect().top - v.getBoundingClientRect().top + 150; })()`);
  await sleep(400);
  const top0 = await cdp.eval(`document.getElementById("viewer").scrollTop`);
  await cdp.eval(`document.activeElement.blur()`);
  await cdp.key("p");
  await cdp.waitFor(`!document.getElementById("paper-menu").hidden && document.querySelectorAll("#pm-list button").length === 3 && document.activeElement.textContent.startsWith("paper2")`, 5000, "切换菜单");
  check(await cdp.eval(`document.querySelector('#pm-list [aria-current="true"]').textContent.startsWith("unzipped")`), "按 P 列出 3 份稿件，焦点在上一份上");
  await sleep(300);
  await cdp.shot("12-switch");
  await cdp.key("Enter");
  await cdp.waitFor(opened("paper2"), 30000, "切换到 paper2");
  check(await cdp.eval(`document.getElementById("paper-menu").hidden`), "按 Enter 切到上一份稿件");
  await cdp.eval(`document.activeElement.blur()`);
  await cdp.key("g");
  await cdp.type("#general-body", "写到一半的话");
  await cdp.eval(`[...document.querySelectorAll("#pm-list button")].find((b) => b.textContent.startsWith("unzipped")).click()`);
  await cdp.waitFor(`document.getElementById("ask").open`, 3000, "提醒没写完的内容");
  await cdp.click("#ask-no");
  await sleep(400);
  check(await cdp.eval(`document.getElementById("project-name").textContent === "paper2" && document.getElementById("general-body").value === "写到一半的话"`), "有没写完的内容时先确认，取消后原样保留");
  await cdp.click("#general-form button[type=submit]");
  await cdp.waitFor(`document.getElementById("general-form").hidden && document.getElementById("sidebar").textContent.includes("写到一半的话")`, 10000, "保存批注");
  await cdp.eval(`(() => { const f = window.fetch; window.holdBuild = true; window.fetch = async (u, o) => { if (String(u) === "/api/build") while (window.holdBuild) await new Promise((r) => setTimeout(r, 100)); return f(u, o); }; document.getElementById("btn-build").click(); })()`);
  await cdp.eval(`[...document.querySelectorAll("#pm-list button")].find((b) => b.textContent.startsWith("unzipped")).click()`);
  await cdp.waitFor(opened("unzipped"), 30000, "编译时切换");
  check(await cdp.eval(`!document.getElementById("btn-build").disabled && document.getElementById("build-label").textContent === "编译"`), "一份在编译时也能切到另一份");
  await sleep(500);
  const top1 = await cdp.eval(`document.getElementById("viewer").scrollTop`);
  check(Math.abs(top1 - top0) < 4, "切回来时停在上次读到的位置", [top0, top1]);
  await cdp.eval(`window.holdBuild = false`);
  await sleep(1500);
  check(await cdp.eval(`document.getElementById("toast").hidden && document.getElementById("project-name").textContent === "unzipped"`), "切换前发起的编译不会影响现在这份");
  const refused = pageErrors.findIndex((e) => e.includes("/api/build") && e.includes("409")); // 晚到的编译请求被拒绝，浏览器会记一条
  check(refused >= 0, "切换后才到的请求被拒绝，不会用在另一份稿件上");
  if (refused >= 0) pageErrors.splice(refused, 1);
  const two = path.join(paper2, "main.tex");
  fs.writeFileSync(two, fs.readFileSync(two, "utf-8").replace(/\\documentclass\[/, "\\documentclass[twocolumn,"));
  const said = await cdp.find("The improvement is consistent");
  await cdp.drag(said.start, said.end);
  await cdp.waitFor(`!document.getElementById("composer").hidden`, 5000, "批注框");
  await cdp.type("#composer-body", "切换稿件之后还在");
  await cdp.click("#composer button[type=submit]");
  await cdp.waitFor(`document.getElementById("comment-list").textContent.includes("切换稿件之后还在")`, 10000, "保存批注");
  await cdp.eval(`(() => { document.getElementById("btn-project").click(); })()`);
  const go = (name) => cdp.eval(`(async () => { for (let i = 0; i < 60; i++) { const b = [...document.querySelectorAll("#pm-list button")].find((x) => x.textContent.startsWith(${JSON.stringify(name)})); if (b) return b.click(); await new Promise((r) => setTimeout(r, 50)); } })()`);
  await go("paper2");
  await cdp.waitFor(`${opened("paper2")} && document.getElementById("pages").classList.contains("two-sides")`, 90000, "双栏稿编译好");
  await cdp.eval(`document.getElementById("btn-project").click()`);
  await go("unzipped");
  const home = await cdp.waitFor(`${opened("unzipped")} && document.querySelector(".balloon")?.textContent.includes("切换稿件之后还在")`, 15000, "切回单栏稿").catch(() => false);
  check(home && await cdp.eval(`document.querySelectorAll(".leaving, #pages.arrive").length === 0 || new Promise((r) => setTimeout(() => r(!document.querySelector(".leaving, #pages.arrive")), 600))`), "从双栏稿切回有批注的稿件，照常打开");

  step("全部稿件");
  await cdp.eval(`(() => { const f = window.fetch; window.fetch = (u, o) => String(u).startsWith("/api/papers") ? Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: "not_found", message: "不存在" } }), { status: 404, headers: { "Content-Type": "application/json" } })) : f(u, o); window.realFetch = f; })()`);
  await cdp.eval(`if (document.getElementById("paper-menu").hidden) document.getElementById("btn-project").click()`);
  await cdp.waitFor(`document.getElementById("pm-none").textContent.includes("重新启动")`, 5000, "旧服务的提示");
  check(await cdp.eval(`!document.getElementById("paper-menu").hidden && !document.getElementById("pm-none").hidden`), "后台还是旧版本时，切换菜单不消失，并写明要重新启动");
  await cdp.eval(`window.fetch = window.realFetch`);
  await cdp.click("#pm-all");
  const row = (name) => `[...document.querySelectorAll("#papers-table tbody tr")].find((r) => r.querySelector(".pp-go").textContent.includes(${JSON.stringify(name)}))`;
  await cdp.waitFor(`document.querySelectorAll("#papers-table tbody tr").length === 3`, 10000, "总览");
  const over = await cdp.eval(`[...document.querySelectorAll("#papers-table tbody tr")].map((r) => [...r.children].map((x) => x.textContent))`);
  check(over[0][0].startsWith("unzipped") && /节/.test(over[0][1]) && (await cdp.eval(`${row("paper2")}.textContent.includes("1 条批注")`)), "总览列出每份稿件的定稿进度和批注", over);
  await cdp.eval(`${row("我的 论文")}.querySelector(".pp-date").click()`);
  const soon = new Date(Date.now() + 5 * 864e5), iso = `${soon.getFullYear()}-${String(soon.getMonth() + 1).padStart(2, "0")}-${String(soon.getDate()).padStart(2, "0")}`;
  await cdp.eval(`(() => { const i = document.querySelector("#papers-table input[type=date]"); i.value = "${iso}"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
  await cdp.waitFor(`document.querySelector("#papers-table tbody tr").textContent.includes("还有 5 天")`, 8000, "截止日期");
  check(await cdp.eval(`document.querySelector("#papers-table tbody tr .pp-go").textContent === "我的 论文"`), "设了截止日期的稿件排到最前");
  await cdp.shot("12-papers");
  await cdp.eval(`${row("paper2")}.querySelector("button.icon").click()`);
  await cdp.waitFor(`document.getElementById("ask").open`, 3000, "确认移除");
  await cdp.click("#ask-yes");
  await cdp.waitFor(`document.querySelectorAll("#papers-table tbody tr").length === 2`, 8000, "移除");
  check(fs.existsSync(path.join(paper2, "main.tex")), "从列表移除，不删除稿件");
  await cdp.click("#papers-dialog [data-close]");

  step("服务中断后恢复");
  await cdp.eval(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "g", bubbles: true }))`);
  await cdp.waitFor(`!document.getElementById("general-form").hidden`, 5000, "整篇批注框");
  await cdp.type("#general-body", "写到一半服务停了");
  const errorsBefore = pageErrors.length;
  server.kill();
  await cdp.waitFor(`!document.getElementById("offline").hidden`, 30000, "连接不上的提示");
  await cdp.shot("12-offline");
  check(await cdp.eval(`document.getElementById("offline-text").textContent.includes("重新启动") && document.getElementById("stale").hidden && document.getElementById("btn-reload").hidden`), "服务停止后提示怎么恢复");
  await cdp.click("#general-form button[type=submit]");
  await cdp.waitFor(`document.getElementById("general-error").textContent.includes("连接不上")`, 5000, "提交失败的提示");
  const again = await startServer([]);
  await cdp.waitFor(`document.getElementById("offline").hidden`, 20000, "自动恢复");
  check(await cdp.eval(`document.getElementById("general-body").value === "写到一半服务停了" && !document.getElementById("general-form").hidden`), "服务重启后自动接上，没写完的批注还在");
  pageErrors.splice(errorsBefore); // 断开期间浏览器自己记录的网络错误
  await cdp.click("#general-form button[type=submit]");
  await cdp.waitFor(`document.getElementById("general-form").hidden && document.getElementById("sidebar").textContent.includes("写到一半服务停了")`, 10000, "恢复后提交");
  check(true, "恢复后批注可以正常提交");
  await cdp.eval(`(() => { document.querySelector('meta[name="prooftex-ui"]').content = "更新前的界面"; window.oldPage = true; })()`);
  again.kill();
  await startServer([]);
  await cdp.waitFor(`!window.oldPage && document.readyState === "complete" && document.querySelector(".page[data-rendered]")`, 30000, "更新后自己刷新");
  check(await cdp.eval(`document.getElementById("offline").hidden && document.getElementById("stale").hidden`), "更新并重新启动后，没有写到一半的内容时页面自己换上新的");
  pageErrors.splice(errorsBefore);

  step("第一次使用：欢迎页");
  await startServer([], PORT + 1, { PROOFTEX_HOME: path.join(WORK, "home2") });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${PORT + 1}/` });
  await cdp.waitFor(`document.getElementById("welcome") && !document.getElementById("welcome").hidden && !document.getElementById("w-sample").hidden`, 10000, "欢迎页");
  await sleep(2500);
  await cdp.shot("13-welcome");
  const cols = await cdp.eval(`[...document.querySelectorAll(".w-sheet tr")].map((r) => [...r.cells].map((c) => { const b = c.getBoundingClientRect(); return Math.round(b.left + b.width / 2); }))`);
  check(cols.length === 3 && cols.every((r) => r.length === 3 && r.every((x, i) => Math.abs(x - cols[0][i]) < 2)), "欢迎页的示例表格，表头和数字对齐", cols);
  check(await cdp.eval(`document.querySelector("main").hidden`), "没有打开稿件时显示欢迎页");

  step("有脚本没能载入");
  let loads = 0;
  const quiet = pageErrors.length;
  cdp.handlers.push((m) => { if (m.method === "Page.loadEventFired") loads++; });
  await cdp.send("Network.enable");
  await cdp.send("Network.setBlockedURLs", { urls: ["*/static/lines.js"] });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await cdp.waitFor(`document.getElementById("empty").textContent.includes("没有加载完整")`, 15000, "说明页面没有加载完整");
  check(loads === 2 && await cdp.eval(`!document.getElementById("empty").hidden`), "有脚本没能载入时，先自己再试一次，还不行就写明", loads);
  await cdp.shot("13-broken");
  await cdp.send("Network.setBlockedURLs", { urls: [] });
  pageErrors.splice(quiet); // 浏览器自己记录的载入失败
  await cdp.click("#empty button");
  check(await cdp.waitFor(`document.querySelector(".page[data-rendered]") && document.getElementById("empty").hidden`, 20000, "重新加载").catch(() => false), "点“重新加载”就恢复");

  noErrors();
}

/** 句子跨页、修订稿排得慢、深色页面、提示的位置。 */
async function part3() {
  prepare();
  const intro = path.join(PAPER, "sections", "intro.tex");
  const rows = Array.from({ length: 24 }, (_, i) => `Observation ${i + 1} shows that the measured value stays stable when trial number ${i + 1} is repeated under the same conditions, that no other setting has to be adjusted between two runs, that the order of the runs makes no visible difference to the outcome, and that the remaining error is small compared with the spread of the repeated measurements in all of the settings considered here.`);
  fs.writeFileSync(intro, `\\section{Introduction}\n${rows.join("\n")}\n`);
  check(cli("version", "init").ok && compiles(), "准备稿件");
  const { cdp } = await openPage();

  step("跨页的句子");
  await cdp.eval(`document.querySelector('.page[data-page="2"]').scrollIntoView({ block: "center" })`);
  await waitRendered(cdp, 2);
  await sleep(500);
  const spot = await cdp.eval(`(() => { // 第 1 页最后一行正文
    const page = document.querySelector('.page[data-page="1"]');
    page.scrollIntoView({ block: "end" });
    const s = [...page.querySelectorAll(".textLayer span")].filter((x) => x.textContent.trim().length > 30).map((x) => x.getBoundingClientRect()).sort((a, b) => b.top - a.top)[0];
    return [s.left + 60, s.top + s.height / 2]; })()`);
  await sleep(300);
  { // 手没那么准的时候
    await cdp.eval(`(() => { const v = document.getElementById("viewer"); v.scrollTop += 260; })()`); // 两页的交界放到中间
    await sleep(500);
    const ends = await cdp.eval(`[1, 2].map((n) => { const all = [...document.querySelectorAll('.page[data-page="' + n + '"] .textLayer span')].filter((x) => x.textContent.trim().length > 30).map((x) => ({ t: x.textContent.trim(), r: x.getBoundingClientRect() })).sort((a, b) => a.r.top - b.r.top), pick = n === 1 ? all.at(-1) : all[0]; return { t: pick.t, x0: pick.r.left, x1: pick.r.right, y: pick.r.top + pick.r.height / 2 }; })`);
    const [low, high] = ends, bare = (s) => s.replace(/\s+/g, "");
    const quoted = async (act) => {
      await act();
      await cdp.waitFor(`!document.getElementById("composer").hidden`, 3000, "批注框");
      await sleep(150);
      const got = await cdp.text("#composer-quote");
      await cdp.click("#composer-cancel");
      await cdp.waitFor(`document.getElementById("composer").hidden`, 3000, "取消");
      await cdp.eval(`getSelection().removeAllRanges()`);
      return got;
    };
    const across = await quoted(() => cdp.drag([low.x0 + 1, low.y], [high.x1 - 1, high.y], 12));
    check(bare(across).includes(bare(low.t).slice(-14) + bare(high.t).slice(0, 14)), "跨页拖选，页脚的页码不会混进句子里", across);
    await cdp.mouse("mouseMoved", low.x0 + 60, low.y, 0);
    await cdp.waitFor(`document.querySelector(".line-add")`, 3000, "行首的“+”");
    const plus = await cdp.eval(`(() => { const r = document.querySelector(".line-add").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    const from = await quoted(() => cdp.drag(plus, [low.x1 - 1, low.y], 12));
    check(bare(from) === bare(low.t), "从行首外面的“+”上起手拖，选中的是这一行", { from, plus });
    const whole = await quoted(async () => { for (let n = 1; n <= 3; n++) for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, x: high.x0 + 60, y: high.y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: n }); await sleep(300); });
    check(/^Observation \d+ shows.*here\.$/.test(whole), "三击选中完整的一句，不是排版上的一行", whole);
    const shift = await quoted(async () => { await cdp.clickAt(low.x0 + 1, low.y); await sleep(600); await cdp.clickAt(low.x1 - 1, low.y, 8); });
    check(bare(shift) === bare(low.t), "点一下，再按住 Shift 点另一处：选中这中间的字", shift);
    await cdp.eval(`(() => { document.getElementById("viewer").scrollTop -= 260; })()`);
    await sleep(400);
  }
  await cdp.mouse("mouseMoved", ...spot, 0);
  await cdp.waitFor(`document.querySelector(".line-add")`, 3000, "行首的“+”");
  await cdp.click(".line-add");
  await cdp.waitFor(`!document.getElementById("composer").hidden`, 3000, "批注框");
  const both = (cls) => `[1, 2].map((n) => document.querySelectorAll('.page[data-page="' + n + '"] .hl${cls}').length)`;
  const quote = await cdp.text("#composer-quote"), drawn = await cdp.eval(both(".pending-new"));
  check(/^Observation \d+ shows.*here\.$/.test(quote) && drawn[0] > 0 && drawn[1] > 0, "跨页的句子取完整，写批注时两页都标出", { quote, drawn });
  await cdp.type("#composer-body", "这句太啰嗦。");
  await cdp.click('#composer button[type="submit"]');
  await cdp.waitFor(`document.querySelector('.balloon[data-id="C001"]')`, 8000, "保存");
  await sleep(600);
  const saved = await cdp.eval(both(`[data-id="C001"]`));
  check(saved[0] > 0 && saved[1] > 0 && (await cdp.eval(`document.querySelectorAll('.balloon[data-id="C001"]').length`)) === 1, "保存后两页都有高亮，便签只有一张", saved);
  await cdp.shot("14-across-pages");
  await cdp.key("Escape");
  const tail = await cdp.eval(`(() => { const e = document.querySelector('.page[data-page="2"] .hl[data-id="C001"]'); e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return [r.left + 20, r.top + r.height / 2]; })()`);
  await sleep(300);
  await cdp.clickAt(...tail);
  await cdp.waitFor(`document.querySelector('.balloon[data-id="C001"].active')`, 3000, "点后一页的高亮");
  check(true, "点后一页上的那部分，也能选中这条批注");
  {
    await cdp.key("f", "KeyF", 2);
    await cdp.waitFor(`!document.getElementById("find-bar").hidden`, 3000, "查找栏");
    await cdp.type("#find-text", quote.split(" ").slice(3, -3).join(" "));
    await cdp.waitFor(`document.getElementById("find-count").textContent === "1 / 1"`, 8000, "跨页的整句");
    await sleep(400);
    const found = await cdp.eval(`[...CSS.highlights.get("find-now")].map((r) => [r.startContainer.parentElement.closest(".page").dataset.page, String(r).trim().replace(/\\s+/g, " ")])`);
    check(found.length === 2 && found[0][0] === "1" && found[1][0] === "2" && quote.replace(/\W/g, "").includes(found.map((x) => x[1]).join("").replace(/\W/g, "")), "跨页的整句查得到，两页上的两段都标出", found);
    const back = `getComputedStyle(document.querySelector('.hl[data-id="C001"]')).opacity`, dim = await cdp.eval(back);
    await cdp.shot("14b-find-across");
    await cdp.key("Escape");
    check(dim < 0.5 && await cdp.eval(back) === "1", "查找时批注的黄色退后，关掉查找再回来", dim);
  }

  step("飞快翻页");
  {
    await cdp.eval(`(async () => { const v = document.getElementById("viewer"); for (let i = 0; i < 15; i++) { v.scrollTop = i % 2 ? 0 : v.scrollHeight; await new Promise(requestAnimationFrame); } })()`);
    const t0 = Date.now(), read = `(() => { const v = document.getElementById("viewer").getBoundingClientRect(), seen = [...document.querySelectorAll(".page")].filter((p) => { const r = p.getBoundingClientRect(); return r.bottom > v.top + 40 && r.top < v.bottom - 40; }); return seen.length > 0 && seen.at(-1).dataset.page > "1" && seen.every((p) => p.dataset.rendered && p.querySelector("canvas") && p.querySelector(".textLayer span")); })()`;
    const ok = await cdp.waitFor(read, 5000, "停下后的页面").catch(() => false);
    check(ok, "来回猛翻后停下，眼前的页面有画面也能选字", Date.now() - t0);
    await sleep(500);
    check(await cdp.eval(`[...document.querySelectorAll('.page[data-rendered]')].every((p) => p.querySelectorAll("canvas").length === 1 && p.querySelectorAll(".textLayer").length === 1)`), "翻过去又翻回来，页面不重复画");
    await cdp.eval(`document.querySelector('.page[data-page="2"] .hl[data-id="C001"]').scrollIntoView({ block: "center" })`);
    await waitRendered(cdp, 1);
  }

  step("修订稿还没排好时");
  await cdp.eval(`(() => { const f = window.fetch; window.fetch = async (u, o) => { if (String(u).startsWith("/api/markup")) await new Promise((r) => setTimeout(r, 5000)); return f(u, o); }; })()`);
  fs.writeFileSync(intro, fs.readFileSync(intro, "utf-8").replace("Observation 1 shows", "Observation 1 clearly indicates"));
  await cdp.waitFor(`document.body.dataset.build === "2" && document.body.dataset.view === "" && document.getElementById("rail-change-count").textContent === "1" && document.querySelector("#pages .chg-ins")`, 60000, "先换上普通 PDF");
  const early = await cdp.eval(`({ busy: document.getElementById("btn-marks").classList.contains("busy"), bar: !document.getElementById("progress").hidden, note: document.getElementById("mark-state").textContent, items: document.querySelectorAll("#change-list .item").length })`);
  check(early.busy && early.bar && early.note.includes("正在把修改排进正文") && early.items === 1, "修订稿没排好时，先显示新的 PDF、修改列表和进度", early);
  await cdp.shot("15-plain-first");
  const kept = await cdp.eval(both(`[data-id="C001"]`));
  check(kept[0] > 0 && kept[1] > 0, "重新编译后，跨页的批注仍然两页都标出", kept);
  await cdp.waitFor(`document.body.dataset.view !== "" && !document.getElementById("btn-marks").classList.contains("busy") && document.getElementById("progress").hidden`, 60000, "换上修订稿");
  check(true, "修订稿排好后自动换上，进度消失");
  await cdp.eval(`document.activeElement.blur()`);
  await cdp.key("j");
  await cdp.waitFor(`!document.getElementById("chg-pop").hidden && document.querySelector("#chg-pop .keep") && document.body.classList.contains("side-hidden")`, 3000, "在页面上取舍");
  check(true, "右侧收起时，J 跳到修改并在页面上给出保留和撤回");
  await sleep(500);
  const beside = await cdp.eval(`(() => { const p = document.getElementById("chg-pop").getBoundingClientRect(), m = document.querySelector("#pages .chg-line.active, #pages .chg-ins").getBoundingClientRect(); return [p.top + 19 - m.bottom, p.left - m.right].map(Math.round); })()`);
  check(Math.abs(beside[0]) < 30 && beside[1] > 0, "从别的页跳过来，修改的小窗也和改动的那一行同高", beside);
  await cdp.shot("16-change-on-page");
  const zoom0 = await cdp.text("#zoom-label");
  await cdp.key("c");
  await cdp.waitFor(`document.activeElement?.closest("#chg-pop") && document.activeElement.tagName === "TEXTAREA"`, 3000, "页面上的评论框");
  await cdp.send("Input.insertText", { text: "为什么改这里？" });
  await cdp.click("#chg-pop .chg-comments .primary");
  await cdp.waitFor(`document.querySelector("#chg-pop .thread")?.textContent.includes("为什么改这里")`, 8000, "评论留在小窗里");
  check(await cdp.eval(`!(${SIDE})`) && (await cdp.text("#zoom-label")) === zoom0, "评论一处修改时，就在页面上写，右侧不展开、页面不缩放");
  const asked = cli("comments", "list").comments.map((c) => c.id).sort().at(-1);
  spawnSync(PY, ["-B", "-m", "prooftex", "reply", asked, "原句不够明确。", "--agent", "Codex", "--project", PAPER], { cwd: REPO, env, encoding: "utf-8" });
  await cdp.waitFor(`document.querySelector("#chg-pop .thread")?.textContent.includes("原句不够明确")`, 12000, "回复出现在小窗里");
  check(await cdp.eval(`document.getElementById("toast").hidden || !document.getElementById("toast-text").textContent.includes("回复了")`), "AI 的回复直接出现在开着的小窗里，不再弹提示");
  await cdp.shot("16b-comment-on-page");
  {
    const note = `getComputedStyle(document.querySelector('.balloon[data-id="${asked}"]')).visibility`, open = await cdp.eval(note);
    await cdp.key("Escape");
    await cdp.waitFor(`document.getElementById("chg-pop").hidden`, 3000, "收起纸条");
    const shut = await cdp.eval(note);
    for (let i = 0; i < 4 && await cdp.eval(`document.getElementById("chg-pop").hidden`); i++) { await cdp.key("j"); await sleep(400); }
    await cdp.waitFor(`!document.getElementById("chg-pop").hidden && ${note} === "hidden"`, 4000, "再打开");
    check(open === "hidden" && shut === "visible", "评论写在打开的纸条里时，旁边不再重复一张便签；收起后便签回来", [open, shut]);
  }
  cli("author", "resolve", asked);

  step("提示不盖住便签；深色页面");
  cli("version", "commit", "-m", "改写第 1 句");
  spawnSync(PY, ["-B", "-m", "prooftex", "reply", "C001", "想先确认：要压缩到多少词？", "--agent", "Codex", "--project", PAPER], { cwd: REPO, env, encoding: "utf-8" });
  await cdp.waitFor(`!document.getElementById("toast").hidden && document.getElementById("toast-text").textContent.includes("Codex")`, 15000, "提示");
  const covers = await cdp.eval(`(() => { const t = document.getElementById("toast").getBoundingClientRect(); return { x: Math.round(t.left), hit: [...document.querySelectorAll(".balloon, .popover:not([hidden])")].some((n) => { const r = n.getBoundingClientRect(); return r.left < t.right && r.right > t.left && r.top < t.bottom && r.bottom > t.top; }), side: t.left <= 20 || innerWidth - t.right <= 72 }; })()`);
  check(covers.side && !covers.hit, "提示在角落，不盖住便签", covers);
  await cdp.click('[data-theme-set="dark"]');
  await cdp.click("#m-paper");
  check(await cdp.eval(`getComputedStyle(document.querySelector(".page canvas")).filter.includes("invert") && document.getElementById("m-paper").getAttribute("aria-checked") === "true"`), "深色外观下可以让论文页面也变暗");
  await cdp.eval(`document.querySelector('.page[data-page="1"]').scrollIntoView({ block: "end" })`);
  await sleep(600);
  await cdp.shot("17-dark-paper");
  await cdp.click('[data-theme-set="light"]');
  check(await cdp.eval(`getComputedStyle(document.querySelector(".page canvas")).filter === "none" && document.getElementById("m-paper").hidden`), "换回浅色后页面恢复原样");
  step("看某一版改了什么；恢复旧版本");
  await cdp.click("#btn-versions");
  await cdp.waitFor(`document.querySelectorAll("#ver-list li").length === 2`, 5000, "版本列表");
  await cdp.shot("18-version-actions");
  await cdp.eval(`[...document.querySelectorAll("#ver-list li:first-child .link")].find((b) => b.textContent === "这一版改了什么").click()`);
  await cdp.waitFor(`document.getElementById("btw-dialog").open && document.querySelectorAll("#btw-list li .diff").length === 1`, 8000, "两个版本之间的改动");
  check(await cdp.eval(`document.querySelector("#btw-list del")?.textContent.includes("shows") && document.querySelector("#btw-list ins")?.textContent.includes("clearly")`), "可以看任意两个旧版本之间改了什么");
  check(await cdp.eval(`[...document.querySelectorAll(".diff :is(ins, del)")].every((n) => !n.textContent.trim() || n.textContent === n.textContent.trim())`), "删除线和下划线只划到字，不带上旁边的空格");
  check(await cdp.eval(`(() => { const s = document.querySelector("#btw-list .btw-sec"); return s?.textContent.includes("Introduction") && !document.querySelector("#btw-list").textContent.includes(".tex"); })()`), "两个版本之间的改动也按论文的章节列，不写源码的行号", await cdp.text("#btw-list"));
  await cdp.shot("19-between");
  await cdp.click("#btw-close");
  const buildNow = Number(await cdp.eval(`document.body.dataset.build`));
  await cdp.click("#btn-versions");
  await cdp.eval(`[...document.querySelectorAll("#ver-list li:last-child .link")].find((b) => b.textContent === "恢复到这一版").click()`);
  await cdp.waitFor(`document.getElementById("ask").open`, 3000, "恢复前确认");
  await cdp.click("#ask-yes");
  await cdp.waitFor(`Number(document.body.dataset.build) > ${buildNow} && document.querySelectorAll("#ver-list .ver").length === 3`, 60000, "恢复并重新编译");
  check(fs.readFileSync(intro, "utf-8").includes("Observation 1 shows") && (await cdp.eval(`document.querySelector("#ver-list .ver-name").textContent`)).includes("恢复到“初始版本”"), "恢复旧版本：稿件变回去，并存为新版本，之后的版本还在");

  step("翻译选中的文字");
  const asked2 = [], batches = [];
  const mock = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      if (req.method === "GET") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: "toy-model" }, { id: "toy-mini" }] })); }
      const ps = [...JSON.parse(raw).messages[0].content.matchAll(/<p id="(\d+)" to="[^"]+">\n([\s\S]*?)\n<\/p>/g)];
      if (ps.length) { batches.push(ps.map((m) => m[2])); return setTimeout(() => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: ps.map((m) => `<p id="${m[1]}">译：${m[2].length < 80 ? m[2] : "试验重复进行时，测得的数值保持稳定，两次运行之间不需要调整其他设置。".repeat(Math.ceil(m[2].length / 110))}</p>`).join("\n") }, finish_reason: "stop" }] })); }, 300); }
      asked2.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      setTimeout(() => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: `第 ${asked2.length} 次译文：观察表明测量值保持稳定。` }, finish_reason: "stop" }] })); }, 700);
    });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  try {
    const phrase = "the measured value"; // 普通 PDF 和修订稿里都没有断行的几个字
    await cdp.waitFor(`document.body.dataset.view?.startsWith(document.body.dataset.build + "-")`, 60000, "恢复旧版本后的修订稿换上"); // 取好位置、正要拖选时换上，就选到旁边去了
    const picked = await cdp.find(phrase);
    await cdp.drag(picked.start, picked.end);
    await cdp.waitFor(`!document.getElementById("composer").hidden`, 5000, "批注框");
    await cdp.click("#composer-translate");
    await cdp.waitFor(`document.getElementById("tr-dialog").open`, 5000, "第一次用先选服务");
    check(asked2.length === 0 && await cdp.eval(`document.getElementById("tr-agent-id").value === ""`), "第一次点翻译先让作者选用什么翻译，不擅自发送");
    await cdp.shot("20-translate-agent");
    await cdp.click('[name="tr-via"][value="api"]');
    await cdp.eval(`(() => { const set = (id, v) => { const n = document.getElementById(id); n.value = v; n.dispatchEvent(new Event("change", { bubbles: true })); }; set("tr-provider", ""); set("tr-url", "http://127.0.0.1:${mock.address().port}/v1"); set("tr-key", "sk-smoke"); })()`);
    await cdp.waitFor(`[...document.getElementById("tr-model").options].some((o) => o.value === "toy-mini")`, 8000, "模型列表");
    check(await cdp.eval(`document.getElementById("tr-effort").disabled`), "填好密钥后自动列出模型；没选模型时不能选思考强度");
    await cdp.eval(`(() => { const set = (id, v) => { const n = document.getElementById(id); n.value = v; n.dispatchEvent(new Event("change", { bubbles: true })); }; set("tr-model", "toy-model"); set("tr-effort", "low"); })()`);
    await cdp.shot("20b-translate-api");
    await cdp.click('#tr-form button[type="submit"]');
    await cdp.waitFor(`document.querySelector("#composer-tr .spinner")`, 5000, "正在翻译");
    await cdp.waitFor(`document.querySelector(".tr-text")?.textContent.includes("第 1 次译文")`, 10000, "译文");
    check(asked2[0].auth === "Bearer sk-smoke" && asked2[0].body.messages[0].content.includes(phrase), "保存后接着翻译，只发送选中的文字", asked2[0].body.messages[0].content.slice(-80));
    await cdp.shot("21-translated");
    await cdp.click("#composer-translate");
    check(asked2.length === 1, "同一段文字不重复请求");
    await cdp.eval(`[...document.querySelectorAll(".tr-foot button")].find((b) => b.textContent === "重新翻译").click()`);
    await cdp.waitFor(`document.querySelector(".tr-text")?.textContent.includes("第 2 次译文")`, 10000, "重新翻译");
    check(!(await cdp.eval(`fetch("/api/translate/settings", { headers: { "X-ProofTeX-Token": document.querySelector('meta[name="prooftex-token"]').content } }).then((r) => r.text())`)).includes("sk-smoke"), "密钥不会传回界面");
    await cdp.click("#composer-cancel");
    check(await cdp.eval(`document.getElementById("composer").hidden && !document.querySelector(".tr-text")`), "关掉批注框，译文一起收起");
    check(asked2[0].body.model === "toy-model" && asked2[0].body.reasoning_effort === "low", "按选的模型和思考强度请求", JSON.stringify(asked2[0].body).slice(0, 120));

    step("翻译整段和全文");
    const part = await cdp.find("synthetic fixture");
    await cdp.drag(part.start, part.end);
    await cdp.waitFor(`!document.getElementById("composer").hidden && !document.getElementById("composer-translate-para").hidden`, 5000, "译整段按钮");
    await cdp.shot("21b-composer-buttons");
    const n0 = asked2.length;
    await cdp.click("#composer-translate-para");
    await cdp.waitFor(`document.querySelector(".tr-text")`, 10000, "整段译文");
    const sent = asked2[n0].body.messages[0].content.split("<passage>\n")[1];
    check(sent.length > 60 && sent.includes("synthetic fixture for ProofTeX"), "只选几个字，也能翻译整个段落", sent.slice(0, 200));
    await cdp.waitFor(`document.querySelector("#composer .tr-open")`, 15000, "整段译文存到译文页");
    await cdp.click("#composer .tr-open");
    await cdp.waitFor(`document.querySelector("#ft-list .ft-p.active > .ft-t")?.textContent.includes("次译文")`, 15000, "在译文页看");
    const placed = await cdp.eval(`(() => { const p = document.querySelector("#ft-list .ft-p.active"); return { own: p.querySelector(".ft-o").textContent.includes("synthetic fixture"), pick: document.querySelector("#ft-list .ft-pick")?.textContent || "" }; })()`);
    check(placed.own && placed.pick.includes(phrase) && placed.pick.includes("第 2 次译文"), "批注框里译的整段和零散几个字，都显示在右侧译文里", placed);
    await cdp.shot("21c-kept-translation");
    await cdp.click("#ft-list .ft-pick button");
    await cdp.waitFor(`!document.querySelector("#ft-list .ft-pick")`, 5000, "移除零散译文");
    const n1 = asked2.length;
    await cdp.click("#composer-translate-para");
    await sleep(500);
    check(asked2.length === n1 && await cdp.eval(`document.querySelector("#composer .tr-text")?.textContent.includes("次译文")`), "译过的不重复请求");
    await cdp.click("#composer-cancel");
    await cdp.eval(`(() => { document.getElementById("tab-translation").click(); if (document.body.classList.contains("side-hidden")) document.getElementById("btn-side").click(); })()`);
    await cdp.waitFor(`document.querySelectorAll("#ft-list .ft-p").length > 5`, 15000, "全文分段");
    check(batches.length === 0, "打开译文页不会自己发送");
    await cdp.shot("22-fulltext-before");
    const spot = await cdp.find(phrase);
    await cdp.clickAt((spot.start[0] + spot.end[0]) / 2, spot.start[1]);
    await cdp.waitFor(`document.querySelector(".ft-p.active .ft-s.on")?.textContent.includes("${phrase}") && document.querySelector(".tr-mark.one")`, 5000, "PDF 上点一句");
    check(await cdp.eval(`document.getElementById("composer").hidden`), "在 PDF 上点一句：右侧选中同一句，原文里标出来");
    const gap = await cdp.eval(`Math.abs(document.querySelector(".tr-mark.one").getBoundingClientRect().top + 8 - ${spot.start[1]})`);
    check(gap < 14, "标出的是点的那一句，不是旁边相似的句子", gap);
    await cdp.shot("22b-sentence");
    await cdp.eval(`[...document.querySelectorAll(".ft-act button")].find((b) => b.textContent === "译这一句").click()`);
    await cdp.waitFor(`document.querySelector(".ft-p.active .ft-t")?.textContent.startsWith("译：")`, 8000, "一句的译文");
    const said = await cdp.eval(`document.querySelector(".ft-s.on").textContent`);
    check(batches.length === 1 && batches[0].length === 1 && batches[0][0] === said, "只发送这一句", batches[0]?.[0]?.slice(0, 80));
    await cdp.shot("22c-sentence-done");
    const shown = Date.now();
    await cdp.click("#btn-tr");
    await cdp.waitFor(`document.querySelectorAll(".balloon.tnote").length === 2 && document.querySelector(".tr-spot.one") && document.querySelector(".tr-spot.para")`, 20000, "一句的译文便签");
    step(`便签出现用了 ${Date.now() - shown} 毫秒`);
    const tie = await cdp.eval(NOTE_TIES);
    check(tie.n === 2 && tie.bad.length === 0, "打开“译文”：只译了一句的连到这一句，批注框里译的整段连到那一段", tie);
    await cdp.shot("22c2-sentence-note");
    await cdp.click("#btn-tr");
    check(await cdp.waitFor(`!document.querySelector(".tnote, .tr-spot")`, 1500, "收起译文").catch(() => false), "关掉“译文”，页边的译文收起");
    await cdp.eval(`document.querySelector(".ft-s.on").click()`);
    await cdp.eval(`[...document.querySelectorAll(".ft-act button")].find((b) => b.textContent === "译整段").click()`);
    await cdp.waitFor(`[...document.querySelectorAll(".ft-act button")].some((b) => b.textContent === "重译整段")`, 8000, "一段的译文");
    check(batches.length === 2 && batches[1].length === 1 && batches[1][0].length > said.length, "再点一次回到整段，可以译整段");
    await cdp.shot("22d-paragraph-done");
    await cdp.click("#ft-both");
    await cdp.eval(`document.getElementById("ft-all").click()`);
    await cdp.waitFor(`document.getElementById("ask").open || document.querySelector("#ft-list .ft-t")`, 5000, "开始翻译");
    if (await cdp.eval(`document.getElementById("ask").open`)) await cdp.click("#ask-yes");
    await cdp.waitFor(`document.getElementById("ft-all").textContent === "全部重译" && !document.getElementById("ft-all").hidden`, 30000, "全文译完");
    const paras = await cdp.eval(`[...document.querySelectorAll("#ft-list .ft-p")].map((n) => n.querySelector(".ft-t")?.textContent || "")`);
    check(paras.every((t) => /^译：|次译文/.test(t)) && batches.length < paras.length, `全文 ${paras.length} 段分 ${batches.length} 批译完`, paras.filter((t) => !t).length);
    await cdp.eval(`document.querySelectorAll("#ft-list .ft-p")[${Math.floor(0.7 * 10)}].click()`);
    await cdp.waitFor(`document.querySelector(".tr-mark")`, 3000, "标出原文");
    await new Promise((r) => setTimeout(r, 700));
    await cdp.shot("23-fulltext");
    await cdp.click("#ft-only");
    const was = batches.length;
    const fitted = await cdp.text("#zoom-label");
    await cdp.click("#zoom-in");
    await cdp.waitFor(`document.getElementById("zoom-label").textContent !== "${fitted}"`, 5000, "放大");
    const zoomed = await cdp.text("#zoom-label");
    await sleep(500);
    const layer = await cdp.eval(`(() => { const p = document.querySelector(".page[data-rendered]"), t = p.querySelector(".textLayer"), a = p.getBoundingClientRect(), b = t.getBoundingClientRect(); return { off: Math.max(Math.abs(a.left - b.left), Math.abs(a.top - b.top), Math.abs(a.right - b.right), Math.abs(a.bottom - b.bottom)), page: p.style.getPropertyValue("--scale-factor"), text: getComputedStyle(t).getPropertyValue("--scale-factor") }; })()`);
    check(layer.off < 2 && layer.page !== layer.text, "放大后选字的一层仍和纸面重合，不重新排字", layer);
    await cdp.eval(`location.reload()`);
    await cdp.waitFor(`document.readyState === "complete" && Number(document.body.dataset.build) > 0 && document.querySelector(".page[data-rendered]")`, 30000, "重新打开");
    check(await cdp.text("#zoom-label") === zoomed, "重新打开后沿用上次的缩放比例", { fitted, zoomed });
    await cdp.click("#zoom-label");
    await cdp.waitFor(`localStorage.getItem("prooftex.zoom") === "null" && document.getElementById("zoom-label").textContent !== "${zoomed}"`, 5000, "回到适合宽度");
    await cdp.eval(`document.getElementById("tab-translation").click()`);
    await cdp.waitFor(`document.getElementById("ft-all").textContent === "全部重译" && !document.getElementById("ft-all").hidden`, 15000, "译文还在");
    check(batches.length === was, "重新打开后译文还在，不重复请求");
    await cdp.eval(`document.getElementById("tab-comments").click()`);

    step("页面上显示或隐藏批注、译文");
    await cdp.eval(`document.body.classList.contains("side-hidden") || document.getElementById("btn-side").click()`);
    await cdp.waitFor(`document.body.classList.contains("side-hidden")`, 3000, "收起右侧");
    await cdp.click("#btn-tr");
    await cdp.waitFor(`document.querySelectorAll(".balloon.tnote").length > 5`, 10000, "译文便签");
    await cdp.eval(`document.querySelector('.page[data-page="1"]').scrollIntoView({ block: "start" })`);
    await sleep(700);
    const ties = await cdp.eval(NOTE_TIES);
    check(ties.n > 5 && ties.bad.length === 0, "右侧收起时，每段译文在页边有一张便签，引线的起点在对应的段落上", ties);
    const starts = await cdp.eval(`[...document.querySelectorAll(".leader.tnote")].map((l) => Math.round(l.closest("svg").getBoundingClientRect().top + (${LEAD})(l)[0][1]))`);
    check(new Set(starts).size === starts.length, "特别长的一段分成几份时，每份连到自己的那几行", starts);
    const stack = await cdp.eval(`[...document.querySelectorAll(".margin")].every((m) => { const r = [...m.querySelectorAll(".balloon")].map((n) => n.getBoundingClientRect()).sort((a, b) => a.top - b.top); return r.every((x, i) => !i || x.top >= r[i - 1].bottom - 0.5); })`);
    check(stack, "译文和批注的便签互不重叠");
    await cdp.shot("24-margin-notes");
    const here = await cdp.find("makes no visible");
    await cdp.clickAt((here.start[0] + here.end[0]) / 2, here.start[1]);
    await cdp.waitFor(`document.querySelector(".balloon.tnote.active .ft-act") && document.querySelector(".tr-mark")`, 5000, "点原文选中便签");
    const open = await cdp.eval(`(() => { const n = document.querySelector(".balloon.tnote.active .b-body"); return n.scrollHeight <= n.clientHeight + 1 || n.clientHeight > innerHeight / 2; })()`);
    check(open && batches.length === was && await cdp.eval(`document.getElementById("composer").hidden && document.body.classList.contains("side-hidden")`), "点论文里的一段：展开它的译文，不弹批注框，也不重新请求");
    await cdp.shot("24b-note-active");
    await cdp.clickAt((here.start[0] + here.end[0]) / 2, here.start[1]);
    await cdp.waitFor(`!document.querySelector(".balloon.tnote.active")`, 3000, "再点收起");
    await cdp.eval(`document.querySelector("#pages .chg-bar").scrollIntoView({ block: "center" })`);
    await sleep(500);
    const fixed = await cdp.find("shows that the measured");
    await cdp.clickAt(fixed.start[0] + 8, fixed.start[1]);
    await cdp.waitFor(`document.querySelector(".balloon.tnote.active")`, 5000, "点改过的句子");
    check(await cdp.eval(`document.getElementById("chg-pop").hidden && !document.querySelector("#pages .chg-line.active")`), "开着译文时，点改过的句子先看译文，不弹修改");
    const bar = await cdp.eval(`(() => { const r = document.querySelector("#pages .chg-bar").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await cdp.clickAt(...bar);
    await cdp.waitFor(`!document.getElementById("chg-pop").hidden`, 5000, "点竖线看修改");
    await sleep(450); // 便签滑到新的位置
    check(await cdp.eval(`(() => { const p = document.getElementById("chg-pop").getBoundingClientRect(); return !document.querySelector(".balloon.tnote.active") && [...document.querySelectorAll(".margin .balloon")].every((n) => { const r = n.getBoundingClientRect(); return r.right <= p.left || r.left >= p.right || r.bottom <= p.top || r.top >= p.bottom; }); })()`), "看修改时，展开的译文收起，便签都给小窗让开");
    await cdp.shot("24e-bar-change");
    await cdp.key("Escape");
    await cdp.clickAt(fixed.start[0] + 8, fixed.start[1]);
    await sleep(300);
    if (await cdp.eval(`!!document.querySelector(".balloon.tnote.active")`)) await cdp.clickAt(fixed.start[0] + 8, fixed.start[1]);
    await sleep(300);
    const seen = `document.querySelectorAll("#pages .hl, .balloon:not(.tnote)").length`;
    const before = await cdp.eval(seen), listed = await cdp.eval(`document.querySelectorAll("#comment-list .item").length`);
    await cdp.click("#btn-notes");
    await cdp.waitFor(`${seen} === 0`, 1500, "收起批注").catch(() => {});
    check(before > 0 && await cdp.eval(seen) === 0 && await cdp.eval(`document.querySelectorAll("#comment-list .item").length`) === listed, "关掉“批注”：页面上不再显示，右侧列表还在", { before, listed });
    await cdp.eval(`location.reload()`);
    await cdp.waitFor(`document.readyState === "complete" && document.querySelectorAll(".balloon.tnote").length > 5`, 30000, "重新打开");
    check(await cdp.eval(seen) === 0 && batches.length === was, "两个开关的状态重新打开后还在");
    await cdp.shot("24c-only-translation");
    await cdp.click("#btn-notes");
    check(await cdp.eval(seen) === before, "再打开“批注”，页面上照原样显示", await cdp.eval(seen));
    const main = path.join(PAPER, "main.tex");
    fs.writeFileSync(main, fs.readFileSync(main, "utf-8").replace(/\\documentclass\[/, "\\documentclass[twocolumn,"));
    await cdp.waitFor(`document.querySelector(".margin.left .tnote") && document.querySelector(".margin:not(.left) .tnote")`, 60000, "双栏稿的译文便签");
    await sleep(1500);
    const two = await cdp.eval(NOTE_TIES);
    const sides = await cdp.eval(`[...document.querySelectorAll(".leader.tnote")].every((l) => { const p = (${LEAD})(l).map(([x]) => x), left = !!document.querySelector('.margin.left [data-id="' + l.dataset.id + '"]'); return left === p[2] < p[0]; })`);
    check(two.n > 2 && two.bad.length === 0 && sides, "双栏稿：左栏的译文放左页边，右栏的放右页边，引线都连到原文", { two, sides });
    await cdp.shot("24d-two-columns");
    fs.writeFileSync(path.join(PAPER, "sections", "intro.tex"), fs.readFileSync(path.join(PAPER, "sections", "intro.tex"), "utf-8").replace(/remaining error/g, "leftover error"));
    await cdp.eval(`document.querySelector('.page[data-page="2"]').scrollIntoView()`);
    await cdp.waitFor(`document.querySelectorAll("#pages .chg-bar").length > 4`, 60000, "双栏稿的修改竖线");
    await cdp.waitFor(`document.body.dataset.view !== "" && !document.getElementById("btn-marks").classList.contains("busy") && document.getElementById("change-count").textContent > 20`, 60000, "双栏稿的修订");
    await sleep(1500);
    await cdp.shot("24f-two-bars");
    const touch = await cdp.eval(`(() => { const ws = [...document.querySelectorAll(".textLayer span")].map((s) => s.getBoundingClientRect()).filter((r) => r.width > 3); return [...document.querySelectorAll("#pages .chg-bar")].map((b) => b.getBoundingClientRect()).flatMap((b) => [Math.min(99, ...ws.filter((r) => r.bottom > b.top + 2 && r.top < b.bottom - 2).map((r) => (r.right <= b.left + 1 ? b.left - r.right : r.left >= b.right - 1 ? r.left - b.right : -1)))].concat(ws.some((r) => r.right <= b.left + 1 && b.left - r.right < 20 && r.bottom > b.top + 2 && r.top < b.bottom - 2) ? "栏间" : [])).map((d) => (d === "栏间" ? d : Math.round(d * 10) / 10)); })()`);
    check(touch.includes("栏间") && touch.every((d) => d === "栏间" || d >= 3), "双栏稿：修改的竖线两边都不贴着字", touch);
    await cdp.click("#btn-tr");
  } finally { mock.close(); }
  noErrors();
}

/** 引线经过的点。 */
const LEAD = `(l) => l.getAttribute("d").match(/-?[\\d.]+,-?[\\d.]+/g).map((q) => q.split(",").map(Number))`;
/** 每张译文便签的引线起点，应落在它标出的原文边上。 */
const NOTE_TIES = `(() => {
  const bad = [], lines = [...document.querySelectorAll(".leader.tnote")];
  for (const l of lines) {
    const [x, y] = (${LEAD})(l)[0], s = l.closest("svg").getBoundingClientRect();
    const near = [...document.querySelectorAll('.tr-spot[data-id="' + l.dataset.id + '"]')].some((n) => { const r = n.getBoundingClientRect(); return Math.min(Math.abs(s.left + x - r.right), Math.abs(s.left + x - r.left)) < 10 && s.top + y > r.top && s.top + y < r.bottom + 4; });
    if (!near || !document.querySelector('.balloon[data-id="' + l.dataset.id + '"]')) bad.push(l.dataset.id);
  }
  return { n: lines.length, bad };
})()`;

let fatal = null;
try {
  await Promise.race([[part1, part2, part3, part4][PART - 1](), sleep(480000).then(() => { throw new Error("整体超时（480s）"); })]);
} catch (e) {
  fatal = String(e.stack || e);
  console.log(`ERROR ${fatal}`);
  const cdp = globalThis.cdpForDebug;
  if (cdp) {
    try {
      await cdp.shot(`99-error-${PART}`);
      const tex = await cdp.eval(`document.getElementById("build-log")?.textContent.slice(-1500) || ""`);
      if (tex) console.log("TeX 日志", tex);
      console.log("DOM", JSON.stringify(await cdp.eval(`({
        pages: document.querySelectorAll('.page').length,
        rendered: [...document.querySelectorAll('.page')].map((p) => p.dataset.rendered || ""),
        empty: document.getElementById('empty').hidden ? null : document.getElementById('empty').textContent,
        build: document.body.dataset.build, ai: document.getElementById('ai-text').textContent, toast: document.getElementById('toast-text').textContent,
        canvas: [...document.querySelectorAll('.page canvas')].map((c) => c.width + 'x' + c.height),
        viewer: (() => { const r = document.getElementById('viewer').getBoundingClientRect(); return [r.width, r.height]; })(),
      })`)));
    } catch (e2) { console.log("调试信息获取失败", String(e2)); }
  }
} finally {
  for (const p of procs.reverse()) { try { p.kill(); } catch { /* 已退出 */ } }
  await sleep(1500);
  try { fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch (e) { console.log(`临时文件夹没能删掉（下次运行时会清理）：${e.message}`); }
  const failed = checks.filter((c) => !c.ok).length;
  fs.writeFileSync(path.join(SHOTS, `result-${PART}.json`), JSON.stringify({ checks, pageErrors, fatal }, null, 2));
  console.log(`\n${checks.length - failed}/${checks.length} 通过${fatal ? "（中途出错）" : ""}`);
  process.exit(failed || fatal ? 1 : 0); // 不等待残留的计时器或连接
}
