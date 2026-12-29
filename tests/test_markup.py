"""修订稿：行号对应、改动所在的行、碎片合并，以及（有 TeX 时）真实编译。"""
import json
import re
import shutil
import tempfile
import unittest
from pathlib import Path

from tests.helpers import wipe
from prooftex import markup, vcs, versions
from prooftex.errors import ProofTeXError
from prooftex.service import Project

NEW = "第一行\n\nOur method improves accuracy.\nNew line here.\nlast\n"
MARKED = ("第一行\n\nOur method \\DIFdelbegin \\DIFdel{significantly }\\DIFdelend improves accuracy.\n"
          "\\DIFdelbegin \\DIFdel{gone one\n}\n\n%DIFDELCMD < x\n\\DIFdel{gone two }\\DIFdelend "
          "\\DIFaddbegin \\DIFadd{New line here.\n}\\DIFaddend last\n")


class LineMapTest(unittest.TestCase):
    def test_line_map(self):
        m, gone = markup.line_map(MARKED, NEW)
        self.assertEqual(m[:3], [1, 2, 3])
        rows = MARKED.split("\n")
        self.assertEqual(m[next(i for i, x in enumerate(rows) if "New line" in x)], 4)
        self.assertEqual(m[next(i for i, x in enumerate(rows) if "last" in x)], 5)
        self.assertTrue(gone[3])
        self.assertEqual(m, sorted(m))

    def test_new_citation_split_over_lines(self):
        new = "a\n\nSee \\cite{x} and \\cite{y}.\n"
        marked = ("a\n\\DIFaddbegin \n\n\\DIFadd{See \\mbox{%DIFAUXCMD\n\\cite{x}}\\hskip0pt%DIFAUXCMD\n and \\mbox{%DIFAUXCMD\n"
                  "\\cite{y}}\\hskip0pt%DIFAUXCMD\n.\n }\\DIFaddend")
        m, _ = markup.line_map(marked, new)
        self.assertEqual(m[3:8], [3] * 5)

    def test_break_between_chinese_and_mark(self):
        ln = "内存\\DIFdelbegin \\DIFdel{更}\\DIFdelend \\DIFaddbegin \\DIFadd{略}\\DIFaddend 少"
        text, m, _ = markup.break_marks(ln, [1], [False])
        self.assertEqual(text.split("\n")[0], "内存%DIF")  # 行末注释：换行但不多出空格
        self.assertEqual(len(m), len(text.split("\n")))

    def test_numbering(self):
        ids = []
        out = markup._number("a.tex", "\\providecommand\\DIFaddFL[1]{\\DIFadd{#1}} %DIF PREAMBLE\nx \\DIFdel{a}\\DIFaddFL{b}", ids)
        self.assertEqual(out.split("\n")[1], "x \\DIFdelN{0}{a}\\DIFaddN{1}{b}")
        self.assertTrue(out.startswith("\\providecommand\\DIFaddFL[1]{\\DIFadd{#1}}"))  # 命令自身的定义不编号，否则会无限递归
        self.assertEqual(ids, [("a.tex", 2)] * 2)

    def test_identical(self):
        self.assertEqual(markup.line_map(NEW, NEW)[0], [1, 2, 3, 4, 5, 6])

    def test_pure_delete(self):
        new = "a\nb\nc\n"
        marked = "a\n\\DIFdelbegin \\DIFdel{x\n}\\DIFdelend b\nc\n"
        m, gone = markup.line_map(marked, new)
        self.assertEqual(markup._hunk_lines({"new_lines": [2, 1]}, m, gone, marked.split("\n")), [2, 3])

    def test_mark_closed_on_later_line(self):
        rows = ["\\DIFaddbegin", "", "\\DIFadd{A \\{ new", "one.", " }\\DIFaddend", "after"]
        self.assertEqual(markup._closed([1, 2, 3], rows), [1, 2, 3, 4, 5])
        self.assertEqual(markup._closed([1], ["\\DIFadd{x}", "y"]), [1])
        self.assertEqual(markup._closed([1], ["\\DIFadd{x", "y"]), [1])  # 不配对

    def test_join_split(self):
        s = (r"上\DIFdelbegin \DIFdel{保持}\DIFdelend \DIFaddbegin \DIFadd{补}\DIFaddend 一"
             r"\DIFdelbegin \DIFdel{致}\DIFdelend \DIFaddbegin \DIFadd{句}\DIFaddend 。")
        self.assertEqual(markup.join_split(s),
                         r"上\DIFdelbegin \DIFdel{保持一致}\DIFdelend \DIFaddbegin \DIFadd{补一句}\DIFaddend 。")


    def test_marks_end_at_the_word(self):
        s = r"a \DIFdelbegin \DIFdel{many times }\DIFdelend \DIFaddbegin \DIFadd{once }\DIFaddend b"
        t = markup.trim_marks(s)
        self.assertEqual(t, r"a \DIFdelbegin \DIFdel{many times} \DIFdelend \DIFaddbegin \DIFadd{once} \DIFaddend b")
        self.assertEqual(markup._DIF.sub("", t), markup._DIF.sub("", s))
        for kind in ("del", "add"):
            b, e = rf"\DIF{kind}begin \DIF{kind}{{", rf"}} \DIF{kind}end "
            for raw, want in ((f"clear{b}. Most use one seed}}{e[2:]}. As", f"clear. {b}Most use one seed.{e}As"),
                              (f"clear{b}.\nMost use\none seed}}{e[2:]}.\nAs", f"clear.\n{b}Most use\none seed.{e}\nAs"),
                              (f"x. The {b}first one. The }}{e[2:]}second.", f"x. {b}The first one.{e}The second."),
                              (f"The {b}first one.\nThe }}{e[2:]}second.", f"{b}The first one.{e}\nThe second.")):
                t = markup.trim_marks(raw)
                self.assertEqual(t, want)  # 标这一句自己，不从上一句的句号标起
                self.assertEqual(t.count("\n"), raw.count("\n"))
        self.assertEqual(markup.trim_marks("\\DIFadd{x\n}\\DIFaddend y"), "\\DIFadd{x}\n\\DIFaddend y")
        keep = r"The \DIFdelbegin \DIFdel{old}\DIFdelend \DIFaddbegin \DIFadd{new}\DIFaddend one."
        self.assertEqual(markup.trim_marks(keep), keep)
        for same in (r"\DIFadd{x\ }\DIFaddend y", r"\DIFadd{\textbf{x }}\DIFaddend y"):
            self.assertEqual(markup.trim_marks(same), same)


