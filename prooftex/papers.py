"""多份稿件的总览：每份写到哪了、有什么等作者处理、什么时候截止。

列表来自打开过的稿件（recent.json）；数字都从各稿件自己的数据库读，不编译，也不改动稿件。
"""
from __future__ import annotations

import datetime
import os
import re
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from prooftex import handoff, importer, progress
from prooftex.db import now
from prooftex.errors import ProofTeXError
from prooftex.service import Project

_TITLE = re.compile(r"\\title\*?\s*(?:\[[^\]]*\])?\s*\{((?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)\}")
_reports: dict[str, tuple[tuple, dict]] = {}  # 稿件目录 → (依据, 进度)：没有新编译、没有改定稿标记时不重算


def overview(full: bool = True) -> list[dict]:
    """full：连同进度和最近改动；切换菜单只要数目，不用算这些。文件夹找不到的也列出（可能只是移动硬盘没接上）。"""
    items = importer.remembered()
    with ThreadPoolExecutor(4) as pool:
        return list(pool.map(lambda i: _row(i, full), items))


def _row(item: dict, full: bool) -> dict:
    root = Path(item["path"])
    row = {"path": item["path"], "name": item.get("name") or root.name, "folder": root.parent.name, "opened_at": item.get("opened_at"),
           "title": "", "missing": not root.is_dir(), "deadline": None, "review": 0, "answered": 0, "todo": 0, "ai": None, "failed": False}
    if row["missing"]:
        return row
    try:
        p = Project(root)
    except (ProofTeXError, OSError, sqlite3.Error) as e:
        return {**row, "error": f"读不出这份稿件的记录：{e}"}
    try:
        ai = handoff.current(p)
        last = p.latest_build(ok_only=False)
        row.update(title=title(p), deadline=p._meta("deadline") or None, ai=ai and ai["agent"], failed=bool(last) and last["status"] == "failed", **counts(p))
        if full:
            row["progress"] = _report(p)
            row["touched_at"] = p.conn.execute("SELECT MAX(at) FROM events").fetchone()[0]
    except (ProofTeXError, OSError, sqlite3.Error, ValueError) as e:
        row["error"] = f"读不出这份稿件的记录：{e}"
    finally:
        p.conn.close()
    return row


def counts(p) -> dict:
    """review 等作者确认；answered AI 回复了、等作者看；todo 等 AI 处理。"""
    out = {"review": 0, "answered": 0, "todo": 0}
    for status, actor in p.conn.execute(
            "SELECT status, (SELECT actor FROM replies WHERE comment_id = comments.id ORDER BY id DESC LIMIT 1) FROM comments WHERE status != 'resolved'"):
        out["review" if status == "awaiting_review" else "answered" if status == "pending" and actor == "agent" else "todo"] += 1
    return out


def title(p) -> str:
    """主文件里的论文标题；写在别的文件里的不找。"""
    try:
        with open(p.root / p.config().main, "rb") as f:
            src = f.read(200_000).decode("utf-8", "replace")
    except OSError:
        return ""
    m = _TITLE.search(re.sub(r"(?<!\\)%.*", "", src))
    if not m:
        return ""
    s = re.sub(r"\\(?:thanks|footnote|vspace|hspace|label)\*?\s*\{[^{}]*\}", " ", m[1])
    s = re.sub(r"\\\\(?:\[[^\]]*\])?|\\[A-Za-z]+\*?|[{}$~]", " ", s)
    return " ".join(re.sub(r"\\([&%_#$])", r"\1", s).split())[:200]


def _report(p) -> dict | None:
    b = p.latest_build()
    if b is None:
        return None
    key = (b["id"], b["finished_at"], p._meta("final_sections"), p._meta("main"))
    hit = _reports.get(str(p.root))
    if not hit or hit[0] != key:
        r = progress.report(p)
        body = [s for s in r["sections"] if s["state"] != "heading"]
        hit = _reports[str(p.root)] = (key, {
            "words": r["words"], "unit": r["unit"], "final": r["final"], "total": r["total"], "gaps": sum(len(s["gaps"]) for s in body)})
    return hit[1]


def _known(path: str) -> str:
    """只认列表里有的稿件。"""
    want = os.path.normcase(str(path))
    for i in importer.remembered():
        if os.path.normcase(i["path"]) == want:
            return i["path"]
    raise ProofTeXError("paper_not_found", "列表里没有这份稿件")


def set_deadline(path: str, date: str | None) -> None:
    root = _known(path)
    if date:
        try:
            date = datetime.date.fromisoformat(date).isoformat()
        except ValueError:
            raise ProofTeXError("bad_date", f"日期不对：{date}") from None
    p = Project(root)
    try:
        p._set_meta("deadline", date or "")
    finally:
        p.conn.close()


def forget(path: str) -> None:
    """从列表移除。稿件和批注记录都留着，重新打开这个文件夹就回来。"""
    importer.forget(_known(path))


def days_left(date: str) -> int:
    return (datetime.date.fromisoformat(date) - datetime.date.fromtimestamp(now())).days


def text() -> str:
    """给 AI 看的纯文本。"""
    rows = overview()
    if not rows:
        return "还没有打开过稿件。"
    out = [f"共 {len(rows)} 份稿件，最近打开的在前。要处理某一份，在命令后加上它的 --project。", ""]
    for r in rows:
        out.append(f"- {r['name']}" + (f"：{r['title']}" if r["title"] else ""))
        if r["missing"]:
            out.append(f"  - 找不到文件夹：{r['path']}")
            continue
        out.append(f"  - --project \"{Path(r['path']).as_posix()}\"")
        if r.get("error"):
            out.append(f"  - {r['error']}")
            continue
        facts = [f"{n} 条{what}" for n, what in ((r["todo"], "批注待处理"), (r["answered"], "已回复、等作者看"), (r["review"], "已改好、等作者确认")) if n]
        if r["ai"]:
            facts.append(f"{r['ai']} 正在修改")
        if r["failed"]:
            facts.append("最近一次编译失败")
        out.append(f"  - {'；'.join(facts) or '没有待处理的批注'}")
        g = r["progress"]
        if g:
            out.append(f"  - {g['words']} {g['unit']}，{g['total']} 节里已定稿 {g['final']} 节" + (f"，{g['gaps']} 处待补" if g["gaps"] else ""))
        if r["deadline"]:
            n = days_left(r["deadline"])
            out.append(f"  - 截止 {r['deadline']}（{f'还有 {n} 天' if n > 0 else '今天' if n == 0 else f'已过 {-n} 天'}）")
    return "\n".join(out)
