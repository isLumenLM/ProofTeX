"""纯 Python 的 SyncTeX 解析与正反向查询。

坐标统一为 PDF 点（bp），原点在页面左上角，y 向下增大，与 PDF.js 视口方向一致。
SyncTeX 只精确到源码行（列号通常为 -1），结果只作为候选，调用方必须再用原文核对。
"""
from __future__ import annotations

import gzip
import os
import re
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path

SP_PER_PT = 65536.0
BP_PER_PT = 72.0 / 72.27

# 编译生成的中间文件不作为批注定位目标
GENERATED_SUFFIXES = {".aux", ".out", ".bbl", ".toc", ".lof", ".lot", ".nav", ".snm", ".ind", ".gls"}

_RECORD = re.compile(
    r"^(?P<kind>[\[\(vhxkg$])(?P<tag>\d+),(?P<line>\d+)(?:,(?P<col>-?\d+))?"
    r":(?P<h>-?\d+),(?P<v>-?\d+)(?::(?P<rest>.*))?$"
)


@dataclass
class Box:
    kind: str  # '[' 竖直盒  '(' 水平盒  'v'/'h' 空盒
    tag: int
    line: int
    h: float
    v: float  # 基线
    w: float
    ht: float
    dp: float
    leaves: list["Leaf"] = field(default_factory=list)

    @property
    def bbox(self) -> tuple[float, float, float, float]:
        return (self.h, self.v - self.ht, self.h + self.w, self.v + self.dp)

    def contains(self, x: float, y: float, slack: float = 0.0) -> bool:
        x0, y0, x1, y1 = self.bbox
        return x0 - slack <= x <= x1 + slack and y0 - slack <= y <= y1 + slack


@dataclass
class Leaf:
    kind: str  # x k g $ 以及空盒
    tag: int
    line: int
    h: float
    v: float
    width: float
    hbox: Box | None


@dataclass
class Page:
    number: int
    boxes: list[Box] = field(default_factory=list)
    leaves: list[Leaf] = field(default_factory=list)


def _is_prose(hb: Box, tags: set[int], start: int, end: int) -> bool:
    """环境之前那一段正文的行：混有更早的源码行；或整行就记在环境开头，而环境自己的内容都记在后面的行。"""
    if any(x.tag in tags and x.line < start for x in hb.leaves):
        return True
    if hb.line != start:
        return False
    if end > start:
        return True
    last = hb.leaves[-1]  # 一行写完的 $$…$$：段落末行以右边界处的空白收尾
    return last.kind == "g" and last.h >= hb.bbox[2] - 1 and not any(x.kind == "$" for x in hb.leaves) and hb.leaves[0].kind == "x"


def _frame(page: Page, lua: bool = False) -> tuple[set[int], set[int]]:
    """换页时由 TeX 自动排出的部分：页眉、页脚，以及整页、整栏的外框。返回这些盒子和记录的 id。

    它们都记在“换页那一刻正好读到的源码行”上，和那一行的内容无关；不去掉的话，那一行是公式时，公式就会占满整页。
    正文区是在那一刻排出的盒子里，装下其余各行的最小一个；它之外的就是页眉和页脚。
    lua：LuaTeX 在那一刻还会把各行里零星的字也记到这一行上。这一行的内容不会装在更早排好的盒子里，凭这个认。
    """
    if not page.boxes:
        return set(), set()
    key = (page.boxes[0].tag, page.boxes[0].line)
    rows = [((b.bbox[0] + b.bbox[2]) / 2, (b.bbox[1] + b.bbox[3]) / 2, len(b.leaves)) for b in page.boxes if b.kind == "(" and any((x.tag, x.line) != key for x in b.leaves)]
    total = sum(n for *_, n in rows)
    if not total:
        return set(), set()
    made = [b for b in page.boxes if b.kind in "[(" and (b.tag, b.line) == key and b.w > 0]  # 双栏时两栏由一个横盒并排装着
    holds = [b for b in made if sum(n for _, y, n in rows if b.bbox[1] <= y <= b.bbox[3]) >= 0.97 * total]
    stray = {id(x) for x in page.leaves if lua and (x.tag, x.line) == key and x.hbox is not None and (x.hbox.tag, x.hbox.line) != key}
    if not holds:
        return set(), stray
    top, bottom = min((b.bbox[1::2] for b in holds), key=lambda y: y[1] - y[0])
    outside = lambda b: b.bbox[3] <= top + 0.5 or b.bbox[1] >= bottom - 0.5
    # 页首有跨栏的标题或宽图时，并排装着两栏的横盒在它下面，装不下整页：里面大半是别的行的，也是外框
    holds += [b for b in made if b not in holds and sum(n for x, y, n in rows if b.contains(x, y)) >= 0.3 * total]
    boxes = {id(b) for b in holds} | {id(b) for b in page.boxes if (b.tag, b.line) == key and (outside(b) or b.w <= 0)}
    return boxes, {id(x) for x in page.leaves if (x.tag, x.line) == key and x.hbox is not None and id(x.hbox) in boxes} | stray


