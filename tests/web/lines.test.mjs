import test from "node:test";
import assert from "node:assert/strict";
import { closest, findSentence, groupLines, headFoot, linkLines, nearestBox, paragraphs, sentenceAt, sentences, sentenceEnds, twoColumns, raised } from "../../prooftex/web/lines.js";

const row = (text, y, x0 = 72, x1 = 300, h = 10) => ({ x0, y0: y, x1, y1: y + h, text });
const cut = (t) => { let a = 0; return sentenceEnds(t).map((e) => { const s = t.slice(a, e).trim(); a = e; return s; }); };
const pick = (rows, i, w = 372, skip) => sentenceAt(groupLines(rows, w), i, skip).text;

test("断句：缩写、小数、引用编号不算句末", () => {
  assert.deepEqual(cut("We use e.g. Adam, see Fig. 2 and Eq. (1). It gives 3.5 points. Smith et al. agree [1]. Done!"),
    ["We use e.g. Adam, see Fig. 2 and Eq. (1).", "It gives 3.5 points.", "Smith et al. agree [1].", "Done!"]);
  assert.deepEqual(cut("本文提出方法。结果为 3.5，更好！（见表 1。）下一句没有写完"), ["本文提出方法。", "结果为 3.5，更好！", "（见表 1。）", "下一句没有写完"]);
});

test("点在文字之间的空白处，取同一行里最近的文字", () => {
  const rows = [row("left piece", 100, 72, 150), row("right piece", 100, 156, 300), row("  ", 100, 150, 156), row("short end.", 112, 72, 120), row("other column", 104, 330, 500)];
  assert.equal(nearestBox(rows, 151, 105), 0); // 两段之间的缝
  assert.equal(nearestBox(rows, 155, 105), 1);
  assert.equal(nearestBox(rows, 60, 104), 0); // 左页边
  assert.equal(nearestBox(rows, 250, 118), 3); // 段落最后一行的右侧
  assert.equal(nearestBox(rows, 100, 111), 0); // 行间
  assert.equal(nearestBox(rows, 100, 700), 3); // 页面底部
  assert.equal(nearestBox([], 1, 1), -1);
});

test("整行不是完整句子时，向前后扩展", () => {
  const rows = [row("First one ends. The second sentence starts", 100), row("here and goes on to the next", 112), row("line. Third sentence is short.", 124)];
  assert.equal(pick(rows, 1), "The second sentence starts here and goes on to the next line.");
  assert.equal(pick(rows, 0), "First one ends. The second sentence starts here and goes on to the next line.");
  assert.equal(pick(rows, 2), "The second sentence starts here and goes on to the next line. Third sentence is short.");
});

test("行末断开的单词接上；中文行之间不加空格", () => {
  assert.equal(pick([row("We test exam-", 100), row("ples now.", 112)], 0), "We test examples now.");
  assert.equal(pick([row("这一句很长需要", 100), row("换行才能写完。", 112)], 0), "这一句很长需要换行才能写完。");
});

test("到新段落、标题、公式为止", () => {
  const rows = [row("Some heading", 60, 72, 160, 14), row("A sentence without a stop", 100), row("body", 112, 72, 100), row("New paragraph begins", 124, 87), row("and ends.", 136)];
  assert.equal(pick(rows, 1), "A sentence without a stop body");
  assert.equal(pick(rows, 4), "New paragraph begins and ends.");
  const f = [row("The loss is defined as", 100), row("L = x + y", 112, 150, 220), row("where x is given.", 124)];
  assert.equal(pick(f, 0, 372, (l) => l.x0 === 150 && "figure"), "The loss is defined as where x is given.");
});

test("双栏：左栏底接右栏顶，跳过脚注，不混到另一栏", () => {
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push(row(`Left line number ${i} is complete.`, 100 + i * 12, 72, 300), row(`Right line number ${i} is complete.`, 100 + i * 12, 311, 540));
  rows[10] = row("The last left sentence goes", 160, 72, 300);
  rows[1] = row("over to the right. Then more.", 100, 311, 540);
  rows.push(row("1 A footnote in small type that is long.", 200, 72, 300, 8));
  const lines = groupLines(rows, 612), i = lines.findIndex((l) => l.text.startsWith("The last left"));
  assert.equal(sentenceAt(lines, i).text, "The last left sentence goes over to the right.");
  assert.equal(sentenceAt(lines, 1).text, "Left line number 1 is complete.");
});

