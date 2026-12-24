"""审稿意见：拆分、写回复、导出回复信。例子都是编的。"""
import io
import json
import unittest
import zipfile
from xml.dom import minidom

from prooftex import handoff, letter, prompt, reviews
from prooftex.errors import ProofTeXError
from tests.test_handoff import METHOD, AgentCase

LETTER = """Dear Author,
Thank you for your submission.

Editor's comments:
Please revise the paper.

Reviewer #1: The topic is timely and
the paper is clear.

Major comments:
1. The baseline is weak. Please compare with stronger methods that are widely used, for example:
   1) method A
   2) method B
2. The gain is
2.5 points. Is it significant?

Minor comments
1. Typo in Table 1.

Reviewer 2 (Remarks to the Author):

(1) Only two datasets are used.
(2) What is N in Eq. (1)?
"""


class SplitTest(unittest.TestCase):
    def rows(self, text):
        return [(x["reviewer"], x["no"], x["text"]) for x in reviews.split(text)]

    def test_letter(self):
        self.assertEqual(self.rows(LETTER), [
            ("Editor", "", "Please revise the paper."), ("Reviewer 1", "", "The topic is timely and the paper is clear."),
            ("Reviewer 1", "Major 1", "The baseline is weak. Please compare with stronger methods that are widely used, for example:\n1) method A\n2) method B"),
            ("Reviewer 1", "Major 2", "The gain is\n2.5 points. Is it significant?"), ("Reviewer 1", "Minor 1", "Typo in Table 1."),
            ("Reviewer 2", "1", "Only two datasets are used."), ("Reviewer 2", "2", "What is N in Eq. (1)?")])

    def test_other_layouts(self):
        for text, want in [
            ("审稿人 1 的意见：\n1、数据太少。\n2、图看不清。\n审稿专家二：\n同意发表。", [("审稿人 1", "1", "数据太少。"), ("审稿人 1", "2", "图看不清。"), ("审稿专家 二", "", "同意发表。")]),
            ("Reviewer 1\nComment 1: Why?\nComment 2: How?", [("Reviewer 1", "1", "Why?"), ("Reviewer 1", "2", "How?")]),
            ("Weaknesses:\nW1: slow\nW2: small", [("", "Weaknesses 1", "slow"), ("", "Weaknesses 2", "small")]),
            ("- one\n- two", [("", "1", "one"), ("", "2", "two")]),
            ("First point.\n\nSecond point.", [("", "1", "First point."), ("", "2", "Second point.")]),
            ("Reviewer 2 is right about this.", [("", "", "Reviewer 2 is right about this.")]),
            ("", []),
        ]:
            with self.subTest(text=text):
                self.assertEqual(self.rows(text), want)


