// ProofTeX 界面：在排版后的 PDF 上写批注、看 AI 的回复、查看并取舍 AI 的修改。
// - 批注：选中文字即打开批注框；图表公式悬停时可批注整体；Alt+拖动框选区域；也可对整篇提要求。
// - 修改：与所选 git 版本对比，经 SyncTeX 定位到 PDF。每处可保留（不再提示）或撤回（恢复源码）。
// - AI：由作者在外部运行，通过命令行领取批注、改稿并交回（见 handoff.py）；状态显示在右侧顶部。
// 批注和论文内容一律作为数据处理：只用 textContent 写入页面，不拼接 HTML。
import * as pdfjsLib from "/static/vendor/pdfjs/pdf.min.mjs";
import { clientRectToPdf, dragRect, mergeLineRects, pdfRectToCss, splitBlocks, stackNotes } from "/static/geometry.js";
import { wordDiff } from "/static/diff.js";
import { FORMULA, findSentence, groupLines, linkLines, nearestBox, paragraphAt, sentenceAt } from "/static/lines.js";
import { changesFor, handledIds } from "/static/link.js";
import * as find from "/static/find.js";
import * as fulltext from "/static/fulltext.js";
import { allMatches, restOnPage, squash } from "/static/text.js";
import { $, TOKEN, api, ask, el, fail, fmtSeconds, fmtTime, hideToast, icon, px, request, setPaper, store, toast, undoing } from "/static/util.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = "/static/vendor/pdfjs/pdf.worker.min.mjs";

const STATUS = { pending: "待处理", in_progress: "AI 处理中", awaiting_review: "AI 已改，等你确认", resolved: "已关闭", needs_rework: "待处理" };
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
  state: null,
  stateKey: "",
  projectRoot: undefined,
  doc: null,
  task: null,
  docKey: null,
  pagesKey: null, // 页面上已经换好的是哪份 PDF；docKey 先变，页面画好后才换
  view: null, // 正在显示的修订稿；null 为原 PDF
  viewCmp: null, // 修订稿对应的对比（cmpId）
  viewPos: null, // 修订稿上各处修改的位置
  rev: null, // 最近一次请求的修订稿 { key, promise, view, pos, error }
  revTimer: 0,
  loaded: null, // 正在显示的编译编号
  pages: [],
  observer: null,
  layoutSeq: 0,
  outline: [],
  progress: null,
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
const textNow = (a) => (a.note === "rewritten" ? a.source_text : a.selected_text) || "";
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
const pendingHunks = () => hunks().filter((h) => !isKept(h));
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
/** 列表中显示和排序用：新修订稿排好之前，先按原 PDF 的位置。 */
const placeOf = (h) => (staleView() ? h.pos : posOf(h))?.[0];
const showMarks = () => store.get("marks", true);
const showNotes = () => store.get("notes", true);
/** 作者正在写东西：此时不更换页面。 */
const writing = () => !!(ui.draft && $("composer-body").value.trim()) || !$("editor").hidden;
/** 批注框开着、正按着鼠标选字或输入法正在组字：也先不换页，免得选区和批注框突然消失。 */
const hold = () => writing() || !!ui.draft || (!!ui.commenting && !$("chg-pop").hidden) || !!ui.down || !!ui.drag || ui.composing;
const PLAIN_AFTER = 800; // 修订稿超过这么久（毫秒）还没排好，就先显示普通 PDF

function diffNode(h) {
  const box = el("div", { class: "diff" });
  const parts = wordDiff(h.old_text || "", h.new_text || "");
  while (parts.length && !parts[0].text.trim()) parts.shift(); // 首尾的空行不占地方
  while (parts.length && !parts.at(-1).text.trim()) parts.pop();
  if (parts.every((x) => x.op === "eq")) return el("div", { class: "diff muted", text: "只改了空行或空格" });
  parts[0] = { ...parts[0], text: parts[0].text.replace(/^\s*\n/, "") };
  parts.push({ ...parts.pop() });
  parts.at(-1).text = parts.at(-1).text.trimEnd();
  for (const part of parts) {
    if (part.op === "eq") box.append(part.text);
    else box.append(el(part.op === "del" ? "del" : "ins", { text: part.text }));
  }
  if (h.cut?.[0]) box.prepend("… ");
  if (h.cut?.[1]) box.append(" …");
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
  const data = await api(`/api/state${viewQuery()}`);
  if (!force && pressed) return; // 正按着鼠标：此时重建按钮，这一下就点空了；下次轮询再更新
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
  ui.state = data;
  if (opened) firstSide();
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
  if (ui.loaded && ui.loaded !== b.id && hold()) { ui.deferred = true; return; } // 写完再换页面，避免打断
  $("empty").hidden = true;
  if (!ui.docKey) showEmpty("正在打开", "", null, true);
  const root = ui.projectRoot;
  const compared = ensureCompare(); // 与载入页面同时进行；第一次打开时先显示论文，标记随后补上
  if (!ui.docKey) await loadPdf(b.id);
  await compared;
  if (root !== ui.projectRoot || b.id !== ui.state.shown_build?.id) return; // 等待期间切换了稿件或有了新编译，由新的刷新接手
  if (ui.docKey?.startsWith(`${b.id}:`)) renderOverlays();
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
  renderOverlays();
}

/** 取得把修改排进正文的修订稿。返回 { view, pos }，view 为 null 表示显示原 PDF；返回 null 表示期间又有了新的请求。 */
async function ensureMarkup(build) {
  const cmp = ui.cmp?.data;
  if (!showMarks() || cmp?.build_id !== build || !pendingHunks().length) { ui.rev = null; renderMarkState(); return { view: null, pos: null }; }
  const keep = hunks().filter(isKept).map((h) => h.id), key = `${ui.cmp.key}|${keep.join()}`;
  if (ui.rev?.key !== key) {
    const rev = { key, cmp: cmpId(), view: null, pos: null, error: null, busy: true, start: Date.now() };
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
  $("pages").replaceChildren();
  ui.pages = [];
  ui.docKey = null;
  ui.loaded = null;
  document.body.dataset.build = "";
  $("empty").hidden = false;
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
    $("build-warning-text").textContent = `编译失败${e ? `：${e.file} 第 ${e.line} 行，${e.message.replace(/[.\s]+$/, "")}` : ""}。${shown ? "下面仍是上一次成功的结果。" : ""}`;
    $("build-log").textContent = last.log_tail || "";
  }
  const undef = (!failed && last?.undefined) || [];
  setBar("undef-warning", undef.length);
  $("undef-warning").textContent = undef.length
    ? `PDF 中有 ${undef.length} 处引用显示为问号，找不到对应的条目：${undef.slice(0, 8).map((u) => `${u.kind === "citation" ? "文献" : "标签"} ${u.key}`).join("、")}${undef.length > 8 ? " 等" : ""}` : "";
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

// ---------- 对比 ----------
/** 正在对比的版本。 */
function baseSha() {
  const g = git();
  return ui.base && g.commits.some((c) => c.sha === ui.base) ? ui.base : g.default_base;
}

/** 版本列表：每一版的时间、改了几处、处理了哪些批注。 */
function renderVersions() {
  const g = git(), at = baseSha(), list = $("ver-list"), bodies = new Map(comments().map((c) => [c.id, c.body]));
  const changes = ui.versions?.head === g.head ? ui.versions.changes : {};
  const rows = g.commits.map((c, i) => {
    const said = [...handledIds([c])].filter((id) => bodies.has(id)), n = changes[c.sha];
    return { c, said, facts: [i === 0 ? "最新" : "", fmtTime(c.time), c.root ? "最早的一版" : n ? `改了 ${n} 处` : "", said.length ? `处理 ${said.length} 条批注` : ""].filter(Boolean).join("，") };
  });
  const key = JSON.stringify([at, aiRunning(), rows.map((r) => [r.c.sha, r.facts, r.said.map((id) => bodies.get(id))])]);
  if (list.dataset.key === key) return; // 只在变化时重建，不打断正在看的列表
  list.dataset.key = key;
  const focused = list.contains(document.activeElement) && document.activeElement.dataset.sha;
  list.replaceChildren(...rows.map(({ c, said, facts }) => el("li", {},
    el("button", { type: "button", class: "ver", "data-sha": c.sha, "aria-current": String(c.sha === at), title: c.body || c.subject, onclick: () => pickVersion(c.sha) },
      el("span", { class: "ver-name", text: c.subject }), el("span", { class: "where", text: facts }),
      ...said.slice(0, 3).map((id) => el("span", { class: "ver-said", text: bodies.get(id) })),
      said.length > 3 ? el("span", { class: "where", text: `还有 ${said.length - 3} 条` }) : null),
    el("div", { class: "ver-acts" },
      c.root ? null : el("button", { type: "button", class: "link", text: "这一版改了什么", onclick: () => openBetween(c.sha) }),
      c.sha === g.head ? null : el("button", { type: "button", class: "link", text: "恢复到这一版", disabled: aiRunning(), onclick: () => restoreVersion(c) })))));
  if (focused) list.querySelector(`[data-sha="${focused}"]`)?.focus();
}

async function restoreVersion(c) {
  toggleVersions(false);
  const dirty = git().dirty?.length, extra = (git().extra || []).length;
  if (!(await ask(`恢复到“${c.subject}”？`, `稿件会变回 ${fmtTime(c.time)} 时的内容，并存为一个新版本。之后的版本都保留，随时能再恢复回来。${dirty ? "\n还没保存的改动会先存成一个版本。" : ""}${extra ? "\n稿件文件夹以外的共用文件不会改动。" : ""}`, "恢复"))) return;
  try {
    const { result } = await api("/api/versions/restore", { sha: c.sha });
    ui.base = null;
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
    const bodies = new Map(comments().map((c) => [c.id, c.body])), said = a < b ? [...handledIds(all.slice(a, b))].filter((id) => bodies.has(id)) : [];
    $("btw-note").textContent = [a > b ? "前一个版本比后一个新，下面是倒回去的改动。" : "", d.hunks.length ? `共 ${d.hunks.length} 处改动。` : "", said.length ? `处理的批注：${said.map((id) => bodies.get(id)).join("；")}` : ""].filter(Boolean).join("");
    list.replaceChildren(...d.hunks.map((h) => el("li", {}, el("div", { class: "where", title: h.file, text: [KIND[h.kind], where(h)].filter(Boolean).join("，") }), diffNode(h))));
    if (!d.hunks.length) list.replaceChildren(el("li", { class: "where", text: "这两个版本的文字一样。" }));
  } catch (e) { list.replaceChildren(el("li", { class: "error", text: e.message })); }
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
  menu.hidden = !on;
  $("btn-versions").setAttribute("aria-expanded", String(on));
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
  if (!g?.enabled || !g.commits?.length || !b) { ui.cmp = null; return; }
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
  if (ui.wantCmp === key) ui.cmp = cmp; // 较早发出、较晚返回的对比结果不能覆盖新的
  else await waitCompare();
}

/** 另一次刷新正在取最新的对比结果：等它完成。 */
async function waitCompare() {
  for (let i = 0; i < 200 && ui.cmp?.key !== ui.wantCmp; i++) await new Promise((r) => setTimeout(r, 50));
}

// ---------- PDF ----------
const pdfTask = (data) => pdfjsLib.getDocument({
  data, isEvalSupported: false, enableXfa: false,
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
    Object.assign(ui, { task, doc, objects: [], docKey: next.key, loaded: buildId, view, viewPos: view ? rev.pos : null, viewCmp: view ? rev.cmp : null });
    if (st && ui.state) ui.state.comments = st.comments; // 批注换算到这份 PDF 上的位置
    loadExtras(buildId, view).catch(() => {}); // 图表位置和目录稍后补上，不耽误先看到论文
    closeComposer();
  } };
  let done = false;
  while (!done) { // 排页面时窗口变了大小或换了缩放：按新的再排一次
    done = await layoutPages(0, next);
    if (done === "held") ui.deferred = true; // 排页面时作者开始选字：旧页面留着，写完再换
    if (done === "held" || next.stop()) { if (ui.task !== task) task.destroy(); return; }
  }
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
  ui.secAt = null;
  showSection();
  renderOutline();
  await loadProgress();
}

