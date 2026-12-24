import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeLineRects } from "../../prooftex/web/geometry.js";
import { allMatches, restOnPage, squash } from "../../prooftex/web/text.js";

test("查找忽略空白、换行和大小写，并能对应回原文位置", () => {
  const { text, map } = squash(["The Loss ", "is\n de", "fined"]);
  assert.equal(text, "thelossisdefined");
  const [k] = allMatches(text, squash(["is defined"]).text);
  assert.deepEqual(map[k], [1, 0]);
  assert.deepEqual(map[k + 8], [2, 4]);
});

test("没有内容时不匹配；重复出现时全部找到", () => {
  assert.deepEqual(allMatches("abc", ""), []);
  assert.deepEqual(allMatches("ababab", "ab"), [0, 2, 4]);
});

test("双栏的两栏不合并成一整行", () => {
  const r = [[50, 10, 280, 20], [310, 10, 540, 20]];
  assert.equal(mergeLineRects(r, 0.5, 20).length, 2);
  assert.equal(mergeLineRects(r).length, 1);
});

test("句子跨页：取出落在相邻页上的部分", () => {
  const a = ["Some earlier text.", "The gap remains small when the", "7"], b = ["Running header", "noise level is doubled. Next one.", "8"];
  const s = "The gap remains small when the noise level is doubled.";
  assert.deepEqual(restOnPage(s, a, b, 1), [{ line: 1, from: 0, to: 23 }]);
  assert.deepEqual(restOnPage(s, b, a, -1), [{ line: 1, from: 0, to: 30 }]);
  assert.deepEqual(restOnPage("Some earlier text.", a, b, 1), []); // 没有跨页
});

test("断开处不在行末、行首时不标，免得标到别处相同的字", () => {
  assert.deepEqual(restOnPage("The gap is small.", ["The gap is wide."], ["It is small."], 1), []);
  assert.deepEqual(restOnPage("Before the break and the", ["Before the break"], ["we say and the rest"], 1), []);
});
