"""修改分类：批量保留“措辞”时不能带上改了数字、引用、公式的地方。"""
import unittest

from prooftex import kinds, vcs


def of(old, new, inside=False):
    return kinds.classify(old, new, inside)


class ClassifyTest(unittest.TestCase):
    def test_kinds(self):
        for old, new, want in [
            ("accuracy of 74.9\\% on A", "accuracy of 79.9\\% on A", ["number"]),
            ("a loss of $-0.3$", "a loss of $0.3$", ["number"]),
            ("on three datasets", "on two datasets", ["number"]),
            ("we use 1,000 runs", "we use 10{,}00 runs", ["number"]),
            ("on A and B", "on both A and B", ["words"]),
            ("between 5 and 7", "between 7 and 5", ["number"]),
            ("see~\\cite{doe2020}", "see~\\cite{doe2020,roe2021}", ["cite"]),
            ("see Table~\\ref{tab:a}", "see Table~\\ref{tab:b}", ["cite"]),
            ("where $x_1$ is", "where $x_2$ is", ["math"]),
            ("where $p<0.05$", "where $p<0.01$", ["number"]),
            ("\\begin{align} a &= b \\end{align}", "\\begin{align} a &= c \\end{align}", ["math"]),
            ("We show that it works.", "We find that it works.", ["words"]),
            ("We show, that it works.", "We show that it works", ["form"]),
            ("a \\textbf{big} gain % 注", "a big gain", ["form"]),
            ("我们提出方法，效果好。", "我们提出方法；效果好。", ["form"]),
            ("我们提出方法。", "我们给出方法。", ["words"]),
            ("\\includegraphics[width=0.4\\linewidth]{a1}", "\\includegraphics[width=0.5\\linewidth]{a1}", ["form"]),
            ("using ResNet50", "using ResNet101", ["words"]),
            ("line \\\\[2pt] next", "line \\\\[4pt] next", ["form"]),
            ("the \\ours{} model", "the \\base{} model", ["words"]),
        ]:
            with self.subTest(old=old):
                self.assertEqual(of(old, new)["kinds"], want)

    def test_facts_and_floats(self):
        got = of("A & 71.2 & 68.4", "A & 71.2 & 69.0", True)
        self.assertEqual(got, {"kinds": ["number", "float"], "facts": [{"kind": "number", "old": "68.4", "new": "69.0"}]})
        self.assertEqual(of("x 1,234 y", "x 1{,}234 y")["facts"], [])
        self.assertEqual(of("across all three datasets", "across both datasets")["facts"], [{"kind": "number", "old": "three", "new": "both"}])

    def test_math_facts(self):
        """公式改了写整个公式，不写拆散的数字；只改了公式里的数值时仍写数值。"""
        self.assertEqual(of("for 50 epochs at $10^{-3}$ each", "for 80 epochs at $3 \\times 10^{-4}$ each")["facts"],
                         [{"kind": "number", "old": "50", "new": "80"}, {"kind": "math", "old": "10^{-3}", "new": "3 \\times 10^{-4}"}])
        self.assertEqual(of("\\begin{equation} a + \\lambda b \\end{equation}", "\\begin{equation} a + \\frac{\\lambda}{2} b \\end{equation}"), {"kinds": ["number", "math"], "facts": []})
        self.assertEqual(of("where $p<0.05$", "where $p<0.01$")["facts"], [{"kind": "number", "old": "0.05", "new": "0.01"}])

    def test_sections_and_context(self):
        """改动只落在公式或数字的一部分上时，也按完整的那一段判断；章节跟着 \\input 走。"""
        main = "\\begin{document}\nIntro text.\n\\input{s/a}\nTail text.\n\\end{document}\n"
        old = "\\section{Alpha}\nThe value $x + 74.9$ holds.\n\n\\begin{table}\nA & 1.0 \\\\\nB & 2.0 \\\\\n\\end{table}\n"
        new = old.replace("74.9", "79.9").replace("B & 2.0", "B & 3.0")
        hs = vcs._hunks("s/a.tex", old, new, 0) + vcs._hunks("main.tex", main.replace("Tail", "Old tail").replace("Intro text", "Text"), main, 9)
        kinds.annotate("main.tex", {"main.tex": main.encode(), "s/a.tex": new.encode()}, hs)
        self.assertEqual([(h["file"], h["section"], h["kinds"]) for h in hs], [
            ("s/a.tex", "Alpha", ["number"]), ("s/a.tex", "Alpha", ["number", "float"]),
            ("main.tex", "", ["words"]), ("main.tex", "Alpha", ["words"])])
        self.assertEqual(hs[0]["facts"], [{"kind": "number", "old": "74.9", "new": "79.9"}])


if __name__ == "__main__":
    unittest.main()
