// 界面通用函数：请求、建元素、确认框、提示条、时间。
const meta = (doc, name) => doc.querySelector(`meta[name="prooftex-${name}"]`)?.content;
export let TOKEN = meta(document, "token");

// 服务重新启动后令牌会变：换上新的接着用，正在写的内容不丢。界面文件也变了时返回 false，需要刷新页面。
async function renew() {
  try {
    const doc = new DOMParser().parseFromString(await (await fetch("/", { cache: "no-store" })).text(), "text/html");
    if (!meta(doc, "token") || meta(doc, "ui") !== meta(document, "ui")) return false;
    TOKEN = meta(doc, "token");
    return true;
  } catch { return false; }
}
/** 页面上是哪份稿件：写入时一并发出，另一个窗口切换了稿件时服务会拒绝。 */
let paper = null;
export const setPaper = (root) => { paper = root; };
export const $ = (id) => document.getElementById(id);
export const px = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, `${v}px`]));

export async function api(path, body) {
  const opts = { headers: { "X-ProofTeX-Token": TOKEN, ...(paper && body !== undefined ? { "X-ProofTeX-Paper": encodeURIComponent(paper) } : {}) } };
  if (body !== undefined) {
    opts.method = "POST";
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  return request(path, opts);
}

export async function request(path, opts, retried = false) {
  let res;
  try {
    res = await fetch(path, opts);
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
      throw Object.assign(new Error("ProofTeX 更新后还没有重新启动。请重新运行启动脚本，再刷新页面。"), { code: "outdated" });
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

export function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg"), use = document.createElementNS(ns, "use");
  svg.classList.add("i");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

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

let toastTimer = null;
/** 提示条上“撤销”做什么；为空时撤销上一次源码改动。 */
export const undoing = { run: null };
export function toast(msg, { undo = false, bad = false } = {}) {
  $("toast-text").textContent = msg;
  $("toast-undo").hidden = !undo;
  undoing.run = typeof undo === "function" ? undo : null;
  $("toast").className = bad ? "bad" : "";
  $("toast").hidden = false;
  const t = $("toast").getBoundingClientRect(); // 不盖住页边便签和正在写的内容
  const busy = [...document.querySelectorAll(".balloon, .popover:not([hidden])")].some((n) => {
    const r = n.getBoundingClientRect();
    return r.width && r.left < t.right && r.right > t.left && r.top < t.bottom && r.bottom > t.top;
  });
  $("toast").classList.toggle("left", busy);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, undo || bad ? 12000 : 4000);
}
export const fail = (e) => toast(e.message, { bad: true });
export const hideToast = () => { $("toast").hidden = true; };

/** 只在本浏览器保存的偏好。 */
export const store = {
  get(k, d = null) { try { return JSON.parse(localStorage.getItem(`prooftex.${k}`)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`prooftex.${k}`, JSON.stringify(v)); } catch { /* 隐私模式等：不保存 */ } },
};
