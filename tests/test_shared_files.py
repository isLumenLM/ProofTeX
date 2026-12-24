"""稿件文件夹外的共用文件（附加路径）与 biblatex 文献。"""
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from prooftex import importer, vcs
from prooftex.service import Project

GIT_ENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid"}


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, check=True).stdout


class SharedFilesTest(unittest.TestCase):
    def setUp(self):
        self._env = {k: os.environ.get(k) for k in [*GIT_ENV, "PROOFTEX_HOME"]}
        os.environ.update(GIT_ENV)
        self.tmp = Path(tempfile.mkdtemp()).resolve()
        os.environ["PROOFTEX_HOME"] = str(self.tmp / "home")
        self.repo = self.tmp / "repo"
        self.thesis = self.repo / "thesis"
        self.write(self.repo / "ipm" / "references.bib", "@article{a, title={A}}\n")
        self.write(self.repo / "ipm" / "figures" / "f.png", "png")
        self.write(self.repo / "other" / "main.tex", "other\n")
        self.write(self.thesis / "main.tex",
                   "\\documentclass{article}\n\\graphicspath{{figures/}{../ipm/figures/}}\n"
                   "\\addbibresource{../ipm/references.bib}\n% \\input{../nowhere}\n\\begin{document}\nHi\n\\end{document}\n")
        self.write(self.thesis / "figures" / "g.png", "png")

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write(self, path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write(text)

    def test_detect_external(self):
        self.assertEqual(importer.external_refs(self.thesis), ["../ipm/figures/", "../ipm/references.bib"])
        self.assertEqual(importer.detect(self.thesis)["external"], ["../ipm/figures/", "../ipm/references.bib"])

    def test_open_sets_extra_paths(self):
        res = importer.open_project(self.thesis)
        self.assertEqual(res["project"]["extra_paths"], ["../ipm/figures/", "../ipm/references.bib"])
        p = Project(self.thesis)
        try:
            self.assertEqual(p.set_extra_paths(["../ipm/references.bib", "figures"]), ["../ipm/references.bib"])
            hashes = p._source_hashes("build")
            self.assertIn("../ipm/references.bib", hashes)
            self.assertNotIn("../other/main.tex", hashes)
        finally:
            p.conn.close()

    def test_git_with_extra_paths(self):
        git(self.repo, "init", "-q")
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-qm", "init")
        extra = ["../ipm/references.bib"]
        self.write(self.repo / "ipm" / "references.bib", "@article{a, title={A2}}\n")
        self.write(self.repo / "other" / "main.tex", "other2\n")
        self.assertEqual(vcs.dirty_files(self.thesis, "build"), [])
        self.assertEqual(vcs.dirty_files(self.thesis, "build", extra), ["../ipm/references.bib"])
        sha = vcs.log(self.thesis, extra=extra)[0]["sha"]
        self.assertEqual(vcs.show(self.thesis, sha, "../ipm/references.bib"), b"@article{a, title={A}}\n")
        hs = vcs.compare(self.thesis, sha, {"main.tex": (self.thesis / "main.tex").read_bytes(),
                                            "../ipm/references.bib": b"@article{a, title={A2}}\n"}, extra)
        self.assertEqual([(h["file"], h["new_text"]) for h in hs], [("../ipm/references.bib", "@article{a, title={A2}}\n")])
        vcs.commit(self.thesis, "build", "改文献", extra)
        # 只提交了附加路径中的文件，同一仓库中其他稿件的改动不受影响
        self.assertEqual(git(self.repo, "show", "--name-only", "--format=", "HEAD").split(), ["ipm/references.bib"])
        self.assertIn("other/main.tex", git(self.repo, "status", "--porcelain"))
        self.assertEqual([c["subject"] for c in vcs.log(self.thesis, extra=extra)], ["改文献", "init"])
        self.assertEqual([c["subject"] for c in vcs.log(self.thesis)], ["init"])  # 稿件自身目录没有新版本


if __name__ == "__main__":
    unittest.main()
