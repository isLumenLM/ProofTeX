"""环境检查，以及按包安装（没有 scripts/）时给出的命令。"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from prooftex import doctor, handoff, remote, server


class DoctorTest(unittest.TestCase):
    def report(self, have, broken=()):
        with tempfile.TemporaryDirectory() as d, mock.patch.dict(os.environ, {"PROOFTEX_HOME": str(Path(d) / "h")}), \
                mock.patch.object(doctor.shutil, "which", lambda n: f"/bin/{n}" if n in have else None), \
                mock.patch.object(doctor, "_version", lambda p: None if Path(p).name in broken else "1.0"):
            r = doctor.report()
        return r, doctor.text(r)

    def test_ready_without_optional_tools(self):
        r, text = self.report({"latexmk", "git", "xelatex"})
        self.assertTrue(r["ready"])
        self.assertIn("可以使用。", text)
        self.assertIn("[可选] latexdiff", text)

    def test_missing_or_broken(self):
        for have, broken, word in (({"latexmk", "xelatex"}, (), "[缺] git  没有找到"),
                                   ({"latexmk", "git", "xelatex"}, ("latexmk",), "[缺] latexmk  装了但不能运行"),
                                   ({"latexmk", "git"}, (), "没有可用的 LaTeX 引擎")):
            r, text = self.report(have, broken)
            self.assertFalse(r["ready"])
            self.assertIn(word, text)
            self.assertIn("还不能完整使用", text)

    def test_command_line(self):
        with tempfile.TemporaryDirectory() as d:
            r = subprocess.run([sys.executable, "-B", "-m", "prooftex", "doctor", "--json"], capture_output=True,
                               cwd=Path(__file__).resolve().parents[1], env={**os.environ, "PROOFTEX_HOME": d})
        out = json.loads(r.stdout.decode("utf-8"))
        self.assertEqual(r.returncode, 0 if out["ready"] else 1)

    def test_installed_as_package(self):
        with mock.patch.object(handoff, "__file__", "/nowhere/site-packages/prooftex/handoff.py"):
            with mock.patch.object(handoff.shutil, "which", lambda n: "/bin/prooftex"):
                self.assertEqual(handoff.script_command(), "prooftex")
            with mock.patch.object(handoff.shutil, "which", lambda n: None):
                self.assertTrue(handoff.script_command().endswith('" -m prooftex'))
        self.assertTrue((server.SAMPLE / "main.tex").is_file())  # 示例稿件随包提供

    def test_progress_works_from_another_machine(self):
        with mock.patch.dict(os.environ):
            self.assertEqual(remote.unpack(b"cmd\0\0progress\0"), ["progress"])
