// 纯函数：论文自带的链接（引用、图表公式、章节、网址）在哪里、指向哪里、那里有什么。不依赖 DOM，可在 Node 中测试。
// 坐标都是 PDF 页内坐标（左上原点）；vp 是 pdf.js 给出的、比例为 1 的 viewport。

/** pdf.js 读出的注释里的链接：[{ rect, dest, url }]。dest 是去处的名字或坐标，url 是网址。 */
export function linkAreas(annotations, vp) {
  return annotations.filter((a) => a.subtype === "Link" && (a.dest || a.url)).map((a) => {
    const [ax, ay] = vp.convertToViewportPoint(a.rect[0], a.rect[1]), [bx, by] = vp.convertToViewportPoint(a.rect[2], a.rect[3]);
    return { rect: [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)], dest: a.dest || null, url: a.url || null };
  });
}

/** 去处是那一页的哪一点；没写明的，取页面的左边、上边。 */
export function destPoint(dest, vp) {
  const [x, y] = { XYZ: [dest[2], dest[3]], FitH: [null, dest[2]], FitBH: [null, dest[2]], FitR: [dest[2], dest[5]] }[dest[1]?.name] || [null, null];
  return vp.convertToViewportPoint(x ?? vp.viewBox[0], y ?? vp.viewBox[3]);
}

const BOXED = /^(sub)?(figure|table|equation|algorithm|listing|lstlisting|AMS)$/i; // hyperref 给图、表、公式、算法起的名字

/** 那里的内容占多大一块：图、表、公式取整个，参考文献取一条，其余取开头几行。lines 是那一页的各行。 */
export function excerpt(lines, name, [x, y], objects, [w, h]) {
  const kind = typeof name === "string" ? name.split(".")[0] : "", cite = kind === "cite";
  const pad = (rs) => [Math.max(0, Math.min(...rs.map((r) => r[0])) - 9), Math.max(0, Math.min(...rs.map((r) => r[1])) - 7),
    Math.min(w, Math.max(...rs.map((r) => r[2])) + 9), Math.min(h, Math.max(...rs.map((r) => r[3])) + 7)];
  if (!kind || BOXED.test(kind)) {
    const off = ({ bbox: b }) => Math.max(0, b[1] - y) + Math.abs(b[0] - x) / 4;
    const [o] = objects.filter(({ bbox: b }) => b[3] > y + 4 && b[1] < y + (kind ? 50 : 24) && b[2] - b[0] > 8).sort((a, b) => off(a) - off(b));
    if (o) return pad([o.bbox]);
  }
  const next = lines.filter((l) => l.y1 > y + 2);
  if (/^(equation|AMS)$/i.test(kind) && next.length) { // 没认出来的公式：排出来是零散的几段，取这一栏里这一带的全部
    const edges = lines.filter((l) => Math.abs(l.x0 - x) < 14).map((l) => l.x1), right = edges.length ? Math.max(...edges) : w;
    const own = next.filter((l) => l.x0 > x - 4 && l.x1 < right + 6).sort((a, b) => a.y0 - b.y0), band = own.filter((l) => l.y0 < own[0].y1 + 9);
    if (band.length) return pad(band.map((l) => [x, l.y0, Math.min(right, w), l.y1]));
  }
  const far = (l) => l.y0 - y + Math.abs(l.x0 - x) / 2, [first] = next.sort((a, b) => far(a) - far(b));
  if (!first) return pad([[x, y, w - 9, Math.min(h, y + 110)]]);
  const got = [first];
  for (const l of lines.filter((q) => q.y0 > first.y0 + 2 && q.x1 > first.x0 && q.x0 < Math.max(first.x1, first.x0 + 120)).sort((a, b) => a.y0 - b.y0)) {
    const last = got.at(-1);
    if (got.length >= 8 || l.y0 - last.y1 > (last.y1 - last.y0) * 1.5 || (cite && l.x0 <= first.x0 + 2)) break; // 下一条文献又从最左边起
    got.push(l);
  }
  return pad(got.map((l) => [l.x0, l.y0, l.x1, l.y1]));
}
