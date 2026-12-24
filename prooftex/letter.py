"""把审稿意见和回复排成回复信：Word（.docx）或 LaTeX。只用标准库。"""
from __future__ import annotations

import difflib
import io
import json
import re
import zipfile
from xml.sax.saxutils import escape

from prooftex import anchor as anc
from prooftex import kinds, reviews
from prooftex.db import get_blob
from prooftex.errors import ProofTeXError
from prooftex.service import find_objects
from prooftex.versions import build_sources

_CJK = re.compile(r"[\u3400-\u9fff]")
_MATH = re.compile(r"(\$\$.*?(?<!\\)\$\$|(?<!\\)\$[^$]+?(?<!\\)\$|\\\[.*?\\\]|\\\(.*?\\\)|\\begin\{(?:equation|align|gather|multline|eqnarray)\*?\}.*?\\end\{(?:equation|align|gather|multline|eqnarray)\*?\})", re.S)
EN = {"title": "Response to Reviewers", "paper": "Manuscript", "intro": "We thank the editor and the reviewers for their careful reading and constructive comments. "
      "Each comment is reproduced below, followed by our response.", "comment": "Comment", "general": "General comment", "response": "Response", "change": "Revised text",
      "page": "page {}", "sec": "“{}”", "join": ", ", "todo": "[Response not written yet]", "other": "Comments"}
ZH = {"title": "审稿意见回复", "paper": "稿件", "intro": "感谢编辑和各位审稿人认真审阅稿件并提出宝贵意见。下面逐条列出意见和我们的回复。", "comment": "意见", "general": "总体评价",
      "response": "回复", "change": "修改后的文字", "page": "第 {} 页", "sec": "“{}”一节", "join": "，", "todo": "[还没有写回复]", "other": "审稿意见"}


def _aux(p) -> tuple[dict, dict]:
    """编译产生的编号：({标签: 编号}, {文献: 显示的样子})。"""
    refs, cites, main = {}, {}, (p.root / p.config().main).read_text(encoding="utf-8", errors="replace")
    number = re.search(r"\bnumbers\b|\bsuper\b|elsarticle-num|IEEEtran|cas-model1|\bunsrt\b|bibliographystyle\{plain\}", main)
    for f in (p.root / p.config().out_dir).rglob("*.aux"):
        text = f.read_text(encoding="utf-8", errors="replace")
        for m in re.finditer(r"\\newlabel\{([^{}]+)\}\{\{([^{}]*)\}", text):
            refs[m[1]] = m[2]
        for m in re.finditer(r"\\bibcite\{([^{}]+)\}\{(?:\{([^{}]*)\}\{([^{}]*)\}\{\{?(.*?)\}?\}\{|([^{}]*)\})", text):
            cites[m[1]] = m[5] or (m[2] if number or not m[4] else f"{plain(m[4])}, {m[3]}")
    return refs, cites


