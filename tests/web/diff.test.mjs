import assert from "node:assert/strict";
import test from "node:test";
import { changedIds, ownSentence, plainMath, plainTex, readableDiff, readablePair, sameRefs, scripts, share, tokenize, wordDiff } from "../../prooftex/web/diff.js";

/** 上下标写成 ^{} 和 _{}，好比对。 */
const seen = (s) => scripts(s).map((x) => (x.at ? `${x.at === "sup" ? "^" : "_"}{${x.text}}` : x.text)).join("");

test("中英文混合切分", () => {
  assert.deepEqual(tokenize("all three 个数据集~\\ref{x}"),
    ["all", " ", "three", " ", "个", "数", "据", "集", "~", "\\ref", "{", "x", "}"]);
});

test("只标出变化的词", () => {
  const d = wordDiff("consistent across all three synthetic datasets.", "consistent across both synthetic datasets.");
  assert.deepEqual(d, [
    { op: "eq", text: "consistent across " },
    { op: "del", text: "all three" },
    { op: "ins", text: "both" },
    { op: "eq", text: " synthetic datasets." },
  ]);
});

test("数字改动与中文改动", () => {
  assert.deepEqual(wordDiff("Ours & 74.9 & 70.1", "Ours & 79.9 & 70.1").filter((p) => p.op !== "eq"),
    [{ op: "del", text: "74.9" }, { op: "ins", text: "79.9" }]);
  assert.deepEqual(tokenize("12,000.5 of 3.14, 2024. [1,2]"),
    ["12,000.5", " ", "of", " ", "3.14", ",", " ", "2024", ".", " ", "[", "1", ",", "2", "]"]);
  assert.deepEqual(wordDiff("显著提升", "提升").filter((p) => p.op !== "eq"), [{ op: "del", text: "显著" }]);
});

test("给人看的对比：改得很碎的连成一片，隔得远的还是分开", () => {
  const show = (a, b) => readableDiff(a, b).map((p) => `${{ eq: "", del: "-", ins: "+" }[p.op]}[${p.text}]`).join("");
  assert.equal(show("We propose a new method", "This paper gives a simple method"), "-[We propose a new]+[This paper gives a simple][ method]");
  assert.equal(show("consistent across all three synthetic datasets", "consistent across both synthetic datasets"), "[consistent across ]-[all three]+[both][ synthetic datasets]");
  assert.equal(show("Ours & 74.9 & 70.1 \\\\", "Ours & 79.9 & 71.3 \\\\"), "[Ours & ]-[74.9]+[79.9][ & ]-[70.1]+[71.3][ \\\\]"); // 表格各格不连
  assert.equal(show(plainTex("Ours & 74.9 & 70.1 \\\\"), plainTex("Ours & 79.9 & 71.3 \\\\")), "[Ours ␟ ]-[74.9]+[79.9][ ␟ ]-[70.1]+[71.3][ ]");
});

test("源码记号换成排出来的样子；引用命令换了要看得出来", () => {
  assert.equal(plainTex("up to 5\\% in Table~\\ref{tab:a} \\cite{x,y} and \\emph{this} --- ``so''"), "up to 5% in Table [tab:a] [x, y] and this — “so”");
  assert.equal(plainTex("see \\ref{a}", false), "see \\ref{a}");
  assert.equal(plainTex("AT\\&T & 74.9 & 70.1 \\\\"), "AT&T ␟ 74.9 ␟ 70.1 "); // 印出来的 & 和格与格之间的 & 不是一回事
  assert.equal(plainTex("a & 1 \\\\[2pt]\nb & 2 \\\\ c & 3 \\\\"), "a ␟ 1 \nb ␟ 2 \nc ␟ 3 ");
  assert.equal(plainTex("L &= x + y \\\\ &\\leq z"), "L = x + y \n\\leq z");
  assert.ok(sameRefs("see \\ref{a}", "see \\ref{b}") && !sameRefs("see \\ref{a}", "see \\cref{a}"));
});

test("给人读的样子：标题、图注、脚注、列表和公式", () => {
  assert.equal(seen(plainMath("$3 \\times 10^{-4}$")), "3 × 10^{−4}");
  assert.equal(seen(plainMath("L(\\theta) = \\frac{1}{N}\\sum_{i=1}^{N} \\ell(f_\\theta(x_i), y_i) + \\frac{\\lambda}{2} \\|\\theta\\|_2^2")), "L(θ) = 1/N ∑_{i=1}^{N} ℓ(f_{θ}(x_{i}), y_{i}) + λ/2 ‖θ‖_{2}^{2}");
  assert.equal(seen(plainMath("w_{x^{2}} + e^{-x^2} + a_{\\text{new}} + 2^{\\frac{1}{2}}")), "w_{x^2} + e^{−x^2} + a_{new} + 2^{1/2}");
  assert.equal(plainMath("a well-known $a-b$ and \\$5-6"), "a well-known a−b and \\$5-6");
  assert.equal(plainMath("y \\in \\{0,1\\}"), "y ∈ {0,1}");
  assert.deepEqual(readableDiff(...readablePair("$10^{-3}$ now", "$10^{-4}$ now")).map((x) => x.op + seen(x.text)), ["eq10", "del^{−3}", "ins^{−4}", "eq now"]);
  assert.equal(seen(plainMath("x \\in \\mathbb{R}^d, \\hat{y} = \\sqrt{a+b}")), "x ∈ ℝ^{d}, ŷ = √(a+b)");
  assert.deepEqual(readablePair("\\section{Method}\\label{sec:m}", "\\section{Method and training}\\label{sec:m}"), ["Method", "Method and training"]);
  assert.deepEqual(readablePair("separation.", "separation.\\footnote{Between \\emph{means}.}"), ["separation.", "separation.（脚注：Between means.）"]);
  assert.deepEqual(readablePair("", "\\item We provide code.\n"), ["", "• We provide code.\n"]);
  assert.deepEqual(readablePair("\\caption{Accuracy on data.}\\label{t}", "\\caption{Mean accuracy (\\%) on data.}\\label{t}"), ["Accuracy on data.", "Mean accuracy (%) on data."]);
});

