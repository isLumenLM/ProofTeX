// 在整篇论文中查找。浏览器自带的查找只能看到已渲染的页面，所以自己建立全文索引。
import { $ } from "/static/util.js";
import { acrossPages, places, searchable } from "/static/text.js";

const find = { doc: null, index: null, hits: [], cur: -1, want: "", seq: 0 };

async function buildIndex(doc) {
  if (find.doc === doc) return find.index;
  const index = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n), { items } = await page.getTextContent(), texts = items.filter((x) => typeof x.str === "string");
    const high = page.getViewport({ scale: 1 });
    index.push({ ...searchable(texts.map((x) => x.str), texts.map((x) => x.hasEOL)), y: (i) => high.convertToViewportPoint(texts[i].transform[4], texts[i].transform[5])[1] - (texts[i].height || 8) });
  }
  Object.assign(find, { doc, index });
  return index;
}

/** view：眼前看到的一段 [从哪, 到哪]，各为 { page, y }；眼前有的先停在眼前。edits：这一页上改动的前后文字，见 places。 */
export async function search(doc, value, [from, to], edits = () => []) {
  const seq = ++find.seq;
  const index = await buildIndex(doc);
  if (seq !== find.seq) return;
  const after = (h, p) => h.page - p.page || h.y - p.y;
  find.want = searchable([value]).text;
  find.hits = index.flatMap((t, i) => {
    const split = index[i + 1] && acrossPages(t, index[i + 1], value), all = places(t, value, edits(i + 1)).map((spans) => ({ spans }));
    if (split) all.push({ spans: [split[0]], over: [split[1]] }); // over：落在下一页上的后半句
    return all.map((h) => ({ ...h, page: i + 1, y: t.y(t.map[h.spans[0][0]][0]) }));
  });
  find.cur = find.hits.findIndex((h) => after(h, from) >= 0 && after(h, to) <= 0);
  if (find.cur < 0) find.cur = find.hits.findIndex((h) => after(h, from) >= 0);
  if (find.cur < 0 && find.hits.length) find.cur = 0;
}

export const current = () => find.hits[find.cur] || null;
export const hits = () => find.hits;
export function step(dir) {
  if (find.hits.length) find.cur = (find.cur + dir + find.hits.length) % find.hits.length;
}
export const pick = (hit) => { find.cur = find.hits.indexOf(hit); };

/** 标出已渲染页面中的匹配；返回当前这一处的 Range（所在页未渲染时为 null）。 */
export function paint(pages) {
  $("find-count").textContent = !find.want ? "" : find.hits.length ? `${find.cur + 1} / ${find.hits.length}` : "没有找到";
  $("pages").classList.toggle("seeking", find.hits.length > 0);
  if (!globalThis.CSS?.highlights) return null;
  const all = [], here = [], now = current();
  let first = null;
  for (const p of find.want ? pages : []) {
    const own = p.textReady ? find.hits.filter((h) => h.page === p.num || (h.over && h.page === p.num - 1)) : [];
    if (!own.length) continue;
    const nodes = [...p.el.querySelectorAll(".textLayer span")].map((s) => s.firstChild).filter((n) => n?.nodeType === 3);
    const { map } = searchable(nodes.map((n) => n.data));
    for (const h of own) {
      for (const [k, end] of h.page === p.num ? h.spans : h.over) {
        const r = document.createRange(), a = map[k], z = map[end - 1];
        if (!a || !z) continue;
        r.setStart(nodes[a[0]], a[1]);
        r.setEnd(nodes[z[0]], z[2]);
        (h === now ? here : all).push(r);
        if (h === now && h.page === p.num) first ||= r;
      }
    }
  }
  CSS.highlights.set("find", new Highlight(...all));
  CSS.highlights.set("find-now", new Highlight(...here));
  return first;
}

export function clear() {
  find.want = "";
  find.hits = [];
  find.cur = -1;
  find.seq++;
  paint([]);
}
