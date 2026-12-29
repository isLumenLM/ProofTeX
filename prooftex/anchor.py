"""批注锚点：把 PDF 选区核对到源码，以及源码变化后的位置迁移。

原则：
- SyncTeX 只提供候选行，必须用选中文字在源码中核对。
- 迁移以源码差异为准；只有原文仍唯一可找到时才自动更新位置。
- 原文被删除、改写或出现多处时标为待确认，保留旧位置，候选只供作者选择，绝不自动套用。
"""
from __future__ import annotations

import bisect
import difflib
import re
import unicodedata
from dataclasses import dataclass, field

CONTEXT_CHARS = 60
FUZZY_ACCEPT = 0.75


@dataclass
class Located:
    status: str  # ok | needs_confirm
    confidence: float
    char_start: int | None = None
    char_end: int | None = None
    line_start: int | None = None  # 1 起
    line_end: int | None = None
    reason: str = ""
    candidates: list[dict] = field(default_factory=list)


class Text:
    """源文件内容与行、字符偏移之间的换算。"""

    def __init__(self, content: str):
        self.content = content
        self.lines = content.splitlines(keepends=True)
        self.starts = [0]
        for ln in self.lines:
            self.starts.append(self.starts[-1] + len(ln))

    def line_of(self, offset: int) -> int:
        """字符偏移 -> 行号（1 起）。"""
        if not self.lines:
            return 1
        return min(len(self.lines), max(1, bisect.bisect_right(self.starts, offset)))

    def span(self, line_start: int, line_end: int) -> tuple[int, int]:
        ls = max(1, line_start)
        le = min(len(self.lines), line_end)
        return self.starts[ls - 1], self.starts[le]

    def context(self, cs: int, ce: int) -> tuple[str, str]:
        return self.content[max(0, cs - CONTEXT_CHARS):cs], self.content[ce:ce + CONTEXT_CHARS]

    def located(self, cs: int, ce: int, confidence: float, reason: str) -> Located:
        end_line = self.line_of(max(cs, ce - 1))
        return Located("ok", confidence, cs, ce, self.line_of(cs), end_line, reason)


# ---------- 文本归一化 ----------
_WS = re.compile(r"\s+")


def _normalize_with_map(s: str) -> tuple[str, list[int]]:
    """折叠空白，并把 LaTeX 的不换行空格 ~ 视为空格。返回归一化文本和到原偏移的映射。"""
    out, idx = [], []
    prev_space = False
    for i, ch in enumerate(s):
        if ch.isspace() or ch == "~":
            if prev_space:
                continue
            out.append(" ")
            idx.append(i)
            prev_space = True
        else:
            out.append(ch)
            idx.append(i)
            prev_space = False
    idx.append(len(s))
    return "".join(out), idx


def normalize(s: str) -> str:
    return _WS.sub(" ", s.replace("~", " ")).strip()


def _strip_comment_lines(content: str) -> list[tuple[int, int]]:
    """返回非注释区域的字符区间，避免把 % 注释里的同名文字当成正文。"""
    spans, pos = [], 0
    for ln in content.splitlines(keepends=True):
        m = re.search(r"(?<!\\)%", ln)
        spans.append((pos, pos + (m.start() if m else len(ln))))
        pos += len(ln)
    return spans


def _in_code(spans: list[tuple[int, int]], a: int, b: int) -> bool:
    return any(s <= a and b <= e for s, e in spans)


# ---------- 捕获：PDF 选中文字 -> 源码范围 ----------
FORMULA = "〔公式〕"  # 选中的句子中间隔着独立公式时的占位（web/lines.js 写入）
_DISPLAY = re.compile(r"[\s,.:;]*(?:\\begin\s*\{([^}]*)\}.*?\\end\s*\{\1\}|\\\[.*?\\\]|\$\$.*?\$\$)", re.S)


