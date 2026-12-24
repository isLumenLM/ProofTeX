"""审稿意见：把编辑部来信拆成一条条批注，给每条写回复，最后由 letter.py 排成回复信。

每条意见就是一条批注（comments.review 里另存审稿人、序号和给审稿人的回复），所以 AI 处理、讨论、标位置都和普通批注一样。
"""
from __future__ import annotations

import json
import re

from prooftex import anchor as anc
from prooftex.db import Tx, now
from prooftex.errors import ProofTeXError
from prooftex.paths import safe_rel

_CJK = re.compile(r"[\u3400-\u9fff]")
_NUM = r"(\d{1,2}|[A-H]|[IVX]{1,4}|[一二三四五六七八九十])"
_REVIEWER = re.compile(rf"(?:(?:comments?|remarks?|report)\s+(?:from|by|of)\s+(?:the\s+)?)?(?P<who>reviewer|referee)\s*(?:#|no\.?|number)?\s*{_NUM}?(?:['’]s)?"
                       r"(?:\s+(?:comments?|report|evaluation|review)(?:\s+(?:to|for)\s+(?:the\s+)?authors?)?)?\s*(?:\([^()]*\))?\s*(?P<end>[:：.]|$)", re.I)
_EDITOR = re.compile(r"(?:comments?\s+(?:from|by|of)\s+(?:the\s+)?)?(?P<who>(?:(?:associate|handling|action|guest|area|academic|section)\s+)?editor(?:s|-in-chief)?)(?:['’]s?)?"
                     r"(?:\s+(?:comments?|decision|report)(?:\s+(?:to|for)\s+(?:the\s+)?authors?)?)?\s*(?P<end>[:：]|$)", re.I)
_ZH = re.compile(rf"(?P<who>审稿人|审稿专家|评审专家|评审人|审阅人|外审专家|专家|主编|副主编|责任编辑|编辑|编委)\s*#?\s*{_NUM}?\s*(?:的?(?:审稿|评审)?意见)?\s*(?P<end>[:：]|$)")
_GROUP = re.compile(r"(?P<g>major|minor|specific|general|detailed|other|additional|technical)\s+(?:comments?|concerns?|issues?|points?|remarks?|revisions?|suggestions?)\s*[:：.]?$"
                    r"|(?P<h>strengths?|weaknesses|questions?|summary|limitations?)\s*[:：]?$|(?P<z>主要|次要|一般|具体|其他|总体)(?:问题|意见|评价|建议)\s*[:：]?$", re.I)
_SKIP = re.compile(r"(?:reviewer\(s\)['’]?|reviewers['’]?)?\s*comments?\s+(?:to|for)\s+(?:the\s+)?authors?\s*[:：.]?$|[-=_*]{3,}$", re.I)
_ITEMS = [("named", re.compile(r"(?:comment|point|question|remark|concern|issue|major|minor|意见|问题|第)\s*#?\s*(\d{1,2})\s*(?:条\s*)?(?:[.:：)、-]|$)\s*", re.I)),
          ("letter", re.compile(r"[QWR](\d{1,2})\s*[.:：)]\s*")),
          ("paren", re.compile(r"[(（\[](\d{1,2})[)）\]]\s*")), ("half", re.compile(r"(\d{1,2})[)）]\s*")), ("dot", re.compile(r"(\d{1,2})[.．、:：](?!\d)\s*"))]
_BULLET = re.compile(r"[-–•·*●]\s+")


def _tidy(lines: list[str]) -> str:
    """去掉邮件和 PDF 里的硬换行：上一行写满了的，下一行接上去。"""
    out: list[str] = []
    prev = ""
    for x in lines:
        x, before = x.strip(), prev
        prev = x
        if before and x and not _BULLET.match(x) and not re.match(r"[(（\[]?[\da-zA-Z]{1,2}[)）\].、](?!\d)", x) \
                and (x[0].islower() or len(before) >= (24 if _CJK.search(before) else 50)):
            glue = "" if _CJK.match(x) and _CJK.search(out[-1][-2:]) or re.search(r"[，。；：、]$", out[-1]) else " "
            out[-1] += glue + x
        else:
            out.append(x)
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip()


def _head(line: str) -> tuple[str, str] | None:
    """这一行是不是“Reviewer 1:”之类的开头：(审稿人, 这一行余下的内容)。"""
    s = re.sub(r"^[#*\s>]+|\*+", "", line).strip()
    for rx in (_REVIEWER, _EDITOR, _ZH):
        m = rx.match(s)
        if m and (m["end"] or m.end() == len(s)) and (m["end"] != "." or m.end() == len(s)):
            n = m[2] if rx is not _EDITOR else None
            who = m["who"] if rx is _ZH else m["who"][0].upper() + m["who"][1:].lower()
            return f"{who} {n}" if n else who, s[m.end():].strip()
    return None


def _items(lines: list[str]) -> list[tuple[str, str]]:
    """一位审稿人（的一组意见）拆成 [(序号, 内容)]。序号要依次递增：意见里面再分的 1、2 不会被拆开。"""
    style, starts = None, []
    for i, x in enumerate(lines):
        for name, rx in _ITEMS if style is None else [s for s in _ITEMS if s[0] == style]:
            m = rx.match(re.sub(r"^[#*\s]+", "", x))
            if m and int(m[1]) == len(starts) + 1:
                style = name
                starts.append((i, re.sub(r"^[#*\s]+", "", x)[m.end():]))
                break
    if not starts:
        marks = [i for i, x in enumerate(lines) if _BULLET.match(x.strip())]
        if len(marks) > 1:
            starts = [(i, _BULLET.sub("", lines[i].strip(), count=1)) for i in marks]
    if starts:
        out = [("", _tidy(lines[:starts[0][0]]))]
        for k, (i, first) in enumerate(starts):
            end = starts[k + 1][0] if k + 1 < len(starts) else len(lines)
            out.append((str(k + 1), _tidy([re.sub(r"^\*+\s*", "", first), *lines[i + 1:end]])))
        return [x for x in out if x[1]]
    paras = [t for t in (_tidy(p.split("\n")) for p in re.split(r"\n\s*\n", "\n".join(lines))) if t]
    return [(str(i) if len(paras) > 1 else "", t) for i, t in enumerate(paras, 1)]


