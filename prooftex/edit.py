"""作者在界面上直接改源码：撤回某处修改、小改一段源码、撤销刚才的操作。

写入前都核对磁盘上的当前内容；对不上就报告冲突，不写任何文件。
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

from prooftex import patch, vcs, versions
from prooftex.db import get_blob, put_blob
from prooftex.errors import ProofTeXError
from prooftex.files import settle, why

MAX_LINES = 400
KEEP_EDITS = 50  # 能往回撤销多少步


def _resolve(p, rel: str) -> Path:
    """稿件目录内，或已登记的附加路径内的文件。"""
    target = (p.root / rel).resolve()
    allowed = [p.root, *((p.root / e).resolve() for e in p.extra_paths())]
    if not any(target == a or target.is_relative_to(a) for a in allowed):
        raise ProofTeXError("path_outside_project", f"路径在稿件之外：{rel}")
    return target


def _decode(data: bytes, rel: str) -> str:
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise ProofTeXError("not_utf8", f"{rel} 不是 UTF-8 编码，不能在这里修改，以免损坏文件") from None


def _eol(text: str, like: str) -> str:
    """换行符与原文件保持一致。"""
    text = text.replace("\r\n", "\n")
    return text.replace("\n", "\r\n") if "\r\n" in like else text


def _write_all(p, changes: dict[str, bytes | None], action: str) -> None:
    """写入一组文件（None 表示删除），并记下写入前的内容供撤销。中途失败则恢复已写的文件。"""
    before = {}
    for rel in changes:
        f = _resolve(p, rel)
        before[rel] = f.read_bytes() if f.is_file() else None
    _put_all(p, changes, before)
    rec = [{"file": r, "before": put_blob(p.conn, before[r]) if before[r] is not None else None,
            "after": put_blob(p.conn, d) if d is not None else None} for r, d in changes.items()]
    p._set_meta("last_edit", json.dumps([*_edits(p), rec][-KEEP_EDITS:], ensure_ascii=False))
    p._event("author", action, payload={"files": list(changes)})


def _put_all(p, changes: dict[str, bytes | None], before: dict[str, bytes | None]) -> None:
    """要么都写成，要么都不变。"""
    done = []
    for rel, data in changes.items():
        f = _resolve(p, rel)
        try:
            _put(f, data)
        except OSError as e:
            left = []
            for r in done:
                try:
                    _put(_resolve(p, r), before[r])
                except OSError:
                    left.append(r)
            tail = f"。{'、'.join(left)} 已经改了，没能退回去" if left else ""
            raise ProofTeXError("write_failed", f"没有保存：{why(e, f)}{tail}") from None
        done.append(rel)


def _edits(p) -> list[list[dict]]:
    """在界面上改过的几次，从早到晚。以前只记最后一次。"""
    v = json.loads(p._meta("last_edit") or "[]")
    return [v] if v and isinstance(v[0], dict) else v


def _put(f: Path, data: bytes | None) -> None:
    if data is None:
        f.unlink(missing_ok=True)
        return
    f.parent.mkdir(parents=True, exist_ok=True)
    tmp = f.with_name(f.name + ".prooftex-tmp")
    tmp.write_bytes(data)
    if os.name != "nt" and f.exists():  # 保留原有权限，否则 git 会当成改动
        try:
            os.chmod(tmp, f.stat().st_mode & 0o777)
        except OSError:  # 有的共享目录不允许改权限
            pass
    settle(tmp, f)


def undo(p) -> dict:
    """撤销最近一次；可以接着撤销更早的。"""
    past = _edits(p)
    if not past:
        raise ProofTeXError("nothing_to_undo", "没有可撤销的操作")
    rec = past.pop()
    now_all, back = {}, {}
    for r in rec:
        f = _resolve(p, r["file"])
        now = f.read_bytes() if f.is_file() else None
        want = get_blob(p.conn, r["after"]) if r["after"] else None
        if now != want:
            raise ProofTeXError("conflict", f"{r['file']} 之后又改过，不能自动撤销")
        now_all[r["file"]] = now
        back[r["file"]] = get_blob(p.conn, r["before"]) if r["before"] else None
    _put_all(p, back, now_all)
    p._set_meta("last_edit", json.dumps(past, ensure_ascii=False))
    return {"files": [r["file"] for r in rec]}


def revert(p, build_id: int, base: str, ids: list[str] | None = None, done: list[str] | None = None) -> dict:
    """撤回选中的修改（省略 ids 为全部）：把这几处恢复成对比版本的内容，其余不动。

    done：同一次编译里已经撤回、还没重新编译的几处。接着撤回同一行或相邻行时，据此知道那里现在是什么样。
    """
    b = versions._build(p, build_id)
    built = versions.build_sources(p, b)
    found = versions.compare(p, build_id, base)["hunks"]
    hunks = [h for h in found if ids is None or h["id"] in ids]
    before = [h for h in found if h["id"] in (done or []) and h not in hunks]
    if not hunks or (ids is not None and len(hunks) != len(set(ids))):
        raise ProofTeXError("hunk_not_found", "这处修改已经不存在，请刷新页面")
    changes: dict[str, bytes | None] = {}
    for rel in dict.fromkeys(h["file"] for h in hunks):
        f = _resolve(p, rel)
        hs = [h for h in hunks if h["file"] == rel]
        disk = f.read_bytes() if f.is_file() else None
        if hs[0]["kind"] == "deleted":
            if disk is not None:
                raise ProofTeXError("conflict", f"{rel} 已重新创建，不能自动恢复")
            changes[rel] = vcs.show(p.root, base, rel)
            continue
        if disk is None:
            raise ProofTeXError("conflict", f"{rel} 已不存在")
        if hs[0]["kind"] == "added":
            if disk != built[rel]:
                raise ProofTeXError("conflict", f"{rel} 在编译后又改过，请先编译")
            changes[rel] = None
            continue
        src, cur = _decode(built[rel], rel), _decode(disk, rel)
        edits = vcs.restore_edits(src, hs)
        if prior := [h for h in before if h["file"] == rel]:
            both = patch.apply_edits(src, src, vcs.restore_edits(src, prior + hs))
            src = patch.apply_edits(src, src, vcs.restore_edits(src, prior))
            edits = patch.line_edits(src, both)
        try:
            out = patch.apply_edits(src, cur, edits)
        except patch.Conflict:
            raise ProofTeXError("conflict", f"{rel} 的这一处在编译后又改过，请先编译再撤回") from None
        problems = [x for x in patch.integrity_problems({rel: cur}, {rel: out}) if x["kind"] == "unbalanced_environment"]
        if problems:
            raise ProofTeXError("unbalanced", f"只撤回这一处会让环境 {problems[0]['env']} 的 begin/end 不配对。"
                                              "请先撤回与它相关的其他修改，或使用“全部撤回”")
        was = _decode(vcs.show(p.root, base, rel), rel)
        if out.replace("\r\n", "\n").rstrip("\n") == was.replace("\r\n", "\n").rstrip("\n"):
            # 全部撤回了：连文件末尾有没有换行也还原；仓库里是 LF、检出为 CRLF 的，保持 CRLF
            out = was.replace("\n", "\r\n") if "\r\n" in cur and "\r\n" not in was else was
        changes[rel] = out.encode("utf-8")
    _write_all(p, changes, "revert")
    return {"files": list(changes), "count": len(hunks)}


def restore(p, sha: str) -> dict:
    """把稿件文件夹恢复成某个版本的样子，并存为新版本；之后的版本都还在，随时能再恢复回来。

    还没存过的改动先存成一个版本。稿件文件夹以外的共用文件不动，别的稿件可能在用；返回其中和那一版不同的，供界面说明。
    """
    extra = p.extra_paths()
    commits = vcs.log(p.root, extra=extra)
    want = next((c for c in commits if c["sha"] == sha), None)
    if want is None:
        raise ProofTeXError("bad_version", f"找不到版本：{sha}")
    out_dir = p.config().out_dir
    dirty = vcs.dirty_files(p.root, out_dir, extra)
    head = vcs.commit(p.root, out_dir, "恢复旧版本之前的改动", extra)["sha"] if dirty else commits[0]["sha"]
    old, new = set(vcs.files_at(p.root, sha, extra)), set(vcs.files_at(p.root, head, extra))
    changes: dict[str, bytes | None] = {}
    shared = []
    for rel in sorted(old | new):
        a, b = (vcs.show(p.root, sha, rel) if rel in old else None), (vcs.show(p.root, head, rel) if rel in new else None)
        if a == b or rel == ".gitignore":
            continue
        if rel.startswith("../"):
            shared.append(rel)
            continue
        f = _resolve(p, rel)
        if a is not None and rel.lower().endswith(vcs.TEXT_EXT) and b"\r\n" not in a and f.is_file() and b"\r\n" in f.read_bytes():
            a = a.replace(b"\n", b"\r\n")  # 仓库里是 LF、检出为 CRLF 的，保持 CRLF
        changes[rel] = a
    if not changes:
        raise ProofTeXError("nothing_to_restore", "现在的稿件和这一版一样")
    _write_all(p, changes, "restore")
    p._set_meta("last_edit", "[]")  # 已存成版本，要反悔就从版本列表里恢复，不走“撤销”
    c = versions.commit(p, f"恢复到“{want['subject']}”")
    return {"files": list(changes), "shared": shared, "version": c["short"]}


def read_source(p, file: str, line_start: int, line_end: int) -> dict:
    f = _resolve(p, file)
    if not f.is_file():
        raise ProofTeXError("file_not_found", f"文件不存在：{file}")
    lines = patch.lines(_decode(f.read_bytes(), file))
    if not (1 <= line_start <= line_end <= len(lines)) or line_end - line_start >= MAX_LINES:
        raise ProofTeXError("bad_line", "行号超出范围")
    return {"file": file, "line_start": line_start, "line_end": line_end,
            "text": "".join(lines[line_start - 1:line_end]).replace("\r\n", "\n").rstrip("\n")}


def read_near(p, file: str, line: int, most: int = 6) -> dict:
    """某一行连同它的上下文：前后到空行为止，各不超过 most 行。"""
    f = _resolve(p, file)
    lines = patch.lines(_decode(f.read_bytes(), file)) if f.is_file() else []
    n = a = z = min(max(line, 1), max(len(lines), 1))
    if file.lower().endswith(".bib"):  # 文献库：出错的这一条，连同前一条——少了右花括号时，报的常是下一条的行号
        heads = [i for i, l in enumerate(lines, 1) if re.match(r"\s*@\s*\w+\s*[{(]", l)]
        own = [i for i in heads if i <= n]
        start = 1 if not own else own[-2] if own[-1] == n and len(own) > 1 else own[-1]
        stop = next((i for i in heads if i > n), len(lines) + 1) - 1
        while stop > n and not lines[stop - 1].strip():
            stop -= 1
        if stop - start < 40:
            return read_source(p, file, start, stop)
    while a > 1 and n - a < most and lines[a - 2].strip():
        a -= 1
    while z < len(lines) and z - n < most and lines[z].strip():
        z += 1
    return read_source(p, file, a, z)


def write_source(p, file: str, line_start: int, line_end: int, expected: str, text: str) -> dict:
    """替换若干行。expected 为打开编辑框时的内容，磁盘上已不同则拒绝。"""
    if read_source(p, file, line_start, line_end)["text"] != expected:
        raise ProofTeXError("conflict", f"{file} 刚刚被改过，请关闭后重新打开这一处")
    cur = _decode(_resolve(p, file).read_bytes(), file)
    lines = patch.lines(cur)
    new = text.replace("\r\n", "\n").rstrip("\n")
    if new and (line_end < len(lines) or lines[-1].endswith("\n")):
        new += "\n"
    lines[line_start - 1:line_end] = [_eol(new, cur)]
    _write_all(p, {file: "".join(lines).encode("utf-8")}, "edit_source")
    return {"files": [file]}
