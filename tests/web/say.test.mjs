import assert from "node:assert/strict";
import test from "node:test";
import { gist, legible, scripts } from "../../prooftex/web/diff.js";
import { blocks, inline, oneLine } from "../../prooftex/web/say.js";

const seen = (s) => scripts(s).map((x) => (x.at ? `${x.at === "sup" ? "^" : "_"}{${x.text}}` : x.text)).join("");
const show = (list) => list.map((x) => (x.t ? `<${x.t}>${x.spans ? show(x.spans) : seen(x.text)}</>` : x.text)).join("");
const kinds = (s) => blocks(s).map((b) => b.kind).join(" ");

test("回复里的公式、代码和加粗认得出来", () => {
  assert.equal(show(inline("差别在 $\\lambda$，和 `weight_decay` 一致，用**第二种 $x_1$**")), "差别在 <math>λ</>，和 <code>weight_decay</> 一致，用<b>第二种 <math>x_{1}</></>");
  assert.equal(show(inline("\\(a \\le b\\) 与 *very* 好")), "<math>a ≤ b</> 与 <em>very</> 好");
  assert.equal(show(inline("$\\begin{matrix} a \\\\ b \\end{matrix}$")), "<code>\\begin{matrix} a \\\\ b \\end{matrix}</>"); // 排不出来的照原样
});

test("普通的字不被当成记号", () => {
  for (const s of ["一共 $5 和 $10 两种", "a*b*c 和 2 * 3 * 4", "把 \\ref{tab:a} 改成 \\cref{tab:a}", "\\$5$ 和 \\$6", "snake_case_name", "a ** b ** c", "没写完的 `代码", "**没写完"]) assert.equal(show(inline(s)), s);
  for (const s of ["1.5 倍", "-5 度", "#1 审稿人", "a | b", "2020. 年"]) assert.deepEqual([kinds(s), blocks(s)[0].spans[0].text], ["p", s]);
});

test("列表、小标题、代码块、表格和单独成行的公式", () => {
  const b = blocks("给两个改法：\n\n1. 第一种\n   接着写\n2. 第二种\n  - 细节\n\n### 建议\n选 **1**\n```latex\n  \\frac{a}{b}\n    x\n```\n要改就说一声");
  assert.equal(b.map((x) => x.kind).join(" "), "p gap li li li gap head p code p");
  assert.deepEqual(b.filter((x) => x.kind === "li").map((x) => [x.mark, x.deep, show(x.spans)]), [["1.", 0, "第一种\n接着写"], ["2.", 0, "第二种"], ["", 1, "细节"]]);
  assert.equal(b[8].text, "\\frac{a}{b}\n  x");
  assert.deepEqual(blocks("| 改法 | 好 |\n|---|:-:|\n| 1 | $x$ |\n后面")[0].rows.map((r) => r.map(show)), [["改法", "好"], ["1", "<math>x</>"]]);
  assert.equal(kinds("所以\n$$\nx^2\n$$\n完"), "p math p");
  assert.equal(kinds("没写完 \n$$ x"), "p");
  assert.equal(kinds("- 甲\n\n- 乙\n\n\n\n完"), "li li gap p");
  assert.equal(kinds("```\n没写完的代码"), "code");
  assert.deepEqual(blocks(""), []);
});

test("连成一行时没有记号", () => {
  assert.equal(oneLine("好的：\n\n- 用 **第二种**\n- 写成 $x_{12}^2$\n\n1. 完"), "好的： 用 第二种 写成 x_12^2 1. 完");
  assert.ok(oneLine("写成 $x_1$", true).includes("\ue0111")); // 记号留着，页面上排成下标
});

test("批注整个公式、图、表时写明是哪一个；写不清楚时不写", () => {
  assert.equal(seen(gist("\\begin{equation}\\label{eq:a}\nL = \\frac{1}{N}\\sum_i x_i \\nonumber\n\\end{equation}")), "L = 1/N\u2009∑_{i} x_{i}");
  assert.equal(seen(gist("\\begin{align*}\na &= b^2 \\\\\nc &= d\n\\end{align*}")), "a = b^{2} c = d");
  assert.equal(gist("\\[ x \\]"), "x");
  assert.equal(gist("\\begin{table}[h]\n\\caption[短]{Accuracy (\\%) on \\emph{toy} data.}\\label{t}\n\\end{table}"), "表：Accuracy (%) on toy data.");
  assert.equal(gist("\\begin{figure*}\n\\includegraphics[width=1cm]{img/loss_1.pdf}\n\\end{figure*}"), "图：loss_1.pdf");
  for (const s of ["普通的一段", "", null, "\\begin{table}\\end{table}", "\\begin{equation}\\begin{pmatrix} a \\end{pmatrix}\\end{equation}"]) assert.equal(gist(s), "");
});

test("引文里的源码换成排出来的样子，论文里选的字照原样", () => {
  assert.equal(seen(legible("improve accuracy \\cite{doe2020toy}, but $x_1$")), "improve accuracy [doe2020toy], but x_{1}");
  for (const s of ["The gap is 5% -- stable", "f_1 and x^2 in the PDF", "cost $5"]) assert.equal(legible(s), s);
});
