// 纯函数：把 PDF 文本层的碎片排成行，再从某一行出发取完整的句子。不依赖 DOM，可在 Node 中测试。
import { allMatches, squash } from "./text.js";

const mid = (r) => (r.y0 + r.y1) / 2;
const overlap = (a, b) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);

/** 离某一点最近的文字片段：先看是不是同一行，再看左右远近。点在行间、页边、两段文字之间的缝里时用。 */
export function nearestBox(boxes, x, y) {
  let best = -1, least = Infinity;
  boxes.forEach((b, i) => {
    if (!b.text.trim()) return;
    const dx = Math.max(b.x0 - x, 0, x - b.x1), dy = Math.max(b.y0 - y, 0, y - b.y1);
    const d = dx + 20 * dy + Math.abs(mid(b) - y) / 100; // 上下差一点就算换行，左右差得远也还是同一行
    if (d < least) [best, least] = [i, d];
  });
  return best;
}

/** 去掉审稿用的行号：同一竖列上至少 8 个、从上到下等差递增的数字。 */
function withoutLineNumbers(all) {
  const cols = new Map(), drop = new Set();
  for (const r of all) {
    if (!/^\d{1,4}$/.test(r.text.trim())) continue;
    const k = Math.round(r.x1 / 3);
    cols.set(k, [...(cols.get(k) || []), r]);
  }
  for (const c of cols.values()) {
    if (c.length < 8) continue;
    c.sort((a, b) => a.y0 - b.y0);
    const step = c[1].text - c[0].text, ok = c.filter((r, k) => k && r.text - c[k - 1].text === step).length;
    if (!(step > 0) || ok < (c.length - 1) * 0.8) continue;
    c.forEach((r) => drop.add(r.i));
    const at = c[0], pitch = (c.at(-1).y0 - at.y0) / (c.at(-1).text - at.text); // “1”比别的数字窄，右边缘差一点：按数值推算该在这一列的，也算
    for (const r of all) if (/^\d{1,4}$/.test(r.text.trim()) && Math.abs(r.x1 - at.x1) < 4 && Math.abs(r.y0 - at.y0 - (r.text - at.text) * pitch) < pitch * 1.5) drop.add(r.i);
  }
  return drop.size ? all.filter((r) => !drop.has(r.i)) : all;
}

/** 页面正中是否有一条栏缝：左右都有字的各行，中间大多隔着明显的空白。（一行被拆成许多小段的单栏文字不算。） */
function gutter(all, c) {
  const left = all.filter((r) => (r.x0 + r.x1) / 2 < c), right = all.filter((r) => (r.x0 + r.x1) / 2 >= c);
  let wide = 0, n = 0;
  for (const a of left) {
    const same = (r) => overlap(a, r) > Math.min(a.y1 - a.y0, r.y1 - r.y0) * 0.5;
    const next = right.filter(same);
    if (!next.length || left.some((r) => r.x0 > a.x0 && same(r))) continue;
    n++;
    if (Math.min(...next.map((r) => r.x0)) - a.x1 > a.h * 0.8) wide++;
  }
  return wide >= n * 0.6;
}

/** 双栏稿的末页，右栏常常只有几行，按字数看像单栏：左边各行大多齐着栏缝收尾，右边的字都从栏缝另一侧起，几乎没有跨过去的。 */
function shortRight(all, c, pageWidth) {
  const left = [], starts = all.filter((r) => r.x0 >= c - 2 && r.text.trim().length > 3).map((r) => r.x0);
  let over = 0;
  for (const r of [...all].sort((a, b) => mid(a) - mid(b))) {
    if (r.x0 >= c - 2) continue;
    if (r.x1 > c + 2) { over += r.text.length; continue; }
    const row = left.at(-1);
    if (row && overlap(row, r) > Math.min(row.h, r.h) * 0.5) row.x1 = Math.max(row.x1, r.x1);
    else left.push({ ...r });
  }
  if (!starts.length || left.length < 8 || over > all.reduce((s, r) => s + r.text.length, 0) * 0.05) return false;
  const edge = left.map((r) => r.x1).sort((a, b) => a - b)[Math.floor(left.length * 0.6)], gap = Math.min(...starts) - edge;
  const full = left.filter((r) => Math.abs(r.x1 - edge) < 1.5 && r.x1 - r.x0 > pageWidth * 0.25); // 排满一栏的行；表格里的数字列没有这么宽
  return full.length >= left.length * 0.5 && c - edge < pageWidth * 0.05 && gap > 6 && gap < pageWidth * 0.08;
}

