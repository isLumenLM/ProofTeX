"""给每处修改分类：数字、引用、公式、图表，或者只改了措辞、标点。供界面筛选和批量取舍。

“措辞”和“标点、格式”是排除其他几类之后剩下的：批量保留它们时，不会带上改了数字或引用的地方。
"""
from __future__ import annotations

import difflib
import re

_COMMENT = re.compile(r"(?<!\\)%.*")
_CITE = re.compile(r"\\[a-zA-Z]*cite[a-zA-Z]*\*?\s*(?:\[[^\]]*\]\s*)*\{([^{}]*)\}")
_REF = re.compile(r"\\[a-zA-Z]*ref\*?\s*\{([^{}]*)\}")
_MATH = re.compile(r"\$\$.*?\$\$|(?<!\\)\$.*?(?<!\\)\$|\\\(.*?\\\)|\\\[.*?\\\]"
                   r"|\\begin\{((?:equation|align|alignat|gather|multline|eqnarray|flalign|math|displaymath)\*?)\}.*?\\end\{\1\}", re.S)
# 里面的数字不是论文内容：标签、文件名、长度、列号、上下标
_NOT_CONTENT = re.compile(r"\\(?:label|input|include|subfile|usepackage|documentclass|bibliography|bibliographystyle|addbibresource|cmidrule|cline"
                          r"|vspace|hspace|setlength|setcounter|includegraphics|resizebox|scalebox|multicolumn|multirow|begin|end|url|href)\*?"
                          r"(?:\s*\([^()]*\))?(?:\s*\[[^\]]*\])*(?:\s*\{[^{}]*\})?(?:\s*\[[^\]]*\])?"
                          r"|\\\\\s*\[[^\]]*\]|-?[\d.]+\s*(?:\\(?:line|text|column|page)(?:width|height)|(?:pt|em|ex|cm|mm|bp)\b)|[_^]\s*(?:\d|\{\s*[\d,\s]+\})")
_NUMBER = re.compile(r"(?:(?<![\w)}\]\-])[-−])?(?<![A-Za-z0-9_.])(?:\d{1,3}(?:(?:,|\{,\})\d{3})+|\d+)?(?:(?<=\d)\.\d+|(?<![\d.])\.\d+)?(?<=\d)(?:\s*\\?%)?"
                     r"|\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|hundred|thousand|million|billion|half|twice|double)\b", re.I)
_BOTH = re.compile(r"\bboth\b", re.I)
_FLOAT = re.compile(r"\\begin\{(?:table|figure|tabular|longtable|wrapfigure|wraptable|sidewaystable|sidewaysfigure)|\\includegraphics|\\caption\b")
_STYLE = re.compile(r"\\(?:textbf|textit|textsc|texttt|textrm|textsf|emph|underline|centering|noindent|bfseries|itshape|small|footnotesize|hline|toprule|midrule|bottomrule"
                    r"|newline|linebreak|quad|qquad|xspace|left|right|par)\b")
_LENGTH = re.compile(r"\\\\\s*\[[^\]]*\]|-?[\d.]+\s*(?:\\(?:line|text|column|page)(?:width|height)|(?:pt|em|ex|cm|mm|bp)\b)")
_CJK = re.compile(r"[\u3400-\u9fff]")


def _numbers(text: str, both: bool = False) -> list[str]:
    """both：把 both 也算作数量。"""
    text = _NOT_CONTENT.sub(" ", _REF.sub(" ", _CITE.sub(" ", text)))
    found = [(m.start(), m[0]) for m in _NUMBER.finditer(text) if m[0]] + ([(m.start(), m[0]) for m in _BOTH.finditer(text)] if both else [])
    return [re.sub(r"\{,\}|[,\s\\]", "", x).replace("−", "-").lower() for _, x in sorted(found)]


def _keys(rx, text: str) -> list[str]:
    return [k.strip() for m in rx.finditer(text) for k in m[1].split(",") if k.strip()]


def _math(text: str) -> list[str]:
    """各个公式，数字换成占位：只改了里面的数值时算数字，不算公式。"""
    out = []
    for m in _MATH.finditer(text):
        body = re.sub(r"\s+", "", _NUMBER.sub(lambda n: "#" if n[0] else "", m[0]))
        if re.sub(r"[#$%\\.,()\[\]]", "", body):
            out.append(body)
    return out


def _inline(text: str) -> list[str]:
    """正文里的短公式，照原样；独占一行的不算。"""
    return [m[0].strip("$").removeprefix("\\(").removesuffix("\\)").strip() for m in _MATH.finditer(text) if not m[0].startswith(("$$", "\\[", "\\begin"))]


def _words(text: str) -> list[str]:
    ws = re.findall(r"\\[A-Za-z]+|[^\W_]+", _STYLE.sub(" ", _LENGTH.sub(" ", text)).lower())
    return ["".join(ws)] if _CJK.search(text) else ws


def _changed(a: list[str], b: list[str]) -> list[dict]:
    i = 0
    while i < min(len(a), len(b)) and a[i] == b[i]:
        i += 1
    j = 0
    while j < min(len(a), len(b)) - i and a[-1 - j] == b[-1 - j]:
        j += 1
    a, b = a[i:len(a) - j], b[i:len(b) - j]
    out = []
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        if i2 - i1 == j2 - j1:
            out += [{"old": x, "new": y} for x, y in zip(a[i1:i2], b[j1:j2])]
        else:
            out.append({"old": "、".join(a[i1:i2]), "new": "、".join(b[j1:j2])})
    return out


