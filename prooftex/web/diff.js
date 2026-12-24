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