async function fitScale(doc) {
  const vp = (await doc.getPage(1)).getViewport({ scale: 1 });
  const width = $("viewer").clientWidth;
  ui.margins = width >= 760;
  $("pages").classList.toggle("no-margins", !ui.margins);
  const roomy = fulltext.notesOn() && width >= 1000; // 译文字多，页边放宽些
  ui.twoSides = roomy && width >= 1300 && fulltext.twoColumn(); // 双栏稿：左栏的便签放左边，引线不穿过右栏
  $("pages").classList.toggle("tr-wide", roomy && !ui.twoSides);
  if (!ui.fit) return;
  const side = ui.margins ? (roomy && !ui.twoSides ? 346 : 266) : 0; // 始终给页边批注留位置，写第一条批注时页面不跳动
  const even = (width - 44 - 2 * side) / vp.width, most = ui.twoSides ? even : (width - 44 - side) / vp.width;
  ui.scale = Math.min(1.6, Math.max(0.4, Math.floor(Math.max(even, Math.min(most, 1.25)) * 50) / 50)); // 两边对称放得下就让论文居中；会小到看不清时，先保证字够大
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

/** next：要换上的另一份 PDF。画好之前，页面和各处状态都还是旧的那份，期间照常能选字。返回 true 表示已换上，"held" 表示作者正在操作、没有换。 */
async function layoutPages(dy = 0, next = null) {
  const seq = ++ui.layoutSeq, doc = next ? next.doc : ui.doc, key = next ? next.key : ui.docKey;
  await fitScale(doc);
  const scale = ui.scale, infos = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale });
    const div = el("div", { class: "page", "data-page": n });
    div.style.width = `${vp.width}px`;
    div.style.height = `${vp.height}px`;
    div.style.setProperty("--scale-factor", scale);
    const overlay = el("div", { class: "overlay" });
    div.append(el("canvas"), el("div", { class: "textLayer" }), overlay);
    const margin = ui.margins ? el("div", { class: "margin" }) : null;
    const left = ui.margins && ui.twoSides ? el("div", { class: "margin left" }) : null;
    const row = el("div", { class: "page-row" }, left, div, margin);
    infos.push({ num: n, el: div, overlay, margin, left, row, scale, vp, size: [vp.width / scale, vp.height / scale], page, painted: null, rendered: false, textReady: false });
  }
  const from = (viewPos() || ui.resume)?.num || 1; // 先画好即将看到的页面再换上，避免闪白；文字层也先备好，换上后马上就能选字
  await Promise.all(infos.filter((p) => p.num >= from && p.num <= from + 1).map((p) => renderPage(p).catch(() => { p.rendered = false; })));
  if (seq !== ui.layoutSeq || (next ? next.stop() : doc !== ui.doc)) return false; // 期间又重新排布
  if (next && ui.docKey && hold()) return "held";
  next?.enter();
  const at = viewPos(dy) || ui.resume;
  ui.resume = null;
  ui.observer?.disconnect();
  ui.observer = new IntersectionObserver(onPageVisible, { root: $("viewer"), rootMargin: "800px 0px" });
  ui.pages = infos;
  const swapped = ui.pagesKey !== key;
  ui.pagesKey = key;
  $("empty").hidden = true;
  const refocus = focusMark();
  $("pages").replaceChildren(...infos.map((p) => p.row));
  restorePos(at);
  for (const p of infos) ui.observer.observe(p.el);
  $("zoom-label").textContent = `${Math.round(scale * 100)}%`;
  hideChangePop();
  renderOverlays();
  refocus();
  if (ui.draft) placeComposer();
  updatePageLabel();
  if (swapped) fulltext.docChanged();
  return true;
}

function onPageVisible(entries) {
  for (const e of entries) {
    const info = ui.pages.find((p) => p.el === e.target);
    if (info && !e.isIntersecting) releaseFar();
    if (!info || !e.isIntersecting || info.rendered) continue;
    renderPage(info).catch((err) => {
      if (err?.name === "RenderingCancelledException" || !ui.pages.includes(info)) return;
      console.error(err);
    });
  }
}

/** 长论文：离得远的页面释放画布，避免占用几个 GB 的内存；滚动回来时重画。 */
function releaseFar() {
  const cur = currentPage()?.num || 1;
  for (const p of ui.pages) {
    if (!p.textReady || Math.abs(p.num - cur) <= 8) continue;
    p.el.querySelector("canvas").width = 0;
    p.el.querySelector(".textLayer").replaceChildren();
    p.lines = null;
    Object.assign(p, { painted: null, rendered: false, textReady: false });
    delete p.el.dataset.rendered;
    p.page.cleanup();
  }
}

function paintPage(info) {
  if (info.painted) return info.painted;
  const dpr = window.devicePixelRatio || 1;
  const canvas = info.el.querySelector("canvas");
  canvas.width = Math.floor(info.vp.width * dpr);
  canvas.height = Math.floor(info.vp.height * dpr);
  info.painted = info.page.render({ canvasContext: canvas.getContext("2d"), viewport: info.vp,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null }).promise;
  return info.painted;
}

async function renderPage(info) {
  info.rendered = true;
  await paintPage(info);
  await new pdfjsLib.TextLayer({ textContentSource: info.page.streamTextContent(),
    container: info.el.querySelector(".textLayer"), viewport: info.vp }).render();
  info.textReady = true;
  info.el.dataset.rendered = "1";
  if (!ui.pages.includes(info)) return;
  drawPage(info); // 文本层就绪后才能标出改动中的具体文字
  if (!$("find-bar").hidden) showHit(info.num === find.current()?.page);
}

function currentPage() {
  const v = $("viewer").getBoundingClientRect(), mid = v.top + v.height / 3;
  return ui.pages.find((p) => p.el.getBoundingClientRect().bottom >= mid) || ui.pages.at(-1);
}

function updatePageLabel() {
  if (document.activeElement !== $("page-input")) $("page-input").value = currentPage()?.num ?? 1;
  $("page-total").textContent = `/ ${ui.pages.length || 1} 页`;
  showSection();
}

/** 左侧标出正在读的那一节。 */
function showSection() {
  const info = currentPage(), v = $("viewer").getBoundingClientRect();
  const y = info ? (v.top + v.height / 3 - info.el.getBoundingClientRect().top) / info.scale : 0;
  const i = info ? ui.outline.findLastIndex((o) => o.page < info.num || (o.page === info.num && (o.y || 0) <= y)) : -1;
  if (ui.secAt === i) return;
  ui.secAt = i;
  for (const b of $("out-list").querySelectorAll(".out-go")) b.setAttribute("aria-current", String(b.dataset.at === String(i)));
  $("out-list").querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
}

// ---------- 章节和进度 ----------
const SEC = { changed: "定稿后又改过", empty: "还没写" };

async function loadProgress() {
  if (!ui.loaded) return;
  const root = ui.projectRoot, key = ui.docKey, seq = ui.progressSeq = (ui.progressSeq || 0) + 1;
  const { progress } = await api(`/api/progress${viewQuery()}`);
  if (root !== ui.projectRoot || key !== ui.docKey || seq !== ui.progressSeq) return;
  ui.progress = progress;
  renderOutline();
}

function renderOutline() {
  const p = ui.progress, list = $("out-list"), at = ui.secAt, focused = list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const go = (page, y) => { if (!page) return; if (narrow()) showLeft(false); goTo(page, y || 0); };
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
    const key = s ? s.id : `h${i}`, state = s && s.state !== "heading" ? s.state : null;
    const chip = (cls, text, title, run) => el("button", { type: "button", class: `link ${cls}`, text, title, "data-key": `${key}:${cls}`, onclick: run });
    const first = (ids) => () => { if (narrow()) showLeft(false); setTab("comments"); select(ids[0], { scrollDoc: true, scrollList: true, note: sideHidden() }); };
    const facts = !state ? [] : [
      SEC[state] ? el("span", { class: "where", text: SEC[state] }) : null,
      s.comments.length ? chip("c-open", `${s.comments.length} 条批注待处理`, "跳到第一条", first(s.comments)) : null,
      s.review.length ? chip("c-review", `${s.review.length} 条等你确认`, "跳到第一条", first(s.review)) : null].filter(Boolean);
    return el("li", { class: state ? `sec s-${state}` : s ? "sec" : "sub", style: `--in:${Math.max(0, (o?.level ?? s.level) - 1)}` },
      el("div", { class: "out-row" },
        state ? el("button", { type: "button", class: "out-final", "data-key": `${key}:final`, "aria-pressed": String(state === "final"), "aria-label": `定稿：${s.title}`,
          title: state === "final" ? "已定稿，点一下取消" : state === "changed" ? "定稿后又改过，点一下再次定稿" : "标为定稿：AI 只在批注要求时才改这一节；之后有改动会提醒", onclick: () => setFinal(s, state !== "final") }, icon("check")) : null,
        el("button", { type: "button", class: "out-go", title: o?.title || s.title, "data-at": i, "data-key": key, "aria-current": String(i === at), onclick: () => (o ? go(o.page, o.y) : go(s.page, s.y)) },
          el("span", { class: "out-name", text: o?.title || s.title }), state ? el("span", { class: "where", text: `${s.words.toLocaleString()} ${p.unit}` }) : null)),
      facts.length ? el("div", { class: "out-facts" }, ...facts) : null,
      state && s.gaps.length ? el("ul", { class: "out-gaps" }, ...s.gaps.map((g, k) => el("li", {},
        el("button", { type: "button", class: "link", "data-key": `${key}:g${k}`, text: `缺：${g.text}`, title: `${place(g.file, g.line)}${g.page ? "，点一下跳过去" : ""}`, disabled: !g.page, onclick: () => go(g.page, g.y) })))) : null);
  };
  const rows = secs.filter((s) => !ui.outline.some((o) => same(o, s))).map((s) => row(null, -2, s)); // 摘要，以及没有排进 PDF 的
  rows.push(...ui.outline.map((o, i) => row(o, i, secs.find((s) => same(o, s)))));
  if (p?.general) rows.push(el("li", { class: "sub" }, el("div", { class: "out-facts where", text: `另有 ${p.general} 条批注不属于某一节` })));
  if (!rows.length) rows.push(el("li", { class: "where", text: ui.loaded ? "这份稿件没有章节标题。" : "编译后，这里列出各节的字数和待办。" }));
  list.replaceChildren(...rows);
  if (focused) [...list.querySelectorAll("[data-key]")].find((n) => n.dataset.key === focused)?.focus({ focusVisible: false });
}

async function setFinal(s, on) {
  try {
    await api("/api/progress/final", { id: s.id, on });
    await loadProgress();
  } catch (e) { fail(e); }
}

/** 滚动到某页的某个高度（PDF 坐标），放在视口的指定比例处。 */
function goTo(num, y = 0, ratio = 0, smooth = false) {
  const info = ui.pages.find((p) => p.num === num);
  if (!info) return;
  const viewer = $("viewer"), vb = viewer.getBoundingClientRect();
  viewer.scrollBy({ top: info.el.getBoundingClientRect().top + y * info.scale - vb.top - Math.max(16, vb.height * ratio), behavior: smooth ? "smooth" : "auto" });
}

// ---------- PDF 上的标记 ----------
function renderOverlays() {
  if (!ui.state) return;
  // 没有页边批注时页面居中，不在右边空出一片
  const bare = !fulltext.notesOn() && !pageComments().some((c) => c.anchor?.page && c.anchor.rects?.length);
  if ($("pages").classList.contains("bare") !== bare) {
    $("pages").classList.toggle("bare", bare);
    hideChangePop();
    if (ui.draft) placeComposer();
  }
  for (const info of ui.pages) drawPage(info);
}

