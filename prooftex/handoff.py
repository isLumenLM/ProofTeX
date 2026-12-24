"""AI 改稿的流程：start 领取批注，改稿件，用 reply 逐条答复，最后 finish；放弃则 cancel。

AI 由作者在 ProofTeX 之外运行（Claude Code、Codex 等），只通过命令行读批注和回复。
finish 先编译，通过后才存为新版本；没通过时把错误交还给 AI。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sys
from pathlib import Path

from prooftex import progress, prompt, reviews, vcs, versions
from prooftex.db import now
from prooftex.errors import ProofTeXError
from prooftex.paths import file_lock

STALE = 2 * 3600  # 超过这么久没有交回，不再认为 AI 还在工作


def script_command() -> str:
    """本机可直接运行的命令；随仓库使用时为启动脚本，按包安装时为 prooftex。"""
    f = Path(__file__).resolve().parent.parent / "scripts" / ("prooftex.cmd" if os.name == "nt" else "prooftex")
    if not f.is_file():
        return "prooftex" if shutil.which("prooftex") else f'"{Path(sys.executable).as_posix()}" -m prooftex'
    cmd = f.as_posix()
    return f'"{cmd}"' if " " in cmd else cmd if os.name == "nt" else f"sh {cmd}"


def wsl_command(cmd: str) -> str | None:
    """Windows 命令在 WSL 中的写法：不少人在 WSL 里运行 Claude Code，那里不认 D:/ 开头的路径。"""
    m = re.fullmatch(r'"?([A-Za-z]):/(.+)/prooftex\.cmd"?', cmd)
    return f'sh "/mnt/{m[1].lower()}/{m[2]}/prooftex"' if m else None


def current(p) -> dict | None:
    """正在进行的外部处理：{ids, agent, started}。"""
    raw = p._meta("handoff")
    h = json.loads(raw) if raw else None
    if h and now() - h["started"] >= STALE:  # AI 多半已被关掉：批注恢复为待处理。它之后仍可以交回
        _clear(p)
        return None
    return h


def view(p) -> dict | None:
    """界面上显示的状态：正在处理，或上次交回的结果。"""
    h = current(p)
    if h:
        return {"status": "running", **h}
    raw = p._meta("handoff_result")
    return {"status": "done", **json.loads(raw)} if raw else None


def require_idle(p, what: str) -> None:
    h = current(p)
    if h:
        raise ProofTeXError("ai_running", f"{h['agent']} 正在修改稿件。请等它交回，或点“不再等待”，再{what}")


def _clear(p) -> None:
    raw = p._meta("handoff")
    if raw:
        p.release_claims(json.loads(raw)["ids"])
        p._set_meta("handoff", "")


def reply(p, cid: str, text: str, done: bool = False, name: str | None = None) -> dict:
    """AI 回复一条批注，界面立即显示。done：已按批注改好，等作者确认。"""
    c = p.get_comment(cid)
    if not text.strip():
        raise ProofTeXError("empty_reply", "回复内容为空")
    if c["status"] == "resolved":
        if not p.closed_by_version(cid):
            raise ProofTeXError("closed", f"{cid} 已由作者关闭，不用再回复")
        # 以前随新版本自动关闭的：还可以补充；是提问就重新打开，否则作者看不到
        p.agent_followup(cid, text.strip(), name or "AI", versions.asks_author(text))
        return {"id": cid, "status": p.get_comment(cid)["status"]}
    asks = versions.asks_author(text)
    if p.in_version(cid) and (asks or not done):  # 交回后又补充一句：改动已经在版本里，不用再 finish；是提问就等作者回答
        p.agent_followup(cid, text.strip(), name or "AI", asks)
        return {"id": cid, "status": p.get_comment(cid)["status"]}
    p.agent_result(cid, text.strip(), done, name or (current(p) or {}).get("agent") or "AI")
    return {"id": cid, "status": p.get_comment(cid)["status"]}


def start(p, ids: list[str] | None, name: str | None, command: str, takeover: bool = False) -> str:
    """领取批注，返回给 AI 看的完整说明。几个 AI 同时来领时，排队逐个判断，只有第一个能领到。"""
    with file_lock(p.data_dir / "handoff.lock", 120):
        return _start(p, ids, name, command, takeover)


def _start(p, ids: list[str] | None, name: str | None, command: str, takeover: bool = False) -> str:
    """领取批注，返回给 AI 看的完整说明（纯文本）。"""
    known = {c["id"] for c in p.list_comments()["comments"]}
    missing = [i for i in ids or [] if i not in known]
    if missing:
        raise ProofTeXError("not_found", f"没有这些批注：{'、'.join(missing)}")
    h = current(p)
    if h and not takeover:  # 两个 AI 同时改同一份稿件，会互相覆盖，也分不清哪处是谁改的
        raise ProofTeXError("busy", f"{h['agent']} 正在修改这份稿件（{int((now() - h['started']) // 60)} 分钟前开始）。请等它交回后再运行 start。"
                                    "如果那就是你自己，或作者确认它已经停下，加 --takeover 重新领取", agent=h["agent"], ids=h["ids"])
    cfg = p.config()
    _clear(p)
    p._set_meta("handoff_result", "")
    if not vcs.info(p.root, cfg.out_dir, p.extra_paths())["enabled"]:
        versions.init(p)  # 没有版本记录就无法标出和撤回 AI 的修改
    elif vcs.dirty_files(p.root, cfg.out_dir, p.extra_paths()):
        versions.commit(p, "交给 AI 前的稿件")  # 作者自己的改动先存好，之后标出的修改全部来自 AI
    comments = prompt.open_comments(p, ids)
    if ids is None:  # AI 已经回复、还在等作者回应的，不重复处理
        comments = [c for c in comments if not prompt.waits_author(c)]
    final = [s["title"] for s in progress.report(p)["sections"] if s["state"] == "final"]
    p.mark_in_progress([c["id"] for c in comments], name or "AI")
    p._set_meta("handoff", json.dumps({"ids": [c["id"] for c in comments], "agent": name or "AI", "started": now()}))
    return prompt.build_prompt(p, comments, how=_how(comments, command, prompt.at_project(p.root), final))


def _how(comments: list[dict], command: str, on: str, final: list[str] = ()) -> str:
    lines = ["## 怎么回复和交回", "", "稿件文件不要自己用 git 提交，也不要运行 latexmk：交回时会编译并提交。",
             "作者要你提交仓库里稿件以外的文件时，照常用 git，随时可以，不用等交回。只提交那几个文件：git add 文件，再 git commit -m \"说明\" -- 文件。"
             "不要用 git add -A 或 git commit -a，会把没改完的稿件一起提交；也不要切换分支、stash 或 reset。"]
    if final:
        lines += [f"作者已定稿的章节：{'、'.join(final)}。除了批注要求的改动，不要动这些章节。"]
    if comments:
        i = comments[0]["id"]
        lines += [prompt.ASKING + ("审稿人的意见除外：按意见改稿，并写回复。" if any(c.get("review") for c in comments) else ""), "",
                  "每条批注都要回复作者，回复会立即显示在作者的界面上：", "",
                  f'   {command} reply {i} "怎么改的，为什么" --done {on}     已改好',
                  f'   {command} reply {i} "回答，或想问作者的问题" {on}     没有改：只是回答作者的提问，或意思不明、缺信息、不同意', "",
                  "改好了又有问题想问作者时，直接写在回复里，以问号结尾：作者会看到这条在等回答。改好的批注由作者确认后关闭，你不用管。",
                  "回复里有引号、百分号或换行时，先写进一个 UTF-8 文本文件，用 --file 文件路径 代替引号里的内容。", ""]
    review = [c["id"] for c in comments if c.get("review")]
    if review:
        lines += [prompt.respond_how(review, command, on), ""]
    lines += ["批注都回复后交回。改过稿件的会编译并存为新版本；只回答了问题、没有改稿的也这样交回：", "", f'   {command} finish -m "一句话概括改了什么" {on}', "",
              "返回 build_failed 时按其中的错误修好稿件，再运行一次。", f"做不了就放弃：{command} cancel {on}"]
    return "\n".join(lines)


def _agent_reply(c: dict, since: float) -> str | None:
    return next((r["text"] for r in reversed(c["replies"]) if r["actor"] == "agent" and r["created_at"] >= since), None)


def finish(p, summary: str, name: str | None = None) -> dict:
    """编译并存为新版本。start 领取的批注都要先回复过。"""
    if not summary.strip():
        raise ProofTeXError("bad_args", "请用 -m 概括改了什么")
    h = current(p)
    if h and name and name != h["agent"] and h["agent"] != "AI":
        raise ProofTeXError("busy", f"现在是 {h['agent']} 在修改这份稿件，由它来 finish", agent=h["agent"])
    since = h["started"] if h else 0
    mine = [c for c in (p.get_comment(x["id"]) for x in p.list_comments()["comments"]) if c["status"] != "resolved" and not p.in_version(c["id"])]
    if h:
        mine = [c for c in mine if c["id"] in h["ids"] or _agent_reply(c, since)]
        left = [c["id"] for c in mine if not _agent_reply(c, since)]
        if left:
            raise ProofTeXError("unanswered", f"还没有回复这些批注：{'、'.join(left)}。先用 reply 逐条回复", ids=left)
    done = [c for c in mine if c["status"] == "awaiting_review"]
    asked = [c["id"] for c in mine if h and (c["status"] == "pending" or versions.asks_author(_agent_reply(c, since) or ""))]
    cfg, name = p.config(), name or (h or {}).get("agent") or "AI"
    if not vcs.info(p.root, cfg.out_dir, p.extra_paths())["enabled"]:
        raise ProofTeXError("no_git", "稿件还没有版本记录，请先运行 start")
    changed = vcs.dirty_files(p.root, cfg.out_dir, p.extra_paths())
    if not changed and done:
        raise ProofTeXError("no_changes", f"稿件没有改动，但 {'、'.join(c['id'] for c in done)} 标了 --done。"
                                          "没有改的请重新回复，不加 --done")
    if not changed and not h:
        raise ProofTeXError("nothing_to_do", "稿件没有改动")
    undefined = []
    if changed:
        res = p.build()
        if res["build"]["status"] != "ok":
            raise ProofTeXError("build_failed", "编译失败，还没有存为新版本。请修好后再运行同一条命令",
                                errors=res.get("errors") or [],
                                **({} if res.get("errors") else {"log_tail": (res.get("log_tail") or "")[-1500:]}))
        undefined = json.loads(p.latest_build()["issues"] or "{}").get("undefined", [])
    version = None
    if changed:
        body = "\n".join(f"{c['id']}: {' '.join((_agent_reply(c, since) or '已处理').split())}" for c in done)
        version = versions.commit(p, f"AI：{' '.join(summary.split())[:72]}" + (f"\n\n{body}" if body else ""))["short"]
    result = {"agent": name, "started": (h or {}).get("started") or now(), "finished": now(), "summary": summary.strip(),
              "version": version, "questions": asked}
    _clear(p)
    p._set_meta("handoff_result", json.dumps(result, ensure_ascii=False))
    rest = vcs.others(p.root, p.extra_paths()) if changed else []
    silent = reviews.missing(p, [c["id"] for c in done])
    return {"version": version, "files": changed, "undefined": undefined,
            **({"not_committed": rest[:20], "not_committed_note": f"这次只提交了稿件。仓库里稿件以外还有 {len(rest)} 项改动没有提交，请告诉作者；作者要求时再提交"} if rest else {}),
            **({"no_response": silent, "next": f"这些审稿意见还没有写给审稿人的回复：{'、'.join(silent)}。用 respond 补上，不用再运行 finish"} if silent else {})}


def cancel(p) -> dict:
    _clear(p)
    return {"cancelled": True, "files": vcs.dirty_files(p.root, p.config().out_dir, p.extra_paths())}
