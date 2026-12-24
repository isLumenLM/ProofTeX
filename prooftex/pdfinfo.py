"""读取 PDF 各页尺寸（MediaBox），用于把矩形归一化到 [0, 1]。

只做最小解析：普通对象按 `N 0 obj` 切分，压缩对象流（/ObjStm）按其偏移表切分。
页面顺序取对象出现顺序，对单栏顺序生成的 LaTeX 输出成立；解析失败返回空列表，
调用方应退回到不归一化的坐标，而不是猜测页面大小。
"""
from __future__ import annotations

import re
import zlib
from pathlib import Path

_OBJ = re.compile(rb"(\d+)\s+\d+\s+obj\b")
_PAGE = re.compile(rb"/Type\s*/Page(?![a-zA-Z])")
_PAGES = re.compile(rb"/Type\s*/Pages\b")
_MEDIABOX = re.compile(rb"/MediaBox\s*\[\s*([-\d.\s]+)\]")
_KIDS = re.compile(rb"/Kids\s*\[([^\]]*)\]")


def _objects(data: bytes) -> dict[int, bytes]:
    objs: dict[int, bytes] = {}
    marks = list(_OBJ.finditer(data))
    for i, m in enumerate(marks):
        end = marks[i + 1].start() if i + 1 < len(marks) else len(data)
        body = data[m.end():end]
        objs[int(m.group(1))] = body
        if b"/ObjStm" in body[:300]:
            objs.update(_objstm(body))
    return objs


def _objstm(body: bytes) -> dict[int, bytes]:
    head = body[: body.find(b"stream")]
    n = re.search(rb"/N\s+(\d+)", head)
    first = re.search(rb"/First\s+(\d+)", head)
    s = re.search(rb"stream\r?\n", body)
    if not (n and first and s):
        return {}
    try:
        raw = zlib.decompressobj().decompress(body[s.end():])
    except zlib.error:
        return {}
    nums = raw[: int(first.group(1))].split()
    pairs = [(int(nums[i]), int(nums[i + 1])) for i in range(0, min(len(nums), 2 * int(n.group(1))), 2)]
    out = {}
    base = int(first.group(1))
    for i, (num, off) in enumerate(pairs):
        end = base + pairs[i + 1][1] if i + 1 < len(pairs) else len(raw)
        out[num] = raw[base + off:end]
    return out


def page_sizes(pdf: str | Path) -> list[tuple[float, float]]:
    objs = _objects(Path(pdf).read_bytes())
    # 优先沿页树 /Kids 取顺序，MediaBox 可从父节点继承
    root = next((k for k, v in objs.items() if _PAGES.search(v) and b"/Parent" not in v), None)
    pages: list[tuple[float, float]] = []

    def walk(num: int, inherited, depth: int = 0):
        body = objs.get(num)
        if body is None or depth > 32:
            return
        box = _MEDIABOX.search(body)
        size = _wh(box) if box else inherited
        if _PAGES.search(body):
            kids = _KIDS.search(body)
            for ref in re.findall(rb"(\d+)\s+\d+\s+R", kids.group(1) if kids else b""):
                walk(int(ref), size, depth + 1)
        elif _PAGE.search(body) and size:
            pages.append(size)

    if root is not None:
        walk(root, None)
    return pages


def _wh(m: re.Match) -> tuple[float, float]:
    x0, y0, x1, y1 = (float(v) for v in m.group(1).split()[:4])
    return (round(x1 - x0, 3), round(y1 - y0, 3))
