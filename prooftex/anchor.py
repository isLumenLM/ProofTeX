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
        return text.located(*hits[0], confidence=1.0, reason="exact")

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
            return text.located(*chits[0], confidence=0.95, reason="exact_ignoring_spaces")

    # 模糊匹配：PDF 文字与源码常因宏、引用编号、连字符不同而无法逐字对应
    sm = difflib.SequenceMatcher(None, norm, sel, autojunk=False)
    blocks = [b for b in sm.get_matching_blocks() if b.size >= 3]
    matched = sum(b.size for b in blocks)
    ratio = matched / max(1, len(sel))
    if blocks and ratio >= FUZZY_ACCEPT:
        cs = ws + idx[blocks[0].a]
        ce = ws + idx[blocks[-1].a + blocks[-1].size - 1] + 1
        span_len = len(normalize(content[cs:ce]))
        if span_len <= len(sel) * 1.6 + 20:  # 匹配块过于分散时不接受
            return text.located(cs, ce, confidence=round(0.9 * ratio, 3), reason="fuzzy")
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
