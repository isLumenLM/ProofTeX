// 界面通用函数：请求、建元素、确认框、提示条、时间。
const meta = (doc, name) => doc.querySelector(`meta[name="prooftex-${name}"]`)?.content;
export let TOKEN = meta(document, "token");
/** 界面更新了，后台还是旧程序在跑（旧程序不认识这个标记，会原样留着）：提醒重新启动。 */
export const showStale = (doc = document) => { document.getElementById("stale").hidden = !meta(doc, "stale"); };

// 服务重新启动后令牌会变：换上新的接着用，正在写的内容不丢。界面文件也变了时返回 false，需要刷新页面。
async function renew() {
  try {
    const doc = new DOMParser().parseFromString(await (await fetch("/", { cache: "no-store" })).text(), "text/html");
    if (!meta(doc, "token") || meta(doc, "ui") !== meta(document, "ui")) return false;
    TOKEN = meta(doc, "token");
    showStale(doc);
    return true;
  } catch { return false; }
}
/** 页面上是哪份稿件：写入时一并发出，另一个窗口切换了稿件时服务会拒绝。 */
let paper = null;
export const setPaper = (root) => { paper = root; };
export const $ = (id) => document.getElementById(id);
export const px = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, `${v}px`]));

export async function api(path, body) {
  const opts = { headers: { "X-ProofTeX-Token": TOKEN, ...(paper && !path.startsWith("/api/state") ? { "X-ProofTeX-Paper": encodeURIComponent(paper) } : {}) } };
  if (body !== undefined) {
    opts.method = "POST";
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  return request(path, opts);
}

let early = window.early; // 页面一打开就去要的状态，见 boot.js
export async function request(path, opts, retried = false) {
  let res;
  try {
    if (path === "/api/state") { res = await early; early = null; }
    res ||= await fetch(path, opts);
  } catch {
    throw Object.assign(new Error("连接不上本机的 ProofTeX 服务"), { code: "offline" });
  }
  if (res.status === 401 && !retried && (await renew())) {
    // 写入不自动重发：重启后打开的可能是另一份稿件
    if (opts.method === "POST") throw Object.assign(new Error("ProofTeX 服务刚重新启动过，请再点一次"), { code: "restarted" });
    return request(path, { ...opts, headers: { ...opts.headers, "X-ProofTeX-Token": TOKEN } }, true);
  }
  if (/^application\/(pdf|octet-stream)/.test(res.headers.get("Content-Type") || "")) return res.arrayBuffer();
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    // 页面每次都读最新的文件，后台要重新启动才会更新：接口不存在就是更新后还没有重新启动
    if (res.status === 404 && data.error?.code === "not_found" && data.error.message === "不存在") {
      throw Object.assign(new Error("ProofTeX 更新后还没有重新启动。再运行一次启动脚本就好。"), { code: "outdated" });
    }
    throw Object.assign(new Error(data.error?.message || "请求失败"),
      { code: res.status === 401 ? "expired" : data.error?.code, details: data.error || {} });
  }
  return data;
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

const uids = new WeakMap();
let lastUid = 0;
/** 同一个对象总是同一个编号。 */
export const uid = (x) => { if (!uids.has(x)) uids.set(x, ++lastUid); return uids.get(x); };

/** 把列表换成新的样子：没变的卡片原样留着，只换变了的，选中的文字、正在写的字和滚动的位置都不受影响。
 *  cards：[{ sig, make }]，sig 写明这张卡片里会变的一切，make 画出它。 */
export function fill(list, cards) {
  const had = new Map([...list.children].map((n) => [n.sig, n]));
  const next = cards.map(({ sig, make }) => had.get(sig) || Object.assign(make(), { sig })), stay = new Set(next);
  for (const n of [...list.children]) if (!stay.has(n)) n.remove();
  next.forEach((n, i) => { if (list.children[i] !== n) list.insertBefore(n, list.children[i] || null); });
}

export const calm = matchMedia("(prefers-reduced-motion: reduce)"); // 系统里关掉了动画

const leaving = new Map(); // 正要重画的列表 → 各条原来的位置
/** 列表要重画了：记下各条在哪，下一帧从那里滑到新的位置。一条展开、另一条收起，看得出谁去了哪里。 */
export function slide(list) {
  if (calm.matches || leaving.has(list) || !list.checkVisibility()) return;
  const key = (n) => n.dataset.id ?? n.dataset.i ?? n, top = (n) => n.getBoundingClientRect().top;
  leaving.set(list, new Map([...list.children].map((n) => [key(n), top(n)])));
  requestAnimationFrame(() => {
    const was = leaving.get(list), { top: from, bottom: to } = list.getBoundingClientRect();
    leaving.delete(list);
    if (!list.checkVisibility()) return;
    const rows = [...list.children];
    for (const n of rows) for (const a of n.getAnimations()) if (a.id === "slide") a.cancel();
    for (const [n, y, h] of rows.map((n) => [n, top(n), n.offsetHeight])) {
      const d = was.get(key(n)) - y;
      if (!(Math.abs(d) > 1 && Math.abs(d) < 600) || Math.max(y, y + d) + h < from || Math.min(y, y + d) > to) continue;
      n.animate({ transform: [`translateY(${d}px)`, "none"] }, { duration: 200, easing: "cubic-bezier(.2, .75, .25, 1)", id: "slide" });
    }
  });
}

/** 列表里的这一条整条露出来；已经看得见就不动。 */
export function expose(li) {
  if (!li?.checkVisibility()) return;
  const r = li.getBoundingClientRect(), box = li.parentElement.getBoundingClientRect(), over = li.parentElement.querySelector(".sec-head")?.offsetHeight || 0; // 停在顶上的章节标题会盖住一截
  if ((r.top < box.top + over - 1 || r.bottom > box.bottom + 1) && (r.height < box.height - over || r.top > box.top)) li.scrollIntoView({ block: "nearest" });
}

/** 等它的动画放完再拿掉；所在的地方没有显示、关了动画时，马上拿掉。 */
export const vanish = (node) => Promise.allSettled(node.getAnimations().map((a) => a.finished)).then(() => node.remove());

function glyph(cls, id) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg"), use = document.createElementNS(ns, "use");
  svg.classList.add(cls);
  use.setAttribute("href", `#${id}`);
  svg.append(use);
  return svg;
}
export const icon = (name) => glyph("i", `i-${name}`);
/** 实心的标记：标志，和定稿、校完时的对勾。 */
export const emblem = (name) => glyph("emblem", `em-${name}`);

