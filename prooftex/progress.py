"""写作进度：每一节有多少字、还缺什么、有几条批注、作者定稿了没有。

按最近一次成功编译的源码统计，和页面上看到的 PDF 一致。“定稿”只由作者标；标的时候记下这一节的内容，之后改过就提醒。
"""
from __future__ import annotations

import hashlib
import json
import posixpath
import re

from prooftex import kinds, versions
from prooftex.errors import ProofTeXError
from prooftex.service import find_headings

_COMMENT = re.compile(r"(?<!\\)%.*")
_VERB = re.compile(r"\\begin\{(verbatim|lstlisting|minted|comment)(\*?)\}.*?\\end\{\1\2\}", re.S)
# 字数只算正文：图、表、公式、代码和参考文献不算
_NO_WORDS = re.compile(r"\\begin\{((?:sideways|wrap|SC|teaser)?(?:figure|table)|longtable|tabular[xy]?|algorithm|tikzpicture|thebibliography|CCSXML)(\*?)\}.*?\\end\{\1\2\}", re.S)
_FRONT = re.compile(r"\\(?:title|author|date|affil|affiliation|address|email|thanks|orcid|institute)\*?\s*(?:\[[^\]]*\])?\s*\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}")
_ENV = re.compile(r"\\(?:begin|end)\s*\{[^{}]*\}(?:\[[^\]]*\])?")
_WORD = re.compile(r"[\u3400-\u9fff]|[^\W_\u3400-\u9fff]+(?:[-'’.][^\W_\u3400-\u9fff]+)*")
_CJK = re.compile(r"[\u3400-\u9fff]")
# 作者或 AI 留下的占位。写在注释里的 TODO 也算
_GAP = re.compile(r"\\(?:todo|missingfigure)\b|\b(?:TODO|FIXME|TBD)\b|\bXXX+\b|\bXX\s*\\?%|\?\?+|待补(?!偿)|待写|待完善")
_SHOWN_GAP = re.compile(r"\\begin\{document\}|\\(?:re)?newcommand|\\def\b|\\usepackage")
FEW = 15  # 不到这么多字，算还没写


def _sections(main: str, texts: dict[str, str]) -> list[dict]:
    """正文按节切开，照 \\input 展开的先后排列：[{title, level, file, line, parts: [(文件, 起始行, 结束行)]}]。第一节之前的 title 为空。"""
    out = [{"title": "", "level": 1, "file": main, "line": 1, "parts": []}]
    seen = set()

    def walk(rel: str) -> bool:
        """返回 False：遇到了 \\end{document}，后面的不算。"""
        if rel in seen or rel not in texts:
            return True
        seen.add(rel)
        lines = _VERB.sub(lambda m: "\n" * m[0].count("\n"), texts[rel]).splitlines()
        heads = {line: (level, title) for level, title, line in find_headings("\n".join(lines)) if level <= 1}
        begin = next((n for n, x in enumerate(lines, 1) if r"\begin{document}" in _COMMENT.sub("", x)), 0)
        start = begin + 1

        def flush(end: int) -> None:
            if end >= start:
                out[-1]["parts"].append((rel, start, end))
        for n, raw in enumerate(lines, 1):
            if n <= begin:
                continue
            line = _COMMENT.sub("", raw)
            if r"\end{document}" in line:
                flush(n - 1)
                return rel != main
            if n in heads:
                flush(n - 1)
                start = n
                out.append({"level": heads[n][0], "title": heads[n][1], "file": rel, "line": n, "parts": []})
            for m in kinds._INPUT.finditer(line):
                name = m[1].strip().replace("\\", "/")
                bases = (posixpath.dirname(main), "", posixpath.dirname(rel))
                found = next((x for b in bases for e in ("", ".tex") if (x := posixpath.normpath(posixpath.join(b, name)) + e) in texts), None)
                if found and found not in seen:
                    flush(n)
                    start = n + 1
                    if not walk(found):
                        return False
        flush(len(lines))
        return True
    walk(main)
    return out


