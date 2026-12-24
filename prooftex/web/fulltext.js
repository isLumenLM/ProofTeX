// 译文：右侧“译文”页，以及页边的译文便签。
// 右侧“译文”：和 PDF 上的原文互相对照，可以译一句、一段、一页或全文。深色的字是译文，灰色的是原文。
// 译过的段落存在本机，稿件改动后只需补译改过的几段。没有点翻译时不发送任何内容。
import { $, api, ask, el, fail, store, toast } from "/static/util.js";
import { closest, linkLines, paragraphs, sentences } from "/static/lines.js";
import { squash } from "/static/text.js";

const BATCH_CHARS = 3200, BATCH_MAX = 12;
let app = null; // { ui, pageLines, sentenceRects, goTo, currentPage, redraw, openPdf, settings, setup, open }

const ft = {
  two: false, // 双栏
  key: null, // 正在显示的是哪份 PDF 的段落
  paras: [],
  boxes: [], // 各段在当前页面上的位置；页面显示修订稿时和 paras 自带的不同
  texts: new Map(), // 原文 → 译文
  picks: null, // 批注框里译过的零散文字：[{ text, para, out }]，para 为所在段落的原文
  errors: new Map(), // 原文 → 没译出来的原因
  busy: new Set(), // 正在单独翻译的句子和段落
  run: null, // { jobs, done, total, stop }
  error: "",
  active: -1, // 选中的段落
  sent: -1, // 选中的是其中哪一句；-1 为整段
  loading: null,
};

/** 页边的译文便签是否打开。 */
export const notesOn = () => store.get("trNotes", false);
/** 正文是不是双栏：左右两半各有不少段落。 */
export const twoColumn = () => ft.two;
/** 这块文字是不是在左栏。 */
export const inLeft = (r, width) => r[2] < width * 0.56 && r[2] - r[0] < width * 0.5 && r[0] < width * 0.3;
export const shown = () => !$("panel-translation").hidden && !document.body.classList.contains("side-hidden");
const sentsOf = (p) => (p.sents ||= sentences(p.text));
/** 一段的译文：整段译过的，或者每一句都单独译过的。 */
function textOf(p) {
  const t = ft.texts.get(p.text);
  if (t || sentsOf(p).length < 2) return t;
  const all = sentsOf(p).map((s) => ft.texts.get(s));
  return all.every(Boolean) ? all.reduce((a, b) => a + (/[\u3400-\u9fff。！？；：]$/.test(a) ? "" : " ") + b) : undefined;
}
const missing = () => ft.paras.filter((p) => !textOf(p));
const wide = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : String(n));

function kindIn(objects, l) {
  const x = (l.x0 + l.x1) / 2, y = (l.y0 + l.y1) / 2;
  return objects.find((o) => o.page === l.page && ((x >= o.bbox[0] && x <= o.bbox[2] && y >= o.bbox[1] && y <= o.bbox[3])
    || (o.kind === "equation" && l.x0 < o.bbox[2] && l.x1 > o.bbox[0] && y >= o.bbox[1] - 4 && y <= o.bbox[3] + 4)))?.kind;
}

async function split(pages, objects) {
  const lines = (await Promise.all(pages.map((p) => app.pageLines(p.page, p.size, p.num)))).flat();
  const kind = (l) => kindIn(objects, l);
  return paragraphs(lines, kind, linkLines(lines, kind));
}

