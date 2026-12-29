// 在整篇论文中查找。浏览器自带的查找只能看到已渲染的页面，所以自己建立全文索引。
import { $ } from "/static/util.js";
import { allMatches, squash } from "/static/text.js";

const find = { doc: null, index: null, hits: [], cur: -1, want: "", seq: 0 };

async function buildIndex(doc) {
  if (find.doc === doc) return find.index;
  const index = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const { items } = await (await doc.getPage(n)).getTextContent();
    index.push(squash(items.map((x) => x.str || ""), true).text);
  }
  Object.assign(find, { doc, index });
  return index;
}

export async function search(doc, value, fromPage) {
  const seq = ++find.seq;
  const index = await buildIndex(doc);
  if (seq !== find.seq) return;
  find.want = squash([value], true).text;
  find.hits = index.flatMap((t, i) => allMatches(t, find.want).map((_, nth) => ({ page: i + 1, nth })));
  find.cur = find.hits.findIndex((h) => h.page >= fromPage);
  if (find.cur < 0 && find.hits.length) find.cur = 0;
}

export const current = () => find.hits[find.cur] || null;
export function step(dir) {
  if (find.hits.length) find.cur = (find.cur + dir + find.hits.length) % find.hits.length;
}

/** 标出已渲染页面中的匹配；返回当前这一处的 Range（所在页未渲染时为 null）。 */
export function paint(pages) {
  $("find-count").textContent = !find.want ? "" : find.hits.length ? `${find.cur + 1} / ${find.hits.length}` : "没有找到";
  if (!globalThis.CSS?.highlights) return null;
  const all = [], now = current();
  let here = null;
  if (find.want) {
    for (const p of pages) {
      if (!p.textReady) continue;
      const nodes = [...p.el.querySelectorAll(".textLayer span")].map((s) => s.firstChild).filter((n) => n?.nodeType === 3);
      const { text, map } = squash(nodes.map((n) => n.data), true);
      allMatches(text, find.want).forEach((k, nth) => {
        const r = document.createRange(), a = map[k], z = map[k + find.want.length - 1];
        r.setStart(nodes[a[0]], a[1]);
        r.setEnd(nodes[z[0]], z[1] + 1);
        if (now && now.page === p.num && now.nth === nth) here = r;
        else all.push(r);
      });
    }
  }
  CSS.highlights.set("find", new Highlight(...all));
  CSS.highlights.set("find-now", new Highlight(...(here ? [here] : [])));
  return here;
}

export function clear() {
  find.want = "";
  find.hits = [];
  find.cur = -1;
  find.seq++;
  paint([]);
}
