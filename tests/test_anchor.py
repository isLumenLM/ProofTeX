import unittest

from prooftex import anchor as anc

DOC = """\\section{A}
Alpha sentence here.
% Repeated sentence.
Repeated sentence.
Middle text.
Repeated sentence.
See Table~\\ref{tab:x} for numbers.
"""


def at(doc, text, nth=0):
    k = -1
    for _ in range(nth + 1):
        k = doc.find(text, k + 1)
    return k, k + len(text)


class FindSelectionTest(unittest.TestCase):
    def test_exact_prefers_synctex_line_and_skips_comments(self):
        loc = anc.find_selection(DOC, "Repeated sentence.", [6], window=0)
        self.assertEqual((loc.status, loc.line_start), ("ok", 6))
        loc = anc.find_selection(DOC, "Repeated sentence.", [3], window=1)
        self.assertEqual(loc.line_start, 4)  # 第 3 行是注释，不能当正文

    def test_ambiguous_equal_distance(self):
        loc = anc.find_selection(DOC, "Repeated sentence.", [5], window=1)
        self.assertEqual(loc.status, "needs_confirm")
        self.assertEqual(len(loc.candidates), 2)

    def test_fuzzy_macro_text(self):
        loc = anc.find_selection(DOC, "See Table 1 for numbers.", [7])
        self.assertEqual((loc.status, loc.line_start), ("ok", 7))
        self.assertLess(loc.confidence, 1.0)

    def test_text_layer_missing_spaces(self):
        loc = anc.find_selection(DOC, "Alphasentence here.", [2], window=0)
        self.assertEqual((loc.status, loc.reason, loc.line_start), ("ok", "exact_ignoring_spaces", 2))

    def test_not_found(self):
        loc = anc.find_selection(DOC, "Completely different words", [2], window=0)
        self.assertEqual(loc.status, "needs_confirm")

    def pick(self, content, selected, line=1):
        loc = anc.find_selection(content, selected, [line])
        self.assertEqual(loc.status, "ok", (selected, loc))
        return content[loc.char_start:loc.char_end]

    def test_formula_or_reference_at_the_edge_is_included(self):
        doc = ("Then the estimator satisfies the bound with probability at least $1-\\delta$. Results for all runs are in Table~\\ref{tab:x}. "
               "$\\lambda > 0$ controls the strength of the penalty, and it recovers the result of \\cite{doe} for large $n$.\n")
        cut = doc.strip().split(". ")
        self.assertEqual(self.pick(doc, "Then the estimator satisfies the bound with probability at least 1 − δ."), cut[0] + ".")
        self.assertEqual(self.pick(doc, "Results for all runs are in Table I."), cut[1] + ".")
        self.assertEqual(self.pick(doc, "λ > 0 controls the strength of the penalty, and it recovers the result of [1] for large n."), cut[2])
        self.assertEqual(self.pick(doc, "satisfies the bound with probability at least 1 − δ"), "satisfies the bound with probability at least $1-\\delta$")
        self.assertEqual(self.pick(doc, "controls the strength of the penalty"), "controls the strength of the penalty")

    def test_braces_stay_paired(self):
        doc = "Before that. \\textbf{Speed:} the item runs in linear time. It \\emph{also has more}. \\emph{One two} three.\n"
        self.assertEqual(self.pick(doc, "Speed: the item runs in linear time."), "\\textbf{Speed:} the item runs in linear time.")
        self.assertEqual(self.pick(doc, "Speed:} the item"), "\\textbf{Speed:} the item")
        self.assertEqual(self.pick(doc, "two three."), "two} three.")  # 中间隔着别的字：不多取

    def test_line_number_starts_at_the_words(self):
        doc = "\\begin{proof}\nThe proof of this follows from the inequality above.\n\\end{proof}\n"
        loc = anc.find_selection(doc, "Proof. The proof of this follows from the inequality", [2])
        self.assertEqual((loc.line_start, doc[loc.char_start:loc.char_end]), (2, "The proof of this follows from the inequality"))

    def test_short_selection_full_of_symbols(self):
        doc = "The input $x_i \\in \\mathbb{R}^d$ of the model is drawn at random. The output $y_i \\in \\mathbb{R}$ of the model is fixed.\n"
        self.assertEqual(self.pick(doc, "xi ∈ Rd of the model is"), "$x_i \\in \\mathbb{R}^d$ of the model is")
        self.assertEqual(self.pick(doc, "i ∈ Rd of the model"), "$x_i \\in \\mathbb{R}^d$ of the model")
        self.assertEqual(anc.find_selection(doc, "of a very", [1]).status, "needs_confirm")

    def test_footnote_inside_a_sentence(self):
        doc = "First one here. Second, this shows that wider layers help\\footnote{The note explains why this is so. A second one {follows} in it.} in practice. Third.\n"
        self.assertEqual(self.pick(doc, "Second, this shows that wider layers help1 in practice."), doc[doc.index("Second,"):doc.index(" Third")])
        self.assertEqual(self.pick(doc, "The note explains why this is so."), "The note explains why this is so.")

    def test_parallel_sentences_are_told_apart(self):
        """同一段里几句话只差一个字：不能一律记到第一句上。"""
        for names in (["one", "two", "three"], ["1", "2", "3"], ["A", "B", "C"]):
            for sep in (" ", "\n"):
                said = ["When $\\alpha = 1$ holds in setting %s, the bound $\\frac{a}{b}$ is tight up to constants." % n for n in names]
                for k, n in enumerate(names):
                    got = self.pick(sep.join(said) + "\n", "When α = 1 holds in setting %s, the bound ab is tight up to constants." % n, k + 1 if sep == "\n" else 1)
                    self.assertEqual(got, said[k])

    def test_sentences_differing_only_in_formulas_are_not_guessed(self):
        doc = "The value of $\\alpha$ is the same as that of the baseline. The value of $\\beta$ is the same as that of the baseline.\n"
        self.assertIn("beta", self.pick(doc, "The value of β is the same as that of the baseline."))
        self.assertIn("alpha", self.pick(doc, "The value of 𝛼 is the same as that of the baseline."))
        loc = anc.find_selection(doc, "The value of γ is the same as that of the baseline.", [1])
        self.assertEqual((loc.status, loc.reason, len(loc.candidates)), ("needs_confirm", "ambiguous_selection", 2))


