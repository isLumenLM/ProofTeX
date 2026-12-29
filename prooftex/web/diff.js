// 词级差异（纯函数，可在 Node 中测试）。中文按单字切分，英文按单词，小数和千分位数字算一个词，空白与标点单独成词。
const TOKEN = /\s+|[㐀-鿿豈-﫿]|\d{1,3}(?:,\d{3})+(?:\.\d+)?(?!\d)|\d+\.\d+|[A-Za-z0-9_]+|\\[A-Za-z]+|[^\sA-Za-z0-9_㐀-鿿]/g;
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
  const size = (s) => [...s.trim()].reduce((n, c) => n + (c > "\u2e7f" ? 2 : 1), 0), out = [{ del: "", ins: "" }]; // 改动和没变的文字交替：{ del, ins }、文字、{ del, ins }…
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
