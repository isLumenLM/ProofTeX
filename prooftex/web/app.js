// ProofTeX 界面：在排版后的 PDF 上写批注、看 AI 的回复、查看并取舍 AI 的修改。
// - 批注：选中文字即打开批注框；图表公式悬停时可批注整体；Alt+拖动框选区域；也可对整篇提要求。
// - 修改：与所选 git 版本对比，经 SyncTeX 定位到 PDF。每处可保留（不再提示）或撤回（恢复源码）。
// - AI：由作者在外部运行，通过命令行领取批注、改稿并交回（见 handoff.py）；状态显示在右侧顶部。
// 批注和论文内容一律作为数据处理：只用 textContent 写入页面，不拼接 HTML。
import * as pdfjsLib from "/static/vendor/pdfjs/pdf.min.mjs";
import { clientRectToPdf, dragRect, inRows, joinBars, mergeLineRects, pdfRectToCss, splitBlocks, stackNotes } from "/static/geometry.js";
import { CELL, changedIds, gist, legible, ownSentence, plainMath, plainTex, readableDiff, readablePair, scripts, share, wordDiff } from "/static/diff.js";
import { FORMULA, findSentence, groupLines, headFoot, linkLines, nearestBox, paragraphAt, raised, sentenceAt, twoColumns } from "/static/lines.js";
import { changesFor, handledIds, sameChange, sameHunks } from "/static/link.js";
import { destPoint, excerpt, linkAreas } from "/static/links.js";
import { mentions, rank, rankBelow, startOn } from "/static/place.js";
import { isOwn, mentionsOn, spoken, targets, whereTo } from "/static/refs.js";
import { blocks, oneLine } from "/static/say.js";
import * as find from "/static/find.js";
import { fitText } from "/static/fit.js";
import * as fulltext from "/static/fulltext.js";
import { inked } from "/static/tex.js";
import { plainly } from "/static/texerrors.js";
import { allMatches, byEnds, restOnPage, squash, tidy, withGaps } from "/static/text.js";
import { $, TOKEN, api, ask, calm, el, emblem, expose, fail, fill, fmtSeconds, fmtTime, hideToast, icon, px, request, setPaper, showStale, slide, store, toast, uid, undoLast, undoing, vanish } from "/static/util.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = "/static/vendor/pdfjs/pdf.worker.min.mjs";

const STATUS = { pending: "待处理", in_progress: "AI 处理中", awaiting_review: "AI 已改，等你确认", resolved: "已解决", needs_rework: "待处理" };
const KIND = { added: "新文件", deleted: "删除的文件" };
const HUNK_KINDS = [["number", "数字", "改了数值的地方"], ["cite", "引用", "改了文献或交叉引用的地方"], ["math", "公式", "改了公式的地方"], ["float", "图表", "图和表里的修改"],
  ["words", "措辞", "只改了文字，没有动数字、引用、公式和图表"], ["form", "标点格式", "只改了标点、大小写、格式或源码注释"]];
const OBJ = { figure: "图", table: "表", equation: "公式", algorithm: "算法" };
const asks = (c) => c.status === "pending" && c.replies.at(-1)?.actor === "agent";
const label = (c) => (asks(c) ? "AI 已回复" : STATUS[c.status] || c.status);

const ui = {
  scale: Math.min(4, Math.max(0.3, Number(store.get("zoom")) || 1.2)),
  fit: !Number(store.get("zoom")), // 随窗口适合宽度；手动缩放后关闭，下次打开沿用上次的比例
  margins: true, // 是否有地方画页边批注
  twoSides: false, // 双栏稿的译文：左栏的便签放在左边
  lost: [], // 没存上、等着回来的批注
  just: null, // 刚存好的那一条，还收得回来
  slip: null, // 放在页边的纸条（正在写的批注、正在看的修改）占着哪里，别的便签给它让开
  state: null,
  stateKey: "",
  projectRoot: undefined,
  doc: null,
  task: null,
  docKey: null,
  pagesKey: null, // 页面上已经换好的是哪份 PDF；docKey 先变，页面画好后才换
  view: null, // 正在显示的修订稿；null 为原 PDF
  viewCmp: null, // 修订稿对应的对比（cmpId）
  viewKeep: new Set(), // 排这份修订稿时已经保留的：上面没有它们的红绿字
  going: new Map(), // 刚撤回、还没重新编译好的：修改 id → 哪一次撤回 { edit }
  renumbered: false, // 刚换上新的对比结果，列表还没重画
  edits: 0, // 改过几次源码；编译开始时记下，编完就知道哪几次已经算进去了
  back: null, // 撤销了一次撤回：那处修改编译好后回到列表里，还选中它
  viewPos: null, // 修订稿上各处修改的位置
  rev: null, // 最近一次请求的修订稿 { key, promise, view, pos, error }
  revTimer: 0,
  loaded: null, // 正在显示的编译编号
  pages: [],
  observer: null,
  layoutSeq: 0,
  outline: [],
  progress: null,
  stamped: null, // 刚盖上“定”的那一节 { id, at }
  fresh: null, // 刚写好的批注 { id, at }：纸条慢慢落回台面
  inflight: 0, // 正在存的有几件：这时不拿后台的旧状态盖掉页面上已经改好的
  objects: [],
  base: null, // 选择的对比版本；null 表示默认（上一版）
  cmp: null, // { key, data }
  wantCmp: null,
  kept: new Set(), // 已确认保留的修改（按内容识别），只存在本浏览器
  draft: null,
  edit: null,
  drafts: new Map(), // 右侧正在写的回复和编辑：刷新列表时不丢
  editing: null,
  responding: null, // 正在写哪条审稿意见的回复
  placing: null, // 正在给哪条审稿意见找论文里的位置
  reviewOnly: false, // 批注列表只列审稿意见
  replyTo: null, // 正在回复批注里的哪一句 { cid, id }：id 为 0 是批注本身
  commenting: null, // 正在评论的修改（keyOf）
  only: { kind: null, section: null }, // 修改列表只看哪一类、哪一节
  pop: null, // 小窗里是哪处修改 { id, num }
  composing: false, // 输入法正在组字
  deferred: false, // 有新的编译结果，等作者写完再换
  active: null,
  left: null, // 刚才放下的那处在哪 { at, top }
  shelf: null, // 放弃了的批注怎么拿回来
  at: "list", // 选中的批注从哪里点开：note 页边便签，list 右侧列表
  down: null,
  drag: null,
  building: null, // { start, promise }
  autoTries: 0,
  autoBuilt: null,
  aiSeen: null, // 已处理过完成事件的那次 AI 运行
  versions: null, // 各版本改了几处 { head, changes }
  misses: 0,
  reqSeq: 0,
  appliedSeq: 0,
  gen: 0, // 刷新序号：较新的刷新开始后，旧刷新不再更新页面
};

// ---------- 通用 ----------
const git = () => ui.state?.git || null;
const comments = () => ui.state?.comments || [];
const openComments = () => comments().filter((c) => c.status !== "resolved");
const handled = (c) => c.status === "awaiting_review"; // AI 改好了，等作者确认
/** 批注针对的文字现在是什么样：被 AI 改写过的，按改写后的找。 */
const textNow = (a) => (a.note === "rewritten" ? printed(a.source_text || "") : a.selected_text) || "";
/** 一段源码排出来的文字。公式、引用和别的命令排成什么样不知道，用占位的记号代替。 */
const printed = (s) => plainTex(s.replace(/(?<!\\)\$(?:[^$\\]|\\.)*\$|\\\(.*?\\\)/g, FORMULA), false).replaceAll(CELL, " ").replace(/\\[A-Za-z]+\*?(?:\[[^\]]*\])*(?:\{[^{}]*\})?/g, FORMULA);
const hunks = () => ui.cmp?.data?.hunks || [];
const aiRunning = () => ui.state?.ai?.status === "running";
const keys = new WeakMap(); // 列表每次重画都要用到，算过的记下来
const keyOf = (h) => {
  if (keys.has(h)) return keys.get(h);
  let x = 5381;
  for (const ch of `${h.file}\0${h.old_text || ""}\0${h.new_text || ""}`) x = ((x * 33) ^ ch.codePointAt(0)) >>> 0;
  const key = `${x.toString(36)}.${(h.new_text || "").length}`;
  keys.set(h, key);
  return key;
};
const isKept = (h) => ui.kept.has(keyOf(h));
const isGoing = (h) => ui.going.has(h.id); // 刚撤回的：编译好之前它还在页面和列表上，先淡下来
const isOpen = (h) => !isKept(h) && !isGoing(h); // 还等作者定的
const pendingHunks = () => hunks().filter(isOpen);
const sectionOf = (h) => h.section ?? ":other"; // 不在正文里的文件（参考文献、宏包）归在一起
const matches = (h, { kind, section } = ui.only) => (!kind || h.kinds.includes(kind)) && (section === null || sectionOf(h) === section);
const filtered = () => !!ui.only.kind || ui.only.section !== null;
/** 列表里列出的修改；选中的那处总在。 */
const listedHunks = () => sortedHunks().filter((h) => h.id === ui.active || (matches(h) && !(store.get("hideKept", false) && isKept(h))));
const viewQuery = (view = ui.view) => (view ? `?view=${view}` : "");
/** 页面上的修订稿还是按别的版本对比的（刚换了对比版本，新的还没排好）。修改编号会重复，不能拿来用。 */
const cmpId = () => ui.cmp?.data && `${ui.cmp.data.build_id}:${ui.cmp.data.base.sha}`; // 只多了一次提交时，改动不变
const staleView = () => !!ui.viewPos && ui.viewCmp !== cmpId();
/** 一处修改在当前页面上的位置。 */
const posOf = (h) => (staleView() ? [] : ui.viewPos ? ui.viewPos[h.id] : h.pos) || [];
/** 已经处理了，但页面上还是红绿字：新的修订稿没排好之前，先把颜色褪掉。 */
const settled = (h) => !!ui.view && !staleView() && ((isKept(h) && !ui.viewKeep.has(h.id)) || isGoing(h));
/** 列表中显示和排序用：新修订稿排好之前，先按原 PDF 的位置。 */
const placeOf = (h) => (staleView() ? h.pos : posOf(h))?.[0];
const showMarks = () => store.get("marks", true);
const showNotes = () => store.get("notes", true);
/** 作者正在写东西：此时不更换页面。 */
const writing = () => !!(ui.draft && $("composer-body").value.trim()) || !$("editor").hidden;
/** 批注框开着、正按着鼠标选字或输入法正在组字：也先不换页，免得选区和批注框突然消失。 */
const hold = () => writing() || !!ui.draft || (!!ui.commenting && !$("chg-pop").hidden) || !!ui.down || !!ui.drag || ui.composing || shelved() || !!ui.lost.length;
/** 刚放弃的批注还能撤销：页面不动，撤销时才回得到原处。 */
const shelved = () => !!ui.shelf && undoing.run === ui.shelf && !$("toast").hidden;
const PLAIN_AFTER = 800; // 修订稿超过这么久（毫秒）还没排好，就先显示普通 PDF
const AT_ONCE = 300; // 刚打开稿件时，只等这么久：以前排好过的很快就能拿到，直接打开它，免得先画一遍普通的再换

/** 带记号的文字变成页面上的节点：上下标，表格各格之间的细线。 */
const rich = (text) => text.split(CELL).flatMap((t, i) => [...(i ? [el("i", { class: "cell" })] : []), ...scripts(t).map((x) => (x.at ? el(x.at, { text: x.text }) : x.text))]);

function diffNode(h) {
  const box = el("div", { class: "diff" }), { parts, cut } = ownSentence(readableDiff(...readablePair(h.old_text || "", h.new_text || "", { file: h.file, cut: h.cut?.[0] })), h.cut);
  while (parts.length && !parts[0].text.trim()) parts.shift(); // 首尾的空行不占地方
  while (parts.length && !parts.at(-1).text.trim()) parts.pop();
  const bare = (s) => (s || "").replace(/\s+/g, " ").trim();
  if (parts.every((x) => x.op === "eq") || bare(h.old_text) === bare(h.new_text)) return el("div", { class: "diff muted", text: "只改了空行或空格" });
  parts[0] = { ...parts[0], text: parts[0].text.replace(h.cut?.[0] || cut[0] ? /^\s+/ : /^\s*\n/, "") };
  parts.push({ ...parts.pop() });
  parts.at(-1).text = parts.at(-1).text.trimEnd();
  let glued = false; // 紧挨着前一个红字或绿字，中间没有空格
  for (const part of parts) {
    const [, lead, core, tail] = part.op === "eq" ? [] : part.text.match(/^(\s*)([\s\S]*?)(\s*)$/); // 划线只划到字，不带上词间的空格
    box.append(...(core ? [lead, el(part.op, { class: glued && !lead ? "glued" : null }, ...rich(core)), tail] : part.op === "eq" ? rich(part.text) : [el(part.op, {}, ...rich(part.text))]));
    glued = !!core && !tail;
  }
  if (cut[0]) box.prepend(el("i", { class: "dots", text: "…" }));
  if (cut[1]) box.append(el("i", { class: "dots", text: "…" })); // 和前面的词之间没有空格，不会单独折到下一行
  return box;
}

const place = (file, a, b) => `${file.split("/").pop()}${a ? ` 第 ${a}${b > a ? `–${b}` : ""} 行` : ""}`;
const where = (h) => place(h.file, ...(h.new_lines || []));

// ---------- 状态同步 ----------
let pressed = false;
document.addEventListener("pointerdown", () => { pressed = true; }, true);
for (const t of ["pointerup", "pointercancel", "dragend"]) window.addEventListener(t, () => { setTimeout(() => { pressed = false; }); }, true);
window.addEventListener("blur", () => { pressed = false; });

async function refresh(force = false) {
  const seq = ++ui.reqSeq;
  const view = viewQuery(), data = await api(`/api/state${view}`);
  if (view !== viewQuery()) return force ? refresh(true) : undefined; // 查询期间换了页面：里面的位置是旧页面上的
  if ((!force && pressed) || ui.inflight) return; // 正按着鼠标：此时重建按钮，这一下就点空了；下次轮询再更新
  if (seq < ui.appliedSeq) return; // 较早发出、较晚返回的状态（例如切换稿件前的）不能覆盖新的
  ui.appliedSeq = seq;
  const g = data.git || {};
  const key = JSON.stringify([data.project, data.shown_build, data.last_build, data.comments, data.ai, data.sources_changed,
    g.head, g.dirty, g.enabled, g.default_base]);
  if (!force && key === ui.stateKey) return; // 状态没变：不打断正在进行的刷新
  ui.stateKey = key;
  const gen = ++ui.gen;
  try {
    await apply(data, gen);
  } catch (e) {
    if (gen !== ui.gen) return; // 期间又开始了新的刷新：旧请求的失败可以忽略
    const root = ui.projectRoot;
    const now = await api("/api/state").catch(() => null);
    if (now && (now.project?.root || null) !== root) return; // 期间切换了稿件（例如刚导入 zip）
    throw e;
  }
}

async function apply(data, gen) {
  const g = data.git || {};
  const opened = (data.project?.root || null) !== ui.projectRoot;
  if (opened) resetForProject(data.project);
  if (ui.state?.git?.head && g.head !== ui.state.git.head) ui.base = null; // 出现新版本：回到默认对比（这一版改了什么）
  const before = ui.state?.comments;
  if (!opened) data.comments = share(before, data.comments);
  ui.state = data;
  if (opened) { firstSide(); renderLists(); } // 批注先列出来，修改等对比算完再补上
  noticeReplies(opened ? null : before); // 换了稿件时编号会重复，不能拿来比
  autoBuild(data);
  renderToolbar();
  renderAi();
  await syncView();
  if (gen !== ui.gen) return;
  renderLists();
  aiFinished();
  if (!leftHidden()) loadProgress().catch(() => {}); // 开着的时候，批注和编译一变就跟着更新
}

/** 稿件在别处被修改（其他编辑器、外部 AI 的提交）后自动编译。 */
function autoBuild(data) {
  if (!data.project || data.ai?.status === "running" || ui.building) return;
  if (!data.sources_changed) ui.autoTries = 0;
  const stale = data.git?.build_stale && ui.autoBuilt !== data.git.head;
  const changed = data.sources_changed && store.get("autoBuild", true) && ui.autoTries < 2; // 编译本身会改写源文件的稿件：试两次就停，避免循环
  if (!stale && !changed) return;
  if (stale) ui.autoBuilt = data.git.head;
  if (changed) ui.autoTries++;
  build();
}

async function syncView() {
  const { project, shown_build: b, last_build: last } = ui.state;
  if (!project) return showWelcome();
  $("welcome").hidden = true;
  document.querySelector("main").hidden = false;
  if (!b) {
    if (ui.building || (last?.status === "running" && Date.now() / 1000 - last.started_at < 600)) showEmpty("正在编译", "第一次编译通常要多等一会儿。", null, true);
    else if (last?.status === "failed") showEmpty("还没有可以显示的 PDF", "先解决上面的编译问题，或到“稿件设置”确认主文件和编译引擎。", ["打开稿件设置", () => openSettings()]);
    else showEmpty("还没有编译过", "编译后，论文会显示在这里。", ["编译", () => build()]);
    return;
  }
  if (ui.loaded && ui.loaded !== b.id && (hold() || ui.building?.redo)) { ui.deferred = true; return; } // 写完再换页面，避免打断；编译途中又撤回了别的，这一版已经过时，等下一版
  $("empty").hidden = true;
  if (!ui.docKey) showEmpty("正在打开", "", null, true);
  const root = ui.projectRoot;
  const compared = ensureCompare();
  if (!ui.docKey) {
    const made = await Promise.race([compared.then(() => ensureMarkup(b.id)), new Promise((r) => setTimeout(r, AT_ONCE, null))]);
    if (root !== ui.projectRoot || b.id !== ui.state.shown_build?.id) return;
    await loadPdf(b.id, made?.view ? made : null);
  }
  await compared;
  if (root !== ui.projectRoot || b.id !== ui.state.shown_build?.id) return; // 等待期间切换了稿件或有了新编译，由新的刷新接手
  if (ui.docKey?.startsWith(`${b.id}:`)) renderOverlays([]);
  renderLists();
  const wanted = ensureMarkup(b.id), mine = ui.rev;
  const old = () => !ui.docKey?.startsWith(`${b.id}:`) || staleView();
  const slow = !!mine?.busy && await Promise.race([wanted.then(() => false), new Promise((r) => setTimeout(r, PLAIN_AFTER, true))]);
  if (slow) { // 长论文的修订稿要排好几秒：先换上普通 PDF，并在上面标出位置
    if (ui.rev === mine && root === ui.projectRoot && b.id === ui.state.shown_build?.id && old() && !hold()) {
      await loadPdf(b.id);
      renderLists();
      renderOverlays();
      aiFinished();
    }
  }
  const rest = showRevision(b, root, wanted);
  if (slow) rest.catch((e) => { if (ui.rev === mine) fail(e); }); // 不等它，否则这几秒里保存批注、回复都会被挡住
  else await rest;
}

/** 修订稿排好后换上。 */
async function showRevision(b, root, wanted) {
  const rev = await wanted;
  if (rev === null || root !== ui.projectRoot || b.id !== ui.state.shown_build?.id) return;
  if (ui.docKey !== `${b.id}:${rev.view || ""}`) {
    if (hold()) { ui.deferred = true; return; }
    await loadPdf(b.id, rev);
    renderLists(); // 位置换成了这份修订稿上的
  }
  renderOverlays([]);
}

/** 取得把修改排进正文的修订稿。返回 { view, pos }，view 为 null 表示显示原 PDF；返回 null 表示期间又有了新的请求。 */
async function ensureMarkup(build) {
  const cmp = ui.cmp?.data;
  if (!showMarks() || cmp?.build_id !== build || hunks().every(isKept)) { ui.rev = null; renderMarkState(); return { view: null, pos: null }; }
  const keep = hunks().filter(isKept).map((h) => h.id), key = `${ui.cmp.key}|${keep.join()}`;
  if (ui.rev?.key !== key) {
    const rev = { key, keep, cmp: cmpId(), view: null, pos: null, error: null, busy: true, start: Date.now() };
    rev.promise = api("/api/markup", { build, base: cmp.base.sha, keep })
      .then((r) => { if (r.view) Object.assign(rev, { view: r.view, pos: r.pos }); }, (e) => { rev.error = e.message; })
      .finally(() => {
        rev.busy = false;
        const s = (Date.now() - rev.start) / 1000;
        if (rev.view && s > 1) store.set(`revSeconds:${ui.projectRoot}`, s); // 下次据此估计进度
      });
    ui.rev = rev;
  }
  const rev = ui.rev;
  renderMarkState();
  await rev.promise;
  if (ui.rev !== rev) return null;
  renderMarkState();
  return rev;
}

/** 顶栏“批注”“译文”两个开关的状态。 */
function renderShow() {
  $("btn-notes").setAttribute("aria-pressed", String(showNotes()));
  $("btn-tr").setAttribute("aria-pressed", String(fulltext.notesOn()));
}

function renderMarkState() {
  $("btn-marks").classList.toggle("busy", !!ui.rev?.busy);
  tick();
  $("btn-marks").setAttribute("aria-pressed", showMarks());
  $("btn-marks").hidden = !hunks().length;
  renderShow();
  $("m-download-rev").hidden = !ui.rev?.view;
  $("mark-state").hidden = !ui.rev?.busy && !ui.rev?.error;
  if (!ui.rev?.busy) $("mark-state").textContent = ui.rev?.error ? `${ui.rev.error.startsWith("没有找到") ? `${ui.rev.error}。` : "这一版没能把修改排进正文，"}已改为在页面上标出位置。` : "";
  $("mark-state").title = ui.rev?.error || "";
  $("btn-marks").title = ui.rev?.busy ? "正在把修改排进正文，排好后自动换上" : ui.rev?.error ? $("mark-state").textContent : "在正文中显示或隐藏修订：删除的文字带删除线，新增的文字带下划线";
}

/** 保留或取消保留后，停下来一会儿再更新修订稿，连续操作时不反复换页。 */
function markupSoon() {
  clearTimeout(ui.revTimer);
  ui.revTimer = setTimeout(() => syncView().catch(fail), 900);
}

/** 作者写完（或放弃）后，换上期间得到的新结果。 */
function catchUp() {
  if (!ui.deferred || hold()) return;
  ui.deferred = false;
  refresh(true).catch(fail);
}

function showEmpty(title, text = "", action = null, busy = false) {
  putAway();
  $("pages").replaceChildren();
  ui.pages = [];
  ui.docKey = null;
  ui.loaded = null;
  document.body.dataset.build = "";
  $("empty").hidden = false;
  $("empty").classList.toggle("busy", busy);
  $("empty").replaceChildren(...[busy ? el("div", { class: "spinner" }) : null, el("strong", { text: title }), text ? el("span", { text }) : null,
    action ? el("button", { type: "button", text: action[0], onclick: action[1] }) : null].filter(Boolean));
}

function setBar(id, on) { $(id).hidden = !on; }

function renderToolbar() {
  const { shown_build: shown, last_build: last, project } = ui.state;
  const g = git();
  document.body.classList.toggle("no-project", !project);
  const failed = last?.status === "failed" && !ui.building;
  setBar("build-warning", failed);
  if (failed) {
    const e = last.errors?.[0];
    $("build-warning-text").textContent = `编译失败${e ? `：${e.file ? `${e.file} 第 ${e.line} 行，` : ""}${plainly(e.message, e.near) || e.message.replace(/[.\s]+$/, "")}` : "，没认出是什么原因，可以看编译日志"}。${shown ? "下面仍是上一次成功的结果。" : ""}`;
    $("build-warning-text").title = e?.message || "";
    $("build-log").textContent = last.log_tail || "";
    $("build-fix").hidden = !e?.file || aiRunning() || !/^(?![A-Za-z]:|[\\/]|\.\.).+\.(tex|bib|sty|cls|tikz)$/i.test(e.file);
  }
  const undef = (!failed && last?.undefined) || [];
  setBar("undef-warning", undef.length);
  $("undef-warning").replaceChildren(...(undef.length ? [`PDF 中有 ${undef.length} 处引用显示为问号，找不到对应的条目：`, ...undef.slice(0, 8).flatMap((u, i) => [i ? "、" : "",
    el("button", { type: "button", class: "link", text: `${u.kind === "citation" ? "文献" : "标签"} ${u.key}`, title: "看它用在哪里", onclick: () => showGap(u).catch(fail) })]), undef.length > 8 ? " 等" : ""] : []));
  const running = aiRunning();
  $("m-download").disabled = !shown;
  const on = !!(g?.enabled && g.commits?.length);
  $("ver-box").hidden = !on;
  $("btn-git-init").hidden = !!g?.enabled;
  if (!on) return;
  const base = g.commits.find((c) => c.sha === baseSha());
  $("ver-label").textContent = base ? base.subject : "选择版本";
  $("btn-versions").title = base ? `PDF 上标出的是现在的内容和“${base.subject}”（${fmtTime(base.time)}）的不同。点击换一个版本` : "";
  renderVersions();
  const d = g.dirty?.length || 0;
  $("btn-commit").disabled = !d || running;
  $("btn-commit").title = d ? `把 ${d} 个文件的改动保存为新版本（git 提交）` : "稿件没有新的改动";
}

/** 找不到条目的引用用在哪里。 */
async function showGap({ kind, key }) {
  const seek = () => (ui.progress?.sections || []).flatMap((s) => s.gaps).find((x) => x.page && x.kind === kind && x.text.includes(` ${key} `));
  let g = seek();
  for (let i = 0; !g && i < 10; i++) { // 刚编译好，新的 PDF 可能还在换上
    await loadProgress();
    if (!(g = seek())) await new Promise((r) => setTimeout(r, 300));
  }
  if (!g) return toast(`没有找到用到 ${key} 的地方`);
  goTo(g.page, g.y || 0, 1 / 3, true);
  flash(g.page, g.y || 0);
}

// ---------- 对比 ----------
/** 正在对比的版本。 */
function baseSha() {
  const g = git();
  return ui.base && g.commits.some((c) => c.sha === ui.base) ? ui.base : g.default_base;
}

/** 版本列表：每一版的时间、改了几处、处理了哪些批注。 */
function renderVersions() {
  const g = git(), at = baseSha(), list = $("ver-list"), bodies = new Map(comments().map((c) => [c.id, oneLine(c.body, true)]));
  const changes = ui.versions?.head === g.head ? ui.versions.changes : {};
  const rows = g.commits.map((c, i) => {
    const said = [...handledIds([c])].filter((id) => bodies.has(id)), n = changes[c.sha];
    return { c, said, facts: [i === 0 && !c.root ? "最新" : "", fmtTime(c.time), c.root ? i ? "最早的一版" : "" : n ? `改了 ${n} 处` : "", said.length ? `处理 ${said.length} 条批注` : ""].filter(Boolean).join("，") };
  });
  const key = JSON.stringify([at, aiRunning(), rows.map((r) => [r.c.sha, r.facts, r.said.map((id) => bodies.get(id))])]);
  if (list.dataset.key === key) return; // 只在变化时重建，不打断正在看的列表
  list.dataset.key = key;
  const focused = list.contains(document.activeElement) && document.activeElement.dataset.sha, ring = !!focused && document.activeElement.matches(":focus-visible");
  list.replaceChildren(...rows.map(({ c, said, facts }) => el("li", {},
    el("button", { type: "button", class: "ver", "data-sha": c.sha, "aria-current": String(c.sha === at), title: c.body || c.subject, onclick: () => pickVersion(c.sha) },
      el("span", { class: "ver-name", text: c.subject }), el("span", { class: "where", text: facts }),
      ...said.slice(0, 3).map((id) => el("span", { class: "ver-said" }, ...rich(bodies.get(id)))),
      said.length > 3 ? el("span", { class: "where", text: `还有 ${said.length - 3} 条` }) : null),
    el("div", { class: "ver-acts" },
      c.root ? null : el("button", { type: "button", class: "link", text: "这一版改了什么", onclick: () => openBetween(c.sha) }),
      c.sha === g.head ? null : el("button", { type: "button", class: "link", text: "恢复到这一版", disabled: aiRunning(), onclick: () => restoreVersion(c) })))));
  if (focused) list.querySelector(`[data-sha="${focused}"]`)?.focus({ focusVisible: ring });
}

async function restoreVersion(c) {
  toggleVersions(false);
  const dirty = git().dirty?.length, extra = (git().extra || []).length;
  if (!(await ask(`恢复到“${c.subject}”？`, `稿件会变回 ${fmtTime(c.time)} 时的内容，并存为一个新版本。之后的版本都保留，随时能再恢复回来。${dirty ? "\n还没保存的改动会先存成一个版本。" : ""}${extra ? "\n稿件文件夹以外的共用文件不会改动。" : ""}`, "恢复"))) return;
  try {
    const { result } = await api("/api/versions/restore", { sha: c.sha });
    ui.base = null;
    undoing.past = undoing.past.filter((x) => !x.source); // 已存成版本，要反悔就再恢复
    toast(result.shared.length ? `已恢复。共用文件 ${result.shared.join("、")} 和那一版不同，没有改动` : "已恢复，并存为新版本");
    await build();
  } catch (e) { fail(e); }
}

/** 任意两个版本之间改了什么：只看文字，不影响页面上的对比。 */
async function openBetween(head) {
  toggleVersions(false);
  const all = git().commits, i = all.findIndex((c) => c.sha === head);
  for (const [id, sha] of [["btw-base", all[Math.min(i + 1, all.length - 1)].sha], ["btw-head", head]]) {
    $(id).replaceChildren(...all.map((c) => el("option", { value: c.sha, text: `${c.subject.slice(0, 50)}（${fmtTime(c.time)}）` })));
    $(id).value = sha;
  }
  $("btw-dialog").showModal();
  await showBetween();
}

async function showBetween() {
  const [base, head] = [$("btw-base").value, $("btw-head").value], list = $("btw-list"), all = git().commits;
  list.replaceChildren(el("li", { class: "where", text: "正在比较" }));
  try {
    const d = await api(`/api/versions/between?base=${base}&head=${head}`);
    if ($("btw-base").value !== base || $("btw-head").value !== head) return; // 又换了版本
    const [a, b] = [all.findIndex((c) => c.sha === head), all.findIndex((c) => c.sha === base)];
    const bodies = new Map(comments().map((c) => [c.id, oneLine(c.body, true)])), said = a < b ? [...handledIds(all.slice(a, b))].filter((id) => bodies.has(id)) : [];
    $("btw-note").replaceChildren(...rich([a > b ? "前一个版本比后一个新，下面是倒回去的改动。" : "", d.hunks.length ? `共 ${d.hunks.length} 处改动。` : "", said.length ? `处理的批注：${said.map((id) => bodies.get(id)).join("；")}` : ""].filter(Boolean).join("")));
    list.replaceChildren(...betweenRows(d.hunks));
    if (!d.hunks.length) list.replaceChildren(el("li", { class: "where", text: "这两个版本的文字一样。" }));
  } catch (e) { list.replaceChildren(el("li", { class: "error", text: e.message })); }
}

/** 和修改列表一样，照论文的次序按章节列。后台还是旧版本时不知道在哪一节，照旧写文件和行号。 */
function betweenRows(hs) {
  const known = hs.every((h) => h.section !== undefined), of = (h) => { // 论文里的次序；这一节现在已经没有了的放后面，参考文献等最后
    const i = ui.outline.findIndex((o) => o.title === h.section);
    return sectionOf(h) === ":other" ? Infinity : !h.section ? -1 : i < 0 ? 1e5 : i;
  };
  let sec = null;
  return (known ? [...hs].sort((a, b) => (of(a) === of(b) ? 0 : of(a) - of(b))) : hs).flatMap((h) => {
    const s = known ? sectionOf(h) : null, o = ui.outline.find((x) => x.title === s), head = known && s !== sec;
    sec = s;
    return [head ? el("li", { class: "btw-sec" }, o?.no ? el("span", { text: o.no }) : null, el("span", { text: sectionName(s) })) : null,
      el("li", { title: where(h) }, known && !KIND[h.kind] ? null : el("div", { class: "where", text: [KIND[h.kind], where(h)].filter(Boolean).join("，") }), diffNode(h))].filter(Boolean);
  });
}

async function pickVersion(sha) {
  toggleVersions(false);
  $("btn-versions").focus({ focusVisible: false });
  ui.base = sha;
  hideChangePop();
  renderToolbar();
  try { await syncView(); renderLists(); } catch (e) { fail(e); }
}

function toggleVersions(on = $("ver-menu").hidden) {
  const menu = $("ver-menu"), head = git()?.head;
  unfold(menu, $("btn-versions"), on);
  if (!on) return;
  const b = $("btn-versions").getBoundingClientRect();
  menu.style.right = `${Math.max(8, Math.min(window.innerWidth - b.right, window.innerWidth - menu.offsetWidth - 8))}px`;
  const now = menu.querySelector('[aria-current="true"]');
  now?.focus({ focusVisible: false });
  now?.scrollIntoView({ block: "nearest" });
  if (ui.versions?.head === head) return;
  const root = ui.projectRoot;
  api("/api/versions/changes").then(({ changes }) => {
    if (root !== ui.projectRoot || git()?.head !== head) return;
    ui.versions = { head, changes };
    renderVersions();
  }, () => {}); // 数不出来时只是不写“改了几处”
}

async function ensureCompare() {
  const g = git(), b = ui.state?.shown_build;
  if (!g?.enabled || !g.commits?.length || !b) { useCompare(null); return; }
  const base = baseSha();
  const key = `${b.id}:${base}:${g.head}`;
  if (ui.cmp?.key === key) return;
  ui.wantCmp = key;
  let cmp;
  try {
    const { compare } = await api(`/api/compare/${b.id}?base=${encodeURIComponent(base)}`);
    cmp = { key, data: compare };
  } catch (e) {
    cmp = { key, data: null, error: e.message };
  }
  if (ui.wantCmp === key) useCompare(cmp); // 较早发出、较晚返回的对比结果不能覆盖新的
  else await waitCompare();
}

/** 换上新的对比结果。每次编译后修改都重新编号，按编号记着的（选中的、正在撤回的）要按内容跟到新的那处。 */
function useCompare(cmp) {
  const old = hunks(), now = cmp?.data?.hunks || [], to = sameHunks(old, now, isGoing), was = old.find((h) => h.id === ui.active);
  if (was && !to.has(was)) letGo(); // 它已经不在了：放下，记住在哪，按 J 从那里接着走
  ui.going = new Map(old.filter((h) => isGoing(h) && to.has(h)).map((h) => [to.get(h).id, ui.going.get(h.id)]));
  const again = [...to].filter(([h, x]) => isKept(h) && keyOf(h) !== keyOf(x) && sameChange(h, x));
  for (const [, x] of again) ui.kept.add(keyOf(x)); // 已经保留的，不因为旁边那处撤回了就再问一遍
  if (again.length) saveKept();
  if (ui.pop) ui.pop.id = to.get(old.find((h) => h.id === ui.pop.id))?.id;
  ui.cmp = cmp;
  const ids = new Map([...to].map(([h, x]) => [h.id, x.id]));
  for (const li of $("change-list").querySelectorAll(".item")) li.dataset.id = ids.get(li.dataset.id) || ""; // 卡片换上新编号：重画时各自从原来的地方挪过去
  if (was && ui.active) ui.active = to.get(was).id;
  ui.renumbered = true;
  if (ui.active) ui.back = null; // 已经去看别处了
  const back = ui.back && sameHunks([ui.back], now).get(ui.back);
  if (back) { ui.active = back.id; ui.back = null; }
}

/** 另一次刷新正在取最新的对比结果：等它完成。 */
async function waitCompare() {
  for (let i = 0; i < 200 && ui.cmp?.key !== ui.wantCmp; i++) await new Promise((r) => setTimeout(r, 50));
}

// ---------- PDF ----------
/** 解析 PDF 的后台线程：页面一打开就启动，换稿件、换修订稿时接着用。 */
let engine = null;
function pdfEngine() {
  if (!engine || engine.destroyed) (engine = new pdfjsLib.PDFWorker()).promise.catch(() => {});
  return engine;
}
pdfEngine();
const pdfTask = (data) => pdfjsLib.getDocument({
  data, worker: pdfEngine(), isEvalSupported: false, enableXfa: false,
  cMapUrl: "/static/vendor/pdfjs/cmaps/", cMapPacked: true,
  standardFontDataUrl: "/static/vendor/pdfjs/standard_fonts/", wasmUrl: "/static/vendor/pdfjs/wasm/",
});

async function loadPdf(buildId, rev = null) {
  const root = ui.projectRoot;
  const view = rev?.view || null;
  const [data, st] = await Promise.all([api(`/api/pdf/${buildId}${viewQuery(view)}`), view === ui.view ? null : api(`/api/state${viewQuery(view)}`)]);
  const task = pdfTask(data);
  const doc = await task.promise;
  if (root !== ui.projectRoot) { task.destroy(); return; }
  if (ui.docKey && hold()) { task.destroy(); ui.deferred = true; return; } // 下载期间作者开始选字或写批注
  const old = ui.task, mine = ui.loadSeq = (ui.loadSeq || 0) + 1;
  const next = { doc, key: `${buildId}:${view || ""}`, stop: () => root !== ui.projectRoot || mine !== ui.loadSeq, enter: () => {
    Object.assign(ui, { task, doc, objects: [], docKey: next.key, loaded: buildId, view, viewPos: view ? rev.pos : null, viewCmp: view ? rev.cmp : null, viewKeep: new Set(rev?.keep) });
    if (st && ui.state && !ui.inflight) ui.state.comments = share(ui.state.comments, st.comments); // 批注换算到这份 PDF 上的位置
    loadExtras(buildId, view).catch(() => {}); // 图表位置和目录稍后补上，不耽误先看到论文
    closeComposer();
  } };
  const done = await layoutPages(next);
  if (done === "held") ui.deferred = true; // 排页面时作者开始选字：旧页面留着，写完再换
  if (done !== true || next.stop()) { if (ui.task !== task) task.destroy(); return; }
  $("empty").hidden = true;
  document.body.dataset.build = buildId;
  document.body.dataset.view = view || "";
  if (old && old !== task) old.destroy();
  if (!$("find-bar").hidden) runSearch(false).catch(fail);
}

