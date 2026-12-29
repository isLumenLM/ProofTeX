import assert from "node:assert/strict";
import { test } from "node:test";
import { isOwn, mentions, mentionsOn, spoken, targets, whereTo } from "../../prooftex/web/refs.js";

const said = (text) => mentions(text).map((m) => `${m.kind} ${m.num} “${text.slice(m.from, m.to)}”`);
const line = (text, y, x0 = 60, x1 = 290, col = 1, h = 10) => ({ text, x0, x1, y0: y, y1: y + h, h, col, left: x0 });
const SIZE = [600, 800], page = (num, lines, objects = []) => ({ num, lines, objects, size: SIZE });

test("认出图、表、公式、章节和定理的编号；一次提到好几个的，各算各的", () => {
  assert.deepEqual(said("As Fig. 3 and Table II show, Eq. (4) holds in Section III-B."), ["figure 3 “Fig. 3”", "table II “Table II”", "equation 4 “Eq. (4)”", "section III-B “Section III-B”"]);
  assert.deepEqual(said("See Figs. 2 and 5a, Theorem 1.2, and Appendix A."), ["figure 2 “Figs. 2”", "figure 5a “5a”", "theorem 1.2 “Theorem 1.2”", "section A “Appendix A”"]);
  assert.deepEqual(said("combining (2) with (3), while (1) lists the cases"), ["equation 2 “(2)”", "equation 3 “(3)”"]);
  assert.deepEqual(said("方法见第 2 节，结果见图1和表 2，由式(3)可得，将 (4) 代入"), ["section 2 “第 2 节”", "figure 1 “图1”", "table 2 “表 2”", "equation 3 “式(3)”", "equation 4 “(4)”"]);
});

test("别人论文里的图、普通的词和数字不算", () => {
  assert.deepEqual(said("Figure 3 of [12] and Table 2 in Smith et al. (2020)"), ["cite 12 “12”", "by 2020 “Smith et al. (2020)”"]);
  assert.deepEqual(said("[12, Fig. 3] gives it"), ["cite 12 “12”"]);
  assert.deepEqual(said("The figures improve, tables turn, and sections follow in 2020; attention 3"), []);
});

test("批注和回复里的说法：第二节、第 3 页、式子 (2)；随口说的数字不算", () => {
  const got = (text) => spoken(text).map((m) => `${m.kind} ${m.num} “${text.slice(m.from, m.to)}”`);
  assert.deepEqual(got("和第二节重复了，见第十二章、第 3 页和式子 (2)"), ["section 2 “第二节”", "section 12 “第十二章”", "page 3 “第 3 页”", "equation 2 “式子 (2)”"]);
  assert.deepEqual(got("Moved to page 4; see Table 1 on p. 2."), ["page 4 “page 4”", "table 1 “Table 1”", "page 2 “p. 2”"]);
  assert.deepEqual(got("一共 3 页，改了 2 处，降低 4.9 点；第 3 段、第 2 句也改了"), []);
});

test("引用：编号制的逐个算，作者年份制的认出作者和各个年份", () => {
  assert.deepEqual(said("shown in [3, 7–9]"), ["cite 3 “3”", "cite 7 “7”", "cite 9 “9”"]);
  assert.deepEqual(said("(Doe and Roe, 2019, 2021a,b; Øster et al., 2020)"), ["by 2019 “Doe and Roe, 2019”", "by 2021a “2021a”", "by 2021b “b”", "by 2020 “Øster et al., 2020”"]);
  const [m] = mentions("Doe and Roe (2019) argue");
  assert.deepEqual([m.who, m.many, m.num], [["Doe", "Roe"], false, "2019"]);
});

test("折成两行的也认得出，两半都算；另一栏的不接", () => {
  const got = mentionsOn([line("as argued by Smith et al.,", 100), line("2020) and others", 112), line("shown in Fig.", 124), line("3 lists", 100, 310, 540, 2)]);
  assert.deepEqual(got.map((m) => [m.kind, m.num, m.spans]), [["by", "2020", [{ line: 0, from: 13, to: 26 }, { line: 1, from: 0, to: 4 }]]]);
});