# 源码里的各种成分：公式、引用一类整体不看内容的命令、普通命令（连同左花括号）、注释、单词、其余符号
_TOKEN = re.compile(r"""
    (?P<math>\$\$.*?\$\$ | \$(?:\\.|[^$\\])*\$ | \\\(.*?\\\))
  | (?P<whole>\\(?:[A-Za-z]*(?:cite|ref|Ref)[A-Za-z]*|url|label)\*?(?:\s*\[[^\]]*\])*\s*\{[^{}]*\})
  | (?P<stop>\\(?:begin|end|item|par|(?:sub)*section|paragraph|chapter|caption)\b | \n[ \t]*\r?\n)
  | (?P<macro>\\[A-Za-z]+\*?(?:\{\})?)
  | (?P<space>[\s~] | \\[ ,;:!/\\] | (?<!\\)%[^\n]*)
  | (?P<word>[A-Za-zÀ-ÿ0-9]+ | [㐀-鿿])
  | (?P<mark>\\?.)
""", re.S | re.X)
_FOOTNOTE = re.compile(r"\\(?:footnote|thanks)\s*(?:\[[^\]]*\])?\{")
_FULL_STOP = ".!?。！？；"


def _tokens(s: str, base: int) -> list[tuple[str, int, int]]:
    return [(m.lastgroup, base + m.start(), base + m.end()) for m in _TOKEN.finditer(s)]


def _paragraph(content: str, cs: int, ce: int) -> tuple[int, int]:
    """cs 到 ce 所在的一段：前后以空行为界。"""
    before = [m.end() for m in re.finditer(r"\n[ \t]*\r?\n", content[:cs])]
    after = re.search(r"\n[ \t]*\r?\n", content[ce:])
    return before[-1] if before else 0, ce + after.start() if after else len(content)


def _words(s: str) -> list[str]:
    return re.findall(r"[A-Za-zÀ-ÿ0-9]+|[㐀-鿿]", s)


def _finish(content: str, cs: int, ce: int, head: str, tail: str) -> tuple[int, int]:
    """选中的文字首尾若是公式、引用，对不上源码的字，范围会少一截：把它们补进来。
    head、tail 为选中文字里没有对上的开头和结尾。"""
    for m in re.finditer(r"\\(?:begin|end)\s*\{[^}]*\}", content[max(0, cs - 60):ce + 60]):  # 环境的名字不是正文
        a, b = max(0, cs - 60) + m.start(), max(0, cs - 60) + m.end()
        if a < cs < b < ce:
            cs = b
        if cs < a < ce < b:
            ce = a
    lo, hi = _paragraph(content, cs, ce)
    toks = _tokens(content[lo:hi], lo)
    for kind, a, b in toks:  # 起止点落在公式、引用中间：取整个
        if kind in ("math", "whole"):
            if a < cs < b < ce:
                cs = a
            if cs < a < ce < b:
                ce = b
    head, tail = head.strip(), tail.strip()

    def reach(seq, rest: str, edge: str) -> tuple[int, int] | None:
        """沿 seq 走过公式、引用和 rest 里有的字，直到句子的边界；返回最后一处算数的成分。"""
        words, marks, got = _words(rest), set(re.sub(r"[\w\s]", "", rest)), None
        symbols = bool(re.sub(r"[\s" + re.escape(_FULL_STOP) + "]", "", rest))
        for kind, a, b in seq:
            t = content[a:b]
            if kind == "stop":
                break
            if kind in ("space",) or t in "{}":
                continue
            if kind == "word":
                if t not in words:
                    break
                words.remove(t)
            elif kind in ("math", "whole", "macro"):
                if not symbols:
                    break
                if kind == "macro":
                    continue
            elif t.lstrip("\\") not in marks:
                break
            elif t in _FULL_STOP:
                return (a, b) if edge == "end" else got
            got = (a, b)
        return got

    if tail and (g := reach([t for t in toks if t[1] >= ce], tail, "end")):
        ce = g[1]
    if head and (g := reach([t for t in reversed(toks) if t[2] <= cs], head, "start")):
        cs = g[0]
    return _balance(content, cs, ce, lo, hi)