async function loadExtras(buildId, view) {
  const [{ objects }, { outline }] = await Promise.all([api(`/api/objects/${buildId}${viewQuery(view)}`), api(`/api/outline/${buildId}${viewQuery(view)}`)]);
  if (ui.docKey !== `${buildId}:${view || ""}`) return;
  Object.assign(ui, { objects, outline });
  renderLists(); // 知道了有哪些章节，列表照着分开
  bindSoon();
  ui.secAt = ui.secPin = null;
  showSection();
  renderOutline();
  await loadProgress();
}

const dpr = () => window.devicePixelRatio || 1;
const clampScale = (s) => Math.min(4, Math.max(0.3, s));
/** 让页面的宽度正好是整数个像素：画布不用再缩放，字才清楚。 */
const crisp = (s, [w]) => Math.round(s * w * dpr()) / (w * dpr());

const BLANK = 0.14; // 论文左边的白边大约占页宽多少：放大时可以先把它让出去
/** 按现在的窗口决定：页边放不放便签、放多宽，随窗口适合宽度时用多大的比例。便签要换到另一边时返回 true。 */
function fit(size) {
  const was = `${ui.margins}${ui.twoSides}`;
  const width = $("viewer").clientWidth, pages = $("pages");
  const roomy = fulltext.notesOn() && width >= 1000; // 译文字多，页边放宽些
  ui.twoSides = ui.twoColumn && width >= 1300; // 双栏稿：左栏的便签放左边，引线不穿过右栏
  const least = roomy && !ui.twoSides ? 320 : 240;
  ui.margins = width >= 760 && (ui.fit || width - 32 - ui.scale * size[0] * (1 - BLANK) >= least + 26); // 手动放大到页边放不下整张便签时，不画连到窗口外面去的引线
  const side = ui.margins ? least + 26 : 0; // 始终给页边批注留位置，写第一条批注时页面不跳动
  if (ui.fit) {
    const even = (width - 44 - 2 * side) / size[0], most = ui.twoSides ? even : (width - 44 - side) / size[0];
    ui.scale = Math.min(1.6, Math.max(0.4, even, Math.min(most, 1.25))); // 两边对称放得下就让论文居中；会小到看不清时，先保证字够大
  }
  ui.scale = crisp(ui.scale, size);
  const spare = Math.floor((width - 44 - ui.scale * size[0]) / 2) - 26;
  pages.style.setProperty("--note-w", `${Math.max(least, Math.min(least + 100, spare))}px`);
  pages.classList.toggle("no-margins", !ui.margins);
  pages.classList.toggle("two-sides", ui.twoSides);
  return was !== `${ui.margins}${ui.twoSides}`;
}

/** 视口中某一高度处是第几页的什么位置（PDF 坐标）；重新排布后回到同一处。 */
function viewPos(dy = 0) {
  const y = $("viewer").getBoundingClientRect().top + dy;
  const info = ui.pages.find((p) => p.el.getBoundingClientRect().bottom > y) || ui.pages.at(-1);
  return info ? { num: info.num, y: (y - info.el.getBoundingClientRect().top) / info.scale, dy } : null;
}

function restorePos(at) {
  const info = at && (ui.pages.find((p) => p.num === at.num) || ui.pages.at(-1));
  if (info) $("viewer").scrollTop += info.el.getBoundingClientRect().top + at.y * info.scale - $("viewer").getBoundingClientRect().top - at.dy;
}

/** 一页的元素。画布、文字层和标记都在 sheet 里，缩放时整张拉伸；便签在它外面，字的大小不变。 */
function newPage(num, page) {
  const { width, height } = page.getViewport({ scale: 1 });
  const canvas = el("canvas"), text = el("div", { class: "textLayer" }), overlay = el("div", { class: "overlay" });
  const sheet = el("div", { class: "sheet" }, canvas, text, overlay), div = el("div", { class: "page", "data-page": num }, sheet);
  const left = el("div", { class: "margin left" }), margin = el("div", { class: "margin" }), leaders = document.createElementNS(SVGNS, "svg");
  leaders.classList.add("leaders");
  return { num, page, size: [width, height], el: div, sheet, canvas, text, overlay, left, margin, leaders, row: el("div", { class: "page-row" }, left, div, margin, leaders),
    scale: 1, base: 0, paintedAt: 0, painting: null, rendered: false, textReady: false, notes: [] };
}

/** 按现在的比例定这一页的大小。live：手还没停，画好的整张先拉伸着用；停下来才换成新的尺寸。 */
function sizePage(p, live = false) {
  const s = p.scale = ui.scale, [w, h] = p.size.map((v) => `${Math.round(v * s * dpr()) / dpr()}px`);
  p.el.style.width = w;
  p.el.style.height = h;
  p.sheet.style.transform = live && s !== p.base ? `scale(${s / p.base})` : "";
  if (live) return;
  p.base = s;
  p.sheet.style.width = w;
  p.sheet.style.height = h;
  p.el.style.setProperty("--scale-factor", s);
  sizeText(p);
}

/** 文字层只在画这一页时按当时的比例排一次，以后整层缩放：字号一变，浏览器就要把每个字重新排一遍，十几页就是几百毫秒。 */
function sizeText(p) {
  p.text.style.transform = p.textBase && p.textBase !== p.base ? `scale(${p.base / p.textBase})` : "";
}

/** 只在换了 PDF 时重建页面。画好之前，页面和各处状态都还是旧的那份，期间照常能选字。返回 true 表示已换上，"held" 表示作者正在操作、没有换。 */
async function layoutPages(next) {
  const seq = ++ui.layoutSeq, { doc, key } = next;
  const infos = await Promise.all(Array.from({ length: doc.numPages }, async (_, i) => newPage(i + 1, await doc.getPage(i + 1))));
  const probe = infos.length > 2 ? infos.slice(1, 3) : infos; // 首页常常只有题名和摘要
  await Promise.all(probe.map(sideLines));
  ui.twoColumn = twoColumns(probe.flatMap((p) => p.side));
  fit(infos[0].size);
  for (const p of infos) sizePage(p);
  const from = (viewPos() || ui.resume)?.num || 1; // 先画好即将看到的页面再换上，避免闪白；文字层也先备好，换上后马上就能选字
  await Promise.all(infos.filter((p) => p.num >= from && p.num <= from + 1).map((p) => renderPage(p).catch(() => { p.rendered = false; })));
  if (seq !== ui.layoutSeq || next.stop()) return false; // 期间又换了别的
  if (ui.docKey && hold()) return "held";
  next.enter();
  const at = viewPos() || ui.resume, old = ui.pages;
  ui.resume = null;
  ui.observer?.disconnect();
  ui.observer = new IntersectionObserver(onPageVisible, { root: $("viewer"), rootMargin: "800px 0px" });
  ui.pages = infos;
  const swapped = ui.pagesKey !== key;
  ui.pagesKey = key;
  $("empty").hidden = true;
  const refocus = focusMark(), shown = old.filter((p) => p.paintedAt && onScreen(p));
  for (const p of infos) if (p.scale !== ui.scale) sizePage(p); // 画的时候又缩放了
  $("pages").replaceChildren(...infos.map((p) => p.row));
  if (!old.length) arrive();
  restorePos(at);
  for (const p of infos) ui.observer.observe(p.el);
  hideChangePop();
  renderOverlays();
  refocus();
  dissolve(shown);
  repaint();
  if (ui.draft) placeComposer();
  align();
  showZoom();
  updatePageLabel();
  showBack();
  repoint();
  if (swapped) fulltext.docChanged();
  return true;
}

/** 换上新排好的页面时，旧的那几页在原处淡出：看得出是哪几个字变了，而不是整页闪一下。 */
function dissolve(old) {
  if (calm.matches) return;
  for (const p of old) {
    const now = ui.pages.find((q) => q.num === p.num);
    if (!now?.paintedAt) continue;
    p.canvas.className = "ghost";
    now.el.append(p.canvas);
    vanish(p.canvas);
  }
}

/** 刚打开的论文淡入。 */
function arrive() {
  const box = $("pages");
  box.classList.add("arrive");
  Promise.allSettled(box.getAnimations().map((a) => a.finished)).then(() => box.classList.remove("arrive"));
}

/** 换另一份稿件时，桌上的纸在原处淡出，不是一下子没了。 */
function putAway() {
  const shown = calm.matches ? [] : ui.pages.filter((p) => p.paintedAt && onScreen(p)), v = $("viewer").getBoundingClientRect();
  if (!shown.length) return;
  const at = shown.map((p) => p.el.getBoundingClientRect()), desk = el("div", { class: "leaving" });
  shown.forEach((p, i) => Object.assign(p.el.style, px({ left: at[i].left - v.left, top: at[i].top - v.top })));
  desk.append(...shown.map((p) => p.el));
  $("viewer").append(desk);
  vanish(desk);
}

const onScreen = (p, more = 0) => {
  const b = p.el.getBoundingClientRect(), v = $("viewer").getBoundingClientRect();
  return b.bottom > v.top - more && b.top < v.bottom + more;
};

// ---------- 缩放和改变栏宽：页面不重建，每一帧都跟手，停下来再画清楚 ----------
/** 记住视口里这一点指着论文的哪里；版面变了之后调用返回的函数，把它放回原处。 */
function pin(x, y) {
  const p = ui.pages.find((q) => q.el.getBoundingClientRect().bottom > y) || ui.pages.at(-1), v = $("viewer");
  const b = p.el.getBoundingClientRect(), px = (x - b.left) / p.scale, py = (y - b.top) / p.scale;
  return () => {
    const n = p.el.getBoundingClientRect();
    v.scrollTop += n.top + py * p.scale - y;
    v.scrollLeft += n.left + px * p.scale - x;
  };
}

/** 视口里默认盯着的地方：中间偏上，正在读的那几行。 */
function gaze() {
  const v = $("viewer").getBoundingClientRect();
  return [v.left + v.width / 2, v.top + v.height / 3];
}

let settling = 0;
/** 这一帧的大小变了：画好的页面先拉伸，便签和纸条跟着走。 */
function stretch(put) {
  hideLineAdd();
  showObjectHover(null, null);
  $("pages").classList.add("live");
  for (const p of ui.pages) sizePage(p, true);
  put();
  arrangeAll(ui.pages.filter(onScreen));
  replaceSlip();
  align();
  showZoom();
  clearTimeout(settling);
  settling = setTimeout(settle, 120);
}

function settle() {
  if (!ui.pages.length) return;
  const put = pin(...gaze()), moved = fit(ui.pages[0].size);
  for (const p of ui.pages) sizePage(p);
  put();
  if (moved) drawPages(ui.pages);
  else { for (const p of ui.pages) measure(p); arrangeAll(ui.pages); }
  replaceSlip();
  drawRuler();
  align();
  void $("pages").offsetHeight; // 先按没有动画的样子定下来，再放开
  $("pages").classList.remove("live");
  showZoom();
  updatePageLabel();
  repaint();
  if (!glass.hand) showMargin();
}

/** 放大后便签有一截在窗口外面：论文往左让一让，只让白边，不遮文字。用滚轮放大时指着哪里就停在哪里，不挪。 */
function showMargin() {
  const info = currentPage(), v = $("viewer");
  if (ui.fit || !ui.margins || !info?.notes.length) return;
  const vb = v.getBoundingClientRect(), over = info.margin.getBoundingClientRect().right + 8 - vb.left - v.clientWidth, blank = info.el.getBoundingClientRect().left + inkEdge(info)[0] * info.scale - vb.left - 24;
  if (over > 1 && blank > 1) v.scrollTo({ left: v.scrollLeft + Math.min(over, blank), behavior: calm.matches ? "auto" : "smooth" });
}

/** 可用的宽度变了（窗口、侧栏、译文开关）：重新适合，正在读的那几行不动。 */
function refit() {
  if (!ui.pages.length || glass.frame) return;
  glass.hand = false;
  const put = pin(...gaze());
  if (fit(ui.pages[0].size)) drawPages(ui.pages);
  else for (const p of ui.pages) if (onScreen(p)) measure(p);
  stretch(put);
}

/** 放大缩小：每一帧向目标靠近一点，指着的地方不动。 */
const glass = { frame: 0, to: 0, at: 0, put: null, x: 0, y: 0, hand: false }; // hand：正用滚轮或触摸板
function zoomTo(to, x, y) {
  if (!ui.pages.length) return;
  if (!glass.frame) Object.assign(glass, { put: null, at: performance.now() });
  if (!glass.put || Math.hypot(x - glass.x, y - glass.y) > 3) Object.assign(glass, { put: pin(x, y), x, y });
  glass.to = crisp(clampScale(to), ui.pages[0].size);
  if (!ui.fit) store.set("zoom", glass.to);
  glass.frame ||= requestAnimationFrame(zoomStep);
}

function zoomStep(now) {
  const k = 1 - Math.exp(-Math.max(1, now - glass.at) / 42), there = calm.matches || Math.abs(Math.log(glass.to / ui.scale)) < 0.003;
  glass.at = now;
  ui.scale = there ? glass.to : ui.scale * (glass.to / ui.scale) ** k;
  stretch(glass.put);
  glass.frame = there ? 0 : requestAnimationFrame(zoomStep);
}

const ZOOMS = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8, 2, 2.3, 2.6, 3, 3.5, 4];
/** dir：1 放大一档，-1 缩小一档，0 适合宽度。 */
function zoom(dir) {
  if (!ui.pages.length) return;
  glass.hand = false;
  const from = glass.frame ? glass.to : ui.scale;
  ui.fit = !dir;
  if (dir) return zoomTo((dir > 0 ? ZOOMS.find((z) => z > from * 1.02) : ZOOMS.findLast((z) => z < from * 0.98)) || from, ...gaze());
  const { scale, margins, twoSides } = ui;
  store.set("zoom", null);
  fit(ui.pages[0].size);
  const to = ui.scale;
  Object.assign(ui, { scale, margins, twoSides }); // 这里只算比例；便签该不该重排，停下来时再比
  zoomTo(to, ...gaze());
}

function showZoom() { $("zoom-label").textContent = `${Math.round((glass.frame ? glass.to : ui.scale) * 100)}%`; }

// ---------- 画页面 ----------
function onPageVisible(entries) {
  for (const e of entries) {
    const info = ui.pages.find((p) => p.el === e.target);
    if (info && !e.isIntersecting) {
      if (info.rendered && !info.textReady && passed(info)) info.painting?.task.cancel(); // 飞快翻过去的，画到一半就停
      releaseFar();
    }
    if (info && e.isIntersecting) show(info);
  }
}

const show = (info) => (info.rendered ? paint(info) : renderPage(info)).catch((err) => { if (ui.pages.includes(info)) console.error(err); });
/** 还没画完，人已经翻过去了。 */
const passed = (info) => ui.pages.includes(info) && !onScreen(info, 1000);
/** 停下来时补一遍：眼前和前后的页面都要画好。 */
const fillIn = () => { for (const p of ui.pages) if (!p.rendered && onScreen(p, 800)) show(p); };

/**
 * 飞快滚动时只画画面。选字的那一层排一次要好几毫秒，正好卡在某一帧里；等慢下来再补，一帧一页，眼前的先来。
 * 只动一下的（跳到某处）不算快。
 */
const motion = { top: 0, at: 0, fast: 0, timer: 0, wait: [], going: false };
function onScroll() {
  const now = performance.now(), top = $("viewer").scrollTop, speed = Math.abs(top - motion.top) / Math.max(1, now - motion.at);
  Object.assign(motion, { top, at: now, fast: speed > 3 ? motion.fast + 1 : 0 });
  clearTimeout(motion.timer);
  if (motion.fast) motion.timer = setTimeout(slowDown, 90);
  else slowDown();
  updatePageLabel();
}
const hurried = () => motion.fast > 1;
async function slowDown() {
  if (performance.now() - motion.at > 80) motion.fast = 0;
  if (motion.going) return;
  motion.going = true;
  while (motion.wait.length && !hurried()) {
    motion.wait.splice(Math.max(0, motion.wait.findIndex((w) => onScreen(w.info))), 1)[0].go();
    await new Promise(requestAnimationFrame);
  }
  motion.going = false;
}

/** 长论文：离得远的页面释放画布，避免占用几个 GB 的内存；滚动回来时重画。 */
function releaseFar() {
  const cur = currentPage()?.num || 1;
  for (const p of ui.pages) {
    if (!(p.textReady || p.paintedAt) || Math.abs(p.num - cur) <= 8) continue;
    p.painting?.task.cancel();
    p.canvas.width = 0;
    p.text.replaceChildren();
    p.textBase = 0;
    p.lines = p.words = p.memo = null;
    Object.assign(p, { painting: null, paintedAt: 0, rendered: false, textReady: false, turn: null });
    delete p.el.dataset.rendered;
    p.page.cleanup();
  }
}

/** 按现在的比例画一页。先画在另一张画布上，画好再换，中间不闪白。 */
async function paint(p) {
  if (p.paintedAt === p.base) return;
  if (p.painting?.at === p.base) return p.painting.done;
  p.painting?.task.cancel();
  const at = p.base, canvas = el("canvas");
  [canvas.width, canvas.height] = p.size.map((v) => Math.round(v * at * dpr()));
  const task = p.page.render({ canvasContext: canvas.getContext("2d"), viewport: p.page.getViewport({ scale: at * dpr() }) });
  const mine = p.painting = { at, task, done: task.promise.then(() => {
    if (p.painting !== mine) return;
    p.canvas.replaceWith(canvas);
    p.canvas.width = 0;
    Object.assign(p, { canvas, paintedAt: at, painting: null });
  }, (e) => { if (e?.name !== "RenderingCancelledException") throw e; }) };
  return mine.done;
}

/** 缩放之后：先画看得见的，再画快要看见的；其余的等滚到时再画。 */
async function repaint() {
  for (const more of [0, 800]) await Promise.all(ui.pages.filter((p) => p.rendered && p.paintedAt !== p.base && onScreen(p, more)).map((p) => paint(p).catch(() => {})));
}

async function renderPage(info) {
  const turn = info.turn = {}; // 等着的时候这一页可能被释放、又重新来画：只有最后一次算数，不然选字的那层会叠成两份
  info.rendered = true;
  await paint(info);
  if (hurried()) await new Promise((go) => motion.wait.push({ info, go }));
  const words = info.turn !== turn || passed(info) || await info.page.getTextContent();
  if (info.turn !== turn) return;
  if (passed(info)) { info.rendered = false; return; }
  info.text.replaceChildren();
  info.textBase = info.base;
  info.text.style.setProperty("--scale-factor", info.textBase); // 自己有这个值，页面的比例再变也传不到每个字上
  sizeText(info);
  const layer = new pdfjsLib.TextLayer({ textContentSource: words, container: info.text, viewport: info.page.getViewport({ scale: info.base }) });
  await layer.render();
  if (info.turn !== turn) return;
  sizeText(info);
  fitText(layer.textDivs, words.items.filter((x) => x.str !== undefined));
  Object.assign(info, { textReady: true, memo: null });
  info.el.dataset.rendered = "1";
  linksIn(info);
  if (!ui.pages.includes(info)) return;
  drawPages([info]); // 文本层就绪后才能标出改动中的具体文字
  if (!$("find-bar").hidden) showHit(info.num === find.current()?.page);
}

function currentPage() {
  const v = $("viewer").getBoundingClientRect(), mid = v.top + v.height / 3;
  return ui.pages.find((p) => p.el.getBoundingClientRect().bottom >= mid) || ui.pages.at(-1);
}

function updatePageLabel() {
  if (!ui.pages.length) return;
  const info = currentPage(), put = (id, key, x) => { if ($(id)[key] !== x) $(id)[key] = x; }; // 没变就不写：写了又量，每一帧都要重排
  showSection(info);
  if (document.activeElement !== $("page-input")) put("page-input", "value", String(info?.num ?? 1));
  if (!$("btn-back").hidden) put("back-label", "textContent", backText()); // 自己滚回了那一页，也不再写“第几页”
  put("page-total", "textContent", `/ ${ui.pages.length} 页`);
}

/** 左侧标出正在读的那一节。刚点了哪一节就是哪一节，直到自己滚开。 */
function showSection(info = currentPage()) {
  const v = $("viewer").getBoundingClientRect(), pin = ui.secPin;
  if (pin && !gliding && Math.abs($("viewer").scrollTop - pin.top) > 60) ui.secPin = null;
  const y = info ? (v.top + v.height / 3 - info.el.getBoundingClientRect().top) / info.scale : 0;
  const i = ui.secPin ? pin.i : info ? ui.outline.findLastIndex((o) => o.page < info.num || (o.page === info.num && (o.y || 0) <= y)) : -1;
  if (ui.secAt === i) return;
  ui.secAt = i;
  for (const b of $("out-list").querySelectorAll(".out-go")) b.setAttribute("aria-current", String(b.dataset.at === String(i)));
  $("out-list").querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
}

// ---------- 章节和进度 ----------
const SEC = { changed: "定稿后又改过", empty: "还没写" };
/** 依次看这几条批注：再点一次就到下一条。 */
function visit(ids) {
  if (narrow()) showLeft(false);
  select(ids[(ids.indexOf(ui.active) + 1) % ids.length], { scrollDoc: true, scrollList: true, note: sideHidden() });
}

async function loadProgress() {
  if (!ui.loaded) return;
  const root = ui.projectRoot, key = ui.docKey, seq = ui.progressSeq = (ui.progressSeq || 0) + 1;
  const { progress } = await api(`/api/progress${viewQuery()}`);
  if (root !== ui.projectRoot || key !== ui.docKey || seq !== ui.progressSeq) return;
  ui.progress = progress;
  renderOutline();
}

/** 照论文目录的样子：编号、标题、点线、字数。标题右上角的小字是批注，最右边是定稿的印。 */
function renderOutline() {
  const p = ui.progress, list = $("out-list"), at = ui.secAt, focused = list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const go = (page, y, x) => { if (!page) return; if (narrow()) showLeft(false); goTo(page, y || 0, 0, true); flash(page, y || 0, x); };
  const same = (a, b) => a.file === b.file && a.line === b.line;
  const secs = p?.sections || [];
  $("out-sum").textContent = "";
  $("out-bar").hidden = !p?.total;
  if (p?.total) {
    $("out-sum").textContent = `${p.final === p.total ? "全部定稿" : `已定稿 ${p.final} / ${p.total} 节`}，共 ${p.words.toLocaleString()} ${p.unit}`;
    $("out-sum").title = "只算正文：标题、图、表、公式和参考文献不算";
    $("out-bar").replaceChildren(...secs.filter((s) => s.state !== "heading").map((s) => el("i", { class: `s-${s.state}`, style: `flex-grow:${Math.max(s.words, p.words / 60, 1)}` })));
  }
  const row = (o, i, s) => {
    const key = s ? s.id : `h${i}`, state = s && s.state !== "heading" ? s.state : null, title = o?.title || s.title, level = o?.level ?? s.level;
    const jump = () => {
      if (!o) return go(s.page, s.y);
      go(o.page, o.y, o.x);
      ui.secPin = { i, top: landing };
      showSection();
    };
    const count = (cls, ids, what) => (state && ids.length ? ["\u2060", el("button", { type: "button", class: `out-n ${cls}`, text: ids.length, title: `${ids.length} 条批注${what}，点一下跳过去`, // 前面的字符不让条数单独折到下一行
      "aria-label": `${title}：${ids.length} 条批注${what}`, "data-key": `${key}:${cls}`, onclick: () => visit(ids) })] : []);
    const since = state === "final" && ui.stamped?.id === s.id ? Math.round(performance.now() - ui.stamped.at) : 1e4; // 刚盖上的：列表重画时接着动，不从头来
    const mark = state ? el("button", { type: "button", class: `out-final${since < 340 ? " stamp" : ""}`, style: since < 340 ? `--since:-${since}ms` : null, "data-key": `${key}:final`, "aria-pressed": String(state === "final"), "aria-label": `定稿：${s.title}`,
      title: state === "final" ? "已定稿，点一下取消" : state === "changed" ? "定稿后又改过，点一下再次定稿" : "标为定稿：AI 只在批注要求时才改这一节；之后有改动会提醒", onclick: () => setFinal(s, state !== "final") }, emblem("check")) : null;
    return el("li", { class: `${state ? `sec s-${state}` : s ? "sec" : "sub"}${level ? "" : " chap"}`, style: `--in:${Math.max(0, level - 1)}` },
      el("div", { class: "out-row" },
        el("div", { class: `out-text${o?.no ? "" : " plain"}` }, el("span", { class: "out-in" },
          el("span", { class: "out-go", role: "link", tabindex: "0", "data-at": i, "data-key": key, "aria-current": String(i === at), onclick: jump, onkeydown: (ev) => { if (ev.key === "Enter") jump(); } },
            o?.no ? el("span", { class: "out-no", text: o.no }) : null, el("span", { class: "out-name", text: title })),
          ...count("c-open", s?.comments, "待处理"), ...count("c-review", s?.review, "等你确认"))),
        state ? el("span", { class: "out-end" }, mark, el("span", { class: "out-words", text: s.words.toLocaleString(), title: `${s.words.toLocaleString()} ${p.unit}` })) : null),
      SEC[state] ? el("div", { class: "out-facts where", text: SEC[state] }) : null,
      state && s.gaps.length ? el("ul", { class: "out-gaps" }, ...s.gaps.map((g, k) => el("li", {},
        el("button", { type: "button", class: "link", "data-key": `${key}:g${k}`, text: `缺：${g.text}`, title: `${place(g.file, g.line)}${g.page ? "，点一下跳过去" : ""}`, disabled: !g.page, onclick: () => go(g.page, g.y) })))) : null);
  };
  const rows = secs.filter((s) => !ui.outline.some((o) => same(o, s))).map((s) => row(null, -2, s)); // 摘要，以及没有排进 PDF 的
  rows.push(...ui.outline.map((o, i) => row(o, i, secs.find((s) => same(o, s)))));
  if (p?.general) rows.push(el("li", { class: "where", text: `另有 ${p.general} 条批注不属于某一节` }));
  if (!rows.length) rows.push(el("li", { class: "where", text: ui.loaded ? "这份稿件没有章节标题。" : "编译后，这里列出各节的字数和待办。" }));
  list.replaceChildren(...rows);
  if (focused) [...list.querySelectorAll("[data-key]")].find((n) => n.dataset.key === focused)?.focus({ focusVisible: false });
}

/** 先把印盖上，再存。 */
async function setFinal(s, on) {
  const p = ui.progress;
  ui.stamped = on ? { id: s.id, at: performance.now() } : null;
  p.final += on ? 1 : -1;
  s.state = on ? "final" : "clean";
  renderOutline();
  await api("/api/progress/final", { id: s.id, on }).catch(fail);
  await loadProgress().catch(() => {});
}

/** 某页的某个高度（PDF 坐标）放在视口的指定比例处时，应当滚到哪里。 */
function scrollFor(info, y = 0, ratio = 0) {
  const v = $("viewer"), vb = v.getBoundingClientRect();
  return v.scrollTop + info.el.getBoundingClientRect().top + y * info.scale - vb.top - Math.max(16, vb.height * ratio);
}

/** 滚动到某页的某个高度，放在视口的指定比例处。mark：点的是这一页上的哪一块，回来时亮一下。 */
function goTo(num, y = 0, ratio = 0, smooth = false, mark = null) {
  const info = ui.pages.find((p) => p.num === num);
  if (!info) return;
  const to = scrollFor(info, y, ratio);
  depart(to, mark);
  if (smooth) return glide(to);
  still();
  $("viewer").scrollTop = to;
}

let gliding = 0, landing = 0; // 页面正在滑动；滑到哪里停
/** 滑过去：远的先跳到附近，只滑最后一屏，看得出是往上还是往下。滚轮、鼠标一动就停。 */
function glide(to) {
  const v = $("viewer"), end = Math.max(0, Math.min(v.scrollHeight - v.clientHeight, to)), way = end - v.scrollTop, most = v.clientHeight * 0.8;
  still();
  landing = end;
  if (calm.matches || Math.abs(way) < 2) { v.scrollTop = end; return; }
  const from = Math.abs(way) > most ? end - Math.sign(way) * most : v.scrollTop, ms = 160 + (120 * Math.abs(end - from)) / most, start = performance.now();
  (function step(now) {
    const t = Math.min(1, Math.max(0, (now - start) / ms));
    v.scrollTop = from + (end - from) * (1 - (1 - t) ** 3);
    gliding = t < 1 ? requestAnimationFrame(step) : 0;
  })(start);
}
const still = () => { cancelAnimationFrame(gliding); gliding = 0; };

/** 到了地方，那一行亮一下，眼睛不用找。 */
async function flash(num, y, x = 0) {
  const info = ui.pages.find((p) => p.num === num);
  for (let i = 0; i < 25 && info && !info.textReady; i++) await new Promise((r) => setTimeout(r, 60));
  if (!info?.textReady || !ui.pages.includes(info)) return;
  const far = (l) => l.y0 - y + Math.abs(l.x0 - x) / 2, l = linesOf(info).filter((q) => q.y1 > y + 2).sort((a, b) => far(a) - far(b))[0];
  if (!l) return;
  const b = box("flash", [l.x0 - 5, l.y0 - 2, l.x1 + 5, l.y1 + 2]);
  info.sheet.append(b);
  vanish(b);
}

const flashBox = (info, rect) => { const b = box("flash", rect); info.sheet.append(b); vanish(b); };

// ---------- 跳走之后还能回来：记进浏览器的历史，Alt+←、鼠标侧键和页码旁的按钮都能用 ----------
let trip = null; // 这一程 { at：从哪里出发, num：那时在第几页, top：滚到哪, to：刚跳到哪, kept：记下了没有 }
let hop = history.state?.hop || 0; // 现在是历史里的第几处
const stops = []; // 每一处滚到了哪里
/** 将要跳到 to。自己滚动过，就算新的一程；接连跳了好几处，回去时一步回到出发的地方。 */
function depart(to, mark = null) {
  const v = $("viewer");
  if (!trip || mark || (!gliding && Math.abs(v.scrollTop - trip.to) > 60)) trip = { at: { ...viewPos(), mark }, num: currentPage()?.num, top: v.scrollTop, kept: false };
  trip.to = Math.max(0, Math.min(v.scrollHeight - v.clientHeight, to));
  if (trip.kept || Math.abs(trip.to - trip.top) < v.clientHeight * 0.6) return; // 就在旁边，不算离开
  trip.kept = true;
  const root = ui.projectRoot;
  stops.length = hop;
  stops[hop] = trip.at;
  history.replaceState({ ...history.state, root, hop, at: trip.at }, "");
  const there = ui.pages.findLast((p) => p.row.offsetTop <= trip.to + v.clientHeight / 3)?.num;
  history.pushState({ root, hop: ++hop, from: trip.num, same: there === trip.num }, "");
  showBack();
}

/** 要回去的就在眼前这一页时，写“第 1 页”看不出是去哪。 */
const backText = () => (history.state.same || history.state.from === currentPage()?.num ? "返回" : `第 ${history.state.from} 页`);

function showBack() {
  const s = history.state, on = !!s?.from && s.root === ui.projectRoot;
  $("btn-back").hidden = !on;
  if (on) $("back-label").textContent = backText();
  align();
}

function onTravel({ state: s }) {
  if (ui.pages.length) stops[hop] = { ...viewPos(), mark: stops[hop]?.mark }; // 再前进时还回到这里
  hop = s?.hop || 0;
  trip = null;
  showBack();
  const at = s?.root === ui.projectRoot && (stops[hop] || s.at), info = at && (ui.pages.find((p) => p.num === at.num) || ui.pages.at(-1));
  if (!info) return;
  unpeek();
  hideChangePop();
  const v = $("viewer");
  glide(v.scrollTop + info.el.getBoundingClientRect().top + at.y * info.scale - v.getBoundingClientRect().top - at.dy);
  if (at.mark) flashBox(info, at.mark); // 刚才点的是哪一个
}

// ---------- 指到引用、图表公式、章节号上，先看一眼那里；点一下过去 ----------
/** 论文自带的链接（用了 hyperref 的）。 */
function linksIn(info) {
  if (!info.links) {
    info.links = [];
    info.linked = info.page.getAnnotations().then((xs) => { info.links = linkAreas(xs, info.page.getViewport({ scale: 1 })); }).catch(() => {});
  }
  return info.links;
}

const isBib = (m) => m.kind === "cite" || m.kind === "by";
const isCite = (dest) => (typeof dest === "string" ? dest.startsWith("cite.") : null); // 指向文献、指向别处；网址不算。用 cite 宏包的，hyperref 只给后一种加链接
let atlas = null; // 全文里每个编号指的地方 { from：根据什么算的, map, own：论文自己有哪几种链接 }
/** 页面、图表位置、目录有一样换了，就重新认一遍；要先读完每一页的文字，读的时候 map 是 null。 */
function places() {
  const from = [ui.pages, ui.objects, ui.outline];
  if (!atlas || from.some((x, i) => x !== atlas.from[i])) readAtlas(from).catch(() => {});
  return atlas.map;
}

/** 没用 hyperref 的论文，[12]、Fig. 3、式 (2) 只是普通的字：从各行里认出来，用起来和链接一样。 */
function writtenIn(info) {
  const lines = linesOf(info);
  if (info.said?.lines !== lines) info.said = { lines, all: mentionsOn(lines), links: NO_LINES };
  const said = info.said, own = linksIn(info).map((l) => isCite(l.dest));
  if (!said.all.some((m) => !own.includes(isBib(m)))) return NO_LINES; // 这一页上的都已经是链接
  const map = places();
  if (!map || said.map === map) return said.links;
  said.map = map;
  return (said.links = said.all.filter((m) => !atlas.own.includes(isBib(m))).flatMap((m) => {
    const to = whereTo(m, map), [s] = m.spans;
    if (!to || isOwn(to, map, info.num, lines[s.line], s.from)) return [];
    const all = m.spans.map((q) => lineRect(info, lines[q.line], q.from, q.to)).filter(Boolean);
    return all.map((rect) => ({ rect, all, to })); // 折成两行的，指哪一半都算
  }));
}

async function readAtlas(from) {
  const mine = atlas = { from, map: null }, [pages, objects, outline] = from;
  await Promise.all(pages.map((p) => (linksIn(p), Promise.all([p.linked, sideLines(p)]))));
  if (atlas !== mine) return;
  mine.own = pages.flatMap((p) => p.links.map((l) => isCite(l.dest)));
  mine.map = targets(pages.map((p) => ({ num: p.num, lines: p.side, objects: objects.filter((o) => o.page === p.num), size: p.size })), outline);
  repoint(); // 鼠标已经停在编号上了
  bindSpoken();
}

/** 字小，差一点也算指到了；几个编号挨着时取最近的。 */
function linkAt(info, [x, y]) {
  let best = null, least = Infinity;
  for (const l of [...linksIn(info), ...writtenIn(info)]) {
    const [x0, y0, x1, y1] = l.rect, dx = Math.max(x0 - x, x - x1, 0), dy = Math.max(y0 - y, y - y1, 0);
    if (dx <= 2.5 && dy <= 1.5 && dx + dy < least) [best, least] = [l, dx + dy];
  }
  return best;
}

/** 链接指着哪里：{ info, rect }；rect 是那里的内容占的一块。 */
async function whither(link) {
  if (link.to) return { info: ui.pages.find((p) => p.num === link.to.page), rect: link.to.rect, whole: link.to.whole };
  const doc = ui.doc, d = typeof link.dest === "string" ? await doc.getDestination(link.dest) : link.dest;
  if (!Array.isArray(d)) return null;
  const n = typeof d[0] === "number" ? d[0] : await doc.getPageIndex(d[0]), info = doc === ui.doc && ui.pages[n];
  if (!info) return null;
  await sideLines(info);
  return { info, rect: excerpt(info.side, link.dest, destPoint(d, info.page.getViewport({ scale: 1 })), ui.objects.filter((o) => o.page === info.num), info.size) };
}

const inFull = ({ info, rect: r }) => {
  const b = info.el.getBoundingClientRect(), v = $("viewer").getBoundingClientRect();
  return b.top + r[1] * info.scale > v.top && b.top + r[3] * info.scale < v.bottom;
};

const peek = { link: null, marks: [], timer: 0, seq: 0 };
/** 指到链接上：稍停一下再给看；正看着一处时移到旁边另一条，马上换。at：它在屏幕上的位置；beside：它在哪张便签或侧栏里。 */
function pointTo(link, at, marks = [], beside = null) {
  const open = !$("peek").hidden;
  unpeek();
  if (link) Object.assign(peek, { link, marks, timer: setTimeout(() => showPeek(link, at, beside).catch(() => {}), open ? 0 : 160) });
}

function pointLink(info, link) {
  if (peek.link === link) return;
  if (!link) return unpeek();
  const hot = (link.all || [link.rect]).map((r) => box("link-hot", r)), [x0, y0, x1, y1] = link.rect, s = info.scale;
  pointTo(link, () => { const b = info.el.getBoundingClientRect(); return new DOMRect(b.left + x0 * s, b.top + y0 * s, (x1 - x0) * s, (y1 - y0) * s); }, hot);
  info.overlay.append(...hot);
}

function unpeek() {
  clearTimeout(peek.timer);
  for (const n of peek.marks) n.remove();
  Object.assign(peek, { link: null, marks: [], seq: peek.seq + 1 });
  $("peek").hidden = true;
}

