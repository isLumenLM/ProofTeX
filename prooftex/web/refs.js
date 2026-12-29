// 纯函数：没用 hyperref 的论文里，[12]、Fig. 3、式 (2) 只是普通的字。从排好的各行里认出它们，再找到各自指的地方。
// 不依赖 DOM，可在 Node 中测试。lines 是 groupLines 给出的一页各行。
import { excerpt } from "./links.js";

/** 每一类的叫法：[西文, 中文]。正文里提到的、图注和定理开头写着的，都按这个认。 */
const WORDS = {
  figure: ["fig(?:ure)?s?", "图"], table: ["tab(?:le)?s?", "表"], algorithm: ["alg(?:o(?:rithm)?)?s?", "算法"], equation: ["eq(?:n|uation)?s?", "公式|方程|式子|式"],
  section: ["(?:sub)*sect?(?:ion)?s?|chap(?:ter)?s?|append(?:ix|ices)", "附录|§§?"], theorem: ["th(?:eore)?ms?", "定理"], lemma: ["lem(?:ma)?s?", "引理"],
  proposition: ["prop(?:osition)?s?", "命题"], corollary: ["cor(?:ollar(?:y|ies))?", "推论"], definition: ["def(?:inition)?s?", "定义"],
  assumption: ["assumptions?", "假设"], remark: ["remarks?", "注"], example: ["examples?", "例"],
};
const KINDS = Object.entries(WORDS).map(([kind, w]) => [kind, new RegExp(`^(?:${w.join("|")})$`, "i")]);
const kindOf = (word) => KINDS.find(([, re]) => re.test(word))[0];
const [LATIN, HAN] = [0, 1].map((k) => Object.values(WORDS).map((w) => w[k]).join("|"));
const WORD = `(?:(?<![\\p{L}\\d])(${LATIN})\\.?|(${HAN}))\\s*`; // 中文前面没有空格

