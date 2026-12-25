import datetime
import io
import shutil
import unittest
from contextlib import redirect_stdout

from prooftex import cli, importer, papers, remote
from prooftex.errors import ProofTeXError
from prooftex.service import Project
from tests.helpers import TempProject


class PapersTest(unittest.TestCase):
    def setUp(self):
        self.t = TempProject().__enter__()
        self.addCleanup(self.t.__exit__, None, None, None)
        self.other = self.t.tmp / "other"
        shutil.copytree(self.t.root, self.other)
        importer.open_project(self.t.root)
        importer.open_project(self.other)

    def project(self, root):
        p = Project(root)
        self.addCleanup(p.conn.close)
        return p

    def test_counts_and_progress(self):
        p = self.project(self.t.root)
        self.t.fake_build(p)
        ids = [p.add_comment_general(x)["id"] for x in ("一", "二", "三", "四")]
        p.reply(ids[1], "为什么？", "agent", "AI")
        p.agent_result(ids[2], "改好了", True, "AI")
        p.resolve(ids[3])
        new, old = papers.overview()
        self.assertEqual((new["path"], old["path"]), (str(self.other), str(self.t.root)))
        self.assertEqual((old["todo"], old["answered"], old["review"]), (1, 1, 1))
        self.assertGreater(old["progress"]["total"], 0)
        self.assertTrue(old["title"])
        self.assertIsNone(new["progress"])
        self.assertNotIn("progress", papers.overview(full=False)[0])
        self.assertIn(f'--project "{self.t.root.as_posix()}"', papers.text())

    def test_progress_follows_final_marks(self):
        from prooftex import progress
        p = self.project(self.t.root)
        self.t.fake_build(p)
        before = papers.overview()[1]["progress"]["final"]
        progress.set_final(p, progress.report(p)["sections"][-1]["id"], True)
        self.assertEqual(papers.overview()[1]["progress"]["final"], before + 1)

    def test_deadline(self):
        day = (datetime.date.today() + datetime.timedelta(days=3)).isoformat()
        papers.set_deadline(str(self.other), day)
        self.assertEqual(papers.overview(full=False)[0]["deadline"], day)
        self.assertIn("还有 3 天", papers.text())
        papers.set_deadline(str(self.other), "")
        self.assertIsNone(papers.overview(full=False)[0]["deadline"])
        with self.assertRaises(ProofTeXError):
            papers.set_deadline(str(self.other), "下周")
        with self.assertRaises(ProofTeXError):
            papers.set_deadline(str(self.t.tmp), day)

    def test_missing_folder_stays_listed(self):
        self.other.rename(self.t.tmp / "moved")
        importer.open_project(self.t.root)  # 重新写入列表时也不丢
        self.assertEqual([(r["name"], r["missing"]) for r in papers.overview()], [("paper", False), ("other", True)])
        self.assertEqual(len(importer.recent()), 1)
        self.assertFalse(self.other.exists())

    def test_forget_keeps_comments(self):
        self.project(self.other).add_comment_general("留着")
        papers.forget(str(self.other))
        self.assertEqual([r["name"] for r in papers.overview()], ["paper"])
        importer.open_project(self.other)
        self.assertEqual(papers.overview()[0]["todo"], 1)

    def test_title(self):
        p = self.project(self.t.root)
        for src, want in ((r"\title[short]{A \textbf{Bold} Claim\\ on $x$ \& More\thanks{Funded}}", "A Bold Claim on x & More"),
                          ("% \\title{Old}\n\\title{%\n  New\n}", "New"), ("no title", "")):
            (self.t.root / p.config().main).write_text(src, encoding="utf-8")
            self.assertEqual(papers.title(p), want)

    def test_command(self):
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(cli.main(["papers"]), 0)
        self.assertIn("共 2 份稿件", out.getvalue())
        self.assertEqual(remote.unpack(b"cmd\0.prooftex-here-1-1\0papers\0"), ["papers"])  # 不在稿件文件夹里也能用


if __name__ == "__main__":
    unittest.main()
