// 纯函数：一段文字从页面的哪一行开始，在阅读次序里排第几。不依赖 DOM，可在 Node 中测试。
// lines 是 groupLines 给出的一页各行，已按阅读次序排好（双栏先左后右）。
import { FORMULA } from "./lines.js";
import { allMatches, byEnds, squash, withGaps } from "./text.js";

/** 用来认位置的那一截：公式排成什么样不知道，取第一段够长的文字。 */
const head = (want) => {
  const parts = want.split(FORMULA).map((t) => squash([t], true).text).filter(Boolean);
  return parts.find((t) => t.length >= 8) || parts[0] || "";
};

/** want 从哪里开始：{ line, from }；找不到、有好几处时为 null。
 *  gaps：修订稿里可能夹着删去的字。part：末尾没排完、接到下一页的也算。 */
export function startOn(lines, want, { gaps = false, part = false } = {}) {
  const key = head(want), { text, map } = squash(lines.map((l) => l.text), true);
  if (!key) return null;
  const hits = allMatches(text, key);
  let k = hits.length === 1 ? hits[0] : -1;
  if (!hits.length) k = byEnds(text, key)?.[0] ?? -1;
  if (k < 0 && !hits.length && gaps) k = withGaps(text, key)?.[0] ?? -1;
  for (let n = Math.min(key.length - 1, text.length); k < 0 && !hits.length && part && n >= 20; n--) if (text.endsWith(key.slice(0, n))) k = text.length - n;
  return k < 0 ? null : { line: map[k][0], from: map[k][1] };
}

/** 这几行里有没有 want 的开头那一截。 */
export const mentions = (lines, want) => squash(lines.map((l) => l.text), true).text.includes(head(want));

const across = (l, r) => l.x1 > r[0] - 2 && l.x0 < r[2] + 2;

/** 矩形的开头排在第几行；行内靠右的排后一点。落在图表、公式上时，排在它上面那一行之后。 */
export function rank(lines, r) {
  const y = r[1] + Math.min(5, (r[3] - r[1]) / 2);
  let above = -1, below = -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!across(l, r)) continue;
    if (l.y0 <= y && y <= l.y1) return i + Math.min(0.9, Math.max(0, r[0] - l.x0) / (l.x1 - l.x0 + 1));
    if (l.y1 <= y) above = i;
    else if (below < 0) below = i;
  }
  if (below > above + 1 && lines[below].col && !lines[above]?.col) return below - 0.05; // 右栏最顶上的图表：上面只有通栏的标题，要排在左栏之后
  return above + 0.95;
}

/** 从高度 y 往下，读到的第一行是第几行。 */
export function rankBelow(lines, y) {
  const i = lines.findIndex((l) => l.y1 > y);
  return (i < 0 ? lines.length : i) - 0.05;
}
