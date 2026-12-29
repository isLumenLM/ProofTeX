// 词级差异（纯函数，可在 Node 中测试）。中文按单字切分，英文按单词，小数和千分位数字算一个词，空白与标点单独成词。
const TOKEN = /\s+|(?:[\ue010\ue011](?:[\ud800-\udbff][^]|[^]))+|[㐀-鿿豈-﫿]|\d{1,3}(?:,\d{3})+(?:\.\d+)?(?!\d)|\d+\.\d+|[A-Za-z0-9_]+|\\[A-Za-z]+|[^\sA-Za-z0-9_㐀-鿿]/g;
const MAX_CELLS = 4_000_000; // 超过则退化为整段替换，避免卡住界面

export function tokenize(text) {
  return (text || "").match(TOKEN) || [];
}

/** 通用序列差异：a、b 为任意元素，key 取比较用的键。返回 [{op, item}]（未合并）；过长时退化为整段替换。 */
export function diffSeq(a, b, key = (x) => x) {
  const n = a.length, m = b.length;
  if (n * m > MAX_CELLS) return [...a.map((item) => ({ op: "del", item })), ...b.map((item) => ({ op: "ins", item }))];
  const ka = a.map(key), kb = b.map(key);
  // 最长公共子序列（从后往前填表，便于正序回溯）
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = ka[i] === kb[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (ka[i] === kb[j]) { out.push({ op: "eq", item: a[i], other: b[j] }); i++; j++; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) out.push({ op: "del", item: a[i++] });
    else out.push({ op: "ins", item: b[j++] });
  }
  while (i < n) out.push({ op: "del", item: a[i++] });
  while (j < m) out.push({ op: "ins", item: b[j++] });
  return out;
}

/** 返回 [{op: "eq"|"del"|"ins", text}]，相邻同类片段已合并。 */
export function wordDiff(oldText, newText) {
  const a = tokenize(oldText), b = tokenize(newText);
  if (a.length * b.length > MAX_CELLS) return merge([{ op: "del", text: oldText }, { op: "ins", text: newText }]);
  return merge(diffSeq(a, b).map((p) => ({ op: p.op, text: p.item })));
}

/** 给人看的对比：改得很碎的地方连成一片，整段划掉、整段新增，不让几个没变的词夹在中间。表格各格之间不连。 */
export function readableDiff(oldText, newText) {
  const size = (s) => [...s.replace(/[\ue010\ue011]/g, "").trim()].reduce((n, c) => n + (c > "\u2e7f" ? 2 : 1), 0), out = [{ del: "", ins: "" }]; // 改动和没变的文字交替：{ del, ins }、文字、{ del, ins }…
  for (const p of wordDiff(oldText, newText)) {
    if (p.op === "eq") out.push(p.text, { del: "", ins: "" });
    else out.at(-1)[p.op] += p.text;
  }
  const most = (g) => Math.max(size(g.del), size(g.ins));
  for (let i = 1; i < out.length - 1;) {
    const text = out[i], n = size(text), a = most(out[i - 1]), b = most(out[i + 1]);
    if (!a || !b || /[&␟\n]|\\\\/.test(text) || !((n <= a && n <= b) || (n <= 12 && n <= a + b))) { i += 2; continue; }
    const [x, , y] = out.splice(i - 1, 3);
    out.splice(i - 1, 0, { del: x.del + text + y.del, ins: x.ins + text + y.ins });
    i = Math.max(1, i - 2); // 连起来以后，前面的也许又能接上
  }
  return merge(out.flatMap((g) => (typeof g === "string" ? [{ op: "eq", text: g }] : [{ op: "del", text: g.del }, { op: "ins", text: g.ins }])));
}

/** 表格两格之间的记号：源码里写作 &，换成这个字，界面上画成一道细线（\& 才是印出来的 &）。 */
export const CELL = "␟";
/** 表格的记号：行末的 \\ 去掉，格与格之间换成 CELL；公式里只管对齐的 &（后面跟着等号之类）去掉。 */
const cells = (s) => s.replace(/\\\\\*?(?:\[[^\]\n]*\])?[ \t]*(?=\n|$)/g, "").replace(/\\\\\*?(?:\[[^\]\n]*\])?[ \t]*/g, "\n")
  .replace(/(?<!\\)&(?=\s*(?:[=<>≤≥≈]|\\(?:[lg]eq?|approx|sim|equiv|in|to|propto)(?![A-Za-z])))/g, "").replace(/(?<!\\)&/g, CELL);