/** 页面上是修订稿时，里面夹着删去的字：翻译用正式的 PDF，再对应到页面上的位置。 */
async function read(key) {
  const { ui } = app, [build, view] = key.split(":"); // 以页面上的那一份为准：ui.view、ui.loaded 会先变
  const objects = async (v) => (await api(`/api/objects/${build}${v ? `?view=${v}` : ""}`)).objects;
  const here = await split(ui.pages, await objects(view));
  if (!view) return { paras: here, boxes: here.map((p) => p.boxes) };
  const task = await app.openPdf(build), doc = await task.promise;
  try {
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n), vp = page.getViewport({ scale: 1 });
      pages.push({ num: n, page, size: [vp.width, vp.height] });
    }
    const paras = await split(pages, await objects(null));
    const words = (t) => new Set(t.toLowerCase().match(/[a-z\d]{2,}|\d|[㐀-鿿]/g) || []);
    const place = (list) => list.map((p, i) => { const same = list.flatMap((q, k) => (q.of === p.of ? [k] : [])); return (same.indexOf(i) + 0.5) / same.length; }); // 一段分成几份时，这是其中靠前还是靠后的一份
    const near = place(here), mine = place(paras), marked = here.map((q, i) => ({ q, w: words(q.text), at: near[i] }));
    const boxes = paras.map((p, i) => {
      const w = words(p.text);
      let best = null, top = 0.5;
      for (const { q, w: v, at } of marked) {
        if (Math.abs(q.page - p.page) > 3) continue;
        let n = 0;
        for (const x of w) if (v.has(x)) n++;
        const s = n / Math.max(1, w.size) - Math.max(0, v.size - w.size) / Math.max(20, v.size) * 0.3 - Math.abs(at - mine[i]) * 0.4;
        if (s > top) [best, top] = [q, s];
      }
      return best ? best.boxes : [];
    });
    return { paras, boxes };
  } finally { task.destroy(); }
}

async function load() {
  const { ui } = app, key = ui.pagesKey;
  if (!key || ft.key === key) return ft.loading;
  ft.key = key;
  const mine = ft.loading = (async () => { try {
    const got = await read(key);
    if (ft.key !== key) return;
    const all = [...new Set(got.paras.flatMap((p) => [p.text, ...sentsOf(p)]))].filter((t) => !ft.texts.has(t));
    if (all.length || !ft.picks) {
      const had = await api("/api/translation/known", { texts: all });
      had.texts.forEach((t, i) => t && ft.texts.set(all[i], t));
      ft.picks ||= had.picks;
    }
    if (ft.key !== key) return;
    const W = ui.pages[0]?.size[0] || 612, all2 = got.boxes.flat(), left = all2.filter(({ rect: r }) => inLeft(r, W)).length;
    const two = left > all2.length * 0.25 && all2.filter(({ rect: r }) => r[0] > W * 0.45).length > all2.length * 0.25;
    const turned = two !== ft.two;
    ft.two = two;
    if (turned && notesOn()) app.relayout(); // 左页边要不要放便签
    const was = ft.paras[ft.active]?.text; // 选中的那一段还在就接着选中；改过几个字也认得出
    const i = was ? closest(got.paras.map((p) => p.text), was) : -1;
    Object.assign(ft, got, { active: i, sent: i >= 0 && got.paras[i].text === was ? ft.sent : -1 });
    placePicks();
  } catch (e) {
    if (ft.key !== key) return;
    ft.key = null;
    if (ui.pagesKey === key) ft.error = `没能读出论文的文字：${e.message}`; // 读到一半换了 PDF 的，会重新读
  } })();
  render();
  await mine;
  if (ft.loading === mine) { ft.loading = null; render(); follow(); app.redraw(); }
}