/** 单栏的页面上有一张大表：数字列会让它看起来像双栏。这时左右都有字的行多半分成很多小段，而连成一长段的文字大多跨过页面正中。 */
function spansCentre(all, c, pageWidth) {
  const runs = [];
  for (const r of [...all].sort((a, b) => a.x0 - b.x0)) {
    const l = runs.find((q) => r.x0 - q.x1 < Math.max(q.h, r.h) * 0.8 && r.x0 - q.x1 > -r.h && overlap(q, r) > Math.min(q.h, r.h) * 0.5);
    if (l) l.x1 = Math.max(l.x1, r.x1);
    else runs.push({ ...r });
  }
  const rows = [];
  for (const r of runs) {
    const row = rows.find((q) => overlap(q[0], r) > Math.min(q[0].h, r.h) * 0.5);
    if (row) row.push(r);
    else rows.push([r]);
  }
  const both = rows.filter((q) => q.some((r) => r.x1 < c) && q.some((r) => r.x0 > c));
  if (both.filter((q) => q.length >= 5).length < both.length * 0.5) return false;
  let over = 0, sum = 0;
  for (const r of runs) {
    const w = r.x1 - r.x0;
    if (w < pageWidth * 0.3) continue;
    sum += w;
    if (r.x0 < c - 12 && r.x1 > c + 12) over += w;
  }
  return over > sum * 0.6;
}

const HANGING = /^[\s√∑∏∐∫∬∭∮⋂⋃⋁⋀⨁⨂⨀⨄⨆(){}[\]|∥⌊⌋⌈⌉⟨⟩]+$/; // TeX 数学扩展字体里的大符号

/** items：[{ x0, y0, x1, y1, text }]（PDF 坐标）。返回按阅读次序排列的行：{ x0, y0, x1, y1, h, col, left, parts, text, map }，
 *  parts 为各片段在 items 中的下标，map[i] 为 text 第 i 个字符的来源 [下标, 偏移]（补上的空格为 null）。 */
