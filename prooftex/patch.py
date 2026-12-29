"""纯函数：在可能已变化的文件上应用一组行编辑（冲突检测），以及引用与环境完整性检查。

不依赖数据库，便于单独测试。行号一律为 0 起、左闭右开，对外展示时再 +1。
"""
from __future__ import annotations

import difflib
import re

def lines(text: str) -> list[str]:
    return text.splitlines(keepends=True)


_ENV = re.compile(r"\\(begin|end)\s*\{([^}]*)\}")


def env_balance(text: str) -> dict[str, int]:
    """统计各环境 \\begin 减 \\end 的差，忽略 % 注释。"""
    bal: dict[str, int] = {}
    for ln in text.splitlines():
        ln = re.split(r"(?<!\\)%", ln, maxsplit=1)[0]
        for kind, env in _ENV.findall(ln):
            bal[env] = bal.get(env, 0) + (1 if kind == "begin" else -1)
    return {k: v for k, v in bal.items() if v}


class Conflict(Exception):
    def __init__(self, items: list[dict]):
        super().__init__(f"{len(items)} 处冲突")
        self.items = items


def apply_edits(source: str, target: str, edits: list[tuple[int, int, str, str]]) -> str:
    """把基于 source 的一组编辑应用到 target。

    edits：(起始行, 结束行, 期望的原文, 替换文本)，行号基于 source。
    target 可能已与 source 不同（作者在审阅期间又改过）。只有编辑区域及前后各一行在 target 中
    原样存在时才应用，否则整体抛出 Conflict，不做部分写入。
    """
    src, tgt = lines(source), lines(target)
    for s0, s1, expect, _ in edits:
        if "".join(src[s0:s1]) != expect:
            raise ValueError(f"编辑与源版本不符（第 {s0 + 1} 行）")
    if source == target:
        mapped = [(s0, s1, rep) for s0, s1, _, rep in edits]
    else:
        sm = difflib.SequenceMatcher(None, src, tgt, autojunk=False)
        line_map: dict[int, int] = {}
        for tag, i1, i2, j1, j2 in sm.get_opcodes():
            if tag == "equal":
                for k in range(i2 - i1):
                    line_map[i1 + k] = j1 + k
        mapped, conflicts = [], []
        for s0, s1, expect, rep in edits:
            lo, hi = max(0, s0 - 1), min(len(src), s1 + 1)  # 带一行上下文
            ctx = range(lo, hi)
            ok = all(k in line_map for k in ctx) and all(
                line_map[k + 1] == line_map[k] + 1 for k in range(lo, hi - 1))
            if not ok:
                conflicts.append({"source_line": s0 + 1, "expected": expect[:300]})
                continue
            if s0 < len(src) and s0 in line_map:
                t0 = line_map[s0]
            elif s0 > 0:
                t0 = line_map[s0 - 1] + 1
            else:
                t0 = 0
            mapped.append((t0, t0 + (s1 - s0), rep))
        if conflicts:
            raise Conflict(conflicts)
    mapped.sort()
    for (a0, a1, _), (b0, _, _) in zip(mapped, mapped[1:]):
        if b0 < a1:
            raise Conflict([{"source_line": a0 + 1, "expected": "改动块互相重叠"}])
    out = list(tgt)
    for t0, t1, rep in sorted(mapped, reverse=True):
        out[t0:t1] = lines(rep)
    return "".join(out)


def line_edits(old: str, new: str) -> list[tuple[int, int, str, str]]:
    """把 old 变成 new 的行编辑，格式同 apply_edits。"""
    a, b = lines(old), lines(new)
    return [(i1, i2, "".join(a[i1:i2]), "".join(b[j1:j2]))
            for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes() if tag != "equal"]


# ---------- 引用完整性 ----------
_LABEL = re.compile(r"\\label\s*\{([^}]*)\}")
_REF = re.compile(r"\\(?:ref|eqref|autoref|cref|Cref|pageref|nameref)\s*\{([^}]*)\}")


def _strip_comments(text: str) -> str:
    return "\n".join(re.split(r"(?<!\\)%", ln, maxsplit=1)[0] for ln in text.splitlines())


def undefined_refs(files: dict[str, str]) -> set[str]:
    texts = [_strip_comments(t) for t in files.values()]
    labels = {k.strip() for t in texts for k in _LABEL.findall(t)}
    refs = {k.strip() for t in texts for g in _REF.findall(t) for k in g.split(",")}
    return {r for r in refs if r and r not in labels}


def integrity_problems(base: dict[str, str], final: dict[str, str]) -> list[dict]:
    """写回结果相对基线新出现的问题：未定义引用、环境不配对。"""
    problems = []
    for key in sorted(undefined_refs(final) - undefined_refs(base)):
        problems.append({"kind": "undefined_ref", "label": key,
                         "message": f"\\ref{{{key}}} 引用的标签在写回结果中不存在"})
    for rel, text in sorted(final.items()):
        before = env_balance(base.get(rel, ""))
        after = env_balance(text)
        for env in sorted(set(after) - set(before)):
            problems.append({"kind": "unbalanced_environment", "file": rel, "env": env,
                             "message": f"{rel} 中环境 {env} 的 \\begin 与 \\end 不配对"})
    return problems