class AroundFormulaTest(unittest.TestCase):
    SRC = "Intro. The loss is defined as\n\\begin{equation}\n L = x\n\\end{equation}\nwhere $x$ is the given value. More.\n"

    def test_sentence_with_display_formula(self):
        from prooftex.anchor import find_selection
        a = find_selection(self.SRC, "The loss is defined as 〔公式〕 where x is the given value.", [1, 3, 5])
        self.assertEqual((a.status, a.line_start, a.line_end), ("ok", 1, 5))
        self.assertTrue(self.SRC[a.char_start:a.char_end].endswith("given value."))
        b = find_selection(self.SRC, "The loss is defined as 〔公式〕", [1, 3])
        self.assertEqual((b.status, b.line_end), ("ok", 4))
        self.assertTrue(self.SRC[b.char_start:b.char_end].endswith("\\end{equation}"))


class MigrateTest(unittest.TestCase):
    def test_line_endings_changed(self):
        block = "\\begin{equation}\r\n x\r\n\\end{equation}"
        old = f"One.\r\n{block}\r\nwhere $x$ is it.\r\n"
        cs = old.index(block)
        new = old.replace("\r\n", "\n").replace("is it", "is the input")
        a = anc.migrate(old, new, cs, cs + len(block), block)
        self.assertEqual((a.status, a.line_start, a.line_end, new[a.char_start:a.char_end]), ("ok", 2, 4, block.replace("\r\n", "\n")))
        b = anc.migrate(new, old, a.char_start, a.char_end, new[a.char_start:a.char_end])
        self.assertEqual((b.status, old[b.char_start:b.char_end]), ("ok", block))

    def test_shift_after_insertion(self):
        cs, ce = at(DOC, "Middle text.")
        new = DOC.replace("\\section{A}\n", "\\section{A}\n" + "inserted\n" * 40)
        loc = anc.migrate(DOC, new, cs, ce, "Middle text.")
        self.assertEqual((loc.status, loc.reason, loc.line_start), ("ok", "shifted", 45))
        self.assertEqual(new[loc.char_start:loc.char_end], "Middle text.")

    def test_edit_on_same_line_keeps_anchor(self):
        cs, ce = at(DOC, "Alpha sentence")
        new = DOC.replace("Alpha sentence here.", "Alpha sentence here, now longer.")
        loc = anc.migrate(DOC, new, cs, ce, "Alpha sentence")
        self.assertEqual((loc.status, loc.reason), ("ok", "edited_nearby"))
        self.assertEqual(new[loc.char_start:loc.char_end], "Alpha sentence")

    def test_deleted_target_does_not_jump_to_duplicate_in_same_file(self):
        cs, ce = at(DOC, "Repeated sentence.", nth=2)  # 第 6 行那一句
        lines = DOC.splitlines(keepends=True)
        del lines[5]
        new = "".join(lines)
        loc = anc.migrate(DOC, new, cs, ce, "Repeated sentence.")
        self.assertEqual(loc.status, "needs_confirm")
        self.assertIsNone(loc.char_start)
        kinds = {c["kind"] for c in loc.candidates}
        self.assertIn("same_text_elsewhere", kinds)

    def test_text_inserted_inside_keeps_anchor(self):
        old = "See Table 1, the gap is small~\\cite{a}.\nNext.\n"
        new = "New line.\nSee Table 1, the gap is small~\\cite{a} \\textbf{[TODO]}.\nNext.\n"
        src = old.splitlines()[0]
        loc = anc.migrate(old, new, 0, len(src), src)
        self.assertEqual((loc.status, loc.reason, loc.line_start), ("ok", "inserted_within", 2))
        self.assertEqual(new[loc.char_start:loc.char_end], new.splitlines()[1])

    def test_rewritten_sentence_needs_confirm_with_similar_candidate(self):
        cs, ce = at(DOC, "Alpha sentence here.")
        new = DOC.replace("Alpha sentence here.", "Alpha phrases are here.")
        loc = anc.migrate(DOC, new, cs, ce, "Alpha sentence here.")
        self.assertEqual(loc.status, "needs_confirm")
        self.assertEqual(loc.candidates[0]["kind"], "similar_in_hunk")


if __name__ == "__main__":
    unittest.main()