test("上标、下标归到所在的行", () => {
  const lines = groupLines([row("the value x", 100, 72, 130), { x0: 130, y0: 98, x1: 134, y1: 104, text: "2" }, row("is large.", 100, 137, 180), row("Next line is here now.", 112)], 612);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, "the value x2 is large.");
});

const EQ = (l) => l.x0 === 150 && "equation";
test("句子被独立公式隔开：公式和后半句一起选中；公式后另起一句时到公式为止", () => {
  const f = (after) => [row("Earlier text ends. The loss is defined as", 100, 72, 270), row("L = x + y", 118, 150, 220), row(after, 136, 72, 280)];
  const lines = groupLines(f("where x is given. More text here."), 372);
  for (const i of [0, 2]) {
    const s = sentenceAt(lines, i, EQ);
    assert.equal(s.text, i ? "The loss is defined as 〔公式〕 where x is given. More text here." : "Earlier text ends. The loss is defined as 〔公式〕 where x is given.");
    assert.deepEqual(s.spans.filter((x) => x.formula).map((x) => x.line), [1]);
  }
  assert.equal(pick(f("We now turn to it."), 0, 372, EQ), "Earlier text ends. The loss is defined as 〔公式〕");
  assert.equal(pick(f("We now turn to it."), 2, 372, EQ), "We now turn to it.");
});

test("整块缩进的摘要、列表：不会一行就断；列表符号不算在内", () => {
  const abs = [row("Body text one is here.", 40), row("Body text two is here.", 52), row("Body text three is.", 64), row("Body text four is.", 76),
    row("The abstract is indented on", 120, 100, 280), row("every line and it still", 132, 100, 280), row("reads on.", 144, 100, 150)];
  assert.equal(pick(abs, 5), "The abstract is indented on every line and it still reads on.");
  const list = [row("• First item wraps over", 100, 82), row("two lines.", 112, 92, 140), row("• Second item", 124, 82, 150), row("• Third item", 136, 82, 150)];
  assert.equal(pick(list, 1), "First item wraps over two lines.");
  assert.equal(pick(list, 2), "Second item");
});

test("审稿行号里的“1”比别的数字窄，照样去掉", () => {
  const rows = Array.from({ length: 12 }, (_, i) => [row(`line number ${"abcdefghijkl"[i]} of the text`, 100 + i * 12), row(String(i + 1), 103 + i * 12, 50, i ? 56 : 53, 6)]).flat();
  assert.ok(groupLines(rows, 372).every((l) => /^line number/.test(l.text)));
});

test("双倍行距和审稿行号", () => {
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(row(i % 2 ? "over to the next line." : "This sentence goes", 100 + i * 24), row(String(i + 1), 100 + i * 24, 40, 50));
  assert.equal(pick(rows, 4), "This sentence goes over to the next line.");
});

test("跨页：越过页眉页脚接到下一页", () => {
  const a = groupLines([row("Short one.", 688), row("The sentence at the bottom", 700), row("7", 740, 180, 186)], 372).map((l) => ({ ...l, page: 1 }));
  const b = groupLines([row("RUNNING HEAD OF PAPER", 40, 120, 250), row("continues on the next page. New one", 80), row("is here.", 92, 72, 110)], 372).map((l) => ({ ...l, page: 2 }));
  assert.equal(sentenceAt([...a, ...b], 1).text, "The sentence at the bottom continues on the next page.");
  assert.equal(sentenceAt([...a, ...b], 4).text, "The sentence at the bottom continues on the next page. New one is here.");
});

test("指着某个字时，只取那个字所在的一句；不指时取整行", () => {
  const l = groupLines([row("First one goes", 100), row("over here. Second one", 112), row("ends there.", 124, 72, 130)], 372);
  const at = (k) => sentenceAt(l, 1, undefined, undefined, k).text;
  assert.equal(at(2), "First one goes over here.");
  assert.equal(at(14), "Second one ends there.");
  assert.equal(at(null), "First one goes over here. Second one ends there.");
});

test("一行被拆成小段的单栏文字不当成双栏；参考文献整条选中", () => {
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push(row(i % 2 ? "换行才能" : "这一句很长", 100 + i * 14, 72, 183), row(i % 2 ? "写完。" : "需要", 100 + i * 14, 187, i % 2 ? 260 : 300));
  assert.equal(pick(rows, 0), "这一句很长 需要换行才能 写完。");
  assert.equal(pick([row("[3] A. Smith. A title.", 100), row("In Proc. of X, 2019.", 112, 90, 200), row("[4] B. Other.", 124, 72, 160)], 1), "[3] A. Smith. A title. In Proc. of X, 2019.");
});