def _balance(content: str, cs: int, ce: int, lo: int, hi: int) -> tuple[int, int]:
    """范围里多出一个花括号（只取了 \\textbf{…} 的后半截）时，连同命令一起取；中间隔着别的字就不动。"""
    depth, need = 0, 0
    for m in re.finditer(r"\\.|[{}]", content[cs:ce], re.S):
        depth += {"{": 1, "}": -1}.get(m.group(), 0)
        need = min(need, depth)
    for _ in range(-need):
        m = re.search(r"\\[A-Za-z]+\*?\s*\{\s*$|(?<!\\)\{\s*$", content[lo:cs])
        if not m:
            break
        cs = lo + m.start()
    for _ in range(depth - need):
        m = re.match(r"\s*\}", content[ce:hi])
        if not m:
            break
        ce += m.end()
    while cs < ce and content[cs].isspace():  # 开头带上了换行，行号就会早一行
        cs += 1
    while ce > cs and content[ce - 1].isspace():
        ce -= 1
    return cs, ce


def _without_footnotes(norm: str, idx: list[int]) -> tuple[str, list[int]]:
    """去掉脚注的内容：正文里的一句话，中间夹着脚注，也要能和源码对上。"""
    keep, at = [], 0
    for m in _FOOTNOTE.finditer(norm):
        if m.start() < at:
            continue
        depth, k = 1, m.end()
        while k < len(norm) and depth:
            depth += {"{": 1, "}": -1}.get(norm[k], 0) if norm[k - 1] != "\\" else 0
            k += 1
        keep += range(at, m.start())
        at = k
    if not at:
        return norm, idx
    keep += range(at, len(norm))
    return "".join(norm[i] for i in keep), [idx[i] for i in keep] + [idx[-1]]


def _last_before(s, part, end: int) -> int:
    n = len(part)
    return next((k for k in range(end - n, -1, -1) if s[k:k + n] == part), -1)


def _align(s, sel, least: int) -> list[tuple[int, int, int]]:
    """s 中和 sel 对得上的各块 (s 中的位置, sel 中的位置, 长度)。前面有好几处一样的字时取离得最近的，免得带上前一句。"""
    blocks = [tuple(b) for b in difflib.SequenceMatcher(None, s, sel, autojunk=False).get_matching_blocks() if b.size >= least]
    if not blocks:
        return []
    k = max(range(len(blocks)), key=lambda i: blocks[i][2])
    for i in range(k - 1, -1, -1):
        a, b, n = blocks[i]
        near = s.rfind(sel[b:b + n], 0, blocks[i + 1][0]) if isinstance(s, str) else _last_before(s, sel[b:b + n], blocks[i + 1][0])
        blocks[i] = (max(a, near), b, n)
    slack = 6 if least == 1 else 60  # 头尾零星对上的一小块，中间又隔着一大截：是别的句子里的
    small = 1 if least == 1 else 6
    while len(blocks) > 1 and blocks[0][2] <= small and blocks[1][0] - blocks[0][0] > blocks[1][1] - blocks[0][1] + slack:
        blocks.pop(0)
    while len(blocks) > 1 and blocks[-1][2] <= small and blocks[-1][0] - sum(blocks[-2][::2]) > blocks[-1][1] - sum(blocks[-2][1:]) + slack:
        blocks.pop()
    return blocks


def _similar_places(s, sel, least: int, accept: float, limit: float) -> list[list[tuple[int, int, int]]]:
    """s 中所有和 sel 相近的地方：同一段里常有几句只差一两个字的话，不能碰到第一句就算。"""
    found, todo = [], [(0, len(s))]
    while todo and len(found) < 24:
        lo, hi = todo.pop()
        if hi - lo < len(sel) * accept:
            continue
        blocks = _align(s[lo:hi], sel, least)
        if not blocks or sum(b[2] for b in blocks) < len(sel) * accept:
            continue
        a, z = lo + blocks[0][0], lo + sum(blocks[-1][::2])
        if z - a <= limit:
            found.append([(p + lo, q, n) for p, q, n in blocks])
        else:  # 跨了好几句：以最长的一块为界，两边分开再找
            m = lo + max(blocks, key=lambda b: b[2])[0]
            if lo < m < hi:
                todo += [(lo, m), (m, hi)]
            continue
        todo += [(lo, a), (z, hi)]
    return found


