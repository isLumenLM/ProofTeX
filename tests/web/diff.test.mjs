import assert from "node:assert/strict";
import test from "node:test";
import { changedIds, plainTex, readableDiff, sameRefs, share, tokenize, wordDiff } from "../../prooftex/web/diff.js";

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