def _count(src: str) -> tuple[int, int]:
    """正文字数，和其中的汉字数。中文按字，其他按词。"""
    s = kinds._MATH.sub(" ", _NO_WORDS.sub(" ", _FRONT.sub(" ", src)))
    s = kinds._REF.sub(" ", kinds._CITE.sub(" ", s))
    s = _ENV.sub(" ", s)
    s = re.sub(r"\\(?:sub)*(?:section|chapter|part|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{(?:[^{}]|\{[^{}]*\})*\}", " ", s)  # 标题不算
    s = kinds._NOT_CONTENT.sub(" ", s)
    s = re.sub(r"\\[A-Za-z]+\*?(?:\[[^\]]*\])?", " ", s)
    got = _WORD.findall(s)
    return len(got), sum(bool(_CJK.match(w)) for w in got)


def _gaps(lines: list[tuple[str, int, str]], undefined: set[str]) -> list[dict]:
    out = []
    for file, n, raw in lines:
        if _GAP.search(raw) and not _SHOWN_GAP.search(raw):
            text = " ".join(re.sub(r"^\s*%+\s*", "", raw).split())
            m = _GAP.search(text)
            if m:
                a = max(0, m.start() - 20)
                text = ("…" if a else "") + text[a:a + 90] + ("…" if len(text) > a + 90 else "")
            out.append({"kind": "todo", "text": text, "file": file, "line": n})
        plain = _COMMENT.sub("", raw)
        for kind, rx in (("citation", kinds._CITE), ("reference", kinds._REF)):
            for key in kinds._keys(rx, plain):
                if (kind, key) in undefined:
                    undefined = undefined - {(kind, key)}  # 用了几次也只列一次
                    out.append({"kind": kind, "text": f"{'文献' if kind == 'citation' else '引用'} {key} 找不到", "file": file, "line": n})
    return out


def _marks(p) -> list[dict]:
    return json.loads(p._meta("final_sections") or "[]")


def report(p, view: str | None = None, places: bool = False) -> dict:
    """places：带上各节和缺项在 PDF 上的位置。"""
    b = p.latest_build()
    if b is None:
        return {"build_id": None, "sections": [], "words": 0, "unit": "字", "final": 0, "total": 0, "general": 0}
    texts = {f: d.decode("utf-8", "replace") for f, d in versions.build_sources(p, b).items() if f.lower().endswith(".tex")}
    main = p.config().main
    issues = json.loads(b["issues"] or "{}")
    undefined = {(u["kind"], u["key"]) for u in issues.get("undefined", [])}
    marks, used, names = _marks(p), set(), {}
    split = {f: t.splitlines() for f, t in texts.items()}
    clean = {f: _VERB.sub(lambda m: "\n" * m[0].count("\n"), t).splitlines() for f, t in texts.items()}  # 去掉代码，行号不变
    secs, all_cjk = _sections(main, texts), 0
    for i, s in enumerate(secs):
        def rows(t: dict) -> list[tuple[str, int, str]]:
            return [(f, n, t[f][n - 1]) for f, a, z in s["parts"] for n in range(a, min(z, len(t[f])) + 1)]
        lines = rows(clean)
        src = "\n".join(_COMMENT.sub("", x) for _, _, x in lines)
        s["words"], cjk = _count(src)
        all_cjk += cjk
        s["gaps"] = _gaps(lines, undefined)
        # 标题那一行不算：只改标题，定稿还在
        s["sha"] = hashlib.sha256(" ".join("\n".join(_COMMENT.sub("", x) for f, n, x in rows(split) if (f, n) != (s["file"], s["line"])).split()).encode()).hexdigest()[:20]
        if not s["title"]:
            s["name"] = "摘要" if r"\begin{abstract}" in src or r"\abstract" in src else "开头"
        else:
            s["name"] = s["title"]
        names[s["name"]] = names.get(s["name"], 0) + 1
        s["id"] = f"{s['name']}#{names[s['name']]}"
        # 章标题和第一节之间没有文字，是正常的
        s["heading_only"] = s["words"] < FEW and i + 1 < len(secs) and secs[i + 1]["level"] > s["level"]
        s["comments"], s["review"] = [], []
    for s in secs:  # 先按标题认；改了标题但内容没变的，按内容认
        m = next((k for k, x in enumerate(marks) if x["id"] == s["id"]), None)
        s["mark"] = m
        used.add(m)
    for s in secs:
        if s["mark"] is None:
            s["mark"] = next((k for k, x in enumerate(marks) if k not in used and x["sha"] == s["sha"]), None)
            used.add(s["mark"])
    general = 0
    for c in p.list_comments()["comments"]:
        if c["status"] == "resolved":
            continue
        home = next((s for s in secs for f, a, z in s["parts"] if f == c["file"] and a <= (c["line_start"] or 0) <= z), None)
        if home is None:
            general += 1
        else:
            home["review" if c["status"] == "awaiting_review" else "comments"].append(c["id"])
    st = p._synctex(b, view) if places else None

    def spot(file: str, line: int) -> dict:
        for d in (0, 1, -1, 2, -2, 3, -3):  # 注释、空行排不出东西，取旁边的
            hits = st.forward(file, line + d, line + d) if line + d > 0 else []
            if hits:
                return {"page": hits[0]["page"], "y": round(min(r[1] for r in hits[0]["rects"]), 1)}
        return {"page": None, "y": None}
    out = []
    for s in secs:
        if not s["title"] and s["words"] < FEW and not s["gaps"] and not s["comments"] and not s["review"]:
            continue  # 没有摘要的稿件
        mark = marks[s["mark"]] if s["mark"] is not None else None
        state = ("heading" if s["heading_only"] and not s["gaps"] else "final" if mark and mark["sha"] == s["sha"] else "changed" if mark
                 else "empty" if s["words"] < FEW else "gaps" if s["gaps"] else "comments" if s["comments"] else "review" if s["review"] else "clean")
        row = {"id": s["id"], "title": s["name"], "level": s["level"], "file": s["file"], "line": s["line"], "words": s["words"],
               "state": state, "gaps": s["gaps"], "comments": s["comments"], "review": s["review"], "sha": s["sha"], "mark": s["mark"]}
        if st is not None:
            row.update(spot(s["file"], s["line"]) if s["title"] else {"page": 1, "y": 0})
            row["gaps"] = [{**g, **spot(g["file"], g["line"])} for g in s["gaps"]]
        out.append(row)
    count = [r for r in out if r["state"] != "heading"]
    words = sum(r["words"] for r in out)
    return {"build_id": b["id"], "sections": out, "words": words, "unit": "字" if all_cjk * 2 > words else "词",
            "final": sum(r["state"] == "final" for r in count), "total": len(count), "general": general}


