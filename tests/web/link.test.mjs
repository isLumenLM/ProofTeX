import assert from "node:assert/strict";
import test from "node:test";
import { changesFor, handledIds, sameChange, sameHunks } from "../../prooftex/web/link.js";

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

test("重新对比后按内容找回每处修改", () => {
  const h = (id, old_text, new_text, file = "a.tex") => ({ id, file, old_text, new_text }), ids = (m) => [...m].map(([a, b]) => `${a.id}>${b.id}`).sort().join(" ");
  const old = [h("D1", "a", "b"), h("D2", "the", "a"), h("D3", "x", "y"), h("D4", "the", "a")];
  assert.equal(ids(sameHunks(old, [h("D1", "the", "a"), h("D2", "x", "y"), h("D3", "the", "a")])), "D2>D1 D3>D2 D4>D3", "少了一处，其余跟着重新编号");
  const left = [h("D1", "a", "b"), h("D2", "x", "y"), h("D3", "the", "a")];
  assert.equal(ids(sameHunks(old, left, (x) => x.id === "D2")), "D1>D1 D3>D2 D4>D3", "内容相同的两处撤回了前一处，留下的是后一处");
  assert.equal(ids(sameHunks([h("D1", "x", "y")], [h("D1", "x", "z")])), "D1>D1", "又改写了一遍的还是同一处");
  assert.equal(ids(sameHunks([h("D1", "x", "y")], [h("D1", "x", "z")], () => true)), "", "撤回的不会对到别处");
  assert.equal(ids(sameHunks([h("D1", "", "y")], [h("D1", "", "z")])), "", "新增的文字没有旧文字可对，不猜");
  assert.equal(ids(sameHunks([h("D1", "x", "y")], [h("D1", "x", "y", "b.tex")])), "", "别的文件里的不算");
});

test("同一行旁边那处撤回后，前后文变长了也认得出", () => {
  const at = (id, before, was, now, after) => ({ id, file: "a.tex", old_text: before + was + after, new_text: before + now + after, new_char: 100, span: [100 + before.length, 100 + before.length + now.length], restore: was });
  const short = at("D2", " and ", "small", "tiny", " ones."), long = at("D1", "We use big sets and ", "small", "tiny", " ones.");
  assert.ok(sameChange(short, long));
  assert.ok(!sameChange(short, at("D1", " or ", "small", "tiny", " ones.")), "别处同样的改动不算");
  assert.ok(!sameChange(short, at("D1", " and ", "small", "minor", " ones.")), "又改写过的不算同样的改动");
  assert.equal(sameHunks([at("D1", "We use ", "large", "big", " sets"), short], [long]).get(short), long);
});
