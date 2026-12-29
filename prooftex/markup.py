"""修订稿：用 latexdiff 把改动写进正文再编译，删除的文字带删除线，新增的文字带下划线，和 Word 的修订一样。

只改写有改动的 .tex，放在编译输出目录下的单独文件夹，靠 TEXINPUTS 优先读到；稿件本身不动。
修订稿的行号与稿件不同，这里建立行号对应，之后在修订稿上定位、写批注与在原 PDF 上完全一样。
"""
from __future__ import annotations

import difflib
import json
import os
import re
import shutil
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path

from prooftex import build as bld
from prooftex import importer, patch, vcs, versions
from prooftex.db import sha256_bytes
from prooftex.errors import ProofTeXError
from prooftex.paths import file_lock
from prooftex.pdfinfo import page_sizes
from prooftex.synctex import SyncTeX

DIR = importer.OURS  # 位于编译输出目录下
VERSION = 11  # 标记方式变了就加一，旧的缓存随之作废
KEEP = 4  # 每次编译保留最近几份修订稿（取舍过程中会产生多份）

PREAMBLE = r"""\RequirePackage{color}
\makeatletter
\providecommand\DIFaddcolor{\color[rgb]{0.07,0.42,0.24}}
\providecommand\DIFdelcolor{\color[rgb]{0.72,0.12,0.16}}
@LINES@
\newif\ifDIFcell
\protected\def\DIFcells{\global\DIFcelltrue}\protected\def\DIFcellsend{\global\DIFcellfalse}
\providecommand\DIFaddtex[1]{{\protect\DIFaddcolor\ifmmode#1\else\ifDIFcell#1\else\protect\DIFul{#1}\fi\fi}}
\providecommand\DIFdeltex[1]{{\protect\DIFdelcolor\ifmmode\text{\protect\DIFst{\ensuremath{#1}}}\else\protect\DIFst{#1}\fi}}
\providecommand\texorpdfstring[2]{#1}
\providecommand\text[1]{\mbox{#1}}
\providecommand\DIFadd[1]{\texorpdfstring{\DIFaddtex{#1}}{#1}}
\providecommand\DIFdel[1]{\texorpdfstring{\DIFdeltex{#1}}{}}
\providecommand\DIFaddbegin{}\providecommand\DIFaddend{}
\providecommand\DIFdelbegin{}\providecommand\DIFdelend{}
\providecommand\DIFmodbegin{}\providecommand\DIFmodend{}
\providecommand\DIFaddFL[1]{\DIFadd{#1}}\providecommand\DIFdelFL[1]{\DIFdel{#1}}
\providecommand\DIFaddbeginFL{}\providecommand\DIFaddendFL{}
\providecommand\DIFdelbeginFL{}\providecommand\DIFdelendFL{}
@POS@
\makeatother
"""
# 画线的宏包按引擎选：ulem 不会给中文断行，长句会冲出页边
LINES = r"""\@ifpackageloaded{xeCJK}{\RequirePackage{xeCJKfntef}%
  \long\def\DIFul#1{\CJKunderline[format=\DIFaddcolor]{#1}}\long\def\DIFst#1{\CJKsout[format=\DIFdelcolor]{#1}}%
}{\ifdefined\directlua \RequirePackage{lua-ul}\long\def\DIFul#1{\underLine{#1}}\long\def\DIFst#1{\strikeThrough{#1}}%
  \else \RequirePackage[normalem]{ulem}\long\def\DIFul#1{\uline{#1}}\long\def\DIFst#1{\sout{#1}}\fi}"""
