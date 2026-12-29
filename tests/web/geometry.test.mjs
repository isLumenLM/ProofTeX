// node --test tests/web/
import assert from "node:assert/strict";
import test from "node:test";
import { clientRectToPdf, dragRect, inRows, joinBars, mergeLineRects, pdfRectToCss, splitBlocks, stackNotes } from "../../prooftex/web/geometry.js";

test("屏幕坐标与 PDF 坐标互逆", () => {
  const page = { left: 100, top: 50 };
  const r = clientRectToPdf({ left: 100 + 126 * 1.4, top: 50 + 637 * 1.4, right: 100 + 470 * 1.4, bottom: 50 + 647 * 1.4 },
    page, 1.4, [612, 792]);
  assert.deepEqual(r, [126, 637, 470, 647]);
  assert.deepEqual(pdfRectToCss(r), { left: "calc(126 * var(--s))", top: "calc(637 * var(--s))", width: "calc(344 * var(--s))", height: "calc(10 * var(--s))" });
});

test("超出页面的部分被截断", () => {
  assert.deepEqual(clientRectToPdf({ left: -10, top: -10, right: 9999, bottom: 9999 }, { left: 0, top: 0 }, 1, [612, 792]),
    [0, 0, 612, 792]);
});

test("文本层小矩形按行合并", () => {
  const rects = [[126, 637, 200, 647], [200, 636.5, 300, 647.2], [126, 650, 180, 660], [300, 637, 0.1 + 300, 647]];
  assert.deepEqual(mergeLineRects(rects), [[126, 636.5, 300, 647.2], [126, 650, 180, 660]]);
});

test("框选过小时忽略", () => {
  assert.equal(dragRect([10, 10], [12, 30]), null);
  assert.deepEqual(dragRect([300, 340], [240, 240]), [240, 240, 300, 340]);
});

test("跨栏、带脚注的改动分块", () => {
  const two = [0, 1, 2].flatMap((i) => [[68, 100 + i * 12, 302, 110 + i * 12], [312, 100 + i * 12, 546, 110 + i * 12]]); // 双栏，两栏同样高的几行都改了
  assert.equal(splitBlocks(mergeLineRects(two, 0, 60)).length, 1);
  assert.equal(splitBlocks(mergeLineRects(two, 0, 60, 306)).length, 2);
  assert.equal(mergeLineRects([[80, 10, 120, 20], [200, 10, 240, 20], [330, 10, 380, 20]], 0, 100, 306).length, 1); // 跨栏的表格
  const n = (rects) => splitBlocks(rects).map((b) => b.length);
  assert.deepEqual(n([[72, 100, 300, 110], [72, 112, 300, 122]]), [2]); // 同一段的两行
  assert.deepEqual(n([[72, 640, 300, 650], [311, 80, 539, 90], [311, 92, 539, 102]]), [2, 1]); // 左栏底到右栏顶
  assert.deepEqual(n([[72, 100, 300, 110], [72, 650, 300, 660]]), [1, 1]); // 正文和脚注
  assert.deepEqual(n([[72, 100, 200, 110], [250, 100, 300, 110], [72, 112, 300, 122]]), [3]); // 后来的一行把前面两块连起来
});

test("页边便签：不重叠，挤在一起时上下均摊", () => {
  assert.deepEqual(stackNotes([10, 200], [50, 50]), [10, 200]); // 放得下就在原处
  assert.deepEqual(stackNotes([100, 100, 100], [40, 40, 40]), [52, 100, 148]);
  assert.deepEqual(stackNotes([100, 100, 100], [40, 40, 40], { pin: 0 }).map(Math.round), [100, 148, 196]); // 点开的那张对着原文
  assert.deepEqual(stackNotes([0, 5], [40, 40]), [0, 48]); // 不超出页面顶
  assert.deepEqual(stackNotes([300, 330], [40, 40], { limit: 340 }), [252, 300]); // 放得下时不超出页面底
  assert.deepEqual(stackNotes([10, 20], [400, 40], { limit: 300 }), [0, 408]);
  assert.deepEqual(stackNotes([], []), []);
});

test("竖线：同一栏左边对齐，挨着的两行接成一根", () => {
  const bars = [[120.4, 100, 122.9, 110], [120, 112, 122.5, 122], [300, 100, 302.5, 110], [121, 150, 123.5, 160]];
  joinBars(bars);
  assert.deepEqual(bars, [[120, 100, 122.5, 111], [120, 111, 122.5, 122], [300, 100, 302.5, 110], [120, 150, 122.5, 160]]);
  const cross = [[10, 0, 12, 40], [10, 5, 12, 15], [10, 42, 12, 50]]; // 长的一根包着短的：接在长的后面
  joinBars(cross);
  assert.deepEqual(cross, [[10, 0, 12, 41], [10, 5, 12, 15], [10, 41, 12, 50]]);
});

test("同一行上的几条便签先左后右，引线合成一根", () => {
  const at = (id, x, y) => ({ id, y, rect: [x, y - 10, x + 50, y] });
  const rows = inRows([at("b", 200, 99.5), at("c", 50, 112), at("a", 60, 102)]);
  assert.deepEqual(rows.map((r) => r.id), ["a", "b", "c"]);
  assert.deepEqual(rows.map((r) => r.low), [102, 102, undefined]);
});