test("全文分段：段落跨栏跨页连成一段，去掉页眉页脚、公式、图表内容和参考文献", () => {
  const page = (num, rows) => groupLines(rows, 372).map((l) => ({ ...l, page: num }));
  const foot = (n) => row(String(n), 700, 180, 190), head = row("A toy paper", 40, 150, 220);
  const lines = [
    ...page(1, [head, row("1 Introduction", 80, 72, 160, 14), row("The first paragraph runs over two full lines", 110), row("and it ends here.", 122, 72, 150),
      row("The second paragraph is long and continues on", 134, 84), row("the next page because this one is full of", 146), foot(1)]),
    ...page(2, [head, row("text. It also ends.", 80, 72, 160), row("x = y + z", 110, 150, 220), row("Figure 1: A toy caption that is long enough to", 200), row("fill two lines.", 212, 72, 130), row("axis label", 240, 100, 140), foot(2)]),
    ...page(3, [head, row("References", 80, 72, 130, 14), row("[1] A. Author. A toy reference. 2020.", 110), row("A Proofs", 200, 72, 120, 14), row("The appendix has one more sentence.", 230), foot(3)]),
  ];
  const kind = (l) => (l.page !== 2 ? "" : l.y0 === 110 ? "equation" : l.y0 >= 200 && l.y0 < 260 ? "figure" : "");
  const got = paragraphs(lines, kind);
  assert.deepEqual(got.map((p) => p.text), ["1 Introduction", "The first paragraph runs over two full lines and it ends here.",
    "The second paragraph is long and continues on the next page because this one is full of text. It also ends.",
    "Figure 1: A toy caption that is long enough to fill two lines.", "References", "A Proofs", "The appendix has one more sentence."]);
  assert.deepEqual(got[2].boxes.map((b) => b.page), [1, 2]);
  assert.deepEqual(got.filter((p) => p.heading).map((p) => p.text), ["1 Introduction", "References", "A Proofs"]);
});

test("全文分段：特别长的一段在句子之间分开，一个字不少", () => {
  const lines = Array.from({ length: 5 }, (_, p) => groupLines(Array.from({ length: 40 }, (_, k) => row(`words number ${"abcde"[p]} ${k} go on and end. More text of the same`, 60 + k * 12)), 372).map((l) => ({ ...l, page: p + 1 }))).flat();
  const got = paragraphs(lines);
  assert.ok(got.length > 2 && got.every((p) => p.text.length <= 3000 && /^(words|More)/.test(p.text)));
  assert.equal(got.map((p) => p.text).join(" "), lines.map((l) => l.text).join(" "));
  for (const p of got) { // 每一份的位置是它自己的那几行，不都标在段首
    const [b] = p.boxes, first = lines.find((l) => l.page === b.page && Math.abs(l.y1 - b.foot) < 0.01);
    assert.ok(first.text.includes(p.text.slice(0, 20)), `${p.text.slice(0, 30)} / ${first.text}`);
  }
  assert.ok(got.every((p) => p.of === got[0].of));
});

test("分句、按大意找句子：修订稿里夹着删去的字也认得出", () => {
  assert.deepEqual(sentences("One is here [1]. Two e.g. this. 三在这里。"), ["One is here [1].", "Two e.g. this.", "三在这里。"]);
  assert.equal(closest(["Observation one clearly indicates shows stable values.", "Another line about colours."], "Observation one shows stable values."), 0);
  assert.equal(closest(["Run 1 clearly indicates shows that the value stays stable over time.", "Run 2 shows that the value stays stable over time."], "Run 1 shows that the value stays stable over time."), 0); // 只差一个数字的相似句子
  assert.equal(closest(["Nothing alike"], "completely different words"), -1);
  const lines = groupLines([row("First one ends. The second sentence starts", 100), row("here and goes on. Third is short.", 112)], 372);
  assert.deepEqual(findSentence(lines, 0, linkLines(lines), "The second sentence starts here and goes on.").map((s) => lines[s.line].text.slice(s.from, s.to)), ["The second sentence starts", "here and goes on."]);
});