# 每处标记的首尾在页面上的坐标，输出页面时写进日志。SyncTeX 只到行，遇到摘要、致谢这类收起来换个地方排的内容还会记错行
POS = r"""\ifdefined\pdfsavepos\let\DIFsave\pdfsavepos\let\DIFx\pdflastxpos\let\DIFy\pdflastypos
\else\ifdefined\savepos\let\DIFsave\savepos\let\DIFx\lastxpos\let\DIFy\lastypos\fi\fi
\ifdefined\DIFsave\ifdefined\ReadonlyShipoutCounter\else\let\DIFsave\@undefined\fi\fi
\ifdefined\DIFsave
  \protected\def\DIFpos#1#2{\ifmmode\else@LEAVE@\fi\DIFsave\write-1{DIFP:#1:#2:\the\ReadonlyShipoutCounter:\the\DIFx:\the\DIFy}}
\else\protected\def\DIFpos#1#2{}\fi
\protected\long\def\DIFmark#1#2#3{{#1\DIFpos{#2}{1}#3\DIFpos{#2}{2}}}
\long\def\DIFaddN#1#2{\DIFtyped{\texorpdfstring{\DIFmark{\DIFaddcolor}{#1}{\DIFaddtex{#2}}}{#2}}{\DIFadd{#2}}}
\long\def\DIFdelN#1#2{\DIFtyped{\texorpdfstring{\DIFmark{\DIFdelcolor}{#1}{\DIFdeltex{#2}}}{}}{\DIFdel{#2}}}
\def\DIFtyped{\ifx\protect\@typeset@protect\expandafter\@firstoftwo\else\expandafter\@secondoftwo\fi}"""  # 写进目录、页眉的那一份不记
PLAIN = r"\long\def\DIFul#1{#1}\long\def\DIFst#1{#1}"  # 画线与某些宏包冲突时只用颜色

_LISTINGS = re.compile(r"%DIF COLORLISTINGS PREAMBLE.*?\\lstset\{extendedchars=\\true,inputencoding=utf8\}\n?", re.S)
_DEL = re.compile(r"\\DIFdelbegin(?:FL)?\b.*?\\DIFdelend(?:FL)?\b ?", re.S)
_DIF = re.compile(r"\\DIF[A-Za-z]+\b ?|%DIF.*|[{}\s]")
_CJK = "\u3400-\u9fff\uf900-\ufaff"
_SPLIT = re.compile(  # 删A增B 共同的一两个汉字 删C增D：汉字逐字比较的碎片，合成一处更好读
    r"\\DIFdelbegin \\DIFdel\{([^{}\\\n]*)\}\\DIFdelend \\DIFaddbegin \\DIFadd\{([^{}\\\n]*)\}\\DIFaddend "
    rf"([{_CJK}]{{1,2}})"
    r"\\DIFdelbegin \\DIFdel\{([^{}\\\n]*)\}\\DIFdelend \\DIFaddbegin \\DIFadd\{([^{}\\\n]*)\}\\DIFaddend ")
_DOT_INPUT = re.compile(r"(\\(?:input|include|subfile)\s*\{)\./")
_diffs: dict[str, str] = {}  # latexdiff 的结果：逐处取舍时只有一个文件会变，其余不必重算
_MARK = re.compile(r"(?<=\S) (?=\\DIF(?:add|del)begin(?:FL)? )")
_MARK_CJK = re.compile(r"(?<=[^\x00-\x7f])(?=\\DIF(?:add|del)begin(?:FL)? )")  # 汉字和标记之间没有空格
_MARK_END = re.compile(r"(\\DIF(?:add|del)end(?:FL)?) (?=\S)")
_INNER = r"(?:(?!\n[ \t]*\n)[^{}\\%])*?"  # 没有命令、注释和空行的一段文字
_FROM_STOP = re.compile(  # 上一句[。这一句]。
    rf"\\DIF(del|add)begin \\DIF\1\{{([.!?;])([ \n])({_INNER}[^{{}}\\%\s])\}}\\DIF\1end \2(?:(?=\n)| (?=\S))")
_FROM_SAME = re.compile(  # The [A. The ]B.
    rf"(?:^|(?<=[.!?;] ))([^{{}}\\\n%.!?;]{{1,60}}?) \\DIF(del|add)begin \\DIF\2\{{({_INNER}[.!?;])([ \n])\1 \}}\\DIF\2end (?=\S)", re.M)
