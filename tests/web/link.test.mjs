import assert from "node:assert/strict";
import test from "node:test";
import { changesFor, handledIds } from "../../prooftex/web/link.js";

const h = (id, old, now, restore, old_text) => ({ id, file: "a.tex", old_lines: old, new_lines: now, restore, old_text });
const c = (line, text, status = "needs_confirm", end = line) => ({ anchor: { file: "a.tex", line_start: line, line_end: end, selected_text: text, locate_status: status } });
const ids = (x) => x.map((y) => y.id);

test("从提交说明取出处理过的批注", () => {
  assert.deepEqual([...handledIds([{ body: "C001: 已改\nC0012：也改了\n见 C003" }, { body: "" }, {}])], ["C001", "C0012"]);
});

test("同一行有几处修改时，只对应改到所选文字的那处", () => {
  const hs = [h("D1", [4, 4], [6, 6], "all three", "across all three synthetic"), h("D2", [4, 4], [6, 6], "very ", "is very good"), h("D3", [9, 9], [11, 11], "x", "x")];
  assert.deepEqual(ids(changesFor(c(4, "all three synthetic datasets"), hs)), ["D1"]);
  assert.deepEqual(ids(changesFor(c(4, "整段都要改"), hs)), ["D1", "D2"]); // 对不上文字：这一行的都算
  assert.deepEqual(ids(changesFor(c(11, "x", "ok"), hs)), ["D3"]); // 原文还在的批注，行号是现在的
  assert.deepEqual(ids(changesFor(c(20, "y"), hs)), []);
  assert.deepEqual(changesFor({ anchor: null }, hs), []); // 整篇批注
});

test("整段删除和新增", () => {
  assert.deepEqual(ids(changesFor(c(5, "旧段落"), [h("D1", [5, 6], [5, 4], "旧段落\n", "旧段落\n")])), ["D1"]);
  assert.deepEqual(ids(changesFor(c(5, "一句话", "ok"), [h("D1", [5, 4], [5, 5], "", "")])), ["D1"]);
});