const NUM = String.raw`(?:[A-Z]\.?)?\d+(?:[.-]\d+)*[a-z]?|[IVXL]+(?:-[A-Z]\d*)?|[A-Z](?:\.\d+)*`; // 3、3.2、A.1、3a；IEEE 的 II、III-B；附录的 A
const SAID = new RegExp(`${WORD}(?=[(（]?\\s*[\\dA-Z])`, "giu");
const ONE = new RegExp(`[(（]?\\s*(${NUM})(?:\\s?\\([a-z]\\))?\\s*[)）]?(?![A-Za-z\\d])`, "y");
const MORE = /\s*(?:,\s*(?:and|&)|[,，、&–—~～-]|and|or|to|和|与|及|至|到)\s*/y;
const ELSEWHERE = /^\s*(?:of|in|from)\s+(?:\[|refs?\b|\p{Lu}[\p{L}'’-]+\s+(?:et\s+al|and|\())/iu; // “Fig. 3 of [12]”是别人论文里的图
const CITED = /\[(\s*\d{1,3}(?:\s*[,;–—-]\s*\d{1,3})*)\s*(?:,\s*[A-Za-z§][^[\]]{0,40})?\]/g;
const BARE = /(?:\b(?:in|by|of|from|to|see|using|with|via|into|and|or|than|on|under|solving|combining|satisf(?:y|ies))\s+|[由见将把从对用在与和及按]\s*)\(((?:[A-Z]\.?)?\d{1,3}(?:[.-]\d+)*[a-z]?)\)/gi; // \eqref 只排出 (2)
const NODE = /第\s*((?:[A-Z]\.?)?\d+(?:\.\d+)*|[一二三四五六七八九]?十?[一二三四五六七八九]?(?<=[一二三四五六七八九十]))\s*[节章]/g;
const PAGE = /第\s*(\d{1,3})\s*页|(?<![\p{L}\d])(?:pages?|pp?\.)\s*(\d{1,3})(?![\d\p{L}])/giu;
const NAME = String.raw`\p{Lu}[\p{L}\p{Sk}'’-]+`, YEAR = String.raw`(?:19|20)\d{2}[a-z]?`;
const DATED = new RegExp(`(${NAME})(?:\\s+(?:(?:and|&)\\s+(${NAME})|(et\\s+al\\.?)))?(?:[’']s)?\\s*,?\\s*[(\\[]?\\s*(${YEAR}(?:\\s*,\\s*(?:${YEAR}|[a-z]\\b))*)`, "gu");

const HANZI = "〇一二三四五六七八九";
/** 第十二节 → 12 */
const digits = (s) => { const [a, b] = s.includes("十") ? s.split("十") : ["", s]; return /\d/.test(s) ? s : String((s.includes("十") ? (HANZI.indexOf(a || "一") * 10) : 0) + (b ? HANZI.indexOf(b) : 0)); };
/** 3 → III：IEEE 的章节和表用罗马数字，说的时候常写成 3 */
const roman = (n) => (/^\d+$/.test(n) && n > 0 && n < 40 ? "X".repeat(n / 10) + ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX"][n % 10] : n);

/** 一段文字里提到的编号：[{ kind, num, from, to }]。kind 为 cite（编号制的文献）、by（作者年份制）或 WORDS 里的一类。
 *  cite 带 all：同一个方括号里的全部编号；by 带 who、many：写出来的作者，是不是还有别人。 */
export function mentions(text) {
  const out = [], add = (kind, num, from, to, more) => { if (!out.some((m) => m.from < to && m.to > from)) out.push({ kind, num, from, to, ...more }); };
  for (const m of text.matchAll(SAID)) {
    let from = m.index, at = from + m[0].length;
    if (/\[\s*\d+\s*,\s*$/.test(text.slice(0, from))) continue; // [12, Fig. 3]
    for (;;) { // Figs. 3 and 4、式 (2)–(4)
      ONE.lastIndex = at;
      const n = ONE.exec(text);
      if (!n || ELSEWHERE.test(text.slice(ONE.lastIndex))) break;
      add(kindOf(m[1] || m[2]), n[1], from, n.index + n[0].trimEnd().length);
      MORE.lastIndex = ONE.lastIndex;
      if (!MORE.test(text)) break;
      from = at = MORE.lastIndex;
    }
  }
  for (const m of text.matchAll(NODE)) add("section", digits(m[1]), m.index, m.index + m[0].length);
  for (const m of text.matchAll(CITED)) {
    const all = m[1].match(/\d+/g);
    for (const d of m[1].matchAll(/\d+/g)) add("cite", d[0], m.index + 1 + d.index, m.index + 1 + d.index + d[0].length, { all });
  }
  for (const m of text.matchAll(BARE)) add("equation", m[1], m.index + m[0].lastIndexOf("("), m.index + m[0].length);
  for (const m of text.matchAll(DATED)) {
    const base = m.index + m[0].length - m[4].length, more = { who: [m[1], m[2]].filter(Boolean), many: !!m[3] };
    let year = "";
    [...m[4].matchAll(new RegExp(`${YEAR}|[a-z]\\b`, "g"))].forEach((y, k) => { // Doe et al., 2019, 2021a,b
      year = y[0].length > 1 ? y[0] : year.slice(0, 4) + y[0];
      add("by", year, k ? base + y.index : m.index, base + y.index + y[0].length + (/[([]/.test(m[0]) && /^[)\]]/.test(text.slice(base + y.index + y[0].length)) ? 1 : 0), more); // Doe (2020)
    });
  }
  return out.sort((a, b) => a.from - b.from);
}

/** 批注和回复里提到的：还有“第 3 页”，指 PDF 的第几页。 */
export function spoken(text) {
  const out = mentions(text);
  for (const m of text.matchAll(PAGE)) if (!out.some((q) => q.from < m.index + m[0].length && q.to > m.index)) out.push({ kind: "page", num: m[1] || m[2], from: m.index, to: m.index + m[0].length });
  return out.sort((a, b) => a.from - b.from);
}

/** 一页里提到的编号，跨行的（Smith et al.,⏎2020）也算。spans 是 [{ line, from, to }]，line 为 lines 的下标。 */
export function mentionsOn(lines) {
  const out = [], hit = (s) => out.some((m) => m.spans.some((q) => q.line === s.line && q.from < s.to && q.to > s.from));
  lines.forEach((l, i) => {
    const next = lines[i + 1]?.col === l.col ? lines[i + 1].text : "", size = l.text.trimEnd().length;
    for (const { from, to, ...m } of mentions(next ? `${l.text.trimEnd()} ${next}` : l.text)) {
      const spans = [];
      if (from < size) spans.push({ line: i, from, to: Math.min(to, size) });
      if (to > size + 1) spans.push({ line: i + 1, from: Math.max(0, from - size - 1), to: to - size - 1 });
      if (spans.length && !spans.some(hit)) out.push({ ...m, spans });
    }
  });
  return out;
}

const REFS = /^(?:[\dIVXL]+\.?)?(?:references(?:andnotes)?|bibliography|literaturecited|workscited|参考文献)$/i; // 不计空白：小型大写排的标题，字之间会多出空格
const ENTRY = [/^\s*\[(\d{1,3})\]/, /^\s*(\d{1,3})\.\s/, /^\s*\((\d{1,3})\)\s/];
const LABEL = new RegExp(`^\\s*(?:extended data\\s+)?${WORD}`, "iu");
const TAG = new RegExp(`(?:^|\\s)\\((${NUM})\\)\\s*$`), TAG_LEFT = new RegExp(`^\\s*\\((${NUM})\\)(?:\\s|$)`); // 公式的编号
const FLOATS = ["figure", "table", "algorithm"];

/** 全文里每个编号指的地方。pages：[{ num, lines, objects, size }]；outline：各章节 [{ no, page, x, y }]。
 *  返回 { at, list }：at 是 Map("figure 3" → { page, rect, mark })，mark 为编号自己的位置；list 是没有编号的参考文献，每条另带 text、years。 */
export function targets(pages, outline = []) {
  const at = new Map(), put = (kind, num, page, rect, mark) => { const k = `${kind} ${num}`; if (!at.has(k)) at.set(k, { page, rect, mark }); };
  const all = pages.flatMap((p) => p.lines.map((l) => ({ ...l, p }))), head = all.findLastIndex((l) => REFS.test(l.text.replace(/\s+/g, "")));
  const body = head < 0 ? all : all.slice(0, head), tail = all.slice(head + 1), spot = (l) => [l.x0, l.y0];
  const block = (l, name) => excerpt(l.p.lines, name, spot(l), [], l.p.size); // 从这一行开始的几行
  const whole = (o, l) => excerpt([], o.kind, o.bbox, [{ ...o, bbox: [Math.min(o.bbox[0], l.x0), Math.min(o.bbox[1], l.y0), Math.max(o.bbox[2], l.x1), Math.max(o.bbox[3], l.y1)] }], l.p.size); // 整个图表、公式，连同编号

  // 图注、表题、定理：行首写着自己的编号。“Figure 3 shows …”也会正好排在行首，所以要么在图表里，要么编号后面有标点
  const loose = [];
  for (const l of body) {
    const w = LABEL.exec(l.text);
    if (!w) continue;
    ONE.lastIndex = w[0].length;
    const n = ONE.exec(l.text), kind = kindOf(w[1] || w[2]);
    if (!n || kind === "section" || kind === "equation") continue;
    const off = ({ kind: k, bbox: b }) => Math.max(b[1] - l.y0, l.y1 - b[3], 0) + (k === kind ? 0 : 9), [o] = !FLOATS.includes(kind) ? [] : l.p.objects
      .filter((q) => q.kind !== "equation" && off(q) < 24 && l.x0 < q.bbox[2] && l.x1 > q.bbox[0]).sort((a, b) => off(a) - off(b)); // 图和表排在一起时，取装着这一行的那个
    if (o) put(kind, n[1], l.p.num, whole(o, l), spot(l));
    else if (/^\s*(?:[.:：．|｜(（—–]|$)/.test(l.text.slice(ONE.lastIndex))) loose.push([kind, n[1], l]);
  }
  for (const [kind, num, l] of loose) put(kind, num, l.p.num, block(l, "text"), spot(l));

  // 公式的编号：和认出来的公式同高、同一栏；没认出来的，自己占着一栏的最右边
  const right = new Map(), column = (l) => `${l.p.num} ${l.col}`;
  for (const l of body) right.set(column(l), Math.max(right.get(column(l)) || 0, l.x1));
  for (const l of body) {
    const y = (l.y0 + l.y1) / 2, half = l.p.size[0] / 2;
    const o = l.p.objects.find(({ kind, bbox: b }) => kind === "equation" && y > b[1] - 4 && y < b[3] + 4 && (!l.col || (b[0] + b[2]) / 2 < half === (l.col === 1)));
    const m = TAG.exec(l.text) || (o && TAG_LEFT.exec(l.text));
    if (m && o) put("equation", m[1], l.p.num, whole(o, l), spot(l));
    else if (m && /^\s*\(/.test(l.text) && right.get(column(l)) - l.x1 < 12) put("equation", m[1], l.p.num, excerpt(l.p.lines, "equation", [l.left ?? l.x0, l.y0 - 8], [], l.p.size), spot(l));
  }

  for (const o of outline) { // 目录给的是标题所在的那一行，再找到写着这个编号的字
    const p = pages.find((q) => q.num === o.page), no = (o.no || "").replace(/\s+/g, ""), y = o.y || 0;
    if (!p || !no) continue;
    const l = p.lines.filter((q) => q.y0 > y - 12 && q.y0 < y + 90 && q.text.replace(/\s+/g, "").startsWith(no)).sort((a, b) => Math.abs(a.x0 - (o.x || 0)) + a.y0 - Math.abs(b.x0 - (o.x || 0)) - b.y0)[0];
    put("section", o.no.replace(/^(?:appendix|附录)\s*/i, ""), p.num, excerpt(p.lines, "section", l ? spot(l) : [o.x || 0, y - 3], [], p.size), l ? spot(l) : [o.x || 0, y]);
  }

  // 参考文献：编号依次加一；没有编号的，每条的首行顶着左边，后面几行缩进
  for (const re of head < 0 ? ENTRY.slice(0, 1) : ENTRY) {
    const no = (l) => re.exec(l.text)?.[1], own = [];
    for (let i = head < 0 ? tail.findLastIndex((l) => no(l) === "1") : tail.findIndex((l) => no(l) === "1"); i >= 0 && i < tail.length; i++) if (no(tail[i]) === String(own.length + 1)) own.push(tail[i]);
    if (own.length < 2) continue;
    own.forEach((l, i) => put("cite", String(i + 1), l.p.num, block(l, "cite"), spot(l)));
    return { at, list: [] };
  }
  const edge = new Map(), first = (l) => l.x0 < edge.get(column(l)) + 3, list = [];
  if (head >= 0) for (const l of tail) edge.set(column(l), Math.min(edge.get(column(l)) ?? Infinity, l.x0));
  if (head >= 0) tail.forEach((l, i) => {
    if (!first(l) || !/^\p{L}/u.test(l.text.trim())) return;
    let text = l.text;
    for (let k = i + 1; k < tail.length && k < i + 6 && !first(tail[k]); k++) text += ` ${tail[k].text}`;
    const years = text.match(new RegExp(`\\b${YEAR}\\b`, "g"));
    if (years) list.push({ text, years, page: l.p.num, rect: block(l, "cite"), mark: spot(l) });
  });
  return { at, list };
}

/** 提到的这个编号指哪里：{ page, rect, mark }；认不出时为 null。 */
export function whereTo({ kind, num, all, who, many }, { at, list }) {
  if (kind === "by") {
    const pos = (t, w) => { const k = t.indexOf(w); return /\p{L}/u.test(t[k + w.length] || "") ? -1 : k; };
    const hits = list.filter((e) => e.years.includes(num) && who.every((w) => pos(e.text, w) >= 0)).map((e) => ({ e, k: pos(e.text, who[0]), names: e.text.search(new RegExp(YEAR)) }));
    const least = Math.min(...hits.map((h) => h.k)); // 写在正文里的是第一作者：越靠前越像
    if (least > 40) return null;
    return hits.filter((h) => h.k < least + 3).sort((a, b) => (many ? b.names - a.names : a.names - b.names))[0]?.e || null; // “et al.”的作者多，名单长
  }
  if (all && !all.every((n) => at.has(`cite ${n}`))) return null; // [0, 1] 是区间
  return [num, num.replace(/[a-z]$/, ""), num.split("-")[0], roman(num)].map((n) => at.get(`${kind} ${n}`)).find(Boolean) || null; // 图 3a 看图 3
}

/** 参考文献这一栏里的字、图注开头自己的编号，不算提到。 */
export function isOwn(to, { at, list }, page, line, from) {
  const y = (line.y0 + line.y1) / 2, near = ({ page: p, mark }) => p === page && Math.abs(mark[1] - line.y0) < 5 && Math.abs(mark[0] - line.x0) < 8;
  return (from < 4 && near(to)) || [...list, ...[...at].filter(([k]) => k.startsWith("cite ")).map(([, v]) => v)].some(({ page: p, rect: r }) => p === page && y > r[1] + 6 && y < r[3] - 6 && line.x0 > r[0] && line.x1 < r[2]);
}