_TAIL_LINE = re.compile(r"^([^%\n]*[!-\[\]-~])\n\}(?=\\DIF(?:add|del)end(?:FL)?\b)", re.M)
_TAIL = re.compile(r"(?<=[!-\[\]-~])( +)\}(?=\\DIF(?:add|del)end(?:FL)?\b)")  # 标记末尾的空格；“\\ ”是排版命令，不算
_WHOLE = re.compile(r"\\(?:includegraphics\b|begin\{(?:figure|table|tabular|equation|align|gather|multline|tikzpicture)\b)")
_NUMBERED = re.compile(r"\\DIF(add|del)(?:FL)?\{")
_AT = re.compile(r"^DIFP:(\d+):([12]):(\d+):(-?\d+):(-?\d+)$", re.M)
_failed: dict[str, str] = {}  # 排不出来的修订稿：本次运行内不再重试


def _text(data: bytes) -> str:
    return data.decode("utf-8-sig").replace("\r\n", "\n")


def join_split(s: str) -> str:
    while True:
        n = _SPLIT.sub(lambda m: rf"\DIFdelbegin \DIFdel{{{m[1]}{m[3]}{m[4]}}}\DIFdelend "
                                 rf"\DIFaddbegin \DIFadd{{{m[2]}{m[3]}{m[5]}}}\DIFaddend ", s)
        if n == s:
            return s
        s = n


def trim_marks(s: str) -> str:
    """标记末尾的空格挪到标记外面：排出来一样宽，但线只划到字，不会拖到下一个词。
    整句增删时，latexdiff 常标错半句：“上一句[。这一句]。”“The [A. The] B.”。挪成标这一句自己，读起来才是一句；文字和行数都不变。"""
    s = _FROM_STOP.sub(r"\2\3\\DIF\1begin \\DIF\1{\4\2} \\DIF\1end ", s)
    s = _FROM_SAME.sub(lambda m: rf"\DIF{m[2]}begin \DIF{m[2]}{{{m[1]} {m[3]}}} \DIF{m[2]}end " + ("\n" if m[4] == "\n" else "") + m[1] + " ", s)
    return _TAIL.sub(r"}\1", _TAIL_LINE.sub(r"\1}\n", s))


_BOX, _BOX_END = r"\mbox{%DIFAUXCMD", r"}\hskip0pt%DIFAUXCMD"


def _unbox(rows: list[str]) -> tuple[list[str], set[int]]:
    """latexdiff 把新增的 \\cite 包进 \\mbox 并拆成三行。还原到第一行，才能和稿件的那一行对上。返回 (各行, 被并走的行)。"""
    rows, taken = list(rows), set()
    for i in range(len(rows)):
        if i in taken:
            continue
        j = i
        while rows[i].endswith(_BOX):
            end = next((k for k in range(j + 1, min(j + 8, len(rows) - 1)) if rows[k].endswith(_BOX_END)), None)
            if end is None:
                break
            rows[i] = rows[i][:-len(_BOX)] + " ".join(rows[j + 1:end + 1])[:-len(_BOX_END)] + rows[end + 1]
            taken.update(range(j + 1, end + 2))
            j = end + 1
    return rows, taken


def line_map(marked: str, new: str) -> tuple[list[int], list[bool]]:
    """修订稿每一行对应稿件的第几行（均从 1 起），以及这一行是否只含删除的内容。"""
    only_del = "\0"
    # 删除的内容换成占位符，保留换行，行号才对得上
    body = _DEL.sub(lambda m: only_del + m[0].count("\n") * ("\n" + only_del), marked)
    a = []
    lines, taken = _unbox(body.split("\n"))
    for i, ln in enumerate(lines):
        if i in taken:
            a.append("\1")
            continue
        t = _DIF.sub("", ln.replace(only_del, ""))
        # 只有标记、没有文字的行不参与配对，否则会和稿件里的空行配上，后面跟着错位
        a.append(only_del if not t and only_del in ln else "\2" if not t and ln.strip() else t)
    b = [_DIF.sub("", ln) for ln in new.split("\n")]
    out: list[int | None] = [None] * len(a)
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag == "insert":
            continue
        rows = [i for i in range(i1, i2) if a[i] not in (only_del, "\1", "\2")]
        for k, i in enumerate(rows):
            if tag == "equal":
                out[i] = j1 + (i - i1)
            elif tag == "replace":
                out[i] = min(j1 + k, j2 - 1)
    for i in sorted(taken):
        out[i] = out[i - 1]
    follow = len(b) - 1  # 只有删除内容的行、latexdiff 加的行：归到后面最近的一行
    for i in range(len(a) - 1, -1, -1):
        if out[i] is None:
            out[i] = follow
        follow = out[i]
    return [x + 1 for x in out], [t == only_del for t in a]


