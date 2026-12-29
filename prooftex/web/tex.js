// 纯函数：给源码分出正文、标记、注释，找出没有配对的花括号。不依赖 DOM，可在 Node 中测试。

const TEX = /(?<note>%[^\n]*)|(?<mark>\\(?:begin|end)\s*\{[^{}\n]*\}|\\(?:[A-Za-z]*(?:cite|ref|Ref)[A-Za-z]*|label|bibliography|bibliographystyle|input|include|includegraphics|usepackage|documentclass|url)\*?(?:\s*\[[^\]\n]*\])*\s*\{[^{}\n]*\}|\\[A-Za-z@]+\*?|\\[^A-Za-z]|\$+|[&~^_])|(?<brace>[{}])/g;
const BIB = /(?<mark>^\s*@\s*\w+\s*(?=[{(])|(?<=^\s*@\s*\w+\s*\{\s*)[^\s,{}]+,?|^\s*[\w-]+\s*=|\\[A-Za-z]+|\\.)|(?<brace>[{}])/gm;

/** 分成一段一段：[{ text, kind }]，kind 为空是正文，"mark" 是命令和符号，"note" 是注释，"bad" 是没有配对的花括号。 */
export function inked(source, bib = false) {
  const out = [], open = [];
  let at = 0;
  const put = (text, kind) => { if (text) { const p = out.at(-1); if (p?.kind === kind && kind !== "brace") p.text += text; else out.push({ text, kind }); } };
  for (const m of source.matchAll(bib ? BIB : TEX)) {
    put(source.slice(at, m.index), "");
    at = m.index + m[0].length;
    const kind = m.groups.note !== undefined ? "note" : m.groups.brace ? "brace" : "mark";
    put(m[0], kind);
    if (bib && kind === "mark" && /^\s*(?:@|[\w-]+\s*=)/.test(m[0])) { // 新的一项、新的一条：上一项的括号早该合上了
      for (const b of open.splice(m[0].trimStart()[0] === "@" ? 0 : 1)) b.kind = "bad";
    }
    if (kind !== "brace") continue;
    const own = out.at(-1);
    if (m[0] === "{") open.push(own);
    else if (open.length) open.pop();
    else own.kind = "bad";
  }
  put(source.slice(at), "");
  for (const b of open) b.kind = "bad";
  const flat = [];
  for (const p of out) {
    const kind = p.kind === "brace" ? "mark" : p.kind, last = flat.at(-1);
    if (last && last.kind === kind && kind !== "bad") last.text += p.text;
    else flat.push({ text: p.text, kind });
  }
  return flat;
}
