"""SyncTeX 解析结果与 TeX Live 2026 官方 synctex 工具的实测值比对。"""
import shutil
import subprocess
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from prooftex.pdfinfo import page_sizes
from prooftex.service import _block_places, find_objects
from prooftex.synctex import SyncTeX, pieces
from tests.helpers import FIXTURE


class SyncTeXTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.st = SyncTeX.load(FIXTURE / "build" / "main.synctex.gz")
        cls.st.map_inputs(FIXTURE, exclude_dirs=("build",))

    def test_inputs_mapped_from_windows_paths(self):
        self.assertEqual(sorted(set(self.st.rel.values())),
                         ["main.tex", "sections/intro.tex", "sections/method.tex"])

    def test_forward_baselines_match_official_tool(self):
        for rel, line, base in [("sections/intro.tex", 8, 441.63),
                                ("sections/method.tex", 12, 629.56),
                                ("sections/method.tex", 15, 647.17)]:
            hits = self.st.forward(rel, line)
            self.assertEqual(hits[0]["page"], 1)
            self.assertAlmostEqual(hits[0]["rects"][0][3], base, places=1)
            self.assertAlmostEqual(hits[0]["rects"][0][0], 125.8, places=1)

    def test_box_only_pages_are_dropped(self):
        """列表跨页时另一页上只有整栏大小的盒子：有精确到行的页就不要它。"""
        from unittest import mock
        rel, line = "sections/intro.tex", 8
        want = self.st.forward(rel, line)
        tag, box = next((k[0], v[0][2]) for k, v in self.st._boxes.items() if self.st.rel.get(k[0]) == rel)
        boxes = {**self.st._boxes, (tag, line): [*self.st._boxes.get((tag, line), []), (2, 0, box)]}
        with mock.patch.object(self.st, "_boxes", boxes):
            self.assertEqual(self.st.forward(rel, line), want)

    def test_inputs_are_found_by_their_longest_real_tail(self):
        """先看开头一段在不在稿件目录里，只是为了少问磁盘：结果和逐个去问一样。"""
        tmp = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, tmp, True)
        root = tmp / "paper"
        for rel in ("main.tex", "sections/intro.tex", "sections/sections/deep.tex", "图表/表 1.tex", "build/main.tex", "build/x.aux", "style.sty"):
            f = root / rel
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text("x", encoding="utf-8")
        (tmp / "shared").mkdir()
        (tmp / "shared" / "macros.tex").write_text("x", encoding="utf-8")
        raw = ["C:/texlive/2026/texmf-dist/tex/latex/base/article.cls", "/usr/share/texmf/tex/latex/base/size10.clo", "D:\\work\\paper\\main.tex", "./main.tex",
               "/other/machine/sections/intro.tex", "/a/sections/sections/deep.tex", "/a/图表/表 1.tex", "/a/build/main.tex", "/a/build/x.aux", "/tex/style.sty",
               "/a/paper/../shared/macros.tex", "../paper/main.tex", "/a/sections/../main.tex", "/a/sections/none.tex", "sections", ""]
        st = SyncTeX(dict(enumerate(raw)), {})

        def slowly():
            got = {}
            for tag, path in st.inputs.items():
                parts = [p for p in path.replace("\\", "/").split("/") if p not in ("", ".")]
                for i in range(len(parts)):
                    cand = "/".join(parts[i:])
                    full = (root / cand).resolve()
                    if ":" not in cand and full.is_file() and full.is_relative_to(root):
                        rel = full.relative_to(root).as_posix()
                        if not rel.startswith("build/") and not rel.endswith(".aux"):
                            got[tag] = rel
                        break
            return got

        self.assertEqual(st.map_inputs(root, ("build",)), slowly())
        self.assertEqual({raw[t]: r for t, r in st.rel.items()}, {
            "D:\\work\\paper\\main.tex": "main.tex", "./main.tex": "main.tex", "/other/machine/sections/intro.tex": "sections/intro.tex",
            "/a/sections/sections/deep.tex": "sections/sections/deep.tex", "/a/图表/表 1.tex": "图表/表 1.tex", "/tex/style.sty": "style.sty",
            "../paper/main.tex": "main.tex", "/a/sections/../main.tex": "main.tex"})

    def test_reverse(self):
        cases = [(644, "sections/method.tex", 15), (627, "sections/method.tex", 12),
                 (439, "sections/intro.tex", 8), (667, "sections/method.tex", 16)]
        for y, rel, line in cases:
            top = self.st.reverse(1, 200, y)[0]
            self.assertEqual((top["file"], top["line"]), (rel, line), y)

    def test_reverse_on_figure_hits_includegraphics(self):
        top = self.st.reverse(2, 300, 290)[0]
        self.assertEqual((top["file"], top["line"]), ("sections/method.tex", 35))

    def test_generated_files_not_candidates(self):
        for y in range(100, 780, 20):
            for c in self.st.reverse(1, 300, y):
                self.assertFalse(c["file"].startswith("build/"), c)

    def test_page_sizes(self):
        self.assertEqual(page_sizes(FIXTURE / "build" / "main.pdf"), [(612.0, 792.0), (612.0, 792.0)])


