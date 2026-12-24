"""AI 在隔离环境里经 ssh 使用 ProofTeX：安装脚本、参数转发和认出是哪份稿件。"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from prooftex import importer, remote
from prooftex.errors import ProofTeXError
from prooftex.service import Project

REPO = Path(__file__).resolve().parents[1]


class RemoteCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="prooftex-remote-")).resolve()
        self._env = dict(os.environ)
        os.environ["PROOFTEX_HOME"] = str(self.tmp / "home")
        self.a, self.b = self.tmp / "repo" / "a", self.tmp / "b"
        for d in (self.a, self.b):
            (d / "sections").mkdir(parents=True)
            (d / "main.tex").write_text("\\documentclass{article}\n", encoding="utf-8")
            importer.remember(d)  # b 是当前打开的

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._env)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def pack(self, *args, at=None, probe=".prooftex-here-1-2"):
        if at:
            (at / probe).write_bytes(b"")
        return "\0".join(["/x/prooftex", probe if at else "", *args, ""]).encode("utf-8")

    def test_finds_the_folder_the_ai_is_in(self):
        for at, want in ((self.a, self.a), (self.a / "sections", self.a), (self.a.parent, self.a), (self.b, self.b)):
            self.assertEqual(remote.unpack(self.pack("comments", at=at)), ["comments", "--project", str(want)])
            self.assertFalse(list(self.tmp.rglob(".prooftex-here-*")))  # 用完就删，不会被存进版本
        self.assertEqual(os.environ["PROOFTEX_COMMAND"], "/x/prooftex")

    def test_never_guesses_or_runs_author_commands(self):
        other = self.tmp / "other"
        other.mkdir()
        for data, code in ((lambda: self.pack("comments", at=other), "not_opened"), (lambda: self.pack("author", "resolve", "C001", at=self.a), "not_for_ai"),
                           (lambda: self.pack("serve", at=self.a), "not_for_ai"), (lambda: b"comments", "bad_request"),
                           (lambda: self.pack("comments", at=self.a, probe="main.tex"), "bad_request")):
            with self.assertRaises(ProofTeXError) as cm:
                remote.unpack(data())
            self.assertEqual(cm.exception.code, code)
        self.assertTrue((self.a / "main.tex").is_file())

    def test_rejects_odd_hosts(self):
        for host in ("-oProxyCommand=x", "a b", "a;b"):
            with self.assertRaises(ProofTeXError):
                remote.installer(host, "D:/p/prooftex.cmd")
        for script, run in (("D:/p/prooftex.cmd", 'call "D:/p/prooftex.cmd" remote'), ("D:/v/prooftex.exe", 'call "D:/v/prooftex.exe" remote'),
                            ("/o/p/scripts/prooftex", 'sh "/o/p/scripts/prooftex" remote'), ("/h/bin/prooftex", '"/h/bin/prooftex" remote')):
            self.assertIn(run, remote.installer("windows", script))

    @unittest.skipIf(os.name == "nt", "需要 sh")
    def test_whole_way(self):
        """用一个假的 ssh 在本机执行，走完安装、读批注、回复。"""
        fake = self.tmp / "bin"
        fake.mkdir()
        (fake / "ssh").write_text('#!/bin/sh\nfor x in "$@"; do last=$x; done\ncd / && exec sh -c "$last"\n', encoding="utf-8")
        home = self.tmp / "ai home"
        (home / ".claude").mkdir(parents=True)
        env = {**os.environ, "PROOFTEX_SSH": f"sh {fake / 'ssh'}", "HOME": str(home)}
        env.pop("PROOFTEX_COMMAND", None)
        script = subprocess.run([sys.executable, "-B", "-m", "prooftex", "skill", "--for-ssh", "test.invalid"], cwd=REPO, env=env, capture_output=True, check=True).stdout
        self.assertNotIn(b"\r", script)
        for _ in range(2):  # 再装一次就是更新
            r = subprocess.run(["sh"], input=script, env=env, capture_output=True)
            self.assertEqual(r.returncode, 0, r.stderr)
        skill = (home / ".claude" / "skills" / "prooftex" / "SKILL.md").read_text(encoding="utf-8")
        cmd = home / ".agents" / "skills" / "prooftex" / "prooftex"
        self.assertIn(f'sh "{cmd}" comments', skill)
        self.assertNotIn("@COMMAND@", skill)
        c = Project(self.a).add_comment_general("请压缩摘要")
        run = lambda *a, **k: subprocess.run(["sh", str(cmd), *a], cwd=self.a, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", **k)
        r = run("comments")
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        out = r.stdout
        self.assertIn("请压缩摘要", out)
        self.assertIn(f'sh "{cmd}" ', out)  # 输出里给的命令也要能在那边运行
        said = '第一行 "引号" %PATH% & $HOME\n第二行 \'单引号\' \\alpha'
        self.assertEqual(run("reply", c["id"], said).returncode, 0)
        self.assertEqual(run("reply", c["id"], "--file", "-", input="从标准输入来").returncode, 0)
        note = self.a / "note.txt"
        note.write_text("从文件来", encoding="utf-8")
        self.assertEqual(run("reply", c["id"], "--file", "note.txt").returncode, 0)
        self.assertEqual([r["text"] for r in Project(self.a).get_comment(c["id"])["replies"]], [said, "从标准输入来", "从文件来"])
        bad = run("author", "resolve", c["id"])
        self.assertEqual((bad.returncode, json.loads(bad.stdout)["error"]["code"]), (2, "not_for_ai"))
        self.assertFalse(list(self.tmp.rglob(".prooftex-here-*")))


if __name__ == "__main__":
    unittest.main()