test("单栏页面上有大表：不当成双栏；表题、表下说明取完整", () => {
  const rows = [row("Table 2", 60, 72, 110), row("Scores of all systems on the three benchmarks, reported in percentage", 72, 72, 470), row("under one sealed evaluation.", 84, 72, 210)];
  for (let i = 0; i < 20; i++) for (let k = 0; k < 9; k++) rows.push(row(k ? `${i}.${k}4` : "Method", 104 + i * 12, 72 + k * 48, 72 + k * 48 + 24));
  rows.push(row("Note: R abbreviates Recall. The score uses exponent", 350, 72, 340), row("= 0.50; macro is unweighted here", 350, 342, 490), row("per concept, and bold marks the best.", 362, 72, 280));
  const lines = groupLines(rows, 560).map((l) => ({ ...l, page: 1 }));
  assert.deepEqual(paragraphs(lines, () => "table").map((p) => p.text), [
    "Table 2 Scores of all systems on the three benchmarks, reported in percentage under one sealed evaluation.",
    "Note: R abbreviates Recall. The score uses exponent = 0.50; macro is unweighted here per concept, and bold marks the best."]);
});

test("认出双栏稿：两栏各有不少行才算", () => {
  const left = Array.from({ length: 20 }, (_, i) => row(`Left column text number ${i} goes here now`, 60 + i * 12, 50, 290)), right = Array.from({ length: 20 }, (_, i) => row(`Right column text number ${i} goes here now`, 60 + i * 12, 310, 550));
  assert.ok(twoColumns(groupLines([...left, ...right], 612)));
  assert.ok(!twoColumns(groupLines(left.map((r) => ({ ...r, x1: 550 })), 612)));
  assert.ok(!twoColumns([]));
});

test("双栏稿的末页，右栏只有几行也分得开；表格里的数字列不算", () => {
  const left = Array.from({ length: 30 }, (_, i) => row(`left column text number ${i} goes on and on`, 60 + i * 12, 54, i % 5 === 4 ? 200 : 296.5));
  const right = [row("the last entry ends here", 60, 316, 520), row("on two short lines.", 72, 316, 420)];
  const got = groupLines([...left, ...right], 612);
  assert.deepEqual(got.filter((l) => l.col === 2).map((l) => l.text), ["the last entry ends here", "on two short lines."]);
  assert.equal(got.findIndex((l) => l.col === 2), 30); // 先读完左栏
  assert.ok(groupLines([...left.map((r) => ({ ...r, x1: r.x1 + 240 })), row("12", 440, 560, 572)], 612).every((l) => !l.col)); // 单栏
  assert.ok(groupLines([...left.map((r) => ({ ...r, text: "9.60 10.20 10.80", x0: 220, x1: 296.5 })), row("a note that is beside the table", 60, 316, 520)], 612).every((l) => !l.col));
});

test("行首的加粗符号和行尾先成行、中间后补：仍是一行；页脚分两截时都去掉", () => {
  const one = groupLines([row("resolves the failure modes", 100, 300, 500, 10), row("2", 101, 72, 77), row("x 2 Quadrants.", 101, 80, 200), row("Figure 3 shows how it", 100, 203, 298)], 560);
  assert.deepEqual(one.map((l) => l.text), ["2 x 2 Quadrants. Figure 3 shows how it resolves the failure modes"]);
  const pages = [1, 2, 3].flatMap((n) => groupLines([row(`Body words number ${"abc"[n]} fill the page here.`, 100, 72, 490), row("A. Author: Preprint submitted", 700, 72, 220), row(`Page ${n} of 3`, 700, 440, 490)], 560).map((l) => ({ ...l, page: n })));
  assert.ok(paragraphs(pages).every((p) => p.text.startsWith("Body")));
});

test("上一段说完、下面空开一些的同字号小标题，不并进上一段", () => {
  const lines = groupLines([row("The first paragraph fills the whole measure of this column and", 100), row("then goes on to fill the second line of the same column too and", 112), row("ends early here.", 124, 72, 140), row("A. Details of the method", 140, 72, 170), row("Another paragraph fills the whole measure of this column again", 154), row("and it needs a second line as well to show the usual line gap", 166)], 372);
  assert.equal(linkLines(lines)[2].to, -1);
});

test("引文里的上下标：按字号和高低还原，对不上或有歧义时照原样", () => {
  const small = (text, y, x0, x1) => ({ x0, y0: y, x1, y1: y + 7, text });
  const lines = groupLines([row("a rate of 10", 100, 72, 130), small("−3", 97.5, 130, 140), row("and gap μ", 100, 146, 190), small("2", 97.5, 190, 194), small("1", 104.5, 190, 194), row("is large here.", 100, 200, 270), row("Another line with x2 in it.", 112, 72, 270)], 372);
  const seen = (s) => s.replace(/\ue010/g, "^").replace(/\ue011/g, "_");
  assert.equal(seen(raised("rate of 10 −3 and gap μ21 is", lines)), "rate of 10^−^3 and gap μ^2_1 is");
  assert.equal(raised("not on this page", lines), "not on this page");
  assert.equal(raised("2", lines), "2"); // 一处是上标，一处不是
  assert.equal(raised("Another line", lines), "Another line");
  assert.equal(seen(raised("rate of 10−3 〔公式〕", lines)), "rate of 10^−^3 〔公式〕");
});