/** 把那里的内容裁一小块，放在链接旁边；那里就在眼前时，直接标亮。 */
async function showPeek(link, at, beside) {
  const seq = peek.seq, pop = $("peek"), v = $("viewer"), to = link.url ? null : await whither(link);
  if (seq !== peek.seq || !(to || link.url)) return;
  if (to && inFull(to)) {
    const b = box("link-to", to.rect);
    to.info.overlay.append(b);
    peek.marks.push(b);
    return;
  }
  const vb = v.getBoundingClientRect(), r = at(), wide = v.clientWidth, b = beside?.getBoundingClientRect(), panel = beside?.id === "sidebar";
  const left = b ? Math.min(wide, b.left - vb.left) : 0, right = b ? wide - (b.right - vb.left) : 0, room = Math.max(left, right) > 260 ? Math.max(left, right) : 0; // 放在便签、侧栏的旁边，不盖住正在读的话
  const above = r.top - vb.top - 18, below = vb.bottom - r.bottom - 18; // 链接上下各有多高的地方
  if (to) {
    const [x0, y0, x1, y1] = to.rect, high = panel ? vb.height - 24 : Math.max(above, below), z = Math.min(ui.scale, Math.min(760, (room || wide) - 24) / (x1 - x0), Math.min(480, high - 30) / (y1 - y0));
    const canvas = await cut(to.info, to.rect, z);
    if (seq !== peek.seq) return;
    pop.replaceChildren(canvas, el("span", { class: "where", text: `第 ${to.info.num} 页` }));
  } else pop.replaceChildren(el("span", { class: "peek-url", text: link.url }), el("span", { class: "where", text: "点一下，在新标签页打开" }));
  pop.hidden = false;
  const w = pop.offsetWidth, h = pop.offsetHeight, x = !room ? r.left - vb.left - Math.min(40, w * 0.12) : room === left ? left - w - 8 : wide - right + 8;
  const y = panel ? Math.max(8, Math.min(vb.height - h - 8, r.top - vb.top - 14)) : below >= h || below >= above ? r.bottom - vb.top + 9 : r.top - vb.top - 9 - h;
  pop.style.left = `${Math.max(8, Math.min(wide - w - 8, x)) + v.scrollLeft}px`;
  pop.style.top = `${y + v.scrollTop}px`;
}

/** 页面的一小块。已经画好的直接裁，没画过的现画。 */
async function cut(info, [x0, y0, x1, y1], z) {
  const k = z * dpr(), [w, h] = [Math.round((x1 - x0) * k), Math.round((y1 - y0) * k)], canvas = el("canvas", { width: w, height: h, style: `width:${w / dpr()}px;height:${h / dpr()}px` });
  const g = canvas.getContext("2d");
  if (info.paintedAt === info.scale && z === info.scale) g.drawImage(info.canvas, Math.round(x0 * k), Math.round(y0 * k), w, h, 0, 0, w, h);
  else {
    await info.page.render({ canvasContext: g, viewport: info.page.getViewport({ scale: k, offsetX: -x0 * k, offsetY: -y0 * k }) }).promise;
    if (!info.rendered) info.page.cleanup();
  }
  return canvas;
}

async function follow(link) {
  unpeek();
  if (link.url) return void window.open(link.url, "_blank", "noopener");
  const to = await whither(link);
  if (!to) return;
  if (to.whole) return goTo(to.info.num, 0, 0, true);
  if (!inFull(to)) goTo(to.info.num, to.rect[1], 0.22, true, link.rect);
  flashBox(to.info, to.rect);
}

// ---------- 批注和回复里提到的“图 2”“第 3 节”：也能指着看、点过去 ----------
/** 引文：和 rich 一样，上下标叠着放。改动的对比不能叠：上下标可能一个改了一个没改。 */
const printedLike = (text) => text.split(CELL).flatMap((t, i) => [...(i ? [el("i", { class: "cell" })] : []), ...stacked(scripts(t), (x) => [x.at ? el(x.at, { text: x.text }) : x.text])]);

/** 从第 num 页选的一段字，写进 box。那一页的文字还没读过时先照原样写，读到了再把上下标排好。 */
function quoteInto(box, text, num) {
  const p = ui.pages.find((x) => x.num === num), draw = (lines) => box.replaceChildren(...printedLike(tidy(lines ? raised(text, lines) : text)));
  const lines = p && (p.side || (p.textReady ? linesOf(p) : null));
  draw(lines);
  if (p && !lines) sideLines(p).then(() => draw(p.side)).catch(() => {});
  return box;
}

/** 一段话：分段、列表、公式和代码都排出来。 */
const talk = (text) => blocks(text).map((b) => {
  if (b.kind === "gap") return el("span", { class: "brk" });
  if (b.kind === "code") return el("code", { class: "say-code", text: b.text });
  if (b.kind === "math") return el("span", { class: "math say-math" }, ...symbols(b.text));
  if (b.kind === "table") return el("table", { class: "say-table" }, ...b.rows.map((r, i) => el("tr", {}, ...r.map((c) => el(i ? "td" : "th", {}, ...spans(c))))));
  if (b.kind === "li") return el("span", { class: b.mark ? "say-li" : "say-li dot", style: b.deep ? `--deep:${b.deep}` : null }, el("span", { class: "mk", text: b.mark || "•" }), ...spans(b.spans));
  return b.kind === "p" ? spans(b.spans) : el("span", { class: `say-${b.kind}` }, ...spans(b.spans));
}).flat();

const spans = (list) => list.flatMap((x) => (x.t === "code" ? [el("code", { text: x.text })] : x.t === "math" ? [el("span", { class: "math" }, ...symbols(x.text))] : x.t ? [el(x.t, {}, ...spans(x.spans))] : mentioned(x.text)));
/** 各段依次变成节点；紧挨着的下标和上标叠在一起。 */
const stacked = (list, draw) => list.flatMap((x, i) => {
  const pair = (a, b) => a?.at && b?.at && a.at !== b.at;
  if (pair(list[i - 1], x) && !pair(list[i - 2], list[i - 1])) return [];
  const y = list[i + 1];
  return pair(x, y) ? [el("span", { class: "both" }, ...[x, y].sort((a, b) => (a.at < b.at ? 1 : -1)).map((z) => el("span", {}, ...draw({ text: z.text }))))] : draw(x);
});
/** 公式：单个字母是变量，用斜体；log、max 这样的词用正体。 */
const symbols = (text) => stacked(scripts(text), (x) => {
  const parts = x.text.split(/((?<![A-Za-z])[A-Za-z](?![A-Za-z])|[α-ωϑ])/).map((s, i) => (i % 2 ? el("i", { text: s }) : s)).filter((s) => s !== "");
  return x.at ? [el(x.at, {}, ...parts)] : parts;
});

/** 认得出去处的编号下面有一道点线。 */
function mentioned(t) {
  const out = [];
  let at = 0;
  for (const m of spoken(t)) {
    const n = Object.assign(el("span", { class: "spoken", text: t.slice(m.from, m.to) }), { about: m });
    if (atlas?.map && atlas.from[0] === ui.pages) bind(n, atlas.map);
    else bindSoon();
    out.push(t.slice(at, m.from), n);
    at = m.to;
  }
  return [...out, t.slice(at)];
}

function bind(n, map) {
  if (n.map === map) return;
  const m = n.about, page = m.kind === "page" ? ui.pages.find((p) => p.num === Number(m.num)) : null;
  const to = m.kind === "page" ? page && { page: page.num, rect: [0, 0, ...page.size], whole: true } : whereTo(m, map);
  Object.assign(n, { map, link: to ? { to } : null });
  n.classList.toggle("to", !!to);
  for (const [k, v] of [["role", "link"], ["tabindex", "0"]]) if (to) n.setAttribute(k, v); else n.removeAttribute(k);
}

function bindSpoken() {
  const all = document.querySelectorAll(".spoken"), map = all.length && ui.pages.length ? places() : null;
  if (map) for (const n of all) bind(n, map);
}
let binding = 0;
const bindSoon = () => { binding ||= setTimeout(() => { binding = 0; bindSpoken(); }, 300); }; // 先把论文画出来

/** 在批注、回复里的编号上：鼠标指着、键盘停着都给看，单击、回车过去。 */
function onSpoken(ev) {
  const n = ev.target.closest?.(".spoken.to");
  if (!n) return;
  if (ev.type === "focusin") return n.matches(":focus-visible") ? pointTo(n.link, () => n.getBoundingClientRect(), [], n.closest(".balloon, #sidebar")) : undefined;
  if (ev.type === "focusout") return unpeek();
  if (ev.type === "keydown" ? ev.key !== "Enter" : !window.getSelection().isCollapsed) return;
  ev.preventDefault();
  ev.stopPropagation();
  follow(n.link).catch(fail);
}

// ---------- PDF 上的标记 ----------
const owed = new Set(); // 还没重画的几处；"*" 是全部
let drawn = null, hushed = false;
/** 这些变了，每一页都要重画。 */
const inputs = () => [ui.cmp?.data, ui.pages, ui.loaded, ui.view, ui.viewPos, ui.viewCmp, ui.objects, ui.margins, ui.twoSides, ui.scale, showNotes(), showMarks(), fulltext.notesOn(), $("show-closed").checked];
/** 接下来马上还要画一遍：这一遍先记着，到时一起画。 */
const hush = (fn) => { hushed = true; try { return fn(); } finally { hushed = false; } };

/** 这几处批注、修改画在哪几页，或者将要画在哪几页。 */
function pagesOf(ids) {
  const want = new Set(ids), nums = new Set();
  for (const h of hunks()) if (want.has(h.id)) for (const p of posOf(h)) nums.add(p.page);
  for (const c of comments()) if (want.has(c.id)) for (const n of [spots().get(c.id)?.page, startOf(c)?.page, c.anchor?.page, c.anchor?.page + 1]) nums.add(n); // 句子可能跨到下一页
  return ui.pages.filter((p) => nums.has(p.num) || ids.some((id) => p.exact?.has(id) || p.bars?.some((b) => b.h.id === id)));
}

/** 重画页面上的批注和修改。ids：只有这几处变了（例如换了选中的），别的页不动；内容变了的批注总会一起重画。 */
function renderOverlays(ids = null) {
  if (!ui.state) return;
  // 没有页边批注时页面居中，不在右边空出一片
  const bare = !fulltext.notesOn() && !pageComments().some((c) => c.anchor?.page && c.anchor.rects?.length);
  if ($("pages").classList.contains("bare") !== bare) {
    $("pages").classList.toggle("bare", bare);
    hideChangePop();
    if (ui.draft) placeComposer();
  }
  const from = inputs(), whole = !ids || !drawn || owed.has("*") || from.some((x, i) => x !== drawn.from[i]);
  const pages = whole ? ui.pages : pagesOf([...ids, ...owed, ...changedIds(drawn.comments, comments())]);
  owed.clear();
  drawn = { from, comments: comments() };
  if (whole || pages.length) drawPages(pages);
}

/** 重画这几页的标记和便签。量高度、排位置各自放在一起做，不来回重排版面。 */
function drawPages(pages) {
  pointAt(null);
  const seen = new Set(pages.filter((p) => onScreen(p)));
  for (const p of pages) { drawMarks(p); fillNotes(p, seen.has(p)); }
  for (const p of pages) measure(p);
  arrangeAll(pages);
  drawRuler();
  readStarts();
}

/** 滚动条旁的位置图：整篇里哪些地方有批注和修改，点一下就过去。 */
function drawRuler() {
  const v = $("viewer"), high = v.scrollHeight, seen = new Set(), out = [];
  const put = (id, cls, page, y, title) => {
    const p = ui.pages[page - 1], at = p ? (p.row.offsetTop + y * p.scale) / high : 0, slot = `${cls}${Math.round((at * v.clientHeight) / 4)}`, now = ui.active === id;
    if (!p || (seen.has(slot) && !now)) return; // 挤在一起的只画一道
    seen.add(slot);
    out.push(el("i", { class: `${cls}${now ? " now" : ""}`, style: `top:${(at * 100).toFixed(2)}%`, title, onclick: () => select(id, { scrollDoc: true, scrollList: true, note: sideHidden() }) }));
  };
  if (ui.pages.length && high > v.clientHeight + 40) {
    for (const h of find.hits()) {
      const p = ui.pages[h.page - 1], at = p ? (p.row.offsetTop + h.y * p.scale) / high : 0, slot = `hit${Math.round((at * v.clientHeight) / 3)}`, now = h === find.current();
      if (!p || (seen.has(slot) && !now)) continue;
      seen.add(slot);
      out.push(el("i", { class: `hit${now ? " now" : ""}`, style: `top:${(at * 100).toFixed(2)}%`, onclick: () => { find.pick(h); showHit(true); } }));
    }
    for (const [x, cls, title] of [...(showNotes() ? openComments().map((c) => [c, "note", oneLine(c.body).slice(0, 60)]) : []), ...(showMarks() ? pendingHunks().map((h) => [h, "chg", "修改"]) : [])]) {
      const at = startOf(x);
      if (at) put(x.id, cls, at.page, at.rect[1], title);
    }
  }
  $("ruler").replaceChildren(...out);
}

/** 顶栏中间的页码和缩放，跟论文在一条中线上。 */
function align() {
  const nav = $("nav-box"), v = $("viewer"), page = ui.pages[0]?.el, [a, b] = [nav.previousElementSibling, nav.nextElementSibling], least = $("btn-back").hidden ? 8 : 32;
  let dx = 0;
  if (page && a.offsetWidth + b.offsetWidth > 40) {
    const r = page.getBoundingClientRect(), mid = r.width > v.clientWidth ? v.getBoundingClientRect().left + v.clientWidth / 2 : (r.left + r.right) / 2;
    dx = Math.round(Math.max(least - a.offsetWidth, Math.min(b.offsetWidth - 8, mid - nav.offsetLeft - nav.offsetWidth / 2)));
  }
  a.style.transform = nav.style.transform = dx ? `translateX(${dx}px)` : "";
  a.classList.toggle("tight", a.offsetWidth + dx < 104); // “回到第 N 页”放得下就带上页码
}

function drawMarks(info) {
  if (hoverBox?.parentElement === info.sheet) showObjectHover(null, null);
  info.overlay.replaceChildren(...info.overlay.querySelectorAll(".link-hot, .link-to, .preview, .drag-box")); // 鼠标正指着、正拖着的留着
  for (const m of fulltext.marks(info.num)) info.overlay.append(box(m.one ? "tr-mark one" : "tr-mark", m.rect));
  info.trNotes = fulltext.notes(info.num);
  for (const n of info.trNotes) for (const r of n.rects) info.overlay.append(box(`tr-spot ${n.para ? "para" : "one"}${onLeft(info, r) ? " left" : ""}`, r, { "data-id": n.id }));
  drawChanges(info);
  drawComments(info);
}

/** 这处文字在左栏，便签放左页边。 */
const inLeftColumn = (info, r) => ui.twoColumn && r[2] < info.size[0] * 0.52;
const onLeft = (info, r) => ui.twoSides && inLeftColumn(info, r);

function box(cls, rect, attrs = {}) {
  const d = el("div", { class: cls, ...attrs });
  Object.assign(d.style, pdfRectToCss(rect));
  return d;
}

const visibleComments = () => ($("show-closed").checked ? comments() : openComments());
/** 画在页面上的批注；关掉“批注”时只剩在右侧点选的那一条。 */
const pageComments = () => (showNotes() ? visibleComments() : visibleComments().filter((c) => c.id === ui.active));

/** 文字层里每一段字：{ node, text, x0, y0, x1, y1 }（PDF 坐标）。只量一次，缩放也不变。 */
const wordsOf = (info) => (linesOf(info), (info.textReady && info.words) || []);

/** 在这一页上找过一次的位置记下来；重新画出文字、图表的位置到了之后再找。 */
function once(info, key, find) {
  if (info.memo?.objects !== ui.objects) info.memo = { objects: ui.objects, found: new Map() };
  const { found } = info.memo;
  if (!found.has(key)) found.set(key, find());
  return found.get(key);
}

/** SyncTeX 给出的公式外框含有上下留白，会压到前后的正文：有文字横跨左边框时，把框收到那行文字之外。 */
function trimFrame(info, r) {
  let [x0, y0, x1, y1] = r;
  const near = wordsOf(info).filter((q) => q.y1 >= r[1] - 4 && q.y0 <= r[3] + 4); // 贴着边的也算，留出一点空隙
  for (const { x0: l, x1: right, y0: t, y1: d } of near) {
    // 有的 PDF 一个词一段文字：同一行里紧挨着的文字从框外开始，也算正文
    const prose = l <= x0 - 4 || near.some((q) => q.x0 <= x0 - 4 && q.x1 > x0 - 20 && Math.abs(q.y0 + q.y1 - t - d) < 4);
    if (!prose || right < x0 || l > x1) continue;
    const at = ((t + d) / 2 - r[1]) / (r[3] - r[1]);
    if (at < 0.4) y0 = Math.max(y0, d + 5);
    else if (at > 0.6) y1 = Math.min(y1, t - 3);
  }
  return y1 - y0 > 6 ? [x0, y0, x1, y1] : r;
}

/** 重新编译后批注的位置由 SyncTeX 给出，只精确到源码行；在其中找到当初选中的原文，缩小到那几个字。 */
const exactRects = (info, a) => (info.textReady ? once(info, `${a.kind}|${a.rects}|${a.file}:${a.line_start}-${a.line_end}|${textNow(a)}`, () => findRects(info, a)) : a.rects);

function findRects(info, a) {
  if (a.kind === "region" && ui.objects.some((o) => o.kind === "equation" && o.file === a.file && o.line_start === a.line_start && o.line_end === a.line_end)) {
    return a.rects.map((r) => trimFrame(info, r));
  }
  if (a.kind === "region" || !textNow(a)) return a.rects;
  const pb = info.el.getBoundingClientRect(), nodes = spansIn(info, a.rects).map((w) => w.node);
  const { text, map } = squash(nodes.map((n) => n.data), true), rects = [];
  const parts = textNow(a).split(FORMULA).map((t) => squash([t], true).text).filter(Boolean), sure = parts.filter((t) => t.length >= 8); // 两个公式之间的“和”到处都有，不单独找
  for (const want of sure.length ? sure : parts) {
    const hits = allMatches(text, want);
    let span = hits.length === 1 ? [hits[0], hits[0] + want.length] : ui.view && !hits.length ? withGaps(text, want) : null;
    if (!span && !hits.length && want.length > 20) { // 句子跨到下一页：取这一页上的开头部分
      let lo = 20, hi = want.length;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (text.includes(want.slice(0, m))) lo = m; else hi = m - 1; }
      if (text.endsWith(want.slice(0, lo))) span = [text.length - lo, text.length];
    }
    if (!span) {
      const seen = rectsInLines(info, a, want);
      if (seen) { rects.push(...seen); continue; }
    }
    if (!span) return Object.assign([...a.rects], { vague: text.length > want.length * 1.6 }); // 找不到或有歧义：只知道在这几行里
    const r = document.createRange(), from = map[span[0]], to = map[span[1] - 1];
    r.setStart(nodes[from[0]], from[1]);
    r.setEnd(nodes[to[0]], to[1] + 1);
    rects.push(...mergeLineRects([...r.getClientRects()].filter((x) => x.width > 0).map((x) => clientRectToPdf(x, pb, info.scale, info.size))));
  }
  if (rects.length && textNow(a).includes(FORMULA)) {
    for (const o of ui.objects) if (o.kind === "equation" && o.page === info.num && o.file === a.file && o.line_start >= a.line_start && o.line_end <= a.line_end) rects.push(trimFrame(info, o.bbox));
  }
  const out = !rects.length ? a.rects : parts.length > 1 ? mergeLineRects(rects, 0.5, 30) : rects; // 中间隔着行内公式的连起来
  return a.note === "rewritten" && rects.length > 3 ? Object.assign([...out], { vague: true }) : out; // 原句改写了，只知道在这一段里：不把整段涂满
}

/** 按眼睛看到的先后，在 a 所在的几行里找 want：文字层里公式的各个部件先后常和看到的不同。 */
function rectsInLines(info, a, want) {
  const lines = linesOf(info).filter((l) => a.rects.some((r) => l.y1 > r[1] - 1 && l.y0 < r[3] + 1 && l.x1 > r[0] - 6 && l.x0 < r[2] + 6));
  const { text, map } = squash(lines.map((l) => l.text), true), hits = allMatches(text, want);
  const span = hits.length === 1 ? [hits[0], hits[0] + want.length] : hits.length ? null : byEnds(text, want);
  if (!span) return null;
  const part = new Map();
  for (const [l, i] of map.slice(...span)) { const p = part.get(l); if (p) p[1] = i + 1; else part.set(l, [i, i + 1]); }
  const out = [...part].map(([l, [from, to]]) => lineRect(info, lines[l], from, to)).filter(Boolean);
  return out.length ? out : null;
}

/** 评论某处修改的批注，以及 AI 按批注改好的地方，标在那处修改上：{ 批注 id: { page, rects } }。源码行的位置在表格里会带上旁边的单元格。 */
function changeSpots() {
  const out = new Map();
  if (ui.cmp?.data?.build_id !== ui.loaded) return out;
  for (const [id, cs] of changeComments(hunks())) {
    if (!cs.length) continue;
    const p = posOf(hunks().find((h) => h.id === id))[0];
    if (p?.rects.length) for (const c of cs) out.set(c.id, p);
  }
  for (const [id, cs] of changeReasons(hunks())) {
    const ps = cs.length ? posOf(hunks().find((h) => h.id === id)) : [];
    for (const c of cs) {
      if (!handled(c) || c.change || c.anchor.kind === "region" || !ps[0]?.rects.length) continue;
      const had = out.get(c.id), more = had && ps.find((p) => p.page === had.page); // 一条批注改了好几处：同一页上的都标
      if (!had) out.set(c.id, { page: ps[0].page, rects: [...ps[0].rects] });
      else if (more) had.rects.push(...more.rects);
    }
  }
  return out;
}

let spotMemo = { from: [], map: new Map() };
/** 连着修改的批注标在哪里。批注、对比结果或页面变了才重新算。 */
function spots() {
  const from = [ui.state?.comments, ui.cmp?.data, ui.loaded, ui.viewPos, ui.viewCmp];
  if (from.some((x, i) => x !== spotMemo.from[i])) spotMemo = { from, map: changeSpots() };
  return spotMemo.map;
}

const starts = new WeakMap(), textAt = (num) => ui.pages[num - 1]?.side || null;
/** 批注或修改从哪一行开始：{ page, rect, n }，n 为阅读次序。重新编译后，批注的位置只精确到源码里的一段，一段可能跨栏、跨页：在读出的文字里找到原文才知道确切的地方。 */
function startOf(x) {
  const a = isHunk(x) ? placeOf(x) : spots().get(x.id) || x.anchor;
  if (!a?.page || !a.rects?.length) return null;
  const own = textAt(a.page), next = textAt(a.page + 1), had = starts.get(a);
  if (had?.own === own && had.next === next) return had;
  const order = (r, ls) => (ls ? rank(ls, r) : (ui.twoColumn && r[0] > ui.pages[0]?.size[0] * 0.48 ? 1e4 : 0) + r[1]);
  const rect = a.rects.reduce((p, r) => (order(r, own) < order(p, own) ? r : p)), at = { own, next, page: a.page, rect, n: order(rect, own) };
  if (a === x.anchor && a.kind !== "region" && own && textNow(a)) {
    const near = own.filter((l) => a.rects.some((r) => l.y1 > r[1] - 1 && l.y0 < r[3] + 1 && l.x1 > r[0] - 6 && l.x0 < r[2] + 6)), want = textNow(a);
    const put = (ls, k, page) => { const l = ls[k.line]; Object.assign(at, { page, rect: [l.x0 + ((l.x1 - l.x0) * k.from) / l.text.length, l.y0, l.x1, l.y1] }); at.n = rank(page === a.page ? own : next, at.rect); };
    const here = startOn(near, want, { gaps: !!ui.view, part: true }), there = !here && next && !mentions(own, want) ? startOn(next, want) : null;
    if (here) put(near, here, a.page);
    else if (there) put(next, there, a.page + 1);
  }
  starts.set(a, at);
  return at;
}

let reading = null;
/** 有批注、有修改的那几页，在后台先把文字读出来，不用等画出页面。 */
async function readStarts() {
  const nums = new Set(comments().flatMap((c) => (c.anchor?.page ? [c.anchor.page, c.anchor.page + 1] : [])));
  for (const h of hunks()) if (placeOf(h)) nums.add(placeOf(h).page);
  const need = ui.pages.filter((p) => nums.has(p.num) && !p.side);
  if (!need.length || reading === ui.pages) return;
  reading = ui.pages;
  for (const p of need) {
    await sideLines(p);
    if (reading !== ui.pages) return;
  }
  reading = null;
  renderLists();
  drawPages(ui.pages);
}

/** 一行里第 from 到 to 个字符的位置。 */
function lineRect(info, l, from, to) {
  const at = l.map.slice(from, to).filter(Boolean);
  if (!at.length) return null;
  const pb = info.el.getBoundingClientRect(), r = document.createRange();
  let x0 = Infinity, x1 = -Infinity;
  for (const [n, k] of [at[0], at.at(-1)]) {
    r.setStart(info.nodes[n], k);
    r.setEnd(info.nodes[n], k + 1);
    const q = clientRectToPdf(r.getBoundingClientRect(), pb, info.scale, info.size);
    x0 = Math.min(x0, q[0]);
    x1 = Math.max(x1, q[2]);
  }
  return [x0, l.y0, x1, l.y1];
}

/** 译文里选中的那一句在这一页上的位置；boxes 是它所在段落的外框。还没画出文字时为 null。 */
function sentenceRects(num, boxes, text) {
  const info = ui.pages.find((p) => p.num === num), own = info ? linesOf(info) : [];
  const i = own.findIndex((l) => boxes.some((r) => (l.y0 + l.y1) / 2 > r[1] - 1 && (l.y0 + l.y1) / 2 < r[3] + 1 && l.x0 >= r[0] - 3 && l.x1 <= r[2] + 3));
  if (i < 0) return null;
  const near = ui.pages.filter((p) => Math.abs(p.num - num) === 1 && !p.side); // 前后页还没读完：这时找会认错相似的句子
  if (near.length) {
    Promise.all(near.map(sideLines)).then(() => { if (ui.pages.includes(info) && near.every((p) => p.side)) drawPages([info]); });
    return null;
  }
  const chain = chainOf(info), spans = findSentence(chain.lines, chain.first + i, chain.links, text);
  if (!spans) return null;
  const rects = spans.filter((s) => !s.formula && chain.lines[s.line].page === num).map((s) => lineRect(info, chain.lines[s.line], s.from, s.to)).filter(Boolean);
  rects.first = chain.lines[spans[0]?.line]?.page === num; // 句子从这一页开始
  return rects;
}

/** 批注的句子跨页时，落在相邻的这一页上的那部分。a 是批注的位置（在前一页或后一页）。 */
function acrossRects(info, a) {
  const home = ui.pages.find((p) => p.num === a.page), dir = info.num - a.page;
  if (!home || Math.abs(dir) !== 1 || !textNow(a) || !info.textReady) return [];
  const there = home.textReady ? linesOf(home) : home.side;
  if (!there?.length) {
    if (!there) sideLines(home).then(() => { if (home.side?.length && ui.pages.includes(info)) drawPages([info]); });
    return [];
  }
  return once(info, `across${home.textReady}|${a.page}|${a.file}:${a.line_start}-${a.line_end}|${textNow(a)}`, () => findAcross(info, a, there, dir));
}

function findAcross(info, a, there, dir) {
  const own = linesOf(info), out = [];
  for (const part of textNow(a).split(FORMULA)) {
    for (const s of restOnPage(part, there.map((l) => l.text), own.map((l) => l.text), dir)) {
      const r = lineRect(info, own[s.line], s.from, s.to);
      if (r) out.push(r);
    }
  }
  if (textNow(a).includes(FORMULA) && a.line_start) {
    for (const o of ui.objects) if (o.kind === "equation" && o.page === info.num && o.file === a.file && o.line_start >= a.line_start && o.line_end <= a.line_end) out.push(trimFrame(info, o.bbox));
  }
  return out;
}

function drawComments(info) {
  info.exact = new Map();
  info.away = new Set(); // 句子跨页、便签在另一页上的批注
  for (const c of pageComments()) {
    const a = c.anchor, spot = spots().get(c.id), home = startOf(c)?.page;
    const away = !spot && a?.rects && a.kind !== "region" ? acrossRects(info, a) : [];
    if (away.length) { if (home !== info.num) info.away.add(c.id); info.exact.set(c.id, away); }
    else if (home !== info.num || (!spot && a.page !== home)) continue;
    const state = `${c.status === "resolved" ? " done" : handled(c) ? " handled" : ""}${ui.active === c.id ? " active" : ""}`;
    const wide = spot ? spot.rects : c.change ? a.rects.filter((r) => r[2] - r[0] >= 12) : [];
    if (!away.length) info.exact.set(c.id, wide.length ? mergeLineRects(wide, 0.5, 60, middle(info)) : exactRects(info, a)); // 表格单元格间的零碎空白不标
    const rects = info.exact.get(c.id), kind = a.kind === "region" ? " region" : rects.vague ? " vague" : "";
    for (const r of rects) info.overlay.append(box(`hl${kind}${state}`, r, { "data-id": c.id }));
    for (const part of rects.vague ? splitBlocks(mergeLineRects(rects, 0, 60)) : []) { // 说不准是哪几个字：在这一段旁边画一道
      const x = Math.min(...part.map((r) => r[0])) - 5;
      info.overlay.append(box(`hl-bar${state}`, [x, Math.min(...part.map((r) => r[1])), x + 2.5, Math.max(...part.map((r) => r[3]))], { "data-id": c.id }));
    }
  }
  if (ui.draft) {
    for (const r of ui.draft.page === info.num ? ui.draft.rects : ui.draft.object ? [] : acrossRects(info, { page: ui.draft.page, selected_text: ui.draft.text })) info.overlay.append(box("hl pending-new", r));
  }
}

/** 改动：左侧竖线。修订稿里增删的文字已排在正文中；排不出修订稿时，在文本层中找出新增的文字和删除处。 */
function drawChanges(info) {
  info.bars = []; // 竖线的位置：开着译文时，点竖线看修改
  const calmed = info.calmed || new Set();
  info.calmed = new Set();
  const bars = [];
  info.sheet.querySelectorAll(".settled").forEach((n) => n.remove());
  if (ui.cmp?.data?.build_id !== ui.loaded) return; // 对比结果已更新、页面还没换上：位置对不上，先不画
  for (const h of hunks()) {
    for (const pos of posOf(h)) {
      if (pos.page !== info.num || !pos.rects.length) continue;
      const wide = pos.rects.filter((r) => r[2] - r[0] >= 12), rects = wide.length ? wide : pos.rects; // 表格单元格间的零碎空白不标
      const act = ui.active === h.id ? " active" : "", kept = (isKept(h) || isGoing(h)) && !act;
      if (settled(h)) { // 放在文字下面、标记之外单独一层：和纸面混合，只去掉颜色，字还在
        for (const r of mergeLineRects(rects, 0.5, 60, middle(info))) info.sheet.append(box(`settled${calmed.has(h.id) ? "" : " now"}`, [r[0] - 1, r[1] - 1, r[2] + 1, r[3] + 2]));
        info.calmed.add(h.id);
      }
      for (const part of splitBlocks(mergeLineRects(rects, 0, 60, middle(info)))) { // 跨栏或带脚注的，每一块各画一条
        const y0 = Math.min(...part.map((r) => r[1])), y1 = Math.max(...part.map((r) => r[3]));
        const x = barLeft(info, columnLeft(info, part));
        info.bars.push({ h, rect: [x - 5, y0 - 1, x + 7, y1 + 1] });
        bars.push({ rect: [x, y0 - 1, x + 2.5, y1 + 1], cls: `chg-bar${act}${kept ? " kept" : ""}`, hid: h.id });
      }
      if (kept || !showMarks()) continue;
      if (ui.view && !act) continue;
      for (const r of mergeLineRects(rects, 0.5, 60, middle(info))) info.overlay.append(box(`chg-line${act}`, [r[0] - 2, r[1] - 1, r[2] + 2, r[3] + 1], { "data-hid": h.id }));
      if (!ui.view) markWords(info, h, spansIn(info, rects));
    }
  }
  joinBars(bars.map((b) => b.rect));
  for (const b of bars) info.overlay.append(box(b.cls, b.rect, { "data-hid": b.hid }));
}

const norm = (s) => s.replace(/\\[a-zA-Z]+\*?/g, " ").replace(/[{}$~%&\\^_]/g, " ").replace(/\s+/g, "");

/** 落在这些矩形内的文字片段。同时看水平范围：双栏论文中同一高度还有另一栏的文字。 */
const spansIn = (info, rects) => wordsOf(info).filter((w) => rects.some((q) => w.y1 > q[1] - 1 && w.y0 < q[3] + 1 && w.x1 > q[0] - 6 && w.x0 < q[2] + 6));

const middle = (info) => (ui.twoColumn ? info.size[0] / 2 : 0);

/** 竖线的左边：离文字 9 点；左边还有一栏时放在两栏空隙的正中，不贴着人家的行尾。 */
function barLeft(info, left) {
  const ends = wordsOf(info).filter((q) => q.x1 > left - 16 && q.x1 < left - 3).map((q) => q.x1);
  return Math.max(2, ends.length ? (Math.max(...ends) + left) / 2 - 1.25 : left - 9);
}

/** 改动所在那几行文字的左边缘。改动常在行中间，竖线要画到栏的左侧，不能压在字上，也不能越到左边一栏。 */
function columnLeft(info, rects) {
  let x = Math.min(...rects.map((r) => r[0]));
  const y0 = Math.min(...rects.map((r) => r[1])), y1 = Math.max(...rects.map((r) => r[3])), mid = info.size[0] / 2;
  const near = wordsOf(info).filter((q) => q.y1 > y0 - 14 && q.y0 < y1 + 14).sort((a, b) => b.x1 - a.x1);
  // 同一行里连着的文字。表格的列间距较宽，也算连着；但页面正中的空隙可能是双栏的栏间距，不跨过去
  for (const q of near) {
    const gap = q.x1 < mid && x > mid ? 8 : 60;
    if (q.y1 > y0 + 1 && q.y0 < y1 - 1 && q.x0 < x && q.x1 > x - gap) x = q.x0;
  }
  const beside = linesOf(info).filter((q) => q.y1 > y0 - 14 && q.y0 < y1 + 14 && q.x0 < x && q.x0 > x - 24 && q.x1 > x + 24); // 段首缩进：与上下行对齐
  return Math.min(x, ...beside.map((q) => q.x0));
}

function markWords(info, h, words) {
  // 改动行范围内的文本层文字，去掉空白后逐字对应回文本节点
  const chars = [];
  for (const { node, text: t } of words) for (let i = 0; i < t.length; i++) if (!/\s/.test(t[i])) chars.push({ node, i, c: t[i] });
  if (!chars.length) return;
  const pb = info.el.getBoundingClientRect();
  const text = chars.map((x) => x.c).join("");
  let cur = 0;
  const rectsOf = (a, b) => {
    const r = document.createRange();
    r.setStart(chars[a].node, chars[a].i);
    r.setEnd(chars[b - 1].node, chars[b - 1].i + 1);
    return [...r.getClientRects()].filter((x) => x.width > 0);
  };
  for (const part of wordDiff(h.old_text || "", h.new_text || "")) {
    const want = norm(part.text);
    if (part.op === "eq") {
      const tail = want.slice(-12); // 只用末尾几个字定位，避免公式、命令等对不上
      if (!tail) continue;
      const k = text.indexOf(tail, cur);
      if (k >= 0) cur = k + tail.length;
      continue;
    }
    if (part.op === "ins") {
      if (!want || want.length > 80) continue;
      const k = text.indexOf(want, cur);
      if (k < 0) continue;
      for (const r of rectsOf(k, k + want.length)) {
        info.overlay.append(box("chg-ins", clientRectToPdf(r, pb, info.scale, info.size), { "data-hid": h.id }));
      }
      cur = k + want.length;
      continue;
    }
    if (!want || cur >= chars.length) continue; // 删除：在删除处画红色标记，单击可看被删的文字
    const r = rectsOf(cur, cur + 1)[0];
    if (!r) continue;
    const p = clientRectToPdf(r, pb, info.scale, info.size);
    info.overlay.append(box("chg-del", [p[0] - 1, p[1] - 1, p[0] + 0.4, p[3] + 1], { "data-hid": h.id, "data-deleted": part.text.trim().slice(0, 200) }));
  }
}

// ---------- 页边批注 ----------
const SVGNS = "http://www.w3.org/2000/svg";

const badge = (c) => el("span", { class: `badge st-${c.status} ${asks(c) ? "asks" : ""}`, text: label(c) });

function balloon(c) {
  const last = c.replies.at(-1), active = ui.active === c.id, full = active && inNote();
  const editing = full && ui.editing === c.id, since = ui.fresh?.id === c.id ? Math.round(performance.now() - ui.fresh.at) : 1e4;
  const b = el("div", { class: `balloon st-${c.status}${c.review ? " review" : ""}${active ? " active" : ""}${since < 900 ? " fresh" : ""}`, style: since < 900 ? `--since:-${since}ms` : null, "data-id": c.id, tabindex: "0" },
    c.status !== "pending" || asks(c) ? el("div", { class: "b-head" }, badge(c),
      handled(c) && !full ? el("button", { type: "button", class: "b-ok", title: "改得没问题，标为已解决", onclick: () => closeComment(c).catch(fail) }, icon("check"), "确认") : null) : null,
    c.review ? el("div", { class: "rv-from", text: reviewLabel(c.review) }) : null,
    ...(editing ? editForm(c) : [el("div", { class: "b-body" }, full ? replyButton(c, 0) : null, ...talk(c.body))]),
    ...(full ? [commentThread(c, true, true)] : [last ? el("div", { class: `b-reply ${last.actor}` }, who(c, last, true), ...talk(last.text)) : null]),
    full && c.review && !editing ? responseBox(c, true) : null,
    ...(full && !editing ? commentActions(c) : []));
  const pick = () => select(c.id, { scrollList: true, note: true });
  b.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!full && !ev.target.closest("button, textarea")) pick();
  });
  b.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && ev.target === b) { ev.preventDefault(); pick(); } });
  b.addEventListener("mouseenter", () => toggleHover(c.id, true));
  b.addEventListener("mouseleave", () => toggleHover(c.id, false));
  return b;
}

function toggleHover(id, on) {
  for (const n of document.querySelectorAll(`#pages :is(.hl, .hl-bar, .leader, .tr-spot, .balloon)[data-id="${id}"]`)) n.classList.toggle("hover", on);
}

/** 指到论文里划过的字：页边的那条便签跟着亮，反过来也一样。 */
let pointed = null;
function pointAt(id) {
  if (id === pointed) return;
  if (pointed) toggleHover(pointed, false);
  pointed = id;
  if (id) toggleHover(id, true);
}