def _greek(m: re.Match) -> str:
    name = m.group(1).removeprefix("var")
    try:
        return unicodedata.lookup(f"GREEK {'CAPITAL' if name[0].isupper() else 'SMALL'} LETTER {name.upper().replace('LAMBDA', 'LAMDA')}")
    except KeyError:
        return m.group()


def _visible(source: str) -> str:
    """源码大致印出来的样子，只用来比较哪一句更像。"""
    source = re.sub(r"\\([A-Za-z]{2,10})(?![A-Za-z])", _greek, source)
    source = re.sub(r"\\(?:[A-Za-z]*(?:cite|ref|Ref)[A-Za-z]*|label)\*?(?:\[[^\]]*\])*\{[^{}]*\}|\\[A-Za-z]+\*?|\\(?=\W)", "", source)
    return re.sub(r"[\s{}$_^~]+", "", source)


def _find_similar(content: str, ws: int, we: int, norm: str, idx: list[int], sel: str) -> list[tuple[int, int, float]]:
    """逐字对不上时，附近和选中文字最像的地方：[(起, 止, 对上的比例)]，最像的不止一处时都给出。"""
    out = []
    plain, pidx = _without_footnotes(norm, idx)
    for s, at in [(norm, idx)] + ([(plain, pidx)] if plain != norm else []):
        for bl in _similar_places(s, sel, 3, FUZZY_ACCEPT, len(sel) * 1.6 + 20):  # 匹配块过于分散时不接受
            cs, ce = ws + at[bl[0][0]], ws + at[sum(bl[-1][::2]) - 1] + 1
            out.append((*_finish(content, cs, ce, sel[:bl[0][1]], sel[sum(bl[-1][1:]):]), 0.9 * sum(b[2] for b in bl) / len(sel)))
    # 公式很多的句子：只比公式以外的单词，次序和大部分单词都一样才算
    want = [(m.group(), m.start(), m.end()) for m in re.finditer(r"[A-Za-zÀ-ÿ]{2,}\d*|[㐀-鿿]", sel)]
    if len(want) >= 5 or (len(want) >= 2 and not out):
        toks = [t for t in _tokens(content[ws:we], ws) if t[0] == "word"]
        for bl in _similar_places([content[a:b] for _, a, b in toks], [w[0] for w in want], 1, 0.6, len(want) * 1.4 + 6):
            cs, ce = toks[bl[0][0]][1], toks[sum(bl[-1][::2]) - 1][2]
            n = sum(b[2] for b in bl) / len(want)
            out.append((*_finish(content, cs, ce, sel[:want[bl[0][1]][1]], sel[want[sum(bl[-1][1:]) - 1][2]:]), 0.8 * n))
    said = re.sub(r"\s+", "", unicodedata.normalize("NFKC", sel))
    score = {p: round(difflib.SequenceMatcher(None, _visible(content[p[0]:p[1]]), said, autojunk=False).ratio(), 4) for p in out}
    out = [p for p in out if p[2] >= 0.64 or score[p] >= 0.75]  # 对上的单词不多：连同公式一起看也要像
    top = max((score[p] for p in out), default=0)
    best: list = []
    for p in sorted((p for p in out if score[p] == top), key=lambda p: -p[2]):
        if all(p[1] <= q[0] or p[0] >= q[1] for q in best):
            best.append(p)
    return best