def break_marks(marked: str, lmap: list[int], gone: list[bool]) -> tuple[str, list[int], list[bool]]:
    """在每处标记前后换行（空格换成换行，排版不变）：SyncTeX 只精确到行，一段一行的稿件才能分清段内各处。"""
    text, m, g = [], [], []
    for ln, n, x in zip(marked.split("\n"), lmap, gone):
        parts = [ln]
        if (_MARK.search(ln) or _MARK_CJK.search(ln)) and not re.search(r"(?<!\\)%", ln):
            # 没有空格的地方用行末注释换行，不会多出空格
            parts = _MARK_END.sub(r"\1\n", _MARK_CJK.sub("%DIF\n", _MARK.sub("\n", ln))).split("\n")
        text += parts
        m += [n] * len(parts)
        g += [x] * len(parts)
    return "\n".join(text), m, g


_TABLE = re.compile(r"\\(begin|end)\s*\{(tabular[*xy]?|xltabular|tabulary|longtable\*?|supertabular\*?|tblr|longtblr|talltblr|NiceTabular[*X]?)\}")


def tidy_tables(marked: str) -> str:
    """表格里不排删除的内容，行数不变。latexdiff 会注释掉删除各行的 & 和 \\\\，旧内容全挤进下一行的第一格，后面是横线时还编译不过；
    新旧数值并排也会把表格撑出页面。旧内容在点开这处修改时能看到。
    新的内容只用颜色、不画线：表格里的下划线常有自己的意思（如第二好的结果）。"""
    out, at, depth, begin, start = [], 0, 0, 0, 0
    hidden = [m.span() for m in re.finditer(r"(?<!\\)%.*", marked)]
    k = 0
    for m in _TABLE.finditer(marked):
        while k < len(hidden) and hidden[k][1] <= m.start():
            k += 1
        if k < len(hidden) and hidden[k][0] <= m.start():
            continue  # 在注释里
        if m[1] == "begin":
            depth += 1
            if depth == 1:
                begin, start = m.span()
        elif depth:
            depth -= 1
            if not depth:
                # 后面紧跟换行时用行末注释接上，否则“1,”和“133”之间会多出空格
                body = re.sub(_DEL.pattern + r"(?=(\n?))", lambda d: "%\n" * d[0].count("\n") + ("%" if d[1] else ""), marked[start:m.start()], flags=re.S)
                out += [marked[at:begin], r"\DIFcells{}", marked[begin:start], body, m[0], r"\DIFcellsend{}"]
                at = m.end()
    return "".join(out) + marked[at:]


def _widths(marked: str) -> list[int]:
    """修订稿每一行含多少个新文件中的字符（不计空白和标记）。"""
    return [len(_DIF.sub("", ln)) for ln in _DEL.sub(lambda m: "\n" * m[0].count("\n"), marked).split("\n")]


def _span_lines(h: dict, new: str, rows: list[int], marked: list[str], gone: list[bool], widths: list[int]) -> list[int]:
    """段内的一处改动：在这一段的各行中，按前面有多少字找到带标记的那几行。"""
    begin = len("".join(new.splitlines(keepends=True)[:h["new_lines"][0] - 1]))
    p0, p1 = (len(_DIF.sub("", new[begin:x])) for x in h["span"])
    c, near = 0, []
    for i in rows:
        if gone[i] or "\\DIFadd" in marked[i] or "\\DIFdel" in marked[i]:
            near.append((max(p0 - c - widths[i], c - p1, 0), i))
        c += widths[i]
    if not near:
        return rows
    best = min(d for d, _ in near)
    return [i for d, i in near if d <= max(best, 2)]