/** 源码里只为排版而写的记号换成排出来的样子：\% 就是 %，\ref{tab:a} 写成 [tab:a]。公式照原样。refs 为 false 时引用也照原样。 */
export const plainTex = (s, refs = true) => cells(refs ? s.replace(CITE, (_, x) => `[${x.replace(/\s*,\s*/g, ", ")}]`) : s).replace(/\\([%&_#$])/g, "$1").replace(/(?<!\\)~|\\[, ]/g, " ").replace(/``/g, "“").replace(/''/g, "”").replace(/---/g, "—").replace(/--/g, "–").replace(/\\(?:emph|textit|textbf|text)\{([^{}]*)\}/g, "$1");

const CITE = /\\[A-Za-z]*(?:ref|cite)[A-Za-z]*\*?(?:\[[^\]]*\])*\{([^{}]*)\}/g;
/** 两段源码里引用的写法是不是一样：\ref 改成 \cref 也要看得出来。 */
export const sameRefs = (a, b) => { const all = (s) => (s.match(CITE) || []).map((x) => x.slice(0, x.lastIndexOf("{"))).join(); return all(a) === all(b); };

// ---------- 给人读的样子：标题、图注、脚注、列表和公式里的命令换成排出来大概的样子 ----------
const HEAD = /\\(?:part|chapter|(?:sub){0,2}section|(?:sub)?paragraph|caption|title)\*?(?:\[[^\]]*\])?(?=\s*\{)/;
const LABEL = /\\label\{[^{}]*\}/g;
const KEEP = /\\(?:url|path|includegraphics|input|include|bibliography|bibliographystyle|usepackage|begin|end|href)\*?(?:\[[^\]]*\])*\{[^{}]*\}/g; // 里面的下划线等是名字的一部分
const pairs = (s) => Object.fromEntries(s.trim().split(/\s+/).map((x) => [x.slice(0, x.indexOf(":")), x.slice(x.indexOf(":") + 1)]));
const SIGNS = pairs(`alpha:α beta:β gamma:γ delta:δ epsilon:ε varepsilon:ε zeta:ζ eta:η theta:θ vartheta:ϑ iota:ι kappa:κ lambda:λ mu:μ nu:ν xi:ξ pi:π rho:ρ sigma:σ tau:τ upsilon:υ phi:φ varphi:φ chi:χ psi:ψ omega:ω
  Gamma:Γ Delta:Δ Theta:Θ Lambda:Λ Xi:Ξ Pi:Π Sigma:Σ Phi:Φ Psi:Ψ Omega:Ω times:× cdot:· pm:± mp:∓ div:÷ leq:≤ le:≤ geq:≥ ge:≥ neq:≠ ne:≠ approx:≈ sim:∼ equiv:≡ propto:∝ ll:≪ gg:≫ in:∈ notin:∉ subset:⊂ subseteq:⊆ cup:∪ cap:∩
  sum:∑ prod:∏ int:∫ infty:∞ partial:∂ nabla:∇ forall:∀ exists:∃ to:→ rightarrow:→ leftarrow:← Rightarrow:⇒ mapsto:↦ ldots:… dots:… cdots:⋯ mid:| iff:⇔ ell:ℓ top:⊤ langle:⟨ rangle:⟩ odot:⊙ otimes:⊗ oplus:⊕ circ:∘ star:⋆ lVert:‖ rVert:‖ lvert:| rvert:|
  log:log ln:ln exp:exp sin:sin cos:cos tan:tan max:max min:min arg:arg sup:sup inf:inf lim:lim det:det argmax:argmax argmin:argmin quad:\u2003 qquad:\u2003`);
const SIGN = new RegExp(`\\\\(${Object.keys(SIGNS).join("|")})(?![A-Za-z])`, "g");
const BOARD = pairs("R:ℝ N:ℕ Z:ℤ Q:ℚ C:ℂ P:ℙ E:𝔼"), MARK = pairs("hat:\u0302 widehat:\u0302 bar:\u0304 overline:\u0304 tilde:\u0303 widetilde:\u0303 vec:\u20d7 dot:\u0307");

/** 命令的一个参数：花括号里的，或紧跟着的一个字。没写完的（片段在这里截断）取到末尾。返回 [内容, 之后的位置]。 */
function argument(s, from) {
  while (s[from] === " ") from++;
  if (s[from] !== "{") { const one = /^(?:\\[A-Za-z]+|[^]?)/.exec(s.slice(from))[0]; return [one, from + one.length]; }
  for (let i = from, depth = 0; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === "{") depth++;
    else if (s[i] === "}" && !--depth) return [s.slice(from + 1, i), i + 1];
  }
  return [s.slice(from + 1), s.length];
}