function drawPage(info) {
  if (hoverBox?.parentElement === info.el) showObjectHover(null, null);
  info.overlay.replaceChildren();
  for (const m of fulltext.marks(info.num)) info.overlay.append(box(info, m.one ? "tr-mark one" : "tr-mark", m.rect));
  info.trNotes = fulltext.notes(info.num);
  for (const n of info.trNotes) for (const r of n.rects) info.overlay.append(box(info, `tr-spot ${n.para ? "para" : "one"}${info.left && fulltext.inLeft(r, info.size[0]) ? " left" : ""}`, r, { "data-id": n.id }));
  drawChanges(info);
  drawComments(info);
  drawBalloons(info);
}

function box(info, cls, rect, attrs = {}) {
  const d = el("div", { class: cls, ...attrs });
  Object.assign(d.style, px(pdfRectToCss(rect, info.scale)));
  return d;
}

const visibleComments = () => ($("show-closed").checked ? comments() : openComments());
/** 画在页面上的批注；关掉“批注”时只剩在右侧点选的那一条。 */
const pageComments = () => (showNotes() ? visibleComments() : visibleComments().filter((c) => c.id === ui.active));

/** SyncTeX 给出的公式外框含有上下留白，会压到前后的正文：有文字横跨左边框时，把框收到那行文字之外。 */
function trimFrame(info, r) {
  if (!info.textReady) return r;
  const pb = info.el.getBoundingClientRect(), k = info.scale;
  let [x0, y0, x1, y1] = r;
  const near = [];
  for (const s of info.el.querySelectorAll(".textLayer span")) {
    if (!s.firstChild?.data?.trim()) continue;
    const b = s.getBoundingClientRect(), q = { l: (b.left - pb.left) / k, r: (b.right - pb.left) / k, t: (b.top - pb.top) / k, d: (b.bottom - pb.top) / k };
    if (q.d >= r[1] - 4 && q.t <= r[3] + 4) near.push(q); // 贴着边的也算，留出一点空隙
  }
  for (const { l, r: right, t, d } of near) {
    // 有的 PDF 一个词一段文字：同一行里紧挨着的文字从框外开始，也算正文
    const prose = l <= x0 - 4 || near.some((q) => q.l <= x0 - 4 && q.r > x0 - 20 && Math.abs(q.t + q.d - t - d) < 4);
    if (!prose || right < x0 || l > x1) continue;
    const at = ((t + d) / 2 - r[1]) / (r[3] - r[1]);
    if (at < 0.4) y0 = Math.max(y0, d + 5);
    else if (at > 0.6) y1 = Math.min(y1, t - 3);
  }
  return y1 - y0 > 6 ? [x0, y0, x1, y1] : r;
}

/** 重新编译后批注的位置由 SyncTeX 给出，只精确到源码行；在其中找到当初选中的原文，缩小到那几个字。 */
function exactRects(info, a) {
  if (a.kind === "region" && ui.objects.some((o) => o.kind === "equation" && o.file === a.file && o.line_start === a.line_start && o.line_end === a.line_end)) {
    return a.rects.map((r) => trimFrame(info, r));
  }
  if (a.kind === "region" || !textNow(a) || !info.textReady) return a.rects;
  const pb = info.el.getBoundingClientRect();
  const nodes = spansIn([...info.el.querySelectorAll(".textLayer span")], a.rects, pb, info.scale).map((s) => s.firstChild);
  const { text, map } = squash(nodes.map((n) => n.data)), rects = [], parts = textNow(a).split(FORMULA).filter((t) => t.trim());
  for (const part of parts) {
    let want = squash([part]).text, hits = allMatches(text, want);
    if (!hits.length && want.length > 20) { // 句子跨到下一页：取这一页上的开头部分
      let lo = 20, hi = want.length;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (text.includes(want.slice(0, m))) lo = m; else hi = m - 1; }
      want = want.slice(0, lo);
      hits = text.endsWith(want) ? allMatches(text, want) : [];
    }
    if (hits.length !== 1) return a.rects; // 找不到或有歧义：仍标整行
    const r = document.createRange(), from = map[hits[0]], to = map[hits[0] + want.length - 1];
    r.setStart(nodes[from[0]], from[1]);
    r.setEnd(nodes[to[0]], to[1] + 1);
    rects.push(...mergeLineRects([...r.getClientRects()].filter((x) => x.width > 0).map((x) => clientRectToPdf(x, pb, info.scale, info.size))));
  }
  if (rects.length && textNow(a).includes(FORMULA)) {
    for (const o of ui.objects) if (o.kind === "equation" && o.page === info.num && o.file === a.file && o.line_start >= a.line_start && o.line_end <= a.line_end) rects.push(trimFrame(info, o.bbox));
  }
  return rects.length ? rects : a.rects;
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
    Promise.all(near.map(sideLines)).then(() => { if (ui.pages.includes(info) && near.every((p) => p.side)) drawPage(info); });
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
    if (!there) sideLines(home).then(() => { if (home.side?.length && ui.pages.includes(info)) drawPage(info); });
    return [];
  }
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
  const spots = changeSpots();
  for (const c of pageComments()) {
    const a = c.anchor, spot = spots.get(c.id);
    const away = !spot && a?.rects && a.kind !== "region" ? acrossRects(info, a) : [];
    if (away.length) { info.away.add(c.id); info.exact.set(c.id, away); }
    else if ((spot ? spot.page : a?.page) !== info.num || !(spot || a.rects)) continue;
    const cls = `hl ${a.kind === "region" ? "region" : ""} ${c.status === "resolved" ? "done" : handled(c) ? "handled" : ""} ${ui.active === c.id ? "active" : ""}`;
    const wide = spot ? spot.rects : c.change ? a.rects.filter((r) => r[2] - r[0] >= 12) : [];
    if (!away.length) info.exact.set(c.id, wide.length ? mergeLineRects(wide, 0.5, 60) : exactRects(info, a)); // 表格单元格间的零碎空白不标
    for (const r of info.exact.get(c.id)) info.overlay.append(box(info, cls, r, { "data-id": c.id }));
  }
  if (ui.draft) {
    for (const r of ui.draft.page === info.num ? ui.draft.rects : ui.draft.object ? [] : acrossRects(info, { page: ui.draft.page, selected_text: ui.draft.text })) info.overlay.append(box(info, "hl pending-new", r));
  }
}

/** 改动：左侧竖线。修订稿里增删的文字已排在正文中；排不出修订稿时，在文本层中找出新增的文字和删除处。 */
function drawChanges(info) {
  info.bars = []; // 竖线的位置：开着译文时，点竖线看修改
  if (ui.cmp?.data?.build_id !== ui.loaded) return; // 对比结果已更新、页面还没换上：位置对不上，先不画
  const spans = info.textReady ? [...info.el.querySelectorAll(".textLayer span")] : [];
  const pb = info.el.getBoundingClientRect();
  for (const h of hunks()) {
    for (const pos of posOf(h)) {
      if (pos.page !== info.num || !pos.rects.length) continue;
      const wide = pos.rects.filter((r) => r[2] - r[0] >= 12), rects = wide.length ? wide : pos.rects; // 表格单元格间的零碎空白不标
      const act = ui.active === h.id ? " active" : "", kept = isKept(h) && !act;
      const own = spansIn(spans, rects, pb, info.scale);
      for (const part of splitBlocks(mergeLineRects(rects, 0, 60))) { // 跨栏或带脚注的，每一块各画一条
        const y0 = Math.min(...part.map((r) => r[1])), y1 = Math.max(...part.map((r) => r[3]));
        const x = Math.max(2, columnLeft(spans, part, pb, info.scale) - 9);
        info.bars.push({ h, rect: [x - 5, y0 - 1, x + 7, y1 + 1] });
        info.overlay.append(box(info, `chg-bar${act}${kept ? " kept" : ""}`, [x, y0 - 1, x + 2.5, y1 + 1], { "data-hid": h.id }));
      }
      if (kept || !showMarks()) continue;
      if (ui.view && !act) continue;
      for (const r of mergeLineRects(rects, 0.5, 60)) info.overlay.append(box(info, `chg-line${act}`, [r[0] - 2, r[1] - 1, r[2] + 2, r[3] + 1], { "data-hid": h.id }));
      if (own.length && !ui.view) markWords(info, h, own, pb);
    }
  }
}

const norm = (s) => s.replace(/\\[a-zA-Z]+\*?/g, " ").replace(/[{}$~%&\\^_]/g, " ").replace(/\s+/g, "");

/** 落在这些矩形内的文字片段。同时看水平范围：双栏论文中同一高度还有另一栏的文字。 */
function spansIn(spans, rects, pb, scale) {
  return spans.filter((s) => {
    const r = s.getBoundingClientRect();
    if (!s.firstChild?.data?.trim() || !r.width) return false;
    const [x0, y0, x1, y1] = [r.left - pb.left, r.top - pb.top, r.right - pb.left, r.bottom - pb.top].map((v) => v / scale);
    return rects.some((q) => y1 > q[1] - 1 && y0 < q[3] + 1 && x1 > q[0] - 6 && x0 < q[2] + 6);
  });
}

/** 改动所在那几行文字的左边缘。改动常在行中间，竖线要画到栏的左侧，不能压在字上，也不能越到左边一栏。 */
function columnLeft(spans, rects, pb, scale) {
  let x = Math.min(...rects.map((r) => r[0]));
  const y0 = Math.min(...rects.map((r) => r[1])), y1 = Math.max(...rects.map((r) => r[3]));
  const mid = (pb.width / scale) / 2, near = [];
  for (const s of spans) {
    if (!s.firstChild?.data?.trim()) continue;
    const r = s.getBoundingClientRect();
    const q = { l: (r.left - pb.left) / scale, r: (r.right - pb.left) / scale, t: (r.top - pb.top) / scale, b: (r.bottom - pb.top) / scale };
    if (q.r > q.l && q.b > y0 - 14 && q.t < y1 + 14) near.push(q);
  }
  near.sort((a, b) => b.r - a.r);
  // 同一行里连着的文字。表格的列间距较宽，也算连着；但页面正中的空隙可能是双栏的栏间距，不跨过去
  for (const q of near) {
    const gap = q.r < mid && x > mid ? 8 : 60;
    if (q.b > y0 + 1 && q.t < y1 - 1 && q.l < x && q.r > x - gap) x = q.l;
  }
  const beside = near.filter((q) => q.l < x && q.l > x - 24 && q.r > x + 24); // 段首缩进：与上下行对齐
  return Math.min(x, ...beside.map((q) => q.l));
}

function markWords(info, h, spans, pb) {
  // 改动行范围内的文本层文字，去掉空白后逐字对应回文本节点
  const chars = [];
  for (const s of spans) {
    const t = s.firstChild.data;
    for (let i = 0; i < t.length; i++) if (!/\s/.test(t[i])) chars.push({ node: s.firstChild, i, c: t[i] });
  }
  if (!chars.length) return;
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
        info.overlay.append(box(info, "chg-ins", clientRectToPdf(r, pb, info.scale, info.size), { "data-hid": h.id }));
      }
      cur = k + want.length;
      continue;
    }
    if (!want || cur >= chars.length) continue; // 删除：在删除处画红色标记，单击可看被删的文字
    const r = rectsOf(cur, cur + 1)[0];
    if (!r) continue;
    const p = clientRectToPdf(r, pb, info.scale, info.size);
    info.overlay.append(box(info, "chg-del", [p[0] - 1, p[1] - 1, p[0] + 0.4, p[3] + 1], { "data-hid": h.id, "data-deleted": part.text.trim().slice(0, 200) }));
  }
}

// ---------- 页边批注 ----------
const SVGNS = "http://www.w3.org/2000/svg";

const badge = (c) => el("span", { class: `badge st-${c.status} ${asks(c) ? "asks" : ""}`, text: label(c) });