/** 页边的便签：内容在这里重写，位置由 arrange 来排。seen：这一页看得见，拿掉的便签淡出，不是突然没有。 */
function fillNotes(info, seen = false) {
  const { row, margin, left, leaders } = info;
  if (ui.composing && row.contains(document.activeElement)) { ui.listsStale = true; return; } // 输入法组字期间不重建
  const refocus = focusMark(), items = [], had = seen && ui.margins && !calm.matches ? [margin, left].flatMap((side) => [...side.children].map((n) => [side, n])) : [];
  margin.replaceChildren();
  left.replaceChildren();
  leaders.replaceChildren();
  if (ui.slip?.info === info) leaders.append(ui.slip.line);
  info.notes = [];
  row.style.minHeight = "";
  if (!ui.margins) return;
  for (const c of pageComments()) {
    const r = info.exact.get(c.id)?.[0];
    if (r && !info.away.has(c.id)) items.push({ id: c.id, on: ui.active === c.id, node: balloon(c), rect: r, gap: 0, get y() { return this.low ?? (c.anchor.kind === "region" ? r[1] - 3 / info.scale : r[3]); } }); // 框选的：引线接着方框的上边走，从两行字之间过去
  }
  for (const n of info.trNotes || []) if (n.first) items.push({ id: n.id, tr: true, node: n.node(), rect: n.rects[0], y: n.y, gap: n.para ? 6 : 0 });
  for (const side of [left, margin]) {
    const own = inRows(items.filter((it) => (side === left) === onLeft(info, it.rect))), was = noteAt.get(info.num);
    for (const it of own) {
      it.line = leader(it.id);
      const old = was?.get(it.id), hold = () => { if (!it.on) ui.held = { id: it.id, y: parseFloat(it.node.style.top) / info.scale }; };
      it.node.addEventListener("click", (ev) => { if (!ev.target.closest("button, textarea")) hold(); }, true);
      it.node.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && ev.target === it.node) hold(); }, true);
      if (old) { it.node.style.top = old.top; it.line.setAttribute("d", old.d); } // 已经在那儿的，从原来的位置滑过去
      side.append(it.node);
      leaders.append(it.line);
      if (it.on) it.line.classList.add("active");
      if (side === margin && inLeftColumn(info, it.rect)) it.line.classList.add("across"); // 窗口窄，左栏的也只能放右边：引线横穿右栏的文字，画淡些
      if (!it.tr) continue;
      it.on = it.node.classList.contains("active");
      it.line.classList.add("tnote");
      it.line.classList.toggle("active", it.on);
      if (side === margin && info.trNotes.some((n) => n.rects.some((r) => r[0] > it.rect[2] && r[1] < it.y && r[3] > it.y))) it.line.classList.add("across"); // 横穿右栏的文字：画淡些
      it.node.addEventListener("mouseenter", () => toggleHover(it.id, true));
      it.node.addEventListener("mouseleave", () => toggleHover(it.id, false));
    }
    if (own.length) info.notes.push({ side, items: own });
    const open = own.find((it) => it.on);
    if (open) { grown.disconnect(); grown.observe(open.node); }
  }
  for (const [side, n] of had) {
    if (items.some((it) => it.id === n.dataset.id)) continue;
    n.classList.add("gone");
    n.inert = true;
    side.append(n);
    vanish(n);
  }
  muffle(info);
  refocus();
}

const noteAt = new Map(); // 各页便签上次排在哪里：{ 页码: { 编号: { top, d } } }

function leader(id) {
  const line = document.createElementNS(SVGNS, "path");
  line.classList.add("leader");
  if (id) line.dataset.id = id;
  return line;
}

/** 便签各有多高。译文长：到下一张之前有多少地方就显示几行，至少三行；点开看全。 */
function measure(info) {
  const high = info.size[1] * info.scale;
  for (const { items } of info.notes) {
    const long = items.some((it) => it.tr), read = () => { for (const it of items) it.h = it.node.offsetHeight; };
    if (long) items.forEach((it, i) => { if (it.tr) it.node.style.setProperty("--lines", Math.max(3, Math.floor((((items[i + 1]?.y ?? info.size[1]) - it.y) * info.scale - 27) / 22))); });
    read();
    for (const lines of long ? [3, 2, 1] : []) { // 这一页放不下：先各少显示几行
      if (items.reduce((a, it) => a + it.h + 8, -8) <= high) break;
      for (const it of items) if (it.tr) it.node.style.setProperty("--lines", lines);
      read();
    }
  }
}

/** 从后往前排：下一页的便签排在哪里，决定了这一页的可以往下伸多远。 */
function arrangeAll(pages) {
  for (const p of [...pages].reverse()) {
    arrange(p);
    const over = ui.pages[p.num - 2];
    if (over?.spill && !pages.includes(over)) arrange(over);
  }
}

/** 按现在的比例把便签排好：挨着各自的文字，互不重叠，给正在用的纸条让出地方。引线沿文字下缘走，不穿过文字：文字 → 页边 → 便签。 */
function arrange(info) {
  const page = info.el.offsetLeft, wide = info.el.offsetWidth, high = info.el.offsetHeight, slip = ui.slip?.info === info ? ui.slip : null, seen = new Map();
  let over = 0, open = false;
  const off = info.row.getBoundingClientRect().top - $("viewer").getBoundingClientRect().top + $("viewer").scrollTop, crisp = (y) => Math.round(y + off) + 0.5 - off; // 引线正好占一行像素，不发虚
  info.spill = false;
  for (const isLeft of [true, false]) {
    const own = info.notes.find((n) => (n.side === info.left) === isLeft), all = [...(own?.items || [])];
    if (slip?.left === isLeft) all.splice(all.filter((it) => it.y < slip.y).length, 0, slip);
    if (!all.length) continue;
    const pinned = slip?.left === isLeft ? slip : all.find((it) => it.on); // 正在用的这一张不动，别的让开
    const want = (it) => (it === slip ? slip.top : it === pinned ? openAt(info, it) : it.y * info.scale - 19);
    let at = all.indexOf(pinned), free = 0, tops;
    if (at >= 0 && pinned !== slip) open = true;
    const stack = (limit) => { tops = stackNotes(all.map(want), all.map((it) => it.h), { pin: at, limit }); };
    const moved = () => at >= 0 && Math.abs(tops[at] - want(pinned)) > 1, end = () => tops.at(-1) + all.at(-1).h;
    stack(high);
    if (moved() || end() > high) { free = spare(info, isLeft); stack(high + free); info.spill = end() > high; }
    if (pinned === slip) {
      if (moved()) stack(Infinity); // 纸条在页面最下面：别的便签可以排到页面以外，不能压着它
      while (at > 0 && moved()) { all.splice(at - 1, 2, slip, all[at - 1]); at -= 1; stack(Infinity); } // 纸条上面排不下：最近的一张挪到纸条下面
    }
    const near = own ? own.side.offsetLeft + (isLeft ? own.side.offsetWidth : 0) : 0, edge = page + (isLeft ? -2 : wide + 2);
    all.forEach((it, i) => {
      const y = crisp(it.y * info.scale + 0.5), x = page + (isLeft ? it.rect[0] * info.scale - it.gap : it.rect[2] * info.scale + it.gap), end = it === slip ? slip.x : near;
      const turn = isLeft ? Math.max(edge, end) : Math.min(edge, end), d = `M${x},${y} L${turn},${y} L${end},${y > tops[i] + 8 && y < tops[i] + (it === slip || it.on ? it.h - 8 : 32) ? y : tops[i] + 20}`; // 差几个像素时直着过去，不拐小弯
      it.line.setAttribute("d", d);
      if (it === slip) return;
      it.node.style.top = `${tops[i]}px`;
      seen.set(it.id, { top: it.node.style.top, d });
    });
    over = Math.max(over, end() - high - free);
  }
  if (!open && ui.sight?.num === info.num) ui.sight = null;
  noteAt.set(info.num, seen);
  info.row.style.minHeight = over > 0 ? `${high + over}px` : ""; // 批注比页面长、下面也没有空地时撑开，不压到下一页的批注
}

/** 这一侧的便签还能往下伸多远：页与页之间，和下一页页边空着的地方。 */
function spare(info, isLeft) {
  const next = ui.pages[info.num], own = next?.notes.find((n) => (n.side === next.left) === isLeft), at = noteAt.get(info.num + 1);
  if (!next || next.size[0] !== info.size[0]) return 0; // 下一页更宽，会压到它
  const first = own ? Math.min(...own.items.map((it) => parseFloat(at?.get(it.id)?.top ?? it.y * next.scale - 19))) : next.size[1] * next.scale;
  return Math.max(0, PAGE_GAP + first - 14);
}
const PAGE_GAP = 26; // 和样式里 #pages 的 gap 一样

/** 屏幕上现在是这一页的哪一段。 */
function inView(info) {
  const v = $("viewer"), vb = v.getBoundingClientRect(), top = vb.top + (gliding ? landing - v.scrollTop : 0) - info.row.getBoundingClientRect().top;
  return { num: info.num, from: (top + 8) / info.scale, to: (top + vb.height - 14) / info.scale };
}

/** 展开的便签放在哪里：直接点它的，就在原地拿起来；从论文、列表、键盘过来的，对着它的文字。整张都要看得见，页面不用动。
 *  展开那一刻屏幕上是这一页的哪一段，记下来，之后滚动时它不会跟着跑。 */
function openAt(info, it) {
  if (ui.sight?.id !== it.id || ui.sight.num !== info.num) {
    ui.sight = { id: it.id, ...inView(info), y: ui.held?.id === it.id ? ui.held.y : null, at: it.y };
    ui.held = null;
  } else if (Math.abs(it.y - ui.sight.at) > 0.5) { // 重新编译后文字挪了地方：便签跟着挪同样多
    const d = it.y - ui.sight.at;
    Object.assign(ui.sight, { at: it.y, from: ui.sight.from + d, to: ui.sight.to + d, y: ui.sight.y === null ? null : ui.sight.y + d });
  }
  const { from, to } = ui.sight, s = info.scale, y = ui.sight.y === null ? it.y * s - 19 : ui.sight.y * s;
  return to < 0 || from > info.size[1] ? y : Math.max(from * s, Math.min(y, to * s - it.h)); // 这一页不在屏幕上时不管
}

/** 在便签里越写越长：整张仍然看得见，别的便签接着让。 */
const grown = new ResizeObserver((all) => {
  const node = all.at(-1).target, info = ui.pages.find((p) => p.row.contains(node)), it = info?.notes.flatMap((n) => n.items).find((x) => x.node === node);
  if (!it || !node.offsetHeight || Math.abs(node.offsetHeight - it.h) < 1) return;
  it.h = node.offsetHeight;
  if (node.contains(document.activeElement) && ui.sight) Object.assign(ui.sight, inView(info));
  arrange(info);
});

// ---------- 纸条的位置 ----------
/** 版心的左右边：这一页的文字最靠边到哪里。纸条可以盖住版心以外的白边。 */
function inkEdge(info) {
  const ls = linesOf(info);
  return ls.length ? [Math.min(...ls.map((l) => l.x0)), Math.max(...ls.map((l) => l.x1))] : [info.size[0] * BLANK, info.size[0] * (1 - BLANK)];
}

/** 写批注、看修改的纸条放在页边，和选中的那一行同高，正文一个字都不挡；页边放不下才落到文字下面。 */
const RULED = 22; // 右边留给滚动条旁的位置图，纸条不压在上面
function placeSlip(pop, info, rects, width) {
  const v = $("viewer"), vb = v.getBoundingClientRect(), pb = info.el.getBoundingClientRect(), s = info.scale, [ink0, ink1] = inkEdge(info);
  const r = rects.reduce((a, b) => (b[1] < a[1] ? b : a)), left = onLeft(info, r), far = Math.max(r[2], ink1);
  const [from, to] = left ? [vb.left + 12, pb.left + ink0 * s - 14] : [pb.left + far * s + 14, vb.left + v.clientWidth - RULED];
  const w = Math.min(width, to - from), beside = w >= 290;
  pop.classList.toggle("beside", beside);
  if (!beside) { dropSlip(pop); placePop(pop, info, rects, width); return; }
  const x = left ? Math.max(from, Math.min(to - w, pb.left - 26 - w)) : Math.min(to - w, Math.max(from, pb.right + 26));
  pop.style.width = `${w}px`;
  if (ui.slip && ui.slip.pop !== pop) dropSlip(ui.slip.pop);
  const ahead = gliding ? landing - v.scrollTop : 0; // 页面还在滑：按停下来以后看得见的地方算
  const line = ui.slip?.line || leader(), h = pop.offsetHeight, top = Math.max(vb.top + ahead + 8, pb.top - 40, Math.min(pb.top + r[3] * s - 19, vb.bottom + ahead - h - 14)); // 整张都看得见，页面不用动
  if (ui.slip && ui.slip.info !== info) { const old = ui.slip.info; ui.slip = null; arrange(old); }
  line.classList.add("active");
  line.classList.toggle("chg", pop.id === "chg-pop");
  info.leaders.append(line);
  pop.style.left = `${x - vb.left + v.scrollLeft}px`;
  pop.style.top = `${top - vb.top + v.scrollTop}px`;
  const row = info.row.getBoundingClientRect();
  ui.slip = { pop, info, rects, width, left, rect: r, y: r[3], h, top: top - row.top, x: (left ? x + w : x) - row.left, gap: 0, line };
  arrange(info);
}

/** 缩放、改变栏宽或纸条变高之后，重新放好。 */
function replaceSlip() {
  const p = ui.slip;
  if (p && !p.pop.hidden) return placeSlip(p.pop, p.info, p.rects, p.width);
  for (const [pop, d] of [[$("composer"), ui.draft], [$("chg-pop"), ui.pop]]) {
    const info = d && !pop.hidden && ui.pages.find((q) => q.num === (d.page ?? d.num));
    if (info) placeSlip(pop, info, d.rects, d.width || 340);
  }
}

function dropSlip(pop) {
  if (ui.slip?.pop !== pop) return;
  const { info, line } = ui.slip;
  ui.slip = null;
  line.remove();
  if (ui.pages.includes(info)) arrange(info);
}

/** 放在文字下方，并保持在视口宽度内。 */
function placePop(pop, info, rects, maxWidth) {
  const viewer = $("viewer"), vb = viewer.getBoundingClientRect(), pb = info.el.getBoundingClientRect();
  const width = Math.min(maxWidth, viewer.clientWidth - 16);
  const left = pb.left - vb.left + viewer.scrollLeft + Math.min(...rects.map((r) => r[0])) * info.scale;
  pop.style.width = `${width}px`;
  pop.style.top = `${pb.top - vb.top + viewer.scrollTop + Math.max(...rects.map((r) => r[3])) * info.scale + 10}px`;
  pop.style.left = `${Math.min(Math.max(left, viewer.scrollLeft + 8), viewer.scrollLeft + viewer.clientWidth - width - (width < viewer.clientWidth - 40 ? RULED : 8))}px`;
}

function revealPop(pop) {
  const fb = pop.getBoundingClientRect(), vb = $("viewer").getBoundingClientRect();
  if (fb.bottom > vb.bottom) $("viewer").scrollBy({ top: fb.bottom - vb.bottom + 16, behavior: "smooth" });
}

// ---------- 修改：查看、保留、撤回 ----------
function showChangePop(h, info, reveal = true) {
  const pop = $("chg-pop"), pos = posOf(h).find((p) => p.page === info?.num);
  if (!pos?.rects.length) return;
  // 修订已经排在正文里时不重复改前改后，只给按钮和修改的缘由
  const said = sideHidden() ? changeComments(hunks()).get(h.id) : [], refocus = focusMark(), talk = sideHidden() ? changeThread(h, said) : null; // 右侧开着时，讨论在那边
  const asking = !!talk?.querySelector("textarea"), beside = (c) => ui.margins && showNotes() && info.exact?.has(c.id) && !info.away.has(c.id); // 批注的便签就在旁边，不用再写一遍
  // 修订稿的表格里只排新的内容，旧的在这里看
  const [from, to] = h.new_lines || [], inTable = ui.objects.some((o) => o.kind === "table" && o.file === h.file && from <= o.line_end && Math.max(from, to) >= o.line_start);
  pop.replaceChildren(...[factsLine(h)].filter(Boolean), ...(ui.view && !inTable ? [] : [diffNode(h)]), ...changeReasons(hunks()).get(h.id).filter((c) => !beside(c)).map((c) => reasonLine(c, true)), el("div", { class: "row" }, ...changeButtons(h), el("span", { class: "grow" }),
    asking ? null : commentButton(h)), ...(talk?.children.length ? [talk] : []));
  pop.hidden = false;
  ui.pop = { id: h.id, num: info.num, rects: pos.rects, width: 340, said: new Set(said.map((c) => c.id)) };
  muffle(info);
  refocus();
  placeSlip(pop, info, pos.rects, 340);
  if (reveal && ui.slip?.pop !== pop) revealPop(pop);
}

/** 对这处修改的评论已经写在纸条里：旁边那张便签先隐去，不说两遍。 */
function muffle(info) {
  const said = !$("chg-pop").hidden && ui.pop?.num === info.num ? ui.pop.said : null;
  for (const n of info.row.querySelectorAll(".balloon, .leader")) n.classList.toggle("told", !!said?.has(n.dataset.id));
}

function hideChangePop() {
  if ($("chg-pop").hidden) return;
  $("chg-pop").hidden = true;
  for (const n of document.querySelectorAll("#pages .told")) n.classList.remove("told");
  dropSlip($("chg-pop"));
  setTimeout(catchUp, 0);
}

/** 列表刷新时（例如 AI 回复了），开着的小窗也跟着更新。 */
function refreshPop() {
  if ($("chg-pop").hidden || !ui.pop || !sideHidden()) return;
  const h = hunks().find((x) => x.id === ui.pop.id), info = ui.pages.find((p) => p.num === ui.pop.num);
  if (h && ui.active === h.id) showChangePop(h, info, false);
}

const commentButton = (h) => el("button", { type: "button", class: "comment quiet", text: "评论", title: "想换个写法，或问为什么这么改（C）", onclick: () => startComment(h) });

/** 评论写在右侧的修改卡片里，和这处修改的讨论放在一起。 */
function startComment(h) {
  const was = ui.active;
  ui.active = h.id;
  ui.commenting = keyOf(h);
  const info = sideHidden() && ui.pages.find((p) => p.num === posOf(h)[0]?.page);
  if (info) { // 右侧收着：就在页面上写，不展开、不缩放
    redraw([was, h.id]);
    showChangePop(h, info);
    return $("chg-pop").querySelector("textarea")?.focus({ preventScroll: true });
  }
  hideChangePop();
  setTab("changes");
  showSide(true);
  redraw([was, h.id]);
  const ta = document.querySelector(`#change-list [data-draft="chg:${ui.commenting}"]`);
  ta?.focus({ preventScroll: true });
  ta?.closest(".item").scrollIntoView({ block: "nearest" });
}

/** 每处修改下的评论：{ 修改 id: [批注] }。改动内容没变的直接对上；AI 按评论又改过一次的，按位置归到新的那处。 */
function changeComments(hs) {
  const out = new Map(hs.map((h) => [h.id, []])), byKey = new Map(hs.map((h) => [keyOf(h), h]));
  for (const c of openComments()) {
    if (!c.change) continue;
    const a = c.anchor;
    const h = byKey.get(keyOf(c.change)) || (a?.line_start && hs.find((x) => x.file === a.file && x.new_lines
      && x.new_lines[0] <= a.line_end && Math.max(...x.new_lines) >= a.line_start));
    if (h) out.get(h.id).push(c);
  }
  return out;
}

/** 每处修改是按哪几条批注改的：{ 修改 id: [批注] }。 */
function changeReasons(hs) {
  const out = new Map(hs.map((h) => [h.id, []])), done = handledIds(ui.cmp.data.between);
  for (const c of comments()) {
    if (done.has(c.id) && (c.status === "resolved" || handled(c))) for (const h of changesFor(c, hs)) out.get(h.id).push(c);
  }
  return out;
}

/** 平时一行，选中这处修改时展开 AI 的答复。 */
function reasonLine(c, active) {
  const said = active && c.replies.filter((r) => r.actor === "agent").at(-1);
  const box = el("div", { class: "why", title: `${c.id}，单击查看这条批注` }, el("div", { class: `why-ask${c.review ? " review" : ""}` }, el("span", { class: "who", text: "按批注改：" }), ...talk(c.body)),
    said ? el("div", {}, el("span", { class: "who", text: `${said.agent_name || "AI"}：` }), ...talk(said.text)) : null);
  box.addEventListener("click", (ev) => {
    if (!active || !window.getSelection().isCollapsed) return; // 先选中这处修改，再点才去看批注
    ev.stopPropagation();
    if (c.status === "resolved") $("show-closed").checked = true;
    select(c.id, { scrollList: true });
  });
  return box;
}

function changeThread(h, cs) {
  const box = el("div", { class: "chg-comments" });
  for (const c of cs) {
    const says = [{ actor: "author", text: c.body }, ...c.replies];
    const ul = el("ul", { class: "thread", title: `${c.id}，单击查看这条批注` }, ...says.map((r) => el("li", { class: r.actor },
      el("span", { class: "who", text: r.actor === "author" ? "你" : r.agent_name || "AI" }), ...talk(r.text))));
    ul.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (window.getSelection().isCollapsed) select(c.id, { scrollDoc: true, scrollList: true });
    });
    box.append(ul);
  }
  const key = keyOf(h);
  if (ui.commenting !== key) return box;
  const open = cs.filter((c) => c.status !== "resolved").at(-1), draft = `chg:${key}`;
  const ta = draftBox(draft, "", { rows: "2", "aria-label": "评论这处修改", placeholder: open ? "继续说" : "哪里不合适，想怎么改" });
  const done = () => { ui.commenting = null; ui.drafts.delete(draft); };
  const close = () => { done(); renderLists(); };
  const save = async () => {
    const text = ta.value.trim();
    if (!text || ui.saving) return;
    ui.saving = true;
    try {
      if (open) await api(`/api/comments/${open.id}/reply`, { text });
      else await api("/api/comments", { body: text, build: ui.cmp.data.build_id, change: { base: ui.cmp.data.base.sha, id: h.id } });
      done();
      await refresh(true);
    } finally { ui.saving = false; }
  };
  submitKeys(ta, save, close);
  box.append(ta, el("div", { class: "actions" }, act("评论", save, { class: "primary" }), act("取消", close)));
  return box;
}

function changeButtons(h) {
  const kept = isKept(h);
  return [
    el("button", { type: "button", class: `keep ${kept ? "undo" : ""}`, title: kept ? "重新标出这处修改" : "确认这处修改，不再标出（A）", onclick: () => keep(h) }, ...(kept ? ["取消保留"] : [icon("check"), "保留"])),
    el("button", { type: "button", class: "revert", title: "恢复成修改前的内容，其他修改不变（R）", disabled: aiRunning(), onclick: () => revert([h.id]) }, icon("undo"), "撤回"),
  ];
}

function saveKept() { store.set(`kept:${ui.projectRoot}`, [...ui.kept].slice(-2000)); }

/** 同一处内容不用决定两次。保留了按批注改的全部修改，那条批注就算确认了；反过来，确认一条批注，它的修改也就保留了。
 *  hs、cs 是作者点的那些，返回连带的：{ hunks, comments }。 */
function together(hs, cs) {
  const why = ui.cmp?.data ? changeReasons(hunks()) : new Map(), over = (c) => c.status === "resolved" || cs.includes(c);
  const more = hunks().filter((h) => !isKept(h) && !hs.includes(h) && why.get(h.id)?.some((c) => cs.includes(c)) && why.get(h.id).every(over));
  const kept = (h) => isKept(h) || hs.includes(h) || more.includes(h);
  return { hunks: more, comments: openComments().filter((c) => handled(c) && !cs.includes(c) && [...why].some(([, of]) => of.includes(c)) && hunks().every((h) => !why.get(h.id).includes(c) || kept(h))) };
}

/** 保留这几处修改，确认这几条批注，连同和它们连着的；提示里说清楚，可以一起撤销。 */
async function accept(hs, cs, said, more = together(hs, cs)) {
  const kept = [...hs, ...more.hunks], keys = kept.map(keyOf), marks = kept.map((h) => h.id), ids = [...cs, ...more.comments].map((c) => c.id), root = ui.projectRoot;
  for (const k of keys) ui.kept.add(k);
  saveKept();
  if (keys.length) markupSoon();
  const saved = ids.length ? commit((all) => all.map((c) => (ids.includes(c.id) ? { ...c, status: "resolved" } : c)), "/api/comments/resolve", { ids }, marks) : redraw(marks);
  const also = [more.hunks.length ? `${more.hunks.length} 处修改一并保留` : "", more.comments.length ? `${more.comments.length === 1 ? "对应的批注" : `${more.comments.length} 条批注`}一并确认` : ""].filter(Boolean).join("，");
  toast([said, also].filter(Boolean).join("，"), { undo: async () => {
    if (ui.projectRoot !== root) return;
    const at = sameHunks(kept, hunks());
    for (const k of [...keys, ...[...at.values()].map(keyOf)]) ui.kept.delete(k); // 旁边那处撤回过的，前后文变了，记的也变了
    saveKept();
    if (keys.length) markupSoon();
    try {
      if (ids.length) await post("/api/comments/undo", { ids });
      redraw();
      toast("已撤销", { more: true });
      const back = hs.length === 1 && !cs.length ? at.get(hs[0])?.id : cs.length === 1 && !hs.length ? cs[0].id : null;
      if (back) select(back, { scrollDoc: true, note: ui.at === "note" || !listShown() });
    } catch (e) { fail(e); }
  } });
  await saved;
}

function keep(h) {
  if (isGoing(h)) return;
  hideChangePop();
  if (isKept(h)) {
    ui.kept.delete(keyOf(h));
    saveKept();
    markupSoon();
    select(h.id);
    return;
  }
  const more = together([h], []), next = after(h, more);
  letGo();
  const go = () => accept([h], [], next ? "已保留" : pendingHunks().length > 1 ? "这一类都看完了" : "修改都看完了", more).catch(fail);
  if (!next) return go();
  hush(go);
  look(next);
}

/** 保留列出的全部；筛选时只动这一类。 */
function keepAll() {
  const hs = pendingHunks().filter((h) => matches(h));
  ui.active = null;
  hideChangePop();
  accept(hs, [], `已保留 ${hs.length} 处修改`).catch(fail);
}

/** 数字和引用改成了什么：排在每处修改的最前面，不用从长句里找。 */
function factsLine(h, most = 4) {
  if (!h.facts.length) return null;
  const short = (s) => (s.length > 40 ? `${s.slice(0, 40)}…` : s);
  return el("div", { class: "facts" }, ...h.facts.slice(0, most).map((f) => [f, (s) => short(f.kind === "math" ? plainMath(s) : s)]).map(([f, cut]) => el("span", {}, f.old ? (f.new ? null : "删去 ") : "新增 ", f.old ? el("del", {}, ...rich(cut(f.old))) : null,
    f.old && f.new ? " 改为 " : null, f.new ? el("ins", {}, ...rich(cut(f.new))) : null)),
  h.facts.length > most ? el("span", { class: "where", text: `另有 ${h.facts.length - most} 处` }) : null);
}

function setFilter(only) {
  Object.assign(ui.only, only);
  ui.active = null;
  hideChangePop();
  redraw();
  $("change-list").scrollTop = 0;
}

function renderFilter(hs) {
  if (hs.length && filtered() && !hs.some((h) => matches(h))) ui.only = { kind: null, section: null }; // 换了对比版本，这一类已经没有了
  $("change-filter").hidden = hs.length < 2;
  const chip = (kind, text, title) => {
    const of = hs.filter((h) => matches(h, { kind, section: ui.only.section })), n = of.filter(isOpen).length;
    return of.length || ui.only.kind === kind ? el("button", { type: "button", "data-kind": kind || "", "aria-pressed": String(ui.only.kind === kind), title, onclick: () => setFilter({ kind }) },
      text, el("span", { class: "n", text: n || "" })) : null;
  };
  $("filter-kinds").replaceChildren(...[chip(null, "全部", "列出全部修改"), ...HUNK_KINDS.map((k) => chip(...k))].filter(Boolean));
  const names = [...new Set(hs.map(sectionOf))], sec = $("filter-section");
  sec.hidden = ui.only.section === null && (names.length < 2 || hs.length < 10); // 改得不多时，从头看就行
  const options = ["全部章节", ...names.map((s) => `${sectionName(s)}（${hs.filter((h) => sectionOf(h) === s && isOpen(h)).length}）`)];
  if (document.activeElement !== sec) {
    sec.replaceChildren(...options.map((text, i) => el("option", { value: i ? names[i - 1] : "*", text })));
    sec.value = ui.only.section ?? "*";
  }
  $("hide-kept").checked = store.get("hideKept", false);
  $("hide-kept").parentElement.hidden = !hs.some(isKept);
  const n = hs.filter((h) => matches(h) && isOpen(h)).length, left = pendingHunks().length;
  $("change-progress").textContent = !left ? (hs.every(isKept) ? "都已保留" : "都看完了") : filtered() ? `${n} / ${left} 处待确认` : `${left} 处待确认`;
  $("btn-keep-all").hidden = $("btn-revert-all").hidden = !n;
  $("btn-keep-all").textContent = filtered() ? `保留这 ${n} 处` : "全部保留";
  $("btn-revert-all").textContent = filtered() ? "撤回这些" : "全部撤回";
}

/** 改动源码后重新编译；保持对比对象不变，方便接着看其余修改。 */
let saving = Promise.resolve();
async function changeSource(path, body, msg, { undo = () => changeSource("/api/undo", {}, "已撤销").catch(fail), done = null } = {}) {
  ui.base = ui.cmp?.data?.base.sha || ui.base;
  hideChangePop();
  const root = ui.projectRoot, mine = saving = saving.catch(() => {}).then(() => api(path, typeof body === "function" ? body() : body)); // 一次一次地写，后一次接着前一次的结果改
  try { await mine; } catch (e) {
    if (path === "/api/undo") undoing.past = undoing.past.filter((x) => !x.source); // 别处又改过，更早的几步也撤不了
    throw e;
  }
  if (root !== ui.projectRoot) return;
  ui.edits++;
  done?.();
  toast(msg, path === "/api/undo" ? { more: true } : { undo, source: true });
  if (ui.building) ui.building.again = true; // 正在编译的可能没赶上这次：编完再编一遍
  await build();
}

/** 撤回这几处，马上去看下一处。不用等编译，可以接着撤回别的。 */
async function revert(ids) {
  const hs = hunks().filter((h) => ids.includes(h.id) && !isGoing(h)), one = hs.length === 1 && hs[0], job = { edit: Infinity, off: false }, earlier = [...ui.going];
  if (!hs.length) return; // 正在撤回，又按了一次
  const spotted = one && startOf(one), next = one && after(one, { hunks: hs, comments: [] }), at = ui.at === "note" || !listShown();
  const giveBack = () => { // 没撤成，或撤销了：颜色还给它，回到这一处
    job.off = true;
    for (const [id, of] of ui.going) if (of === job) ui.going.delete(id);
    const h = one && sameHunks([one], hunks()).get(one);
    if (!h) {
      if (inSight(spotted) === false) goTo(spotted.page, spotted.rect[1], 1 / 3, true); // 编译好才回到页面上：先翻到那里
      return redraw();
    }
    redraw([h.id]);
    select(h.id, { scrollDoc: true, note: at });
  };
  if (!one || ui.active === one.id) letGo();
  for (const h of hs) ui.going.set(h.id, job);
  const { build_id, base } = ui.cmp.data;
  const saved = changeSource("/api/revert", () => ({ build: build_id, base: base.sha, hunks: hs.map((h) => h.id), done: earlier.filter(([, of]) => !of.off).map(([id]) => id) }),
    one ? "已撤回这处修改" : `已撤回 ${hs.length} 处修改`, {
      done: () => { job.edit = ui.edits; },
      undo: () => changeSource("/api/undo", {}, "已撤销", { done: () => {
        if (one) { letGo(); ui.back = one; }
        giveBack();
      } }).catch(fail),
    });
  if (next) {
    hush(() => redraw(hs.map((h) => h.id)));
    look(next);
  } else redraw(hs.map((h) => h.id));
  try { await saved; } catch (e) { giveBack(); fail(e); }
}

async function revertAll() {
  const ids = pendingHunks().filter((h) => matches(h)).map((h) => h.id);
  if (await ask(`撤回 ${ids.length} 处修改？`, "这些地方会恢复成修改前的内容，已保留的修改不受影响。撤回后可以撤销。", "全部撤回", true)) await revert(ids);
}

// ---------- 直接改源码 ----------
async function openEditor() {
  const d = ui.draft;
  if (!d) return;
  if ($("composer-body").value.trim() && !(await ask("放弃正在写的批注？", "批注还没有保存。", "放弃，改源码", true))) return;
  try {
    const { source } = await api("/api/source/locate", { page: d.page, rects: d.rects, text: d.text, build: ui.loaded, view: ui.view, ...(d.object ? { object: d.object } : {}) });
    const info = ui.pages.find((p) => p.num === d.page);
    cancelComposer();
    showEditor(source);
    placePop($("editor"), info, d.rects, 640);
    const at = source.said ? source.text.indexOf(source.said) : -1;
    if (at >= 0 && source.said.length < source.text.length) pointInEditor(at, at + source.said.length);
    revealPop($("editor"));
  } catch (e) { $("composer-error").textContent = e.message; }
}

function showEditor(source, note = "") {
  const ta = $("editor-text");
  ui.edit = source;
  $("editor-where").textContent = place(source.file, source.line_start, source.line_end);
  $("editor-where").title = source.file;
  $("editor-note").textContent = note;
  ta.value = source.text;
  $("editor").hidden = false;
  $("editor-code").scrollTop = 0;
  paintEditor();
  ta.focus({ preventScroll: true });
}

/** 给源码上墨色；花括号没有配对的当场标出来，不用等到编译失败。 */
function paintEditor() {
  const parts = inked($("editor-text").value, /\.bib$/i.test(ui.edit.file)), bad = parts.filter((p) => p.kind === "bad").length;
  $("editor-ink").replaceChildren(...parts.map((p) => (p.kind ? el("i", { class: p.kind, text: p.text }) : p.text)), "\u200b"); // 末尾的空行也要占高度
  $("editor-error").textContent = bad && !($("editor-note").textContent && $("editor-text").value === ui.edit.text) ? `有 ${bad} 个花括号没有配对` : "";
}

/** 源码框里第 from 到 to 个字符。 */
function spanInEditor(from, to) {
  const r = document.createRange(), walk = document.createTreeWalker($("editor-ink"), NodeFilter.SHOW_TEXT);
  const seek = (k) => { walk.currentNode = walk.root; let at = 0; while (walk.nextNode()) { const n = walk.currentNode.data.length; if (k <= at + n) return [walk.currentNode, k - at]; at += n; } return [$("editor-ink"), 0]; };
  r.setEnd(...seek(to));
  r.setStart(...seek(from));
  return r;
}
/** 输入法正在组的字：画线标出来。输入框自己的字是透明的，它画的线看不见。 */
function inkComposing(ev) {
  const ta = $("editor-text");
  if (ev.type === "compositionstart") ui.imeAt = ta.selectionStart;
  if (window.Highlight) CSS.highlights.delete("editor-ime");
  if (ev.type !== "input") return;
  paintEditor();
  if (ev.isComposing && ev.data && window.Highlight) CSS.highlights.set("editor-ime", new Highlight(spanInEditor(ui.imeAt, ui.imeAt + ev.data.length)));
}
/** 源码框里的这几个字符，滚到看得见的地方。 */
function rangeInEditor(from, to) {
  const box = $("editor-code"), r = spanInEditor(from, to), y = r.getBoundingClientRect().top - box.getBoundingClientRect().top;
  if (y < 0 || y > box.clientHeight - 60) box.scrollTop += y - box.clientHeight / 3;
  return r;
}
function markInEditor(from, to) {
  $("editor-text").setSelectionRange(from, to);
  rangeInEditor(from, to);
}
/** 指出在论文里选的是哪几个字：光标放在前面，那几个字衬上黄底，动手改了就褪掉。不直接选中，免得一打字整句没了。 */
function pointInEditor(from, to) {
  $("editor-text").setSelectionRange(from, from);
  const r = rangeInEditor(from, to);
  if (window.Highlight) CSS.highlights.set("editor-said", new Highlight(r));
}

/** 编译失败：把出错的那几行打开，在这里改；TeX 停下的那个词先选中。 */
async function fixError() {
  const e = ui.state.last_build?.errors?.[0], v = $("viewer"), pop = $("editor");
  if (!e?.file || !pop.hidden) return;
  const { source } = await api("/api/source/locate", { near: { file: e.file, line: e.line } });
  if (ui.draft && !writing()) closeComposer();
  const said = plainly(e.message, e.near), where = source.line_end > source.line_start ? `第 ${e.line} 行：` : "";
  showEditor(source, said ? `${where}${said}（${e.message.replace(/[.\s]+$/, "")}）` : `${where}${e.message}`);
  const w = Math.min(640, v.clientWidth - 24);
  Object.assign(pop.style, { width: `${w}px`, left: `${v.scrollLeft + (v.clientWidth - w) / 2}px`, top: `${v.scrollTop + 14}px` });
  const lines = source.text.split("\n"), k = e.line - source.line_start, line = lines[k] ?? "", near = (e.near || "").replace(/^\.{3}/, "");
  const parts = inked(source.text, true), bad = /\.bib$/i.test(e.file) ? parts.findIndex((p) => p.kind === "bad") : -1;
  if (bad >= 0) { // 报的是读不下去的那一行，漏了括号的在前面
    const head = parts.slice(0, bad).map((p) => p.text).join(""), end = source.text.indexOf("\n", head.length);
    $("editor-note").textContent = `第 ${source.line_start + head.split("\n").length - 1} 行：大括号没有合上（${e.message.replace(/[.\s]+$/, "")}）`;
    return markInEditor(head.length, end < 0 ? source.text.length : end);
  }
  const from = lines.slice(0, k).reduce((n, l) => n + l.length + 1, 0), end = near && line.includes(near) ? line.indexOf(near) + near.length : line.length;
  markInEditor(from + (near ? Math.max(0, line.lastIndexOf("\\", end - 1), line.lastIndexOf(" ", end - 1) + 1) : 0), from + end);
}