def set_final(p, sid: str, on: bool) -> None:
    """作者标定稿或取消。"""
    row = next((r for r in report(p)["sections"] if r["id"] == sid), None)
    if row is None:
        raise ProofTeXError("section_not_found", "找不到这一节，可能标题刚刚改过")
    marks = [m for k, m in enumerate(_marks(p)) if k != row["mark"]]
    if on:
        marks.append({"id": sid, "sha": row["sha"]})
    p._set_meta("final_sections", json.dumps(marks, ensure_ascii=False))
    p._event("author", "section_final" if on else "section_not_final", payload={"section": sid})


STATES = {"final": "已定稿", "changed": "定稿后又改过", "empty": "还没写", "gaps": "有待补的", "comments": "有批注待处理",
          "review": "等作者确认", "clean": "没有待办", "heading": "只有标题"}


def text(p) -> str:
    """给 AI 看的纯文本。"""
    r = report(p)
    if not r["sections"]:
        return "还没有编译成功过，统计不了进度。先运行 build。"
    out = [f"稿件目录：{p.root}", f"共 {r['words']} {r['unit']}（不含图、表、公式和参考文献），{r['total']} 节里已定稿 {r['final']} 节。按最近一次编译统计。", ""]
    for s in r["sections"]:
        facts = [f"{s['words']} {r['unit']}", STATES[s["state"]]]
        if s["comments"]:
            facts.append(f"批注待处理：{'、'.join(s['comments'])}")
        if s["review"]:
            facts.append(f"等作者确认：{'、'.join(s['review'])}")
        out.append(f"- {s['title']}（{s['file']}:{s['line']}）：{'；'.join(facts)}" if s["state"] != "heading" else f"- {s['title']}")
        out += [f"  - 缺：{g['file']}:{g['line']} {g['text']}" for g in s["gaps"]]
    if r["general"]:
        out.append(f"另有 {r['general']} 条批注不属于某一节。")
    return "\n".join(out)