def _math_facts(old: str, new: str, others: list[dict]) -> list[dict]:
    """公式本身改了：写明整个公式从什么改成什么，不写“新增 2”这样拆散的数字。长公式只看正文里的对比。"""
    bare = [_MATH.sub(" ", t) for t in (old, new)]
    numbers = [{"kind": "number", **x} for x in _changed(_numbers(bare[0]), _numbers(bare[1]))]
    got = [x for x in _changed(_inline(old), _inline(new)) if x["old"] and x["new"] and max(map(len, x.values())) <= 40]
    return numbers + [{"kind": "math", **x} for x in got] + others


def classify(old: str, new: str, inside: str | None = None) -> dict:
    """old、new：改动所在的那一段，改之前和改之后。inside：在图或表里。返回 {kinds, facts}。"""
    old, new = _COMMENT.sub("", old), _COMMENT.sub("", new)
    kinds, facts = [], []
    for kind, a, b in (("number", _numbers(old), _numbers(new)), ("cite", _keys(_CITE, old), _keys(_CITE, new)), ("cite", _keys(_REF, old), _keys(_REF, new))):
        got = _changed(a, b)
        if got and kind == "number":  # “all three”改成“both”：写明改成了什么，而不是只说删去 three。单独增减 both 仍是措辞
            got = _changed(_numbers(old, True), _numbers(new, True))
        if got:
            facts += [{"kind": kind, **x} for x in got]
            if kind not in kinds:
                kinds.append(kind)
    if _math(old) != _math(new):
        kinds.append("math")
        facts = _math_facts(old, new, [f for f in facts if f["kind"] != "number"])
    if inside:
        kinds.append("float")
    if not kinds:
        kinds.append("form" if _words(old) == _words(new) else "words")
    return {"kinds": kinds, "facts": facts}


def _paragraph(text: str, a: int, z: int, limit: int = 6000) -> tuple[int, int]:
    """a、z 所在的段落。空行分段：公式和引用不会跨过空行。"""
    lo = max((m.end() for m in re.finditer(r"\n[ \t\r]*\n", text[max(0, a - limit):a])), default=0) + max(0, a - limit)
    m = re.search(r"\n[ \t\r]*\n", text[z:z + limit])
    return lo, z + m.start() if m else min(len(text), z + limit)


_INPUT = re.compile(r"\\(?:input|include|subfile)\s*\{([^{}]+)\}")


def sections(main: str, texts: dict[str, str]) -> dict[str, list[tuple[int, str]]]:
    """各文件从哪一行起属于哪一节：{文件: [(行号, 标题)]}，按 \\input 的先后展开。标题为空串：第一节之前。"""
    from prooftex.service import find_headings  # service 会用到 versions，versions 用到这里：放在开头会循环导入
    out: dict[str, list[tuple[int, str]]] = {}
    now = [""]

    def walk(rel: str) -> None:
        if rel in out or rel not in texts:
            return
        out[rel] = [(1, now[0])]
        heads = {line: title for level, title, line in find_headings(texts[rel]) if level <= 1}
        for n, line in enumerate(texts[rel].splitlines(), 1):
            if n in heads:
                now[0] = heads[n]
                out[rel].append((n, now[0]))
            for m in _INPUT.finditer(_COMMENT.sub("", line)):
                name = m[1].strip().replace("\\", "/").removeprefix("./")
                name = next((x for x in (name, f"{name}.tex", f"{rel.rpartition('/')[0]}/{name}.tex") if x in texts), None)
                if name:
                    walk(name)
                    out[rel].append((n + 1, now[0]))
    walk(main)
    return out


def annotate(main: str, sources: dict[str, bytes], hunks: list[dict]) -> None:
    """给 versions.compare 的每处改动加上 kinds、facts 和 section（不在正文里的文件为 None）。"""
    from prooftex.service import find_objects
    texts = {f: b.decode("utf-8", "replace") for f, b in sources.items() if f.lower().endswith(".tex")}
    where = sections(main, texts)
    floats = {f: [(a, z) for kind, _, a, z in find_objects(texts[f]) if kind != "equation"] for f in {h["file"] for h in hunks} & texts.keys()}
    for h in hunks:
        h["section"] = None
        text, lines = texts.get(h["file"]), h.get("new_lines")
        if text is None or not lines:
            h.update(classify(h["old_text"], h["new_text"]) if h["file"].lower().endswith(".tex")
                     else {"kinds": ["cite" if h["file"].lower().endswith((".bib", ".bbl")) else "words"], "facts": []})
            continue
        a, z = h["span"]
        lo, hi = _paragraph(text, a, z)
        inside = any(s <= min(lines) and max(lines) <= e for s, e in floats[h["file"]]) or _FLOAT.search(h["restore"] + text[a:z])
        h.update(classify(text[lo:a] + h["restore"] + text[z:hi], text[lo:hi], bool(inside)))
        for line, title in where.get(h["file"], ()):
            if line <= max(lines[0], 1):
                h["section"] = title