// ---------- 翻译 ----------
/** 从正在读的那一页往后译，译到末尾再回到开头。 */
function batches(list) {
  const from = app.currentPage()?.num || 1, at = Math.max(0, list.findIndex((p) => p.page >= from));
  const out = [], used = new Set();
  let cur = [], size = 0;
  for (const p of [...list.slice(at), ...list.slice(0, at)]) {
    if (used.has(p.text)) continue;
    used.add(p.text);
    if (cur.length && (size + p.text.length > BATCH_CHARS || cur.length >= BATCH_MAX)) { out.push(cur); cur = []; size = 0; }
    cur.push(p.text);
    size += p.text.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

async function start(list, sure = false) {
  if (ft.run || !list.length) return;
  const set = await app.settings();
  if (!set.via) return app.setup(() => start(list, sure).catch(fail));
  const chars = list.reduce((s, p) => s + p.text.length, 0);
  if (!sure && list.length > 20 && !(await ask(`翻译 ${list.length} 段？`, `约 ${wide(chars)}字符会发给 ${set.name}，用的是你自己的账号和额度。译好的会存在这台电脑上，随时可以停下，下次接着译。`, "开始翻译"))) return;
  if (ft.run) return;
  const todo = batches(list), run = ft.run = { jobs: new Set(), done: 0, total: list.length, stop: false, name: set.name };
  const about = ft.paras.slice(0, 6).map((p) => p.text).join("\n");
  const wanted = new Set(list.map((p) => p.text)), tried = new Set();
  ft.error = "";
  ft.errors.clear();
  render();
  const work = async () => {
    while (!run.stop && todo.length) {
      const texts = todo.shift(), job = crypto.randomUUID();
      run.jobs.add(job);
      try {
        const r = await api("/api/translation", { texts, job, about });
        if (ft.run !== run) return;
        const lost = [];
        r.texts.forEach((t, i) => {
          if (t) { ft.texts.set(texts[i], t); wanted.delete(texts[i]); } else lost.push(texts[i]);
        });
        const again = lost.filter((t) => !tried.has(t));
        for (const t of lost) { if (tried.has(t)) { ft.errors.set(t, "这一段没译出来，可以再试一次"); wanted.delete(t); } tried.add(t); }
        for (const t of again) todo.push([t]); // 漏译的单独再试一次
        run.done = list.filter((p) => !wanted.has(p.text)).length;
        update(texts);
        head();
      } catch (e) {
        if (run.stop) return;
        run.stop = true; // 额度用完、没有登录之类：继续发也是一样的结果
        ft.error = e.message;
        cancelJobs(run);
      } finally { run.jobs.delete(job); }
    }
  };
  await Promise.all(Array.from({ length: set.via === "api" ? 4 : 2 }, work));
  if (ft.run === run) { ft.run = null; render(); }
}

const cancelJobs = (run) => { for (const job of run.jobs) api("/api/translate/cancel", { job }).catch(() => {}); };

function stop() {
  const run = ft.run;
  if (!run) return;
  run.stop = true;
  cancelJobs(run);
  ft.run = null;
  render();
}

/** 单独译一句或一段。上下文带上标题和所在的段落。 */
async function one(p, text) {
  if (ft.busy.has(text)) return;
  const set = await app.settings();
  if (!set.via) return app.setup(() => one(p, text).catch(fail));
  ft.busy.add(text);
  ft.errors.delete(text);
  update([p.text]);
  try {
    const { texts: [t] } = await api("/api/translation", { texts: [text], job: crypto.randomUUID(), about: `${ft.paras[0]?.text || ""}\n${p.text}` });
    if (t) ft.texts.set(text, t);
    else ft.errors.set(text, "没译出来，可以再试一次");
  } catch (e) { ft.errors.set(text, e.message); } finally {
    ft.busy.delete(text);
    update([p.text]);
    head();
  }
}

// ---------- 批注框里的翻译 ----------
/** 比较用：不计空白、大小写、换行处的连字符和末尾的标点。 */
const plain = (t) => squash([t]).text.replace(/[-‐\u00ad]/g, "").replace(/[.,;:。，；：]+$/, "");

/** 零散译文归到各自的段落；段落后来改过的，那几个字还在才归过去。 */
function placePicks() {
  for (const p of ft.paras) p.picks = [];
  const texts = ft.paras.map((p) => p.text);
  for (const k of ft.picks || []) {
    let i = texts.indexOf(k.para);
    if (i < 0) { i = closest(texts, k.para); if (i >= 0 && !plain(texts[i]).includes(plain(k.text))) i = -1; }
    if (i >= 0) ft.paras[i].picks.push(k);
  }
}

/** 段落已经读好，不用等。 */
export const ready = () => ft.key === app.ui.pagesKey && !ft.loading;

/** 批注框里的文字对应译文页的哪里：{ text, para, part }。正好是一句或一段时 text 用译文页的原文；part 为真表示只是其中一部分。图表等没有段落的为 null。 */
export async function slotOf(num, rect, text, whole) {
  await load();
  const x = (rect[0] + rect[2]) / 2, y = (rect[1] + rect[3]) / 2;
  const i = ft.boxes.findIndex((bs) => bs.some(({ page, rect: r }) => page === num && x >= r[0] - 2 && x <= r[2] + 2 && y >= r[1] - 1 && y <= r[3] + 1));
  if (i < 0) return null;
  const parts = [ft.paras[i], ...ft.paras.filter((p, k) => k !== i && p.of === ft.paras[i].of)], want = plain(text);
  if (whole) { // 特别长的一段在译文页分成了几份：译所在的那一份，两边一致
    const p = parts.find((q) => plain(q.text).includes(want)) || parts[0];
    return { text: p.text, para: p.text, cut: parts.length > 1 };
  }
  for (const p of parts) {
    const same = [p.text, ...sentsOf(p)].find((t) => plain(t) === want);
    if (same) return { text: same, para: p.text };
  }
  return { text, para: (parts.find((p) => plain(p.text).includes(want)) || parts[0]).text, part: true };
}

/** 译过的话，直接用现成的。 */
export const have = (slot) => (slot.part ? ft.picks?.find((k) => k.text === slot.text && k.para === slot.para)?.out : ft.texts.get(slot.text));

/** 存下批注框里的译文，显示在译文页和页边；out 为空时移除（只用于零散的文字）。 */
export async function keep(slot, out) {
  await api("/api/translation/keep", { text: slot.text, out, para: slot.part ? slot.para : "" });
  if (slot.part) {
    ft.picks = (ft.picks || []).filter((k) => k.text !== slot.text || k.para !== slot.para);
    if (out) ft.picks.push({ text: slot.text, para: slot.para, out });
    placePicks();
  } else {
    ft.texts.set(slot.text, out);
    ft.errors.delete(slot.text);
  }
  update([slot.para]);
  head();
}

/** 在译文页里看这一处。 */
export async function open(slot) {
  app.open();
  await load();
  const i = ft.paras.findIndex((p) => p.text === slot.para);
  if (i < 0) return;
  pick(i, slot.part ? -1 : sentsOf(ft.paras[i]).indexOf(slot.text), false);
  reveal(i, 0.25);
}

/** 一段里零散译过的文字。 */
const pickRows = (p) => (p.picks || []).map((k) => el("div", { class: "ft-pick" },
  el("div", { class: "ft-from" }, el("span", { text: k.text }), el("button", { type: "button", class: "quiet", text: "移除", title: "不再显示这条译文",
    onclick: (ev) => { ev.stopPropagation(); keep({ text: k.text, para: k.para, part: true }, "").catch(fail); } })), el("div", { class: "ft-t", text: k.out })));

// ---------- 显示 ----------
const both = () => store.get("trOrig", false);

function head() {
  const n = ft.paras.length, left = missing().length, run = ft.run, all = $("ft-all");
  all.hidden = !n || !!run;
  all.textContent = !left ? "全部重译" : left === n ? "翻译全文" : `翻译其余 ${left} 段`;
  all.className = left ? "primary" : "quiet";
  $("ft-only").setAttribute("aria-pressed", String(!both()));
  $("ft-both").setAttribute("aria-pressed", String(both()));
  $("ft-run").hidden = !run;
  if (run) {
    Object.assign($("ft-progress"), { max: run.total, value: run.done });
    $("ft-count").textContent = `${run.done} / ${run.total} 段`;
  }
  $("translation-count").textContent = run ? `${Math.floor((run.done / run.total) * 100)}%` : "";
  $("ft-error").textContent = ft.error;
  for (const b of $("ft-list").querySelectorAll(".ft-page button")) b.hidden = !!run || !ft.paras.some((p) => p.page === Number(b.dataset.page) && !textOf(p));
  const tip = $("ft-list").querySelector(".ft-tip");
  if (tip) tip.hidden = left < n;
}

async function translateAll() {
  const left = missing();
  if (left.length) return start(left);
  if (await ask("全部重新翻译？", "现有的译文会逐段换成新的。", "重新翻译")) return start(ft.paras, true);
}

/** 原文，一句一句可以点。swap：已经单独译过的句子直接换成译文；after：插在选中那一句下面的内容。 */
const source = (p, on, swap, after) => sentsOf(p).flatMap((s, i) => {
  const t = swap && ft.texts.get(s);
  return [i ? " " : "", el("span", { class: `ft-s${t ? " done" : ""}${on === i ? " on" : ""}`, "data-s": i, text: t || s }), on === i ? after : ""];
});

const spin = (text) => el("span", { class: "ft-busy" }, el("span", { class: "spinner" }), text);
/** 选中的一段（s 为其中选中的一句）能做的操作；out 是现有的译文。 */
function actions(i, p, s, out) {
  const btn = (text, onclick, cls = "") => el("button", { type: "button", class: cls, text, onclick: (ev) => { ev.stopPropagation(); onclick(); } });
  const acts = el("div", { class: "ft-act" });
  if (ft.busy.has(s || p.text)) { acts.append(spin(s ? "正在译这一句" : "正在译这一段")); return acts; }
  if (s) acts.append(btn(out ? "重译这一句" : "译这一句", () => one(p, s).catch(fail), out ? "" : "primary"));
  if (!ft.busy.has(p.text)) acts.append(btn(ft.texts.has(p.text) ? "重译整段" : sentsOf(p).length > 1 ? "译整段" : "翻译", () => { if (s) pick(i, -1, false); one(p, p.text).catch(fail); }, s || out ? "" : "primary"));
  if (out) acts.append(btn("复制译文", () => navigator.clipboard.writeText(out).then(() => toast("已复制译文"), () => toast("没能复制，请手动选中译文", { bad: true })), "quiet"));
  return acts;
}

// ---------- 页边的译文便签 ----------
/** 这一页上的便签：译过整段的连到段落，只译了一句的连到那一句；正选中而还没译的也给一张，用来翻译。
 *  { id, rects, para, x, y, first, node() }，first 为假时只标原文（段落从上一页接过来，便签在上一页）。 */
export function notes(num) {
  if (!app || !notesOn()) return [];
  const out = [];
  ft.paras.forEach((p, i) => {
    const own = (ft.boxes[i] || []).filter((b) => b.page === num);
    if (!own.length) return;
    const t = textOf(p), on = i === ft.active, busy = ft.busy.has(p.text) || ft.errors.has(p.text), rects = own.map((b) => b.rect);
    const add = (k, rs, y, first) => out.push({ id: k < 0 ? `t${i}` : `t${i}.${k}`, rects: rs, para: k < 0, x: rs[0][2], y, first, node: () => note(i, k) });
    if (t || busy || (on && ft.sent < 0)) return add(-1, rects, own[0].foot, ft.boxes[i][0] === own[0]);
    sentsOf(p).forEach((s, k) => {
      if (!ft.texts.has(s) && !ft.busy.has(s) && !(on && ft.sent === k)) return;
      const rs = app.sentenceRects(num, rects, s);
      if (rs?.length) add(k, rs, rs[0][3], rs.first);
    });
  });
  return out;
}

function note(i, k) {
  const p = ft.paras[i], s = k < 0 ? null : sentsOf(p)[k], t = s ? ft.texts.get(s) : textOf(p), now = s || p.text;
  const on = i === ft.active && (k < 0 || k === ft.sent), id = k < 0 ? `t${i}` : `t${i}.${k}`;
  const b = el("div", { class: `balloon tnote${on ? " active" : ""}`, "data-id": id, tabindex: "0" },
    el("div", { class: `b-body${t ? "" : " b-src"}`, text: t || (s ? "这一句还没有译文" : "这一段还没有译文") }),
    ft.errors.has(now) ? el("div", { class: "error", role: "alert", text: ft.errors.get(now) }) : null,
    on ? actions(i, p, s, t) : ft.busy.has(now) ? spin("正在翻译") : null);
  const go = () => { pick(i, k, false); if (shown()) reveal(i, 0.25); };
  b.addEventListener("click", (ev) => { ev.stopPropagation(); if (!on) go(); });
  b.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && ev.target === b) { ev.preventDefault(); go(); } });
  return b;
}