const FIG = { kind: "figure", bbox: [320, 80, 540, 200] }, EQ = { kind: "equation", bbox: [100, 300, 240, 320] };
const PAPER = [
  page(1, [line("Figure 1 shows the curve, see (1) and [2].", 60), line("The model is", 285), line("y = ax", 304, 120, 200), line("(1)", 305, 276, 290), line("2 Method", 340, 60, 130, 1, 13), line("We follow [1] here.", 360),
    line("Figure 1: A synthetic curve.", 185, 325, 530, 2), line("Theorem 1. Every toy is finite.", 230, 310, 540, 2)], [FIG, EQ]),
  page(2, [line("References", 60, 60, 120), line("[1] J. Doe. Toy classifiers. 2020.", 80), line("[2] R. Roe. Imaginary domains.", 100), line("Annals of Nothing, 2019.", 111, 74), line("[3] M. Moe. Notes. 2021.", 125)]),
];
const T = targets(PAPER, [{ no: "2", page: 1, x: 60, y: 338 }]);

test("找到编号指的地方：图连同图注，公式连同编号，文献只取一条", () => {
  const at = (text, k = 0) => whereTo(mentions(text)[k], T);
  assert.deepEqual([at("Fig. 1").page, at("Fig. 1").rect], [1, [311, 73, 549, 207]]);
  assert.deepEqual(at("Eq. (1)").rect, [91, 293, 299, 327]);
  assert.deepEqual([at("Section 2").page, at("Section 2").mark], [1, [60, 340]]);
  assert.deepEqual(at("Theorem 1").mark, [310, 230]);
  assert.deepEqual([at("[2]").page, at("[2]").rect.map(Math.round)], [2, [51, 95, 299, 123]]); // 紧挨着的前后两条不带进来
  assert.equal(at("Fig. 1b"), at("Fig. 1")); // 分图看整个图
  assert.equal(at("Fig. 9"), null);
  const ieee = targets([page(1, [line("TABLE II", 100, 150, 200), line("INVENTED NUMBERS.", 112, 130, 220)], [{ kind: "table", bbox: [100, 98, 250, 180] }])], [{ no: "III", page: 1, x: 60, y: 300 }]);
  assert.deepEqual([whereTo(spoken("表 2")[0], ieee)?.page, whereTo(spoken("第三节")[0], ieee)?.page, whereTo(spoken("第 4 节")[0], ieee)], [1, 1, null]); // IEEE 用罗马数字编号，说的时候写成阿拉伯数字
  assert.equal(at("[0, 1]"), null); // 是区间，不是文献
});

test("图注、文献条目自己的编号不算提到", () => {
  const own = (p, i) => { const l = PAPER[p - 1].lines, [m] = mentionsOn(l).filter((q) => q.spans[0].line === i); return isOwn(whereTo(m, T), T, p, l[i], m.spans[0].from); };
  assert.equal(own(1, 6), true);
  assert.equal(own(2, 2), true);
  assert.equal(own(1, 0), false); // “Figure 1 shows …”正好排在行首
});

test("没有编号的参考文献：按第一作者和年份找，“et al.”取作者多的那条", () => {
  const refs = [line("References", 60, 60, 120), line("Doe, J., 2020. Toy classifiers and where", 80), line("to find them.", 92, 74), line("Doe, J., Roe, R., Poe, P., 2020. A longer list.", 106), line("Moe, M., Doe, J., 2021a. Notes.", 120), line("Moe, M., Doe, J., 2021b. More notes.", 134)];
  const all = targets([page(1, refs)]), find = (text, k = 0) => whereTo(mentions(text)[k], all)?.mark[1];
  assert.equal(find("(Doe, 2020)"), 80);
  assert.equal(find("Doe et al. (2020)"), 106);
  assert.deepEqual([find("(Moe and Doe, 2021a,b)"), find("(Moe and Doe, 2021a,b)", 1)], [120, 134]);
  assert.equal(find("(Roe, 2020)"), 106);
  assert.equal(find("(Nobody, 2020)"), undefined);
});