/** 收起一个框，焦点立刻交还页面：浏览器要到下一帧才放手，紧接着按的 Ctrl+Z 会落空。 */
function shut(box) {
  box.hidden = true;
  if (box.contains(document.activeElement)) document.activeElement.blur();
}

function closeEditor() {
  shut($("editor"));
  catchUp();
}

/** 取消或按 Esc。改过的可以撤销，不用先问，和写批注时一样。 */
function cancelEditor() {
  const src = ui.edit, text = $("editor-text").value, note = $("editor-note").textContent, { left, top, width } = $("editor").style;
  ui.shelf = text === src.text ? null : () => {
    if (writing()) return;
    hideToast();
    if (ui.draft) closeComposer();
    showEditor(src, note);
    Object.assign($("editor").style, { left, top, width });
    $("editor-text").value = text;
    paintEditor();
    revealPop($("editor"));
  };
  closeEditor();
  if (ui.shelf) toast("没有保存对源码的修改", { undo: ui.shelf, brief: true });
}

async function saveEditor(ev) {
  ev.preventDefault();
  const src = ui.edit, text = $("editor-text").value;
  if (text === src.text) return closeEditor();
  try {
    await changeSource("/api/source", { file: src.file, line_start: src.line_start, line_end: src.line_end, expected: src.text, text }, "已保存",
      { done: () => { $("editor").hidden = true; } });
  } catch (e) { $("editor-error").textContent = e.message; }
}

// ---------- AI ----------
async function openAiSetup() {
  const { command, wsl } = await api("/api/ai/setup");
  const show = (id, text) => $(id).replaceChildren(...text.split(/(--\S+)/).map((x, i) => (i % 2 ? el("span", { text: x }) : x)));
  show("ai-cmd-install", `${command} skill --install`);
  show("ai-cmd-skill", `${command} skill`);
  show("ai-cmd-ssh", `ssh windows '${command} skill --for-ssh windows' | sh`);
  $("ai-wsl").hidden = !wsl;
  if (wsl) show("ai-cmd-wsl", `${wsl} skill --install`);
  $("ai-dialog").showModal();
}

/** 这条批注正展开在眼前：回复会直接出现在那里，不用再提示。 */
function facing(id) {
  if (document.hidden) return false;
  if (!$("chg-pop").hidden && ui.pop?.said.has(id)) return true;
  return ui.active === id && [...document.querySelectorAll(`.balloon.active[data-id="${id}"], #comment-list .item.active[data-id="${id}"]`)].some((n) => {
    const b = n.getBoundingClientRect(), v = $("viewer").getBoundingClientRect();
    return b.height && b.bottom > v.top + 24 && b.bottom < innerHeight + 8 && b.left < innerWidth;
  });
}

/** AI 随时可能用命令行回复：有新回复时提示一声。 */
function noticeReplies(before) {
  if (!before) return;
  const old = new Map(before.map((c) => [c.id, c.replies.length]));
  const fresh = comments().filter((c) => old.has(c.id) && c.replies.length > old.get(c.id) && c.replies.at(-1).actor === "agent" && !facing(c.id));
  if (!fresh.length) return;
  const last = fresh[0].replies.at(-1), ids = fresh.map((c) => c.id);
  const go = () => { // 几条就一条条看过去，看完最后一条才收起
    const left = ids.filter((id) => comments().some((c) => c.id === id)), id = left[(left.indexOf(ui.active) + 1) % left.length];
    if (left.length) visit(left);
    if (!left.length || id === left.at(-1)) hideToast();
  };
  toast(fresh.length === 1 ? rich(`${last.agent_name || "AI"} 回复了：${oneLine(last.text, true)}`) : `AI 回复了 ${fresh.length} 条批注`, { go });
  if (document.hidden) document.title = "AI 回复了你 - ProofTeX";
}

function renderAi() {
  const a = ui.state.ai, running = a?.status === "running";
  $("ai-bar").hidden = !a || (!running && (store.get("aiHidden") === a.finished
    || (a.version && git()?.commits?.length && git().commits[0].short !== a.version))); // 之后又有新版本：这条结果已过时
  if (!a) return;
  $("ai-bar").className = a.status;
  $("rail-ai").hidden = $("ai-bar").hidden;
  $("rail-ai").className = a.status;
  $("rail-ai").title = running ? `${a.agent} 正在修改稿件` : `${a.agent} 已交回，点击看说明`;
  $("ai-title").textContent = running ? `${a.agent} 正在修改稿件` : a.version ? `${a.agent} 改完了` : `${a.agent} 没有改动稿件`;
  $("ai-time").textContent = fmtSeconds((running ? Date.now() / 1000 : a.finished) - a.started);
  $("ai-stop").hidden = !running;
  $("ai-close").hidden = running;
  const text = $("ai-text");
  if (running) { text.textContent = a.ids.length ? `处理 ${a.ids.length} 条批注，回复和修改会陆续出现。` : "改好后这里会自动更新。"; return; }
  const said = el("p", { class: ui.aiOpen === a.finished ? "open" : "" }, ...talk(`${a.summary}${/[。.！!？?]$/.test(a.summary) ? "" : "。"}`));
  text.replaceChildren(said);
  if (said.scrollHeight > said.clientHeight + 2) text.append(el("button", { type: "button", class: "link", text: "看全部", onclick: () => { ui.aiOpen = a.finished; renderAi(); } }));
  const left = a.questions.filter((id) => openComments().some((c) => c.id === id && asks(c)));
  if (left.length) text.append(el("button", { type: "button", class: "ai-ask", title: left.length > 1 ? "点一下看一条，再点看下一条" : "", onclick: () => visit(left) }, `${left.length} 条批注等你回复`, icon("next")));
}

/** AI 刚交回：直接带作者去看结果。 */
function aiFinished() {
  const a = ui.state.ai;
  if (!a) { ui.aiSeen = null; return; }
  if (a.status === "running") { ui.aiSeen = a.started; return; }
  if (ui.aiSeen !== a.started || writing()) return; // 页面打开前就已交回的，不打扰；正在写批注的，写完再带过去
  ui.aiSeen = null;
  if (document.hidden) document.title = "AI 改完了 - ProofTeX";
  if (a.version && hunks().length) {
    setTab("changes");
    if (!narrow()) showSide(true); // 这时要看 AI 的说明，并逐处取舍
    ui.active = null;
    look(listedHunks()[0] || sortedHunks()[0]);
  } else setTab("comments");
}

// ---------- 右侧：批注 / 修改 两个页签 ----------
function setTab(tab, draw = true) {
  for (const t of ["comments", "changes", "translation"]) {
    $(`tab-${t}`).classList.toggle("on", t === tab);
    $(`tab-${t}`).setAttribute("aria-selected", String(t === tab));
    $(`panel-${t}`).hidden = t !== tab;
  }
  if (tab === "translation") fulltext.opened();
  if (draw && ui.pages.length) sideChanged();
}

/** 右侧换了页签，或者开了、收了：选中的那条便签里带不带回复框要跟着变；译文页一开一关，论文里标出的段落也跟着变。 */
const sideChanged = () => renderOverlays(!$("panel-translation").hidden || document.querySelector(".tr-mark") ? null : [ui.active]);

const narrow = () => window.innerWidth <= 960;

const sideHidden = () => document.body.classList.contains("side-hidden");
const listShown = () => !sideHidden() && !$("panel-comments").hidden;
/** 选中的批注在页边便签里处理，还是在右侧列表里处理：从哪里点开，就在哪里；回复框只出现一处。 */
const inNote = () => !listShown() || (ui.at === "note" && ui.margins);
const focusDraft = (key) => document.querySelector(`${inNote() ? "#pages" : "#sidebar"} [data-draft="${key}"]`)?.focus();

/** 右侧平时收成窄条：批注的内容已经写在页边，不必再占一栏。keep：作者自己点的，下次照旧。 */
function showSide(on, keep = false) {
  if (keep && !narrow()) store.set("panel", on);
  if (sideHidden() === !on) return;
  document.body.classList.toggle("side-hidden", !on);
  if (on && crowded()) document.body.classList.add("left-hidden");
  if (on && !$("panel-translation").hidden) fulltext.opened();
  if (on && ui.state) renderAi(); // 收着的时候量不出说明有没有显示全
  sideChanged(); // 论文的大小由 ResizeObserver 跟上
}

/** 刚打开稿件：还没有批注时展开，里面写着怎么用。 */
function firstSide() {
  document.body.classList.toggle("side-hidden", narrow() || !(store.get("panel") ?? !comments().length));
  document.body.classList.toggle("left-hidden", narrow() || !(store.get("left") ?? window.innerWidth >= 1600));
  if (crowded()) document.body.classList.add("left-hidden");
}

// ---------- 两侧栏的开关和宽度 ----------
const WIDTH = { left: { css: "--left-w", def: 288, min: 200, max: 520 }, side: { css: "--side-w", def: 372, min: 300, max: 760 } };
const ROOM = 460; // 中间至少给论文留这么宽
const leftHidden = () => document.body.classList.contains("left-hidden");
const sideWidth = (k) => store.get(`width.${k}`) ?? WIDTH[k].def;
const crowded = () => !narrow() && !leftHidden() && !sideHidden() && window.innerWidth - $("left").offsetWidth - $("sidebar").offsetWidth < ROOM;

/** 两栏边线正中的按钮：开着时收起，收起时打开。 */
function edges() {
  for (const [id, off, name, open, shut] of [["edge-left", leftHidden(), "左侧栏", "prev", "next"], ["edge-side", sideHidden(), "右侧栏", "next", "prev"]]) {
    const b = $(id).querySelector("button"), label = `${off ? "打开" : "收起"}${name}`;
    if (b.title === label) continue;
    b.title = label;
    b.setAttribute("aria-label", label);
    b.setAttribute("aria-expanded", String(!off));
    b.querySelector("use").setAttribute("href", `#i-${off ? shut : open}`);
  }
}

/** 左侧的章节。keep：作者自己点的，下次照旧。 */
function showLeft(on, keep = false) {
  if (keep && !narrow()) store.set("left", on);
  if (leftHidden() === !on) return;
  document.body.classList.toggle("left-hidden", !on);
  if (on && (crowded() || narrow())) document.body.classList.add("side-hidden"); // 放不下两栏：留刚打开的这一栏
  if (on) {
    loadProgress().catch(() => {});
    $("out-list").querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }
  if (narrow()) renderOverlays();
}

function setWidth(k, w) {
  const { css, min, max } = WIDTH[k], other = k === "left" ? $("sidebar") : $("left");
  const room = narrow() ? window.innerWidth * 0.92 : window.innerWidth - other.offsetWidth - ROOM;
  const px = Math.round(Math.max(min, Math.min(max, room, w)));
  document.documentElement.style.setProperty(css, `${px}px`);
  const bar = $(`split-${k}`);
  for (const [a, v] of [["min", min], ["max", max], ["now", px]]) bar.setAttribute(`aria-value${a}`, v);
  return px;
}

/** 侧栏边上的拖动条：论文的大小边拖边跟着变；拖到很窄就关上。 */
function splitter(id, k, dir, close) {
  const bar = $(id), panel = bar.parentElement;
  let from = null;
  const commit = (w) => store.set(`width.${k}`, setWidth(k, w));
  bar.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    from = { x: ev.clientX, w: panel.offsetWidth, now: panel.offsetWidth, moved: false };
    bar.setPointerCapture(ev.pointerId);
    document.body.classList.add("resizing");
  });
  bar.addEventListener("pointermove", (ev) => {
    if (!from) return;
    from.now = from.w + (ev.clientX - from.x) * dir;
    from.moved ||= Math.abs(ev.clientX - from.x) > 2;
    if (from.moved) setWidth(k, from.now);
  });
  const end = (ev) => {
    if (!from) return;
    const { w, now, moved } = from;
    from = null;
    document.body.classList.remove("resizing");
    if (!moved) return;
    if (ev.type === "pointercancel") { setWidth(k, w); return; }
    if (now < WIDTH[k].min * 0.6) { setWidth(k, w); close(); } else commit(now);
  };
  for (const t of ["pointerup", "pointercancel", "lostpointercapture"]) bar.addEventListener(t, end);
  bar.addEventListener("dblclick", () => commit(WIDTH[k].def));
  bar.addEventListener("keydown", (ev) => {
    const step = { ArrowLeft: -24, ArrowRight: 24 }[ev.key];
    if (!step) return;
    ev.preventDefault();
    ev.stopPropagation();
    commit(panel.offsetWidth + step * dir);
  });
  setWidth(k, sideWidth(k));
}

/** 记住焦点、光标在哪个输入框或便签上，返回重建之后放回去的函数。 */
function focusMark() {
  const a = document.activeElement, scope = a?.closest?.("#sidebar, #pages, #chg-pop"), key = a?.dataset?.draft;
  const id = !key && a?.matches(".item, .balloon") ? a.dataset.id : null;
  if (!scope || !(key || id)) return () => {};
  const sel = key && [a.selectionStart, a.selectionEnd];
  return () => {
    if (document.activeElement === a) return;
    const t = a.isConnected ? a : scope.querySelector(key ? `[data-draft="${key}"]` : `:is(.item, .balloon)[data-id="${id}"]`);
    t?.focus({ preventScroll: true });
    if (key) t?.setSelectionRange(...sel);
  };
}

/** 重建列表时保留正在输入的框、光标和滚动位置；输入法组字期间推迟到组字结束。 */
function renderLists() {
  if (ui.composing) { ui.listsStale = true; return; }
  const refocus = focusMark();
  const tops = ["comment-list", "change-list"].map((id) => { slide($(id)); return [id, $(id).scrollTop]; });
  const now = () => (ui.renumbered && ui.active ? $("change-list").querySelector(`.item[data-id="${ui.active}"]`) : null), at = now()?.getBoundingClientRect().top;
  renderCommentList();
  renderChangeList();
  for (const [id, top] of tops) $(id).scrollTop = top;
  if (at !== undefined && now()) $("change-list").scrollTop += now().getBoundingClientRect().top - at; // 上面少了几处，正在看的这张不动
  ui.renumbered = false;
  refocus();
  refreshPop();
}

function draftBox(key, initial, attrs) {
  const ta = el("textarea", { ...attrs, "data-draft": key, oninput: () => ui.drafts.set(key, ta.value) });
  ta.value = ui.drafts.get(key) ?? initial;
  return ta;
}

// ---------- 批注和修改在论文里的先后；J、K 逐处看 ----------
const isHunk = (x) => "kinds" in x;
const spot = (x) => {
  const at = startOf(x);
  return { x, page: at?.page, n: at?.n ?? 0, file: x.file || x.anchor?.file || "", line: x.new_lines?.[0] ?? x.anchor?.line_start ?? 0 };
};
const byPos = (a, b) => (a.page || 1e9) - (b.page || 1e9) || a.n - b.n || a.file.localeCompare(b.file) || a.line - b.line;
const inOrder = (xs) => xs.map(spot).sort(byPos).map((s) => s.x);
const sortedHunks = () => inOrder(hunks());

/** 右侧开着时走列表里的；收起时，页面上标出的批注和修改一起走。 */
function walk() {
  const cs = ui.reviewOnly && !sideHidden() ? reviews() : inOrder(visibleComments());
  if (sideHidden() && ui.margins) return inOrder([...(showNotes() ? cs : []), ...listedHunks().filter((h) => !isGoing(h))]);
  return $("panel-changes").hidden ? cs : listedHunks().filter((h) => !isGoing(h));
}

const look = (x, note = !listShown()) => { hideChangePop(); select(x.id, { scrollDoc: true, scrollList: true, note }); };

/** 接着选中的那处走；还没选中时，从刚才放下的地方，或正在读的地方开始。 */
function stepOn(dir) {
  const xs = walk(), n = xs.length;
  if (!n) return;
  let i = xs.findIndex((x) => x.id === ui.active);
  if (i >= 0 && !gliding && inSight(startOf(xs[i])) === false) i = -1; // 选中的那处已经滚出去了：看的是别处，从眼前开始
  if (i < 0) {
    const from = !ui.active && ui.left?.top === $("viewer").scrollTop ? ui.left.at : eyeAt(), next = xs.findIndex((x) => byPos(spot(x), from) > 0);
    i = dir > 0 ? (next < 0 ? n : next) - 1 : xs.findLastIndex((x) => byPos(spot(x), from) < 0) + 1;
  }
  look(xs[(i + dir + n) % n]);
}

/** 论文里的这一行离视口上边多远（像素）。 */
const depth = (at) => { const p = ui.pages[at.page - 1]; return p ? p.el.getBoundingClientRect().top + at.rect[1] * p.scale - $("viewer").getBoundingClientRect().top : 0; };
/** 看不看得见；没有位置的不知道。 */
const inSight = (at) => (at ? depth(at) > -20 && depth(at) < $("viewer").clientHeight : null);

/** 正在读的地方：眼前最上面的一行。 */
function eyeAt() {
  const { top } = $("viewer").getBoundingClientRect(), info = ui.pages.find((p) => p.el.getBoundingClientRect().bottom >= top) || ui.pages.at(-1);
  const y = info ? (top - info.el.getBoundingClientRect().top) / info.scale : 0;
  return { page: info?.num, n: info?.side ? rankBelow(info.side, y) : y, file: "", line: 0 };
}

/** 放下选中的，记住它在哪：再按 J 从这里接着走。 */
function letGo(at = null) {
  const x = [...hunks(), ...comments()].find((y) => y.id === ui.active);
  ui.left = x || at ? { at: at || spot(x), top: $("viewer").scrollTop } : null;
  ui.active = null;
}

/** 处理完一处接着看哪一处：次序和 J 一样，只看还等作者定的，跳过刚才连带处理掉的。 */
function after(x, { hunks: hs, comments: cs }) {
  const xs = [walk(), inOrder(isHunk(x) ? hunks() : comments())].find((l) => l.includes(x)) || [], i = xs.indexOf(x);
  return [...xs.slice(i + 1), ...xs.slice(0, i)].find((y) => (isHunk(y) ? isOpen(y) && !hs.includes(y) : handled(y) && !cs.includes(y)));
}

function listItem(cls, id, onselect, ...children) {
  const li = el("li", { class: `item ${cls} ${ui.active === id ? "active" : ""}`, "data-id": id, tabindex: "0" }, ...children);
  li.addEventListener("click", (ev) => {
    if (ev.target.closest("button, textarea, input") || !window.getSelection().isCollapsed) return; // 可以选中卡片里的文字复制
    onselect();
  });
  li.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && ev.target === li) onselect(); });
  return li;
}

const act = (text, fn, attrs = {}) => el("button", { type: "button", text, ...attrs, onclick: async () => { try { await fn(); } catch (e) { fail(e); } } });

function renderCommentList() {
  const all = comments(), nOpen = openComments().length;
  renderReviewBar();
  $("comment-count").textContent = $("rail-comment-count").textContent = nOpen || "";
  const ready = aiRunning() ? 0 : all.filter(handled).length;
  $("btn-close-all").hidden = !ready && nOpen < 2;
  $("btn-close-all").textContent = ready ? `确认已改的 ${ready} 条` : "全部解决";
  $("btn-close-all").dataset.handled = ready || "";
  $("ai-hint").hidden = !nOpen || aiRunning() || all.some((c) => c.replies.some((r) => r.actor === "agent")); // 用过一次就不再提示
  $("show-closed-box").hidden = all.length === nOpen;
  const cards = ui.reviewOnly ? reviewCards() : bySection(inOrder(visibleComments()), sectionAt, commentCard);
  if (cards.length) return fill($("comment-list"), cards);
  $("comment-list").replaceChildren(all.length
    ? el("li", { class: "guide done" }, emblem("check"), el("strong", { text: "批注都处理完了" }), "继续在 PDF 上选中文字，可以写新的批注。")
    : el("li", { class: "guide" }, el("strong", { text: "在 PDF 上写第一条批注" }),
      el("dl", {}, el("dt", {}, "选中", el("mark", { text: "一段文字" })), el("dd", { text: "直接写想怎么改" }),
        el("dt", {}, "点行首的 ", el("kbd", { text: "+" })), el("dd", { text: "自动选中这一整句" }),
        el("dt", { text: "指向图、表、公式" }), el("dd", { text: "批注整体" }),
        el("dt", {}, el("kbd", { text: "Alt" }), " 加拖动"), el("dd", { text: "框选任意区域" })),
      el("p", { style: "margin-top:14px", text: "写好后，直接对你的 AI 说“处理我的批注”。" })));
}

/** 在哪一节：目录里的第几项。第一节之前是 -1；不针对某一处的是 "all"。没有排进 PDF 的，按源码里的行数找。 */
function sectionAt(c) {
  const at = startOf(c), a = c.anchor;
  if (!at && !a?.file) return "all";
  if (!at) return ui.outline.findLastIndex((o) => o.file === a.file && o.line <= (a.line_start || 0));
  const { page } = at, own = textAt(page), n = (o) => (own ? rank(own, [o.x, o.y, o.x + 20, o.y + 10]) : (ui.twoColumn && o.x > ui.pages[0]?.size[0] * 0.48 ? 1e4 : 0) + o.y);
  return ui.outline.findLastIndex((o) => o.page < page || (o.page === page && n(o) <= at.n + (own ? 0.5 : 4))); // 读出文字后按第几行比，之前按高度比
}

/** 照论文的章节分开列：哪一节、第几页只写一次，翻了页再写。没有目录的稿件按页分。of：在哪一节；card(x, turn)：一条的卡片。 */
function bySection(xs, of, card) {
  let sec = null, page = null;
  return xs.flatMap((x) => {
    const at = (isHunk(x) ? placeOf(x)?.page : startOf(x)?.page) ?? 0, s = !ui.outline.length && of(x) !== "all" ? `p${at}` : of(x), head = s !== sec, turn = !head && at !== page;
    [sec, page] = [s, at];
    return [...(head ? [sectionHead(s, at)] : []), card(x, turn)];
  });
}

/** 批注卡片里会变的都写进 sig：少写一样，那一样变了卡片不会跟着变。turn：从这里起到了另一页。 */
const commentCard = (c, turn = false) => {
  const active = ui.active === c.id;
  return { make: () => renderComment(c, turn), sig: [c.id, uid(c), startOf(c)?.page, turn, !!ui.pages.length, ui.reviewOnly, active, active && inNote(), blank(c), ui.editing === c.id, ui.responding === c.id, ui.placing === c.id, ui.replyTo?.cid === c.id && ui.replyTo.id].join() };
};

function renderComment(c, turn) {
  const a = c.anchor || {}, active = ui.active === c.id, here = active && !inNote(), closed = c.status === "resolved";
  const idle = label(c) === STATUS.pending; // 待处理是常态，不必条条都写；有了变化的才标出来，一眼看得见
  const lies = a.page ? `第 ${startOf(c)?.page || a.page} 页` : a.file ? place(a.file, a.line_start) : c.change ? place(c.change.file) : "";
  const li = listItem([closed && "closed", c.review && "review", idle && "idle"].filter(Boolean).join(" "), c.id, () => select(c.id, { scrollDoc: true }),
    el("div", { class: "head" }, badge(c), c.review ? el("span", { class: "rv-no", text: reviewLabel(ui.reviewOnly ? { ...c.review, reviewer: "" } : c.review) }) : null, el("span", { class: "grow" }),
      blank(c) && !active ? el("span", { class: "resp-none", text: "还没写回复" }) : null,
      lies && (turn || ui.reviewOnly) ? el("span", { class: "where", title: a.file ? place(a.file, a.line_start) : "", text: lies }) : null));
  const quote = a.selected_text || (a.kind === "region" ? gist(a.source_text) : a.source_text) || "";
  if (c.change) li.append(diffNode(c.change));
  else if (quote) li.append(el("blockquote", {}, quote === a.selected_text && legible(quote) === quote ? quoteInto(el("span"), quote, startOf(c)?.page || a.page) : el("span", {}, ...printedLike(tidy(legible(quote))))));
  if (a.file && a.locate_status !== "ok" && !closed && !handled(c)) li.append(el("div", { class: "where", text: "这里的原文后来改动过，位置可能不准。" }));
  if (ui.editing === c.id && !(active && inNote())) {
    li.append(...editForm(c), ...(c.replies.length ? [commentThread(c, false)] : [])); // 就在原处改，往来还在下面
    return li;
  }
  li.append(el("div", { class: "body" }, here ? replyButton(c, 0) : null, ...talk(c.body)));
  if (handled(c) && a.note === "rewritten" && !c.change && active) li.append(el("div", { class: "now" }, el("span", { class: "who", text: "现在：" }), ...printedLike(legible(a.source_text || ""))));
  if (c.replies.length) li.append(commentThread(c, here));
  if (active) li.append(el("div", { class: "source", title: "对 AI 说起这条批注时可以用这个编号", text: [c.id, a.file && place(a.file, a.line_start)].filter(Boolean).join("，") }));
  if (c.review && (here || c.review.response)) li.append(responseBox(c, here));
  if (!active) return li;
  if (here) li.append(...commentActions(c));
  return li;
}

// ---------- 审稿意见 ----------
const reviewLabel = (r) => [r.reviewer, /^\d+$/.test(r.no) ? `意见 ${r.no}` : r.no || "总体评价"].filter(Boolean).join("，");
/** 最近一轮的审稿意见，按来信里的顺序。 */
const reviews = () => {
  const all = comments().filter((c) => c.review), last = Math.max(0, ...all.map((c) => c.review.round));
  return all.filter((c) => c.review.round === last);
};

function renderReviewBar() {
  const rs = reviews(), n = rs.filter((c) => c.review.response).length;
  if (!rs.length) ui.reviewOnly = false;
  $("review-bar").hidden = !rs.length;
  $("comment-tools").hidden = ui.reviewOnly;
  $("rv-all").setAttribute("aria-pressed", String(!ui.reviewOnly));
  $("rv-only").setAttribute("aria-pressed", String(ui.reviewOnly));
  $("rv-progress").textContent = rs.length ? `已回复 ${n} / ${rs.length}` : "";
  $("rv-progress").disabled = n === rs.length;
}

/** 这条还没写回复，而别的已经有写了的：这时才值得标出来，都没写时不必条条都说。 */
const blank = (c) => !!c.review && !c.review.response && reviews().some((x) => x.review.response);

/** 去下一条还没给审稿人写回复的：从选中的那条往后找，到底了从头来。 */
function nextBlank() {
  const rs = reviews(), i = rs.findIndex((c) => c.id === ui.active), c = [...rs.slice(i + 1), ...rs.slice(0, i + 1)].find((x) => !x.review.response);
  if (!c) return;
  ui.reviewOnly = true;
  showSide(true);
  look(c, false);
}

/** 按审稿人分组；解决了的也列着，回复还可以改。 */
function reviewCards() {
  let who = null;
  return reviews().flatMap((c) => {
    const name = c.review.reviewer || "审稿意见", head = c.review.reviewer !== who ? [{ sig: `from:${name}`, make: () => el("li", { class: "sec-head rv-head" }, el("span", { class: "name", text: name })) }] : [];
    who = c.review.reviewer;
    return [...head, commentCard(c)];
  });
}

/** 给审稿人的回复：AI 起草，作者可以直接改。 */
function responseBox(c, active) {
  const r = c.review, key = `resp:${c.id}`, box = el("div", { class: "resp" });
  const head = (text) => el("div", { class: "resp-head" }, "给审稿人的回复", text ? el("span", { class: "where", text }) : null);
  if (ui.responding === c.id && active) {
    const ta = draftBox(key, r.response || "", { rows: "7", "aria-label": "给审稿人的回复", placeholder: "写给审稿人看的话，会进回复信" });
    const stop = () => { ui.responding = null; ui.drafts.delete(key); redraw(); };
    const save = async () => {
      await api(`/api/comments/${c.id}/respond`, { text: ta.value.trim() });
      ui.responding = null;
      ui.drafts.delete(key);
      await refresh(true);
      redraw();
    };
    submitKeys(ta, save, stop);
    box.append(head(""), ta, el("div", { class: "actions" }, act("保存回复", save, { class: "primary" }), act("取消", stop)));
    return box;
  }
  box.append(head(!r.response ? "还没有写" : r.by === "author" ? "你写的" : `${r.agent || "AI"} 起草`));
  if (r.response) box.append(el("div", { class: "resp-text" }, ...talk(r.response)));
  if (r.where.length && active) box.append(el("div", { class: "where", title: r.where.map((w) => place(w.file, ...w.lines)).join("\n"), text: `回复信里会引用 ${r.where.length} 处改动后的文字` }));
  if (!active) return box;
  if (ui.placing === c.id) {
    box.append(el("div", { class: "resp-place" }, "在 PDF 上选中这条意见针对的文字，或点图、表、公式旁的按钮。", el("button", { type: "button", class: "quiet", text: "取消", onclick: () => { ui.placing = null; redraw(); } })));
    return box;
  }
  box.append(el("div", { class: "actions" }, act(r.response ? "改回复" : "自己写回复", () => { ui.responding = c.id; redraw(); focusDraft(key); }),
    act(c.anchor ? "重新标位置" : "标出位置", () => { ui.placing = c.id; if (narrow()) showSide(false); redraw(); toast("在 PDF 上选中这条意见针对的文字，按 Esc 取消"); }, { class: "quiet", title: "告诉 AI 这条意见说的是论文里的哪里；不标也可以" })));
  return box;
}

/** 正在给审稿意见找位置时，选中的地方不开批注框，直接标上。 */
async function placeReview({ page, rects, text, object }) {
  const id = ui.placing;
  ui.placing = null;
  window.getSelection()?.removeAllRanges();
  try {
    await api(`/api/comments/${id}/place`, { page, rects, text: text || "", build: ui.loaded, view: ui.view, ...(object ? { object } : {}) });
    toast("已标出位置");
  } catch (e) { fail(e); }
  await refresh(true);
  select(id);
}

function openReviewDialog() { // 上次拆好还没导入就关了的，接着核对
  $("rvd-paste").hidden = !!parts.length;
  $("rvd-check").hidden = !parts.length;
  $("rvd-error").textContent = "";
  $("rvd-round").checked = false;
  $("review-dialog").showModal();
  if (!parts.length) $("rvd-text").focus();
}

function openReviewAgain() { dropParts(); $("rvd-check").hidden = true; $("rvd-paste").hidden = false; $("rvd-text").focus(); }

let parts = [], cuts = []; // 拆出来、还没导入的 [{ reviewer, no, text }]；合并、去掉之前的样子
function dropParts() { parts = []; cuts = []; }

/** 合并到上一条，或去掉。可以一步步撤销。 */
function cutPart(i, merge) {
  cuts.push({ was: parts.map((x) => ({ ...x })), what: merge ? "撤销合并" : "撤销去掉", at: i });
  if (merge) parts[i - 1].text += `\n\n${parts[i].text}`;
  parts.splice(i, 1);
  renderParts(Math.min(merge ? i - 1 : i, parts.length - 1));
}
function uncutPart() {
  const c = cuts.pop();
  if (!c) return;
  parts = c.was;
  renderParts(c.at);
}

async function splitReview() {
  $("rvd-error").textContent = "";
  parts = (await api("/api/reviews/split", { text: $("rvd-text").value })).items;
  cuts = [];
  if (!parts.length) { $("rvd-error").textContent = "没有找到审稿意见，请先粘贴进来。"; return; }
  $("rvd-paste").hidden = true;
  $("rvd-check").hidden = false;
  $("rvd-round-box").hidden = !reviews().length;
  $("review-dialog").scrollTop = 0;
  renderParts();
}

/** at：焦点放到第几条上，键盘可以接着操作。 */
function renderParts(at = -1) {
  $("rvd-undo").hidden = !cuts.length;
  $("rvd-undo").textContent = cuts.at(-1)?.what || "";
  $("rvd-count").textContent = `拆成了 ${parts.length} 条。拆错的可以合并到上一条或去掉，文字也可以直接改。`;
  $("rvd-add").textContent = `导入这 ${parts.length} 条`;
  $("rvd-add").disabled = !parts.length;
  $("rvd-list").replaceChildren(...parts.map((x, i) => {
    const ta = el("textarea", { rows: String(Math.min(7, Math.max(2, Math.ceil(x.text.length / 75) + x.text.split("\n").length - 1))), "aria-label": reviewLabel(x), spellcheck: "false", oninput: () => { x.text = ta.value; } });
    ta.value = x.text;
    return el("li", {}, el("div", { class: "rvd-head" }, el("strong", { text: reviewLabel(x) }), el("span", { class: "grow" }),
      i ? el("button", { type: "button", class: "quiet", text: "合并到上一条", onclick: () => cutPart(i, true) }) : null,
      el("button", { type: "button", class: "quiet", text: "去掉", onclick: () => cutPart(i, false) })), ta);
  }));
  $("rvd-list").children[at]?.querySelector("button:last-child").focus({ focusVisible: false });
  $("rvd-list").children[at]?.scrollIntoView({ block: "nearest" });
}

async function addReviews() {
  const { added } = await api("/api/reviews", { items: parts, new_round: $("rvd-round").checked && !$("rvd-round-box").hidden });
  $("review-dialog").close();
  $("rvd-text").value = "";
  dropParts();
  ui.reviewOnly = true;
  ui.active = null;
  await refresh(true);
  setTab("comments");
  showSide(true);
  redraw();
  toast(added.length ? `已导入 ${added.length} 条。对你的 AI 说“处理审稿意见”就可以开始` : "这些意见之前已经导入过");
}

function openLetter() {
  const rs = reviews(), left = rs.filter((c) => !c.review.response).length;
  $("letter-info").textContent = left ? `共 ${rs.length} 条意见，还有 ${left} 条没有写回复，信里会用黄色标出。` : `共 ${rs.length} 条意见，都写了回复。`;
  $("letter-blank").hidden = !left;
  $("letter-dialog").showModal();
}

async function downloadLetter(format) {
  saveBlob(await api(`/api/letter?format=${format}`), "application/octet-stream", `${ui.state.project.name}-回复信.${format}`);
  $("letter-dialog").close();
}

/** 列表和便签都重画。ids：只有这几处变了，别的页不用动。 */
function redraw(ids = null) {
  if (hushed) { for (const x of ids || ["*"]) owed.add(x); return; }
  renderLists();
  renderOverlays(ids);
}

const speaker = (r) => r.name || (r.actor === "author" ? "你" : r.agent_name || "AI");
/** 批注里的某一句：0 是批注本身，其余是回复的 id。 */
const sayOf = (c, id) => (id === 0 ? { actor: "author", name: c.review ? c.review.reviewer || "审稿意见" : "", text: c.body } : c.replies.find((r) => r.id === id));
const quoted = (c, id) => { const r = sayOf(c, id); return r ? `${speaker(r)}：${oneLine(r.text).slice(0, 80)}` : ""; };

/** 这句是谁说的。便签（note）上字体和颜色已经分得清，名字只给读屏软件念；不止一个 AI 说过话时才写出来。 */
const who = (c, r, note) => el("span", { class: note && !r.name && (r.actor === "author" || new Set(c.replies.filter((x) => x.actor === "agent").map(speaker)).size < 2) ? "who aloud" : "who", text: speaker(r) });
/** 往来的各句；canReply：每句旁边有“回复”。指明了回复哪一句、又不是紧接着上一句的，写出那一句。 */
const commentThread = (c, canReply, note = false) => (c.replies.length ? el("ul", { class: "thread" }, ...c.replies.map((r, i) => {
  const about = r.reply_to !== null && r.reply_to !== (i ? c.replies[i - 1].id : 0) ? quoted(c, r.reply_to) : "";
  return el("li", { class: r.actor }, canReply ? replyButton(c, r.id) : null, who(c, r, note), about ? el("span", { class: "re", text: about }) : null, ...talk(r.text));
})) : null);

const replyButton = (c, id) => el("button", { type: "button", class: "re-btn", text: "回复", "aria-label": `回复这一句：${quoted(c, id)}`, onclick: () => {
  const was = ui.replyTo?.cid;
  ui.replyTo = { cid: c.id, id };
  redraw([was, c.id]);
  focusDraft(`reply:${c.id}`);
} });

/** 回复框：已有往来的批注一直显示，其余在点了某一句的“回复”之后出现。 */
function replyForm(c) {
  const to = ui.replyTo?.cid === c.id && sayOf(c, ui.replyTo.id) ? ui.replyTo.id : null;
  if (to === null && (!c.replies.length || c.status === "resolved")) return null;
  const key = `reply:${c.id}`, ta = draftBox(key, "", { rows: "2", placeholder: c.status === "resolved" ? "回复后会重新打开这条批注" : to === null && handled(c) ? "还不满意就写在这里，AI 会接着改" : to === null && asks(c) ? "回复 AI" : to === null ? "补充说明" : "回复这一句", "aria-label": "回复" });
  const stop = () => { ui.replyTo = null; redraw([c.id]); };
  const send = async () => {
    const text = ta.value.trim(), about = ui.replyTo;
    if (!text) return;
    ui.drafts.delete(key);
    ui.replyTo = null;
    const said = { id: -1, actor: "author", agent_name: null, text, created_at: Date.now() / 1000, reply_to: to };
    try {
      await keepAs(c.id, (x) => ({ ...x, status: x.status === "in_progress" ? x.status : "pending", replies: [...x.replies, said] }), "reply", { text, to });
    } catch (e) { ui.drafts.set(key, text); ui.replyTo = about; redraw(); throw e; }
  };
  submitKeys(ta, send, to === null ? null : stop);
  return { nodes: [to === null ? null : el("div", { class: "re-to" }, el("span", { class: "re", text: quoted(c, to) }),
    el("button", { type: "button", class: "quiet", text: "取消", onclick: stop })), ta].filter(Boolean), button: act("回复", send, { class: "primary send", title: "Ctrl+Enter" }) };
}

