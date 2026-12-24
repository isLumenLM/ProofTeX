import assert from "node:assert/strict";
import test from "node:test";
import { tokenize, wordDiff } from "../../prooftex/web/diff.js";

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