@unittest.skipUnless(shutil.which("latexmk") and shutil.which("latexdiff"), "需要 TeX")
class RealMarkupTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="prooftex-rev-")).resolve()
        self.addCleanup(wipe, self.tmp)

    def paper(self, head: str, body: str, engine: str):
        root = self.tmp / "我的 paper"
        (root / "sections").mkdir(parents=True)
        (root / "main.tex").write_text(head + "\\begin{document}\n\\section{Intro}\n\\input{./sections/a}\n\\end{document}\n", encoding="utf-8")
        self.f = root / "sections" / "a.tex"
        self.f.write_text(body, encoding="utf-8")
        vcs.init(root, "build")
        import os
        from unittest import mock
        env = mock.patch.dict(os.environ, {"PROOFTEX_HOME": str(self.tmp / "data")})
        env.start()
        self.addCleanup(env.stop)
        p = Project(root)
        self.addCleanup(p.conn.close)
        p.init("main.tex", "build", engine)
        return p

    def test_formula_boxes_and_sentences_with_math(self):
        text = "This opening paragraph has inline math such as $E = mc^2$ and $\\alpha_i \\le \\beta$, and it goes on for long enough to fill more than two lines."
        p = self.paper("\\documentclass{article}\n\\usepackage{amsmath}\n",
                       f"{text}\n\\begin{{equation}}\n a = b\n\\end{{equation}}\nMore words before the dollars:\n$$ y = \\sum_k w_k $$\n"
                       "and after them.\n\\begin{gather} u = v \\\\ w = z \\end{gather}\nEnd.\n", "pdflatex")
        self.assertEqual(p.build()["build"]["status"], "ok")
        objs = p.objects()
        self.assertEqual([(o["env"], o["line_start"]) for o in objs], [("equation", 2), ("$$", 6), ("gather", 8)])
        for o in objs:
            self.assertLess(o["bbox"][3] - o["bbox"][1], 50, o)  # 不含前面的正文
        for a, b in zip(objs, objs[1:]):
            self.assertLess(a["bbox"][3], b["bbox"][1])
        st = p._synctex(p.latest_build(), None)
        first = st.forward("sections/a.tex", 1)[0]["rects"]
        self.assertTrue(first)
        c = p.add_comment_pdf(1, [first[0]], "x",
                              "This opening paragraph has inline math such as E = mc2 and αi ≤ β, and it goes on for long enough to fill more than two lines.")
        self.assertEqual((c["anchor"]["locate_status"], c["anchor"]["line_start"]), ("ok", 1))

    def test_empty_bibliography_still_builds(self):
        p = self.paper("\\documentclass{article}\n", "A first draft. No citation yet.\n", "xelatex")
        main = p.root / "main.tex"
        main.write_text(main.read_text(encoding="utf-8").replace("\\end{document}", "\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}"), encoding="utf-8")
        (p.root / "refs.bib").write_text("@article{a, author={A. B.}, title={T}, journal={J}, year=2020}\n", encoding="utf-8")
        self.f.write_text("A first draft. Still no citation.\n", encoding="utf-8")
        b = p.build()
        self.assertEqual(b["build"]["status"], "ok", b)
        self.assertTrue(markup.make(p, b["build"]["id"], vcs.log(p.root)[0]["sha"], [])["view"])
        self.f.write_text("Broken \\nosuch here.\n", encoding="utf-8")
        self.assertEqual(p.build()["build"]["status"], "failed")  # 别的错照样算错

    BODY = ("We test all three datasets with care.\n\n"
            "This sentence stays \\emph{the same} here.\n\n"
            "This paragraph will be removed entirely.\n\n"
            "\\begin{equation}\n a = b + c\n\\end{equation}\n\n"
            "\\begin{tabular}{lc}\nOurs & 74.9 \\\\\n\\end{tabular}\n\nFinal words.\n")

    def check(self, head: str, engine: str, zh: str = ""):
        p = self.paper(head, self.BODY + zh, engine)
        new = (self.BODY + zh).replace("all three", "both").replace("74.9", "79.9").replace("b + c", "b - c") \
            .replace("This paragraph will be removed entirely.\n\n", "").replace("很短", "变成了一句相当长的中文，用来确认修订标记不会影响中文断行，整段文字仍然留在版心里面而不会冲出页边")
        self.f.write_text(new, encoding="utf-8")
        before = {f: f.read_bytes() for f in p.root.rglob("*.tex")}
        b = p.build()
        self.assertEqual(b["build"]["status"], "ok", b)
        bid, base = b["build"]["id"], vcs.log(p.root)[0]["sha"]
        r = markup.make(p, bid, base, [])
        self.assertTrue(r["view"])
        for h in versions.compare(p, bid, base)["hunks"]:
            self.assertTrue(r["pos"][h["id"]], h)
        self.assertEqual({f: f.read_bytes() for f in before}, before)  # 稿件不变
        w = json.loads(markup.files(p, r["view"])["json"].read_text(encoding="utf-8"))["sizes"][0][0]
        self.assertTrue(all(q[2] <= w for ps in r["pos"].values() for x in ps for q in x["rects"]))
        # 在修订稿上写批注：定位到稿件的行，记录原 PDF 的位置
        st = p._synctex(p.latest_build(), r["view"])
        line = new.split("\n").index("Final words.") + 1
        hit = st.forward("sections/a.tex", line)[0]
        c = p.add_comment_pdf(hit["page"], hit["rects"], "改", "Final words.", bid, r["view"])
        self.assertEqual((c["anchor"]["line_start"], c["anchor"]["locate_status"]), (line, "ok"))
        self.assertIn(c["id"], p.places(r["view"]))
        with self.assertRaises(ProofTeXError):
            p.places("99-0123456789ab")  # 别的稿件或已清理的修订稿
        # 全部保留后没有可标的
        ids = list(r["pos"])
        self.assertIsNone(markup.make(p, bid, base, ids)["view"])
        self.assertNotEqual(markup.make(p, bid, base, ids[:1])["view"], r["view"])

    def test_changes_within_one_paragraph(self):
        """一段一行：段内每处改动各有位置，撤回一处不影响另一处。"""
        from prooftex import edit
        para = ("The first sentence talks about methods in some detail and goes on for quite a while so that it fills a line. "
                "The second sentence reports 74.9 percent accuracy on the task and it also continues for a number of words. "
                "The third sentence closes the paragraph with a remark about significantly better training speed overall.\n")
        p = self.paper("\\documentclass{article}\n\\usepackage{amsmath}\n", para + "\n\\begin{equation}\n a = b\n\\end{equation}\n", "pdflatex")
        new = para.replace("some detail", "great detail").replace("74.9", "79.9").replace("significantly ", "")
        self.f.write_text(new + "\n\\begin{equation}\n a = b + c\n\\end{equation}\n", encoding="utf-8")
        bid, base = p.build()["build"]["id"], vcs.log(p.root)[0]["sha"]
        hs = versions.compare(p, bid, base)["hunks"]
        self.assertEqual(len(hs), 4)
        r = markup.make(p, bid, base, [])
        ys = [r["pos"][h["id"]][0]["rects"][0][1] for h in hs]
        self.assertEqual(ys, sorted(ys))
        self.assertEqual(len(set(ys)), 4, ys)
        for h in hs[:3]:
            self.assertLessEqual(len(r["pos"][h["id"]][0]["rects"]), 2, r["pos"])
        self.assertTrue(hs[3]["pos"])  # 公式：至少标出整个公式
        edit.revert(p, bid, base, [hs[1]["id"]])
        s = self.f.read_text(encoding="utf-8")
        self.assertTrue("74.9" in s and "great detail" in s and "significantly" not in s)

    def test_every_kind_of_change_is_located(self):
        self.every_kind("pdflatex")

    def test_every_kind_of_change_is_located_lualatex(self):
        self.every_kind("lualatex")

    def test_lualatex_chinese_marks_on_one_line(self):
        """LuaTeX 的 SyncTeX 分不清段内各处：靠坐标记录，每处修改只标自己。"""
        w = "这是一段合成文字，长度足够自动换行，不包含任何真实内容，只用于检查位置。"
        body = w + "甲为%s，" + w + "乙为%s。" + w + "\n\n" + w + "丙为%s。\n"
        p = self.paper("\\documentclass[twocolumn]{ctexart}\n", body % ("旧", "低", "慢"), "lualatex")
        base = vcs.log(p.root)[0]["sha"]
        self.f.write_text(body % ("新", "高", "快"), encoding="utf-8")
        bid = p.build()["build"]["id"]
        r = markup.make(p, bid, base, [])["pos"]
        self.assertEqual(len(r), 3)
        boxes = [q for v in r.values() for x in v for q in x["rects"]]
        self.assertEqual(len({tuple(q) for q in boxes}), 6)  # 每处一删一增，互不重复
        self.assertTrue(all(q[2] - q[0] < 15 for q in boxes), boxes)  # 各一个字宽

    def test_content_typeset_elsewhere(self):
        """摘要、致谢等先收起来、换个地方再排：标记跟着文字走，而不是停在源码那一行附近。"""
        head = "\\documentclass{article}\n\\newsavebox\\keep\n"
        body = "\\global\\setbox\\keep\\vbox{Thanks to the old group.}\n\nFirst page.\n\\newpage\nSecond page.\n\n\\box\\keep\n"
        p = self.paper(head, body, "pdflatex")
        base = vcs.log(p.root)[0]["sha"]
        self.f.write_text(body.replace("old", "new"), encoding="utf-8")
        bid = p.build()["build"]["id"]
        pos = list(markup.make(p, bid, base, [])["pos"].values())
        self.assertEqual([[x["page"] for x in v] for v in pos], [[2]])

    def test_tables_keep_their_layout(self):
        """删掉的行不能挤进下一格；后面是横线时也要能编译。数值照新稿排，数字中间不多出空格。"""
        marked = ("\\begin{tabular}{lc}%DIF x\nA & 1,\\DIFdelbeginFL \\DIFdelFL{000 }\\DIFdelendFL\n\\DIFaddbeginFL \\DIFaddFL{133 }\\DIFaddendFL\n\\\\\n"
                  "\\DIFdelbeginFL \\DIFdelFL{B }%DIFDELCMD < & %%%\n\\DIFdelFL{2 }%DIFDELCMD < \\\\\n%DIFDELCMD < %%%\n\\DIFdelendFL \\hline\n\\end{tabular}\n\\DIFdelbegin \\DIFdel{kept}\\DIFdelend .")
        got = markup.tidy_tables(marked)
        self.assertEqual(got.count("\n"), marked.count("\n"))
        self.assertNotIn("DIFdelFL", got)
        self.assertIn("1,%\n\\DIFaddbeginFL", got)
        self.assertIn("\\DIFdel{kept}", got)  # 表格外照旧
        self.assertEqual(markup.tidy_tables("% \\begin{tabular}\n\\DIFdelbegin x\\DIFdelend"), "% \\begin{tabular}\n\\DIFdelbegin x\\DIFdelend")

    def every_kind(self, engine):
        """论文里常见的改动，在修订稿和原 PDF 上都要能定位，而且先后次序和正文一致（浮动的图除外）。"""
        w = "Some filler words that make this paragraph long enough to wrap over more than one line of the document. "
        fig = "\\begin{figure}[h]\n\\rule{2cm}{1cm}\n\\caption{%s caption.}\n\\end{figure}\n"
        tab = "\\begin{tabular}{lc}\nA & 1.0 \\\\\n%s\\end{tabular}\n"
        kinds = {
            "小节标题": ("\\section{Old heading}\\label{s}\n", "\\section{New heading}\\label{s}\n"),
            "跨行标题": ("\\section{A long\n  heading old}\n", "\\section{A long\n  heading new}\n"),
            "脚注": (w + "Text\\footnote{An old note.} on.\n", w + "Text\\footnote{A new note.} on.\n"),
            "加列表项": ("\\begin{itemize}\n\\item one\n\\end{itemize}\n", "\\begin{itemize}\n\\item one\n\\item two\n\\end{itemize}\n"),
            "删列表项": ("\\begin{itemize}\n\\item one\n\\item two\n\\end{itemize}\n", "\\begin{itemize}\n\\item one\n\\end{itemize}\n"),
            "公式": ("\\begin{equation}\n a = b\n\\end{equation}\n", "\\begin{equation}\n a = b + c\n\\end{equation}\n"),
            "图注": (fig % "Old", fig % "New"),
            "表格数字": (tab % "B & 2.0 \\\\\n", tab % "B & 2.5 \\\\\n"),
            "表格加行": (tab % "", tab % "C & 3.0 \\\\\n"),
            "表格删行": ("\\begin{tabular}{lc}\n\\hline\nA & 1.0 \\\\\nD & 4.0 \\\\\nE & 5.0 \\\\\n\\hline\n\\end{tabular}\n", "\\begin{tabular}{lc}\n\\hline\nA & 1.0 \\\\\n\\hline\n\\end{tabular}\n"),
            "删整段": (w + "Doomed.\n\nKeep two.\n", "Keep two.\n"),
            "加整段": ("Keep four.\n", w + "Brand new.\n\nKeep four.\n"),
            "加引用": (w + "Known fact.\n", w + "Known fact~\\cite{k1}.\n"),
            "段落拆开": ("Unit one ends.\nUnit two starts.\n", "Unit one ends.\n\nUnit two starts.\n"),
            "删小节": ("\\subsection{Gone}\n" + w + "\n", ""),
            "加公式": ("", "\\begin{equation}\n z = 9\n\\end{equation}\n"),
            "加图": ("", fig % "Inserted"),
        }

        def body(k):
            return "\n".join(f"Anchor {'abcdefghijklmnopqrstuvwxyz'[i]} stays here.\n\n{v[k]}" for i, v in enumerate(kinds.values())) + (
                "\n% " + ("old", "new")[k] + " remark\n\nLast line.\n")
        head = "\\documentclass{article}\n\\title{%s Title}\n\\author{T}\n"
        p = self.paper(head % "Old" + "\\AtBeginDocument{}\n", body(0), engine)
        main = p.root / "main.tex"
        main.write_text(main.read_text(encoding="utf-8").replace("\\begin{document}\n", "\\begin{document}\n\\maketitle\n"), encoding="utf-8")
        versions.commit(p, "加标题")
        base = vcs.log(p.root)[0]["sha"]
        main.write_text(main.read_text(encoding="utf-8").replace("Old Title", "New Title"), encoding="utf-8")
        self.f.write_text(body(1), encoding="utf-8")
        bid = p.build()["build"]["id"]
        hs = versions.compare(p, bid, base)["hunks"]
        r = markup.make(p, bid, base, [])["pos"]
        self.assertGreater(len(hs), len(kinds))
        for name, pos in (("修订稿", lambda h: r[h["id"]]), ("原 PDF", lambda h: h["pos"])):
            lost = [h["restore"] or h["new_text"] for h in hs if not pos(h)]
            self.assertEqual([x.strip() for x in lost], ["old"], name)  # 只有源码注释的改动不在 PDF 中
        at = [(r[h["id"]][0]["page"], min(q[1] for q in r[h["id"]][0]["rects"])) for h in hs if h["file"] != "main.tex" and r[h["id"]]
              and not re.search("caption|footnote", h["old_text"] + h["new_text"])]  # 图会浮动，脚注在页底
        note = next(r[h["id"]] for h in hs if "footnote" in h["new_text"])
        self.assertGreater(note[0]["rects"][0][1], 600)  # 标在页底的脚注上，不是正文中引用它的那一行
        for a, b in zip(at, at[1:]):
            self.assertLessEqual((a[0], a[1] - 30), b)

    def test_paragraph_added_at_end_of_file(self):
        p = self.paper("\\documentclass{article}\n", "First paragraph.\n", "pdflatex")
        self.f.write_text("First paragraph.\n\nAn extra sentence.\n", encoding="utf-8")
        bid, base = p.build()["build"]["id"], vcs.log(p.root)[0]["sha"]
        self.assertTrue(markup.make(p, bid, base, [])["pos"]["D1"])

    def test_pdflatex(self):
        self.check("\\documentclass{article}\n\\usepackage{amsmath,hyperref}\n", "pdflatex")

    def test_twocolumn_plain(self):
        self.check("\\documentclass[twocolumn]{article}\n", "pdflatex")

    def test_xelatex_chinese(self):
        self.check("\\documentclass{article}\n\\usepackage[UTF8,fontset=fandol]{ctex}\n", "xelatex", "\n这里原来很短。\n")

    def test_switch_base_marks_other_file(self):
        """换一个对比版本后，改动出现在另一个文件里：修订稿要跟着更新。"""
        p = self.paper("\\documentclass{article}\n", self.BODY, "pdflatex")
        m = p.root / "main.tex"
        m.write_text(m.read_text(encoding="utf-8").replace("\\input{./sections/a}", "Main text.\n\\input{sections/a}\n\\input{sections/b}"), encoding="utf-8")
        g = p.root / "sections" / "b.tex"
        g.write_text("Second file is short.\n", encoding="utf-8")
        shas = [versions.commit(p, "加 b")["sha"]]
        g.write_text("Second file is long.\n", encoding="utf-8")
        shas.append(versions.commit(p, "改 b")["sha"])
        self.f.write_text(self.BODY.replace("all three", "both"), encoding="utf-8")
        bid = p.build()["build"]["id"]
        for sha, files in ((shas[1], {"sections/a.tex"}), (shas[0], {"sections/a.tex", "sections/b.tex"}), (shas[1], {"sections/a.tex"})):
            r = markup.make(p, bid, sha, [])
            hs = versions.compare(p, bid, sha)["hunks"]
            self.assertEqual({h["file"] for h in hs}, files)
            self.assertTrue(all(r["pos"][h["id"]] for h in hs))
            used = " ".join(markup.load_synctex(p, r["view"]).inputs.values())
            self.assertEqual({f for f in ("sections/a.tex", "sections/b.tex") if "prooftex-rev/" + f in used}, files)

    def test_include_in_subfolder(self):
        p = self.paper("\\documentclass{report}\n", self.BODY, "pdflatex")
        m = p.root / "main.tex"
        m.write_text(m.read_text(encoding="utf-8").replace("\\input{./sections/a}", "\\include{sections/a}"), encoding="utf-8")
        self.f.write_text(self.BODY.replace("all three", "both"), encoding="utf-8")
        b = p.build()
        self.assertEqual(b["build"]["status"], "ok", b)
        base = vcs.log(p.root)[0]["sha"]
        r = markup.make(p, b["build"]["id"], base, [])
        h = next(h for h in versions.compare(p, None, base)["hunks"] if h["file"] == "sections/a.tex")
        self.assertTrue(r["pos"][h["id"]])

    def test_lualatex(self):
        self.check("\\documentclass{article}\n", "lualatex")


if __name__ == "__main__":
    unittest.main()
