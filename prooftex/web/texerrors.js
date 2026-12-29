// 纯函数：把常见的 TeX 报错说成白话，并说明多半该怎么改。认不出的返回空，由界面照原样显示。
const MISSPELT = "多半是拼错了，或者少加载了宏包";
const RULES = [
  [/^Undefined control sequence/, (m, near) => { const c = near.match(/\\(?:[A-Za-z@]+\*?|.)\s*$/)?.[0].trim(); return `${c ? `没有 ${c} 这个命令` : "这里用了没有定义的命令"}，${MISSPELT}`; }],
  [/^LaTeX Error: Environment (\S+) undefined/, (m) => `没有 ${m[1]} 这个环境，${MISSPELT}`],
  [/\\begin\{([^}]*)\} on input line (\d+) ended by \\end\{([^}]*)\}/, (m) => `第 ${m[2]} 行的 \\begin{${m[1]}} 和这里的 \\end{${m[3]}} 对不上`],
  [/File `([^']+)' not found/, (m) => (/\.(sty|cls|def)$/.test(m[1]) ? `找不到 ${m[1]}，这台电脑上可能没有装这个宏包` : `找不到文件 ${m[1]}`)],
  [/^Missing \$ inserted/, () => "数学符号没有放进 $…$ 里，或者漏了一个 $"],
  [/^Missing [{}] inserted/, () => "大括号不成对"],
  [/^Extra \}, or forgotten \$/, () => "多了一个 }，或者漏了一个 $"],
  [/^(?:Extra \}|Too many \}'s)/, () => "多了一个 }"],
  [/^Argument of (\\\S+) has an extra \}/, (m) => `${m[1]} 后面多了一个 }`],
  [/^(?:Paragraph ended before|File ended while scanning use of) (\\\S+)/, (m) => `${m[1].replace(/\.$/, "")} 后面的大括号没有合上`],
  [/^Missing \\end\{document\}/, () => "稿件最后漏了 \\end{document}"],
  [/^Emergency stop: no legal/, () => "读到稿件末尾还没有结束，多半是前面有 \\iffalse 之类没有合上"],
  [/^I can't write on file `([^']+)'/, (m) => `${m[1]} 正被别的软件打开着，写不进去。关掉那个窗口再编译`],
  [/^I was expecting a `,' or a `\}'/, () => "这一条文献的格式不对，多半是上一行末尾漏了逗号，或者大括号没有合上"],
  [/^syntax error: at end of input/, () => "这里往前的一条文献，大括号没有合上"],
  [/^syntax error: found .* expected/, () => "这一条文献的格式不对，多半是上一行末尾漏了逗号，或者大括号没有合上"],
  [/^Repeated entry/, () => "有两条文献用了同一个引用名"],
  [/^(?:I'm|You're) missing (?:a field name|an entry type|a field part)/i, () => "这一条文献没有写完整"],
  [/^Cannot find '([^']+)'/, (m) => `找不到文献库 ${m[1]}`],
  [/^Could not find file '([^']+)'/, (m) => `找不到主文件 ${m[1]}`],
  [/^找不到可执行文件：(\S+)/, (m) => `这台电脑上找不到 ${m[1]}，先装好 TeX Live 再编译`],
  [/could not find the script engine '([^']+)'/, () => "latexmk 要用到 Perl，这台电脑上没有装"],
  [/The font "([^"]+)" cannot be found/, (m) => `这台电脑上没有“${m[1]}”这个字体`],
  [/requires either XeTeX or LuaTeX/, () => "这份稿件要用 XeLaTeX 或 LuaLaTeX 编译"],
  [/^Unable to load picture or PDF file '([^']+)'/, (m) => `图片 ${m[1]} 打不开，文件可能坏了`],
  [/^Misplaced alignment tab character/, () => "& 只用在表格和对齐的公式里，正文里要写成 \\&"],
  [/^Extra alignment tab has been changed/, () => "这一行的列数比表格规定的多"],
  [/^Misplaced \\(?:noalign|omit)/, () => "横线、合并单元格要放在一行的开头，上一行要以 \\\\ 结束"],
  [/^Double (super|sub)script/, (m) => `连着写了两个${m[1] === "super" ? "上" : "下"}标，用大括号分清楚`],
  [/^Display math should end with \$\$/, () => "独立的公式要以两个 $ 结尾"],
  [/^You can't use `macro parameter character #'/, () => "正文里的 # 要写成 \\#"],
  [/^Missing number, treated as zero/, () => "这里应当是一个数字或长度"],
  [/^Illegal unit of measure/, () => "长度后面要写单位，例如 cm 或 pt"],
  [/^LaTeX Error: Command (\\\S+) already defined/, (m) => `${m[1]} 已经定义过了`],
  [/perhaps a missing \\item/, () => "列表里漏了 \\item"],
  [/^LaTeX Error: Unicode character (\S+)/, (m) => `现在的编译设置排不出“${m[1]}”这个字符`],
  [/^LaTeX Error: Not in outer par mode/, () => "图和表不能放在表格、脚注或盒子里"],
  [/^LaTeX Error: Can be used only in preamble/, () => "这个命令只能写在 \\begin{document} 之前"],
  [/^LaTeX Error: Missing \\begin\{document\}/, () => "正文写到了 \\begin{document} 之前"],
  [/^LaTeX Error: There's no line here to end/, () => "这里没有可以结束的行，去掉多余的 \\\\"],
];

/** near 是 TeX 停下之前的那一截源码，用来说出是哪个命令。 */
export function plainly(message, near = "") {
  for (const [rx, say] of RULES) {
    const m = message.match(rx);
    if (m) return say(m, near);
  }
  return "";
}