def _fold(name: str) -> str:
    """只用来排除：大小写、组合字符的写法不同的，也算同名。"""
    return unicodedata.normalize("NFC", name).casefold()


def pieces(rects: list, gap: float = 40.0) -> list[list[float]]:
    """公式的各行合成外框。跨栏的公式分在两栏里，各成一框，不能并成盖住整页的一个。"""
    groups: list[list] = []
    for r in [r for r in rects if r[2] - r[0] > 0.5 or r[3] - r[1] > 0.5] or rects:  # 标签、超链接的锚点只是一个点，不算公式的一块
        # 同一行的（公式和它的编号），或同一栏里上下挨着的
        near = [g for g in groups if any((dy := min(r[3], q[3]) - max(r[1], q[1])) > 0 or dy > -gap and min(r[2], q[2]) > max(r[0], q[0]) for q in g)]
        groups = [g for g in groups if g not in near] + [[r, *(q for g in near for q in g)]]
    out = [[min(r[0] for r in g), min(r[1] for r in g), max(r[2] for r in g), max(r[3] for r in g)] for g in groups]
    return sorted(out, key=lambda r: (r[0], r[1]))


class SyncTeX:
    def __init__(self, inputs: dict[int, str], pages: dict[int, Page], lua: bool = False):
        self.inputs = inputs  # tag -> 编译时记录的原始路径
        self.pages = pages
        self.rel: dict[int, str] = {}  # tag -> 项目相对路径（只含项目内文件）
        # (tag, 行号) -> [(页, 页内序号, 记录或盒子)]：长论文中要查上百次，不能每次扫描全部页面
        self._by_line: dict[tuple[int, int], list[tuple]] = {}
        self._boxes: dict[tuple[int, int], list[tuple]] = {}
        self._auto = {num: _frame(page, lua) for num, page in pages.items()}  # 行号换算（renumber）之前就认出来
        self._index()

    def _index(self) -> None:
        self._by_line.clear()
        self._boxes.clear()
        for num, page in self.pages.items():
            boxes, leaves = self._auto[num]
            for i, leaf in enumerate(page.leaves):
                if id(leaf) in leaves:
                    continue
                self._by_line.setdefault((leaf.tag, leaf.line), []).append((num, i, leaf))
            for i, box in enumerate(page.boxes):
                if id(box) in boxes:
                    continue
                self._boxes.setdefault((box.tag, box.line), []).append((num, i, box))

    # ---------- 解析 ----------
    @classmethod
    def load(cls, path: str | Path) -> "SyncTeX":
        path = Path(path)
        opener = gzip.open if path.suffix == ".gz" else open
        with opener(path, "rt", encoding="utf-8", errors="replace") as f:
            return cls.parse(f.read().splitlines())

    @classmethod
    def parse(cls, lines: list[str]) -> "SyncTeX":
        inputs: dict[int, str] = {}
        unit, mag, xoff, yoff = 1.0, 1000.0, 0.0, 0.0
        it = iter(lines)
        for raw in it:
            if raw.startswith("Input:"):
                _, tag, p = raw.split(":", 2)
                inputs[int(tag)] = p
            elif raw.startswith("Unit:"):
                unit = float(raw[5:])
            elif raw.startswith("Magnification:"):
                mag = float(raw[14:])
            elif raw.startswith("X Offset:"):
                xoff = float(raw[9:])
            elif raw.startswith("Y Offset:"):
                yoff = float(raw[9:])
            elif raw.startswith("Content:"):
                break

        scale = unit * (mag / 1000.0) / SP_PER_PT * BP_PER_PT

        def pos(val: str, off: float) -> float:
            return (float(val) * unit * (mag / 1000.0) + off) / SP_PER_PT * BP_PER_PT

        pages: dict[int, Page] = {}
        below = above = 0  # 竖盒里的内容在记录的位置之下还是之上
        page: Page | None = None
        stack: list[Box] = []
        same = (1.0, 0.0, 0.0)
        zoom = [same]  # 与 stack 对应：各盒内的记录要怎样换算成纸面上的位置（比例、横移、纵移）
        for raw in it:
            if not raw:
                continue
            c = raw[0]
            if c == "{":
                page = Page(int(raw[1:]))
                pages[page.number] = page
                stack, zoom = [], [same]
                continue
            if c == "}":
                page, stack, zoom = None, [], [same]
                continue
            if c in "])":
                if stack:
                    stack.pop()
                    zoom.pop()
                continue
            if c == "I" and raw.startswith("Input:"):  # 正文中途也可能出现新输入
                _, tag, p = raw.split(":", 2)
                inputs[int(tag)] = p
                continue
            if page is None:
                if raw.startswith("Postamble:"):
                    break
                continue
            m = _RECORD.match(raw)
            if not m:
                continue
            kind, tag, line = m["kind"], int(m["tag"]), int(m["line"])
            k, dx, dy = zoom[-1]
            h, v = k * pos(m["h"], xoff) + dx, k * pos(m["v"], yoff) + dy
            rest = (m["rest"] or "").split(",")
            parent_h = next((b for b in reversed(stack) if b.kind == "("), None)
            if kind in "[(vh":
                w, ht, dp = (float(x) * scale * k for x in (rest + ["0", "0", "0"])[:3])
                # 缩小过的图和表（width=、\\resizebox）：记录的仍是原始大小。盒子比装着它的盒子还高，只有这种情况会出现
                if kind == "(" and abs(w) < 0.01 and parent_h and 1 < parent_h.ht < 0.98 * ht:
                    s = parent_h.ht / ht
                    ht, dp = ht * s, dp * s
                    k, dx, dy = k * s, h - s * h + s * dx, v - s * v + s * dy
                box = Box(kind, tag, line, h, v, w, ht, dp)
                page.boxes.append(box)
                if stack and stack[-1].kind == "[" and stack[-1].ht > 1 and ht + dp > 1:
                    if v > stack[-1].v + stack[-1].dp + 1:
                        below += 1
                    else:
                        above += 1
                if kind in "[(":
                    stack.append(box)
                    zoom.append((k, dx, dy))
                if kind in "vh":
                    leaf = Leaf(kind, tag, line, h, v, w, parent_h)
                    page.leaves.append(leaf)
                    if parent_h:
                        parent_h.leaves.append(leaf)
            else:
                width = float(rest[0]) * scale * k if kind == "k" and rest[0] else 0.0
                leaf = Leaf(kind, tag, line, h, v, width, parent_h)
                page.leaves.append(leaf)
                if parent_h:
                    parent_h.leaves.append(leaf)
        lua = below > above
        if lua:  # LuaTeX 记的是竖盒的顶端，别的引擎记的是基线：统一成基线
            for pg in pages.values():
                for b in pg.boxes:
                    if b.kind in "[v":
                        b.v += b.ht
        return cls(inputs, pages, lua)

    # ---------- 输入文件映射 ----------
    def map_inputs(self, root: Path, exclude_dirs: tuple[str, ...] = ()) -> dict[int, str]:
        """把编译时的绝对路径映射为项目相对路径。

        编译可能发生在另一台机器（如通过 SSH 在 Windows 上），所以不比较绝对前缀，
        而是取路径后缀中最长的、在项目内真实存在的那一段。
        """
        root = root.resolve()
        self.rel = {}
        here = {_fold(x) for x in os.listdir(root)} | {".."}
        for tag, raw in self.inputs.items():
            parts = [p for p in raw.replace("\\", "/").split("/") if p not in ("", ".")]
            for i, first in enumerate(parts):
                if _fold(first) not in here:  # 绝大多数是宏包：开头这一段就不在稿件目录里，不用去问磁盘（Windows 上一次要 1 毫秒）
                    continue
                cand = "/".join(parts[i:])
                if ":" in cand or not (root / cand).is_file():
                    continue
                full = (root / cand).resolve()
                if full.is_relative_to(root):
                    rel = full.relative_to(root).as_posix()
                    generated = Path(rel).suffix.lower() in GENERATED_SUFFIXES or any(
                        rel == d or rel.startswith(d.rstrip("/") + "/") for d in exclude_dirs
                    )
                    if not generated:
                        self.rel[tag] = rel
                    break
        return self.rel

    def map_prefix(self, prefix: str, rels: set[str]) -> set[str]:
        """把某个文件夹下的输入文件当作项目内的同名文件（修订稿改写过的源文件）。返回实际用到的。"""
        used = set()
        for tag, raw in self.inputs.items():
            path = "/" + "/".join(x for x in raw.replace("\\", "/").split("/") if x not in ("", "."))
            i = path.rfind("/" + prefix)
            rel = path[i + 1 + len(prefix):] if i >= 0 else None
            if rel in rels:
                self.rel[tag] = rel
                used.add(rel)
        return used

    def renumber(self, maps: dict[str, list[int]]) -> None:
        """换算行号：maps[文件][行号 - 1] = 新行号。"""
        for page in self.pages.values():
            for x in (*page.leaves, *page.boxes):
                m = maps.get(self.rel.get(x.tag))
                if m and 1 <= x.line <= len(m):
                    x.line = m[x.line - 1]
        self._index()

    def tag_for(self, rel: str) -> list[int]:
        return [t for t, r in self.rel.items() if r == rel]

    # ---------- 正向：源码行 -> PDF ----------
    def forward(self, rel: str, line_start: int, line_end: int | None = None, block: bool = False) -> list[dict]:
        """返回按页分组的近似矩形。矩形来自 SyncTeX 记录，只精确到行，界面需再用文本层细化。

        block：这几行是一个图、表或公式环境。环境前面的段落在读到环境开头时才排版，记录会挂在开头那一行，要排除。
        """
        line_end = line_end or line_start
        tags = set(self.tag_for(rel))
        out = []

        def by_page(index: dict) -> dict[int, list[tuple]]:
            got: dict[int, list[tuple]] = {}
            for tag in tags:
                for line in range(line_start, line_end + 1):
                    for num, i, x in index.get((tag, line), ()):
                        got.setdefault(num, []).append((i, x))
            return got
        leaves, boxes = by_page(self._by_line), by_page(self._boxes)
        if block:
            own = {num: [(i, x) for i, x in got if x.hbox and not _is_prose(x.hbox, tags, line_start, line_end)] for num, got in leaves.items()}
            if any(own.values()):  # 只有前面那段正文的页不算：公式在下一页
                leaves = {num: got for num, got in own.items() if got}
                boxes = {num: got for num, got in boxes.items() if num in leaves}
        for num in sorted(leaves.keys() | boxes.keys()):
            rects = []
            seen: set[int] = set()
            found = [x for _, x in sorted(leaves.get(num, ()), key=lambda x: x[0])]
            for leaf in found:
                hb = leaf.hbox
                if hb is None or id(hb) in seen:
                    continue
                seen.add(id(hb))
                own = [l for l in hb.leaves if l.tag in tags and line_start <= l.line <= line_end]
                x0, y0, x1, y1 = hb.bbox
                if len(own) < len(hb.leaves):  # 这一排还混有其他源码行，只取本行记录覆盖的范围
                    first = min(l.h for l in own)  # 记录在词后面的空格上，行首的词没有记录：从前一条记录算起
                    x0 = max((l.h + max(l.width, 0) for l in hb.leaves if l.h < first and l not in own), default=x0)
                    x0 = min(x0, first)
                    x1 = max(l.h + l.width for l in own)
                    later = [l.h for l in hb.leaves if l.h > x1 and l not in own]
                    x1 = min(later) if later else hb.bbox[2]
                rects.append([round(x0, 2), round(y0, 2), round(x1, 2), round(y1, 2)])
            if not rects:  # 没有落在水平盒里的记录（如插图），退回到盒子本身
                for _, box in sorted(boxes.get(num, ()), key=lambda x: x[0]):
                    if box.w > 0:
                        x0, y0, x1, y1 = box.bbox
                        rects.append([round(x0, 2), round(y0, 2), round(x1, 2), round(y1, 2)])
                        break
            if rects:
                rects.sort(key=lambda r: (r[1], r[0]))
                out.append({"page": num, "rects": rects, "box": num not in leaves})
        if any(not x["box"] for x in out):  # 有的页上能精确到行，就不要另一页上整栏大小的盒子（列表、浮动体跨页时会有）
            out = [x for x in out if not x["box"]]
        for x in out:
            del x["box"]
        return out

    def heading(self, rel: str, line: int) -> tuple[int, float, float] | None:
        """写着标题的这一行源码排在哪里：(页, x, y)。

        标题前面没有空行时，前一段的各行也记在这一行上，但里面有更早的源码行，或者来自前一个文件；换页时整栏的外框也会记上，但高得多。
        """
        tags, rows = set(self.tag_for(rel)), []
        for num, _, x in sorted((r for t in tags for r in self._by_line.get((t, line), ())), key=lambda r: r[:2]):
            hb = x.hbox
            if hb and hb.w > 1 and hb.ht + hb.dp < 60 and all(y.tag in tags and y.line >= line for y in hb.leaves if y.tag in self.rel) and (num, hb) not in rows:
                rows.append((num, hb))
        same = lambda a, b: a[0] == b[0] and abs(a[1].v - b[1].v) < 1
        # XeTeX 不记文字，前一段只剩一个词的末行会混进来：标题的编号另装在一个小盒子里，同一排有两个的才是
        sure = [r for r in rows if any(y.kind == "x" for y in r[1].leaves)] or [r for r in rows if any(q is not r and same(q, r) for q in rows)] or rows
        return (sure[0][0], sure[0][1].h, min(b.v - b.ht for n, b in rows if same((n, b), sure[0]))) if sure else None

    def floats(self, rel: str, line_start: int, line_end: int) -> list[dict]:
        """图、表等浮动体的外框：在 \\end 那一行装好的竖盒，图、表格和标题都在里面。没有这样的盒子时按各行的位置合并。"""
        tags, out = set(self.tag_for(rel)), {}

        def mixed(num: int, b: Box) -> bool:  # 装的多半是别的源码行：是正好在这一行排好的一栏，不是浮动体（LuaTeX 会混进几条零星的）
            mine = [line_start <= x.line <= line_end for x in self.pages[num].leaves if x.tag in tags and b.contains(x.h, x.v, -1)]
            return sum(mine) < len(mine) / 2
        for tag in tags:
            for num, _, b in self._boxes.get((tag, line_end), ()):
                if (b.kind == "[" and b.w > 1 and b.ht + b.dp > 4 and (num not in out or b.w * (b.ht + b.dp) > out[num].w * (out[num].ht + out[num].dp))
                        and not mixed(num, b)):
                    out[num] = b
        if out:
            return [{"page": num, "rects": [[round(v, 2) for v in b.bbox]]} for num, b in sorted(out.items())]
        return self.forward(rel, line_start, line_end, block=True)

    # ---------- 反向：PDF 点 -> 源码行候选 ----------
    def reverse(self, page_no: int, x: float, y: float, limit: int = 5) -> list[dict]:
        page = self.pages.get(page_no)
        if page is None:
            return []
        known = set(self.rel)
        cands: list[tuple[float, int, int, str]] = []

        hboxes = [b for b in page.boxes if b.kind == "(" and b.contains(x, y, slack=1.0)]
        hboxes.sort(key=lambda b: b.w * (b.ht + b.dp))
        for hb in hboxes[:1]:
            leaves = [l for l in hb.leaves if l.tag in known]
            before = [l for l in leaves if l.h <= x]
            if before:
                best = max(before, key=lambda l: l.h)
                cands.append((0.0, best.tag, best.line, "text_line"))
            for l in sorted(leaves, key=lambda l: abs(l.h - x)):
                cands.append((1.0 + abs(l.h - x) / 1000, l.tag, l.line, "same_row"))

        if not hboxes:  # 点落在行间空白：取垂直距离最近的文字行
            rows = [b for b in page.boxes if b.kind == "(" and any(l.tag in known for l in b.leaves)]
            def gap(b: Box) -> float:
                x0, y0, x1, y1 = b.bbox
                return max(y0 - y, 0, y - y1) + max(x0 - x, 0, x - x1)
            rows = [b for b in rows if gap(b) <= 12.0]
            rows.sort(key=gap)
            for b in rows[:2]:
                leaves = [l for l in b.leaves if l.tag in known]
                best = min(leaves, key=lambda l: abs(l.h - x))
                cands.append((1.5 + gap(b) / 100, best.tag, best.line, "nearest_row"))

        boxes = [b for b in page.boxes if b.tag in known and b.contains(x, y)]
        boxes.sort(key=lambda b: b.w * (b.ht + b.dp))
        for i, b in enumerate(boxes):
            cands.append((2.0 + i, b.tag, b.line, "enclosing_box"))

        if not cands:  # 点落在空白处：取最近的同页记录
            near = sorted(
                (l for l in page.leaves if l.tag in known),
                key=lambda l: abs(l.v - y) * 10 + abs(l.h - x),
            )
            for l in near[:limit]:
                cands.append((10.0, l.tag, l.line, "nearest"))

        out, seen = [], set()
        for score, tag, line, reason in sorted(cands, key=lambda c: c[0]):
            key = (self.rel[tag], line)
            if key in seen:
                continue
            seen.add(key)
            out.append({"file": key[0], "line": line, "reason": reason})
            if len(out) >= limit:
                break
        return out
