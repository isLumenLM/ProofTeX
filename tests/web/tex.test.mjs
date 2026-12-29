import assert from "node:assert/strict";
import { test } from "node:test";
import { inked } from "../../prooftex/web/tex.js";

const of = (s, kind, bib) => inked(s, bib).filter((p) => p.kind === kind).map((p) => p.text);

test("正文是正文，命令、括号、引用和注释分开；拼起来一字不差", () => {
  const s = "We \\textbf{run} it~\\cite{doe2020} at 5\\% of $n$.% 备注 {\nNext \\begin{itemize}\\item a\\end{itemize}";
  assert.equal(inked(s).map((p) => p.text).join(""), s);
  assert.deepEqual(of(s, "note"), ["% 备注 {"]);
  assert.deepEqual(of(s, "bad"), []);
  assert.ok(of(s, "").includes("run") && of(s, "mark").some((t) => t.includes("\\cite{doe2020}")));
});

test("没有配对的花括号标出来", () => {
  const bad = (s) => { let at = 0; return inked(s).flatMap((p) => { const k = at; at += p.text.length; return p.kind === "bad" ? [k] : []; }); };
  assert.deepEqual(bad("We \\textbf{follow the \\emph{rule}."), [10]);
  assert.deepEqual(bad("One} two {three}"), [3]);
  assert.deepEqual(bad("A \\{ b \\} and % { in a comment\n{ok}"), []);
  assert.deepEqual(bad("{{"), [0, 1]);
});

test("文献库：条目名、字段名是标记，内容是正文", () => {
  const s = "@article{doe2020,\n  author = {Doe, Jane},\n  title  = {A {Toy} study\n}";
  assert.equal(inked(s, true).map((p) => p.text).join(""), s);
  assert.ok(of(s, "", true).some((t) => t.includes("Doe, Jane")));
  assert.ok(of(s, "mark", true).some((t) => t.includes("author =")));
  assert.equal(of(s, "bad", true).length, 1);
  const t = "@article{a,\n  title = {Toy,\n  year = {2020}\n}\n@book{b,\n  title = {B}\n}", parts = inked(t, true), k = parts.findIndex((p) => p.kind === "bad");
  assert.equal(parts.slice(0, k).map((p) => p.text).join("").split("\n").length, 2, "标在漏了右括号的那一项");
  assert.equal(of(t, "bad", true).length, 1);
});