class FormulaBoxTest(unittest.TestCase):
    def test_pieces(self):
        self.assertEqual(pieces([[171, 292, 202, 310], [288, 295, 301, 305]]), [[171, 292, 301, 310]])  # 公式和编号
        self.assertEqual(pieces([[72, 600, 300, 612], [72, 620, 300, 632], [320, 72, 540, 84]]), [[72, 600, 300, 632], [320, 72, 540, 84]])  # 跨栏
        self.assertEqual(pieces([[171, 292, 202, 310], [180, 300, 180, 300], [288, 295, 301, 305]]), [[171, 292, 301, 310]])  # 公式里的 \label 是一个点

    @unittest.skipUnless(shutil.which("pdflatex"), "需要 TeX")
    def test_page_break_next_to_formula(self):
        """换页时正好读到公式：页眉、页脚和整页外框不能算进公式里。"""
        eqs = ["\\begin{align}\na_{%d} &= b, \\\\\nd &= e, \\\\\ng &= h.\n\\end{align}", "\\begin{equation}\nx_{%d} = \\frac{a}{b}\n\\end{equation}", "\\[ y_{%d} = z \\]", "$$ u_{%d} = v $$", "\\[\nw_{%d} = 1\n\\]"]
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)

        def boxes(job):
            layout, shift = job
            d = tmp / f"{layout}{shift}"
            d.mkdir()
            src = ["\\documentclass[%s]{article}\\usepackage{amsmath,fancyhdr}\\pagestyle{fancy}\\lhead{Head}\\rhead{\\thepage}\\cfoot{Synthetic footer}\\allowdisplaybreaks" % layout,
                   "\\begin{document}", "\\noindent\\rule{1pt}{%dpt}\n" % shift]
            for i in range(45):
                src += ["Synthetic filler words number %d go here and continue for a few lines so that\nthe paragraph takes some room on the page before the display is shown" % i, eqs[i % 5] % i, "where the text continues after it.\n"]
            text = "\n".join(src + ["\\end{document}"])
            (d / "m.tex").write_text(text, encoding="utf-8")
            subprocess.run(["pdflatex", "-synctex=1", "-interaction=batchmode", "m.tex"], cwd=d, stdout=subprocess.DEVNULL, timeout=60)
            st = SyncTeX.load(d / "m.synctex.gz")
            st.map_inputs(d)
            return [(job, a, env, [b for h in st.forward("m.tex", a, z, block=True) for b in pieces(h["rects"])]) for _, env, a, z in find_objects(text)]

        with ThreadPoolExecutor(4) as pool:
            for got in pool.map(boxes, [("twocolumn", 0), ("twocolumn", 135), ("11pt", 0), ("11pt", 72)]):
                self.assertEqual(len(got), 45)
                for at in got:
                    self.assertTrue(at[3], at)
                    self.assertTrue(at[2] == "align" or len(at[3]) == 1, at)
                    self.assertTrue(all(4 <= b[3] - b[1] <= 75 and b[1] > 60 for b in at[3]), at)


    @unittest.skipUnless(shutil.which("pdflatex") and shutil.which("lualatex"), "需要 TeX")
    def test_twocolumn_page_with_spanning_title(self):
        """双栏稿首页有跨栏的标题、中间有跨栏的宽图：换页时读到的公式不能占满整页，也不能多出别处的碎块。"""
        eqs = ["\\begin{align}\na_{%d} &= b, \\\\\nd &= e.\n\\end{align}", "\\begin{equation}\nx_{%d} = \\frac{a}{b}\n\\end{equation}", "\\[ y_{%d} = z \\]"]
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)

        def boxes(job):
            engine, shift = job
            d = tmp / f"{engine}{shift}"
            d.mkdir()
            src = ["\\documentclass[twocolumn]{article}\\usepackage{amsmath}\\title{Synthetic}\\author{Nobody}", "\\begin{document}", "\\maketitle", "\\noindent\\rule{1pt}{%dpt}\n" % shift]
            for i in range(40):
                src += ["Synthetic filler words number %d go here and continue for a few lines so that\nthe paragraph takes some room on the page before the display is shown" % i, eqs[i % 3] % i, "where the text continues after it.\n"]
                if i % 9 == 4:
                    src += ["\\begin{figure*}[t]\\centering\n\\rule{300pt}{90pt}\n\\caption{Wide.}\n\\end{figure*}\n"]
            text = "\n".join(src + ["\\end{document}"])
            (d / "m.tex").write_text(text, encoding="utf-8")
            subprocess.run([engine, "-synctex=1", "-interaction=batchmode", "m.tex"], cwd=d, stdout=subprocess.DEVNULL, timeout=120)
            st = SyncTeX.load(d / "m.synctex.gz")
            st.map_inputs(d)
            return [(job, a, env, [b for h in st.forward("m.tex", a, z, block=True) for b in pieces(h["rects"])]) for kind, env, a, z in find_objects(text) if kind == "equation"]

        with ThreadPoolExecutor(4) as pool:
            for got in pool.map(boxes, [(e, s) for e in ("pdflatex", "lualatex") for s in (0, 60, 120)]):
                self.assertEqual(len(got), 40)
                for at in got:
                    self.assertTrue(at[3] and (at[2] == "align" or len(at[3]) == 1), at)
                    self.assertTrue(all(b[2] - b[0] < 240 and b[3] - b[1] < 60 for b in at[3]), at)


class HeadingTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("pdflatex") and shutil.which("xelatex"), "需要 TeX")
    def test_headings_are_where_they_are_printed(self):
        """标题前面没有空行、上一个文件末尾没有换行、正好换栏换页时，前一段的各行也记在标题那一行上，不能当成标题。实际位置由 TeX 自己写出来。"""
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        words = "Synthetic filler words go on for a while so that the paragraph takes some lines "

        def run(job):
            engine, layout, shift = job
            d = tmp / f"{engine}{layout}{shift}"
            d.mkdir()
            head = lambda i: f"\\{'sub' * (i % 2)}section{{Synthetic part {i}\\at{{{i}}}}}"
            src = [f"\\documentclass[{layout}]{{article}}\\pdfpagewidth=\\paperwidth\\pdfpageheight=\\paperheight\\newwrite\\log\\immediate\\openout\\log=at.txt",
                   "\\DeclareRobustCommand\\at[1]{\\pdfsavepos\\write\\log{#1 \\the\\value{page} \\the\\pdflastxpos\\space\\the\\pdflastypos}}",
                   "\\begin{document}", f"\\noindent\\rule{{1pt}}{{{shift}pt}}\n"]
            for i in range(24):
                n = 3 + i * 7 % 11
                if i % 3 == 2:  # 前一段在另一个文件里，末尾没有换行
                    (d / f"p{i}.tex").write_text(words * n + "and end.", encoding="utf-8")
                    src += [f"\\input{{p{i}}}", head(i)]
                else:
                    src += [words * n + "and end." + "\n" * (i % 3), head(i)]
            text = "\n".join([*src, words, "\\end{document}"])
            (d / "m.tex").write_text(text, encoding="utf-8")
            for _ in range(2):
                subprocess.run([engine, "-synctex=1", "-interaction=batchmode", "m.tex"], cwd=d, stdout=subprocess.DEVNULL, timeout=120)
            st = SyncTeX.load(d / "m.synctex.gz")
            st.map_inputs(d)
            high = page_sizes(d / "m.pdf")[0][1]
            real = {int(i): (int(p), int(x) / 65781.76, high - int(y) / 65781.76) for i, p, x, y in map(str.split, (d / "at.txt").read_text().splitlines())}
            lines = text.split("\n")
            return job, [(i, st.heading("m.tex", next(k for k, s in enumerate(lines, 1) if f"\\at{{{i}}}" in s)), real[i]) for i in range(24)]

        with ThreadPoolExecutor(4) as pool:
            for job, got in pool.map(run, [(e, layout, s) for e in ("pdflatex", "xelatex") for layout, s in (("twocolumn", 0), ("twocolumn", 95), ("11pt", 30))]):
                for i, at, (page, x, base) in got:
                    self.assertEqual(at and at[0], page, (job, i, at, page))
                    self.assertTrue(0 <= x - at[1] < 170 and 4 < base - at[2] < 22, (job, i, at, x, base))