export function groupLines(items, pageWidth) {
  const all = withoutLineNumbers(items.map((r, i) => ({ ...r, i, h: r.y1 - r.y0 })).filter((r) => r.text.trim() && r.x1 > r.x0));
  if (!all.length) return [];
  const weight = new Map();
  for (const r of all) weight.set(Math.round(r.h), (weight.get(Math.round(r.h)) || 0) + r.text.length);
  const body = [...weight].sort((a, b) => b[1] - a[1])[0][0];
  // 双栏：两侧都有不少文字，跨过页面正中的很少
  const c = pageWidth / 2, sum = (f) => all.filter(f).reduce((s, r) => s + r.text.length, 0), total = sum(() => true);
  const two = sum((r) => r.x0 >= c - 2) <= total * 0.15 ? shortRight(all, c, pageWidth)
    : gutter(all, c) && sum((r) => r.x1 <= c + 2) > total * 0.15 && sum((r) => r.x0 < c - 12 && r.x1 > c + 12) < total * 0.3 && !spansCentre(all, c, pageWidth);
  const side = (r) => (!two ? 0 : r.x1 <= c + 4 ? 1 : r.x0 >= c - 4 ? 2 : 0);
  const lines = [];
  // 先用正常大小的字搭出各行；根号、求和号，以及上下标、标点等小碎片再归进去
  const small = (r) => r.h < body * 0.82 && r.text.trim().length <= 8, big = (r) => !small(r) && HANGING.test(r.text);
  for (const r of [...all.filter((x) => !small(x) && !big(x)).sort((a, b) => mid(a) - mid(b)), ...all.filter(big), ...all.filter(small)]) {
    const s = side(r);
    let best = null;
    for (const l of lines) {
      let o = overlap(l, r) / Math.min(l.h, r.h);
      if (big(r)) o = Math.max(o, overlap(l, { y0: r.y0 + r.h * 0.8, y1: r.y1 + r.h * 0.8 }) / Math.min(l.h, r.h)); // 字形挂在基线下面，文字框却在上面
      const gap = Math.max(l.x0, r.x0) - Math.min(l.x1, r.x1);
      if (o > 0.5 && (!two || l.col === s || (gap < 6 && (!l.col || !s))) && gap < pageWidth / 3 && (!best || o > best.o)) best = { l, o };
    }
    if (best) {
      const { l } = best;
      l.items.push(r);
      l.x0 = Math.min(l.x0, r.x0);
      l.x1 = Math.max(l.x1, r.x1);
      if (!small(r) && l.col !== s) l.col = 0;
      if (r.h > l.h * 1.25 && !small(r)) [l.y0, l.y1, l.h] = [r.y0, r.y1, r.h]; // 先遇到的是上标、小字：行的高度以大字为准
    } else lines.push({ x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1, h: r.h, col: s, items: [r] });
  }
  // 行首和行尾的片段先各自成行、中间的后来才补上：合成一行
  for (let i = 0; i < lines.length; i++) {
    for (let j = lines.length - 1; j > i; j--) {
      const a = lines[i], b = lines[j], gap = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1);
      if (a.col !== b.col || gap > Math.max(a.h, b.h) * 1.5 || gap < -Math.max(a.h, b.h) || overlap(a, b) < Math.min(a.h, b.h) * 0.6) continue;
      const big = b.h > a.h * 1.15 ? b : a;
      Object.assign(a, { items: [...a.items, ...b.items], x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1), y0: big.y0, y1: big.y1, h: big.h });
      lines.splice(j, 1);
    }
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x0 - b.x0);
    l.text = "";
    l.map = [];
    let prev = null;
    for (const r of l.items) {
      if (prev && r.x0 - prev.x1 > l.h * 0.12 && !/\s$/.test(l.text) && !/^\s/.test(r.text)) { l.text += " "; l.map.push(null); }
      for (let k = 0; k < r.text.length; k++) { l.text += r.text[k]; l.map.push([r.i, k]); }
      prev = r;
    }
    l.parts = l.items.map((r) => r.i);
    const n = new Map(); // 行高以占字数最多的字号为准，不受行首的公式、代码影响
    for (const r of l.items) n.set(r.h, (n.get(r.h) || 0) + r.text.length);
    l.h = [...n].sort((a, b) => b[1] - a[1])[0][0];
    const by = new Map(l.items.map((r) => [r.i, r.h < l.h * 0.82 && Math.abs(mid(r) - mid(l)) > l.h * 0.12 ? Math.sign(mid(l) - mid(r)) : 0]));
    if ([...by.values()].some(Boolean)) l.lift = l.map.map((m) => (m ? by.get(m[0]) : 0)); // 每个字是上标（1）、下标（-1）还是都不是
    delete l.items;
  }
  // 阅读次序：通栏的行把页面分段，每一段内先左栏后右栏
  lines.sort((a, b) => mid(a) - mid(b));
  // 通栏一段（如摘要）的末行很短，会被当成左栏：和上一行对齐、右边又没有别的行时，仍算通栏
  if (two) {
    lines.forEach((l, k) => {
      if (l.col !== 1) return;
      const p = lines.slice(0, k).findLast((m) => m.y1 <= l.y0 + l.h * 0.3);
      if (p?.col === 0 && l.y0 - p.y1 < l.h * 0.9 && similar(p, l) && Math.abs(p.x0 - l.x0) < l.h * 0.6 && !lines.some((m) => m.col === 2 && overlap(m, l) > 0)) l.col = 0;
    });
  }
  const out = [];
  let left = [], right = [];
  const flush = () => { out.push(...left, ...right); left = []; right = []; };
  for (const l of lines) {
    if (l.col === 1) left.push(l);
    else if (l.col === 2) right.push(l);
    else { flush(); out.push(l); }
  }
  flush();
  // 每栏正文的左边缘：取最常见的行首位置
  for (const col of [0, 1, 2]) {
    const own = out.filter((l) => l.col === col), n = new Map();
    for (const l of own) n.set(Math.round(l.x0), (n.get(Math.round(l.x0)) || 0) + 1);
    const at = [...n].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
    // 行间空隙的常见值：双倍行距的稿件空隙大，不能当成换段
    const gaps = own.slice(1).map((l, k) => (similar(own[k], l) ? l.y0 - own[k].y1 : -1e3)).filter((g) => g > -5 && g < body * 2.2).sort((a, b) => a - b);
    const usual = gaps[Math.floor(gaps.length / 2)] ?? 0;
    for (const l of own) { l.left = at ?? l.x0; l.usual = usual; l.gap = Math.max(l.h * 0.9, usual + l.h * 0.4); }
  }
  return out;
}

const FOLIO = /^\s*(?:[-–—]\s*)?(?:\d{1,4}|[ivxlc]{1,6})(?:\s*[-–—])?\s*$|^\s*(?:page\s+)?\d{1,4}\s*(?:of|\/)\s*\d{1,4}\s*$|^\s*第\s*\d+\s*页/i;
/** 一页里的页码、页眉、页脚是哪几行。只看最上和最下：带着页码的那一行，或者和别的页（others：各页的行）同一位置上写的一样。
 *  items 是 groupLines 用的那些片段；kind(l) 为真的是公式、图表，不算。拿不准的都当正文。 */