def split(text: str) -> list[dict]:
    """[{reviewer, no, text}]。拆不准的由作者在界面上合并或删掉。"""
    blocks: list[tuple[str, str, list[str]]] = [("", "", [])]
    for line in text.replace("\r\n", "\n").replace("\r", "\n").replace("\u00a0", " ").split("\n"):
        s = re.sub(r"^[#*\s]+|[*\s]+$", "", line)
        head = _head(line)
        g = None if head else _GROUP.match(s)
        if head:
            blocks.append((head[0], "", [head[1]] if head[1] else []))
        elif g:
            blocks.append((blocks[-1][0], (g["g"] or g["h"] or "").capitalize() or g["z"], []))
        elif not _SKIP.match(s):
            blocks[-1][2].append(line)
    if any(b[0] for b in blocks):  # 第一位审稿人之前的是编辑部来信的客套话和说明
        while blocks and not blocks[0][0]:
            blocks.pop(0)
    out = []
    for who, group, lines in blocks:
        for no, t in _items(lines):
            out.append({"reviewer": who, "no": " ".join(x for x in (group, no) if x), "text": t})
    return out


def of(p, cid: str) -> dict:
    r = json.loads(p._comment(cid)["review"] or "null")
    if r is None:
        raise ProofTeXError("not_review", f"{cid} 是作者自己的批注，不是审稿意见，用 reply 回复就行")
    return r


def latest_round(p) -> int:
    return max((json.loads(r[0])["round"] for r in p.conn.execute("SELECT review FROM comments WHERE review IS NOT NULL")), default=0)


def add(p, items: list[dict], new_round: bool = False) -> list[str]:
    """存成批注，返回编号。同一轮里已经有的（同一位审稿人、同样的内容）不重复加。"""
    items = [x for x in items if str(x.get("text") or "").strip()]
    if not items:
        raise ProofTeXError("empty_review", "没有找到审稿意见")
    ids = []
    with Tx(p.conn) as c:
        rnd = latest_round(p) + (1 if new_round else 0) or 1
        old = [(json.loads(r["review"]), r["body"]) for r in c.execute("SELECT review, body FROM comments WHERE review IS NOT NULL")]
        have = {(r["reviewer"], body) for r, body in old if r["round"] == rnd}
        for x in items:
            who, body = str(x.get("reviewer") or "").strip(), str(x["text"]).strip()
            if (who, body) in have:
                continue
            cid = p._insert_comment(c, body)
            c.execute("UPDATE comments SET review = ? WHERE id = ?",
                      (json.dumps({"reviewer": who, "no": str(x.get("no") or "").strip(), "round": rnd}, ensure_ascii=False), cid))
            ids.append(cid)
    return ids


def respond(p, cid: str, text: str, actor: str = "agent", name: str | None = None, where: list[str] | None = None, replace: bool = False) -> dict:
    """写给审稿人的回复，进回复信。where：改在了哪里（“文件:行”或“文件:起-止”，改动后的行号），导出时引用那里的文字。"""
    if actor == "agent" and not text.strip():
        raise ProofTeXError("empty_reply", "回复内容为空")
    spots = [_spot(p, w) for w in where or []]
    with Tx(p.conn) as c:
        r = of(p, cid)
        if actor == "agent" and r.get("by") == "author" and (r.get("response") or "").strip() and not replace:
            raise ProofTeXError("author_edited", f"作者自己改过 {cid} 的回复。先看看现在的内容；作者确实要你重写时，加 --replace", response=r["response"])
        r.update(response=text.strip(), by=actor, at=now())
        if name:
            r["agent"] = name
        if where is not None:
            r["where"] = spots
        c.execute("UPDATE comments SET review = ? WHERE id = ?", (json.dumps(r, ensure_ascii=False), cid))
        p._event(actor, "respond", cid, conn=c)
    return {"id": cid, "where": [{"file": s["file"], "lines": s["lines"]} for s in spots]}


def _spot(p, ref: str) -> dict:
    m = re.fullmatch(r"(.+?):(\d+)(?:-(\d+))?", ref.strip())
    if not m:
        raise ProofTeXError("bad_where", f"--where 要写成 文件:行号 或 文件:起始行-结束行：{ref}")
    file = safe_rel(p.root, m[1])
    content, sha = p._read(file, snapshot_conn=p.conn)
    loc = anc.line_range(content, int(m[2]), int(m[3] or m[2]))
    if loc.status != "ok" or not content[loc.char_start:loc.char_end].strip():
        raise ProofTeXError("bad_where", f"{file} 没有这几行，或者是空行：{ref}")
    return {"file": file, "lines": [loc.line_start, loc.line_end], "span": [loc.char_start, loc.char_end], "sha": sha,
            "text": content[loc.char_start:loc.char_end]}


def label(r: dict) -> str:
    return "，".join(x for x in (r["reviewer"], f"意见 {r['no']}" if r["no"].isdigit() else r["no"] or "总体评价") if x)


def missing(p, ids: list[str]) -> list[str]:
    """这些批注里，是审稿意见、还没有写回复的。"""
    rows = [(i, p._comment(i)["review"]) for i in ids]
    return [i for i, r in rows if r and not json.loads(r).get("response")]