function editForm(c) {
  const key = `edit:${c.id}`, ta = draftBox(key, c.body, { rows: "1", class: "in-place", "aria-label": "修改批注" });
  const done = () => { ui.editing = null; ui.drafts.delete(key); };
  const save = async () => {
    const body = ta.value.trim();
    if (!body) return;
    done();
    try { await keepAs(c.id, (x) => ({ ...x, body }), "edit", { body }); } catch (e) { ui.editing = c.id; ui.drafts.set(key, body); redraw(); throw e; }
  };
  const stop = () => { done(); redraw([c.id]); };
  submitKeys(ta, save, stop);
  return [ta, el("div", { class: "actions" }, act("保存", save, { class: "primary" }), act("取消", stop))];
}

/** 回复、解决、编辑、删除：右侧列表和页边便签共用。 */
function commentActions(c) {
  const reply = replyForm(c);
  if (c.status === "resolved") return [...(reply?.nodes || []), el("div", { class: "actions" }, reply?.button, act("重新打开", () => post(`/api/comments/${c.id}/reopen`, {})), act("删除", () => removeComment(c), { class: "quiet" }))];
  const actions = el("div", { class: "actions" }, reply?.button), out = [...(reply?.nodes || []), actions];
  const ok = handled(c) ? act("确认", () => closeComment(c, true), { class: "keep", title: "改得没问题，标为已解决，接着看下一条（A）" })
    : act("解决", () => closeComment(c), { title: "不用再处理了" });
  if (handled(c)) ok.prepend(icon("check"));
  actions.append(ok);
  if (c.status !== "in_progress") {
    actions.append(act("编辑", () => startEdit(c), { class: "quiet", title: "E" }),
      act("删除", () => removeComment(c), { class: "quiet" }));
  }
  return out;
}

function startEdit(c) {
  const was = ui.editing;
  ui.editing = c.id;
  redraw([was, c.id]);
  focusDraft(`edit:${c.id}`);
}

/** 先在页面上改好，再存，手不用等；没存上就恢复原样。change 收到现在的批注，返回改过的。marks：一起变了的修改。 */
async function commit(change, path, body, marks = []) {
  const before = comments();
  ui.inflight++;
  ui.state.comments = change(before);
  redraw(marks);
  try {
    await api(path, body);
  } catch (e) {
    ui.state.comments = before;
    redraw(marks);
    throw e;
  } finally { landed(); }
  await refresh(true);
}
/** 存完了：存之前就发出去的查询，带回来的是旧状态，不要。 */
function landed() {
  ui.inflight--;
  ui.appliedSeq = ui.reqSeq + 1;
}
const keepAs = (id, change, action, body = {}) => commit((cs) => cs.map((c) => (c.id === id ? change(c) : c)), `/api/comments/${id}/${action}`, body);

/** 解决或删除之后点“撤销”：回到之前的状态。 */
const undoClose = (ids) => ({ undo: async () => {
  try {
    await post("/api/comments/undo", { ids });
    toast("已撤销", { more: true });
    if (ids.length === 1) select(ids[0], { scrollDoc: true, note: ui.at === "note" || !listShown() });
  } catch (e) { fail(e); }
} });

/** 标为解决，不再问一遍：点错了可以撤销。next：接着看 AI 改好的下一条。 */
async function closeComment(c, next = false) {
  const ok = handled(c), at = ui.at, more = together([], [c]), then = next && ok ? after(c, more) : null;
  if (ui.active === c.id) letGo();
  const go = () => accept([], [c], !ok ? "已标为解决" : then || !next ? "已确认" : "AI 改过的都确认了", more), saved = then ? hush(go) : go();
  if (then) look(then, at === "note");
  await saved;
}

async function removeComment(c) {
  if (ui.active === c.id) letGo();
  const saved = commit((cs) => cs.filter((x) => x.id !== c.id), `/api/comments/${c.id}/delete`, {});
  toast("已删除批注", undoClose([c.id]));
  await saved;
}

/** 确认 AI 已改的，或全部解决。 */
async function closeAll() {
  const some = !!$("btn-close-all").dataset.handled, cs = openComments().filter((c) => !some || handled(c));
  ui.active = null;
  await accept([], cs, some ? `已确认 ${cs.length} 条批注` : `${cs.length} 条批注已标为解决`);
}

function renderChangeList() {
  const g = git(), sum = $("change-summary"), list = $("change-list");
  const hs = sortedHunks(), left = pendingHunks().length;
  const say = (...what) => list.replaceChildren(el("li", { class: "guide" }, ...what));
  sum.replaceChildren();
  $("change-count").textContent = $("rail-change-count").textContent = left || "";
  $("change-nav").hidden = !hs.length;
  renderFilter(hs);
  $("btn-revert-all").disabled = aiRunning();
  sum.hidden = !ui.cmp?.data;
  if (!g?.enabled) {
    return say(el("strong", { text: "还没有版本记录" }), "开启后，每一版改了哪里都会标在 PDF 上，可以逐处撤回。",
      el("div", {}, el("button", { type: "button", class: "primary", text: "开启版本记录", onclick: gitInit })));
  }
  if (!ui.cmp?.data) return say(ui.cmp?.error ? `没能完成对比：${ui.cmp.error}` : ui.state.shown_build ? "正在对比" : "编译后，这里会列出与所选版本不同的地方。");
  const d = ui.cmp.data;
  sum.append(el("div", {}, "与", el("strong", { text: `「${d.base.subject}」` }), "对比", el("span", { class: "where", text: `，${fmtTime(d.base.time)}` })));
  if (!g.build_matches_head) sum.append(el("div", { class: "where", text: "包含还没有保存为版本的改动" }));
  for (const c of d.between.slice(0, 3)) sum.append(el("div", { class: "commit", title: c.body || c.short, text: c.subject }));
  if (d.between.length > 3) sum.append(el("div", { class: "where", text: `另有 ${d.between.length - 3} 个版本` }));
  if (!hs.length) return say(el("strong", { text: "没有改动" }), "当前内容和所选版本一样。在顶部“对比”里可以换一个更早的版本。");
  const listed = listedHunks(), talk = changeComments(hs), why = changeReasons(hs);
  if (!listed.length) return say(el("strong", { text: "这里的修改都已保留" }), "取消“隐藏已保留”，或选“全部”，可以看到其他修改。");
  fill(list, bySection(listed, sectionOf, (h, turn) => changeCard(h, why.get(h.id).filter((c) => !talk.get(h.id).includes(c)), talk.get(h.id), turn)));
}

/** 只改了一个数，那句话又不长：句子里已经一红一绿，不用再单写一遍。只看“数字”时照写，方便一路扫下来。 */
const saidOnce = (h) => ui.only.kind !== "number" && h.facts.length === 1 && Math.max((h.old_text || "").length, (h.new_text || "").length) < 260;

const pageName = (page) => (page ? `第 ${page} 页` : "不在 PDF 中显示");
const sectionName = (s) => (s === ":other" ? "参考文献等其他文件" : s || (ui.progress?.sections?.[0]?.title === "摘要" ? "标题和摘要" : "第一节之前"));
/** s：章节的标题（修改）、目录里的第几项（批注）、"all" 或 "p3" 这样的页。点标题就到论文的这一节。 */
function sectionHead(s, page) {
  const o = typeof s === "number" ? ui.outline[s] : ui.outline.find((x) => x.title === s), bare = /^p\d+$/.test(s);
  const name = o?.title || (s === "all" ? "整篇稿件" : bare ? pageName(page) : sectionName(s === -1 ? "" : s)), said = s === "all" || bare ? "" : pageName(page);
  const parts = [o?.no ? el("span", { class: "no", text: o.no }) : null, el("span", { class: "name", text: name, title: name })];
  const go = () => { if (narrow()) showSide(false); goTo(o.page, o.y || 0, 0, true); flash(o.page, o.y || 0, o.x); };
  return { sig: ["head", s, o?.no, name, said, o?.page, o?.y].join("|"), make: () => el("li", { class: "sec-head" },
    o ? el("button", { type: "button", class: "sec-go", "aria-label": `${name}：到论文的这一节`, onclick: go }, ...parts) : el("span", { class: "sec-go" }, ...parts), said ? el("span", { class: "where", text: said }) : null) };
}

/** 一处修改的卡片。why：按哪几条批注改的；talk：对这处修改的评论；turn：从这里起到了另一页。会变的都写进 sig。 */
function changeCard(h, why, talk, turn) {
  const page = placeOf(h)?.page, active = ui.active === h.id, kept = isKept(h), open = active || !kept;
  return { sig: [h.id, uid(h), page, turn, ui.only.kind === "number", active, kept, isGoing(h), aiRunning(), ui.commenting === keyOf(h), why.map(uid), "/", talk.map(uid)].join(), make: () => listItem(`change ${kept ? "kept" : ""}${isGoing(h) ? " going" : ""}${turn && !KIND[h.kind] ? " idle" : ""}`, h.id, () => select(h.id, { scrollDoc: true }),
    kept ? el("span", { class: "kept-mark", title: "已保留" }, icon("check"), el("span", { class: "said", text: "已保留" })) : null,
    turn || KIND[h.kind] ? el("div", { class: "head" }, KIND[h.kind] ? el("span", { text: KIND[h.kind] }) : null,
      el("span", { class: "grow" }), turn ? el("span", { class: "where", text: pageName(page) }) : null) : null,
    saidOnce(h) ? null : factsLine(h), diffNode(h), ...(open ? why.map((c) => reasonLine(c, active)) : []),
    active ? el("div", { class: "source", title: h.file, text: where(h) }) : null,
    open ? el("div", { class: "actions" }, ...changeButtons(h), el("span", { class: "grow" }), commentButton(h)) : null,
    changeThread(h, talk)) };
}

async function post(path, body) {
  await api(path, body);
  await refresh(true);
}

/** 选中批注或修改：右侧与 PDF 互相定位。 */
function select(id, { scrollDoc = false, scrollList = false, note = false } = {}) {
  if (!fulltext.shown()) fulltext.clear(); // 页边展开着的译文收起，把地方让出来
  const was = ui.active;
  ui.active = id;
  ui.at = note ? "note" : "list";
  const h = hunks().find((x) => x.id === id);
  if (!h && ui.reviewOnly && !reviews().some((c) => c.id === id)) ui.reviewOnly = false;
  if (h && !matches(h)) ui.only = { kind: null, section: null }; // 在 PDF 上点了别类的修改
  if (scrollList) {
    setTab(h ? "changes" : "comments", false);
    if (!h && !ui.margins) showSide(true); // 没有页边批注时，内容只能在右侧看
  }
  const row = () => document.querySelector(`#sidebar .item[data-id="${id}"]`), top = scrollList ? null : row()?.getBoundingClientRect().top;
  renderLists();
  renderOverlays([was, id]);
  const li = row();
  if (li && top !== null) li.parentElement.scrollTop += li.getBoundingClientRect().top - top; // 点的就是列表里这一条：在原地展开
  expose(li);
  if (!scrollDoc) return;
  const x = h || comments().find((c) => c.id === id), at = x && startOf(x), y = at && depth(at) / $("viewer").clientHeight;
  if (at && !(y > 0.12 && y < 0.6)) { // 已经在眼前了，就不滚
    goTo(at.page, at.rect[1], 1 / 3, true);
    ui.sight = null; // 按停下来以后看得见的地方放
    arrange(ui.pages[at.page - 1]);
  }
  if (h && sideHidden()) showChangePop(h, ui.pages[at?.page - 1], false); // 右侧收起时，在页面上取舍
}

async function saveGeneral(ev) {
  ev?.preventDefault();
  if (!$("general-body").value.trim()) return;
  try {
    await api("/api/comments", { general: true, body: $("general-body").value.trim() });
    $("general-body").value = "";
    $("general-form").hidden = true;
    await refresh(true);
  } catch (e) { $("general-error").textContent = e.message; }
}

function openGeneral() {
  showSide(true);
  setTab("comments");
  $("general-form").hidden = false;
  $("general-error").textContent = "";
  $("general-body").focus();
}

// ---------- 写批注：选中文字即打开批注框；图表公式悬停按钮；Alt+拖动框选 ----------
function pageInfoAt(node) {
  const e = node?.nodeType === 1 ? node : node?.parentElement;
  const pageEl = e?.closest?.(".page");
  return pageEl ? ui.pages.find((p) => p.el === pageEl) : null;
}

function toPdf(ev, info) {
  const b = info.el.getBoundingClientRect();
  return [Math.min(Math.max((ev.clientX - b.left) / info.scale, 0), info.size[0]),
    Math.min(Math.max((ev.clientY - b.top) / info.scale, 0), info.size[1])];
}

function objectAt(info, [x, y]) {
  const area = (o) => (o.bbox[2] - o.bbox[0]) * (o.bbox[3] - o.bbox[1]);
  const hits = ui.objects.filter((o) => o.page === info.num && x >= o.bbox[0] && x <= o.bbox[2] && y >= o.bbox[1] && y <= o.bbox[3]);
  return hits.sort((a, b) => area(a) - area(b))[0] || null;
}

const objectDraft = (info, obj) => ({ page: info.num, rects: [obj.kind === "equation" ? trimFrame(info, obj.bbox) : obj.bbox], text: "",
  object: { file: obj.file, line_start: obj.line_start, line_end: obj.line_end }, label: `整个${OBJ[obj.kind] || "对象"}` });

let hoverBox = null;
function showObjectHover(info, obj) {
  if (!obj || !info) { hoverBox?.remove(); hoverBox = null; return; }
  const key = `${info.num}:${obj.file}:${obj.line_start}:${obj.bbox}`; // 跨栏的公式每栏一框
  if (hoverBox?.dataset.key === key && hoverBox.isConnected) return;
  hoverBox?.remove();
  const name = OBJ[obj.kind] || "对象";
  const btn = el("button", { type: "button", class: `obj-btn ${obj.bbox[1] * info.scale < 32 ? "inside" : ""}`, text: `批注这个${name}` });
  btn.addEventListener("mousedown", (ev) => ev.preventDefault());
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    window.getSelection()?.removeAllRanges();
    openComposer(objectDraft(info, obj));
  });
  hoverBox = el("div", { class: "obj-hover", "data-key": key }, btn);
  Object.assign(hoverBox.style, pdfRectToCss(obj.kind === "equation" ? trimFrame(info, obj.bbox) : obj.bbox));
  info.sheet.append(hoverBox);
}

/** 从图表移向上方的按钮时，中间有几个像素的空隙，不能就此收起。 */
function nearHover(ev) {
  if (!hoverBox?.isConnected) return false;
  const near = (n, m) => { const r = n.getBoundingClientRect(); return ev.clientX >= r.left - m && ev.clientX <= r.right + m && ev.clientY >= r.top - m && ev.clientY <= r.bottom + m; };
  return near(hoverBox.firstChild, 8);
}

// ---------- 行首的“+”：批注这一行所在的完整句子 ----------
let lineAdd = null; // { btn, info, key, line, at }；at：鼠标在这一行里停留过的位置（PDF 横坐标），从页边过来时为 null
let restTimer = 0;

function linesOf(info) {
  if (!info.textReady) return [];
  if (!info.lines) {
    const pb = info.el.getBoundingClientRect();
    info.nodes = [...info.el.querySelectorAll(".textLayer span")].filter((s) => s.firstChild?.nodeType === 3).map((s) => s.firstChild);
    info.boxes = info.nodes.map((n) => {
      const [x0, y0, x1, y1] = clientRectToPdf(n.parentElement.getBoundingClientRect(), pb, info.scale, info.size);
      return { x0, y0, x1, y1, text: n.data };
    });
    info.words = info.boxes.map((b, i) => ({ ...b, node: info.nodes[i] })).filter((b) => b.text.trim() && b.x1 > b.x0);
    info.lines = groupLines(info.boxes, info.size[0]).map((l) => ({ ...l, page: info.num }));
    for (const p of ui.pages) if (Math.abs(p.num - info.num) === 1) sideLines(p); // 句子可能跨页
  }
  return info.lines;
}

/** 相邻页的各行，只用来把跨页的句子接上；那一页可能还没画出来，所以直接取 PDF 的文字。 */
function sideLines(p) { return (p.sideReady ||= readSide(p)); }

async function readSide(p) {
  try { p.side = await pageLines(p.page, p.size, p.num); } catch { p.side = NO_LINES; /* 取不到时只在本页内扩展 */ }
}

/** 直接从 PDF 取一页的各行，不需要先把那一页画出来。 */
async function pageLines(page, size, num) {
  const t = await page.getTextContent(), vp = page.getViewport({ scale: 1 });
  return groupLines(t.items.filter((i) => i.str?.trim() && !i.transform[1]).map((i) => {
      const h = Math.hypot(i.transform[2], i.transform[3]), [x, y] = vp.convertToViewportPoint(i.transform[4], i.transform[5]);
      const y0 = y - h * (t.styles[i.fontName]?.ascent || 0.8);
      return { x0: x, y0, x1: x + i.width, y1: y0 + h, text: i.str };
    }), size[0]).map((l) => ({ ...l, page: num }));
}

/** 本页连同前后页的各行，以及它们的接续关系；first 为本页第一行的下标。 */
const NO_LINES = [];
function chainOf(info) {
  const own = linesOf(info), side = (n) => ui.pages.find((p) => p.num === n)?.side || NO_LINES;
  const from = [ui.objects, own, side(info.num - 1), side(info.num + 1)];
  if (!info.chain || from.some((x, k) => x !== info.chain.from[k])) {
    const lines = [...from[2], ...own, ...from[3]];
    info.chain = { from, lines, first: from[2].length, links: linkLines(lines, (l) => objectOfLine({ num: l.page }, l)?.kind) };
  }
  return info.chain;
}

const inObject = (o, [x, y], pad = 0) => x >= o.bbox[0] && x <= o.bbox[2] && y >= o.bbox[1] - pad && y <= o.bbox[3] + pad;
/** 求和号、积分号的文字框会偏到公式外面几点，所以公式上下放宽一些；公式编号在外框之外，所以左右有重叠就算。 */
function objectOfLine(info, l) {
  const mid = [(l.x0 + l.x1) / 2, (l.y0 + l.y1) / 2];
  return objectAt(info, mid) || ui.objects.find((o) => o.page === info.num && o.kind === "equation" && l.x0 < o.bbox[2] && l.x1 > o.bbox[0] && mid[1] >= o.bbox[1] - 4 && mid[1] <= o.bbox[3] + 4) || null;
}

/** 第 i 行要批注的内容：公式、图、表为整体，其余为完整的句子。 */
function lineTarget(info, i, x = null) {
  const lines = linesOf(info), obj = objectOfLine(info, lines[i]);
  if (obj) return objectDraft(info, obj);
  const l = lines[i]; // 鼠标停在哪个字上，就取那个字所在的一句
  const k = x === null || x < l.x0 ? null : l.map.findIndex((m, n) => m && (lineRect(info, l, n, n + 1)?.[2] ?? -1) >= x);
  const chain = chainOf(info), { text, spans } = sentenceAt(chain.lines, chain.first + i, undefined, chain.links, k < 0 ? null : k);
  const rects = [], framed = new Set();
  let away = false;
  for (const s of spans) {
    const l = chain.lines[s.line];
    if (l.page !== info.num) { away = true; continue; }
    if (s.formula) {
      const o = objectOfLine(info, l);
      if (o && !framed.has(o)) { framed.add(o); rects.push(trimFrame(info, o.bbox)); }
      continue;
    }
    const r = lineRect(info, l, s.from, s.to);
    if (r) rects.push(r);
  }
  return rects.length && text ? { page: info.num, rects, text, label: away ? "句子跨页，已取完整" : "" } : null;
}

function showLineAdd(info, pt) {
  const lines = !ui.draft && !writing() ? linesOf(info) : [];
  let i = -1, best = 3;
  const under = objectAt(info, pt);
  lines.forEach((l, k) => {
    if (pt[0] < l.x0 - 30 || pt[0] > l.x1 + 6) return;
    const d = Math.max(l.y0 - pt[1], pt[1] - l.y1, 0) + (pt[0] < l.x0 ? 0.5 : 0); // 双栏的栏间：以鼠标所在的那一行为准
    if (d < best && (!under || objectOfLine(info, l) === under)) { best = d; i = k; }
  });
  if (i < 0 && under) i = lines.findIndex((l) => objectOfLine(info, l) === under); // 公式里的空白处
  if (i < 0) return hideLineAdd();
  const l = lines[i], obj = objectOfLine(info, l), key = obj ? `o${obj.file}:${obj.line_start}` : `l${i}`;
  const rest = () => { // 停一下才算指着这个字；移向左边的“+”时一路经过的不算
    clearTimeout(restTimer);
    const mine = lineAdd;
    if (pt[0] >= l.x0) restTimer = setTimeout(() => { mine.at = pt[0]; }, 120);
  };
  if (lineAdd?.info === info && lineAdd.key === key && lineAdd.btn.isConnected) return rest();
  hideLineAdd();
  const what = obj ? `批注这个${OBJ[obj.kind] || "对象"}` : "批注这一句";
  const btn = el("button", { type: "button", class: "line-add", title: what, "aria-label": what }, icon("plus"));
  const clear = () => info.overlay.querySelectorAll(".preview").forEach((n) => n.remove());
  btn.addEventListener("mousedown", (ev) => ev.preventDefault());
  btn.addEventListener("mouseenter", () => { clear(); clearTimeout(restTimer); for (const r of lineTarget(info, i, lineAdd?.at)?.rects || []) info.overlay.append(box("hl pending-new preview", r)); });
  btn.addEventListener("mouseleave", clear);
  btn.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    const at = lineAdd?.at;
    await Promise.all(ui.pages.filter((p) => Math.abs(p.num - info.num) === 1).map(sideLines)); // 前后页的文字还没读完时先等一下，免得跨页的句子只取到一半
    if (!info.el.isConnected || ui.draft) return;
    const d = lineTarget(info, i, at);
    window.getSelection()?.removeAllRanges();
    if (d) openComposer(d);
  });
  const [x0, y0, , y1] = obj ? (obj.kind === "equation" ? trimFrame(info, obj.bbox) : obj.bbox) : [Math.min(l.x0, l.left), l.y0, 0, l.y1];
  btn.style.left = `${Math.max(2, x0 * info.scale - 34)}px`;
  btn.style.top = `${((y0 + y1) / 2) * info.scale - 10}px`;
  info.el.append(btn);
  lineAdd = { btn, info, key, at: null };
  rest();
}

function hideLineAdd() {
  clearTimeout(restTimer);
  if (!lineAdd) return;
  lineAdd.info.overlay.querySelectorAll(".preview").forEach((n) => n.remove());
  lineAdd.btn.remove();
  lineAdd = null;
}

/** 鼠标从文字移向左边的“+”时不能换成别的行。 */
function nearLineAdd(ev) {
  if (!lineAdd?.btn.isConnected) return false;
  const r = lineAdd.btn.getBoundingClientRect();
  return ev.clientX >= r.left - 4 && ev.clientX <= r.right + 14 && ev.clientY >= r.top - 1 && ev.clientY <= r.bottom + 1;
}

function hitAt(info, [x, y], cls) {
  const inside = (r) => x >= r[0] - 1 && x <= r[2] + 1 && y >= r[1] - 1 && y <= r[3] + 1;
  if (cls === "comment") {
    const at = (c) => info.exact?.get(c.id) || [], area = (c) => at(c).reduce((s, r) => s + (r[2] - r[0]) * (r[3] - r[1]), 0);
    return pageComments().filter((c) => at(c).some(inside)).sort((a, b) => area(a) - area(b))[0] || null;
  }
  return hunks().find((h) => posOf(h).some((p) => p.page === info.num && p.rects.some((r) => inside([r[0] - 14, r[1], isKept(h) ? r[0] - 4 : r[2], r[3]])))) || null;
}

const barAt = (info, [x, y]) => info.bars?.find(({ rect: r }) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3])?.h || null;

/** 按下处的公式；公式两侧的空白也算，因为框选常从那里起手。 */
function formulaAt(info, pt, blank) {
  const obj = objectAt(info, pt);
  if (obj || !blank) return obj?.kind === "equation" ? obj : null;
  const gap = (o) => Math.max(o.bbox[0] - pt[0], pt[0] - o.bbox[2]);
  return ui.objects.filter((o) => o.page === info.num && o.kind === "equation" && pt[1] >= o.bbox[1] && pt[1] <= o.bbox[3] && gap(o) <= 90)
    .sort((a, b) => gap(a) - gap(b))[0] || null;
}

function onPointerDown(ev) {
  unpeek();
  const plus = ev.target.closest(".line-add"); // “+”就在行首外面：从这里起手拖，是要选字；不拖才算点它
  if (ev.button !== 0 || ev.target.closest(".popover, .obj-btn, .next-here, .balloon") || (plus && !lineAdd?.key.startsWith("l"))) return;
  const info = pageInfoAt(ev.target);
  if (plus) { ui.down = { x: ev.clientX, y: ev.clientY, plus }; return; }
  hideChangePop();
  hideLineAdd();
  hideOffer();
  if (ui.draft && !$("composer-body").value.trim()) closeComposer(); // 空的批注框：点别处即关闭
  if (!info) return catchUp();
  ui.down = { x: ev.clientX, y: ev.clientY };
  const start = toPdf(ev, info), formula = ev.altKey ? null : formulaAt(info, start, !ev.target.closest(".textLayer span"));
  if ((ev.altKey || formula) && !writing()) { // Alt+拖动：自由框选；公式里没有可靠的文字顺序，也用框选
    ev.preventDefault();
    window.getSelection()?.removeAllRanges();
    document.body.classList.add("alt-drag");
    const d = el("div", { class: "drag-box" });
    info.overlay.append(d);
    ui.drag = { info, start, box: d, formula };
  }
}

/* 拖选文字由这里来做：浏览器遇到行间、页边、两段文字之间的缝时，会把起点或终点算到页首，一下选中大半页。 */

/** 页码、页眉和审稿用的行号不是正文：选字时跳过，复制也不带上。 */
function fence(info) {
  const lines = linesOf(info), near = ui.pages.filter((p) => p !== info && Math.abs(p.num - info.num) <= 2).map((p) => p.side).filter(Boolean);
  if (info.fenced?.lines === lines && info.fenced.near === near.length) return;
  info.fenced = { lines, near: near.length };
  const out = new Set(headFoot(lines, info.boxes, near, (l) => objectOfLine(info, l))), text = new Set(lines.filter((l) => !out.has(l)).flatMap((l) => l.parts));
  info.nodes.forEach((n, i) => {
    if (text.has(i) || !n.data.trim()) return;
    n.parentElement.classList.add("aside");
    info.boxes[i] = { ...info.boxes[i], text: "" };
  });
}

/** 离鼠标最近的文字位置：[文字节点, 第几个字]。 */
function caretNear(x, y) {
  const away = (p) => { const b = p.el.getBoundingClientRect(); return Math.max(b.top - y, 0, y - b.bottom); };
  const info = [...ui.pages].sort((a, b) => away(a) - away(b))[0];
  if (!info?.textReady) return null; // 不去别的页找：会选到不相干的字
  fence(info);
  const i = nearestBox(info.boxes, ...toPdf({ clientX: x, clientY: y }, info));
  if (i < 0) return null;
  const n = info.nodes[i], r = document.createRange();
  let lo = 0, hi = n.data.length;
  while (lo < hi) { // 过了一个字的中线，就算到它后面
    const k = (lo + hi) >> 1;
    r.setStart(n, k);
    r.setEnd(n, k + 1);
    const b = r.getBoundingClientRect();
    if (x > (b.left + b.right) / 2) lo = k + 1; else hi = k;
  }
  return [n, lo];
}

let picked = null; // 上一次点的、选的地方
const pick = (a, b = a) => { picked = document.createRange(); picked.setStart(...a); picked.setEnd(...b); };

function onMouseDown(ev) {
  if (ev.button !== 0 || ev.detail === 2 || !ui.down || ui.drag || !ev.target.closest(".page")) return; // 双击选词，仍由浏览器来做
  const from = caretNear(ev.clientX, ev.clientY);
  if (!from) return;
  ev.preventDefault();
  if (ui.down.plus) return void (ui.down.from = from);
  if (ev.detail > 2) return void (ui.down.sentence = true);
  const kept = ev.shiftKey && picked && [picked.startContainer, picked.endContainer].every((n) => n.nodeType === 3 && n.isConnected);
  if (kept) { // 按住 Shift 点：从刚才点的、选的地方接着选到这里
    ui.down.from = picked.comparePoint(...from) < 0 ? [picked.endContainer, picked.endOffset] : [picked.startContainer, picked.startOffset];
    ui.down.moved = true;
    window.getSelection().setBaseAndExtent(...ui.down.from, ...from);
    return;
  }
  window.getSelection()?.removeAllRanges();
  $("viewer").focus({ preventScroll: true });
  ui.down.from = from;
}

function dragText(x, y) {
  const d = ui.down;
  if (!d.from[0].isConnected || (!d.moved && Math.hypot(x - d.x, y - d.y) <= 3)) return;
  if (!d.moved) hideLineAdd();
  d.moved = true;
  const to = caretNear(x, y);
  if (to) window.getSelection().setBaseAndExtent(...d.from, ...to);
  cancelAnimationFrame(d.roll);
  const v = $("viewer"), b = v.getBoundingClientRect(), over = y > b.bottom - 20 ? y - b.bottom + 20 : y < b.top + 20 ? y - b.top - 20 : 0;
  if (over) d.roll = requestAnimationFrame(() => { // 拖到上下边缘：接着往下滚、往下选
    const was = v.scrollTop;
    v.scrollTop += Math.max(-24, Math.min(24, over / 2));
    if (ui.down === d && v.scrollTop !== was) dragText(x, y);
  });
}

function onPointerMove(ev) {
  ui.mouse = ev;
  const n = !ev.buttons && ev.target.closest?.(".spoken.to");
  if (n) return peek.link === n.link ? undefined : pointTo(n.link, () => [...n.getClientRects()].find((r) => ev.clientY <= r.bottom) || n.getBoundingClientRect(), [], n.closest(".balloon, #sidebar"));
  if (!ev.target.closest?.(".page")) pointLink(null, null);
  if (ui.down?.from && ev.buttons & 1) return dragText(ev.clientX, ev.clientY);
  if (ui.drag) {
    const { info, start: s, box: d } = ui.drag, cur = toPdf(ev, info);
    Object.assign(d.style, pdfRectToCss([Math.min(s[0], cur[0]), Math.min(s[1], cur[1]), Math.max(s[0], cur[0]), Math.max(s[1], cur[1])]));
    return;
  }
  if (ev.buttons || !ev.target.closest?.("#pages") || ev.target.closest(".balloon, .obj-btn, .line-add, .next-here")) return ev.target.closest?.(".balloon") ? undefined : pointAt(null);
  const info = pageInfoAt(ev.target);
  const pt = info && toPdf(ev, info), link = info && linkAt(info, pt);
  const note = info && !link && hitAt(info, pt, "comment"), onMark = !!(note || (info && !link && (hitAt(info, pt, "change") || barAt(info, pt))));
  pointAt(note?.id ?? null);
  pointLink(info, link || null);
  $("pages").classList.toggle("on-comment", onMark || !!link);
  if (nearHover(ev) || nearLineAdd(ev)) return clearTimeout(restTimer);
  if (info) showLineAdd(info, pt);
  else hideLineAdd();
  showObjectHover(info, info && !onMark && !ui.draft ? objectAt(info, pt) : null);
}

/** 鼠标没动，底下的页面换了，或者刚知道那里是什么：照它现在的位置再认一次。 */
function repoint() {
  const { clientX, clientY, buttons } = ui.mouse || {}, target = ui.mouse && document.elementFromPoint(clientX, clientY);
  if (!target?.closest("#pages")) pointLink(null, null);
  else if (!buttons) onPointerMove({ clientX, clientY, buttons, target });
}

function onPointerUp(ev) {
  if (ui.deferred) setTimeout(catchUp, 60);
  if (ui.drag) {
    const { info, start, box: d, formula } = ui.drag;
    ui.drag = null;
    ui.down = null;
    d.remove();
    document.body.classList.remove("alt-drag");
    const end = toPdf(ev, info);
    if (formula) {
      if (Math.hypot(end[0] - start[0], end[1] - start[1]) * info.scale <= 3) return void setTimeout(() => clickAt(ev), 0);
      const part = end[1] >= formula.bbox[1] - 4 && end[1] <= formula.bbox[3] + 4 && formulaPart(info, formula, start, end);
      if (part) return openComposer(part);
    }
    const r = dragRect(start, end);
    if (r) openComposer({ page: info.num, rects: [r], text: "", label: "框选区域" });
    return;
  }
  const d = ui.down;
  ui.down = null;
  if (!d) return;
  cancelAnimationFrame(d.roll);
  if (d.plus && !d.moved) return; // 点的是“+”
  if (d.sentence) return void setTimeout(() => commentSentence(ev).catch(fail), 0);
  if (d.moved || Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 3) return void setTimeout(commentSelection, 0);
  if (d.from) pick(d.from);
  setTimeout(() => clickAt(ev), 0);
}

/** 公式里拖过的部分：定位到整个公式，框和文字只取拖到的符号。 */
function formulaPart(info, obj, s, e) {
  linesOf(info);
  const pb = info.el.getBoundingClientRect(), r = document.createRange(), got = [], text = [];
  const near = 8; // 横着拖过分式、上下标时，上下的符号也算
  const [x0, x1] = [Math.min(s[0], e[0]), Math.max(s[0], e[0])], [y0, y1] = [Math.min(s[1], e[1]) - near, Math.max(s[1], e[1]) + near];
  for (const n of info.nodes || []) {
    let t = "";
    for (let k = 0; k < n.data.length; k++) {
      if (!n.data[k].trim()) { t += " "; continue; }
      r.setStart(n, k);
      r.setEnd(n, k + 1);
      const q = clientRectToPdf(r.getBoundingClientRect(), pb, info.scale, info.size), x = (q[0] + q[2]) / 2, y = (q[1] + q[3]) / 2;
      if (x < x0 || x > x1 || y < y0 || y > y1 || !inObject(obj, [x, y], 6)) continue;
      got.push(q);
      t += n.data[k];
    }
    if (t.trim()) text.push(t.trim());
  }
  if (!got.length) return null;
  const rect = [Math.min(...got.map((q) => q[0])), Math.min(...got.map((q) => q[1])), Math.max(...got.map((q) => q[2])), Math.max(...got.map((q) => q[3]))];
  return { ...objectDraft(info, obj), rects: [rect], text: text.join(" "), label: "公式的一部分" };
}

/** 双击：正文选中一个词，公式选中整个。 */
function commentDouble(ev) {
  const info = pageInfoAt(ev.target), obj = info && objectAt(info, toPdf(ev, info));
  if (obj?.kind === "equation" && !writing()) {
    window.getSelection()?.removeAllRanges();
    openComposer(objectDraft(info, obj));
  } else commentSelection();
}

/** 三击：鼠标所在的一整句。 */
async function commentSentence(ev) {
  const info = pageInfoAt(document.elementFromPoint(ev.clientX, ev.clientY)), pt = info && toPdf(ev, info);
  if (!info) return;
  await Promise.all(ui.pages.filter((p) => Math.abs(p.num - info.num) === 1).map(sideLines));
  const i = info.el.isConnected ? linesOf(info).findIndex((l) => pt[0] >= l.x0 - 2 && pt[0] <= l.x1 + 2 && pt[1] >= l.y0 - 1 && pt[1] <= l.y1 + 1) : -1, d = i < 0 ? null : lineTarget(info, i, pt[0]);
  if (!d) return;
  window.getSelection()?.removeAllRanges();
  writing() ? offerNext(d) : openComposer(d);
}

/** 单击：只用来选中已有的批注或改动，不打开批注框。 */
function clickAt(ev) {
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  const info = pageInfoAt(document.elementFromPoint(ev.clientX, ev.clientY)), pt = info && toPdf(ev, info), link = info && linkAt(info, pt);
  if (link) return follow(link).catch(fail);
  if (!info || writing()) return;
  const translation = () => { // 点哪一句，译文就跟到哪一句
    const lines = linesOf(info), i = lines.findIndex((l) => pt[0] >= l.x0 - 2 && pt[0] <= l.x1 + 2 && pt[1] >= l.y0 - 1 && pt[1] <= l.y1 + 1);
    return fulltext.clicked(info.num, pt, i < 0 || objectOfLine(info, lines[i]) ? "" : lineTarget(info, i, pt[0])?.text);
  };
  // 开着译文时，点正文一律先看译文；修改点左侧竖线，批注点便签，或在右侧列表里点
  const bar = barAt(info, pt);
  if (!bar && (fulltext.shown() || fulltext.notesOn()) && translation()) {
    const had = ui.active;
    ui.active = null;
    if (had) redraw([had]);
    return;
  }
  const c = bar ? null : hitAt(info, pt, "comment"), h = bar || hitAt(info, pt, "change");
  if (c && !(h && handled(c))) return select(c.id, { scrollList: true, note: !info.away.has(c.id) }); // AI 按批注改好的地方：先看修改，里面写着按哪条批注改的；便签仍可点
  if (h) {
    select(h.id, { scrollList: true });
    showChangePop(h, info);
  } else {
    const had = ui.active;
    letGo({ page: info.num, n: info.side ? rank(info.side, [...pt, ...pt]) : pt[1], file: "", line: 0 }); // 点空白处：取消选中；再按 J 从点的地方往下
    if (had) redraw([had]); else fulltext.clear();
  }
}

/** 选好了字：没在写，就开始写；正写着一条，不打断，在旁边问一声。 */
function commentSelection() {
  const d = $("editor").hidden && selected();
  if (d) writing() ? offerNext(d) : openComposer(d);
}

let offer = null;
const hideOffer = () => { offer?.btn.remove(); offer = null; };
/** 写到一半又去选字，可能是要抄进批注里，也可能是想批下一处：留着选区（能复制），给一个去处。 */
function offerNext(d) {
  hideOffer();
  const info = ui.pages.find((p) => p.num === d.page), r = d.rects.at(-1);
  if (!info || ui.placing) return;
  const btn = el("button", { type: "button", class: "next-here", title: "先存好正在写的这条，再批注这里（Ctrl+Enter）", onclick: (ev) => { ev.stopPropagation(); nextHere(); } }, icon("plus"), "批注这里");
  btn.addEventListener("mousedown", (ev) => ev.preventDefault());
  btn.style.left = `${Math.min(r[2] * info.scale + 8, info.el.clientWidth - 104)}px`;
  btn.style.top = `${r[3] * info.scale + 4}px`;
  info.el.append(btn);
  offer = { d, btn };
}