export function headFoot(lines, items, others = [], kind = () => false) {
  const out = new Set(), bare = (l) => l.text.replace(/\d+/g, "").replace(/\s+/g, " ").trim();
  const row = (ls, bottom) => {
    const y = ls.reduce((a, l) => (bottom ? Math.max(a, mid(l)) : Math.min(a, mid(l))), bottom ? -Infinity : Infinity);
    return ls.filter((l) => Math.abs(mid(l) - y) < l.h * 0.6);
  };
  const numbered = (l) => { // “2    A. Author”：页码和文字拼成了一行，中间隔得远
    const p = l.parts.map((i) => items[i]).filter((r) => r.text.trim()), far = (a, b) => b.x0 - a.x1 > l.h * 1.5 && Math.min(a.y1 - a.y0, b.y1 - b.y0) > l.h * 0.75; // 字号差得多的是行号
    return FOLIO.test(l.text) || (p.length > 1 && ((FOLIO.test(p[0].text) && far(p[0], p[1])) || (FOLIO.test(p.at(-1).text) && far(p.at(-2), p.at(-1)))));
  };
  for (const bottom of [false, true]) {
    const same = new Set(others.flatMap((ls) => (ls.length ? row(ls, bottom).map(bare) : [])).filter((t) => t.length > 3));
    for (let n = 0; n < 2; n++) { // 页脚有时是两行
      const rest = lines.filter((l) => !out.has(l)), at = rest.length ? row(rest, bottom) : [];
      if (!at.length || at.some(kind) || !at.some((l) => numbered(l) || same.has(bare(l)))) break;
      at.forEach((l) => out.add(l));
    }
  }
  return [...out];
}

/** 是不是双栏稿：左右两栏各有不少行。lines 可以是好几页的。 */
export const twoColumns = (lines) => [1, 2].every((col) => lines.filter((l) => l.col === col).length > lines.length * 0.25);

