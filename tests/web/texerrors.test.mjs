import assert from "node:assert/strict";
import { test } from "node:test";
import { plainly } from "../../prooftex/web/texerrors.js";

test("常见的 TeX 报错说成白话，带上是哪个命令、哪个文件", () => {
  assert.equal(plainly("Undefined control sequence.", "This is \\alll"), "没有 \\alll 这个命令，多半是拼错了，或者少加载了宏包");
  assert.equal(plainly("Undefined control sequence.", ""), "这里用了没有定义的命令，多半是拼错了，或者少加载了宏包");
  assert.equal(plainly("LaTeX Error: Environment thm undefined."), "没有 thm 这个环境，多半是拼错了，或者少加载了宏包");
  assert.equal(plainly("LaTeX Error: \\begin{table} on input line 12 ended by \\end{figure}."), "第 12 行的 \\begin{table} 和这里的 \\end{figure} 对不上");
  assert.equal(plainly("LaTeX Error: File `foo.sty' not found."), "找不到 foo.sty，这台电脑上可能没有装这个宏包");
  assert.equal(plainly("Package pdftex.def Error: File `fig/a.png' not found: using draft setting."), "找不到文件 fig/a.png");
  assert.equal(plainly("Missing $ inserted."), "数学符号没有放进 $…$ 里，或者漏了一个 $");
  assert.equal(plainly("Paragraph ended before \\textbf was complete."), "\\textbf 后面的大括号没有合上");
  assert.equal(plainly("Double superscript."), "连着写了两个上标，用大括号分清楚");
});

test("没有行号的失败也说得出原因", () => {
  assert.equal(plainly("Missing \\end{document}."), "稿件最后漏了 \\end{document}");
  assert.equal(plainly("File ended while scanning use of \\textbf ."), "\\textbf 后面的大括号没有合上");
  assert.equal(plainly("I can't write on file `main.pdf'."), "main.pdf 正被别的软件打开着，写不进去。关掉那个窗口再编译");
  assert.match(plainly("I was expecting a `,' or a `}'"), /漏了逗号/);
  assert.match(plainly('syntax error: at end of input, expected end of entry ("}" or ")")'), /大括号没有合上/);
  assert.equal(plainly('Package fontspec Error: The font "Foo Sans" cannot be found; this may be'), "这台电脑上没有“Foo Sans”这个字体");
  assert.match(plainly("找不到可执行文件：latexmk"), /找不到 latexmk/);
});

test("认不出的不乱说", () => {
  assert.equal(plainly("Package foo Error: Something nobody has seen."), "");
});