/** 存好正在写的；刚才另选了一处的，接着写那一处。 */
function nextHere() {
  const d = offer?.d;
  hideOffer();
  saveComposer();
  if (d) openComposer(d);
}

/** 选中的文字在哪一页、哪几行。 */
function selected() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  const info = pageInfoAt(range.startContainer);
  if (!info) return;
  for (const p of ui.pages) if (p.textReady && range.intersectsNode(p.el)) fence(p);
  pick([range.startContainer, range.startOffset], [range.endContainer, range.endOffset]);
  const pb = info.el.getBoundingClientRect(), aside = [...info.el.querySelectorAll(".aside")].map((n) => n.getBoundingClientRect());
  const off = (r) => aside.some((a) => Math.abs(a.left + a.right - r.left - r.right) < 2 && Math.abs(a.top + a.bottom - r.top - r.bottom) < 2);
  const clientRects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0 && r.top < pb.bottom && r.bottom > pb.top && !off(r));
  const rects = mergeLineRects(clientRects.map((r) => clientRectToPdf(r, pb, info.scale, info.size)));
  const text = sel.toString().replace(/\s+/g, " ").trim();
  if (!rects.length || !text) return;
  // 只选了公式里的一部分：公式的文字和源码逐字对不上，按整个公式定位，同时记下选的是哪一部分
  const inside = (r) => objectAt(info, [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2]), obj = inside(rects[0]);
  if (obj?.kind === "equation" && rects.every((r) => inside(r) === obj)) {
    return { ...objectDraft(info, obj), rects, text, label: "公式的一部分" };
  }
  return { page: info.num, rects, text, label: pageInfoAt(range.endContainer) !== info ? "选区跨页，已取完整" : "" };
}

function openComposer(draft) {
  if (ui.placing) return placeReview(draft);
  ui.draft = draft;
  hideChangePop();
  hideLineAdd();
  showObjectHover(null, null);
  $("composer").hidden = false;
  $("composer-where").textContent = draft.label || "";
  $("composer-where").hidden = !draft.label;
  quoteInto($("composer-quote"), draft.text || "", draft.page);
  $("composer-quote").hidden = !draft.text;
  $("composer-error").textContent = "";
  $("composer-translate").hidden = !draft.text?.trim();
  const para = paragraphOf(draft);
  $("composer-translate-para").hidden = !para || para.length < draft.text.length + 8;
  clearTranslation();
  placeComposer();
  drawNear(draft.page);
  $("composer-body").focus({ preventScroll: true });
  if (!ui.slip) revealPop($("composer"));
}

// ---------- 翻译 ----------
const translated = new Map(); // 这次打开页面期间译过的，不重复请求
let trSet = null, trJob = null;

function stopTranslate() {
  if (trJob) api("/api/translate/cancel", { job: trJob.id }).catch(() => {});
  clearInterval(trJob?.timer);
  trJob = null;
}

function clearTranslation() {
  stopTranslate();
  $("composer-tr").hidden = true;
  $("composer-tr").replaceChildren();
}

function showTranslation(...nodes) {
  $("composer-tr").replaceChildren(...nodes);
  $("composer-tr").hidden = false;
  placeComposer();
  revealPop($("composer"));
}

/** 批注的文字所在的整个段落（可能跨栏、跨页）；图表和公式没有段落。 */
function paragraphOf(d) {
  const info = ui.pages.find((p) => p.num === d?.page), r = d?.rects?.[0];
  if (!info || !r || !d.text?.trim() || d.kind) return "";
  const lines = linesOf(info), y = (r[1] + r[3]) / 2, x = (r[0] + r[2]) / 2;
  const i = lines.findIndex((l) => y >= l.y0 - 1 && y <= l.y1 + 1 && x >= l.x0 - 1 && x <= l.x1 + 1);
  if (i < 0 || objectOfLine(info, lines[i])) return "";
  const chain = chainOf(info);
  return paragraphAt(chain.lines, chain.first + i, chain.links);
}

async function translateDraft(again = false, whole = false) {
  const d = ui.draft;
  if (whole && d) await Promise.all(ui.pages.filter((p) => Math.abs(p.num - d.page) === 1).map(sideLines)); // 段落可能跨页
  let text = whole ? paragraphOf(d) : d?.text?.trim();
  if (!text) return;
  stopTranslate();
  try { trSet ||= (await api("/api/translate/settings")).settings; } catch (e) { return fail(e); }
  if (ui.draft !== d) return;
  if (!trSet.via) return openTranslateSettings(() => { if (ui.draft === d) translateDraft(false, whole); });
  // 这段文字在右侧译文里的位置。译整段时以译文页分好的段落为准（正文夹着修订标记时也是干净的原文），先等它读好
  const finding = d.rects?.[0] ? fulltext.slotOf(d.page, d.rects[0], d.text, whole).catch(() => null) : Promise.resolve(null);
  if (whole && !fulltext.ready()) showTranslation(el("div", { class: "tr-foot" }, el("span", { class: "spinner" }), el("span", { class: "where", text: "正在读取这一段的原文" })));
  const slot = whole || fulltext.ready() ? await finding : null;
  if (ui.draft !== d) return;
  if (slot && !slot.part) text = slot.text;
  const key = JSON.stringify([trSet.via, trSet.agent, trSet.agent_model, trSet.agent_effort, trSet.api, trSet.target, text]);
  const tools = (by, at) => el("div", { class: "tr-foot" }, el("span", { class: "where", text: by }), el("span", { class: "grow" }),
    at ? el("button", { type: "button", class: "quiet tr-open", text: "在译文页看", title: "译文已存到右侧的“译文”页", onclick: () => fulltext.open(at).catch(fail) }) : null,
    el("button", { type: "button", class: "quiet", text: "重新翻译", onclick: () => translateDraft(true, whole) }),
    el("button", { type: "button", class: "quiet", text: "设置", onclick: () => openTranslateSettings(() => { if (ui.draft === d) translateDraft(false, whole); }) }));
  const show = (r, at) => showTranslation(el("div", { class: "tr-text", lang: r.lang === "zh" ? "zh-CN" : "en", tabindex: "0", text: r.text }), tools(`${r.by ? `${r.by} 翻译` : "以前译过"}${!whole ? "" : slot?.cut ? "，长段落的这一部分" : "，整段"}`, at));
  /** 先显示译文，再存到右侧的译文页。 */
  const settle = async (r) => {
    show(r);
    const at = await finding;
    if (!at) return; // 图表里的文字，译文页不列
    if (fulltext.have(at) !== r.text) await fulltext.keep(at, r.text);
    if (ui.draft === d && !trJob && $("composer-tr").querySelector(".tr-text")?.textContent === r.text) show(r, at);
  };
  const old = !again && slot && fulltext.have(slot);
  if (old) return show({ text: old, lang: /[\u3400-\u9fff]/.test(old) ? "zh" : "en", by: translated.get(key)?.by }, slot);
  if (!again && translated.has(key)) return settle(translated.get(key));
  const job = trJob = { id: crypto.randomUUID() }, t0 = Date.now(), wait = el("span", { class: "where", text: `${trSet.name} 正在翻译` });
  job.timer = setInterval(() => { wait.textContent = `${trSet.name} 正在翻译，${Math.round((Date.now() - t0) / 1000)} 秒`; }, 1000);
  showTranslation(el("div", { class: "tr-foot" }, el("span", { class: "spinner" }), wait, el("span", { class: "grow" }), el("button", { type: "button", class: "quiet", text: "停止", onclick: clearTranslation })));
  try {
    const r = await api("/api/translate", { text, job: job.id });
    translated.set(key, r);
    if (trJob === job) { trJob = null; await settle(r); }
  } catch (e) {
    if (trJob === job) showTranslation(el("div", { class: "error", role: "alert", text: e.message }), tools(""));
  } finally {
    clearInterval(job.timer);
    if (trJob === job) trJob = null;
  }
}

let trDone = null;
const EFFORTS = { off: "不思考", none: "不思考", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "更高", max: "最高", ultra: "极高" };
const MANUAL = "\u0001"; // 模型下拉框里的“手动填写”
/** 两组下拉框（本机工具、API）各自的状态：data 为查到的模型列表，seq 用来丢弃过时的结果。 */
const picks = {
  agent: { model: "tr-agent-model", effort: "tr-agent-effort", state: "tr-agent-state", data: null, seq: 0 },
  api: { model: "tr-model", effort: "tr-effort", state: "tr-api-state", data: null, seq: 0 },
};
const modelOf = (k) => { const v = $(picks[k].model).value; return v === MANUAL ? $(`${picks[k].model}-x`).value.trim() : v; };
const trVia = () => document.querySelector('[name="tr-via"]:checked').value;
const provider = () => trSet.providers.find((p) => p.id === $("tr-provider").value);

async function openTranslateSettings(done = null) {
  try { trSet = (await api("/api/translate/settings")).settings; } catch (e) { return fail(e); }
  const s = trSet, via = s.via || (s.agents.length ? "agent" : "api");
  trDone = done;
  document.querySelector(`[name="tr-via"][value="${via}"]`).checked = true;
  $("tr-agent-id").replaceChildren(el("option", { value: "", text: "请选择" }), ...s.agents.map((a) => el("option", { value: a.id, text: a.name })));
  $("tr-agent-id").value = s.agents.some((a) => a.id === s.agent) ? s.agent : "";
  $("tr-agent-note").textContent = s.agents.length ? "在后台运行，用你在该工具里登录的账号和额度。翻译时不允许它修改文件或执行命令。翻译用低强度就够，更快也更省。" : "没有找到可用的工具。支持 Claude Code、Codex、OpenCode、Pi 和 Antigravity。";
  $("tr-provider").replaceChildren(...s.providers.map((p) => el("option", { value: p.id, text: p.name })), el("option", { value: "", text: "其他（自己填写地址）" }));
  $("tr-provider").value = s.api.url ? s.providers.find((p) => p.url === s.api.url)?.id || "" : s.providers[0].id;
  $("tr-format").value = s.api.format;
  $("tr-url").value = s.api.url;
  $("tr-key").value = "";
  $("tr-target").value = s.target;
  $("tr-error").textContent = $("tr-test-out").textContent = "";
  for (const k of ["agent", "api"]) picks[k].data = null;
  fillModels("agent", s.agent_model, s.agent_effort);
  fillModels("api", s.api.model, s.api.effort);
  trFields();
  $("tr-dialog").showModal();
  loadModels(via);
}

/** 用查到的列表填下拉框；还没查到时只有当前选的那个。 */
function fillModels(k, model = modelOf(k), effort = $(picks[k].effort).value) {
  const { model: id, data } = picks[k], list = data?.models || [], manual = $(id).value === MANUAL && !list.some((m) => m.id === model);
  const first = k === "agent" ? el("option", { value: "", text: data?.default?.name ? `默认（${data.default.name}）` : "默认" }) : el("option", { value: "", text: "请选择" });
  const opts = list.map((m) => el("option", { value: m.id, text: m.group ? `${m.name}（${m.group}）` : m.name, title: m.id }));
  if (model && !manual && !list.some((m) => m.id === model)) opts.unshift(el("option", { value: model, text: model }));
  $(id).replaceChildren(first, ...opts, el("option", { value: MANUAL, text: "手动填写" }));
  $(id).value = manual ? MANUAL : model;
  fillEfforts(k, effort);
}

function fillEfforts(k, effort = $(picks[k].effort).value) {
  const { model: id, effort: eid, data } = picks[k], v = $(id).value, model = modelOf(k);
  const m = data?.models.find((x) => x.id === model) || (v === "" ? data?.default : null);
  const known = m ? m.efforts : v === "" ? [] : v === MANUAL || data ? ["low", "medium", "high"] : effort ? [effort] : [];
  const none = v === "" ? (k === "agent" && !data ? "默认" : "先选模型") : m ? "这个模型不能调" : "默认";
  $(eid).replaceChildren(el("option", { value: "", text: known.length ? "默认" : none }), ...known.map((e) => el("option", { value: e, text: EFFORTS[e] ? `${EFFORTS[e]}（${e}）` : e })));
  $(eid).value = known.includes(effort) ? effort : "";
  $(eid).disabled = !known.length;
  $(`${id}-x`).hidden = v !== MANUAL;
}

const apiAddress = () => ({ format: $("tr-format").value, url: $("tr-url").value.trim(), key: $("tr-key").value });
const hasKey = () => !!$("tr-key").value.trim() || (trSet.api.has_key && $("tr-url").value.trim() === trSet.api.url) || !!provider()?.env || /^http:\/\/(127\.0\.0\.1|localhost)\b/.test($("tr-url").value.trim());

/** 向工具或接口现查有哪些模型、各能用什么思考强度。 */
async function loadModels(k, refresh = false) {
  const p = picks[k], seq = ++p.seq, say = (...n) => $(p.state).replaceChildren(...n);
  const again = (text) => el("button", { type: "button", class: "link", text, onclick: () => loadModels(k, true) });
  say();
  if (k === "agent" && !$("tr-agent-id").value) return say(trSet.agents.length ? "选好工具后，列出它能用的模型" : "");
  if (k === "api" && !$("tr-url").value.trim()) return say("填好地址和密钥后，自动读取模型列表");
  if (k === "api" && !hasKey()) return say("填好密钥后自动读取模型列表");
  say(el("span", { class: "spinner" }), "正在读取模型列表");
  try {
    const r = await api("/api/translate/models", k === "agent" ? { via: k, agent: $("tr-agent-id").value, refresh } : { via: k, api: apiAddress(), refresh });
    if (seq !== p.seq) return;
    p.data = { models: r.models, default: r.default };
    fillModels(k);
    say(`共 ${r.models.length} 个模型`, again("重新读取"));
  } catch (e) {
    if (seq !== p.seq) return;
    say(el("span", { class: "error", text: e.message }), again("重试"));
  }
}

function trFields() {
  const agent = trVia() === "agent", pr = provider();
  $("tr-agent").hidden = $("tr-agent-note").hidden = !agent;
  $("tr-api").hidden = $("tr-api-note").hidden = agent;
  if (pr) { $("tr-url").value = pr.url; $("tr-format").value = pr.format; }
  for (const n of document.querySelectorAll(".tr-custom")) n.hidden = !!pr;
  const kept = trSet.api.has_key && $("tr-url").value.trim() === trSet.api.url;
  $("tr-key").placeholder = kept ? "已保存，不改就留空" : pr?.env ? `留空则用环境变量 ${pr.env}` : pr?.id === "ollama" ? "不需要" : trSet.api.has_key ? "换了服务商，请填写它的密钥" : "在服务商网站上创建";
}

/** 换了工具、服务商、密钥：旧的模型列表作废。 */
function trChanged(ev) {
  const id = ev.target.id;
  if (ev.target.name === "tr-via") { trFields(); if (!picks[trVia()].data) loadModels(trVia()); }
  else if (id === "tr-agent-id" || id === "tr-provider") {
    const k = id === "tr-provider" ? "api" : "agent", was = k === "agent" ? trSet.agent === $(id).value && [trSet.agent_model, trSet.agent_effort] : provider()?.url === trSet.api.url && [trSet.api.model, trSet.api.effort];
    if (id === "tr-provider") { $("tr-key").value = ""; if (!provider()) $("tr-url").value = ""; }
    picks[k].data = null;
    $(picks[k].model).value = "";
    fillModels(k, ...(was || ["", ""]));
    trFields();
    loadModels(k);
  } else if (["tr-key", "tr-url", "tr-format"].includes(id)) { trFields(); loadModels("api"); }
  else if (id === "tr-model" || id === "tr-agent-model") {
    const k = id === "tr-model" ? "api" : "agent";
    fillEfforts(k);
    if ($(id).value === MANUAL) $(`${id}-x`).focus();
  }
}

async function saveTranslate() {
  $("tr-error").textContent = $("tr-test-out").textContent = "";
  const was = trSet.target;
  trSet = (await api("/api/translate/settings", { via: trVia(), agent: $("tr-agent-id").value, agent_model: modelOf("agent"), agent_effort: $("tr-agent-effort").value, target: $("tr-target").value,
    api: { ...apiAddress(), model: modelOf("api"), effort: $("tr-effort").value } })).settings;
  $("tr-key").value = "";
  trFields();
  if (was !== trSet.target) fulltext.settingsChanged();
}

async function testTranslate() {
  $("tr-test").disabled = true;
  try {
    await saveTranslate();
    $("tr-test-out").textContent = "正在试译";
    const r = await api("/api/translate", { text: "Toy classifiers are widely used as teaching examples.", job: crypto.randomUUID() });
    $("tr-test-out").textContent = r.text;
  } catch (e) { $("tr-test-out").textContent = ""; $("tr-error").textContent = e.message; } finally { $("tr-test").disabled = false; }
}

function placeComposer() {
  const info = ui.pages.find((p) => p.num === ui.draft.page);
  if (info) placeSlip($("composer"), info, ui.draft.rects, 340);
}

function closeComposer() {
  const page = ui.draft?.page;
  clearTranslation();
  ui.draft = null;
  shut($("composer"));
  dropSlip($("composer"));
  $("composer-body").value = "";
  hideOffer();
  if (page) drawNear(page);
  if (ui.lost.length) setTimeout(bringBack);
}

/** 没存上、当时又在写别的批注：等手上这条写完，再带着原来的字回来。 */
function bringBack() {
  if (!ui.lost.length || ui.draft) return;
  if (ui.down || ui.drag) return void setTimeout(bringBack, 300);
  if ($("toast").classList.contains("bad")) hideToast(); // “它会回来”说过了
  reopen(...ui.lost.shift());
}

/** 重画这一页和前后页：句子跨页时两页都有标记。 */
function drawNear(num) { drawPages(ui.pages.filter((p) => Math.abs(p.num - num) <= 1)); }

function cancelComposer(then = null) {
  closeComposer();
  window.getSelection()?.removeAllRanges();
  then?.();
  catchUp();
}

/** 取消或按 Esc。写了内容的可以撤销，不用先问。 */
function dismissComposer() {
  const d = ui.draft, text = $("composer-body").value;
  ui.shelf = d && text.trim() ? () => { hideToast(); reopen(d, text); } : null;
  cancelComposer(() => ui.shelf && toast("没有保存这条批注", { undo: ui.shelf, brief: true }));
}

function reopen(d, text, error = "") {
  if (writing()) return void ui.lost.push([d, text, error]);
  if (ui.draft) closeComposer();
  openComposer(d);
  $("composer-body").value = text;
  $("composer-error").textContent = error;
  placeComposer();
}

/** Ctrl+Z：撤销最近做的一件事，连着按就一步步往回退。返回有没有可撤的。 */
function stepBack() {
  const { run, past } = undoing;
  if (run && run !== undoLast && !$("toast").hidden) { run(); return true; } // 刚放下、没保存的批注
  if ((ui.just?.time || 0) > (past.at(-1)?.at || 0) && takeBack()) return true;
  if (!past.length) return false;
  undoLast();
  return true;
}

/** 刚存好的批注，按 Ctrl+Z 收回来接着写。AI 已经看过、回过的不收。 */
function takeBack() {
  const j = ui.just, c = j && comments().find((x) => x.id === j.id);
  ui.just = null;
  if (!c || ui.draft || !$("editor").hidden || j.at !== ui.loaded || Date.now() - j.time > 60000 || c.status !== "pending" || c.replies.length || c.body !== j.text) return false;
  if (ui.active === c.id) ui.active = null;
  commit((cs) => cs.filter((x) => x.id !== c.id), `/api/comments/${c.id}/delete`, {}).catch(fail);
  const at = { page: j.d.page, rect: j.d.rects[0] }, y = depth(at) / $("viewer").clientHeight;
  if (!(y > 0.02 && y < 0.8)) goTo(at.page, at.rect[1], 1 / 3, true);
  reopen(j.d, j.text);
  return true;
}

let temps = 0;
/** 写好就落在页边，存在后台；没存上时纸条带着原来的字回来。 */
async function saveComposer(ev) {
  ev?.preventDefault();
  const text = $("composer-body").value.trim(), d = ui.draft;
  if (!text || !d) return;
  const c = { id: `new${++temps}`, body: text, status: "pending", version: 1, replies: [], submissions: [], change: null, review: null,
    anchor: { kind: d.object || !d.text ? "region" : "text", page: d.page, rects: d.rects, selected_text: d.text || null, source_text: null, file: "", locate_status: "ok", note: null } };
  const first = !comments().length;
  ui.inflight++; // 关掉纸条时会想换上新的编译结果：等存好再说
  cancelComposer();
  if (!showNotes()) { store.set("notes", true); renderShow(); } // 刚写的批注要看得见
  ui.active = null;
  ui.fresh = { id: c.id, at: performance.now() };
  ui.state.comments = [...comments(), c];
  setTab("comments");
  redraw();
  if (store.get("panel") === null && ui.margins && first) showSide(false); // 写好第一条就知道怎么用了，内容在页边
  const show = () => document.querySelector(`#comment-list .item[data-id="${c.id}"]`)?.scrollIntoView({ block: "nearest" });
  show();
  try {
    const { comment } = await api("/api/comments", { page: d.page, rects: d.rects, text: d.text, body: text, build: ui.loaded, view: ui.view, ...(d.object ? { object: d.object } : {}) });
    for (const m of noteAt.values()) if (m.has(c.id)) m.set(comment.id, m.get(c.id)); // 有了正式的编号，便签还在原处
    if (ui.active === c.id) ui.active = comment.id;
    if (ui.fresh?.id === c.id) ui.fresh.id = comment.id;
    for (const n of document.querySelectorAll(`[data-id="${c.id}"]`)) n.dataset.id = comment.id; // 还是同一张，不要淡出再来一张
    c.id = comment.id;
    ui.just = { id: comment.id, d, text, at: ui.loaded, time: Date.now() };
  } catch (e) {
    ui.state.comments = comments().filter((x) => x !== c);
    redraw();
    if (writing()) toast(`上一条批注没有存上：${e.message}。写完这条，它会回来`, { bad: true });
    reopen(d, text, e.message);
    return;
  } finally { landed(); }
  await refresh(true);
  show();
}

// ---------- 版本：保存、初始化 ----------
function openCommitForm() {
  const g = git(), n = openComments().filter((c) => !handled(c)).length;
  $("commit-info").textContent = `包含 ${g.dirty.length} 个文件：${g.dirty.slice(0, 6).join("、")}${g.dirty.length > 6 ? " 等" : ""}。${n ? `还没处理的 ${n} 条批注会保留。` : ""}`;
  $("commit-error").textContent = "";
  $("commit-form").hidden = false;
  $("commit-msg").focus();
}

async function submitCommit(ev) {
  ev.preventDefault();
  try {
    await api("/api/versions/commit", { message: $("commit-msg").value });
    $("commit-form").hidden = true;
    $("commit-msg").value = "";
    ui.base = null;
    toast("已保存版本");
    await refresh(true);
  } catch (e) { $("commit-error").textContent = e.message; }
}

async function gitInit() {
  if (!(await ask("开启版本记录？", "会在稿件文件夹中建立 git 仓库，把当前内容保存为“初始版本”。不会改动稿件，也不会上传。", "开启"))) return;
  try {
    await post("/api/versions/init", {});
    toast("已开启版本记录");
  } catch (e) { fail(e); }
}

// ---------- 稿件：打开、导入、设置 ----------
function resetForProject(project) {
  if (ui.building) buildDone(); // 原来那份还在后台编译，编完存在它自己那里
  setPaper(project?.root || null);
  ui.resume = project ? store.get(`at:${project.root}`) : null; // 上次读到哪里
  Object.assign(ui, { projectRoot: project?.root || null, cmp: null, going: new Map(), back: null, pop: null, base: null, docKey: null, pagesKey: null, view: null, viewPos: null, rev: null, loaded: null, active: null, only: { kind: null, section: null }, editing: null, responding: null, placing: null, reviewOnly: false, commenting: null, deferred: false, autoTries: 0, autoBuilt: null, twoColumn: false,
    kept: new Set(project ? store.get(`kept:${project.root}`, []) : []) });
  ui.drafts.clear();
  $("general-body").value = $("rvd-text").value = "";
  dropParts(); // 没导入的审稿意见是原来那篇的
  $("general-form").hidden = true;
  fulltext.reset();
  closeComposer();
  hideChangePop();
  ui.lost = [];
  ui.just = null;
  undoing.next = null; // 上一份稿件的消息不带过来
  undoing.past = [];
  hideToast();
  closeFind();
  putAway();
  ui.pages = [];
  noteAt.clear();
  $("pages").replaceChildren();
  $("ruler").replaceChildren();
  $("editor").hidden = true;
  Object.assign(ui, { progress: null, outline: [], secAt: null, secPin: null });
  renderOutline();
  $("commit-form").hidden = true;
  ui.versions = null;
  toggleVersions(false);
  $("project-name").textContent = project ? project.name : "ProofTeX";
  $("btn-project").title = project ? `${project.root}\n点击切换稿件（P）` : "打开或导入稿件";
  setTitle();
}

function setTitle() { document.title = ui.state?.project || ui.projectRoot ? `${$("project-name").textContent} - ProofTeX` : "ProofTeX"; }

function recentItems(recent) {
  return recent.map((r) => el("li", {}, el("button", { type: "button", title: r.path, onclick: () => openFolder(r.path) },
    el("span", { text: r.name }), el("span", { class: "where" }, el("bdi", { text: r.path })))));
}

const missingTools = (tools) => tools.filter((t) => !t.ok).map((t) => `没有找到 ${t.name}。${t.hint}。`).join("\n");

async function showWelcome() {
  $("welcome").hidden = false;
  document.querySelector("main").hidden = true;
  const { recent, tools, sample } = await api("/api/projects");
  $("w-sample").hidden = !sample;
  $("w-tools").textContent = missingTools(tools);
  $("w-tools").hidden = !$("w-tools").textContent;
  $("w-recent").hidden = !recent.length;
  $("w-recent").querySelector("ol").replaceChildren(...recentItems(recent.slice(0, 5)));
  $("w-all").hidden = recent.length < 2;
}

function projectError(e) {
  const d = e?.details || {};
  const msg = e ? [e.message, ...(d.tex_files?.length ? [`找到的 .tex 文件：${d.tex_files.join("、")}`] : [])].join("\n") : "";
  $("project-error").textContent = $("project-dialog").open ? msg : "";
  if (msg && !$("project-dialog").open) toast(msg, { bad: true });
  else if (msg) $("project-error").scrollIntoView({ block: "nearest" });
}

async function openProjectDialog(target = null) {
  projectError(null);
  if (!$("project-dialog").open) $("project-dialog").showModal();
  const root = ui.state?.project?.root;
  const { recent, tools, sample } = await api("/api/projects");
  $("tools-missing").textContent = missingTools(tools);
  $("tools-missing").hidden = !$("tools-missing").textContent;
  $("sample-section").hidden = !sample || !!recent.length;
  await browse(root ? root.replace(/[\\/][^\\/]+$/, (m) => (/^[A-Za-z]:$/.test(root.slice(0, -m.length)) ? "\\" : "")) : "").catch(() => browse(""));
  if (target) $(target).scrollIntoView({ block: "center" });
}

/** 列出文件夹，逐级进入；含 .tex 的可直接打开。 */
async function browse(path) {
  const input = $("open-path"), before = input.value;
  const d = await api(`/api/projects/browse?path=${encodeURIComponent(path)}`);
  if (input.value === before) input.value = d.path; // 期间作者已经输入了别的路径：不覆盖
  $("browse-up").disabled = !d.parent;
  $("browse-up").onclick = () => browse(d.parent).catch(projectError);
  $("browse-list").replaceChildren(...d.dirs.map((x) => el("li", { class: x.tex ? "tex" : "" },
    el("button", { type: "button", class: "dir", title: x.path, onclick: () => browse(x.path).catch(projectError) }, icon("folder"), el("span", { text: x.name })),
    x.tex ? el("button", { type: "button", class: "pick", text: "打开", onclick: () => openFolder(x.path) }) : null)));
  if (!d.dirs.length) $("browse-list").append(el("li", { class: "none", text: "没有子文件夹" }));
  $("browse-list").scrollTop = 0;
  $("browse-note").textContent = d.has_tex ? "当前文件夹里有 .tex 文件，可以直接打开。" : "黄色文件夹里有 .tex 文件。主文件和编译引擎会自动识别。";
}

// ---------- 稿件：切换和总览 ----------
const unsaved = () => writing() || !!ui.lost.length || !!$("general-body").value.trim() || [...ui.drafts.values()].some((v) => v.trim());

/** 换到别的稿件之前：记下读到哪里；有没写完的内容先问一声。 */
async function leave() {
  if (unsaved() && !(await ask("放弃没写完的内容？", "这份稿件里有还没保存的批注、回复或源码，切换后就没有了。", "放弃并切换", true))) return false;
  savePos();
  return true;
}

function savePos() {
  const at = ui.projectRoot && ui.pages.length ? viewPos() : null;
  if (at) store.set(`at:${ui.projectRoot}`, at);
}

/** 同名的文件夹（常见的 paper、latex）带上上一级的名字。 */
function named(papers) {
  const n = new Map();
  for (const p of papers) n.set(p.name, (n.get(p.name) || 0) + 1);
  return papers.map((p) => ({ ...p, label: n.get(p.name) > 1 && p.folder ? `${p.folder} / ${p.name}` : p.name }));
}

async function getPapers(full) {
  const { papers } = await api(`/api/papers${full ? "?full=1" : ""}`);
  return named(papers);
}

function daysLeft(date) {
  const [y, m, d] = date.split("-").map(Number), now = new Date();
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 864e5);
}
const dueText = (n) => (n > 0 ? `还有 ${n} 天` : n === 0 ? "今天截止" : `已过 ${-n} 天`);
const isSoon = (n) => n >= 0 && n <= 7;

/** 等作者处理的事，短句。 */
const yours = (p) => [p.review && `${p.review} 条等你确认`, p.answered && `${p.answered} 条 AI 已回复`, p.failed && "编译失败"].filter(Boolean);

function togglePapers(on = $("paper-menu").hidden) {
  unfold($("paper-menu"), $("btn-project"), on);
  if (!on) return;
  toggleMenu(false);
  toggleVersions(false);
  $("pm-find").value = "";
  $("pm-none").hidden = !!ui.papers;
  $("pm-none").textContent = "正在读取";
  if (ui.papers) renderPaperMenu(true); // 先显示上次的，马上换成新的
  const seq = ui.papersSeq = (ui.papersSeq || 0) + 1;
  getPapers(false).then((papers) => {
    if (seq !== ui.papersSeq) return;
    const first = !ui.papers;
    ui.papers = papers;
    if (!$("paper-menu").hidden) renderPaperMenu(first);
  }).catch((e) => { // 菜单留着，把原因写在里面；下面的按钮照样能用
    if (seq !== ui.papersSeq || $("paper-menu").hidden) return;
    $("pm-none").hidden = false;
    $("pm-none").textContent = e.message;
    if (!$("paper-menu").contains(document.activeElement)) $("pm-open").focus({ focusVisible: false });
  });
}

/** focus：把焦点放到上一份打开的稿件上，按 Enter 就能来回切换。 */
function renderPaperMenu(focus = false) {
  const list = $("pm-list"), all = ui.papers.filter((p) => !p.missing), at = list.contains(document.activeElement) ? document.activeElement.dataset.path : null;
  const q = $("pm-find").value.trim().toLowerCase();
  const shown = all.filter((p) => !q || `${p.label} ${p.title}`.toLowerCase().includes(q));
  $("pm-find").hidden = all.length < 8;
  list.replaceChildren(...shown.map((p) => {
    const here = p.path === ui.projectRoot, n = p.deadline ? daysLeft(p.deadline) : null;
    const facts = [...yours(p).map((text) => el("span", { class: "yours", text })), p.ai ? el("span", { text: `${p.ai} 正在修改` }) : p.todo ? el("span", { text: `${p.todo} 条等 AI 处理` }) : null,
      n !== null && n >= 0 && n <= 30 ? el("span", { class: isSoon(n) ? "soon" : "", text: dueText(n) }) : null];
    return el("li", {}, el("button", { type: "button", "aria-current": here ? "true" : null, "data-path": p.path, title: p.path, onclick: () => { togglePapers(false); if (p.path !== ui.projectRoot) openFolder(p.path); } },
      el("span", { class: "pm-name" }, el("strong", { text: p.label }), p.title ? el("span", { class: "where", text: p.title }) : null), el("span", { class: "pm-facts" }, ...facts)));
  }));
  $("pm-none").hidden = shown.length > 0;
  $("pm-none").textContent = q ? "没有名称或标题相符的稿件。" : ui.papers.length ? "文件夹找不到了。改了名或挪了位置的，打开新的文件夹，批注会接过来。" : "还没有打开过稿件。";
  const buttons = [...list.querySelectorAll("button")];
  if (at) buttons.find((b) => b.dataset.path === at)?.focus({ focusVisible: false });
  else if (focus) (buttons.find((b) => !b.hasAttribute("aria-current")) || buttons[0] || $("pm-open")).focus();
}

function paperKeys(ev) {
  if (ev.key !== "Escape" && !ev.ctrlKey && !ev.metaKey) ev.stopPropagation(); // 论文页面的单键快捷键（撤回等）此时不起作用
  if (ev.isComposing) return;
  if (ev.key.toLowerCase() === "p" && $("pm-find").hidden) { togglePapers(false); $("btn-project").focus({ focusVisible: false }); return; }
  const all = [...$("pm-list").querySelectorAll("button")], i = all.indexOf(document.activeElement), step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
  if (step) {
    ev.preventDefault();
    if (i + step < 0 && !$("pm-find").hidden) $("pm-find").focus();
    else all[Math.min(all.length - 1, Math.max(0, i + step))]?.focus();
  } else if (ev.key === "Enter" && ev.target === $("pm-find")) { ev.preventDefault(); all[0]?.click(); } else if (ev.key.length === 1 && i >= 0 && ev.key !== " " && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !$("pm-find").hidden) $("pm-find").focus(); // 直接打字就开始查找
}

let papersTimer = null;
async function openPapers() {
  togglePapers(false);
  $("papers-error").textContent = "";
  if (!$("papers-dialog").open) $("papers-dialog").showModal();
  if (!$("papers-table").tBodies[0].children.length) $("papers-sum").textContent = "正在读取";
  await loadPapers().catch((e) => { if (!ui.papers) $("papers-sum").textContent = ""; throw e; });
  clearInterval(papersTimer);
  papersTimer = setInterval(() => { // 开着的时候跟着更新
    if (!$("papers-dialog").open) clearInterval(papersTimer);
    else if (!document.hidden && !$("papers-table").querySelector("input") && !$("ask").open) loadPapers().catch(() => {});
  }, 8000);
}

async function loadPapers() {
  const seq = ui.papersSeq = (ui.papersSeq || 0) + 1, papers = await getPapers(true);
  if (seq !== ui.papersSeq) return;
  ui.papers = papers;
  renderPapers();
}

function renderPapers() {
  // 快到期的在前，其余按最近打开；已经过了的截止日期不再提前
  const due = (p) => (p.deadline && !p.missing && daysLeft(p.deadline) >= 0 ? daysLeft(p.deadline) : Infinity);
  const rows = ui.papers.map((p, i) => [p, i]).sort(([a, i], [b, k]) => (due(a) === due(b) ? i - k : due(a) - due(b))).map(([p]) => p);
  const wait = rows.filter((p) => yours(p).length).length, body = $("papers-table").tBodies[0];
  const at = body.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  $("papers-sum").textContent = rows.length ? `${rows.length} 份稿件，${wait ? `${wait} 份有内容等你处理` : "没有等你处理的内容"}。` : "还没有打开过稿件。";
  $("papers-table").hidden = !rows.length;
  body.replaceChildren(...rows.map(paperRow));
  if (at) [...body.querySelectorAll("[data-key]")].find((b) => b.dataset.key === at)?.focus({ focusVisible: false });
}

function paperRow(p) {
  const here = p.path === ui.projectRoot, g = p.progress, broken = p.missing ? "找不到这个文件夹。改了名或挪了位置的，打开新的文件夹，批注会接过来；在移动硬盘上的，接上就会恢复。" : p.error;
  const td = (name, ...x) => el("td", { "data-name": x.some(Boolean) ? name : null }, ...x);
  const drop = here ? null : el("button", { type: "button", class: "quiet icon", "data-key": `x:${p.path}`, "aria-label": `从列表移除 ${p.label}`, title: "从列表移除，不删除稿件", onclick: () => forgetPaper(p).catch(papersError) }, icon("close"));
  const name = el("td", {}, el("button", { type: "button", class: "pp-go", "data-key": `go:${p.path}`, title: p.path, disabled: p.missing, text: p.label, onclick: () => { $("papers-dialog").close(); if (p.path !== ui.projectRoot) openFolder(p.path); } }),
    p.title ? el("span", { class: "pp-title", text: p.title }) : null, here ? el("span", { class: "where", text: "正在看" }) : null, broken ? el("span", { class: "where", text: broken }) : null);
  if (broken) return el("tr", {}, name, el("td", { colspan: 5 }), el("td", {}, drop));
  const bar = g?.total ? el("div", { class: "pp-bar", "aria-hidden": "true" }, el("i", { style: `width:${(100 * g.final) / g.total}%` })) : null;
  return el("tr", {}, name,
    g ? td("定稿", el("span", { text: g.total ? `${g.final} / ${g.total} 节` : "没有分节" }), bar, el("span", { class: "where", text: `${g.words.toLocaleString()} ${g.unit}${g.gaps ? `，${g.gaps} 处待补` : ""}` })) : td("定稿", el("span", { class: "where", text: "还没有编译成功过" })),
    td("等你处理", ...yours(p).map((text) => el("span", { class: "yours", text }))),
    td("等 AI 处理", p.todo ? el("span", { text: `${p.todo} 条批注` }) : null, p.ai ? el("span", { class: "where", text: `${p.ai} 正在修改` }) : null),
    td("截止", dueButton(p)),
    td("最近改动", p.touched_at ? el("span", { text: fmtTime(p.touched_at) }) : null),
    el("td", {}, drop));
}

