import unittest
from unittest import mock

from prooftex import handoff, progress
from prooftex.errors import ProofTeXError
from prooftex.service import Project
from tests.helpers import TempProject

MAIN = r"""\documentclass{article}
\newcommand{\todo}[1]{#1}
\begin{document}
\title{A Title That Is Not Counted}
\begin{abstract}
one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen
\end{abstract}
\input{sections/intro}
\section{Method}
\subsection{Setup}
Alpha beta gamma delta epsilon zeta eta theta iota kappa $x + y = z$ lambda mu nu xi omicron pi \cite{gone} rho.
\begin{figure}\caption{These words do not count at all}\end{figure}
% TODO: 补上消融实验
Accuracy is XX\% on the test set.
\begin{verbatim}
TODO inside code
\end{verbatim}
\section{Results}
\section{Conclusion}
\todo{写结论}
\end{document}
\section{Dropped}
"""
INTRO = "\\section{Introduction}\n" + "word " * 40 + "\n"


class ProgressTest(unittest.TestCase):
    def setUp(self):
        t = self.t = TempProject()
        t.__enter__()
        self.addCleanup(t.__exit__)
        self.p = Project(t.root)
        self.addCleanup(self.p.conn.close)
        self.write("main.tex", MAIN)
        self.write("sections/intro.tex", INTRO)

    def write(self, rel, text):
        self.t.edit(rel, lambda _: text)
        self.t.age_sources()
        self.t.fake_build(self.p)

    def rows(self):
        return {s["title"]: s for s in progress.report(self.p)["sections"]}

    def test_sections_words_and_gaps(self):
        r = self.rows()
        self.assertEqual(list(r), ["摘要", "Introduction", "Method", "Results", "Conclusion"])
        self.assertEqual((r["摘要"]["words"], r["Introduction"]["words"]), (16, 40))
        self.assertEqual(r["Method"]["words"], 24)  # 标题、公式、图、代码、引用和注释不算
        self.assertEqual([(g["line"], g["text"]) for g in r["Method"]["gaps"]],
                         [(13, "TODO: 补上消融实验"), (14, "Accuracy is XX\\% on the test set.")])
        self.assertEqual([r[k]["state"] for k in r], ["clean", "clean", "gaps", "empty", "empty"])
        self.assertEqual(len(r["Conclusion"]["gaps"]), 1)

    def test_undefined_citation_is_a_gap(self):
        with mock.patch("prooftex.build.parse_undefined", return_value=[{"kind": "citation", "key": "gone"}]):
            self.p.conn.execute("UPDATE builds SET issues = ?", ('{"undefined": [{"kind": "citation", "key": "gone"}]}',))
            g = self.rows()["Method"]["gaps"]
        self.assertEqual((g[0]["kind"], g[0]["line"]), ("citation", 11))

    def test_final_follows_the_text(self):
        progress.set_final(self.p, "Introduction#1", True)
        self.assertEqual(self.rows()["Introduction"]["state"], "final")
        self.write("sections/intro.tex", INTRO.replace("Introduction", "Background"))
        self.assertEqual(self.rows()["Background"]["state"], "final")  # 只改标题，定稿还在
        self.write("sections/intro.tex", INTRO + "% 只加注释\n")
        self.assertEqual(self.rows()["Introduction"]["state"], "final")
        self.write("sections/intro.tex", INTRO + "One more sentence.\n")
        self.assertEqual(self.rows()["Introduction"]["state"], "changed")
        progress.set_final(self.p, "Introduction#1", True)
        self.assertEqual(progress.report(self.p)["final"], 1)
        progress.set_final(self.p, "Introduction#1", False)
        self.assertEqual(self.rows()["Introduction"]["state"], "clean")
        with self.assertRaises(ProofTeXError):
            progress.set_final(self.p, "没有这一节#1", True)

    def test_comments_belong_to_their_section(self):
        cid = self.p.add_comment_source("main.tex", 11, "说清楚设置")["id"]
        self.p.add_comment_general("整体压缩")
        r = progress.report(self.p)
        self.assertEqual([s["comments"] for s in r["sections"] if s["title"] == "Method"], [[cid]])
        self.assertEqual(r["general"], 1)
        self.p.resolve(cid)
        self.assertEqual(self.rows()["Method"]["comments"], [])

    def test_the_ai_sees_progress(self):
        progress.set_final(self.p, "Introduction#1", True)
        out = progress.text(self.p)
        self.assertIn("Introduction（sections/intro.tex:1）：40 词；已定稿", out)
        self.assertIn("缺：main.tex:13 TODO: 补上消融实验", out)
        self.p.add_comment_general("整体压缩")
        self.assertIn("作者已定稿的章节：Introduction。", handoff.start(self.p, None, "Codex", "prooftex"))

    def test_chapter_heading_without_text(self):
        self.write("main.tex", "\\documentclass{book}\\begin{document}\n\\chapter{Big}\n\\section{Small}\n" + "字" * 30 + "\n\\end{document}\n")
        r = progress.report(self.p)
        self.assertEqual([(s["title"], s["state"]) for s in r["sections"]], [("Big", "heading"), ("Small", "clean")])
        self.assertEqual((r["unit"], r["words"], r["total"]), ("字", 30, 1))


if __name__ == "__main__":
    unittest.main()
