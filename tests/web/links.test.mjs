import assert from "node:assert/strict";
import { test } from "node:test";
import { destPoint, excerpt, linkAreas } from "../../prooftex/web/links.js";

const SIZE = [600, 800], VP = { viewBox: [0, 0, ...SIZE], convertToViewportPoint: (x, y) => [x, 800 - y] };
const line = (text, y, x0 = 50, x1 = 290, h = 10) => ({ text, x0, x1, y0: y, y1: y + h });
const box = ([x0, y0, x1, y1]) => [x0 - 9, y0 - 7, x1 + 9, y1 + 7]; // 四周留的空

test("取出链接：换成左上原点的坐标，不要没有去处的和别的注释", () => {
  const got = linkAreas([
    { subtype: "Link", rect: [100, 700, 110, 712], dest: "cite.doe" }, { subtype: "Link", rect: [10, 10, 60, 20], url: "https://example.org/" },
    { subtype: "Link", rect: [0, 0, 1, 1] }, { subtype: "Text", rect: [0, 0, 1, 1], dest: "x" }], VP);
  assert.deepEqual(got, [{ rect: [100, 88, 110, 100], dest: "cite.doe", url: null }, { rect: [10, 780, 60, 790], dest: null, url: "https://example.org/" }]);
});

test("去处是哪一点：没写明的取左边、上边", () => {
  assert.deepEqual(destPoint([0, { name: "XYZ" }, 72, 500, null], VP), [72, 300]);
  assert.deepEqual(destPoint([0, { name: "FitH" }, 500], VP), [0, 300]);
  assert.deepEqual(destPoint([0, { name: "Fit" }], VP), [0, 0]);
});

// 双栏的文献页：左栏两条，右栏一条
const BIB = [line("[1] Jane Doe. A synthetic", 100), line("study. 2020.", 112, 66, 200), line("[2] Mary Moe. Another", 128), line("synthetic study. 2021.", 140, 66, 200), line("[3] Pat Poe. On the right", 100, 310, 550), line("side. 2022.", 112, 326, 480)];

test("参考文献只取那一条，双栏时不混进另一栏", () => {
  assert.deepEqual(excerpt(BIB, "cite.doe", [50, 92], [], SIZE), [41, 93, 299, 125]); // 下一条就在 6 点之外，只留一半
  assert.deepEqual(excerpt(BIB, "cite.moe", [50, 120], [], SIZE), [41, 125, 299, 157]);
  assert.deepEqual(excerpt(BIB, "cite.poe", [310, 92], [], SIZE), box([310, 100, 550, 122]));
});

test("行距很紧时，不带上前后两条的半截字", () => {
  const tight = [line("[1] First entry", 100), line("[2] Second entry", 111), line("goes on. 2019.", 122, 66, 200), line("[3] Third entry", 133)];
  assert.deepEqual(excerpt(tight, "cite.b", [50, 110], [], SIZE), [41, 110.5, 299, 132.5]);
});

const TABLE = { kind: "table", bbox: [60, 300, 280, 420] }, EQ = { kind: "equation", bbox: [50, 200, 290, 230] };
test("图、表、公式取整个；章节取标题和开头几行，不被旁边的图带走", () => {
  const page = [line("3 Results", 270, 50, 130, 13), line("We report the numbers below and", 290), line("discuss them.", 302, 50, 120)];
  assert.deepEqual(excerpt(page, "table.2", [60, 296], [EQ, TABLE], SIZE), box(TABLE.bbox));
  assert.deepEqual(excerpt(page, "equation.1", [50, 188], [EQ, TABLE], SIZE), box(EQ.bbox));
  assert.deepEqual(excerpt(page, "section.3", [50, 265], [EQ, TABLE], SIZE), box([50, 270, 290, 312]));
});

test("居中的标题也带上，不串到另一栏；定理不带前一段的末行", () => {
  const page = [{ ...line("ends the left column.", 262, 50, 150), col: 1 }, { ...line("II. METHOD", 280, 140, 200), col: 1 }, { ...line("We follow the usual steps and", 296), col: 1 }, { ...line("on the right side", 274, 310, 550), col: 2 },
    { ...line("Theorem 2 (Toy). Every toy is", 330, 60), col: 1 }, { ...line("finite.", 342, 50, 80), col: 1 }, { ...line("and so it is done.", 318, 50, 140), col: 1 }];
  assert.deepEqual(excerpt(page.slice(0, 4), "section.2", [50, 271], [], SIZE), [41, 276, 299, 313]);
  assert.deepEqual(excerpt(page.slice(4), "theorem.2", [240, 306], [], SIZE), [41, 329, 299, 359]);
});

test("没认出来的公式：取这一栏里那一带零散的几段", () => {
  const page = [line("the loss is defined as", 180), line("L", 210, 120, 126), line("= a + b", 212, 130, 190), line("(3)", 211, 276, 290), line("where a is small and", 240), line("x", 211, 400, 420)];
  assert.deepEqual(excerpt(page, "equation.3", [50, 196], [], SIZE), box([50, 210, 290, 222]));
});

test("那一页没有文字：取下面一块，不超出页面", () => {
  assert.deepEqual(excerpt([], "page.9", [40, 760], [], SIZE), [31, 753, 600, 800]);
});