def plain(src: str, refs: dict | None = None, cites: dict | None = None) -> str:
    """源码变成能直接读的文字；公式保留 LaTeX 写法。"""
    refs, cites = refs or {}, cites or {}
    s = re.sub(r"(?<!\\)%.*\n?", "", src)

    def floats(m):
        cap = re.search(r"\\caption\s*(?:\[[^\]]*\])?\s*\{((?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)\}", m[0])
        lab = re.search(r"\\label\{([^{}]+)\}", m[0])
        name = ("Table" if "table" in m[1] else "Figure") + (f" {refs[lab[1]]}" if lab and refs.get(lab[1]) else "")
        return f"[{name}{': ' + cap[1] if cap else ''}]"
    s = re.sub(r"\\begin\{((?:sideways|wrap)?(?:table|figure|longtable)\*?)\}.*?\\end\{\1\}", floats, s, flags=re.S)
    s = re.sub(r"\\eqref\s*\{([^{}]*)\}", lambda m: f"({refs.get(m[1], '?')})", s)

    def cref(m):
        return ", ".join(refs.get(k.strip(), "?") for k in m[1].split(","))
    s = re.sub(r"\\[a-zA-Z]*ref\*?\s*\{([^{}]*)\}", cref, s)

    def cite(m):
        keys = [cites.get(k.strip(), k.strip()) for k in m[1].split(",")]
        year = any("," in k for k in keys)
        return ("(" if year else "[") + ("; " if year else ", ").join(keys) + (")" if year else "]")
    s = re.sub(r"\\[a-zA-Z]*cite[a-zA-Z]*\*?\s*(?:\[[^\]]*\]\s*)*\{([^{}]*)\}", cite, s)
    out = []
    for i, part in enumerate(_MATH.split(s)):
        if i % 2:
            out.append(re.sub(r"\s*\\label\{([^{}]*)\}", lambda m: f" \\tag{{{refs[m[1]]}}}" if refs.get(m[1]) else "", part))
            continue
        part = re.sub(r"\\label\{[^{}]*\}|\\(?:begin|end)\{[^{}]*\}(?:\[[^\]]*\])?|\\(?:centering|noindent|small|medskip|smallskip|bigskip|par|maketitle)\b\s*", "", part)
        part = re.sub(r"\\(?:sub)*section\*?\s*\{([^{}]*)\}|\\paragraph\*?\s*\{([^{}]*)\}", lambda m: f"{m[1] or m[2]}\n\n", part)
        part = re.sub(r"\s*\\item\b\s*(?:\[([^\]]*)\])?\s*", lambda m: f"\n{m[1] or '-'} ", part)
        for _ in range(4):
            part = re.sub(r"\\[a-zA-Z]+\*?\s*(?:\[[^\]]*\])?\{([^{}]*)\}", r"\1", part)
        part = re.sub(r"\\\\(?:\[[^\]]*\])?", " ", part)
        part = re.sub(r"\\([%&#_$ {}])", r"\1", part).replace("~", " ").replace("``", "“").replace("''", "”").replace("---", "—").replace("--", "–")
        out.append(re.sub(r"(?<!\\)[{}](?!\w)", "", part))
    paras = [re.sub(r"[ \t]*\n[ \t]*(?!- )", " ", x.strip()) for x in re.split(r"\n\s*\n", "".join(out))]
    return "\n\n".join(x for x in paras if x)


def _places(p, r: dict, refs: dict, cites: dict, secs: dict, st, built: dict) -> list[dict]:
    out = []
    for s in r.get("where") or []:
        old, src, page, lines = (get_blob(p.conn, s["sha"]) or b"").decode("utf-8", "replace"), s["text"], None, None
        try:
            cur = p._read(s["file"])[0]
            loc = anc.migrate(old, cur, *s["span"], s["text"])
            if loc.status != "ok":  # 写回复之后这里又改过：取那几行现在的样子
                near = anc.line_range(old, *s["lines"])
                rng = _now_lines(old, cur, near.line_start, near.line_end)
                loc = anc.line_range(cur, *rng) if rng else loc
            if loc.status == "ok":
                for _, _, a, z in find_objects(cur):  # 只写了表格或公式的其中几行：取整个
                    if a <= loc.line_end and loc.line_start <= z and not (loc.line_start <= a and z <= loc.line_end):
                        loc = anc.line_range(cur, min(a, loc.line_start), max(z, loc.line_end))
                src, lines = cur[loc.char_start:loc.char_end], (loc.line_start, loc.line_end)
                if st is not None and built.get(s["file"]) == cur:
                    hits = st.forward(s["file"], *lines)
                    page = min((h["page"] for h in hits), default=None)
        except (ProofTeXError, OSError):
            pass
        title = ""
        for line, name in secs.get(s["file"], ()) if lines else ():
            if line <= lines[0]:
                title = name
        out.append({"page": page, "section": title, "text": plain(src, refs, cites)})
    return out


def _now_lines(old: str, cur: str, a: int, z: int) -> tuple[int, int] | None:
    ops = difflib.SequenceMatcher(None, old.splitlines(), cur.splitlines(), autojunk=False).get_opcodes()
    got = [(j1 + (max(a - 1, i1) - i1 if tag == "equal" else 0), j1 + min(z, i2) - i1 if tag == "equal" else j2) for tag, i1, i2, j1, j2 in ops if i1 < z and i2 >= a and j2 > j1]
    return (min(x[0] for x in got) + 1, max(x[1] for x in got)) if got else None