class ReviewFlowTest(AgentCase):
    def add(self):
        return reviews.add(self.p, reviews.split(LETTER))

    def line(self, text):
        return next(i for i, x in enumerate(self.src().splitlines(), 1) if text in x)

    def test_import_once(self):
        self.assertEqual(len(self.add()), 7)
        self.assertEqual(self.add(), [])
        self.assertEqual(len(reviews.add(self.p, [{"reviewer": "Reviewer 1", "no": "1", "text": "Typo in Table 1."}], True)), 1)
        self.assertEqual(reviews.latest_round(self.p), 2)
        with self.assertRaises(ProofTeXError):
            reviews.add(self.p, [{"text": " "}])

    def test_ai_answers_reviewer(self):
        ids = self.add()
        cid = ids[5]
        said = handoff.start(self.p, [cid], "Codex", "paper")
        self.assertIn("审稿意见：Reviewer 2，意见 1", said)
        self.assertIn(f"paper respond {cid} --where", said)
        self.t.edit(METHOD, lambda s: s.replace("all three", "both"))
        handoff.reply(self.p, cid, "改成两个", True)
        res = handoff.finish(self.p, "改")
        self.assertEqual(res["no_response"], [cid])  # 忘了写给审稿人的回复时提醒
        n = self.line("across both")
        reviews.respond(self.p, cid, "We agree. It is 5% now.", "agent", "Codex", [f"{METHOD}:{n}"])  # 已存进版本，仍可以补
        self.t.edit(METHOD, lambda s: "% 前面多了一行\n" + s)
        self.p.build()
        d = letter.collect(self.p)
        self.assertEqual(len(d["items"]), 7)
        it = d["items"][5]
        self.assertEqual(it["where"][0]["text"], "The improvement is consistent across both synthetic datasets.")
        self.assertTrue(it["where"][0]["section"].startswith("Method"))
        self.assertIs(d["words"], letter.EN)
        self.t.edit(METHOD, lambda s: s.replace("consistent across both", "seen on both"))  # 之后又改过：引用现在的文字
        self.assertIn("seen on both", letter.collect(self.p)["items"][5]["where"][0]["text"])

    def test_author_edit_is_kept(self):
        cid = self.add()[0]
        reviews.respond(self.p, cid, "draft", where=[f"{METHOD}:{self.line('Our method')}"])
        reviews.respond(self.p, cid, "mine", "author")
        self.assertEqual(self.p.get_comment(cid)["review"]["where"][0]["file"], METHOD)
        with self.assertRaises(ProofTeXError) as e:
            reviews.respond(self.p, cid, "again")
        self.assertEqual((e.exception.code, e.exception.details["response"]), ("author_edited", "mine"))
        self.assertIn("mine", prompt.comments_text(self.p, "paper"))
        reviews.respond(self.p, cid, "again", replace=True)
        self.assertEqual(self.p.get_comment(cid)["review"]["response"], "again")

    def test_rejects(self):
        cid, own = self.add()[0], self.p.add_comment_general("自己的批注")["id"]
        for args in [(own, "x", None), (cid, " ", None), (cid, "x", ["../out.tex:1"]), (cid, "x", [METHOD]), (cid, "x", [f"{METHOD}:9999"])]:
            with self.subTest(args=args), self.assertRaises(ProofTeXError):
                reviews.respond(self.p, args[0], args[1], where=args[2])

    def test_place_keeps_text(self):
        """给审稿意见标上位置：内容不变，编号不变，可以重新标。"""
        cid = self.add()[5]
        a = self.p.add_comment_source(METHOD, self.line("Our method"), "找位置")
        b = self.p.latest_build()
        hit = self.p._synctex(b).forward(METHOD, a["anchor"]["line_start"])[0]
        for _ in range(2):
            self.p.add_comment_pdf(hit["page"], hit["rects"], "", "", cid=cid)
        c = self.p.get_comment(cid)
        self.assertEqual((c["body"], c["anchor"]["file"]), ("Only two datasets are used.", METHOD))

    def test_formats(self):
        ids = self.add()
        reviews.respond(self.p, ids[0], "Thanks & 5% of $x_1 < 2$.\n\nSecond <paragraph> a_b\x0b.")
        data, name = letter.make(self.p, "docx")
        self.assertTrue(name.endswith(".docx"))
        z = zipfile.ZipFile(io.BytesIO(data))
        for f in z.namelist():
            minidom.parseString(z.read(f))
        self.assertIn("Second &lt;paragraph&gt;", z.read("word/document.xml").decode())
        tex = letter.make(self.p, "tex")[0].decode()
        self.assertIn(r"Thanks \& 5\% of $x_1 < 2$.", tex)
        self.assertIn(r"a\_b", tex)
        with self.assertRaises(ProofTeXError):
            letter.make(self.p, "pdf")

    def test_plain(self):
        refs, cites = {"tab:a": "3", "eq:l": "1"}, {"doe": "Doe et al., 2020", "roe": "4"}
        for src, want in [
            ("See Table~\\ref{tab:a} and \\eqref{eq:l}.", "See Table 3 and (1)."), ("as in~\\citep[p.~2]{doe}, 5\\% % 注释\nmore", "as in (Doe et al., 2020), 5% more"),
            ("x~\\cite{roe}", "x [4]"), ("\\textbf{A \\emph{b}} $\\alpha_{i}$ c", "A b $\\alpha_{i}$ c"),
            ("\\begin{table}[t]\\caption{Acc \\textbf{x}}\\label{tab:a} 1 & 2\\end{table}", "[Table 3: Acc x]"),
            ("one\ntwo\n\nthree", "one two\n\nthree"), ("\\begin{itemize}\n\\item a\n\\item b\n\\end{itemize}", "- a\n- b"),
        ]:
            with self.subTest(src=src):
                self.assertEqual(letter.plain(src, refs, cites), want)


if __name__ == "__main__":
    unittest.main()