/** 打开或关掉页边译文。 */
export async function toggleNotes(on = !notesOn()) {
  store.set("trNotes", on);
  if (!on) { if (!shown()) clear(); return; }
  await load();
  if (notesOn() && ft.paras.length && ![...ft.texts.keys()].length) toast("点论文里的一句，就能在页边翻译。翻译全文在右侧的“译文”页。");
}

/** 取消选中。 */
export function clear() {
  if (ft.active < 0) return;
  const was = ft.active;
  Object.assign(ft, { active: -1, sent: -1 });
  const li = itemAt(was);
  if (li && ft.paras[was]) fill(li, ft.paras[was]);
  app.redraw();
}

/** 一段：译文在前，原文在后。选中时可以译整段；点了其中一句，译文和按钮就出现在那一句下面。 */
function fill(li, p) {
  const on = li.dataset.i === String(ft.active), t = textOf(p), many = sentsOf(p).length > 1;
  const s = on && ft.sent >= 0 ? sentsOf(p)[ft.sent] : null, st = s && ft.texts.get(s), out = s ? st : t;
  li.className = `ft-p${p.heading ? " heading" : ""}${on ? " active" : ""}`;
  const err = (x) => ft.errors.has(x) && el("div", { class: "error", role: "alert", text: ft.errors.get(x) });
  const main = t && el("div", { class: "ft-t", text: t });
  if (!on) {
    const some = !t && many && sentsOf(p).some((x) => ft.texts.has(x)), busy = ft.busy.size && [p.text, ...sentsOf(p)].some((x) => ft.busy.has(x));
    return li.replaceChildren(...[main, ...pickRows(p), (!t || both()) && el("div", { class: `ft-o${t || some ? "" : " clip"}` }, ...source(p, -1, !t)), busy && spin("正在翻译"), err(p.text)].filter(Boolean));
  }
  const acts = actions(Number(li.dataset.i), p, s, out);
  const here = s && el("div", { class: "ft-here" }, st && el("div", { class: "ft-t", text: st }), err(s) || null, acts);
  li.replaceChildren(...[!s && acts, !s && err(p.text), main, ...pickRows(p), el("div", { class: "ft-o" }, ...source(p, ft.sent, false, here || ""))].filter(Boolean));
}