def _find_around_formula(content: str, selected: str, candidate_lines: list[int], window: int) -> Located | None:
    """公式前后的文字各自定位，取从头到尾的一段；句子止于公式时包含那个公式。"""
    parts = [p for p in selected.split(FORMULA) if p.strip()]
    found = [find_selection(content, p, candidate_lines, window) for p in parts]
    if not found or any(f.status != "ok" for f in found):
        return None
    cs, ce = found[0].char_start, found[-1].char_end
    if any(a.char_end > b.char_start for a, b in zip(found, found[1:])):
        return None
    if selected.rstrip().endswith(FORMULA) and (m := _DISPLAY.match(content, ce)):
        ce = m.end()
    return Text(content).located(cs, ce, confidence=min(f.confidence for f in found), reason=found[0].reason)


def find_selection(content: str, selected: str, candidate_lines: list[int], window: int = 3) -> Located:
    """在 SyncTeX 候选行附近查找作者选中的文字。

    candidate_lines 按可信度排序。先做空白归一化后的精确匹配，再做模糊匹配。
    """
    if FORMULA in selected:
        if loc := _find_around_formula(content, selected, candidate_lines, window):
            return loc
    text = Text(content)
    sel = normalize(selected)
    if not sel or not candidate_lines:
        return Located("needs_confirm", 0.0, reason="no_text_or_candidates")
    lo = max(1, min(candidate_lines) - window)
    hi = min(len(text.lines), max(candidate_lines) + window)
    ws, we = text.span(lo, hi)
    region = content[ws:we]
    norm, idx = _normalize_with_map(region)
    code = _strip_comment_lines(content)

    hits = []
    start = 0
    while (k := norm.find(sel, start)) >= 0:
        cs, ce = ws + idx[k], ws + idx[k + len(sel) - 1] + 1
        if _in_code(code, cs, ce):
            hits.append((cs, ce))
        start = k + 1
    if hits:
        primary = candidate_lines[0]
        hits.sort(key=lambda h: abs(text.line_of(h[0]) - primary))
        if len(hits) > 1 and abs(text.line_of(hits[0][0]) - primary) == abs(text.line_of(hits[1][0]) - primary):
            loc = Located("needs_confirm", 0.4, reason="ambiguous_selection")
            loc.candidates = [_cand(text, a, b, "exact") for a, b in hits]
            return loc
        return text.located(*_balance(content, *hits[0], *_paragraph(content, *hits[0])), confidence=1.0, reason="exact")

    # 忽略全部空白再精确匹配：PDF 文本层复制出的文字常丢失或多出空格
    compact = re.sub(r"\s+", "", sel)
    if compact:
        cnorm = [(i, ch) for i, ch in enumerate(norm) if ch != " "]
        ctext = "".join(ch for _, ch in cnorm)
        chits = []
        start = 0
        while (k := ctext.find(compact, start)) >= 0:
            a, b = cnorm[k][0], cnorm[k + len(compact) - 1][0]
            cs, ce = ws + idx[a], ws + idx[b] + 1
            if _in_code(code, cs, ce):
                chits.append((cs, ce))
            start = k + 1
        if len(chits) == 1:
            return text.located(*_balance(content, *chits[0], *_paragraph(content, *chits[0])), confidence=0.95, reason="exact_ignoring_spaces")

    # 模糊匹配：PDF 文字与源码常因宏、引用编号、连字符不同而无法逐字对应
    near = _find_similar(content, ws, we, norm, idx, sel)
    if near:
        away = lambda p: abs(text.line_of(p[0]) - candidate_lines[0])
        near.sort(key=away)
        if len(near) > 1 and away(near[0]) == away(near[1]):
            loc = Located("needs_confirm", 0.4, reason="ambiguous_selection")
            loc.candidates = [_cand(text, a, b, "fuzzy") for a, b, _ in near]
            return loc
        return text.located(near[0][0], near[0][1], confidence=round(near[0][2], 3), reason="fuzzy")
    loc = Located("needs_confirm", 0.2, reason="selection_not_found_near_synctex_lines")
    loc.line_start = loc.line_end = candidate_lines[0]
    return loc