/** 把带参数的命令换掉。写法里不能再出现同一个命令。 */
function swap(s, rx, n, write) {
  for (let m; (m = rx.exec(s));) {
    const args = [];
    let end = m.index + m[0].length;
    for (let k = 0; k < n; k++) { const [body, next] = argument(s, end); args.push(body); end = next; }
    s = s.slice(0, m.index) + write(m, ...args) + s.slice(end);
  }
  return s;
}

/** 上下标：每个字前面放一个记号（\ue010 上，\ue011 下），对比时跟着字走，画出来时由 scripts 认。 */
const script = (sign) => (_, a, b) => [...(a ?? b).trim().replace(/\ue010/g, "^").replace(/\ue011/g, "_").replace(/\ue002/g, "").replace(/-/g, "−").replace(/\s+/g, " ")].map((c) => sign + c).join("");
/** 一段文字里哪些字是上标、哪些是下标：[{ at: "" | "sup" | "sub", text }]。 */
export function scripts(s) {
  const out = [];
  for (const [, sign, c, plain] of s.matchAll(/([\ue010\ue011])(\P{Co}?)|(\P{Co}+)/gu)) {
    const at = !sign ? "" : sign === "\ue010" ? "sup" : "sub", text = plain ?? c;
    if (text && out.at(-1)?.at === at) out.at(-1).text += text;
    else if (text) out.push({ at, text });
  }
  return out;
}
const around = (x) => (/^[\w.∑∏√θλ-ωΑ-Ω]*$/.test(x.trim()) ? x.trim() : `(${x.trim()})`);

/** 公式里的减号不是连字符。 */
export const minus = (s) => s.replace(/-/g, "−");

/** 公式里的命令换成符号，上下标做上记号（见 scripts）。 */
export function plainMath(s) {
  let t = s.replace(/(?<!\\)\$(?:[^$\\]|\\[^])+\$/g, minus).replace(/\\(?:left|right|[bB]igg?[lr]?|displaystyle|limits|nolimits)(?![A-Za-z])\s?/g, "").replace(SIGN, (_, x) => SIGNS[x]).replace(/\\\|/g, "‖").replace(/\\[!;:]/g, "").replace(/\{,\}/g, ",");
  t = swap(t, /\\mathbb(?![A-Za-z])/, 1, (_, x) => BOARD[x.trim()] || x);
  t = swap(t, /\\(?:math(?:cal|bf|rm|it|sf|tt|scr|frak)|boldsymbol|bm|operatorname\*?|mbox|text)(?![A-Za-z])/, 1, (_, x) => x);
  t = swap(t, /\\(hat|widehat|bar|overline|tilde|widetilde|vec|dot)(?![A-Za-z])/, 1, (m, x) => ([...x].length === 1 ? (x + MARK[m[1]]).normalize("NFC") : x));
  t = swap(t, /\\[dt]?frac(?![A-Za-z])/, 2, (_, a, b) => `${around(a)}/${around(b)}\ue002`);
  t = swap(t, /\\sqrt(?:\[[^\]]*\])?(?![A-Za-z])/, 1, (_, x) => `√${around(x)}`);
  t = t.replace(/(?<!\\)\$|\\[()[\]]/g, "");
  for (let was; was !== t;) { was = t; t = t.replace(/(?<![\ue010\ue011])\^(?:\{([^{}\ue000]*)\}|([^\s{}\\\ue000]))/g, script("\ue010")).replace(/(?<![\\\ue010\ue011])_(?:\{([^{}\ue000]*)\}|([^\s{}\\\ue000]))/g, script("\ue011")); }
  return t.replace(/\ue002(?=[^\s)\]},.;=+−-])/g, "\u2009").replace(/\ue002/g, "").replace(/\\([{}])/g, "$1"); // 分数后面紧跟着别的，隔开一点
}