function update(texts) {
  const set = new Set(texts);
  for (const li of $("ft-list").querySelectorAll(".ft-p")) {
    const p = ft.paras[li.dataset.i];
    if (p && set.has(p.text)) fill(li, p);
  }
  if (notesOn()) app.redraw();
}

function render() {
  if (!app || $("panel-translation").hidden) return head();
  const list = $("ft-list"), top = list.scrollTop, nodes = [];
  let page = 0;
  if (ft.loading && !ft.paras.length) nodes.push(el("li", { class: "ft-note" }, el("span", { class: "spinner" }), "正在读取论文的文字"));
  else if (!ft.paras.length) nodes.push(el("li", { class: "ft-note", text: app.ui.loaded ? "没有在 PDF 里找到可以翻译的文字。" : "编译出 PDF 后就可以翻译。" }));
  else {
    nodes.push(el("li", { class: "ft-tip", text: "点一句，可以只译这一句或它所在的整段。在左边的 PDF 上点也一样。" }));
    ft.paras.forEach((p, i) => {
      if (p.page !== page) {
        const n = page = p.page;
        nodes.push(el("li", { class: "ft-page" }, `第 ${n} 页`, el("button", { type: "button", class: "quiet", "data-page": n, text: "译这一页", onclick: () => start(missing().filter((x) => x.page === n), true).catch(fail) })));
      }
      const li = el("li", { class: "ft-p", "data-i": i, tabindex: "0" });
      fill(li, p);
      nodes.push(li);
    });
  }
  list.replaceChildren(...nodes);
  list.scrollTop = top;
  head();
}

