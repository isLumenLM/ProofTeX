// 纯函数：批注和回复里的话怎么分段、哪些是公式和代码。AI 常按 Markdown 写，这里认其中常用的几种。不依赖 DOM，可在 Node 中测试。
import { minus, plainMath, scripts } from "./diff.js";

const FENCE = /^\s*(`{3,}|~{3,})\s*[\w-]*\s*$/, HEAD = /^\s{0,3}#{1,6}\s+(.*?)\s*#*$/, ITEM = /^(\s*)(?:([-*+•])\s+|(\d{1,2}[.)]\s+|\d{1,2}、\s*|[（(]\d{1,2}[）)]\s*))(?=\S)/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/, SPLIT = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/, QUOTE = /^\s{0,3}>\s?/;
const INLINE = new RegExp([
  "`([^`\\n]+)`",
  "\\$\\$([^$]+)\\$\\$", "\\\\\\[([^]+?)\\\\\\]", "\\\\\\(([^]+?)\\\\\\)",
  "(?<![\\\\$])\\$(?=[^\\s$])((?:[^$\\\\\\n]|\\\\[^])*?)(?<=\\S)\\$(?![\\d$])", // 5 美元和 10 美元之间的不是公式
  "\\*\\*(?=\\S)([^\\n]+?)(?<=\\S)\\*\\*",
  "(?<![\\w*\\\\])\\*(?=[^\\s*])([^*\\n]+?)(?<=\\S)\\*(?![\\w*])",
].join("|"), "g");

/** 公式排得出来就排；还剩下排不了的命令（矩阵、多行对齐等）时照原样。 */
function formula(tex) {
  const text = plainMath(tex.trim());
  return /\\[A-Za-z]|[{}]\s*[_^]/.test(text) ? { t: "code", text: tex.trim() } : { t: "math", text: minus(text) };
}

/** 一行里的各段：[{ t: "" | "code" | "math" | "b" | "em", text }]；加粗里还有公式的，写成 { t: "b", spans }。 */
export function inline(s) {
  const out = [];
  let at = 0;
  for (const m of s.matchAll(INLINE)) {
    const [, code, d1, d2, p1, p2, bold, em] = m, tex = d1 ?? d2 ?? p1 ?? p2;
    if (m.index > at) out.push({ t: "", text: s.slice(at, m.index) });
    out.push(code !== undefined ? { t: "code", text: code } : tex !== undefined ? formula(tex) : { t: bold !== undefined ? "b" : "em", spans: inline(bold ?? em) });
    at = m.index + m[0].length;
  }
  if (at < s.length) out.push({ t: "", text: s.slice(at) });
  return out;
}

const row = (line) => line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map((x) => inline(x.trim().replace(/\\\|/g, "|")));

/** 分成块：p 一段话，li 列表的一项（mark 是编号，没有时为空；deep 是第几层），head 小标题，quote 引用，code 代码，math 单独成行的公式，table 表格（第一行是表头），gap 段落之间。 */
export function blocks(text) {
  const lines = (text || "").replace(/\r/g, "").trim().split("\n"), out = [], last = () => out.at(-1);
  const add = (kind, s, more) => out.push({ kind, raw: s, ...more });
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i], fence = FENCE.exec(s), item = ITEM.exec(s), head = HEAD.exec(s);
    if (fence) {
      const from = ++i;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) i++;
      const body = lines.slice(from, i), pad = Math.min(...body.filter((x) => x.trim()).map((x) => /^\s*/.exec(x)[0].length));
      if (body.some((x) => x.trim())) out.push({ kind: "code", text: body.map((x) => x.slice(pad)).join("\n") });
    } else if (/^\s*(?:\$\$|\\\[)/.test(s)) {
      const end = /^\s*\$\$/.test(s) ? "$$" : "\\]", from = i;
      let body = s.trim().slice(2);
      while (!body.trimEnd().endsWith(end) && i + 1 < lines.length) body += `\n${lines[++i]}`;
      if (body.trimEnd().endsWith(end)) { const f = formula(body.trimEnd().slice(0, -2)); out.push(f.t === "math" ? { kind: "math", text: f.text.replace(/\s+/g, " ") } : { kind: "code", text: f.text }); } else { i = from; if (last()?.kind === "p") last().raw += `\n${s}`; else add("p", s); }
    } else if (!s.trim() || RULE.test(s)) {
      if (out.length && last().kind !== "gap") out.push({ kind: "gap" });
    } else if (s.includes("|") && SPLIT.test(lines[i + 1] || "") && lines[i + 1].includes("|")) {
      const rows = [row(s)];
      for (i += 2; i < lines.length && lines[i].includes("|"); i++) rows.push(row(lines[i]));
      i--;
      out.push({ kind: "table", rows });
    } else if (head) add("head", head[1]);
    else if (item) add("li", s.slice(item[0].length), { mark: (item[3] || "").trim(), indent: item[1].length });
    else if (QUOTE.test(s)) { if (last()?.kind === "quote") last().raw += `\n${s.replace(QUOTE, "")}`; else add("quote", s.replace(QUOTE, "")); }
    else if (last()?.kind === "li" && /^\s{2,}/.test(s)) last().raw += `\n${s.trim()}`; // 一项写了几行
    else if (last()?.kind === "p") last().raw += `\n${s}`;
    else add("p", s);
  }
  const kinds = out.map((b) => b.kind), levels = [];
  return out.filter((b, i) => b.kind !== "gap" || (i < out.length - 1 && !(kinds[i - 1] === "li" && kinds[i + 1] === "li"))).map(({ raw, indent, ...b }) => {
    if (b.kind === "li") {
      while (levels.length && levels.at(-1) > indent) levels.pop();
      if (!levels.length || levels.at(-1) < indent) levels.push(indent);
      b.deep = levels.length - 1;
    } else if (b.kind !== "gap") levels.length = 0;
    return raw === undefined ? b : { ...b, spans: inline(raw) };
  });
}

const flat = (spans, keep = false) => spans.map((x) => (x.spans ? flat(x.spans, keep) : keep ? x.text : scripts(x.text).map((p) => (p.at ? (p.at === "sup" ? "^" : "_") : "") + p.text).join(""))).join("");
/** 连成一行的样子：引一句话、念给读屏软件听时用。keep：上下标的记号留着，交给页面去排。 */
export const oneLine = (text, keep = false) => blocks(text).filter((b) => b.kind !== "gap").map((b) => (b.rows ? b.rows.map((r) => r.map((c) => flat(c, keep)).join(" ")).join(" ") : b.spans ? `${b.mark ? `${b.mark} ` : ""}${flat(b.spans, keep)}` : flat([b], keep))).join(" ").replace(/\s+/g, " ").trim();