function balloon(c) {
  const last = c.replies.at(-1), active = ui.active === c.id, full = active && inNote();
  const editing = full && ui.editing === c.id;
  const b = el("div", { class: `balloon st-${c.status} ${active ? "active" : ""}`, "data-id": c.id, tabindex: "0" },
    c.status !== "pending" || asks(c) ? badge(c) : null,
    c.review ? el("div", { class: "rv-from", text: reviewLabel(c.review) }) : null,
    editing ? null : el("div", { class: "b-body" }, full ? replyButton(c, 0) : null, c.body),
    ...(full ? [commentThread(c, true)] : [last ? el("div", { class: "b-reply", text: `${last.actor === "author" ? "你" : "AI"}：${last.text}` }) : null]),
    full && c.review && !editing ? responseBox(c, true) : null,
    ...(editing ? editForm(c) : full ? commentActions(c) : []));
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
  for (const n of document.querySelectorAll(`.hl[data-id="${id}"], .leader[data-id="${id}"], .tr-spot[data-id="${id}"]`)) n.classList.toggle("hover", on);
}

/** 引线沿文字下缘走，不穿过文字。批注放在锚点高度，重叠时向下顺延；引线：锚点 → 页边 → 批注。 */
function drawBalloons(info) {
  const { row, margin, left } = info;
  if (ui.composing && row.contains(document.activeElement)) { ui.listsStale = true; return; } // 输入法组字期间不重建
  const refocus = focusMark();
  row.querySelector("svg.leaders")?.remove();
  if (!margin) return;
  margin.replaceChildren();
  left?.replaceChildren();
  row.style.minHeight = "";
  const items = [];
  for (const c of pageComments()) {
    const a = c.anchor, r = info.exact.get(c.id)?.[0];
    if (!r || info.away.has(c.id)) continue;
    const y = (a.kind === "region" ? r[1] + 6 : r[3]) * info.scale + 1;
    items.push({ id: c.id, on: ui.active === c.id, node: balloon(c), rect: r, y, gap: 0 });
  }
  for (const n of info.trNotes || []) if (n.first) items.push({ id: n.id, tr: true, node: n.node(), rect: n.rects[0], y: n.y * info.scale + 1, gap: n.para ? 6 : 0 });
  if (!items.length) return;
  const svg = document.createElementNS(SVGNS, "svg"), page = info.el.offsetLeft, high = info.el.offsetHeight;
  svg.classList.add("leaders");
  let bottom = 0;
  for (const side of [left, margin]) {
    const own = side ? items.filter((it) => (side === left) === !!(left && fulltext.inLeft(it.rect, info.size[0]))).sort((a, b) => a.y - b.y) : [];
    if (own.length) bottom = Math.max(bottom, placeNotes(info, side, own, svg, page, high));
  }
  svg.setAttribute("width", row.scrollWidth);
  svg.setAttribute("height", Math.max(high, bottom));
  row.style.minHeight = `${bottom}px`; // 批注比页面长时撑开，不压到下一页的批注
  row.append(svg);
  refocus();
}

/** 把一侧页边的便签排好，并画上引线；返回最下面到哪里。 */
function placeNotes(info, side, items, svg, page, high) {
  items.forEach((it, i) => {
    side.append(it.node);
    if (!it.tr) return;
    it.on = it.node.classList.contains("active");
    it.node.addEventListener("mouseenter", () => toggleHover(it.id, true));
    it.node.addEventListener("mouseleave", () => toggleHover(it.id, false));
    const room = (items[i + 1]?.y ?? high) - it.y; // 译文长：到下一张之前有多少地方就显示几行，至少三行；点开看全
    it.node.style.setProperty("--lines", Math.max(3, Math.floor((room - 27) / 20)));
  });
  const measure = () => items.map((it) => it.node.offsetHeight);
  let heights = measure();
  for (const lines of [3, 2, 1]) { // 这一页放不下：先各少显示几行
    if (heights.reduce((a, h) => a + h + 8, -8) <= high || !items.some((it) => it.tr)) break;
    for (const it of items) if (it.tr) it.node.style.setProperty("--lines", lines);
    heights = measure();
  }
  const tops = stackNotes(items.map((it) => it.y - 20), heights, { pin: items.findIndex((it) => it.on), limit: high });
  const isLeft = side === info.left, mx = isLeft ? side.offsetLeft + side.offsetWidth : side.offsetLeft, edge = page + (isLeft ? -2 : info.el.offsetWidth + 2);
  items.forEach((it, i) => {
    it.node.style.top = `${tops[i]}px`;
    const x = page + (isLeft ? it.rect[0] * info.scale - it.gap : it.rect[2] * info.scale + it.gap);
    const line = document.createElementNS(SVGNS, "polyline");
    line.setAttribute("points", `${x},${it.y} ${edge},${it.y} ${mx},${tops[i] + 20}`);
    line.classList.add("leader");
    if (it.tr) {
      line.classList.add("tnote");
      if (!isLeft && info.trNotes.some((n) => n.rects.some((r) => r[0] > it.rect[2] && r[1] * info.scale < it.y && r[3] * info.scale > it.y))) line.classList.add("across"); // 横穿右栏的文字：画淡些
    }
    if (it.on) line.classList.add("active");
    line.dataset.id = it.id;
    svg.append(line);
  });
  return tops.at(-1) + heights.at(-1);
}

// ---------- 浮层位置 ----------
/** 把浮层放在页面上一组矩形的下方，并保持在视口宽度内。 */
function placePop(pop, info, rects, maxWidth) {
  const viewer = $("viewer"), vb = viewer.getBoundingClientRect(), pb = info.el.getBoundingClientRect();
  const width = Math.min(maxWidth, viewer.clientWidth - 16);
  const left = pb.left - vb.left + viewer.scrollLeft + Math.min(...rects.map((r) => r[0])) * info.scale;
  pop.style.width = `${width}px`;
  pop.style.top = `${pb.top - vb.top + viewer.scrollTop + Math.max(...rects.map((r) => r[3])) * info.scale + 10}px`;
  pop.style.left = `${Math.min(Math.max(left, viewer.scrollLeft + 8), viewer.scrollLeft + viewer.clientWidth - width - 8)}px`;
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
  const refocus = focusMark(), talk = sideHidden() ? changeThread(h, changeComments(hunks()).get(h.id)) : null; // 右侧开着时，讨论在那边
  const asking = !!talk?.querySelector("textarea");
  // 修订稿的表格里只排新的内容，旧的在这里看
  const [from, to] = h.new_lines || [], inTable = ui.objects.some((o) => o.kind === "table" && o.file === h.file && from <= o.line_end && Math.max(from, to) >= o.line_start);
  pop.replaceChildren(...[factsLine(h)].filter(Boolean), ...(ui.view && !inTable ? [] : [diffNode(h)]), ...changeReasons(hunks()).get(h.id).map((c) => reasonLine(c, true)), el("div", { class: "row" }, ...changeButtons(h), el("span", { class: "grow" }),
    asking ? null : commentButton(h)), ...(talk?.children.length ? [talk] : []));
  pop.hidden = false;
  ui.pop = { id: h.id, num: info.num };
  refocus();
  placePop(pop, info, pos.rects, ui.view && !inTable && !talk?.children.length ? 300 : 400);
  if (reveal) revealPop(pop);
}

function hideChangePop() {
  if ($("chg-pop").hidden) return;
  $("chg-pop").hidden = true;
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
  ui.active = h.id;
  ui.commenting = keyOf(h);
  const info = sideHidden() && ui.pages.find((p) => p.num === posOf(h)[0]?.page);
  if (info) { // 右侧收着：就在页面上写，不展开、不缩放
    renderLists();
    renderOverlays();
    showChangePop(h, info);
    return $("chg-pop").querySelector("textarea")?.focus({ preventScroll: true });
  }
  hideChangePop();
  setTab("changes");
  showSide(true);
  renderLists();
  renderOverlays();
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
  const box = el("div", { class: "why", title: `${c.id}，单击查看这条批注` }, el("div", { class: "why-ask" }, el("span", { class: "who", text: "按批注改：" }), c.body),
    said ? el("div", {}, el("span", { class: "who", text: `${said.agent_name || "AI"}：` }), said.text) : null);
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
      el("span", { class: "who", text: r.actor === "author" ? "你" : r.agent_name || "AI" }), r.text)));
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

function keep(h) {
  const k = keyOf(h);
  hideChangePop();
  markupSoon();
  if (ui.kept.has(k)) {
    ui.kept.delete(k);
    saveKept();
    select(h.id);
    return;
  }
  const order = listedHunks(), i = order.indexOf(h);
  ui.kept.add(k);
  saveKept();
  const next = [...order.slice(i + 1), ...order.slice(0, i)].find((x) => !isKept(x));
  if (next) select(next.id, { scrollDoc: true, scrollList: true });
  else { ui.active = null; renderLists(); renderOverlays(); toast(pendingHunks().length ? "这一类都看完了" : "修改都看完了"); }
}

/** 保留列出的全部；筛选时只动这一类。 */
function keepAll() {
  const keys = pendingHunks().filter((h) => matches(h)).map(keyOf), root = ui.projectRoot;
  const redo = () => { markupSoon(); saveKept(); ui.active = null; hideChangePop(); redraw(); };
  for (const k of keys) ui.kept.add(k);
  redo();
  toast(`已保留 ${keys.length} 处修改`, { undo: () => {
    if (ui.projectRoot !== root) return;
    for (const k of keys) ui.kept.delete(k);
    redo();
    toast("已撤销");
  } });
}

/** 数字和引用改成了什么：排在每处修改的最前面，不用从长句里找。 */
function factsLine(h, most = 4) {
  if (!h.facts.length) return null;
  const cut = (s) => (s.length > 40 ? `${s.slice(0, 40)}…` : s);
  return el("div", { class: "facts" }, ...h.facts.slice(0, most).map((f) => el("span", {}, f.old ? (f.new ? null : "删去 ") : "新增 ", f.old ? el("del", { text: cut(f.old) }) : null,
    f.old && f.new ? " 改为 " : null, f.new ? el("ins", { text: cut(f.new) }) : null)),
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
    const of = hs.filter((h) => matches(h, { kind, section: ui.only.section })), n = of.filter((h) => !isKept(h)).length;
    return of.length || ui.only.kind === kind ? el("button", { type: "button", "data-kind": kind || "", "aria-pressed": String(ui.only.kind === kind), title, onclick: () => setFilter({ kind }) },
      text, el("span", { class: "n", text: n || "" })) : null;
  };
  $("filter-kinds").replaceChildren(...[chip(null, "全部", "列出全部修改"), ...HUNK_KINDS.map((k) => chip(...k))].filter(Boolean));
  const names = [...new Set(hs.map(sectionOf))], sec = $("filter-section");
  sec.hidden = names.length < 2;
  const title = (s) => (s === ":other" ? "参考文献等其他文件" : s || "第一节之前");
  const options = ["全部章节", ...names.map((s) => `${title(s)}（${hs.filter((h) => sectionOf(h) === s && !isKept(h)).length}）`)];
  if (document.activeElement !== sec) {
    sec.replaceChildren(...options.map((text, i) => el("option", { value: i ? names[i - 1] : "*", text })));
    sec.value = ui.only.section ?? "*";
  }
  $("hide-kept").checked = store.get("hideKept", false);
  const n = hs.filter((h) => matches(h) && !isKept(h)).length, left = pendingHunks().length;
  $("change-progress").textContent = !left ? "都已保留" : filtered() ? `${n} / ${left} 处待确认` : `${left} 处待确认`;
  $("btn-keep-all").hidden = $("btn-revert-all").hidden = !n;
  $("btn-keep-all").textContent = filtered() ? `保留这 ${n} 处` : "全部保留";
  $("btn-revert-all").textContent = filtered() ? "撤回这些" : "全部撤回";
}

/** 改动源码后重新编译；保持对比对象不变，方便接着看其余修改。 */
async function changeSource(path, body, msg) {
  ui.base = ui.cmp?.data?.base.sha || ui.base;
  await api(path, body);
  toast(msg, { undo: path !== "/api/undo" });
  hideChangePop();
  await build();
}