/** 选中一段，或其中的一句：两边都标出来。scroll：把 PDF 滚到那里。 */
function pick(i, sent, scroll) {
  const was = ft.active, p = ft.paras[i];
  Object.assign(ft, { active: i, sent: sentsOf(p).length > 1 ? sent : -1 });
  for (const n of new Set([was, i])) { const li = itemAt(n); if (li) fill(li, ft.paras[n]); }
  const b = ft.boxes[i]?.[0];
  if (scroll && b && was !== i) app.goTo(b.page, b.rect[1], 1 / 4, !matchMedia("(prefers-reduced-motion: reduce)").matches);
  app.redraw();
}

const itemAt = (i) => $("ft-list").querySelector(`.ft-p[data-i="${i}"]`);
function reveal(i, ratio) {
  const list = $("ft-list"), item = itemAt(i), li = (!item?.querySelector(":scope > .ft-t") && item?.querySelector(".ft-s.on")) || item; // 没有整段译文时，让选中的那一句露出来
  if (li) list.scrollTop += li.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight * ratio;
}

/** PDF 滚动时，译文跟到同一段；鼠标在译文上时由作者自己滚。 */
let followTimer = 0;
export function follow() {
  if (!app || !shown() || !ft.paras.length) return;
  clearTimeout(followTimer);
  followTimer = setTimeout(() => {
    if (!shown()) return;
    if ($("panel-translation").matches(":hover") || $("ft-list").contains(document.activeElement)) return;
    const info = app.currentPage(), v = $("viewer").getBoundingClientRect();
    if (!info) return;
    const y = (v.top + v.height / 4 - info.el.getBoundingClientRect().top) / info.scale;
    let best = -1, least = Infinity;
    ft.boxes.forEach((bs, i) => bs.forEach(({ page, rect }) => {
      const d = page !== info.num ? Infinity : Math.max(rect[1] - y, y - rect[3], 0);
      if (d < least) [best, least] = [i, d];
    }));
    if (best >= 0) reveal(best, 0.2);
  }, 80);
}