def collect(p) -> dict:
    """最近一轮的意见和回复，按来信里的顺序。"""
    rnd = reviews.latest_round(p)
    rows = [(r["id"], r["body"], json.loads(r["review"])) for r in p.conn.execute("SELECT id, body, review FROM comments WHERE review IS NOT NULL ORDER BY seq")]
    rows = [x for x in rows if x[2]["round"] == rnd]
    if not rows:
        raise ProofTeXError("no_reviews", "还没有导入审稿意见")
    refs, cites = _aux(p)
    b = p.latest_build()
    built: dict = {}
    st = None
    if b is not None:
        built = {f: d.decode("utf-8", "replace") for f, d in build_sources(p, b).items()}
        try:
            st = p._synctex(b)
        except Exception:  # 编译快照已清理：不写页码
            st = None
    secs = kinds.sections(p.config().main, built)
    text = " ".join(x[1] for x in rows)
    zh = len(_CJK.findall(text)) * 4 > len(re.findall(r"[A-Za-z]+", text))
    main = (p.root / p.config().main).read_text(encoding="utf-8", errors="replace")
    t = re.search(r"\\title\s*(?:\[[^\]]*\])?\s*\{((?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)\}", re.sub(r"(?<!\\)%.*", "", main))
    return {"words": ZH if zh else EN, "title": plain(t[1]) if t else p.root.name, "macros": _macros(main),
            "items": [{"id": i, "reviewer": r["reviewer"], "no": r["no"], "text": body, "response": r.get("response") or "",
                       "where": _places(p, r, refs, cites, secs, st, built)} for i, body, r in rows]}


def _macros(main: str) -> list[str]:
    """稿件自己定义的命令：回复里的公式可能用到。只取写在一行里的。"""
    head = main.split("\\begin{document}")[0]
    return [x.strip() for x in head.splitlines() if re.match(r"\s*\\(?:re|provide)?newcommand|\s*\\DeclareMathOperator|\s*\\providecommand", x)
            and x.count("{") == x.count("}") and "@" not in x and "%" not in x]


def _numbered(w: dict, no: str) -> str:
    group, _, n = no.rpartition(" ")
    if not no:
        return w["general"]
    if group in ("Major", "Minor", "Specific", "General", "Detailed", "Other", "Additional", "Technical") and w is EN:
        return f"{group} comment {n}"
    return no if group else f"{w['comment']} {no}"


def _blocks(d: dict):
    """两种格式共用的内容：(样式, 文字)。"""
    w, who = d["words"], None
    yield "title", w["title"]
    yield "paper", f"{w['paper']}: {d['title']}" if w is EN else f"{w['paper']}：{d['title']}"
    yield "body", w["intro"]
    for x in d["items"]:
        if x["reviewer"] != who:
            who = x["reviewer"]
            yield "head", who or w["other"]
        yield "label", _numbered(w, x["no"])
        yield "comment", x["text"]
        yield "label2", w["response"]
        yield ("body", x["response"]) if x["response"] else ("todo", w["todo"])
        for s in x["where"]:
            at = w["join"].join(t for t in (w["page"].format(s["page"]) if s["page"] else "", w["sec"].format(s["section"]) if s["section"] else "") if t)
            yield "label2", w["change"] + (f" ({at})" if at and w is EN else f"（{at}）" if at else "")
            yield "quote", s["text"]


# ---------- Word ----------
_W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
_FONT = '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="SimSun" w:cs="Times New Roman"/>'


def _style(i: str, ppr: str, rpr: str, name: str = "") -> str:
    return f'<w:style w:type="paragraph" w:styleId="{i}"><w:name w:val="{name or i}"/><w:basedOn w:val="Normal"/><w:pPr>{ppr}</w:pPr><w:rPr>{rpr}</w:rPr></w:style>'


_STYLES = (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles {_W}><w:docDefaults><w:rPrDefault><w:rPr>{_FONT}<w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>'
           '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:style>'
           + _style("Title", '<w:spacing w:after="80"/>', '<w:b/><w:sz w:val="34"/>') + _style("Paper", '<w:spacing w:after="240"/>', '<w:color w:val="555555"/>')
           + _style("Heading1", '<w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/>', '<w:b/><w:sz w:val="28"/>', "heading 1")
           + _style("Heading2", '<w:keepNext/><w:spacing w:before="280" w:after="60"/><w:outlineLvl w:val="1"/>', '<w:b/>', "heading 2")
           + _style("Label", '<w:keepNext/><w:spacing w:before="120" w:after="60"/>', '<w:b/>')
           + _style("ReviewerComment", '', '<w:i/><w:color w:val="1F3F8F"/>') + _style("RevisedText", '<w:ind w:left="480" w:right="240"/>', '')
           + "</w:styles>")
_DOCX = {"title": "Title", "paper": "Paper", "head": "Heading1", "label": "Heading2", "label2": "Label", "comment": "ReviewerComment", "quote": "RevisedText", "body": "Normal", "todo": "Normal"}
_BAD = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")