async function revert(ids) {
  try {
    await changeSource("/api/revert", { build: ui.cmp.data.build_id, base: ui.cmp.data.base.sha, hunks: ids },
      ids.length === 1 ? "已撤回这处修改" : `已撤回 ${ids.length} 处修改`);
  } catch (e) { fail(e); }
}

async function revertAll() {
  const ids = pendingHunks().filter((h) => matches(h)).map((h) => h.id);
  if (await ask(`撤回 ${ids.length} 处修改？`, "这些地方会恢复成修改前的内容，已保留的修改不受影响。撤回后可以撤销。", "全部撤回", true)) await revert(ids);
}

function stepChange(dir) {
  const ids = listedHunks().map((h) => h.id);
  if (!ids.length) return;
  const i = ids.indexOf(ui.active);
  hideChangePop();
  select(ids[i < 0 ? (dir > 0 ? 0 : ids.length - 1) : (i + dir + ids.length) % ids.length], { scrollDoc: true, scrollList: true });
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
    ui.edit = source;
    $("editor-where").textContent = place(source.file, source.line_start, source.line_end);
    $("editor-where").title = source.file;
    $("editor-text").value = source.text;
    $("editor-text").rows = Math.min(18, Math.max(5, Math.ceil(source.text.length / 60) + source.text.split("\n").length));
    $("editor-error").textContent = "";
    $("editor").hidden = false;
    placePop($("editor"), info, d.rects, 640);
    revealPop($("editor"));
    $("editor-text").focus({ preventScroll: true });
  } catch (e) { $("composer-error").textContent = e.message; }
}

function closeEditor() {
  $("editor").hidden = true;
  catchUp();
}

async function cancelEditor() {
  if ($("editor-text").value !== ui.edit.text && !(await ask("放弃对源码的修改？", "", "放弃", true))) return;
  closeEditor();
}

async function saveEditor(ev) {
  ev.preventDefault();
  const src = ui.edit, text = $("editor-text").value;
  if (text === src.text) return closeEditor();
  try {
    await api("/api/source", { file: src.file, line_start: src.line_start, line_end: src.line_end, expected: src.text, text });
    ui.base = ui.cmp?.data?.base.sha || ui.base;
    $("editor").hidden = true;
    toast("已保存", { undo: true });
    await build();
  } catch (e) { $("editor-error").textContent = e.message; }
}

// ---------- AI ----------
async function openAiSetup() {
  const { command, wsl } = await api("/api/ai/setup");
  $("ai-cmd-install").textContent = `${command} skill --install`;
  $("ai-cmd-skill").textContent = `${command} skill`;
  $("ai-cmd-ssh").textContent = `ssh windows '${command} skill --for-ssh windows' | sh`;
  $("ai-wsl").hidden = !wsl;
  $("ai-cmd-wsl").textContent = wsl ? `${wsl} skill --install` : "";
  $("ai-dialog").showModal();
}

/** AI 随时可能用命令行回复：有新回复时提示一声。 */
function noticeReplies(before) {
  if (!before) return;
  const old = new Map(before.map((c) => [c.id, c.replies.length]));
  const fresh = comments().filter((c) => old.has(c.id) && c.replies.length > old.get(c.id) && c.replies.at(-1).actor === "agent");
  if (!fresh.length) return;
  toast(fresh.length === 1 ? `${fresh[0].replies.at(-1).agent_name || "AI"} 回复了：${fresh[0].replies.at(-1).text.slice(0, 40)}` : `AI 回复了 ${fresh.length} 条批注`);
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
  text.textContent = `${a.summary}${/[。.！!？?]$/.test(a.summary) ? "" : "。"}`;
  const left = a.questions.filter((id) => openComments().some((c) => c.id === id && asks(c)));
  if (left.length) {
    text.append(el("div", { class: "where", text: `有 ${left.length} 条批注等你回复：` }));
    for (const id of left) text.append(el("button", { type: "button", class: "link ask-item", text: openComments().find((c) => c.id === id).body, onclick: () => select(id, { scrollDoc: true, scrollList: true }) }));
  }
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
    stepChange(1);
  } else setTab("comments");
}

// ---------- 右侧：批注 / 修改 两个页签 ----------
function setTab(tab) {
  for (const t of ["comments", "changes", "translation"]) {
    $(`tab-${t}`).classList.toggle("on", t === tab);
    $(`tab-${t}`).setAttribute("aria-selected", String(t === tab));
    $(`panel-${t}`).hidden = t !== tab;
  }
  if (tab === "translation") fulltext.opened();
  if (ui.pages.length && (tab === "translation" || comments().some((c) => c.id === ui.active) || document.querySelector(".tr-mark"))) renderOverlays(); // 便签里要不要带回复框，看右侧列表开没开
}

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
  if (narrow()) renderOverlays(); // 窄窗口里侧栏浮在页面上，不影响排布
  else relayout();
}

/** 刚打开稿件：还没有批注时展开，里面写着怎么用。 */
function firstSide() {
  document.body.classList.toggle("side-hidden", narrow() || !(store.get("panel") ?? !comments().length));
  document.body.classList.toggle("left-hidden", narrow() || !(store.get("left") ?? window.innerWidth >= 1600));
  if (crowded()) document.body.classList.add("left-hidden");
}

// ---------- 两侧栏的开关和宽度 ----------
const WIDTH = { left: { css: "--left-w", def: 268, min: 200, max: 520 }, side: { css: "--side-w", def: 372, min: 300, max: 760 } };
const ROOM = 460; // 中间至少给论文留这么宽
const leftHidden = () => document.body.classList.contains("left-hidden");
const sideWidth = (k) => store.get(`width.${k}`) ?? WIDTH[k].def;
const crowded = () => !narrow() && !leftHidden() && !sideHidden() && window.innerWidth - $("left").offsetWidth - $("sidebar").offsetWidth < ROOM;

/** 两栏边线正中的按钮：开着时收起，收起时打开。 */
function edges() {
  for (const [id, off, name, open, shut] of [["edge-left", leftHidden(), "左侧栏", "prev", "next"], ["edge-side", sideHidden(), "右侧栏", "next", "prev"]]) {
    const b = $(id).firstElementChild, label = `${off ? "打开" : "收起"}${name}`;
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
  else relayout();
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

/** 侧栏边上的拖动条：拖动时只改栏宽，松手后论文再重新排布；拖到很窄就关上。 */
function splitter(id, k, dir, close) {
  const bar = $(id), panel = bar.parentElement;
  let from = null;
  const commit = (w) => { store.set(`width.${k}`, setWidth(k, w)); if (!narrow()) relayout(); };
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
    if (a.isConnected) return;
    const t = scope.querySelector(key ? `[data-draft="${key}"]` : `:is(.item, .balloon)[data-id="${id}"]`);
    t?.focus({ preventScroll: true });
    if (key) t?.setSelectionRange(...sel);
  };
}

/** 重建列表时保留正在输入的框、光标和滚动位置；输入法组字期间推迟到组字结束。 */
function renderLists() {
  if (ui.composing) { ui.listsStale = true; return; }
  const refocus = focusMark();
  const tops = ["comment-list", "change-list"].map((id) => [id, $(id).scrollTop]);
  renderCommentList();
  renderChangeList();
  for (const [id, top] of tops) $(id).scrollTop = top;
  refocus();
  refreshPop();
}

function draftBox(key, initial, attrs) {
  const ta = el("textarea", { ...attrs, "data-draft": key, oninput: () => ui.drafts.set(key, ta.value) });
  ta.value = ui.drafts.get(key) ?? initial;
  return ta;
}

const byPos = (a, b) => (a.page || 1e9) - (b.page || 1e9) || a.y - b.y || a.file.localeCompare(b.file) || a.line - b.line;
const sortedHunks = () => hunks().map((h) => ({ h, page: placeOf(h)?.page, y: placeOf(h)?.rects?.[0]?.[1] ?? 0, file: h.file, line: h.new_lines?.[0] ?? 0 })).sort(byPos).map((x) => x.h);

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
  $("btn-close-all").textContent = ready ? `确认已改的 ${ready} 条` : "全部关闭";
  $("btn-close-all").dataset.handled = ready || "";
  $("ai-hint").hidden = !nOpen || aiRunning() || all.some((c) => c.replies.some((r) => r.actor === "agent")); // 用过一次就不再提示
  $("show-closed-box").hidden = all.length === nOpen;
  const cs = visibleComments().map((c) => ({ c, page: c.anchor?.page, y: c.anchor?.rects?.[0]?.[1] ?? 0, file: c.anchor?.file || "", line: c.anchor?.line_start ?? 0 })).sort(byPos);
  if (ui.reviewOnly) return $("comment-list").replaceChildren(...reviewItems());
  $("comment-list").replaceChildren(...cs.map(({ c }) => renderComment(c)));
  if (cs.length) return;
  $("comment-list").append(all.length
    ? el("li", { class: "guide" }, el("strong", { text: "批注都处理完了" }), "继续在 PDF 上选中文字，可以写新的批注。")
    : el("li", { class: "guide" }, el("strong", { text: "在 PDF 上写第一条批注" }),
      el("dl", {}, el("dt", {}, "选中", el("mark", { text: "一段文字" })), el("dd", { text: "直接写想怎么改" }),
        el("dt", {}, "点行首的 ", el("kbd", { text: "+" })), el("dd", { text: "自动选中这一整句" }),
        el("dt", { text: "指向图、表、公式" }), el("dd", { text: "批注整体" }),
        el("dt", {}, el("kbd", { text: "Alt" }), " 加拖动"), el("dd", { text: "框选任意区域" })),
      el("p", { style: "margin-top:14px", text: "写好后，直接对你的 AI 说“处理我的批注”。" })));
}

function renderComment(c) {
  const a = c.anchor || {}, active = ui.active === c.id, here = active && !inNote(), closed = c.status === "resolved";
  const li = listItem(closed ? "closed" : "", c.id, () => select(c.id, { scrollDoc: true }),
    el("div", { class: "head" }, badge(c), el("span", { class: "grow" }),
      el("span", { class: "where", title: a.file ? place(a.file, a.line_start) : "", text: !a.file && c.change ? place(c.change.file) : !a.file ? "整篇稿件" : a.page ? `第 ${a.page} 页` : place(a.file, a.line_start) })));
  if (c.review) li.append(el("div", { class: "rv-from", text: reviewLabel(ui.reviewOnly ? { ...c.review, reviewer: "" } : c.review) }));
  const quote = a.selected_text || (a.kind === "region" ? "" : a.source_text) || "";
  if (c.change) li.append(diffNode(c.change));
  else if (quote) li.append(el("blockquote", {}, el("span", { text: quote })));
  if (a.file && a.locate_status !== "ok" && !closed) li.append(el("div", { class: "where", text: "这里的原文后来改动过，位置可能不准。" }));
  if (ui.editing === c.id && !(active && inNote())) { li.append(...editForm(c)); return li; }
  if (handled(c) && a.note === "rewritten" && !c.change && active) li.append(el("div", { class: "now" }, el("span", { class: "who", text: "现在：" }), a.source_text));
  li.append(el("div", { class: "body" }, here ? replyButton(c, 0) : null, c.body));
  if (c.replies.length) li.append(commentThread(c, here));
  if (c.review) li.append(responseBox(c, here));
  if (!active) return li;
  li.append(el("div", { class: "source", title: "对 AI 说起这条批注时可以用这个编号", text: [c.id, a.file && place(a.file, a.line_start)].filter(Boolean).join("，") }));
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
}