/** 这一页上要标出的段落。 */
export function marks(num) {
  if (!app || !(shown() || notesOn()) || ft.active < 0) return [];
  const own = (ft.boxes[ft.active] || []).filter((b) => b.page === num).map((b) => b.rect);
  const one = own.length && ft.sent >= 0 && app.sentenceRects(num, own, sentsOf(ft.paras[ft.active])[ft.sent]);
  return one ? one.map((rect) => ({ rect, one: true })) : own.map((rect) => ({ rect }));
}

/** 换了 PDF（重新编译、切换修订稿）：正在看或正在译时重读段落，译过的照旧。 */
export function docChanged() {
  if (app && (shown() || notesOn() || ft.run)) load();
}

export function opened() {
  if (ft.key !== app.ui.pagesKey) load();
  else { render(); follow(); }
}

export function reset() {
  stop();
  Object.assign(ft, { key: null, paras: [], boxes: [], picks: null, error: "", active: -1, sent: -1, loading: null });
  ft.texts.clear();
  ft.errors.clear();
  if (app) render();
}

/** 换了译成的语言等设置：重新查一遍哪些译过。 */
export function settingsChanged() {
  if (ft.run) return;
  Object.assign(ft, { key: null, picks: null, error: "" });
  ft.texts.clear();
  if (shown() || notesOn()) load();
}

export function init(deps) {
  app = deps;
  for (const [id, on] of [["ft-only", false], ["ft-both", true]]) $(id).addEventListener("click", () => { store.set("trOrig", on); render(); });
  $("ft-all").addEventListener("click", () => translateAll().catch(fail));
  $("ft-stop").addEventListener("click", stop);
  $("ft-set").addEventListener("click", () => app.setup());
  $("ft-list").addEventListener("click", (ev) => {
    const li = ev.target.closest(".ft-p");
    if (!li || ev.target.closest(".ft-act, .ft-here, .ft-from button") || String(getSelection()).trim()) return; // 选中文字复制时不跳
    const i = Number(li.dataset.i), s = ev.target.closest(".ft-s"), k = s ? Number(s.dataset.s) : -1;
    if (i === ft.active && !s) return;
    pick(i, i === ft.active && k === ft.sent ? -1 : k, true); // 再点一次同一句：回到整段
  });
  $("ft-list").addEventListener("keydown", (ev) => {
    const li = ev.target.closest(".ft-p"), i = Number(li?.dataset.i);
    if (li !== ev.target) return;
    const step = { ArrowRight: 1, ArrowLeft: -1 }[ev.key];
    if (ev.key === "Enter") pick(i, -1, true);
    else if (step && i === ft.active) { ev.preventDefault(); pick(i, Math.min(sentsOf(ft.paras[i]).length - 1, Math.max(-1, ft.sent + step)), false); }
  });
  $("viewer").addEventListener("scroll", follow, { passive: true });
}

/** 在 PDF 上点了某一处，text 是那里的一句：译文跟到那一段、那一句。返回是否找到。 */
export function clicked(num, [x, y], text) {
  const i = ft.boxes.findIndex((bs) => bs.some(({ page, rect: r }) => page === num && x >= r[0] - 2 && x <= r[2] + 2 && y >= r[1] - 1 && y <= r[3] + 1));
  if (i < 0) return false;
  const same = ft.paras.flatMap((p, k) => (p.of === ft.paras[i].of ? [k] : [])); // 特别长的一段分成了几份，看这一句在哪一份
  const at = same.length > 1 && text ? same.find((k) => sentsOf(ft.paras[k]).includes(text)) ?? [i, ...same].find((k) => closest(sentsOf(ft.paras[k]), text) >= 0) ?? i : i;
  let k = text ? closest(sentsOf(ft.paras[at]), text) : -1;
  if (!shown()) {
    if (textOf(ft.paras[at])) k = -1; // 便签是整段的
    if (at === ft.active && k === ft.sent) { clear(); return true; } // 再点一次：收起
  }
  pick(at, k, false);
  if (shown()) reveal(at, 0.25);
  return true;
}
