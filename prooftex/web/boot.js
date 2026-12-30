// 最先执行的一小段，不等其余脚本读完：立刻去要稿件的状态；有脚本或样式没能载入时，页面不会一直空着。
(() => {
  let look = "dark"; // 开灯还是关灯要在第一次上色之前定下来，不然会先闪一下
  try { look = JSON.parse(localStorage.getItem("prooftex.look")) || look; } catch { /* 隐私模式 */ }
  const lit = look === "light" || (look === "auto" && matchMedia("(prefers-color-scheme: light)").matches);
  document.documentElement.dataset.theme = lit ? "light" : "dark";
  const token = document.querySelector('meta[name="prooftex-token"]').content, KEY = "prooftex:reloaded";
  window.early = fetch("/api/state", { headers: { "X-ProofTeX-Token": token } }).catch(() => null);
  let failed = false;
  addEventListener("error", (ev) => {
    const t = ev.target;
    if (failed || window.booted || !(t.tagName === "SCRIPT" || t.rel === "stylesheet" || ev.error)) return;
    failed = true;
    if (Date.now() - (Number(sessionStorage.getItem(KEY)) || 0) > 15000) { // 多半是电脑正忙，再来一次就好
      sessionStorage.setItem(KEY, Date.now());
      return void setTimeout(() => location.reload(), 600);
    }
    const say = () => {
      const box = document.getElementById("empty"), add = (tag, text) => box.appendChild(Object.assign(document.createElement(tag), { textContent: text }));
      box.replaceChildren();
      add("strong", "页面没有加载完整");
      add("span", "电脑很忙时会这样，重新加载一般就好；一直不行，请换用新版的 Edge、Chrome 或 Firefox。");
      Object.assign(add("button", "重新加载"), { type: "button", onclick: () => location.reload() });
      box.hidden = false;
    };
    if (document.readyState === "loading") addEventListener("DOMContentLoaded", say); else say();
  }, true);
})();
