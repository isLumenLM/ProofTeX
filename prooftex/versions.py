"""阅读页的版本功能：git 版本列表、与任一版本对比、提交新版本。

流程：AI 改完稿件 → 作者看到相对上一版改了哪里并写批注 → AI 读批注、修改、提交新版本。
批注只由作者关闭：AI 标明已处理的，在新版本里留着，等作者看过再确认。
"""
from __future__ import annotations

import json
import pickle
import re
import threading

from prooftex import kinds, vcs
from prooftex.db import Tx, get_blob, now
from prooftex.errors import ProofTeXError
from prooftex.synctex import pieces

_lock = threading.Lock()
_match_cache: dict[tuple, bool] = {}
_hunk_lock = threading.Lock()
_hunk_cache: dict[tuple, bytes] = {}


def build_sources(p, build) -> dict[str, bytes]:
    hashes = json.loads(build["file_hashes"] or "{}")
    out = {}
    for rel, h in hashes.items():
        data = get_blob(p.conn, h)
        if data is not None:
            out[rel] = data
    return out


def _build(p, build_id: int | None):
    b = (p.conn.execute("SELECT * FROM builds WHERE id = ? AND status = 'ok'", (build_id,)).fetchone()
         if build_id else p.latest_build())
    if b is None:
        raise ProofTeXError("build_not_found", "没有这次成功的编译")
    return b


def git_state(p) -> dict:
    """版本信息；顺带记下新版本处理了哪些批注。"""
    cfg = p.config()
    extra = p.extra_paths()
    g = vcs.info(p.root, cfg.out_dir, extra)
    if not g["enabled"] or not g["commits"]:
        return {**g, "commits": g.get("commits", []), "default_base": None}
    b = p.latest_build()
    idx = 0  # 当前编译内容对应第几个版本（0 = 最新）；None = 含未提交的改动
    if b is not None:
        key = (str(p.root), b["id"], g["head"])
        with _lock:
            if key not in _match_cache:
                _match_cache[key] = _matching_commit(p, b, g["commits"], extra)
            idx = _match_cache[key]
    g["build_matches_head"] = idx == 0
    # 新版本已提交、但显示的还是旧版本的编译结果：界面会自动重新编译
    g["build_stale"] = bool(idx) and not g["dirty"]
    if idx is None:
        g["default_base"] = g["commits"][0]["sha"]
    else:
        g["default_base"] = g["commits"][min(idx + 1, len(g["commits"]) - 1)]["sha"]
    # 只看稿件自己目录的新版本：别的稿件改了共用文件不算这份稿件的新版本
    mark_handled(p)
    return g


def _matching_commit(p, b, commits: list[dict], extra=(), depth: int = 5) -> int | None:
    """编译所用源码与哪个版本一致（只看最近几个版本）。"""
    src = build_sources(p, b)
    for i, c in enumerate(commits[:depth]):
        if vcs.same(p.root, c["sha"], src, extra):
            return i
    return None


_MENTION = re.compile(r"^\s*[-*]?\s*(C\d{3,})\s*[:：]\s*(.*)$", re.M)


def asks_author(text: str) -> bool:
    """回复里有没有向作者提问。不只看结尾：AI 常在问题后面再补一句建议。引号和代码里的问号是在转述，不算。"""
    said = re.sub(r"“[^”]*”|「[^」]*」|\"[^\"\n]*\"|`[^`]*`", "", text)
    return bool(re.search(r"[?？](?=[\s）)】\]*]|$|[\u3400-\u9fff])", said))


def _bring_back(p) -> None:
    """以前的做法是新版本一出现就关闭处理过的批注。作者可能还没来得及看：把最近一版关掉的放回来等确认，只做一次。"""
    if p._meta("keeps_handled"):
        return
    with Tx(p.conn) as c:
        last = c.execute("SELECT payload FROM events WHERE action = 'closed_by_version' ORDER BY id DESC").fetchone()
        rows = c.execute("SELECT c.id FROM comments c JOIN events e ON e.comment_id = c.id AND e.action = 'closed_by_version' AND e.payload = ?"
                         " WHERE c.status = 'resolved' GROUP BY c.id", (last["payload"],)).fetchall() if last else []
        for cid in [r["id"] for r in rows if p.closed_by_version(r["id"])]:
            c.execute("UPDATE comments SET status = 'awaiting_review' WHERE id = ?", (cid,))
            p._event("system", "handled_by_version", cid, conn=c, payload=json.loads(last["payload"]))
        c.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('keeps_handled', '1')")
    if rows:
        p.refresh_anchors()