test("给人读的样子不隐瞒改动：只改了记号、标签、标题级别时照原样；名字里的下划线不动", () => {
  for (const [a, b] of [["\\label{a}", "\\label{b}"], ["$x$", "x"], ["\\emph{x}", "x"], ["\\left( x \\right)", "( x )"], ["\\section{A}", "\\subsection{A}"]]) {
    const [x, y] = readablePair(a, b);
    assert.notEqual(x, y, a);
  }
  assert.deepEqual(readablePair("see \\cite{a_1} now", "see \\cite{a_1,b_2} then"), ["see [a_1] now", "see [a_1, b_2] then"]);
  assert.deepEqual(readablePair("\\includegraphics{fig_1}", "\\includegraphics{fig_2}"), ["\\includegraphics{fig_1}", "\\includegraphics{fig_2}"]);
  assert.deepEqual(readablePair("title = {A $x_1$}", "title = {B $x_1$}", { file: "r.bib" }), ["title = {A $x_1$}", "title = {B $x_1$}"]);
});

test("从长段落里截出来的片段：开头不留半个括号，改动本身不会被截掉", () => {
  assert.deepEqual(readablePair("}, but it is clear. Most of", "}, but it is clear. Because most of", { cut: true }), ["but it is clear. Most of", "but it is clear. Because most of"]);
  const [a, b] = readablePair("one two} three", "one four} three", { cut: true });
  assert.ok(a.includes("two") && b.includes("four"));
  assert.deepEqual(readablePair("rate of 5 epochs $", "rate of 8 epochs $"), ["rate of 5 epochs ", "rate of 8 epochs "]);
});

test("新旧两份列表：没变的沿用原来的对象，变了的找得出来", () => {
  const old = [{ id: "C1", body: "a", replies: [] }, { id: "C2", body: "b", replies: [{ id: 1 }] }], copy = () => JSON.parse(JSON.stringify(old));
  assert.equal(share(old, copy()), old); // 一处都没变：连列表也是原来的
  const now = copy();
  now[1].replies.push({ id: 2 });
  now.push({ id: "C3", body: "c", replies: [] });
  const got = share(old, now);
  assert.ok(got !== old && got[0] === old[0] && got[1] === now[1] && got[2] === now[2]);
  assert.deepEqual(changedIds(old, got), ["C2", "C3"]);
  assert.deepEqual(changedIds(got, old.slice(0, 1)), ["C2", "C3"]);
  assert.deepEqual(changedIds(old, old), []);
  assert.ok(share(old, copy().reverse()) !== old); // 只是换了次序，也算变了
  assert.deepEqual(share(undefined, now), now); // 第一次取来，没有旧的
});

test("新增与删除整段", () => {
  assert.deepEqual(wordDiff("", "new"), [{ op: "ins", text: "new" }]);
  assert.deepEqual(wordDiff("old", ""), [{ op: "del", text: "old" }]);
});

test("通用序列差异：公式等整体单元按键比较", async () => {
  const { diffSeq } = await import("../../prooftex/web/diff.js");
  const a = [{ k: "loss" }, { k: "$x$" }, { k: "small" }];
  const b = [{ k: "loss" }, { k: "$y$" }, { k: "small" }];
  const d = diffSeq(a, b, (t) => t.k).map((p) => `${p.op}:${p.item.k}`);
  assert.deepEqual(d, ["eq:loss", "del:$x$", "ins:$y$", "eq:small"]);
});

test("修改只带它所在的那句话", () => {
  const show = (a, b, cut) => {
    const r = ownSentence(readableDiff(...readablePair(a, b, { cut: cut[0] })), cut);
    return (r.cut[0] ? "…" : "") + r.parts.map((p) => ({ eq: p.text, del: `[-${p.text}-]`, ins: `{+${p.text}+}` })[p.op]).join("") + (r.cut[1] ? "…" : "");
  };
  assert.equal(show("clear.\nMost use a single seed. As a result, the differences may", "clear.\nMost use a single seed. The differences may", [true, true]), "[-As a result, the-]{+The+} differences may…"); // 上一句的尾巴不要
  assert.equal(show("by Doe et al. Smith (Fig. 3), we get 3.7 points. Then we", "by Doe et al. Smith (Fig. 3), we get 3.9 points. Then we", [true, true]), "…by Doe et al. Smith (Fig. 3), we get [-3.7-]{+3.9+} points."); // 缩写的点不是句尾
  assert.equal(show("前一句。这一句提高了 3.7 个点。后一句也", "前一句。这一句提高了 3.9 个点。后一句也", [true, true]), "这一句提高了 [-3.7-]{+3.9+} 个点。");
  assert.equal(show("First one. Third one goes on", "First one. Second one. Third one goes on", [true, true]), "{+Second one. +}"); // 整句加上的，不带别的话
  assert.equal(show("\\item We release a\ngenerator.\n\\item We measure", "\\item We release a big\ngenerator.\n\\item We measure", [false, true]), "• We release a {+big +}generator."); // 源码里的换行不带进来
  assert.equal(show("a & 1 \\\\\nb & 2 \\\\", "a & 1 \\\\\nb & 3 \\\\", [false, false]), "a \u241f 1 \nb \u241f [-2-]{+3+} "); // 表格照原样
});