def line_range(content: str, line_start: int, line_end: int | None = None) -> Located:
    """按源码行建立锚点（框选区域或从编辑器发起时）。"""
    text = Text(content)
    line_end = line_end or line_start
    if not (1 <= line_start <= line_end <= len(text.lines)):
        return Located("needs_confirm", 0.0, reason="line_out_of_range")
    cs, ce = text.span(line_start, line_end)
    while ce > cs and content[ce - 1] in "\r\n":
        ce -= 1
    lead = len(content[cs:ce]) - len(content[cs:ce].lstrip())
    return text.located(cs + lead, ce, confidence=1.0, reason="line")


def _cand(text: Text, cs: int, ce: int, kind: str, ratio: float | None = None) -> dict:
    d = {"line": text.line_of(cs), "char_start": cs, "char_end": ce, "kind": kind,
         "text": text.content[cs:ce][:200]}
    if ratio is not None:
        d["similarity"] = round(ratio, 3)
    return d


# ---------- 迁移：旧版本源码 -> 新版本源码 ----------
def _grown(n: Text, lo: int, hi: int, source: str) -> list[tuple[int, int]]:
    """只在原文中间插入了一段文字（如补上引用、“待补”）、原有的字都还在的行。"""
    found = []
    if len(source) < 12 or "\n" in source:
        return found
    for j in range(lo, hi):
        seg = n.lines[j].rstrip("\r\n")
        if len(seg) <= len(source):
            continue
        # 从前往后、从后往前各能对上多少：两头合起来够整段，中间就只是插入
        for a in (k for k in range(len(seg)) if seg.startswith(source[:6], k)):
            head = next((i for i, (x, y) in enumerate(zip(source, seg[a:])) if x != y), len(source))
            tail_text = source[head:]
            z = seg.rfind(tail_text)
            if tail_text and z >= a + head:
                found.append((n.starts[j] + a, n.starts[j] + z + len(tail_text)))
    return found


def follow(old: str, new: str, char_start: int, char_end: int) -> tuple[int, int] | None:
    """原文被改写之后，对应的新文字在哪里。只用于已知是有意改写的地方；整段删掉或对不上时返回 None。"""
    if ("\r\n" in old) != ("\r\n" in new) or char_end <= char_start:
        return None
    o, n = Text(old), Text(new)
    ls, le = o.line_of(char_start) - 1, o.line_of(char_end - 1) - 1
    i0 = j0 = i1 = j1 = None
    for tag, a, b, c, d in difflib.SequenceMatcher(None, o.lines, n.lines, autojunk=False).get_opcodes():
        if b > ls and a <= le:
            if i0 is None:
                i0, j0 = a, c
            i1, j1 = b, d
    if i0 is None or j1 <= j0:
        return None
    at, to = o.starts[i0], n.starts[j0]
    words = lambda s, base: [(m.group(), base + m.start(), base + m.end()) for m in re.finditer(r"\w+|[^\w\s]", s)]
    ow, nw = words(old[at:o.starts[i1]], at), words(new[to:n.starts[j1]], to)
    if len(ow) * len(nw) > 25_000_000:
        return None
    first = next((k for k, w in enumerate(ow) if w[2] > char_start), None)
    last = next((k for k in range(len(ow) - 1, -1, -1) if ow[k][1] < char_end), None)
    if first is None or last is None or last < first:
        return None
    lo = hi = None
    for tag, a, b, c, d in difflib.SequenceMatcher(None, [w[0] for w in ow], [w[0] for w in nw], autojunk=False).get_opcodes():
        if a <= first < b:
            lo = c + (first - a if tag == "equal" else 0)
        if a <= last < b:
            hi = c + (last - a + 1 if tag == "equal" else d - c)
    return (nw[lo][1], nw[hi - 1][2]) if lo is not None and hi is not None and hi > lo else None