/** 源码里一段话分几行写，排出来是连着的：接成一行。空行、\\\\、列表项、标题和环境的换行照留。 */
const flow = (s) => {
  const lines = s.split(/\r?\n/), stands = /^\s*(?:$|%|\\(?:item|begin|end|(?:sub)*section|(?:sub)?paragraph|chapter|part|caption|label|centering|(?:top|mid|bottom|h)(?:rule|line)|cmidrule|cline|includegraphics|input|include|bibliography|usepackage|documentclass|title|author|date|maketitle|new\w+|def)(?![A-Za-z]))/;
  return lines.reduce((out, x, i) => {
    const prev = lines[i - 1], joins = i && !stands.test(x) && (!stands.test(prev) || /^\s*\\item(?![A-Za-z])/.test(prev)) && !/\\\\\*?(?:\[[^\]]*\])?\s*$|(?<!\\)%/.test(prev);
    return !i ? x : joins ? `${out.trimEnd()} ${x.trimStart()}` : `${out}\n${x}`;
  }, "");
};

function forReading(s, refs, labels, heads) {
  s = flow(s);
  const kept = [], stash = (x) => `\ue000${kept.push(x) - 1}\ue001`;
  let t = refs ? s.replace(CITE, (_, x) => stash(`[${x.replace(/\s*,\s*/g, ", ")}]`)) : s.replace(CITE, stash);
  t = t.replace(LABEL, labels ? "" : stash).replace(KEEP, stash);
  if (heads) t = swap(t, HEAD, 1, (_, x) => x);
  t = swap(t, /\\footnote(?:\[[^\]]*\])?(?=\s*\{)/, 1, (_, x) => `（脚注：${x}）`);
  t = plainMath(t.replace(/\\item(?![A-Za-z])[ \t]*/g, "• "));
  return plainTex(t, false).replace(/\ue000(\d+)\ue001/g, (_, i) => kept[i]);
}

/** 单独一段源码，换成给人读的样子；本来就是排出来的文字时照原样。 */
export const legible = (s) => (/\\[A-Za-z%&_#$({[]|\$[^$]+\$|\\\\/.test(s) ? forReading(s, true, true, true).trim() : s);

const FLOATS = [[/figure/i, "图"], [/tab(?:le|ular)/i, "表"], [/algorithm/i, "算法"]], SHOWN = /^(?:equation|align|gather|multline|eqnarray|flalign|alignat|displaymath|dmath|math)$/;
/** 批注针对的是整个公式、图或表时，拿什么指明是哪一个：公式写出来，图表写标题。source 是它的源码；说不清时为空。 */
export function gist(source) {
  const m = /^\s*(?:\\begin\s*\{([^}*]*)\*?\}|\\\[|\$\$)/.exec(source || "");
  if (!m) return "";
  const env = m[1] || "", kind = FLOATS.find(([rx]) => rx.test(env))?.[1];
  if (kind) {
    const at = /\\caption\*?(?:\[[^\]]*\])?(?=\s*\{)/.exec(source), file = /\\includegraphics\*?(?:\[[^\]]*\])?\{([^{}]*)\}/.exec(source)?.[1].split("/").pop();
    const said = at ? forReading(argument(source, at.index + at[0].length)[0], true, true, true).replace(/\s+/g, " ").trim() : file || "";
    return said ? `${kind}：${said}` : "";
  }
  if (env && !SHOWN.test(env)) return "";
  const body = source.slice(m[0].length).replace(/\\end\s*\{[^}]*\}\s*$|(?:\\\]|\$\$)\s*$/, "").replace(/\\(?:nonumber|notag)(?![A-Za-z])|(?<!\\)%.*/g, "");
  const said = forReading(body, true, true, true).replaceAll(CELL, " ").replace(/[ \t\r\n]+/g, " ").trim();
  return /\\[A-Za-z]/.test(said) ? "" : minus(said); // 还有排不了的命令：不写，免得露出源码
}

/** 没有配对的右括号在哪里；没有时为 -1。 */
function loose(s) {
  for (let i = 0, depth = 0; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === "{") depth++;
    else if (s[i] === "}" && --depth < 0) return i;
  }
  return -1;
}