def docx(d: dict) -> bytes:
    body = []
    for kind, text in _blocks(d):
        for para in re.split(r"\n\s*\n", _BAD.sub("", text)):
            mark = '<w:rPr><w:highlight w:val="yellow"/></w:rPr>' if kind == "todo" else ""
            runs = "<w:r><w:br/></w:r>".join(f'<w:r>{mark}<w:t xml:space="preserve">{escape(x)}</w:t></w:r>' for x in para.split("\n"))
            body.append(f'<w:p><w:pPr><w:pStyle w:val="{_DOCX[kind]}"/></w:pPr>{runs}</w:p>')
    doc = (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document {_W}><w:body>{"".join(body)}'
           '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1300" w:bottom="1440" w:left="1300" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>')
    rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    pkg = "http://schemas.openxmlformats.org/package/2006"
    ct = "application/vnd.openxmlformats-officedocument.wordprocessingml"
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="{pkg}/content-types">'
                   '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
                   f'<Override PartName="/word/document.xml" ContentType="{ct}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="{ct}.styles+xml"/></Types>')
        z.writestr("_rels/.rels", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="{pkg}/relationships">'
                   f'<Relationship Id="rId1" Type="{rel}/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr("word/_rels/document.xml.rels", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="{pkg}/relationships">'
                   f'<Relationship Id="rId1" Type="{rel}/styles" Target="styles.xml"/></Relationships>')
        z.writestr("word/document.xml", doc)
        z.writestr("word/styles.xml", _STYLES)
    return out.getvalue()


# ---------- LaTeX ----------
_ESC = {"\\": r"\textbackslash{}", "{": r"\{", "}": r"\}", "%": r"\%", "&": r"\&", "#": r"\#", "_": r"\_", "$": r"\$", "~": r"\textasciitilde{}", "^": r"\textasciicircum{}",
        "<": r"\textless{}", ">": r"\textgreater{}", "“": "``", "”": "''", "‘": "`", "’": "'", "—": "---", "–": "--", "…": r"\ldots{}"}


def _tex(text: str) -> str:
    out = []
    for i, part in enumerate(_MATH.split(text)):
        if i % 2 and part.count("{") == part.count("}"):
            out.append(re.sub(r"\n\s*\n", "\n", part))
        else:
            out.append(re.sub(r"(?<![\n ])\n(?=[^\n])", lambda _: "\\\\\n", "".join(_ESC.get(ch, ch) for ch in part)))
    return "".join(out).strip()


def tex(d: dict) -> bytes:
    zh = d["words"] is ZH or _CJK.search(" ".join([d["title"], *(t for _, t in _blocks(d))]))
    out = [r"\documentclass[11pt]{article}", *([r"\usepackage[UTF8]{ctex} % 用 XeLaTeX 编译"] if zh else [r"\usepackage[T1]{fontenc}", r"\usepackage[utf8]{inputenc}"]),
           r"\usepackage[margin=2.5cm]{geometry}", r"\usepackage{amsmath,amssymb,bm,xcolor}", r"\setlength{\parindent}{0pt}\setlength{\parskip}{6pt}",
           r"\newenvironment{reviewercomment}{\par\itshape\color{blue!50!black}}{\par}", r"\newenvironment{revisedtext}{\begin{quote}}{\end{quote}}",
           *(re.sub(r"^\\(?:re)?newcommand", r"\\providecommand", m) for m in d["macros"]), r"\begin{document}", ""]
    for kind, text in _blocks(d):
        t = _tex(text)
        out += [{"title": f"{{\\Large\\bfseries {t}\\par}}", "paper": f"{{\\color{{black!65}}{t}\\par}}\n", "head": f"\n\\section*{{{t}}}", "label": f"\n\\subsection*{{{t}}}",
                 "label2": f"\n\\textbf{{{t}}}\n", "comment": f"\\begin{{reviewercomment}}\n{t}\n\\end{{reviewercomment}}", "quote": f"\\begin{{revisedtext}}\n{t}\n\\end{{revisedtext}}",
                 "body": t, "todo": f"\\colorbox{{yellow}}{{{t}}}"}[kind]]
    return ("\n".join([*out, "", r"\end{document}", ""])).encode("utf-8")


def make(p, fmt: str) -> tuple[bytes, str]:
    if fmt not in ("docx", "tex"):
        raise ProofTeXError("bad_format", "格式应为 docx 或 tex")
    return (docx if fmt == "docx" else tex)(collect(p)), f"{p.root.name}-回复信.{fmt}"
