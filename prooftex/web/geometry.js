// 纯函数：屏幕坐标与 PDF 坐标（bp，左上原点）之间的换算，以及选区矩形合并。
// 不依赖 DOM，可在 Node 中测试。

/** 浏览器 DOMRect（视口坐标）→ PDF 页内坐标。pageBox 为页面元素的 getBoundingClientRect()。 */
export function clientRectToPdf(rect, pageBox, scale, pageSize) {
  const [w, h] = pageSize;
  const clamp = (v, max) => Math.min(Math.max(v, 0), max);
  const x0 = clamp((rect.left - pageBox.left) / scale, w);
  const y0 = clamp((rect.top - pageBox.top) / scale, h);
  const x1 = clamp((rect.right - pageBox.left) / scale, w);
  const y1 = clamp((rect.bottom - pageBox.top) / scale, h);
  return [x0, y0, x1, y1].map((v) => Math.round(v * 100) / 100);
}

/** PDF 矩形 → 页面元素内的位置。写成 --s（当前比例，1bp 等于多少像素）的倍数，缩放时不用重算。 */
export function pdfRectToCss([x0, y0, x1, y1]) {
  const at = (v) => `calc(${Math.round(v * 100) / 100} * var(--s))`;
  return { left: at(x0), top: at(y0), width: at(x1 - x0), height: at(y1 - y0) };
}

/** 把文本层产生的大量小矩形按行合并：垂直方向重叠超过较矮者一半的视为同一行。
 *  maxGap：水平间隔超过它时不合并（例如双栏）。mid：双栏稿的页面中线，同一高度上左右两栏的文字不合并；跨栏的表格仍算一行。 */
export function mergeLineRects(rects, minSize = 0.5, maxGap = Infinity, mid = 0) {
  const apart = (a, b) => a[2] <= mid + 2 && b[0] >= mid - 2 && b[0] < mid + 16;
  const items = rects
    .filter(([x0, y0, x1, y1]) => x1 - x0 >= minSize && y1 - y0 >= minSize)
    .map((r) => [...r])
    .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const lines = [];
  for (const r of items) {
    const line = lines.find((l) => {
      const overlap = Math.min(l[3], r[3]) - Math.max(l[1], r[1]);
      return overlap > 0.5 * Math.min(l[3] - l[1], r[3] - r[1]) && Math.max(l[0], r[0]) - Math.min(l[2], r[2]) <= maxGap && !(mid && (apart(l, r) || apart(r, l)));
    });
    if (line) {
      line[0] = Math.min(line[0], r[0]);
      line[1] = Math.min(line[1], r[1]);
      line[2] = Math.max(line[2], r[2]);
      line[3] = Math.max(line[3], r[3]);
    } else {
      lines.push(r);
    }
  }
  return lines.sort((a, b) => a[1] - b[1]);
}

/** 按版面分块：双栏的两栏、正文和脚注等离得远的，各成一块。每块返回其中的矩形。 */
export function splitBlocks(rects, gap = 24) {
  const blocks = [];
  for (const r of [...rects].sort((a, b) => a[1] - b[1] || a[0] - b[0])) {
    const near = blocks.filter((b) => b.some((q) => Math.min(q[2], r[2]) - Math.max(q[0], r[0]) > -8 && r[1] - q[3] < gap && q[1] - r[3] < gap));
    const all = [...near.flat(), r];
    for (const b of near) blocks.splice(blocks.indexOf(b), 1);
    blocks.push(all);
  }
  return blocks;
}

/** 页边的竖线 [x0, y0, x1, y1] 收拾整齐：同一栏的左边对齐（差一点点，取整到像素后就粗细不一），上下挨着的两行接成一根。直接改 bars。 */
export function joinBars(bars, near = 4, gap = 6) {
  const cols = [];
  for (const b of [...bars].sort((p, q) => p[0] - q[0])) {
    const col = cols.at(-1);
    if (col && b[0] - col[0][0] < near) col.push(b); else cols.push([b]);
  }
  for (const col of cols) {
    const x = col[0][0], w = col[0][2] - x;
    let low = null; // 到这里为止最靠下的一根
    for (const b of col.sort((p, q) => p[1] - q[1])) {
      b[0] = x;
      b[2] = x + w;
      if (low && b[1] > low[3] && b[1] - low[3] < gap) low[3] = b[1] = (low[3] + b[1]) / 2;
      if (!low || b[3] > low[3]) low = b;
    }
  }
}

/** 两点拖拽出的框选矩形（PDF 坐标），太小时返回 null。 */
export function dragRect(a, b, minSize = 4) {
  const r = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
  return r[2] - r[0] < minSize || r[3] - r[1] < minSize ? null : r.map((v) => Math.round(v * 100) / 100);
}

/** 页边的便签从上到下的次序：[{ y, rect }]。落在同一行字上的先左后右，并且共用一个高度 low，几根引线合成一根。
 *  中文、英文、公式的字框高低不一，差半行以内都算同一行。 */
export function inRows(items, near = 5) {
  const out = [];
  for (const it of [...items].sort((a, b) => a.y - b.y)) {
    const row = out.at(-1);
    if (row && it.y - row[0].y < near) row.push(it);
    else out.push([it]);
  }
  for (const row of out) {
    if (row.length === 1) continue;
    const low = Math.max(...row.map((it) => it.y));
    for (const it of row) it.low = low;
    row.sort((a, b) => a.rect[0] - b.rect[0]);
  }
  return out.flat();
}

/** 页边便签竖着怎么排：各自尽量靠近想要的高度 wants，互不重叠；挤在一起的几张上下均摊，不会越往下偏得越远。
 *  pin 那一张固定在想要的高度；放得下时整列不超出 limit。返回各张的 top。 */
export function stackNotes(wants, heights, { gap = 8, pin = -1, limit = Infinity } = {}) {
  let sum = 0;
  const before = heights.map((h) => { const o = sum; sum += h + gap; return o; });
  const groups = []; // 减去前面各张的高度后，只要不递减就不重叠：递减的并成一组取平均
  wants.forEach((w, i) => {
    let g = { at: w - before[i], n: i === pin ? 1e6 : 1, count: 1 };
    while (groups.length && groups.at(-1).at > g.at) {
      const p = groups.pop();
      g = { at: (p.at * p.n + g.at * g.n) / (p.n + g.n), n: p.n + g.n, count: p.count + g.count };
    }
    groups.push(g);
  });
  const most = Math.max(0, limit - (sum - gap));
  return groups.flatMap((g) => Array(g.count).fill(Math.max(0, Math.min(g.at, most)))).map((z, i) => z + before[i]);
}
