import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeLineRects } from "../../prooftex/web/geometry.js";
import { allMatches, byEnds, restOnPage, squash, tidy, withGaps } from "../../prooftex/web/text.js";

test("查找忽略空白、换行和大小写，并能对应回原文位置", () => {
  const { text, map } = squash(["The Loss ", "is\n de", "fined"]);
  assert.equal(text, "thelossisdefined");
  const [k] = allMatches(text, squash(["is defined"]).text);
  assert.deepEqual(map[k], [1, 0]);
  assert.deepEqual(map[k + 8], [2, 4]);
});

test("宽松比较：单词在行末断开的地方变了也找得到", () => {
  const { text, map } = squash(["the clas-", "sifier is well\u2010tuned"], true);
  assert.equal(text, "theclassifieriswelltuned");
  assert.deepEqual(map[7], [1, 0]);
  assert.equal(squash(["well-tuned"]).text, "well-tuned"); // 不宽松时照原样
});

test("修订稿里夹着删去的字：整句仍然找得到，取夹得最少的那处", () => {
  const page = squash(["Run 1 shows clearly indicates that the value stays stable."]).text, want = squash(["Run 1 clearly indicates that the value stays stable."]).text;
  assert.deepEqual(withGaps(page, want), [0, page.length]);
  assert.equal(withGaps(page, "somethingelseentirely"), null);
  const twice = `${want.slice(0, 20)}xx${want.slice(20)}${want.slice(0, 20)}yyyyyy${want.slice(20)}`;
  assert.deepEqual(withGaps(twice, want), [0, want.length + 2]);
});

test("另画上去的重音放回字母头上；网址、温度、撇号不动", () => {
  assert.equal(tidy("where ¯cs and ¯ ct are averages, ˆθ is it"), "where c̄s and c̄t are averages, θ̂ is it");
  assert.equal(tidy("Andr´e, Garc´ıa, M¨uller, Erd˝os, vari`ete, ˚Angstr¨om, Curac¸ao"), "André, García, Müller, Erdős, variète, Ångström, Curaçao");
  assert.equal(tidy("example.org/˜doe at 25 ˚C, it´s `a' x˜1"), "example.org/˜doe at 25 ˚C, it´s `a' x˜1");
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

test("公式部件的先后变了：凭开头、结尾和用到的字认出整句", () => {
  const S = (t) => t.replace(/\s/g, "").toLowerCase();
  const text = S("The first case is easy. When t in R and jSt = 1 hold in one, the bound logx/n is tight. When t in R and jSt = 1 hold in two, the bound logx/n is tight. Done.");
  const hit = byEnds(text, S("When t in R and Sjt = 1 hold in two, the bound log/xn is tight."));
  assert.equal(text.slice(...hit), S("When t in R and jSt = 1 hold in two, the bound logx/n is tight."));
  assert.equal(byEnds(text, S("When t in R and Sjt = 1 hold in ten, the bound of the other paper is loose.")), null);
  assert.equal(byEnds(text, S("too short")), null);
});