def mark_handled(p) -> list[str]:
    """处理上次检查之后出现的新提交，记下其中处理了哪些批注；批注留着，等作者确认后关闭。

    已处理指：Agent 标明过（submit），或提交说明里有“C001: 怎么改的”这样的一行（说明会记为 AI 的答复）。
    每个提交只看一次，所以作者重新打开的批注不会又变成已处理。
    """
    _bring_back(p)
    commits = vcs.log(p.root, 30)
    if not commits or p._meta("seen_head") == commits[0]["sha"]:
        return []
    seen = p._meta("seen_head")
    shas = [c["sha"] for c in commits]
    new = commits[:shas.index(seen)] if seen in shas else commits[:1]
    handled = []
    for v in reversed([c for c in new if not c["root"]]):
        for cid, text in _MENTION.findall(v["body"]):
            row = p.conn.execute("SELECT created_at FROM comments WHERE id = ?", (cid,)).fetchone()
            if row and row["created_at"] < v["time"] + 1:
                p.agent_result(cid, text.strip(), True)
        rows = p.conn.execute("SELECT id FROM comments WHERE status = 'awaiting_review' AND created_at < ?",
                              (v["time"] + 1,)).fetchall()
        for r in rows:
            if p.in_version(r["id"]):  # 更早的版本里就改好了，还在等作者确认
                continue
            with Tx(p.conn) as c:
                last = c.execute("SELECT text, created_at FROM replies WHERE comment_id = ? AND actor = 'agent' ORDER BY id DESC",
                                 (r["id"],)).fetchone()
                if last and asks_author(last["text"]):  # 改好了，但还问了作者一句：留着等作者回答
                    c.execute("UPDATE comments SET status = 'pending', updated_at = ? WHERE id = ?", (last["created_at"], r["id"]))
                    p._event("system", "left_open_for_question", r["id"], conn=c, payload={"version": v["short"]})
                    continue
                p._event("system", "handled_by_version", r["id"], conn=c, payload={"version": v["short"]})
            handled.append(r["id"])
    p._set_meta("seen_head", commits[0]["sha"])
    if handled:
        p.refresh_anchors()  # 编译可能早于这次提交：现在知道是有意改写的，批注跟到新的文字上
    return handled


def compare(p, build_id: int | None, base: str) -> dict:
    """某个版本与当前编译所用源码之间的改动，以及两版之间的提交说明。"""
    b = _build(p, build_id)
    extra = p.extra_paths()
    commits = vcs.log(p.root, extra=extra)
    by_sha = {c["sha"]: c for c in commits}
    sha = next((c["sha"] for c in commits if c["sha"].startswith(base) or c["short"] == base), None) if base else None
    if sha is None:
        raise ProofTeXError("bad_version", f"找不到版本：{base}")
    idx = [c["sha"] for c in commits].index(sha)
    return {"build_id": b["id"], "base": by_sha[sha], "hunks": _hunks(p, b, sha, extra), "between": commits[:idx]}


def _hunks(p, b, sha: str, extra) -> list[dict]:
    """这次编译相对某个版本改了哪里。两边的内容都不会再变，算过就记下来：排修订稿、保留、撤回时都要用。"""
    key = (str(p.root), b["id"], b["finished_at"], sha, tuple(extra))
    with _hunk_lock:  # 同时有几处要用时，只算一遍
        known = _hunk_cache.get(key)
        if known is None:
            sources = build_sources(p, b)
            hunks = vcs.compare(p.root, sha, sources, extra)
            _positions(p, b, hunks)
            kinds.annotate(p.config().main, sources, hunks)
            known = _hunk_cache[key] = pickle.dumps(hunks)
            for k in list(_hunk_cache)[:-8]:
                del _hunk_cache[k]
    return pickle.loads(known)


def between(p, base: str, head: str) -> dict:
    """两个已有版本之间的改动。只比较源码，不涉及 PDF。"""
    extra = p.extra_paths()
    commits = {c["sha"]: c for c in vcs.log(p.root, extra=extra)}
    for sha in (base, head):
        if sha not in commits:
            raise ProofTeXError("bad_version", f"找不到版本：{sha}")
    files = vcs.load(p.root, head, [f for f in vcs.files_at(p.root, head, extra) if f.lower().endswith(vcs.TEXT_EXT)])
    hunks = vcs.compare(p.root, base, files, extra, whole=True)
    kinds.annotate(p.config().main, files, hunks)  # 在哪一节：和修改列表一样按章节列
    return {"base": commits[base], "head": commits[head], "hunks": hunks}