/** 按审稿人分组；关闭了的也列着，回复还可以改。 */
function reviewItems() {
  let who = null;
  return reviews().flatMap((c) => {
    const head = c.review.reviewer !== who ? [el("li", { class: "rv-head", text: c.review.reviewer || "审稿意见" })] : [];
    who = c.review.reviewer;
    return [...head, renderComment(c)];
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
  box.append(head(!r.response ? "" : r.by === "author" ? "你写的" : `${r.agent || "AI"} 起草`));
  if (r.response) box.append(el("div", { class: "resp-text", text: r.response }));
  else box.append(el("div", { class: "where", text: "还没有写" }));
  if (r.where.length) box.append(el("div", { class: "where", title: r.where.map((w) => place(w.file, ...w.lines)).join("\n"), text: `回复信里会引用 ${r.where.length} 处改动后的文字` }));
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

function openReviewDialog() {
  $("rvd-paste").hidden = false;
  $("rvd-check").hidden = true;
  $("rvd-error").textContent = "";
  $("rvd-round").checked = false;
  $("review-dialog").showModal();
  $("rvd-text").focus();
}

function openReviewAgain() { $("rvd-check").hidden = true; $("rvd-paste").hidden = false; }

let parts = []; // 拆出来、还没导入的 [{ reviewer, no, text }]
async function splitReview() {
  $("rvd-error").textContent = "";
  parts = (await api("/api/reviews/split", { text: $("rvd-text").value })).items;
  if (!parts.length) { $("rvd-error").textContent = "没有找到审稿意见，请先粘贴进来。"; return; }
  $("rvd-paste").hidden = true;
  $("rvd-check").hidden = false;
  $("rvd-round-box").hidden = !reviews().length;
  renderParts();
}

function renderParts() {
  $("rvd-count").textContent = `拆成了 ${parts.length} 条。拆错的可以合并到上一条或去掉，文字也可以直接改。`;
  $("rvd-add").textContent = `导入这 ${parts.length} 条`;
  $("rvd-add").disabled = !parts.length;
  $("rvd-list").replaceChildren(...parts.map((x, i) => {
    const ta = el("textarea", { rows: String(Math.min(7, Math.max(2, Math.ceil(x.text.length / 75) + x.text.split("\n").length - 1))), "aria-label": reviewLabel(x), spellcheck: "false", oninput: () => { x.text = ta.value; } });
    ta.value = x.text;
    return el("li", {}, el("div", { class: "rvd-head" }, el("strong", { text: reviewLabel(x) }), el("span", { class: "grow" }),
      i ? el("button", { type: "button", class: "quiet", text: "合并到上一条", onclick: () => { parts[i - 1].text += `\n\n${x.text}`; parts.splice(i, 1); renderParts(); } }) : null,
      el("button", { type: "button", class: "quiet", text: "去掉", onclick: () => { parts.splice(i, 1); renderParts(); } })), ta);
  }));
}

async function addReviews() {
  const { added } = await api("/api/reviews", { items: parts, new_round: $("rvd-round").checked && !$("rvd-round-box").hidden });
  $("review-dialog").close();
  $("rvd-text").value = "";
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
  $("letter-dialog").showModal();
}

async function downloadLetter(format) {
  saveBlob(await api(`/api/letter?format=${format}`), "application/octet-stream", `${ui.state.project.name}-回复信.${format}`);
  $("letter-dialog").close();
}

/** 列表和便签都重画。 */
function redraw() { renderLists(); renderOverlays(); }

const speaker = (r) => r.name || (r.actor === "author" ? "你" : r.agent_name || "AI");
/** 批注里的某一句：0 是批注本身，其余是回复的 id。 */
const sayOf = (c, id) => (id === 0 ? { actor: "author", name: c.review ? c.review.reviewer || "审稿意见" : "", text: c.body } : c.replies.find((r) => r.id === id));
const quoted = (c, id) => { const r = sayOf(c, id); return r ? `${speaker(r)}：${r.text.replace(/\s+/g, " ").slice(0, 80)}` : ""; };

/** 往来的各句；canReply：每句旁边有“回复”。指明了回复哪一句、又不是紧接着上一句的，写出那一句。 */
const commentThread = (c, canReply) => (c.replies.length ? el("ul", { class: "thread" }, ...c.replies.map((r, i) => {
  const about = r.reply_to !== null && r.reply_to !== (i ? c.replies[i - 1].id : 0) ? quoted(c, r.reply_to) : "";
  return el("li", { class: r.actor }, canReply ? replyButton(c, r.id) : null, el("span", { class: "who", text: speaker(r) }), about ? el("span", { class: "re", text: about }) : null, r.text);
})) : null);

const replyButton = (c, id) => el("button", { type: "button", class: "re-btn", text: "回复", "aria-label": `回复这一句：${quoted(c, id)}`, onclick: () => {
  ui.replyTo = { cid: c.id, id };
  redraw();
  focusDraft(`reply:${c.id}`);
} });

/** 回复框：已有往来的批注一直显示，其余在点了某一句的“回复”之后出现。 */
function replyForm(c) {
  const to = ui.replyTo?.cid === c.id && sayOf(c, ui.replyTo.id) ? ui.replyTo.id : null;
  if (to === null && (!c.replies.length || c.status === "resolved")) return null;
  const key = `reply:${c.id}`, ta = draftBox(key, "", { rows: "2", placeholder: c.status === "resolved" ? "回复后会重新打开这条批注" : to === null && handled(c) ? "还不满意就写在这里，AI 会接着改" : to === null && asks(c) ? "回复 AI" : to === null ? "补充说明" : "回复这一句", "aria-label": "回复" });
  const stop = () => { ui.replyTo = null; redraw(); };
  const send = async () => {
    if (!ta.value.trim() || ui.saving) return;
    ui.saving = true;
    try {
      await api(`/api/comments/${c.id}/reply`, { text: ta.value.trim(), to });
      ui.drafts.delete(key);
      ui.replyTo = null;
    } finally { ui.saving = false; } // 存好就放开：刷新还没完时，接着写的下一条也能发
    await refresh(true);
    redraw();
  };
  submitKeys(ta, send, to === null ? null : stop);
  return { nodes: [to === null ? null : el("div", { class: "re-to" }, el("span", { class: "re", text: quoted(c, to) }),
    el("button", { type: "button", class: "quiet", text: "取消", onclick: stop })), ta].filter(Boolean), button: act("回复", send, { class: "primary" }) };
}

function editForm(c) {
  const key = `edit:${c.id}`, ta = draftBox(key, c.body, { rows: "3", "aria-label": "修改批注" });
  const done = () => { ui.editing = null; ui.drafts.delete(key); };
  const save = async () => {
    if (!ta.value.trim()) return;
    await api(`/api/comments/${c.id}/edit`, { body: ta.value.trim() });
    done();
    await refresh(true);
    redraw();
  };
  const stop = () => { done(); redraw(); };
  submitKeys(ta, save, stop);
  return [ta, el("div", { class: "actions" }, act("保存", save, { class: "primary" }), act("取消", stop))];
}

/** 回复、关闭、编辑、删除：右侧列表和页边便签共用。 */
function commentActions(c) {
  const reply = replyForm(c);
  if (c.status === "resolved") return [...(reply?.nodes || []), el("div", { class: "actions" }, reply?.button, act("重新打开", () => post(`/api/comments/${c.id}/reopen`, {})), act("删除", () => removeComment(c), { class: "quiet" }))];
  const actions = el("div", { class: "actions" }, reply?.button), out = [...(reply?.nodes || []), actions];
  actions.append(handled(c) ? act("确认", () => post(`/api/comments/${c.id}/resolve`, {}), { title: "改得没问题，关闭这条批注" })
    : act("关闭", () => post(`/api/comments/${c.id}/resolve`, {}), { title: "不再需要处理" }));
  if (c.status !== "in_progress") {
    actions.append(act("编辑", () => { ui.editing = c.id; redraw(); focusDraft(`edit:${c.id}`); }, { class: "quiet" }),
      act("删除", () => removeComment(c), { class: "quiet" }));
  }
  return out;
}

async function removeComment(c) {
  if (!(await ask("删除这条批注？", c.body.slice(0, 120), "删除", true))) return;
  await post(`/api/comments/${c.id}/delete`, {});
}

function renderChangeList() {
  const g = git(), sum = $("change-summary"), list = $("change-list");
  const hs = sortedHunks(), left = pendingHunks().length;
  sum.replaceChildren();
  list.replaceChildren();
  $("change-count").textContent = $("rail-change-count").textContent = left || "";
  $("change-nav").hidden = !hs.length;
  renderFilter(hs);
  $("btn-revert-all").disabled = aiRunning();
  sum.hidden = !ui.cmp?.data;
  if (!g?.enabled) {
    list.append(el("li", { class: "guide" }, el("strong", { text: "还没有版本记录" }), "开启后，每一版改了哪里都会标在 PDF 上，可以逐处撤回。",
      el("div", {}, el("button", { type: "button", text: "开启版本记录", onclick: gitInit }))));
    return;
  }
  if (!ui.cmp?.data) {
    list.append(el("li", { class: "guide", text: ui.cmp?.error ? `没能完成对比：${ui.cmp.error}` : "编译后，这里会列出与所选版本不同的地方。" }));
    return;
  }
  const d = ui.cmp.data;
  sum.append(el("div", {}, "与", el("strong", { text: `「${d.base.subject}」` }), "对比", el("span", { class: "where", text: `，${fmtTime(d.base.time)}` })));
  if (!g.build_matches_head) sum.append(el("div", { class: "where", text: "包含还没有保存为版本的改动" }));
  for (const c of d.between) {
    sum.append(el("div", { class: "commit", title: c.short, text: c.body ? `${c.subject}\n${c.body}` : c.subject }));
  }
  if (!hs.length) {
    list.append(el("li", { class: "guide" }, el("strong", { text: "没有改动" }), "当前内容和所选版本一样。在顶部“对比”里可以换一个更早的版本。"));
    return;
  }
  const talk = changeComments(hs), why = changeReasons(hs);
  const listed = listedHunks();
  if (!listed.length) list.append(el("li", { class: "guide" }, el("strong", { text: "这里的修改都已保留" }), "取消“隐藏已保留”，或选“全部”，可以看到其他修改。"));
  for (const h of listed) {
    const page = placeOf(h)?.page, active = ui.active === h.id;
    list.append(listItem(`change ${isKept(h) ? "kept" : ""}`, h.id, () => select(h.id, { scrollDoc: true }),
      el("div", { class: "head" }, el("span", { text: page ? `第 ${page} 页` : "不在 PDF 中显示" }), isKept(h) ? el("span", { text: "已保留" }) : null,
        KIND[h.kind] ? el("span", { text: KIND[h.kind] }) : null,
        el("span", { class: "grow" }), el("span", { class: "where", title: h.file, text: where(h) })),
      factsLine(h), diffNode(h), ...(active || !isKept(h) ? why.get(h.id).filter((c) => !talk.get(h.id).includes(c)).map((c) => reasonLine(c, active)) : []),
      active || !isKept(h) ? el("div", { class: "actions" }, ...changeButtons(h), el("span", { class: "grow" }), commentButton(h)) : null,
      changeThread(h, talk.get(h.id))));
  }
}

async function post(path, body) {
  await api(path, body);
  await refresh(true);
}

/** 选中批注或修改：右侧与 PDF 互相定位。 */
function select(id, { scrollDoc = false, scrollList = false, note = false } = {}) {
  ui.active = id;
  ui.at = note ? "note" : "list";
  const h = hunks().find((x) => x.id === id);
  if (!h && ui.reviewOnly && !reviews().some((c) => c.id === id)) ui.reviewOnly = false;
  if (h && !matches(h)) ui.only = { kind: null, section: null }; // 在 PDF 上点了别类的修改
  if (scrollList) {
    setTab(h ? "changes" : "comments");
    if (!h && !ui.margins) showSide(true); // 没有页边批注时，内容只能在右侧看
  }
  renderLists();
  renderOverlays();
  if (scrollList) document.querySelector(`#sidebar .item[data-id="${id}"]`)?.scrollIntoView({ block: "nearest" });
  if (!scrollDoc) return;
  const pos = h ? placeOf(h) : comments().find((c) => c.id === id)?.anchor;
  if (pos?.page && pos.rects?.[0]) goTo(pos.page, pos.rects[0][1], 1 / 3, !matchMedia("(prefers-reduced-motion: reduce)").matches);
  if (h && sideHidden()) showChangePop(h, ui.pages.find((p) => p.num === pos?.page), false); // 右侧收起时，在页面上取舍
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
  Object.assign(hoverBox.style, px(pdfRectToCss(obj.kind === "equation" ? trimFrame(info, obj.bbox) : obj.bbox, info.scale)));
  info.el.append(hoverBox);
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
  btn.addEventListener("mouseenter", () => { clear(); clearTimeout(restTimer); for (const r of lineTarget(info, i, lineAdd?.at)?.rects || []) info.overlay.append(box(info, "hl pending-new preview", r)); });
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
  if (ev.button !== 0 || ev.target.closest(".popover, .obj-btn, .line-add, .balloon")) return;
  const info = pageInfoAt(ev.target);
  hideChangePop();
  hideLineAdd();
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

/** 离鼠标最近的文字位置：[文字节点, 第几个字]。 */
function caretNear(x, y) {
  const away = (p) => { const b = p.el.getBoundingClientRect(); return Math.max(b.top - y, 0, y - b.bottom); };
  const info = [...ui.pages].sort((a, b) => away(a) - away(b))[0];
  if (!info?.textReady) return null; // 不去别的页找：会选到不相干的字
  linesOf(info);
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

function onMouseDown(ev) {
  if (ev.button !== 0 || ev.detail > 1 || ev.shiftKey || !ui.down || ui.drag || !ev.target.closest(".page")) return; // 双击选词、按住 Shift 接着选，仍由浏览器来做
  const from = caretNear(ev.clientX, ev.clientY);
  if (!from) return;
  ev.preventDefault();
  window.getSelection()?.removeAllRanges();
  $("viewer").focus({ preventScroll: true });
  ui.down.from = from;
}

function dragText(x, y) {
  const d = ui.down;
  if (!d.from[0].isConnected || (!d.moved && Math.hypot(x - d.x, y - d.y) <= 3)) return;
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
  if (ui.down?.from && ev.buttons & 1) return dragText(ev.clientX, ev.clientY);
  if (ui.drag) {
    const { info, start: s, box: d } = ui.drag, cur = toPdf(ev, info);
    Object.assign(d.style, px(pdfRectToCss([Math.min(s[0], cur[0]), Math.min(s[1], cur[1]), Math.max(s[0], cur[0]), Math.max(s[1], cur[1])], info.scale)));
    return;
  }
  if (ev.buttons || !ev.target.closest?.("#pages") || ev.target.closest(".balloon, .obj-btn, .line-add")) return;
  const info = pageInfoAt(ev.target);
  const pt = info && toPdf(ev, info);
  const onMark = !!(info && (hitAt(info, pt, "comment") || hitAt(info, pt, "change") || barAt(info, pt)));
  $("pages").classList.toggle("on-comment", onMark);
  if (nearHover(ev) || nearLineAdd(ev)) return clearTimeout(restTimer);
  if (info) showLineAdd(info, pt);
  else hideLineAdd();
  showObjectHover(info, info && !onMark && !ui.draft ? objectAt(info, pt) : null);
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
  if (Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 3) setTimeout(commentSelection, 0);
  else setTimeout(() => clickAt(ev), 0);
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

/** 单击：只用来选中已有的批注或改动，不打开批注框。 */
function clickAt(ev) {
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  const info = pageInfoAt(document.elementFromPoint(ev.clientX, ev.clientY));
  if (!info || writing()) return;
  const pt = toPdf(ev, info);
  const translation = () => { // 点哪一句，译文就跟到哪一句
    const lines = linesOf(info), i = lines.findIndex((l) => pt[0] >= l.x0 - 2 && pt[0] <= l.x1 + 2 && pt[1] >= l.y0 - 1 && pt[1] <= l.y1 + 1);
    return fulltext.clicked(info.num, pt, i < 0 || objectOfLine(info, lines[i]) ? "" : lineTarget(info, i, pt[0])?.text);
  };
  // 开着译文时，点正文一律先看译文；修改点左侧竖线，批注点便签，或在右侧列表里点
  const bar = barAt(info, pt);
  if (!bar && (fulltext.shown() || fulltext.notesOn()) && translation()) {
    if (ui.active) { ui.active = null; renderLists(); renderOverlays(); }
    return;
  }
  const c = bar ? null : hitAt(info, pt, "comment"), h = bar || hitAt(info, pt, "change");
  if (c && !(h && handled(c))) return select(c.id, { scrollList: true, note: !info.away.has(c.id) }); // AI 按批注改好的地方：先看修改，里面写着按哪条批注改的；便签仍可点
  if (h) {
    select(h.id, { scrollList: true });
    showChangePop(h, info);
  } else if (ui.active) { // 点空白处：取消选中
    ui.active = null;
    renderLists();
    renderOverlays();
  } else fulltext.clear();
}

function commentSelection() {
  if (writing()) return; // 正在写批注时不打断
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  const info = pageInfoAt(range.startContainer);
  if (!info) return;
  const pb = info.el.getBoundingClientRect();
  const clientRects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0 && r.top < pb.bottom && r.bottom > pb.top);
  const rects = mergeLineRects(clientRects.map((r) => clientRectToPdf(r, pb, info.scale, info.size)));
  const text = sel.toString().replace(/\s+/g, " ").trim();
  if (!rects.length || !text) return;
  // 只选了公式里的一部分：公式的文字和源码逐字对不上，按整个公式定位，同时记下选的是哪一部分
  const inside = (r) => objectAt(info, [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2]), obj = inside(rects[0]);
  if (obj?.kind === "equation" && rects.every((r) => inside(r) === obj)) {
    return openComposer({ ...objectDraft(info, obj), rects, text, label: "公式的一部分" });
  }
  openComposer({ page: info.num, rects, text, label: pageInfoAt(range.endContainer) !== info ? "选区跨页，已取完整" : "" });
}

function openComposer(draft) {
  if (ui.placing) return placeReview(draft);
  ui.draft = draft;
  hideChangePop();
  hideLineAdd();
  showObjectHover(null, null);
  $("composer").hidden = false;
  $("composer-where").textContent = [`第 ${draft.page} 页`, draft.label].filter(Boolean).join("，");
  $("composer-quote").textContent = draft.text || "";
  $("composer-quote").hidden = !draft.text;
  $("composer-error").textContent = "";
  $("composer-translate").hidden = !draft.text?.trim();
  const para = paragraphOf(draft);
  $("composer-translate-para").hidden = !para || para.length < draft.text.length + 8;
  clearTranslation();
  placeComposer();
  drawNear(draft.page);
  $("composer-body").focus({ preventScroll: true });
  revealPop($("composer"));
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
  if (k === "agent" ? !$("tr-agent-id").value : !$("tr-url").value.trim()) return;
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
  if (info) placePop($("composer"), info, ui.draft.rects, 390);
}

function closeComposer() {
  const page = ui.draft?.page;
  clearTranslation();
  ui.draft = null;
  $("composer").hidden = true;
  $("composer-body").value = "";
  if (page) drawNear(page);
}

/** 重画这一页和前后页：句子跨页时两页都有标记。 */
function drawNear(num) { for (const p of ui.pages) if (Math.abs(p.num - num) <= 1) drawPage(p); }

function cancelComposer() {
  closeComposer();
  window.getSelection()?.removeAllRanges();
  catchUp();
}

/** 取消或按 Esc：写了内容时先确认，避免误触丢失。 */
async function dismissComposer() {
  if ($("composer-body").value.trim() && !(await ask("放弃这条批注？", "写的内容还没有保存。", "放弃", true))) { $("composer-body").focus(); return; }
  cancelComposer();
}

async function saveComposer(ev) {
  ev.preventDefault();
  const body = $("composer-body").value.trim();
  if (!body || !ui.draft || ui.saving) return;
  ui.saving = true;
  try {
    const { page, rects, text, object } = ui.draft;
    const data = await api("/api/comments", { page, rects, text, body, build: ui.loaded, view: ui.view, ...(object ? { object } : {}) });
    ui.deferred = false;
    cancelComposer();
    ui.saving = false; // 存好就放开：刷新还没完时，接着写的下一条也能存
    if (!showNotes()) { store.set("notes", true); renderShow(); } // 刚写的批注要看得见
    await refresh(true);
    select(data.comment.id);
    setTab("comments");
    if (store.get("panel") === null && ui.margins && comments().length === 1) showSide(false); // 写好第一条就知道怎么用了，内容在页边
    document.querySelector(`#sidebar .item[data-id="${data.comment.id}"]`)?.scrollIntoView({ block: "nearest" });
  } catch (e) {
    ui.saving = false;
    $("composer-error").textContent = e.message;
  }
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
  Object.assign(ui, { projectRoot: project?.root || null, cmp: null, base: null, docKey: null, pagesKey: null, view: null, viewPos: null, rev: null, loaded: null, active: null, only: { kind: null, section: null }, editing: null, responding: null, placing: null, reviewOnly: false, commenting: null, deferred: false, autoTries: 0, autoBuilt: null,
    kept: new Set(project ? store.get(`kept:${project.root}`, []) : []) });
  ui.drafts.clear();
  $("general-body").value = "";
  $("general-form").hidden = true;
  fulltext.reset();
  closeComposer();
  hideChangePop();
  hideToast();
  closeFind();
  ui.pages = [];
  $("pages").replaceChildren();
  $("editor").hidden = true;
  Object.assign(ui, { progress: null, outline: [], secAt: null });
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
const unsaved = () => writing() || !!$("general-body").value.trim() || [...ui.drafts.values()].some((v) => v.trim());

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
  $("paper-menu").hidden = !on;
  $("btn-project").setAttribute("aria-expanded", String(on));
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
  $("pm-none").textContent = q ? "没有名称或标题相符的稿件。" : "还没有打开过稿件。";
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
  const here = p.path === ui.projectRoot, g = p.progress, broken = p.missing ? "找不到这个文件夹。移动或改名后请重新打开；在移动硬盘上时，接上就会恢复。" : p.error;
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
  $("config-msg").textContent = "";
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
    ui.cmp = null;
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

// ---------- 工具栏 ----------
function relayout(dy = 0) { if (ui.doc && ui.loaded) layoutPages(dy).catch(fail); }

function zoom(factor, dy = $("viewer").clientHeight / 3) {
  ui.fit = factor === null;
  if (!ui.fit) ui.scale = Math.min(4, Math.max(0.3, Math.round(ui.scale * factor * 50) / 50));
  store.set("zoom", ui.fit ? null : ui.scale);
  relayout(dy);
}

function build() {
  if (ui.building) return ui.building.promise;
  const mine = ui.building = { start: Date.now(), promise: null };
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
      if (ui.building === mine) buildDone();
    }
    await refresh(true);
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
    $("build-label").textContent = s < 1 ? "编译中" : `编译中 ${fmtSeconds(s)}`;
    progress(s, usual);
  } else if (ui.rev?.busy) {
    const s = (Date.now() - ui.rev.start) / 1000, usual = store.get(`revSeconds:${ui.projectRoot}`) || 1.4 * (ui.state?.last_build?.seconds || 5);
    $("mark-state").textContent = `正在把修改排进正文${s < 1 ? "" : `，已用 ${fmtSeconds(s)}`}`;
    progress(s, usual);
  } else progress(0, 0);
  const a = ui.state?.ai;
  if (a?.status === "running") $("ai-time").textContent = fmtSeconds(Date.now() / 1000 - a.started);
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
  store.set("theme", t);
  applyTheme();
}
const darkMedia = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  const t = store.get("theme", "auto");
  const dark = t === "dark" || (t === "auto" && darkMedia.matches), paper = store.get("darkPaper", false);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.dataset.paper = dark && paper ? "dark" : "light";
  $("m-paper").hidden = !dark;
  $("m-paper").setAttribute("aria-checked", String(paper));
  for (const b of document.querySelectorAll("[data-theme-set]")) b.setAttribute("aria-pressed", String(b.dataset.themeSet === t));
}

function toggleMenu(on = $("more-menu").hidden) {
  $("more-menu").hidden = !on;
  $("btn-more").setAttribute("aria-expanded", String(on));
  if (on) $("more-menu").querySelector("button:not(:disabled)")?.focus({ focusVisible: false });
}

// ---------- 查找 ----------
function openFind() {
  if (!ui.loaded) return;
  $("find-bar").hidden = false;
  $("find-text").focus();
  $("find-text").select();
  if ($("find-text").value) runSearch(false).catch(fail);
}

function closeFind() {
  if ($("find-bar").hidden) return;
  $("find-bar").hidden = true;
  find.clear();
}

async function runSearch(scroll = true) {
  await find.search(ui.doc, $("find-text").value, currentPage()?.num || 1);
  showHit(scroll);
}

function showHit(scroll) {
  const here = find.paint(ui.pages), hit = find.current();
  if (!hit || !scroll) return;
  if (!here) return goTo(hit.page); // 该页渲染后会再次调用，滚动到准确位置
  const r = here.getBoundingClientRect(), vb = $("viewer").getBoundingClientRect();
  if (r.top < vb.top + 60 || r.bottom > vb.bottom - 40) $("viewer").scrollBy({ top: r.top - vb.top - vb.height / 3 });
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

function onKey(ev) {
  if (ev.isComposing || document.querySelector("dialog[open]")) return;
  const has = !!ui.state?.project, mod = ev.ctrlKey || ev.metaKey;
  if (mod && !ev.altKey && !ev.shiftKey && has) {
    if (ev.key === "s") { ev.preventDefault(); if ($("editor").hidden) build(); return; }
    if (ev.key === "f" && ui.loaded) { ev.preventDefault(); openFind(); return; }
  }
  if (ev.key === "Escape") {
    if (!$("paper-menu").hidden) { togglePapers(false); $("btn-project").focus(); } else if (!$("ver-menu").hidden) { toggleVersions(false); $("btn-versions").focus(); } else if (!$("more-menu").hidden) { toggleMenu(false); $("btn-more").focus(); } else if (!$("commit-form").hidden) $("commit-form").hidden = true;
    else if (!$("find-bar").hidden) closeFind();
    else if (!$("chg-pop").hidden) hideChangePop();
    else if (ui.draft) dismissComposer();
    else if (ui.placing) { ui.placing = null; hideToast(); redraw(); }
    else if (narrow()) { showSide(false); showLeft(false); }
    else if ((sideHidden() || ui.at === "note") && ui.active) { ui.active = null; redraw(); }
    return;
  }
  if (mod || ev.altKey || ev.target.closest("input, textarea, select")) return;
  if (ev.key === "?") return $("keys-dialog").showModal();
  if (!has) return;
  const h = hunks().find((x) => x.id === ui.active);
  const run = {
    j: () => stepChange(1), k: () => stepChange(-1), a: () => h && keep(h), c: () => h && startComment(h), r: () => h && !ev.repeat && !aiRunning() && !ui.building && revert([h.id]),
    g: openGeneral, p: () => togglePapers(), "+": () => zoom(1.15), "=": () => zoom(1.15), "-": () => zoom(1 / 1.15), 0: () => zoom(null),
    "\\": () => showSide(sideHidden(), true), "[": () => showLeft(leftHidden(), true),
  }[ev.key.toLowerCase()];
  if (run) { ev.preventDefault(); run(); }
}

// ---------- 启动 ----------
const on = (id, type, fn) => $(id).addEventListener(type, fn);
on("btn-build", "click", () => { ui.autoTries = 0; build(); });
on("tab-comments", "click", () => setTab("comments"));
on("tab-changes", "click", () => setTab("changes"));
on("tab-translation", "click", () => setTab("translation"));
on("viewer", "pointerdown", onPointerDown);
on("viewer", "mousedown", onMouseDown);
on("pages", "dblclick", (ev) => setTimeout(() => commentDouble(ev), 0));
on("pages", "pointerleave", () => { showObjectHover(null, null); hideLineAdd(); });
on("viewer", "scroll", updatePageLabel);
window.addEventListener("pointermove", onPointerMove);
window.addEventListener("pointerup", onPointerUp);
window.addEventListener("keyup", (ev) => { if (ev.key === "Alt") document.body.classList.remove("alt-drag"); });
document.addEventListener("keydown", onKey);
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
on("commit-cancel", "click", () => { $("commit-form").hidden = true; });
on("btn-git-init", "click", gitInit);
on("show-closed", "change", () => { renderLists(); renderOverlays(); });
on("btn-project", "click", () => (ui.state?.project ? togglePapers() : openProjectDialog().catch(projectError)));
on("pm-open", "click", () => { togglePapers(false); openProjectDialog().catch(projectError); });
on("pm-all", "click", () => openPapers().catch(papersError));
on("w-all", "click", () => openPapers().catch(papersError));
on("pm-find", "input", () => renderPaperMenu());
on("paper-menu", "keydown", paperKeys);
on("papers-open", "click", () => { $("papers-dialog").close(); openProjectDialog().catch(projectError); });
window.addEventListener("pagehide", savePos);
on("w-open", "click", () => openProjectDialog().catch(projectError));
on("w-zip", "click", () => openProjectDialog("zip-section").catch(projectError));
on("w-sample", "click", openSample);
on("btn-sample", "click", openSample);
on("btn-open", "click", () => openFolder($("open-path").value));
on("open-path", "keydown", (ev) => { if (ev.key === "Enter") openFolder($("open-path").value); });
on("btn-import", "click", importZip);
on("btn-save-config", "click", saveConfig);
on("btn-extra-add", "click", addExtra);
on("extra-add", "keydown", (ev) => { if (ev.key === "Enter") addExtra(); });
on("btn-trust", "click", trustRc);
on("auto-build", "change", () => store.set("autoBuild", $("auto-build").checked));
on("zoom-label", "click", () => zoom(null));
on("zoom-in", "click", () => zoom(1.15));
on("zoom-out", "click", () => zoom(1 / 1.15));
on("btn-side", "click", () => showSide(sideHidden(), true));
for (const t of ["comments", "changes", "translation"]) on(`rail-${t}`, "click", () => { setTab(t); showSide(true, true); $(`tab-${t}`).focus({ focusVisible: false }); });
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
on("left-close", "click", () => { showLeft(false, true); $("btn-left").focus({ focusVisible: false }); });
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
on("chg-prev", "click", () => stepChange(-1));
on("chg-next", "click", () => stepChange(1));
on("btn-keep-all", "click", keepAll);
on("btn-revert-all", "click", revertAll);
on("filter-section", "change", () => { const v = $("filter-section").value; $("filter-section").blur(); setFilter({ section: v === "*" ? null : v }); });
on("hide-kept", "change", () => { store.set("hideKept", $("hide-kept").checked); renderLists(); });
on("toast-undo", "click", () => (undoing.run ? undoing.run() : changeSource("/api/undo", {}, "已撤销").catch(fail)));
on("composer", "submit", saveComposer);
on("composer-cancel", "click", dismissComposer);
on("composer-edit", "click", openEditor);
submitKeys($("composer-body"), saveComposer, dismissComposer);
on("editor", "submit", saveEditor);
on("editor-cancel", "click", cancelEditor);
submitKeys($("editor-text"), saveEditor, cancelEditor);
on("btn-general", "click", openGeneral);
on("general-cancel", "click", () => { $("general-form").hidden = true; });
on("general-form", "submit", saveGeneral);
submitKeys($("general-body"), saveGeneral, () => { $("general-form").hidden = true; });
on("btn-close-all", "click", async () => {
  const n = $("btn-close-all").dataset.handled;
  if (n) {
    if (await ask(`确认 AI 已改的 ${n} 条批注？`, "确认后关闭这些批注，其他批注不变。勾选“显示已关闭”可以找回。", "确认")) post("/api/comments/resolve-all", { handled: true }).catch(fail);
    return;
  }
  if (await ask(`关闭 ${openComments().length} 条批注？`, "关闭后 AI 不再处理。勾选“显示已关闭”可以找回。", "全部关闭")) post("/api/comments/resolve-all", {}).catch(fail);
});
on("btn-more", "click", () => toggleMenu());
on("m-settings", "click", () => { toggleMenu(false); openSettings().catch(fail); });
on("m-review", "click", () => { toggleMenu(false); openReviewDialog(); });
for (const [id, only] of [["rv-all", false], ["rv-only", true]]) on(id, "click", () => { ui.reviewOnly = only; ui.active = null; redraw(); });
on("btn-letter", "click", openLetter);
for (const f of ["docx", "tex"]) on(`letter-${f}`, "click", () => downloadLetter(f).catch((e) => { $("letter-dialog").close(); fail(e); }));
for (const [id, fn] of [["rvd-split", splitReview], ["rvd-add", addReviews]]) on(id, "click", () => fn().catch((e) => { $("rvd-error").textContent = e.message; }));
on("rvd-back", "click", openReviewAgain);
on("m-download", "click", () => { toggleMenu(false); downloadPdf(); });
on("m-download-rev", "click", () => { toggleMenu(false); downloadPdf(ui.rev?.view); });
on("btn-notes", "click", () => { store.set("notes", !showNotes()); ui.active = null; renderShow(); renderLists(); renderOverlays(); });
on("btn-tr", "click", () => {
  const on = !fulltext.notesOn();
  if (on && !ui.margins) { setTab("translation"); showSide(true); return toast("窗口太窄，页边放不下译文，请在右侧看。"); }
  const ready = fulltext.toggleNotes(on);
  renderShow();
  if (!on) renderOverlays(); // 立刻收起，不等重新排布
  relayout();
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
on("find-text", "keydown", (ev) => { if (ev.key === "Enter" && ev.shiftKey) { ev.preventDefault(); stepFind(-1); } });
let findTimer = null;
on("find-text", "input", () => { clearTimeout(findTimer); findTimer = setTimeout(() => runSearch().catch(fail), 200); });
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
    relayout();
  }, 150);
});
let wheel = 1, wheelTimer = null;
$("viewer").addEventListener("wheel", (ev) => { // Ctrl+滚轮（或触控板捏合）只缩放论文，不缩放整个界面
  if (!ev.ctrlKey) return;
  ev.preventDefault();
  wheel *= Math.exp(-ev.deltaY / 500);
  const dy = ev.clientY - $("viewer").getBoundingClientRect().top;
  clearTimeout(wheelTimer);
  wheelTimer = setTimeout(() => { const f = wheel; wheel = 1; zoom(f, dy); }, 60);
}, { passive: false });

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
document.addEventListener("visibilitychange", () => { if (!document.hidden && ui.state) setTitle(); });

function connection(e) {
  ui.misses = e && ["offline", "expired"].includes(e.code) ? ui.misses + 1 : 0;
  $("offline").hidden = ui.misses < 2;
  if (!ui.misses) return;
  $("btn-reload").hidden = e.code !== "expired";
  $("offline-text").textContent = e.code === "expired" ? "ProofTeX 已更新，刷新页面后继续。没写完的内容请先复制出来。" : "连接不上本机的 ProofTeX 服务。重新运行 start.cmd 后会自动恢复。";
}

fulltext.init({ ui, pageLines, sentenceRects, goTo, currentPage, redraw: renderOverlays, relayout, setup: openTranslateSettings,
  openPdf: async (build) => pdfTask(await api(`/api/pdf/${build}`)),
  open: () => { setTab("translation"); showSide(true); },
  settings: async () => (trSet ||= (await api("/api/translate/settings")).settings) });
applyTheme();
setTab("comments");
setInterval(tick, 500);
api("/api/projects").then(({ version }) => { $("about").textContent = `ProofTeX ${version}`; }).catch(() => {});
refresh(true).catch((e) => showEmpty("没能打开稿件", e.message, ["重试", () => location.reload()]));
(function poll() { // 后台有变化（AI 进度、别处的修改）时自动更新
  setTimeout(() => refresh().then(() => connection(null), connection).finally(poll), aiRunning() ? 1200 : 4000);
})();