function dueButton(p) {
  const n = p.deadline ? daysLeft(p.deadline) : null, [y, m, d] = (p.deadline || "").split("-").map(Number);
  const btn = el("button", { type: "button", class: `pp-date${n === null ? " where" : isSoon(n) ? " soon" : ""}`, "data-key": `due:${p.path}`, title: n === null ? "设置截止日期" : `${p.deadline}，点击修改`,
    text: n === null ? "设置" : `${y === new Date().getFullYear() ? "" : `${y}年`}${m}月${d}日，${dueText(n)}`, onclick: () => {
      const input = el("input", { type: "date", value: p.deadline, "aria-label": `${p.label} 的截止日期` });
      let done = false;
      const end = (save) => {
        if (done) return;
        done = true;
        const date = input.validity.badInput ? p.deadline : input.value; // 只填了一半：当作没改
        input.replaceWith(btn);
        if (save && (date || null) !== (p.deadline || null)) setDue(p, date).catch(papersError);
      };
      input.addEventListener("blur", () => end(true));
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); end(true); }
        if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); end(false); btn.focus(); }
      });
      btn.replaceWith(input);
      input.focus();
      try { input.showPicker(); } catch { /* 不支持时直接输入 */ }
    } });
  return btn;
}

const papersError = (e) => { $("papers-error").textContent = e.message; };

async function setDue(p, date) {
  $("papers-error").textContent = "";
  await api("/api/papers/deadline", { path: p.path, date: date || "" });
  await loadPapers();
}

async function forgetPaper(p) {
  if (!(await ask(`从列表移除“${p.label}”？`, "稿件文件夹和里面的批注都不会删除，重新打开这个文件夹就会回来。", "移除"))) return;
  $("papers-error").textContent = "";
  await api("/api/papers/forget", { path: p.path });
  await loadPapers();
}

async function openFolder(path) {
  projectError(null);
  if (!path.trim()) { projectError(new Error("请先填写或选择稿件文件夹")); return; }
  if (!(await leave())) return;
  try { await afterOpen(await api("/api/projects/open", { path })); } catch (e) { projectError(e); }
}

async function openSample() {
  if (!(await leave())) return;
  try { await afterOpen(await api("/api/projects/sample", {})); } catch (e) { projectError(e); }
}

async function afterOpen(res) {
  $("open-path").value = "";
  $("project-dialog").close();
  await refresh(true);
  if (res.moved_from) toast(`这份稿件原来在 ${res.moved_from}，批注、进度和译文都接过来了`);
  if (res.detected?.ambiguous) await openSettings(res.detected);
  else if (!ui.state.last_build) await build();
}

async function importZip() {
  projectError(null);
  const file = $("zip-file").files[0];
  if (!file) { projectError(new Error("请先选择 zip 文件")); return; }
  if (!(await leave())) return;
  const btn = $("btn-import");
  btn.disabled = true;
  btn.textContent = "正在导入";
  try {
    const q = new URLSearchParams({ name: file.name, dest: $("zip-dest").value.trim() });
    const data = await request(`/api/projects/import-zip?${q}`, { method: "POST", headers: { "X-ProofTeX-Token": TOKEN, "Content-Type": "application/zip" }, body: file });
    $("zip-file").value = "";
    $("zip-dest").value = "";
    toast(`已解压到 ${data.imported_to}`);
    const msg = $("toast-text").textContent;
    await afterOpen(data);
    if (ui.state.last_build?.status === "ok") toast(msg);
  } catch (e) {
    projectError(e);
  } finally {
    btn.disabled = false;
    btn.textContent = "导入";
  }
}

async function openSettings(detected = null) {
  const proj = ui.state?.project;
  if (!proj) return;
  $("settings-error").textContent = "";
  $("current-path").textContent = proj.root;
  $("auto-build").checked = store.get("autoBuild", true);
  if (!$("settings-dialog").open) $("settings-dialog").showModal();
  let det = detected;
  if (!det) {
    try { det = (await api("/api/projects/detect", { path: proj.root })).detected; } catch { det = null; }
  }
  const cands = det?.candidates?.length ? [...det.candidates] : [proj.main];
  if (!cands.includes(proj.main)) cands.unshift(proj.main);
  $("main-select").replaceChildren(...cands.map((c) => el("option", { value: c, text: c })));
  $("main-select").value = proj.main;
  $("engine-select").value = proj.engine;
  $("engine-reason").textContent = det && det.engine === proj.engine ? det.engine_reason : "";
  $("detect-notice").hidden = !detected?.ambiguous;
  $("detect-notice").textContent = detected?.ambiguous ? `这里有多个可能的主文件，暂时选了 ${proj.main}。请确认后点“保存并编译”。` : "";
  $("rc-row").hidden = !proj.has_latexmkrc || proj.trusted;
  const outside = new Set(git()?.extra_outside_repo || []);
  const paths = [...new Set([...(proj.extra_paths || []), ...(det?.external || [])])];
  $("extra-list").replaceChildren(...paths.map((x) => extraItem(x, (proj.extra_paths || []).includes(x), outside.has(x))));
  if (!paths.length) $("extra-list").append(el("li", { class: "where", text: "没有发现引用稿件文件夹以外的文件。" }));
}

function extraItem(path, checked, outside) {
  const cb = el("input", { type: "checkbox", value: path });
  cb.checked = checked;
  return el("li", {}, el("label", {}, cb, ` ${path}`),
    outside ? el("span", { class: "where", text: "（不在同一个 git 仓库中，只参与编译，不参与版本对比）" }) : null);
}

function addExtra() {
  const v = $("extra-add").value.trim();
  if (!v) return;
  $("extra-list").querySelector("li.where")?.remove();
  $("extra-list").append(extraItem(v, true, false));
  $("extra-add").value = "";
}

async function saveConfig() {
  $("settings-error").textContent = "";
  try {
    const extra = [...$("extra-list").querySelectorAll("input:checked")].map((x) => x.value);
    await api("/api/projects/config", { main: $("main-select").value, engine: $("engine-select").value, extra_paths: extra });
    useCompare(null);
    $("settings-dialog").close();
    await refresh(true);
    await build();
  } catch (e) { $("settings-error").textContent = e.message; }
}

async function trustRc() {
  if (!(await ask("启用 latexmkrc？", "latexmkrc 可以在你的电脑上执行任意命令。只在你确定这份稿件来源可信时启用。", "信任并启用", true))) return;
  try {
    await api("/api/projects/trust", {});
    await refresh(true);
    await openSettings();
  } catch (e) { $("settings-error").textContent = e.message; }
}

// ---------- 编译和进度 ----------
/** redo：上一次编译途中源码又改了，接着再编一遍。 */
function build(redo = false) {
  if (ui.building) return ui.building.promise;
  const mine = ui.building = { start: Date.now(), promise: null, again: false, redo, edits: ui.edits, from: ui.state?.shown_build?.id };
  $("btn-build").disabled = true;
  $("btn-build").classList.add("busy");
  tick();
  ui.building.promise = (async () => {
    try {
      if (ui.state?.project && !ui.state.shown_build) syncView().catch(() => {});
      await api("/api/build", {});
    } catch (e) {
      if (e.code !== "build_running" && ui.building === mine) { ui.autoTries = 2; fail(e); }
    } finally {
      if (ui.building === mine) {
        buildDone();
        if (mine.again) build(true);
      }
    }
    await refresh(true);
    if (ui.cmp?.data?.build_id === mine.from) return; // 没编成：页面上还是原来那一版
    const over = [...ui.going].filter(([, job]) => job.edit <= mine.edits).map(([id]) => id); // 已经算进这一版却还在：别处又改了回来
    for (const id of over) ui.going.delete(id);
    if (over.length) redraw(over);
  })();
  return mine.promise;
}

function buildDone() {
  ui.building = null;
  $("btn-build").disabled = false;
  $("btn-build").classList.remove("busy");
  $("build-label").textContent = "编译";
  tick();
}

function tick() {
  if (ui.building) {
    const s = (Date.now() - ui.building.start) / 1000, usual = ui.state?.last_build?.seconds || 10;
    $("build-label").textContent = s < 1 ? "编译中" : fmtSeconds(s); // 图标在转，写已用的时间就够了；字短，顶栏不来回挪
    progress(s, usual);
  } else if (ui.rev?.busy) {
    const s = (Date.now() - ui.rev.start) / 1000, usual = store.get(`revSeconds:${ui.projectRoot}`) || 1.4 * (ui.state?.last_build?.seconds || 5);
    $("mark-state").textContent = `正在把修改排进正文${s < 1 ? "" : `，已用 ${fmtSeconds(s)}`}`;
    progress(s, usual);
  } else progress(0, 0);
  const a = ui.state?.ai;
  if (a?.status === "running") $("ai-time").textContent = fmtSeconds(Date.now() / 1000 - a.started);
  catchUp(); // 例如“撤销”过了时限，攒着的新结果这时换上
}

/** 工具栏下缘的进度线，参考上次用时；只是估计，不会走满。 */
function progress(s, usual) {
  $("progress").hidden = !usual;
  $("progress").style.width = usual ? `${Math.round(96 * (1 - Math.exp((-2.2 * s) / usual)))}%` : "0";
}

function saveBlob(data, type, name) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  el("a", { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function downloadPdf(view = null) {
  const { shown_build: b, project } = ui.state;
  try {
    saveBlob(await api(`/api/pdf/${b.id}${viewQuery(view)}`), "application/pdf", `${project.name}${view ? "-修订稿" : ""}.pdf`);
  } catch (e) { fail(e); }
}

function setTheme(t) {
  store.set("look", t);
  applyTheme();
}
const darkMedia = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  const t = store.get("look", "dark");
  const dark = t === "dark" || (t === "auto" && darkMedia.matches), paper = store.get("darkPaper", false);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.dataset.paper = dark && paper ? "dark" : "light";
  $("btn-light").querySelector("use").setAttribute("href", dark ? "#i-lamp" : "#i-lamp-off");
  $("btn-light").title = $("btn-light").ariaLabel = dark ? "开灯：换成浅色" : "关灯：换成黑色";
  $("m-paper").hidden = !dark;
  $("m-paper").setAttribute("aria-checked", String(paper));
  for (const b of document.querySelectorAll("[data-theme-set]")) b.setAttribute("aria-pressed", String(b.dataset.themeSet === t));
}

/** 展开或收起一个菜单。收起时焦点回到打开它的按钮：接着打开的弹窗关掉后，也回到那里。 */
function unfold(menu, button, on) {
  const inside = !on && menu.contains(document.activeElement);
  menu.hidden = !on;
  button.setAttribute("aria-expanded", String(on));
  if (inside) button.focus({ preventScroll: true, focusVisible: false });
}

function toggleMenu(on = $("more-menu").hidden) {
  unfold($("more-menu"), $("btn-more"), on);
  if (on) $("more-menu").querySelector("button:not(:disabled)")?.focus({ focusVisible: false });
}

// ---------- 查找 ----------
function openFind() {
  if (!ui.loaded) return;
  if (ui.draft?.text && ui.draft.text.length <= 80 && !$("composer-body").value.trim()) { // 刚选中的字：就找它
    $("find-text").value = ui.draft.text;
    closeComposer();
    window.getSelection()?.removeAllRanges();
  }
  if ($("find-bar").hidden) ui.sought = null;
  $("find-bar").hidden = false;
  $("find-text").focus();
  $("find-text").select();
  if ($("find-text").value) runSearch(false).catch(fail);
}

function closeFind() {
  if ($("find-bar").hidden) return;
  shut($("find-bar"));
  find.clear();
  drawRuler();
}

/** 眼前看到的是哪一段。边打字边找时，页面自己翻走了，仍从开始找的地方算起；人自己滚过了才重新算。 */
function lookingAt() {
  const v = $("viewer"), { top, bottom } = v.getBoundingClientRect();
  if (ui.sought?.doc === ui.doc && Math.abs(ui.sought.top - v.scrollTop) < 2) return ui.sought.view;
  const at = (y, p) => ({ page: p?.num || 1, y: p ? (y - p.el.getBoundingClientRect().top) / p.scale : 0 });
  const view = [at(top + 40, ui.pages.find((p) => p.el.getBoundingClientRect().bottom > top + 40)), at(bottom - 30, ui.pages.findLast((p) => p.el.getBoundingClientRect().top < bottom - 30))];
  ui.sought = { doc: ui.doc, top: v.scrollTop, view };
  return view;
}

/** 这一页上的改动：查找时，红字夹在中间也认得出整句。 */
const editsOn = (page) => (ui.view ? hunks().filter((h) => posOf(h).some((p) => p.page === page)) : []).map((h) => {
  if (!sidesOf.has(h)) {
    const sides = [h.old_text || "", h.new_text || ""].map((s) => plainTex(s));
    sidesOf.set(h, { sides, parts: [wordDiff, readableDiff].flatMap((f) => f(...sides)).filter((p) => p.op !== "eq").map((p) => p.text) });
  }
  return sidesOf.get(h);
});
const sidesOf = new WeakMap();

async function runSearch(scroll = true) {
  await find.search(ui.doc, $("find-text").value, lookingAt(), editsOn);
  showHit(scroll);
}

function showHit(scroll) {
  const here = find.paint(ui.pages), hit = find.current();
  drawRuler();
  if (!hit || !scroll) return;
  if (!here) { // 该页渲染后会再次调用，滚动到准确位置
    goTo(hit.page, hit.y, 1 / 3);
    if (ui.sought) ui.sought.top = $("viewer").scrollTop;
    return;
  }
  const v = $("viewer"), r = here.getBoundingClientRect(), vb = v.getBoundingClientRect(), to = v.scrollTop + r.top - vb.top - vb.height / 3;
  if (r.top > vb.top + 60 && r.bottom < vb.bottom - 40) return;
  depart(to);
  v.scrollTop = to;
  if (ui.sought) ui.sought.top = v.scrollTop;
}

function stepFind(dir) {
  find.step(dir);
  showHit(true);
}

// ---------- 键盘 ----------
function submitKeys(ta, save, cancel) {
  ta.addEventListener("keydown", (ev) => {
    if (ev.isComposing) return;
    if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); Promise.resolve(save(ev)).catch(fail); }
    if (ev.key === "Escape" && cancel) { ev.preventDefault(); ev.stopPropagation(); cancel(); }
  });
}

let tabbed = false; // 焦点是用 Tab 走过来的，还是鼠标点出来的
const PAGING = new Set(["PageDown", "PageUp", "Home", "End", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", " "]);
/** 翻阅的键随时管用，不必先点一下论文。只有用 Tab 走到了能滚动的列表里、停在按钮上按空格时，才归它们用；鼠标点过的不算。 */
function pageKey(ev) {
  const v = $("viewer"), at = ev.target;
  if (ev.defaultPrevented || !ui.pages.length || (ev.key === " " && tabbed && at.closest("button, a, summary, [role=link]"))) return;
  unpeek();
  const side = { ArrowLeft: -1, ArrowRight: 1 }[ev.key];
  if (side) { // 左右：整页翻；页面比窗口宽时，照常左右移动
    if ((at !== document.body && !v.contains(at)) || v.scrollWidth > v.clientWidth + 1) return;
    const i = ui.pages.indexOf(currentPage()), inside = v.scrollTop - scrollFor(ui.pages[i]) > 60;
    ev.preventDefault();
    return glide(scrollFor(ui.pages[Math.max(0, Math.min(ui.pages.length - 1, side < 0 && inside ? i : i + side))]));
  }
  for (let n = tabbed || v.contains(at) ? at : null; n && n !== document.body; n = n.parentElement) if (n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY)) return;
  v.focus({ preventScroll: true }); // 接下来由浏览器自己滚
}

function onKey(ev) {
  if (ev.key === "Tab") tabbed = true;
  if (ev.isComposing || document.querySelector("dialog[open]")) return;
  const has = !!ui.state?.project, mod = ev.ctrlKey || ev.metaKey;
  if (mod && !ev.altKey && !ev.shiftKey && has) {
    if (ev.key === "s") { ev.preventDefault(); if ($("editor").hidden) build(); return; }
    if (ev.key === "f" && ui.loaded) { ev.preventDefault(); openFind(); return; }
    if (ev.key === "z" && !ev.target.closest("input, textarea") && stepBack()) { ev.preventDefault(); return; }
    if (ev.key === "Enter" && ui.draft && writing() && !ev.target.closest("input, textarea")) { ev.preventDefault(); nextHere(); return; }
  }
  if (ui.loaded && (ev.key === "F3" || (mod && !ev.altKey && ev.key.toLowerCase() === "g"))) {
    ev.preventDefault();
    if (!$("find-text").value) openFind();
    else if (!$("find-bar").hidden) stepFind(ev.shiftKey ? -1 : 1);
    else { $("find-bar").hidden = false; runSearch().catch(fail); }
    return;
  }
  if (ev.key === "Escape") {
    if (!$("paper-menu").hidden) { togglePapers(false); $("btn-project").focus(); } else if (!$("ver-menu").hidden) { toggleVersions(false); $("btn-versions").focus(); } else if (!$("more-menu").hidden) { toggleMenu(false); $("btn-more").focus(); } else if (!$("commit-form").hidden) { $("commit-form").hidden = true; $("btn-commit").focus(); }
    else if (!$("find-bar").hidden) closeFind();
    else if (!$("chg-pop").hidden) hideChangePop();
    else if (ui.draft) dismissComposer();
    else if (ui.placing) { ui.placing = null; hideToast(); redraw(); }
    else if (narrow()) { showSide(false); showLeft(false); }
    else if (ui.active) { const had = ui.active; letGo(); redraw([had]); }
    return;
  }
  if (mod || ev.altKey || ev.target.closest("input, textarea, select")) return;
  if (ui.draft && (ev.key === "Process" || (ev.key.length === 1 && ev.key !== " "))) return $("composer-body").focus({ preventScroll: true }); // 点过别处再接着打字：字还是写进纸条，不当快捷键
  if (ev.key === "?") return $("keys-dialog").showModal();
  if (!has) return;
  if (PAGING.has(ev.key)) return pageKey(ev);
  const h = hunks().find((x) => x.id === ui.active), c = comments().find((x) => x.id === ui.active);
  const run = {
    j: () => stepOn(1), k: () => stepOn(-1), c: () => h && startComment(h),
    a: () => (h ? keep(h) : c && handled(c) && closeComment(c, true).catch(fail)),
    r: () => (h ? !ev.repeat && !aiRunning() && !isGoing(h) && revert([h.id]) : c && focusReply(c)),
    e: () => c && !["in_progress", "resolved"].includes(c.status) && startEdit(c),
    delete: () => c && !ev.repeat && c.status !== "in_progress" && removeComment(c).catch(fail),
    g: openGeneral, p: () => togglePapers(), "+": () => zoom(1), "=": () => zoom(1), "-": () => zoom(-1), 0: () => zoom(0),
    "\\": () => showSide(sideHidden(), true), "[": () => showLeft(leftHidden(), true),
  }[ev.key.toLowerCase()];
  if (run) { ev.preventDefault(); run(); }
}

/** 回复选中的批注：还没有往来的，从批注本身回起。 */
function focusReply(c) {
  if (!c.replies.length || c.status === "resolved") ui.replyTo = { cid: c.id, id: 0 };
  redraw();
  focusDraft(`reply:${c.id}`);
}

// ---------- 启动 ----------
const on = (id, type, fn) => $(id).addEventListener(type, fn);
/** 边打边找的输入框：拼音还没变成字，不拿半截拼音去找。 */
const typed = (id, fn) => { on(id, "input", (ev) => { if (!ev.isComposing) fn(); }); on(id, "compositionend", fn); };
on("btn-build", "click", () => { ui.autoTries = 0; build(); });
on("tab-comments", "click", () => setTab("comments"));
on("tab-changes", "click", () => setTab("changes"));
on("tab-translation", "click", () => setTab("translation"));
on("viewer", "pointerdown", onPointerDown);
on("viewer", "mousedown", onMouseDown);
on("pages", "dblclick", (ev) => setTimeout(() => commentDouble(ev), 0));
on("pages", "pointerleave", () => { ui.mouse = null; showObjectHover(null, null); hideLineAdd(); pointAt(null); pointLink(null, null); });
on("viewer", "scroll", onScroll);
on("viewer", "scrollend", fillIn);
window.addEventListener("popstate", onTravel);
on("btn-back", "click", () => history.back());
on("build-fix", "click", () => fixError().catch(fail));
window.addEventListener("pointermove", onPointerMove);
window.addEventListener("pointerup", onPointerUp);
window.addEventListener("keyup", (ev) => { if (ev.key === "Alt") document.body.classList.remove("alt-drag"); });
document.addEventListener("keydown", onKey);
for (const t of ["click", "keydown", "focusin", "focusout"]) document.addEventListener(t, onSpoken, true);
document.documentElement.addEventListener("pointerleave", () => pointLink(null, null));
document.addEventListener("pointerdown", () => { tabbed = false; }, true);
for (const t of ["wheel", "pointerdown"]) $("viewer").addEventListener(t, still, { passive: true, capture: true });
$("viewer").addEventListener("wheel", unpeek, { passive: true });
/* 用鼠标点顶栏、窄条上的按钮，焦点不离开原处：批注接着写，空格还是翻页，不会把那个按钮再按一次 */
for (const n of document.querySelectorAll("#toolbar, #rail, .edge, .tabs")) n.addEventListener("mousedown", (ev) => { if (ev.target.closest("button")) ev.preventDefault(); });
document.addEventListener("copy", (ev) => { // 选中论文里的字，焦点就到了纸条上：这时按 Ctrl+C，复制的是选中的字
  const ta = $("composer-body");
  if (!ui.draft?.text || document.activeElement !== ta || ta.selectionStart !== ta.selectionEnd) return;
  ev.preventDefault();
  ev.clipboardData.setData("text/plain", tidy(ui.draft.text));
  toast("已复制选中的文字");
});
document.addEventListener("compositionstart", (ev) => { ui.composing = !!ev.target.dataset?.draft; });
document.addEventListener("compositionend", () => {
  ui.composing = false;
  if (ui.listsStale) { ui.listsStale = false; setTimeout(redraw, 0); }
  setTimeout(catchUp, 0);
});
on("btn-versions", "click", () => toggleVersions());
on("ver-list", "keydown", (ev) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key], all = [...$("ver-list").querySelectorAll(".ver")];
  if (step) { ev.preventDefault(); all[all.indexOf(document.activeElement.closest("li")?.querySelector(".ver")) + step]?.focus(); }
});
for (const id of ["btw-base", "btw-head"]) on(id, "change", () => showBetween().catch(fail));
on("btn-commit", "click", openCommitForm);
on("commit-form", "submit", submitCommit);
on("commit-cancel", "click", () => { $("commit-form").hidden = true; $("btn-commit").focus({ focusVisible: false }); });
on("btn-git-init", "click", gitInit);
on("show-closed", "change", () => { renderLists(); renderOverlays(); });
on("btn-project", "click", () => (ui.state?.project ? togglePapers() : openProjectDialog().catch(projectError)));
on("pm-open", "click", () => { togglePapers(false); openProjectDialog().catch(projectError); });
on("pm-all", "click", () => openPapers().catch(papersError));
on("w-all", "click", () => openPapers().catch(papersError));
typed("pm-find", () => renderPaperMenu());
on("paper-menu", "keydown", paperKeys);
on("papers-open", "click", () => { $("papers-dialog").close(); openProjectDialog().catch(projectError); });
window.addEventListener("pagehide", savePos);
on("w-open", "click", () => openProjectDialog().catch(projectError));
on("w-zip", "click", () => openProjectDialog("zip-section").catch(projectError));
on("w-sample", "click", openSample);
on("btn-sample", "click", openSample);
on("btn-open", "click", () => openFolder($("open-path").value));
on("open-path", "keydown", (ev) => { if (ev.key === "Enter" && !ev.isComposing) openFolder($("open-path").value); });
on("btn-import", "click", importZip);
on("btn-save-config", "click", saveConfig);
on("btn-extra-add", "click", addExtra);
on("extra-add", "keydown", (ev) => { if (ev.key === "Enter" && !ev.isComposing) addExtra(); });
on("btn-trust", "click", trustRc);
on("auto-build", "change", () => store.set("autoBuild", $("auto-build").checked));
on("zoom-label", "click", () => zoom(0));
on("zoom-in", "click", () => zoom(1));
on("zoom-out", "click", () => zoom(-1));
on("btn-side", "click", () => showSide(sideHidden(), true));
for (const t of ["comments", "changes", "translation"]) on(`rail-${t}`, "click", (ev) => { setTab(t); showSide(true, true); if (!ev.detail) $(`tab-${t}`).focus({ focusVisible: false }); });
on("rail-ai", "click", () => showSide(true, true));
on("page-input", "focus", () => $("page-input").select());
on("page-input", "change", () => {
  const n = Math.min(ui.pages.length, Math.max(1, parseInt($("page-input").value, 10) || 1));
  $("page-input").blur();
  goTo(n);
  updatePageLabel();
});
on("btn-left", "click", () => showLeft(leftHidden(), true));
on("edge-left", "click", () => showLeft(leftHidden(), true));
on("edge-side", "click", () => showSide(sideHidden(), true));
new MutationObserver(edges).observe(document.body, { attributes: true, attributeFilter: ["class"] });
edges();
on("left-close", "click", (ev) => { showLeft(false, true); if (!ev.detail) $("btn-left").focus({ focusVisible: false }); });
splitter("split-left", "left", 1, () => showLeft(false, true));
splitter("split-side", "side", -1, () => showSide(false, true));
on("out-list", "keydown", (ev) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key], all = [...$("out-list").querySelectorAll(".out-go")];
  if (!step || !all.length) return;
  ev.preventDefault();
  const at = all.indexOf(ev.target.closest("li")?.querySelector(".out-go"));
  all[Math.min(all.length - 1, Math.max(0, at + step))].focus();
});
on("m-ai", "click", () => { toggleMenu(false); openAiSetup().catch(fail); });
on("ai-hint-open", "click", () => openAiSetup().catch(fail));
on("ai-stop", "click", () => post("/api/ai/cancel", {}).catch(fail));
on("ai-close", "click", () => { store.set("aiHidden", ui.state.ai?.finished); $("ai-bar").hidden = $("rail-ai").hidden = true; });
on("chg-prev", "click", () => stepOn(-1));
on("chg-next", "click", () => stepOn(1));
on("btn-keep-all", "click", keepAll);
on("btn-revert-all", "click", revertAll);
on("filter-section", "change", () => { const v = $("filter-section").value; $("filter-section").blur(); setFilter({ section: v === "*" ? null : v }); });
on("hide-kept", "change", () => { store.set("hideKept", $("hide-kept").checked); renderLists(); });
on("toast-undo", "click", () => undoing.run?.());
on("composer", "submit", saveComposer);
on("composer-body", "focus", hideOffer);
on("composer-cancel", "click", () => dismissComposer());
on("composer-edit", "click", openEditor);
submitKeys($("composer-body"), saveComposer, dismissComposer);
on("editor", "submit", saveEditor);
for (const t of ["compositionstart", "input", "compositionend"]) on("editor-text", t, inkComposing);
on("editor-cancel", "click", cancelEditor);
submitKeys($("editor-text"), saveEditor, cancelEditor);
on("btn-general", "click", openGeneral);
on("general-cancel", "click", () => { $("general-form").hidden = true; });
on("general-form", "submit", saveGeneral);
submitKeys($("general-body"), saveGeneral, () => { $("general-form").hidden = true; });
on("btn-close-all", "click", () => closeAll().catch(fail));
on("btn-more", "click", () => toggleMenu());
on("btn-light", "click", () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
on("more-menu", "keydown", (ev) => {
  const all = [...$("more-menu").querySelectorAll("button:not(:disabled)")].filter((b) => b.offsetWidth), i = all.indexOf(document.activeElement);
  const to = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1, Home: 0, End: -1 }[ev.key];
  if (to === undefined) return;
  ev.preventDefault();
  ev.stopPropagation(); // 不然论文会跟着滚
  all.at(to % all.length).focus();
});
on("m-settings", "click", () => { toggleMenu(false); openSettings().catch(fail); });
on("m-review", "click", () => { toggleMenu(false); openReviewDialog(); });
for (const [id, only] of [["rv-all", false], ["rv-only", true]]) on(id, "click", () => { ui.reviewOnly = only; ui.active = null; redraw(); });
on("btn-letter", "click", openLetter);
for (const f of ["docx", "tex"]) on(`letter-${f}`, "click", () => downloadLetter(f).catch((e) => { $("letter-dialog").close(); fail(e); }));
for (const [id, fn] of [["rvd-split", splitReview], ["rvd-add", addReviews]]) on(id, "click", () => fn().catch((e) => { $("rvd-error").textContent = e.message; }));
on("rvd-back", "click", openReviewAgain);
on("rvd-undo", "click", uncutPart);
on("rv-progress", "click", nextBlank);
on("letter-blank", "click", () => { $("letter-dialog").close(); nextBlank(); });
for (const d of document.querySelectorAll("dialog")) d.addEventListener("keydown", (ev) => { // 弹窗里也是 Ctrl+Enter 确定
  const ok = ev.key === "Enter" && (ev.ctrlKey || ev.metaKey) && !ev.isComposing && [...d.querySelectorAll("button.primary")].find((b) => b.offsetWidth && !b.disabled);
  if (ok) { ev.preventDefault(); ev.stopPropagation(); ok.click(); }
});
for (const d of document.querySelectorAll("dialog")) d.addEventListener("close", () => { // 焦点回到打开它的按钮；不是用 Tab 走过去的，就不画框
  const at = document.activeElement;
  if (!tabbed && at?.matches(":focus-visible") && !at.matches("textarea, input")) { at.blur(); at.focus({ preventScroll: true, focusVisible: false }); }
});
$("review-dialog").addEventListener("keydown", (ev) => { // 在文字框里，Ctrl+Z 撤销的是打字
  if (ev.key.toLowerCase() === "z" && (ev.ctrlKey || ev.metaKey) && !ev.target.closest("textarea") && cuts.length) { ev.preventDefault(); ev.stopPropagation(); uncutPart(); }
});
on("m-download", "click", () => { toggleMenu(false); downloadPdf(); });
on("m-download-rev", "click", () => { toggleMenu(false); downloadPdf(ui.rev?.view); });
on("btn-notes", "click", () => { store.set("notes", !showNotes()); ui.active = null; renderShow(); renderLists(); renderOverlays(); });
on("btn-tr", "click", () => {
  const on = !fulltext.notesOn();
  if (on && !ui.margins) { setTab("translation"); showSide(true); return toast(ui.fit ? "窗口太窄，页边放不下译文，请在右侧看。" : "放得这么大，页边放不下译文。请在右侧看，或先缩小论文。"); }
  const ready = fulltext.toggleNotes(on);
  renderShow();
  refit();
  renderOverlays();
  ready.catch(fail);
});
on("btn-marks", "click", () => { store.set("marks", !showMarks()); hideChangePop(); syncView().catch(fail); });
on("composer-translate", "click", () => translateDraft().catch(fail));
on("composer-translate-para", "click", () => translateDraft(false, true).catch(fail));
on("m-translate", "click", () => { toggleMenu(false); openTranslateSettings(); });
on("tr-form", "submit", async (ev) => {
  ev.preventDefault();
  try { await saveTranslate(); } catch (e) { $("tr-error").textContent = e.message; return; }
  const done = trDone;
  $("tr-dialog").close();
  done?.();
});
on("tr-test", "click", testTranslate);
on("tr-form", "change", trChanged);
on("m-keys", "click", () => { toggleMenu(false); $("keys-dialog").showModal(); });
for (const b of document.querySelectorAll("[data-theme-set]")) b.addEventListener("click", () => setTheme(b.dataset.themeSet));
for (const b of document.querySelectorAll("[data-close]")) b.addEventListener("click", () => b.closest("dialog").close());
on("m-paper", "click", () => { store.set("darkPaper", !store.get("darkPaper", false)); applyTheme(); });
darkMedia.addEventListener("change", applyTheme);
document.addEventListener("pointerdown", (ev) => {
  if (!ev.target.closest("#more-menu, #btn-more")) toggleMenu(false);
  if (!$("paper-menu").hidden && !ev.target.closest("#paper-menu, #btn-project")) togglePapers(false);
  if (!$("ver-menu").hidden && !ev.target.closest("#ver-menu, #btn-versions")) toggleVersions(false);
  if (!ev.target.closest("#commit-form, #btn-commit, #toast") && !$("commit-msg").value.trim()) $("commit-form").hidden = true;
});
on("btn-find", "click", openFind);
on("find-close", "click", closeFind);
on("find-prev", "click", () => stepFind(-1));
on("find-bar", "submit", (ev) => { ev.preventDefault(); stepFind(1); });
on("find-text", "keydown", (ev) => { if (ev.key === "Enter" && ev.shiftKey && !ev.isComposing) { ev.preventDefault(); stepFind(-1); } });
let findTimer = null;
typed("find-text", () => { clearTimeout(findTimer); findTimer = setTimeout(() => runSearch().catch(fail), 200); });
on("btn-reload", "click", () => location.reload());

let resizeTimer = null;
let wasNarrow = narrow();
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (narrow() !== wasNarrow) { // 拖窄后侧栏会浮在论文上面：先收起来，拖宽时再按原来的
      wasNarrow = narrow();
      if (ui.projectRoot && !$("sidebar").querySelector("textarea:focus")) firstSide();
    }
    for (const k of ["left", "side"]) setWidth(k, sideWidth(k)); // 窗口变窄时栏也收窄，变宽后恢复
    if (crowded()) document.body.classList.add("left-hidden");
  }, 150);
});
$("viewer").addEventListener("wheel", (ev) => { // Ctrl+滚轮（或触控板捏合）只缩放论文，不缩放整个界面
  if (!ev.ctrlKey) return;
  ev.preventDefault();
  ui.fit = false;
  const d = ev.deltaMode ? ev.deltaY * 33 : ev.deltaY; // 滚轮一格约 100，触控板捏合每次只有几个
  glass.hand = true;
  zoomTo((glass.frame ? glass.to : ui.scale) * Math.exp(-d / (Math.abs(d) < 40 ? 110 : 640)), ev.clientX, ev.clientY);
}, { passive: false });
let viewWidth = 0;
new ResizeObserver(() => { // 开关、拖动侧栏和改变窗口大小：论文当场跟着变
  const w = $("viewer").clientWidth;
  if (w && w !== viewWidth) { viewWidth = w; refit(); }
}).observe($("viewer"));
{ const seen = new ResizeObserver(align); for (const e of document.querySelectorAll("#toolbar > .grow")) seen.observe(e); } // 顶栏的字变长变短（例如编译时写着“12 秒”），页码仍对着论文中线
for (const id of ["composer", "chg-pop"]) new ResizeObserver(() => { if (ui.slip?.pop.id === id && $(id).offsetHeight !== ui.slip.h) replaceSlip(); }).observe($(id)); // 越写越长时，别的便签接着让

const zipIn = (ev) => [...(ev.dataTransfer?.items || [])].some((x) => x.kind === "file");
window.addEventListener("dragover", (ev) => { if (zipIn(ev) && !document.querySelector("dialog[open]")) { ev.preventDefault(); $("drop-hint").hidden = false; } });
window.addEventListener("dragleave", (ev) => { if (!ev.relatedTarget) $("drop-hint").hidden = true; });
window.addEventListener("drop", async (ev) => {
  if ($("drop-hint").hidden) return;
  ev.preventDefault();
  $("drop-hint").hidden = true;
  const files = ev.dataTransfer.files;
  if (!/\.zip$/i.test(files[0]?.name || "")) return toast("只能拖入 zip 文件。文件夹请点左上角的稿件名打开。", { bad: true });
  $("zip-file").files = files;
  await openProjectDialog("zip-section").catch(projectError);
});
window.addEventListener("beforeunload", (ev) => { if (unsaved()) ev.preventDefault(); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !ui.state) return;
  setTitle();
  beat(); // 切回来时马上看有没有新的：在后台时，浏览器会把定时查询放慢到一分钟一次
});

function connection(e) {
  ui.misses = e && ["offline", "expired", "project_not_found"].includes(e.code) ? ui.misses + 1 : 0;
  if (e?.code === "expired" && !unsaved() && Date.now() - (Number(sessionStorage.getItem("prooftex.reload")) || 0) > 30000) { // 更新后重新启动了：没有写到一半的内容，直接换上新的
    sessionStorage.setItem("prooftex.reload", Date.now());
    return location.reload();
  }
  $("offline").hidden = ui.misses < 2;
  if (!ui.misses) return;
  $("btn-reload").hidden = e.code !== "expired";
  $("offline-text").textContent = e.code === "expired" ? "ProofTeX 已更新，刷新页面后继续。没写完的内容请先复制出来。"
    : e.code === "project_not_found" ? "找不到稿件文件夹了。改了名或挪了位置的话，点左上角的稿件名打开新的文件夹，批注会接过来。" : "连接不上本机的 ProofTeX 服务。重新启动它，这里会自动接上。";
}

fulltext.init({ ui, pageLines, sentenceRects, goTo, currentPage, redraw: renderOverlays, relayout: () => { refit(); renderOverlays(); }, setup: openTranslateSettings,
  openPdf: async (build) => pdfTask(await api(`/api/pdf/${build}`)),
  open: () => { setTab("translation"); showSide(true); },
  settings: async () => (trSet ||= (await api("/api/translate/settings")).settings) });
applyTheme();
setTab("comments");
setInterval(tick, 500);
setTimeout(() => api("/api/projects").then(({ version }) => { $("about").textContent = `ProofTeX ${version}`; }).catch(() => {}), 2000); // 不急，先让论文出来
showStale();
window.booted = true;
refresh(true).catch((e) => showEmpty("没能打开稿件", e.message, ["重试", () => location.reload()]));
/** 后台有变化（AI 进度、别处的修改）时自动更新；连接断了就每秒试一次。 */
function beat() {
  clearTimeout(beat.next);
  return refresh().then(() => connection(null), connection).finally(() => {
    clearTimeout(beat.next);
    beat.next = setTimeout(beat, ui.misses ? 1000 : aiRunning() ? 1200 : 4000);
  });
}
beat.next = setTimeout(beat, 4000);