def _outer(rects: list) -> list:
    """去掉被别的矩形包住的（修订的画线会产生内层小框）。"""
    out: list = []
    for r in sorted(rects, key=lambda r: (r[0] - r[2]) * (r[3] - r[1])):
        if not any(q[0] - 1 <= r[0] and q[1] - 1 <= r[1] and r[2] <= q[2] + 1 and r[3] <= q[3] + 1 for q in out):
            out.append(r)
    return sorted(out, key=lambda r: (r[1], r[0]))


def places(st, file: str, ls: int, le: int, text: str) -> list[dict]:
    """源码行在 PDF 上的位置。公式、图注等常没有逐行记录，退一步标出所在的整个公式、图或表。"""
    from prooftex.service import _block_places, find_objects
    hits = st.forward(file, ls, le)
    if hits:
        return [{"page": x["page"], "rects": _outer(x["rects"])} for x in hits]
    for _, env, a, z in find_objects(text):
        if a <= ls and le <= z:
            return [{"page": x["page"], "rects": pieces(x["rects"])}
                    for x in _block_places(st, file, a, z, env)[:1]]
    rows = text.splitlines()
    for a, z in _front(rows):  # 标题、作者由 \\maketitle 排出来，记录都在那一行
        if a <= le and ls <= z:
            at = next((i for i, x in enumerate(rows, 1) if i > z and re.match(r"\s*\\maketitle\b", x)), None)
            for k in range(at, at + 4) if at else ():  # TeX 会往后多读一行看有没有可选参数，记录可能落在下一行
                for x in st.forward(file, k, k)[:1]:
                    rects = sorted((q for q in _outer(x["rects"]) if q[2] - q[0] > 1), key=lambda q: q[1])
                    if rects:  # 标题在最上面一行；作者等在其下
                        title = re.match(r"\s*\\title\b", rows[a - 1])
                        return [{"page": x["page"], "rects": rects[:1] if title else rects[1:] or rects}]
            return []
    return []


def _front(rows: list[str]) -> list[tuple[int, int]]:
    """\\title、\\author 等命令各占哪些行（1 起）。"""
    out = []
    for i, x in enumerate(rows):
        if not re.match(r"\s*\\(title|author|date|affiliation|institute)\b", x):
            continue
        depth, j = 0, i
        while True:
            t = re.sub(r"\\.|(?<!\\)%.*", "", rows[j])
            depth += t.count("{") - t.count("}")
            if depth <= 0 or j + 1 >= len(rows) or j - i > 60:
                break
            j += 1
        out.append((i + 1, j + 1))
    return out


def shows(h: dict) -> bool:
    """这处改动会不会影响排版结果。只改了源码注释的不会。"""
    body = [x.strip() for x in f"{h['old_text']}\n{h['new_text']}".splitlines() if x.strip()]
    return not body or not all(x.startswith("%") for x in body)


def nearby(st, file: str, ls: int, le: int, text: str, reach: int = 6) -> list[dict]:
    """改动本身在 PDF 上没有记录（拆分段落、删掉整段等）：标在紧挨着的那一行，先往前找。"""
    n = len(text.splitlines())
    for d in range(1, reach + 1):
        for at in (ls - d, le + d):
            if 1 <= at <= n:
                hits = st.forward(file, at, at)
                if hits:
                    return [{"page": x["page"], "rects": _outer(x["rects"])} for x in hits[:1]]
    return []


def _positions(p, b, hunks: list[dict]) -> None:
    """每处改动在这次编译的 PDF 上的位置（按改动后的行，经 SyncTeX）：pos = [{page, rects}]。"""
    try:
        st = p._synctex(b)
    except Exception:  # 快照已清理等：只在列表中显示
        st = None
    src = build_sources(p, b)
    for h in hunks:
        h["pos"] = []
        if st is None or h["kind"] not in ("text", "added") or not h["new_lines"]:
            continue
        ls, le = h["new_lines"]
        if le < ls:  # 纯删除：标在删除点前一行
            ls = le = max(1, le)
        try:
            text = src.get(h["file"], b"").decode("utf-8", "replace")
            h["pos"] = places(st, h["file"], ls, le, text) or (nearby(st, h["file"], ls, le, text) if shows(h) else [])
        except Exception:
            h["pos"] = []


def commit(p, message: str) -> dict:
    cfg = p.config()
    c = vcs.commit(p.root, cfg.out_dir, message, p.extra_paths())
    mark_handled(p)
    return c


def init(p) -> dict:
    return vcs.init(p.root, p.config().out_dir)