def _closed(rows: list[int], marked: list[str]) -> list[int]:
    """标记的花括号跨行时，延伸到闭合的那一行：TeX 读完整个参数才排版，文字都记在最后一行上。行号 1 起。"""
    out = set(rows)
    for r in rows:
        m = re.search(r"\\DIF(?:add|del)(?:FL)?\{", marked[r - 1])
        if not m:
            continue
        i, depth, text = r - 1, 0, marked[r - 1][m.start():]
        while True:
            t = re.sub(r"\\.", "", text)
            depth += t.count("{") - t.count("}")
            if depth <= 0 or i + 1 >= len(marked):
                break
            i += 1
            text = marked[i]
        if depth <= 0:  # 花括号不配对时不延伸
            out.update(range(r, i + 2))
    return sorted(out)


def _hunk_lines(h: dict, lmap: list[int], gone: list[bool], marked: list[str], new: list[str] = ()) -> list[int]:
    """一处改动在修订稿中占哪些行。new：稿件的各行。"""
    ls, le = h["new_lines"]
    after = le + 1
    while after <= len(new) and not new[after - 1].strip():  # 删除的内容可能记在空行之后
        after += 1
    if le >= ls:
        rows = [i for i, n in enumerate(lmap) if ls <= n <= le]
        i = rows[-1] + 1 if rows else len(lmap)
        while i < len(lmap) and gone[i]:  # 紧跟在后面的删除内容
            rows.append(i)
            i += 1
    else:  # 纯删除：删除点前后带删除标记的行
        rows = [i for i, n in enumerate(lmap) if le <= n <= after and (gone[i] or r"\DIFdel" in marked[i])]
    return [i + 1 for i in rows]


def _pending(p, b, base: str, keep: set[str]) -> tuple[dict, dict[str, str], dict[str, str]]:
    """(对比结果, 各文件的原文, 各文件的现文)；已保留的修改并入原文，因此不再标出。"""
    src = versions.build_sources(p, b)
    cmp = versions.compare(p, b["id"], base)
    old, new = {}, {}
    todo = [h for h in cmp["hunks"] if h["id"] not in keep and h["kind"] in ("text", "added")
            and h["file"].endswith(".tex") and not h["file"].startswith("../") and h["new_lines"]]
    for rel in dict.fromkeys(h["file"] for h in todo):
        cur = src[rel].decode("utf-8")
        edits = vcs.restore_edits(cur, [h for h in todo if h["file"] == rel])
        new[rel] = _text(src[rel])
        old[rel] = _text(patch.apply_edits(cur, cur, edits).encode("utf-8"))
    return cmp, old, new


def _paths(p, build_id: int, key: str) -> dict[str, Path]:
    d = p._build_dir(build_id)
    return {x: d / f"rev-{key}.{x}" for x in ("pdf", "synctex.gz", "json")}


def make(p, build_id: int, base: str, keep: list[str]) -> dict:
    """生成（或取用已有的）修订稿：{view, pos: {改动 id: 位置}}；没有可在正文标出的改动时 view 为 None。"""
    b = versions._build(p, build_id)
    try:
        cmp, old, new = _pending(p, b, base, set(keep))
    except UnicodeDecodeError:
        raise ProofTeXError("markup_failed", "源文件不是 UTF-8 编码") from None
    if not old:
        return {"view": None, "pos": {}}
    ids = [(h["id"], h["file"], h["new_lines"]) for h in cmp["hunks"]]
    key = sha256_bytes(json.dumps([VERSION, b["id"], b["file_hashes"], old, ids], sort_keys=True).encode("utf-8"))[:12]
    f = _paths(p, b["id"], key)
    view = f"{b['id']}-{key}"
    with file_lock(p.data_dir / "markup.lock", 900):
        if not f["json"].is_file():
            if view in _failed:
                raise ProofTeXError("markup_failed", _failed[view])
            try:
                _make(p, b, cmp["hunks"], old, new, f)
            except ProofTeXError as e:
                _failed[view] = e.message
                raise
        os.utime(f["json"])
        _prune(f["json"].parent, KEEP)
    return {"view": view, "pos": json.loads(f["json"].read_text(encoding="utf-8"))["pos"]}