test("根号、求和号的文字框比字形高出一截，仍归到它所在的那一行", () => {
  const sum = { x0: 200, y0: 105, x1: 210, y1: 115, text: "∑" }, root = { x0: 260, y0: 117, x1: 268, y1: 127, text: "√" };
  const lines = groupLines([row("Three cases are listed. When", 100), row("we have", 112, 72, 195), sum, row("equal to one and the bound", 112, 213, 372), row("which is at most", 124, 72, 255), root, row("n it is tight.", 124, 270, 372)], 612);
  assert.deepEqual(lines.map((l) => l.text), ["Three cases are listed. When", "we have ∑ equal to one and the bound", "which is at most √ n it is tight."]);
});

test("缩写后面跟罗马数字、字母编号时不断句；大写字母是符号时照常断句", () => {
  const cut = (t) => sentenceEnds(t).length;
  assert.equal(cut("The protocol is given in Sec. II and in App. B of the paper."), 1);
  assert.equal(cut("See the results (Tab. IV). They agree with Ref. [3] in part."), 2);
  assert.equal(cut("Let f be Lipschitz with constant L. Then the bound holds."), 2);
  assert.equal(cut("The method of J. Doe is used."), 1);
  assert.equal(cut("Is it faster? No. In fact it is slower."), 3);
});

test("页码、页眉、页脚认得出来；正文的首行末行不会误认", () => {
  const body = [row("Body text begins here", 100), row("and goes on for a while", 112), row("until the last line.", 124)];
  const off = (rows, others = [], kind) => { const lines = groupLines(rows, 372); return headFoot(lines, rows, others.map((r) => groupLines(r, 372)), kind).map((l) => l.text).sort(); };
  assert.deepEqual(off([...body, row("12", 700, 180, 190)]), ["12"]);
  assert.deepEqual(off([...body, row("– iv –", 700, 180, 200)]), ["– iv –"]);
  assert.deepEqual(off([row("2", 50, 72, 77), row("A. Author and B. Author", 50, 110, 250), ...body]), ["2 A. Author and B. Author"]); // 页码和作者名在同一行
  assert.deepEqual(off([row("Toy classifiers", 50, 120, 250), ...body, row("7", 700, 180, 185)], [[row("Toy classifiers", 50, 120, 250), row("Another page", 100)]]), ["7", "Toy classifiers"]);
  assert.deepEqual(off([row("1", 54, 50, 53, 6), row("A Synthetic Title", 50, 120, 250), ...body]), []); // 标题旁边的行号不是页码
  assert.deepEqual(off(body), []);
  assert.deepEqual(off(body, [[row("Another first line", 100), row("Another last line", 124)]]), []);
  assert.deepEqual(off([...body, row("1", 140, 180, 185)], [], (l) => l.text === "1"), []); // 公式里的数字
});

test("行末的连字符：单词本来就有的保留，排版时断开的去掉", () => {
  assert.equal(pick([row("We beat the state-of-", 100), row("the-art baseline here.", 112)], 0), "We beat the state-of-the-art baseline here.");
  assert.equal(pick([row("We tune hyper-", 100), row("parameters by hand. The hyper-parameters matter.", 112)], 0), "We tune hyper-parameters by hand.");
  assert.equal(pick([row("We tune hyper-", 100), row("parameters by hand.", 112)], 0), "We tune hyperparameters by hand.");
  assert.equal(pick([row("By the Cauchy-", 100), row("Schwarz inequality it holds.", 112)], 0), "By the Cauchy-Schwarz inequality it holds.");
  assert.equal(pick([row("We compare with ResNet-", 100), row("50 on both sets.", 112)], 0), "We compare with ResNet-50 on both sets.");
  assert.equal(pick([row("ProofTeX is small and Proof-", 100), row("TeX is fast.", 112)], 0), "ProofTeX is small and ProofTeX is fast.");
});

test("折行恰好以破折号开头：不是列表", () => {
  assert.equal(pick([row("In this part we discuss some more", 100), row("— briefly — the limits of the work.", 112)], 0), "In this part we discuss some more — briefly — the limits of the work.");
});
