import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeLineRects } from "../../prooftex/web/geometry.js";
import { allMatches, byEnds, restOnPage, squash, tidy, withGaps, acrossPages, places, searchable } from "../../prooftex/web/text.js";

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

test("全文查找：词中间不跨空格，行末断开的词、小型大写、弯引号和重音照样找得到", () => {
  const show = (page, parts, want, edits) => places(page, want, edits).map((spans) => spans.map(([a, z]) => { const x = page.map[a], y = page.map[z - 1]; return x[0] === y[0] ? parts[x[0]].slice(x[1], y[2]) : `${parts[x[0]].slice(x[1])}|${parts[y[0]].slice(0, y[2])}`; }).join("+"));
  const at = (parts, want, edits, ends = parts.map(() => true)) => show(searchable(parts, ends), parts, want, edits);
  assert.deepEqual(at(["runs with errors in the optimi-", "sation of the model"], "the"), ["the", "the"]);
  assert.deepEqual(at(["runs with errors in the optimi-", "sation of the model"], "optimisation"), ["optimi-|sation"]);
  assert.deepEqual(at(["a single", "seed is used"], "single seed"), ["single|seed"]);
  assert.deepEqual(at(["a single", "seed is used"], "eseed"), []);
  assert.deepEqual(at(["I. I NTRODUCTION"], "introduction"), ["I NTRODUCTION"]);
  assert.deepEqual(at(["the model’s “gap” by André and Andr´e"], "model's \"gap\""), ["model’s “gap”"]);
  assert.deepEqual(at(["the model’s “gap” by André and Andr´e"], "andre"), ["André", "Andr´e"]);
  assert.deepEqual(at(["an eﬃcient 𝑥 state-of-the-art"], "efficient x state of the art"), ["eﬃcient 𝑥 state-of-the-art"]);
  assert.deepEqual(at(["一种简单的估计", "方法"], "估计方法"), ["估计|方法"]);
  assert.deepEqual(at(["aa aaa"], ""), []);
});

test("修订稿里，删去的字夹在中间也找得到整句，只标要找的字", () => {
  const parts = ["because every experiment can experiments can be repeated many timescheaply on a machine, in the model"], page = searchable(parts);
  const edits = [{ parts: ["every experiment can", "experiments can", "many times", "cheaply"], sides: ["because every experiment can be repeated many times on a machine", "because experiments can be repeated cheaply on a machine"] }];
  const read = (want, e = edits) => places(page, want, e).map((spans) => spans.map(([a, z]) => parts[0].slice(page.map[a][1], page.map[z - 1][2])));
  assert.deepEqual(read("because experiments can be repeated cheaply on a"), [["because", "experiments can be repeated", "cheaply on a"]]);
  assert.deepEqual(read("every experiment can be repeated many times on a machine"), [["every experiment can", "be repeated many times", "on a machine"]]);
  assert.deepEqual(read("experiments can be repeated cheaply"), [["experiments can be repeated", "cheaply"]]);
  assert.deepEqual(read("because experiments can", []), []);
  assert.deepEqual(read("machine, in model"), []);
});

test("跨页的一句：认前一页的行末和后一页的行首，隔着页码、脚注和页眉也行", () => {
  const P = (lines) => searchable(lines, lines.map(() => true)), one = ["We show that the loss is", "bounded by the opti-", "1 A footnote of this page.", "12"], two = ["SHORT TITLE", "misation error in all cases.", "Then we stop."];
  const read = (want, a = one, b = two) => { const pages = [P(a), P(b)], hit = acrossPages(...pages, want); return hit && hit.map(([k, z], i) => { const m = pages[i].map, s = [a, b][i]; return s.slice(m[k][0], m[z - 1][0] + 1).map((l, n, all) => l.slice(n ? 0 : m[k][1], n === all.length - 1 ? m[z - 1][2] : undefined)).join(" "); }); };
  assert.deepEqual(read("bounded by the optimisation error"), ["bounded by the opti", "misation error"]);
  assert.deepEqual(read("we can also be sure of it", ["so we can also"], ["be sure of it now"]), ["we can also", "be sure of it"]);
  assert.equal(read("bounded by the footnote"), null);
  assert.equal(read("loss is bounded by"), null); // 整句都在同一页上，不归这里管
  assert.equal(read("alsobe sure of", ["so we can also"], ["be sure of it now"]), null);
});