def last(p, build_id: int) -> str | None:
    """这次编译最近看过的修订稿。"""
    used = max(p._build_dir(build_id).glob("rev-*.json"), key=lambda f: f.stat().st_mtime, default=None)
    return used and f"{build_id}-{used.stem[4:]}"


def _prune(d: Path, keep: int) -> None:
    for j in sorted(d.glob("rev-*.json"), key=lambda x: x.stat().st_mtime, reverse=True)[keep:]:
        for x in ("pdf", "synctex.gz", "json"):
            (d / f"{j.stem}.{x}").unlink(missing_ok=True)


def _diff(p, rel: str, old: str, new: str, rev: Path) -> str:
    """对一个文件运行 latexdiff，返回带标记的源码。"""
    pre = (rev / "preamble.txt").read_text(encoding="utf-8")
    key = sha256_bytes("\0".join((pre, old, new)).encode("utf-8"))
    if key in _diffs:
        return _diffs[key]
    names = {}
    for side, text in (("old", old), ("new", new)):
        t = rev / f"{side}-{key[:16]}.txt"
        t.write_text(text, encoding="utf-8", newline="\n")
        names[side] = t.relative_to(p.root).as_posix()
    code, out, _ = bld.run_tool(["latexdiff", "--encoding=utf8", "--graphics-markup=none", "-p",
                                 (rev / "preamble.txt").relative_to(p.root).as_posix(), names["old"], names["new"]],
                                p.root, 120, stdout_only=True)
    for n in names.values():
        (p.root / n).unlink(missing_ok=True)
    if code != 0:
        hint = "没有找到 latexdiff，请在 TeX 中安装它" if code == 127 else f"latexdiff 没能处理 {rel}"
        raise ProofTeXError("markup_failed", hint)
    text = out.decode("utf-8", "replace").replace("\r\n", "\n")
    if "\\begin{DIFverbatim" not in text:
        text = _LISTINGS.sub("", text)
    while len(_diffs) >= 200:
        _diffs.pop(next(iter(_diffs)), None)
    _diffs[key] = trim_marks(join_split(text))
    return _diffs[key]


def _number(rel: str, text: str, ids: list[tuple[str, int]]) -> str:
    """给每处标记编号，编号对应（文件, 行），记在 ids 里。"""
    out = []
    for row, ln in enumerate(text.split("\n"), 1):
        def sub(m, row=row):
            ids.append((rel, row))
            return rf"\DIF{m[1]}N{{{len(ids) - 1}}}{{"
        out.append(ln if ln.endswith("%DIF PREAMBLE") else _NUMBERED.sub(sub, ln))  # 标记命令自身的定义除外
    return "\n".join(out)


def _marks(log: str, ids: list[tuple[str, int]], st: SyncTeX, sizes: list) -> dict[tuple[str, int], list[tuple[int, list[float]]]]:
    """日志里的标记坐标，换算为每个（文件, 行）在页面上的矩形；跨行、跨栏、跨页时逐行给出。"""
    ends: dict[int, dict[str, tuple]] = {}
    for i, edge, page, x, y in _AT.findall(log.replace("\r\n", "\n")):
        n = int(page)
        if int(i) < len(ids) and 0 < n <= len(sizes):
            ends.setdefault(int(i), {}).setdefault(edge, (n, int(x) / 65781.76, sizes[n - 1][1] - int(y) / 65781.76))  # 排了不止一次的（如标题又进页眉）取第一次
    rows = [(n, b) for n, pg in sorted(st.pages.items()) for b in pg.boxes if b.kind == "(" and b.leaves and b.w > 0]

    def at(page: int, x: float, y: float) -> int | None:
        """坐标所在的那一行文字：基线最接近的里面取最宽的。"""
        near = [i for i, (n, b) in enumerate(rows) if n == page and b.contains(x, y, 1.0)]
        return min(near, key=lambda i: (round(abs(rows[i][1].v - y)), -rows[i][1].w), default=None)
    got: dict[tuple[str, int], list] = {}
    for key, e in ends.items():
        if len(e) != 2:
            continue
        (p0, x0, y0), (p1, x1, y1) = e["1"], e["2"]
        i, j = at(p0, x0, y0), at(p1, x1, y1)
        if i is None or j is None or j < i:
            continue
        w = rows[i][1].w
        for k in range(i, j + 1):
            n, b = rows[k]
            if k in (i, j) or abs(b.w - w) < 1:
                left, top, right, bottom = b.bbox
                r = [x0 if k == i else left, top, x1 if k == j else right, bottom]
                if r[2] - r[0] > 1:
                    got.setdefault(ids[key], []).append((n, [round(v, 2) for v in r]))
    return got