/** 一处改动的前后两段源码，换成给人读的样子。换完看不出差别时照原样：不能把改动藏起来。cut：开头是从长段落里截出来的。 */
export function readablePair(old, now, { file = "", cut = false } = {}) {
  const raw = [old, now], same = (rx) => { const all = (s) => (s.match(new RegExp(rx.source, "g")) || []).join(); return all(old) === all(now); };
  if (/\.(?:bib|bst|sty|cls)$/i.test(file)) { const nice = raw.map((s) => plainTex(s, sameRefs(...raw))); return nice[0] === nice[1] ? raw : nice; }
  let from = 0;
  while (from < Math.min(old.length, now.length) && old[from] === now[from]) from++;
  const at = cut && old && now ? loose(old) : -1, parts = at >= 0 && at < from ? raw.map((s) => s.slice(at + 1).replace(/^[\s,.;:)\]]+/, "")) : raw; // 从命令中间截断的：从括号后面开始
  const heads = !old.trim() || !now.trim() || same(HEAD), nice = parts.map((s) => forReading(s, sameRefs(...raw) || !old.trim() || !now.trim(), same(LABEL) || !old.trim() || !now.trim(), heads));
  return nice[0] === nice[1] ? raw : nice;
}

const SENTENCE = /(?<!\b(?:Figs?|Eqs?|Tabs?|Secs?|Refs?|Alg|App|al|e\.g|i\.e|vs|cf|resp|Drs?|Prof|No|[A-Z]))[.!?][”"’')\]]*(?=\s+[A-Z“"‘(\[•]|\s*$)\s*|[。！？][”’）]*\s*|\n\s*/g;
/** 前后文只留改动所在的那句话：从句首读起，到句尾为止。表格照原样。返回 { parts, cut }：cut 是两头还算不算截断的。 */
export function ownSentence(parts, cut = [false, false]) {
  let [head, tail] = [!!cut?.[0], !!cut?.[1]];
  if (parts.length < 2 || parts.some((p) => p.text.includes(CELL))) return { parts, cut: [head, tail] };
  const out = parts.map((p) => ({ ...p })), first = out[0], last = out.at(-1), changed = parts.find((p) => p.op !== "eq");
  if (first.op === "eq") { // 最后一个句尾之后；改动本身就是句首时，前文都不要。句尾后面是什么字，要看到改动里去
    const next = (parts[2]?.op === "ins" && parts[1].op === "del" ? parts[2] : changed).text.trimStart()[0] || "", at = [...`${first.text}${next}`.matchAll(SENTENCE)].map((m) => m.index + m[0].length).filter((i) => i <= first.text.length).at(-1);
    if (at !== undefined) { first.text = first.text.slice(at); head = false; }
  }
  if (last.op === "eq") {
    const raw = out.at(-2).text, before = raw.trimEnd(), ended = [...before.slice(-12).matchAll(SENTENCE)].some((m) => m.index + m[0].length === before.slice(-12).length) && /^\s+[A-Z“"‘(\[•]|^\s*\n|^[^\s\w,;:，；：、]*[\u4e00-\u9fff]/.test(raw.slice(before.length) + last.text);
    const m = ended ? null : [...last.text.matchAll(SENTENCE)].find((x) => x.index + x[0].length < last.text.length || !tail);
    if (ended) { last.text = ""; tail = false; } else if (m) { last.text = last.text.slice(0, m.index + m[0].length).trimEnd(); tail = false; }
  }
  return { parts: out.filter((p) => p.text), cut: [head, tail] };
}

/** 新取来的一份列表里，内容没变的仍用原来的对象；一处都没变，连列表也用原来的。这样看是不是同一个对象，就知道变没变。 */
export function share(old, now) {
  const had = new Map((old || []).map((x) => [x.id, x]));
  const out = now.map((x) => (had.has(x.id) && JSON.stringify(had.get(x.id)) === JSON.stringify(x) ? had.get(x.id) : x));
  return old && out.length === old.length && out.every((x, i) => x === old[i]) ? old : out;
}

/** 两份列表之间变了的、多出来的和少了的，各项的 id。 */
export function changedIds(old, now) {
  if (old === now) return [];
  const a = new Map(old.map((x) => [x.id, x])), b = new Map(now.map((x) => [x.id, x]));
  return [...new Set([...a.keys(), ...b.keys()])].filter((id) => a.get(id) !== b.get(id));
}

function merge(parts) {
  const out = [];
  for (const p of parts) {
    if (!p.text) continue;
    const last = out[out.length - 1];
    if (last && last.op === p.op) last.text += p.text;
    else out.push({ ...p });
  }
  return out;
}
