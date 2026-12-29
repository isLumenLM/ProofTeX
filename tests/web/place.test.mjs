import assert from "node:assert/strict";
import { test } from "node:test";
import { FORMULA, groupLines } from "../../prooftex/web/lines.js";
import { mentions, rank, rankBelow, startOn } from "../../prooftex/web/place.js";

const line = (text, y, x0 = 50, x1 = 290) => ({ text, x0, x1, y0: y, y1: y + 10 });
// 双栏的一页：先左栏后右栏；一段从左栏底接到右栏顶
const PAGE = [line("The estimator is simple. A second", 60), line("network tracks the bias.", 72), line("Another paragraph begins at the", 700), line("bottom of the column and goes on", 60, 310, 550), line("here until it ends. The last one.", 72, 310, 550)];

test("找到原文从哪一行开始；单词在行末断开、换了大小写也认得", () => {
  assert.deepEqual(startOn(PAGE, "A second network tracks the bias."), { line: 0, from: 25 });
  assert.deepEqual(startOn(PAGE, "Another paragraph begins at the bottom of the col-umn"), { line: 2, from: 0 });
  assert.equal(startOn(PAGE, "Not in this page at all"), null);
  assert.equal(startOn([line("the same words here", 60), line("the same words here", 80)], "the same words"), null); // 有好几处：说不准
  assert.equal(startOn(PAGE, ""), null);
});

test("修订稿里夹着删去的字；句子没排完、接到下一页", () => {
  const revised = [line("Run 1 shows clearly indicates that the value", 60), line("stays stable.", 72)];
  assert.equal(startOn(revised, "Run 1 clearly indicates that the value stays stable."), null);
  assert.deepEqual(startOn(revised, "Run 1 clearly indicates that the value stays stable.", { gaps: true }), { line: 0, from: 0 });
  const cut = [line("Before. The gap remains small when the", 700)];
  assert.equal(startOn(cut, "The gap remains small when the noise level is doubled."), null);
  assert.deepEqual(startOn(cut, "The gap remains small when the noise level is doubled.", { part: true }), { line: 0, from: 8 });
});

test("开头是公式时，从后面第一段够长的文字认起", () => {
  assert.deepEqual(startOn(PAGE, `${FORMULA} and ${FORMULA} network tracks the bias.`), { line: 1, from: 0 });
  assert.ok(mentions(PAGE, "network tracks the bias") && !mentions(PAGE, "somewhere else entirely"));
});

test("阅读次序：左栏底在右栏顶之前；图表排在它上面那一行之后", () => {
  const order = [[50, 60, 290, 70], [50, 700, 290, 710], [310, 60, 550, 70], [310, 72, 550, 82]].map((r) => rank(PAGE, r));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(rank(PAGE, [200, 60, 290, 70]) > rank(PAGE, [60, 60, 120, 70])); // 同一行里靠右的在后
  const figure = rank(PAGE, [50, 300, 290, 400]);
  assert.ok(figure > rank(PAGE, [250, 72, 290, 82]) && figure < rank(PAGE, [50, 700, 290, 710]));
  assert.ok(rank([], [0, 0, 10, 10]) < 0);
});

test("从某个高度往下，接着读到的是哪一行", () => {
  assert.ok(rankBelow(PAGE, 65) < rank(PAGE, [50, 60, 290, 70]) && rankBelow(PAGE, 400) > rank(PAGE, [50, 72, 290, 82]));
  assert.ok(rankBelow(PAGE, 400) < rank(PAGE, [50, 700, 290, 710]));
  assert.ok(rankBelow(PAGE, 9999) > rank(PAGE, [310, 72, 550, 82]));
});

test("右栏最顶上的图表排在左栏之后，不跟着通栏的标题", () => {
  const row = (text, y, x0, x1) => ({ x0, y0: y, x1, y1: y + 10, text });
  const page = groupLines([row("A wide title across the page", 30, 100, 500), ...Array.from({ length: 12 }, (_, i) => row(`Left column text line ${i}`, 60 + i * 12, 50, 290)), ...Array.from({ length: 8 }, (_, i) => row(`Right column text line ${i}`, 108 + i * 12, 310, 550))], 600);
  const table = rank(page, [310, 60, 550, 100]);
  assert.ok(table > rank(page, [50, 192, 290, 202]), "左栏末行之后");
  assert.ok(table < rank(page, [310, 108, 550, 118]), "右栏首行之前");
  assert.ok(rank(page, [50, 200, 290, 260]) < rank(page, [310, 108, 550, 118]), "左栏最底下的图仍在右栏之前");
});