const similar = (a, b) => Math.abs(a.h - b.h) <= Math.max(a.h, b.h) * 0.12;
const CLOSED = /[.!?。！？；][”"’'」』）)\]\d]*$/; // 行末已是句末
const LOWER = /^[a-zà-öø-ÿα-ω(,;，。；：、）]/;
const BULLET = /^\s*[•◦▪■∗*–—‣⋄∙·](?=\s|[^\s\d])\s*/;
const NUMBER = /^\s*(?:\[[\w+-]{1,12}\]|\(?(?:\d{1,3}|[a-zA-Z]|[ivx]{1,5})[.)])\s+/;
const item = (l) => BULLET.test(l.text) || NUMBER.test(l.text);
const CJK = /[㐀-鿿，。；：、（）]/;

/** l 右边剩下的空当放得下 n 的第一个词，却换了行：l 是一段的末行（或标题）。 */
function endsShort(l, n, right) {
  const t = n.text.trimStart(), per = (n.x1 - n.x0) / Math.max(1, n.text.length);
  const word = CJK.test(t[0]) ? n.h * 1.6 : (t.split(/\s/)[0].length + 1) * per + n.h * 0.6;
  return right - l.x1 > word;
}

/** 每一行接到哪一行：{ to, over }。to 为 -1 表示段落到此为止；over 为中间隔着的独立公式的各行。
 *  skip(l) 返回 "equation"（独立公式）、其他真值（图、表）或假值。 */
export function linkLines(lines, skip = () => false) {
  const kind = lines.map((l) => skip(l) || "");
  const sideBySide = (a, b) => a && b && a.page === b.page && a.col === b.col;
  return lines.map((l, i) => {
    const end = { to: -1, over: [] };
    if (kind[i] || /^\s*[\divxlc]{1,6}\s*$/.test(l.text)) return end; // 页码
    const open = !CLOSED.test(l.text.trimEnd());
    const p = lines[i - 1], near = sideBySide(p, l) && !kind[i - 1] && similar(p, l) && l.y0 - p.y1 <= l.gap ? p : null;
    // 页眉、页脚：页面最上或最下的一行，和正文隔得远
    const top = !p || p.page !== l.page, foot = !near && sideBySide(p, l) && l.y0 - p.y1 > l.gap * 1.5 && lines[i + 1]?.page !== l.page;
    if (foot) return end;
    const over = [];
    let last = l, far = false, tries = 0;
    for (let j = i + 1; j < lines.length && tries < 12; j++) {
      const n = lines[j];
      if (n.page !== l.page && !lines.some((m) => m.page === n.page && similar(l, m))) return { to: -1, over };
      if (kind[j] === "equation" && sideBySide(last, n)) {
        if (!open || (!over.length && n.y0 - l.y1 > l.h * 2.5)) return end;
        over.push(j);
        last = n;
        continue;
      }
      if (kind[j]) { if (!open) return end; far = true; continue; }
      if (n.page === l.page && n.col !== l.col && !(l.col === 1 && n.col === 2)) return { to: -1, over };
      if (!similar(l, n)) { // 脚注、图注：越过；标题：到此为止
        if (!open || n.h > l.h || over.length) return { to: -1, over };
        far = true;
        tries++;
        continue;
      }
      const lower = LOWER.test(n.text.trimStart()) && !item(n);
      if (over.length && !far && sideBySide(l, n)) { // 公式后面：接着说（小写开头，或公式以逗号结尾）才算同一句
        const comma = /,\s*(\(\d+[a-z]?\))?\s*$/.test(lines[over.at(-1)].text);
        return { to: lower || (comma && n.x0 <= n.left + n.h * 0.6) ? j : -1, over };
      }
      if (far || !sideBySide(l, n)) { // 换栏、换页或隔着图表：找下一处正文
        if (!open) return end;
        const m = lines[j + 1], body = sideBySide(n, m) && similar(n, m) && m.y0 - n.y1 <= n.gap && Math.abs(m.x0 - n.x0) < n.h * 0.6 && !item(n) && n.x1 - n.x0 > n.h * 12;
        if (lower || body) return { to: j, over };
        far = true;
        tries++;
        continue;
      }
      const gap = n.y0 - last.y1, dx = n.x0 - l.x0, tol = l.h * 0.6;
      if (gap > l.gap && open && !lower && lines.slice(j).filter((m) => m.page === l.page).length <= 2) { far = true; continue; } // 页脚
      if (gap > l.gap) return open && lower && !top && gap < l.h * 4 ? { to: j, over } : end;
      if (open && lower) return { to: j, over };
      const dash = open && /^\s*[–—]/.test(n.text) && Math.abs(dx) <= tol && !item(l) && !endsShort(l, n, Math.max(n.x1, near ? near.x1 : 0)); // 破折号恰好排在行首，不是列表
      if ((BULLET.test(n.text) && !dash) || (NUMBER.test(n.text) && (dx < -tol || (item(l) && Math.abs(dx) <= tol)))) return end;
      const right = Math.max(n.x1, near ? near.x1 : 0);
      const short = endsShort(l, n, right);
      if (short && open) return end;
      if (short && dx <= tol && (gap > l.usual + l.h * 0.15 || /^\s*(?:[A-Z]|\d{1,2}(?:\.\d{1,2})*)\.?\s+[A-Z]/.test(n.text))) return end; // 话说完了、行也没排满，下面又空开一些或是带编号的标题：换段
      if (dx > tol) return item(l) || (open && !short) ? { to: j, over } : end; // 列表项、参考文献的悬挂缩进；否则是新段首
      return { to: j, over };
    }
    return { to: -1, over };
  });
}

const ABBR = /(?:^|[\s(\[~])(?:[Ee]\.g|[Ii]\.e|[Cc]f|vs|al|resp|approx|Dr|Prof|Mr|Mrs|Ms|St|eds?|[A-Z])\.$/;
const STARTER = /^(?:The|Then|This|These|Those|That|There|Thus|Therefore|To|We|When|Where|While|With|It|Its|In|If|Is|For|From|Since|So|Such|Hence|Here|However|Moreover|Furthermore|Finally|Note|Let|Our|On|As|At|An|And|By|But|Both|Each|All|Although|Because|Given|Suppose|Assume|Consider)\s/; // “constant L. Then …”：前面的大写字母是符号，不是人名缩写
const LABEL = /(?:^|[\s(\[~])(?:Figs?|Eqs?|Secs?|Sects?|Tabs?|Refs?|Defs?|Thms?|Lem|Prop|Cor|Algs?|Chap|Ch|App|Nos?|vol|pp?)\.$/i; // 后面跟编号时才是缩写
const PART = /(?:^|[\s(\[~])(?:Figs?|Secs?|Sects?|Tabs?|Chap|Ch|App|Algs?)\.$/, ROMAN = /^(?:[IVXLC]+|[A-Z])(?![A-Za-z])/; // Sec. II、App. B

/** 一段文字中各句的结束位置（不含）。句末标点后面的引号、括号和引用编号算在这一句里。 */
export function sentenceEnds(text) {
  const ends = [];
  const re = /[。！？；]["”’』」）)]*|[.!?]+["”’)\]]*(?=\s|$|[㐀-鿿])/g;
  for (let m; (m = re.exec(text));) {
    const end = m.index + m[0].length, rest = text.slice(end).trimStart();
    if (/^\./.test(m[0])) {
      const head = text.slice(Math.max(0, m.index - 12), m.index + 1);
      if ((ABBR.test(head) && !(/[\s(\[~][A-Z]\.$/.test(head) && STARTER.test(rest))) || (LABEL.test(head) && /^[([\d]/.test(rest)) || (PART.test(head) && ROMAN.test(rest))) continue;
      if (/^[a-z,;:]/.test(rest)) continue; // 后面接小写字母：不是句末
    }
    ends.push(end);
  }
  if (ends.at(-1) !== text.trimEnd().length) ends.push(text.trimEnd().length);
  return ends;
}

export const FORMULA = "〔公式〕";

/** 第 i 行所在的一段：各行的下标，按阅读次序。 */
export function runOf(links, i) {
  const back = new Map();
  links.forEach((k, n) => { if (k.to >= 0) back.set(k.to, n); });
  const run = [i];
  while (run.length < 60 && back.has(run[0])) run.unshift(back.get(run[0]));
  while (run.length < 120 && links[run.at(-1)].to >= 0) run.push(links[run.at(-1)].to);
  return run;
}

/** 行末的连字符是单词本来就有的（state-of-the-art），还是排版时断开的。TeX 不在已有连字符的单词里另外断开；其余的看别处有没有连着写。 */
function compound(text, next, lines) {
  const a = /[A-Za-z][A-Za-z-]*-$/.exec(text)[0], b = /^[A-Za-z0-9][A-Za-z0-9-]*/.exec(next)[0];
  if (!/^[a-z]/.test(b)) return /^\d/.test(b) || !lines.some((l) => new RegExp(`(?<![A-Za-z])${a.slice(0, -1)}${b}(?![A-Za-z])`).test(l.text)); // Cauchy-Schwarz、ResNet-50；ProofTeX 这样的词别处会连着写
  if (/[A-Za-z]-./.test(a) || /-[A-Za-z]/.test(b)) return true;
  const whole = new RegExp(`(?<![A-Za-z-])${a}${b}(?![A-Za-z])`, "i");
  return lines.some((l) => l.text.includes("-") && whole.test(l.text));
}

/** 把一段的各行连成文字。src[i] 为第 i 个字符的来源 [行, 偏移]，from 为各行在文字中的起点。 */
function joinLines(lines, run, links) {
  let text = "";
  const from = new Map(), src = [];
  const space = () => { if (text && !/\s$/.test(text)) { text += " "; src.push(null); } };
  for (const n of run) {
    const t = lines[n].text;
    if (/[A-Za-z]-$/.test(text) && /^[A-Za-z0-9]/.test(t)) { if (!compound(text, t, lines)) { text = text.slice(0, -1); src.pop(); } } // 行末断开的单词
    else if (!(/[㐀-鿿，。；：、（）]$/.test(text) && /^[㐀-鿿，。；：、（）]/.test(t))) space();
    from.set(n, text.length);
    const label = n === run[0] && BULLET.exec(t)?.[0].length || 0; // 列表符号不是源码里的文字
    for (let k = label; k < t.length; k++) { text += t[k]; src.push([n, k]); }
    if (links[n].over.length) {
      space();
      for (const ch of FORMULA) { text += ch; src.push([n, -1]); }
    }
  }
  return { text, src, from };
}

const clean = (t) => t.replace(/\s+/g, " ").trim();
export const paragraphAt = (lines, i, links) => clean(joinLines(lines, runOf(links, i), links).text);

const REFS = /^(?:\d+\.?\s*)?(?:references|bibliography|literature cited|works cited|参考文献)\s*$/i;
const CAPTION = /^(?:fig(?:ure|\.)?|table|algorithm|图|表|算法)\s*\d+/i;
const NOTE = /^(?:Notes?|Sources?|Remarks?|注释?|说明|备注|(?:资料|数据)来源)\s*[:：.．]/i; // 表格下面的说明
const wordy = (t) => (t.match(/[A-Za-z]{3,}/g) || []).length >= 1 || (t.match(/[㐀-鿿]/g) || []).length >= 2;

/** 特别长的一段在句子之间分开，免得超出一次能译的长度。 */
function portions(text, max = 3000) {
  if (text.length <= max) return [text];
  const out = [];
  let from = 0, last = 0;
  for (const e of [...sentenceEnds(text), text.length]) {
    if (e - from > max && last > from) { out.push(text.slice(from, last).trim()); from = last; }
    while (e - from > max * 2) { out.push(text.slice(from, from + max).trim()); from += max; } // 没有句号的一大段
    last = e;
  }
  out.push(text.slice(from).trim());
  return out.filter(Boolean);
}

/** 全文各段，按阅读次序：{ page, text, heading, of, boxes: [{ page, rect, foot }] }；of 相同的是同一段分成的几份。
 *  不含独立公式、图表内容（保留图注、表注）、页眉页脚、页码和参考文献。kind(l) 的含义同 linkLines 的 skip。 */
export function paragraphs(lines, kind = () => false, links = linkLines(lines, kind)) {
  const target = new Set(links.map((k) => k.to)), weight = new Map(), seen = new Map(), out = [];
  for (const l of lines) weight.set(Math.round(l.h * 2), (weight.get(Math.round(l.h * 2)) || 0) + l.text.length);
  const body = ([...weight].sort((a, b) => b[1] - a[1])[0]?.[0] || 20) / 2;
  // 页眉页脚：每页最上、最下的一行，去掉数字后在好几页上一样
  const bare = (l) => clean(l.text.replace(/\d+/g, "")), edge = new Set();
  const ends = new Map(); // 每页最上、最下的位置：页脚常分成左右两截，都算
  for (const l of lines) { const e = ends.get(l.page) || [Infinity, -Infinity]; ends.set(l.page, [Math.min(e[0], mid(l)), Math.max(e[1], mid(l))]); }
  lines.forEach((l, i) => { if (ends.get(l.page).some((y) => Math.abs(mid(l) - y) < l.h * 0.6)) edge.add(i); });
  for (const i of edge) { const t = bare(lines[i]); seen.set(t, (seen.get(t) || new Set()).add(lines[i].page)); }
  const running = (i) => edge.has(i) && seen.get(bare(lines[i])).size >= 3;
  const push = (run, text, heading = false) => {
    if (!wordy(text)) return;
    const parts = portions(text);
    if (parts.length === 1) return out.push({ page: lines[run[0]].page, text, heading, of: run[0], boxes: areas(run) });
    // 分成几份时，按字数比例算出每份占哪些行；交界的一行两份都算
    const solid = (t) => t.replace(/\s/g, "").length, sum = run.reduce((n, i) => n + solid(lines[i].text), 0), rate = sum / Math.max(1, solid(text));
    let from = 0;
    for (const t of parts) {
      const to = from + solid(t) * rate;
      let at = 0;
      const own = run.filter((i) => { const a = at; at += solid(lines[i].text); return at > from + 3 && a < to - 3; });
      out.push({ page: lines[own[0]].page, text: t, heading, of: run[0], boxes: areas(own) });
      from = to;
    }
  };
  /** 这些行占的区域，每页每栏一块；foot 是第一行的下缘，引线从这里连出。 */
  const areas = (run) => {
    const boxes = [];
    for (const n of run) {
      const l = lines[n], b = boxes.at(-1);
      if (b?.page === l.page && b.col === l.col && l.y0 - b.rect[3] < l.h * 6 && l.y0 >= b.rect[1] - 2) b.rect = [Math.min(b.rect[0], l.x0), Math.min(b.rect[1], l.y0), Math.max(b.rect[2], l.x1), Math.max(b.rect[3], l.y1)];
      else boxes.push({ page: l.page, col: l.col, foot: l.y1, rect: [l.x0, l.y0, l.x1, l.y1] });
    }
    return boxes.map(({ page, rect, foot }) => ({ page, rect, foot }));
  };
  let refs = false;
  lines.forEach((l, i) => {
    if (running(i)) return;
    const k = kind(l), t = l.text.trim();
    if (k) { // 图表里只要图注、表题和表下的说明
      if (k === "equation" || !(CAPTION.test(t) || NOTE.test(t)) || refs) return;
      const run = [i];
      for (let j = i + 1; j < lines.length; j++) {
        const p = lines[j - 1], n = lines[j];
        if (n.page !== l.page || n.col !== l.col || !kind(n) || !similar(l, n) || n.y0 - p.y1 > l.h * 0.7 || (j > i + 1 && endsShort(p, n, Math.max(...run.map((r) => lines[r].x1))))) break;
        if (run.length === 1 && n.x1 < l.x1 - l.h * 3 && Math.abs((n.x0 + n.x1) / 2 - (l.x0 + l.x1) / 2) > l.h && Math.abs(n.x0 - l.x0) > l.h) break;
        run.push(j);
      }
      return push(run, clean(run.map((n) => lines[n].text).join(" ").replace(/([A-Za-z-]+)- (?=([A-Za-z0-9][A-Za-z0-9-]*))/g, (m, a, b) => (compound(`${a}-`, b, lines) ? `${a}-` : a))));
    }
    if (target.has(i)) return;
    const run = [i];
    while (links[run.at(-1)].to >= 0) run.push(links[run.at(-1)].to);
    const text = clean(joinLines(lines, run, links).text);
    const heading = run.length <= 2 && text.length < 160 && (l.h > body * 1.08 || /^(?:\d+(?:\.\d+)*|[A-Z](?:\.\d+)*)\.?\s+[A-Z]/.test(text) && !CLOSED.test(text));
    if (REFS.test(text)) { refs = true; return push(run, text, true); }
    if (refs) { // 参考文献之后只有出现附录之类的新标题才接着译
      if (!(l.h > body * 1.08 && !/^\[?\d/.test(text)) && !/^(?:appendix|supplementary|附录)/i.test(text)) return;
      refs = false;
    }
    push(run, text, heading);
  });
  return out;
}

/** 一段文字的第 start 到 end 个字符落在哪些行的哪些字上。 */
function spansOf(lines, links, text, src, start, end) {
  const spans = [];
  for (let j = start; j < end; j++) {
    if (!src[j] || /\s/.test(text[j])) continue;
    const [line, c] = src[j], last = spans.at(-1);
    if (c < 0) {
      if (!last?.formula) for (const o of links[line].over) spans.push({ line: o, from: 0, to: lines[o].text.length, formula: true });
    } else if (last?.line === line) last.to = c + 1;
    else spans.push({ line, from: c, to: c + 1 });
  }
  return spans;
}

/** 把一段分成一句一句。 */
export function sentences(text) {
  let from = 0;
  return sentenceEnds(text).map((e) => { const t = text.slice(from, e).trim(); from = e; return t; }).filter(Boolean);
}

const words = (t) => new Set(t.toLowerCase().match(/[a-z]{2,}|\d+|[㐀-鿿]/g) || []);
/** 几句话里和 want 最像的一句的下标；都不像时为 -1。修订稿里夹着删去的字，所以不要求一字不差。 */
export function closest(list, want) {
  const w = words(want);
  let best = -1, top = 0.5;
  list.forEach((t, i) => {
    if (t === want) { best = i; top = 2; return; }
    const v = words(t), n = [...w].filter((x) => v.has(x)).length, s = n / Math.max(1, w.size) - 0.15 * Math.max(0, v.size - w.size) / Math.max(1, v.size);
    if (s > top) [best, top] = [i, s];
  });
  return best;
}

/** 在第 i 行所在的段落里找到某一句，返回它的 spans；找不到时为 null。 */
export function findSentence(lines, i, links, want) {
  const { text, src } = joinLines(lines, runOf(links, i), links), ends = sentenceEnds(text);
  const k = closest(ends.map((e, n) => clean(text.slice(ends[n - 1] || 0, e))), want);
  return k < 0 ? null : spansOf(lines, links, text, src, ends[k - 1] || 0, ends[k]);
}

/** 第 i 行所在的完整句子。给出 k（该行 text 的下标）时只取那个字所在的一句；不给时先取整行，头尾的句子不完整时向前、向后扩到句子的边界，中间隔着的独立公式一并算上。
 *  返回 { text, spans: [{ line, from, to }] }，from、to 为该行 text 中的字符范围；公式各行带 formula: true。 */
export function sentenceAt(lines, i, skip = () => false, links = linkLines(lines, skip), k = null) {
  const run = runOf(links, i), { text, src, from } = joinLines(lines, run, links);
  const bullet = i === run[0] && BULLET.exec(lines[i].text)?.[0].length || 0, size = lines[i].text.trimEnd().length - bullet;
  const at = k === null ? 0 : Math.min(Math.max(k - bullet, 0), size - 1); // 指的是哪个字
  const a = from.get(i) + at, z = k === null ? a + size : a + 1;
  const ends = /^\s*\[[\w+-]{1,12}\]\s/.test(lines[run[0]].text) ? [text.length] : sentenceEnds(text); // 参考文献：整条
  const start = Math.max(0, ...ends.filter((e) => e <= a)), end = ends.find((e) => e >= z) ?? text.length;
  const spans = spansOf(lines, links, text, src, start, end);
  return { text: text.slice(start, end).replace(/\s+/g, " ").trim(), spans };
}

/** 论文里选的一段字，上下标做上记号（见 diff.js 的 scripts）：从 PDF 取出来的字不分高低，10⁻³ 会变成 10−3。
 *  lines 为所在页的各行。对不上，或者几处一样的字高低不同时，照原样。 */
export function raised(text, lines) {
  if (!lines.some((l) => l.lift)) return text;
  const have = squash(lines.map((l) => l.text), true);
  return text.split(FORMULA).map((part) => {
    const want = squash([part], true), at = allMatches(have.text, want.text);
    const all = at.map((k) => have.map.slice(k, k + want.map.length).map(([line, i]) => lines[line].lift?.[i] || 0));
    if (!all.length || !all[0].some(Boolean) || all.some((x) => x.some((v, k) => v !== all[0][k]))) return part;
    const lift = new Map(want.map.map(([, i], k) => [i, all[0][k]]));
    let out = "";
    for (let i = 0; i < part.length; i++) {
      const up = lift.get(i) || 0;
      out = up ? `${out.trimEnd()}${up > 0 ? "\ue010" : "\ue011"}${part[i]}` : out + part[i]; // 上下标前面的空格是补出来的
    }
    return out;
  }).join(FORMULA);
}