if __name__ == "__main__":
    unittest.main()


SHOT = "\\includegraphics[width=\\linewidth]{pic}"
CELLS = "\\begin{tabular}{ll}\nT@A & 1.0 \\\\\nT@B & 2.0 \\\\\n\\end{tabular}"
FLOATS = [  # @ 换成序号，^ 是标题
    "\\begin{figure}[t]\n" + SHOT + "\n^\n\\end{figure}",
    "\\begin{table}[htbp]\n^\n\\resizebox{0.5\\linewidth}{!}{%\n" + CELLS + "}\n\\end{table}",
    "\\begin{table*}[t]\n^\n" + CELLS + "\n\\end{table*}",
    "\\begin{figure*}[t]\n\\begin{minipage}{0.4\\linewidth}\n" + SHOT + "\n\\end{minipage}\\hfill\n\\begin{minipage}{0.4\\linewidth}\n" + SHOT + "\n\\end{minipage}\n^\n\\end{figure*}",
]


class FloatBoxTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("pdflatex") and shutil.which("lualatex"), "需要 TeX")
    def test_boxes(self):
        """图和表的外框：缩小过的图不会伸出页面，框之间不重叠，各引擎一致。"""
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)

        def run(d, engine, name, text):
            (d / f"{name}.tex").write_text(text, encoding="utf-8")
            subprocess.run([engine, "-synctex=1", "-interaction=batchmode", f"{name}.tex"], cwd=d, stdout=subprocess.DEVNULL, timeout=120)

        def boxes(job):
            engine, layout, shift = job
            d = tmp / f"{engine}{layout}{shift}"
            d.mkdir()
            run(d, "pdflatex", "pic", "\\documentclass{article}\\usepackage[paperwidth=900pt,paperheight=500pt,margin=5pt]{geometry}\\pagestyle{empty}\\begin{document}x\\vfill y\\end{document}")
            src = ["\\documentclass[%s]{article}\\usepackage{graphicx,fancyhdr}\\pagestyle{fancy}\\lhead{Head}" % layout, "\\begin{document}", "\\noindent\\rule{1pt}{%dpt}\n" % shift]
            for i in range(12):
                src += ["Synthetic filler words go on for some lines so that the page fills up slowly and " * 6 + "end.\n",
                        FLOATS[i % 4].replace("^", "\\caption{Synthetic @}").replace("@", str(i)) + "\n"]
            text = "\n".join(src + ["\\end{document}"])
            run(d, engine, "m", text)
            st = SyncTeX.load(d / "m.synctex.gz")
            st.map_inputs(d)
            return job, [(env, a, _block_places(st, "m.tex", a, z, env)) for kind, env, a, z in find_objects(text)]

        jobs = [(e, layout, shift) for e in ("pdflatex", "lualatex") for layout, shift in (("twocolumn", 0), ("11pt", 40))]
        with ThreadPoolExecutor(4) as pool:
            got = dict(pool.map(boxes, jobs))
        for job, found in got.items():
            self.assertEqual(len(found), 12)
            seen = []
            for env, line, hits in found:
                at = (job, env, line, hits)
                self.assertEqual([len(h["rects"]) for h in hits], [1], at)
                x0, y0, x1, y1 = hits[0]["rects"][0]
                self.assertTrue(100 < y0 < y1 < 720 and y1 - y0 < 330, at)
                for page, q in seen:
                    self.assertFalse(page == hits[0]["page"] and min(x1, q[2]) - max(x0, q[0]) > 1 and min(y1, q[3]) - max(y0, q[1]) > 1, (at, q))
                seen.append((hits[0]["page"], (x0, y0, x1, y1)))
        for a, b in ((jobs[0], jobs[2]), (jobs[1], jobs[3])):
            for (_, line, p), (_, _, q) in zip(got[a], got[b]):
                self.assertEqual(p[0]["page"], q[0]["page"], line)
                self.assertTrue(all(abs(x - y) < 3 for x, y in zip(p[0]["rects"][0], q[0]["rects"][0])), (line, p, q))