export function fmtTime(t) {
  if (!t) return "";
  const d = new Date(t * 1000), now = new Date();
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 864e5);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (days === 0) return `今天 ${hm}`;
  if (days === 1) return `昨天 ${hm}`;
  return `${d.getFullYear() === now.getFullYear() ? "" : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

export const fmtSeconds = (s) => (s < 60 ? `${Math.max(0, Math.round(s))} 秒` : `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`);

/** 应用内确认框，返回是否确认。 */
export function ask(title, body, ok, danger = false) {
  const d = $("ask");
  $("ask-title").textContent = title;
  $("ask-body").textContent = body;
  $("ask-yes").textContent = ok;
  $("ask-yes").classList.toggle("danger", danger);
  d.returnValue = "no";
  d.showModal();
  (danger ? $("ask-no") : $("ask-yes")).focus();
  return new Promise((r) => d.addEventListener("close", () => r(d.returnValue === "yes"), { once: true }));
}

let toastTimer = null, toastLasts = 0;
/** run：提示条上“撤销”做什么。past：做过的事，Ctrl+Z 从最近的一步步往回撤，提示条收了也行。next：等“撤销”用完再说的话。 */
export const undoing = { run: null, next: null, past: [] };
/** 撤销最近的一步。 */
export const undoLast = () => undoing.past.pop()?.run();
/** undo：怎么撤销。brief：只在提示条还在时能撤，不记进做过的事；source：改的是源码。
 *  more：刚撤销完，还有更早的就让人接着撤。go：“去看”做什么，这类消息不急，不能把还没用的“撤销”顶掉。 */
export function toast(msg, { undo = null, brief = false, source = false, more = false, bad = false, go = null } = {}) {
  if (go && !$("toast").hidden && !$("toast-undo").hidden) { undoing.next = [msg, { go }]; return; }
  $("toast-text").replaceChildren(...[msg].flat());
  if (undo && !brief) undoing.past = [...undoing.past, { run: undo, source, at: Date.now() }].slice(-50);
  if (more && undoing.past.length) undo = undoLast;
  $("toast-undo").hidden = !undo;
  $("toast-undo").textContent = more ? "再撤一步" : "撤销";
  $("toast-go").hidden = !go;
  $("toast-go").onclick = go;
  undoing.run = undo && !brief ? undoLast : undo;
  $("toast").className = bad ? "bad" : "";
  $("toast").hidden = false;
  const t = $("toast").getBoundingClientRect(); // 不盖住页边便签和正在写的内容
  const busy = [...document.querySelectorAll(".balloon, .popover:not([hidden])")].some((n) => {
    const r = n.getBoundingClientRect();
    return r.width && r.left < t.right && r.right > t.left && r.top < t.bottom && r.bottom > t.top;
  });
  $("toast").classList.toggle("left", busy);
  toastLasts = undo || bad ? 12000 : go ? 8000 : 4000;
  countDown(toastLasts);
}
const countDown = (ms) => { clearTimeout(toastTimer); toastTimer = setTimeout(hideToast, ms); };
$("toast").addEventListener("pointerenter", () => clearTimeout(toastTimer)); // 正要去点“撤销”，不能刚好这时消失
$("toast").addEventListener("pointerleave", () => countDown(Math.min(toastLasts, 4000)));
export const fail = (e) => toast(e.message, { bad: true });
export const hideToast = () => {
  $("toast").hidden = true;
  const next = undoing.next;
  undoing.next = null;
  if (next) toast(...next);
};

/** 只在本浏览器保存的偏好。 */
export const store = {
  get(k, d = null) { try { return JSON.parse(localStorage.getItem(`prooftex.${k}`)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`prooftex.${k}`, JSON.stringify(v)); } catch { /* 隐私模式等：不保存 */ } },
};