def migrate(old: str, new: str, char_start: int, char_end: int, source_text: str) -> Located:
    if ("\r\n" in old) != ("\r\n" in new):  # 编辑器或 AI 换了整个文件的换行符：按统一的换行符比较，位置再换算回来
        lf = lambda s: s.replace("\r\n", "\n")
        back = [i for i, ch in enumerate(new) if not (ch == "\r" and new[i + 1:i + 2] == "\n")] + [len(new)]
        loc = migrate(lf(old), lf(new), len(lf(old[:char_start])), len(lf(old[:char_end])), lf(source_text))
        if loc.char_start is not None:
            loc.char_start, loc.char_end = back[loc.char_start], back[loc.char_end - 1] + 1
        for c in loc.candidates:
            c.update(char_start=back[c["char_start"]], char_end=back[c["char_end"] - 1] + 1)
        return loc
    if old == new:
        t = Text(new)
        return t.located(char_start, char_end, 1.0, "unchanged")
    o, n = Text(old), Text(new)
    ls, le = o.line_of(char_start) - 1, o.line_of(max(char_start, char_end - 1)) - 1  # 0 起
    sm = difflib.SequenceMatcher(None, o.lines, n.lines, autojunk=False)
    ops = sm.get_opcodes()

    # 1. 锚点所在行完全未变：按行平移
    for tag, i1, i2, j1, j2 in ops:
        if tag == "equal" and i1 <= ls and le < i2:
            nl = j1 + (ls - i1)
            ncs = n.starts[nl] + (char_start - o.starts[ls])
            nce = ncs + (char_end - char_start)
            if new[ncs:nce] == source_text:
                reason = "unchanged" if nl == ls else "shifted"
                return n.located(ncs, nce, 1.0, reason)

    # 2. 锚点所在行被改动：只在对应的改动块内查找原文
    j_lo, j_hi = None, None
    for tag, i1, i2, j1, j2 in ops:
        if i2 > ls and i1 <= le or (i1 == i2 and i1 in (ls, le + 1)):
            j_lo = j1 if j_lo is None else min(j_lo, j1)
            j_hi = j2 if j_hi is None else max(j_hi, j2)
    hits: list[tuple[int, int]] = []
    if j_lo is not None and j_hi is not None and j_hi > j_lo:
        rs, re_ = n.starts[j_lo], n.starts[j_hi]
        start = rs
        while (k := new.find(source_text, start, re_)) >= 0:
            hits.append((k, k + len(source_text)))
            start = k + 1
    if len(hits) == 1:
        return n.located(*hits[0], confidence=0.85, reason="edited_nearby")

    if not hits and j_lo is not None and j_hi is not None:
        grown = _grown(n, j_lo, j_hi, source_text)
        if len(grown) == 1:
            return n.located(*grown[0], confidence=0.8, reason="inserted_within")

    loc = Located("needs_confirm", 0.0)
    if len(hits) > 1:
        loc.reason = "ambiguous_after_edit"
        loc.candidates = [_cand(n, a, b, "exact_in_hunk") for a, b in hits]
        return loc

    loc.reason = "source_text_changed_or_deleted"
    # 候选：改动块内最相似的片段，以及全文中逐字相同的其他位置（如重复句）
    if j_lo is not None and j_hi is not None and j_hi > j_lo:
        best = None
        for j in range(j_lo, j_hi):
            seg = n.lines[j].rstrip("\r\n")
            r = difflib.SequenceMatcher(None, normalize(seg), normalize(source_text), autojunk=False).ratio()
            if r >= 0.5 and (best is None or r > best[0]):
                lead = len(seg) - len(seg.lstrip())
                best = (r, n.starts[j] + lead, n.starts[j] + len(seg))
        if best:
            loc.candidates.append(_cand(n, best[1], best[2], "similar_in_hunk", best[0]))
    start = 0
    while (k := new.find(source_text, start)) >= 0:
        loc.candidates.append(_cand(n, k, k + len(source_text), "same_text_elsewhere"))
        start = k + 1
    return loc