def _make(p, b, hunks: list[dict], old: dict[str, str], new: dict[str, str], dest: dict[str, Path]) -> None:
    cfg = p.config()
    out = p.root / cfg.out_dir
    rev = out / DIR
    rev.mkdir(parents=True, exist_ok=True)
    for f in rev.rglob("*.tex"):  # 上次改写的文件这次可能不再需要，留着会盖住稿件
        f.unlink()
    src = {r: d for r, d in versions.build_sources(p, b).items() if r.endswith(".tex") and not r.startswith("../")}
    if cfg.main not in src:
        raise ProofTeXError("markup_failed", "找不到主文件的内容")
    main_text = _text(src[cfg.main])
    for r in src:
        (rev / r).parent.mkdir(parents=True, exist_ok=True)  # \include 的辅助文件写在对应的子文件夹
    for ext in ("bbl", "aux", "toc", "lof", "lot", "out", "ind", "gls", "nls"):  # 沿用已有的参考文献和编号
        f = out / f"{cfg.stem}.{ext}"
        if f.is_file() and (ext in ("bbl", "ind", "gls", "nls") or not (rev / f.name).is_file()):
            shutil.copyfile(f, rev / f.name)

    rel_rev = f"{cfg.out_dir}/{DIR}"
    rcfg = replace(cfg, main=f"{rel_rev}/{cfg.main}", out_dir=rel_rev)
    error = ""
    for lines in (LINES, PLAIN):
        (rev / "preamble.txt").write_text(PREAMBLE.replace("@LINES@", lines).replace("@POS@", POS.replace("@LEAVE@", r"\leavevmode" if lines is LINES else "")), encoding="utf-8", newline="\n")
        jobs = {r: (old[r], new[r]) for r in new}
        jobs.setdefault(cfg.main, (main_text, main_text))  # 主文件没改：只是加上标记命令的定义
        with ThreadPoolExecutor(min(8, os.cpu_count() or 2)) as pool:
            marked = dict(zip(jobs, pool.map(lambda r: _diff(p, r, *jobs[r], rev), jobs)))
        full = dict(marked)
        for r, data in src.items():
            if r not in full and _DOT_INPUT.search(data.decode("utf-8", "replace")):
                full[r] = data.decode("utf-8", "replace").replace("\r\n", "\n")
        maps = {}
        for r, text in full.items():
            full[r], *maps[r] = break_marks(text, *line_map(text, new.get(r) or _text(src[r])))
        ids: list[tuple[str, int]] = []
        for r, text in full.items():  # “./” 开头的路径不经过 TEXINPUTS，会绕开改写后的文件
            (rev / r).write_text(_DOT_INPUT.sub(r"\1", _number(r, tidy_tables(text), ids)), encoding="utf-8", newline="\n")
        code, output, _ = bld.run(rcfg, p.root, timeout=600, search=rel_rev)
        pdf, syn = rev / f"{cfg.stem}.pdf", rev / f"{cfg.stem}.synctex.gz"
        if code == 0 and pdf.is_file() and syn.is_file():
            break
        errs = bld.parse_errors(output)
        for f in rev.glob(f"{cfg.stem}.*"):  # 出错时留下的辅助文件可能不完整，下次重新开始
            if f.suffix not in (".tex", ".bbl"):
                f.unlink()
        error = errs[0]["message"] if errs else f"编译退出码 {code}"
    else:
        raise ProofTeXError("markup_failed", f"修订稿编译失败：{error}")

    pos = {}
    widths = {r: _widths(full[r]) for r in new}
    texts = {r: t.split("\n") for r, t in full.items()}
    st = SyncTeX.load(syn)
    st.map_inputs(p.root, exclude_dirs=(cfg.out_dir,))
    used = st.map_prefix(f"{rel_rev}/", set(full))
    if not set(new) & used:
        raise ProofTeXError("markup_failed", "修订稿没有用到改写后的文件")
    log = rev / f"{cfg.stem}.log"
    exact = _marks(log.read_text(encoding="utf-8", errors="replace") if log.is_file() else "", ids, st, page_sizes(pdf))
    for h in hunks:
        pos[h["id"]] = []
        if h["kind"] not in ("text", "added") or not h["new_lines"]:
            continue
        r = h["file"]
        if r in maps:
            text = src[r].decode("utf-8")
            rows = every = _hunk_lines(h, *maps[r], texts[r], text.splitlines())
            if rows and r in new and h["new_lines"][1] >= h["new_lines"][0]:
                rows = [i + 1 for i in _span_lines(h, text, [i - 1 for i in rows], texts[r], maps[r][1], widths[r])]
        else:
            ls, le = h["new_lines"]
            rows = list(range(ls, le + 1)) or [max(1, le)]
        body = full.get(r) or (_text(src[r]) if r in src else "")
        if r in maps:
            rows = _closed(rows, texts[r])
            if not rows:  # latexdiff 把删除的内容并到了别处：从删除点找起
                at = next((i for i, n in enumerate(maps[r][0], 1) if n >= h["new_lines"][0]), len(texts[r]))
                every = rows = [at]
        else:
            every = rows
        hit: dict[int, list] = {}
        for n, q in (x for i in range(rows[0], rows[-1] + 1) for x in exact.get((r, i), ())):
            hit.setdefault(n, []).append(q)
        near = [{"page": n, "rects": sorted(q, key=lambda v: (v[1], v[0]))} for n, q in sorted(hit.items())]
        if near and not _WHOLE.search(h["new_text"]):
            pos[h["id"]] = near
        else:  # 新加的图、表、公式标出整体，不只是图注里的字
            whole = versions.places(st, r, rows[0], rows[-1], body)
            pos[h["id"]] = near if near and {x["page"] for x in whole} != set(hit) else whole
        if not pos[h["id"]] and every != rows:  # 标题等命令的参数跨行时，文字记在收尾那一行
            every = _closed(every, texts[r])
            pos[h["id"]] = versions.places(st, r, every[0], every[-1], body)
        if not pos[h["id"]] and versions.shows(h):
            pos[h["id"]] = versions.nearby(st, r, every[0], every[-1], body, reach=12)
    dest["pdf"].parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(pdf, dest["pdf"])
    shutil.copyfile(syn, dest["synctex.gz"])
    dest["json"].write_text(json.dumps({"pos": pos, "maps": {r: m[0] for r, m in maps.items()}, "prefix": f"{rel_rev}/",
                                        "sizes": page_sizes(pdf)}), encoding="utf-8")


def files(p, view: str) -> dict[str, Path]:
    m = re.fullmatch(r"(\d+)-([0-9a-f]{12})", view or "")
    f = _paths(p, int(m[1]), m[2]) if m else None
    if not f or not f["json"].is_file():
        raise ProofTeXError("view_expired", "这份修订稿已清理，请刷新页面")
    return f


def load_synctex(p, view: str) -> SyncTeX:
    """修订稿的 SyncTeX，行号已换算为稿件的行号。"""
    f = files(p, view)
    meta = json.loads(f["json"].read_text(encoding="utf-8"))
    st = SyncTeX.load(f["synctex.gz"])
    st.map_inputs(p.root, exclude_dirs=(p.config().out_dir,))
    st.map_prefix(meta["prefix"], set(meta["maps"]))
    st.renumber(meta["maps"])
    return st
