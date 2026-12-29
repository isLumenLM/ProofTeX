"""git 版本：只作用于稿件目录、与任一版本对比、提交新版本、已处理的批注等作者确认。"""
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from tests.helpers import wipe
from prooftex import vcs, versions
from prooftex.errors import ProofTeXError
from prooftex.service import Project

SAMPLE = Path(__file__).resolve().parents[1] / "prooftex" / "sample"
HAS_TEX = shutil.which("latexmk") is not None
GIT_ENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid"}


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, check=True).stdout


class _Env(unittest.TestCase):
    def setUp(self):
        self._env = {k: os.environ.get(k) for k in [*GIT_ENV, "PROOFTEX_HOME"]}
        os.environ.update(GIT_ENV)
        self.tmp = Path(tempfile.mkdtemp()).resolve()
        os.environ["PROOFTEX_HOME"] = str(self.tmp / "home")

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        wipe(self.tmp)

    def write(self, path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write(text)


class GitTest(_Env):
    def test_scoped_to_manuscript_in_shared_repo(self):
        repo = self.tmp / "repo"
        a, b = repo / "paper-a", repo / "paper-b"
        self.write(a / "main.tex", "A1\n")
        self.write(b / "main.tex", "B1\n")
        self.write(a / "build" / "main.log", "log\n")
        git(repo, "init", "-q")
        git(repo, "add", "-A")
        git(repo, "commit", "-qm", "init")
        self.write(a / "main.tex", "A2\n")
        self.write(b / "main.tex", "B2\n")
        self.write(a / "build" / "main.log", "log2\n")
        self.assertEqual(vcs.dirty_files(a, "build"), ["main.tex"])
        c = vcs.commit(a, "build", "A 第二版")
        self.assertEqual(c["subject"], "A 第二版")
        # 只提交了 paper-a/main.tex：paper-b 的改动和编译输出都没动
        self.assertEqual(git(repo, "show", "--name-only", "--format=", "HEAD").split(), ["paper-a/main.tex"])
        self.assertIn("paper-b/main.tex", git(repo, "status", "--porcelain"))
        self.assertEqual([x["subject"] for x in vcs.log(a)], ["A 第二版", "init"])
        self.assertEqual(vcs.show(a, vcs.log(a)[1]["sha"], "main.tex"), b"A1\n")
        with self.assertRaises(ProofTeXError) as cm:
            vcs.commit(a, "build", "空")
        self.assertEqual(cm.exception.code, "nothing_to_commit")
        info = vcs.info(a, "build")
        self.assertEqual((info["enabled"], info["prefix"], info["dirty"]), (True, "paper-a", []))

    def test_files_of_a_version_in_one_go(self):
        """一次读出好几个文件：有空的、没有的、带空格和中文名的、行尾是 CRLF 的，内容里还有看着像表头的行。"""
        p = self.tmp / "p"
        odd = "0123456789012345678901234567890123456789 blob 3\nabc\n"
        texts = {"main.tex": "A\r\nB\r\n", "空 文件.tex": "", "sections/第 一 节.tex": "一\n", "odd.tex": odd}
        for rel, text in texts.items():
            self.write(p / rel, text)
        git(p, "init", "-q")
        git(p, "config", "core.autocrlf", "false")
        git(p, "add", "-A")
        git(p, "commit", "-qm", "init")
        sha = vcs.log(p)[0]["sha"]
        got = vcs.load(p, sha, ["main.tex", "没有 blob 3", "空 文件.tex", "sections", "sections/第 一 节.tex", "odd.tex"])
        self.assertEqual(got, {**{k: v.encode() for k, v in texts.items()}, "没有 blob 3": None, "sections": None})
        self.assertEqual(vcs.show(p, sha, "odd.tex"), odd.encode())

    def test_history_follows_every_kind_of_head(self):
        """历史按 HEAD 记住，HEAD 直接从文件里读：新提交、打包过的引用、切换分支、游离的 HEAD、另一个工作树都要认得出来。"""
        p = self.tmp / "p"
        self.write(p / "main.tex", "1\n")
        git(p, "init", "-q", "-b", "main")
        self.assertEqual((vcs._head(p), vcs.log(p)), (None, []))
        for i in (1, 2, 3):
            self.write(p / "main.tex", f"{i}\n")
            git(p, "add", "-A")
            git(p, "commit", "-qm", f"v{i}")
            self.assertEqual((vcs._head(p), vcs.log(p)[0]["subject"]), (git(p, "rev-parse", "HEAD").strip(), f"v{i}"))
        git(p, "pack-refs", "--all")
        self.assertEqual(vcs._head(p), git(p, "rev-parse", "HEAD").strip())
        git(p, "worktree", "add", "-q", "-b", "side", str(self.tmp / "w"), "HEAD~1")
        self.assertEqual([c["subject"] for c in vcs.log(self.tmp / "w")], ["v2", "v1"])
        git(p, "checkout", "-q", "--detach", "HEAD~2")
        self.assertEqual([c["subject"] for c in vcs.log(p)], ["v1"])
        vcs.log(p)[0]["subject"] = "改了返回值"
        self.assertEqual(vcs.log(p)[0]["subject"], "v1")  # 记住的那份不受影响

    def test_folder_ignored_by_outer_repo(self):
        repo = self.tmp / "repo"
        self.write(repo / ".gitignore", "drafts/\n")
        self.write(repo / "drafts" / "p" / "main.tex", "A\n")
        self.write(repo / "kept" / "main.tex", "B\n")
        git(repo, "init", "-q")
        git(repo, "add", "-A")
        git(repo, "commit", "-qm", "init")
        root = repo / "drafts" / "p"
        self.assertTrue(vcs.info(repo / "kept", "build")["enabled"])
        self.assertFalse(vcs.info(root, "build")["enabled"])  # 外层仓库不记录它：当作还没有版本
        self.assertEqual(vcs.init(root, "build")["subject"], "初始版本")
        self.assertEqual(vcs.repo_root(root).resolve(), root.resolve())
        self.assertEqual(git(repo, "status", "--porcelain"), "")

    def test_change_counts(self):
        root = self.tmp / "p"
        self.write(root / "main.tex", "\n".join("abcdefgh") + "\n")
        self.write(root / "build" / "main.log", "x\n")
        git(root, "init", "-q")
        git(root, "add", "-A")
        git(root, "commit", "-qm", "init")
        self.write(root / "main.tex", "\n".join("aBcdefGh") + "\n")
        self.write(root / "build" / "main.log", "y\n")
        git(root, "commit", "-qam", "two")
        log = vcs.log(root)
        self.assertEqual(vcs.change_counts(root, "build")[log[0]["sha"]], 2)  # 编译输出不算

    def test_long_runs_of_changed_lines_are_split(self):
        """AI 连着改了几十行，每行只动一个词：逐处列出，能单独撤回，不是一整段。"""
        line = "Observation {} shows that the value stays stable when the trial is repeated under the same conditions, that no other setting has to be adjusted, and that the remaining error is small compared with the spread of the repeated measurements."
        old = "\n".join(line.format(i) for i in range(60)) + "\n"
        new = old.replace("remaining", "leftover")
        hs = vcs._hunks("a.tex", old, new, 0)
        self.assertEqual(len(hs), 60)
        self.assertEqual({(new[h["span"][0]:h["span"][1]], h["restore"]) for h in hs}, {("leftover", "remaining")})
        rows = new.splitlines()  # 删了一行、又加了一行：其余的仍一行对一行
        more = "\n".join([*rows[:9], *rows[10:30], "A completely unrelated remark about budgets.", *rows[30:]]) + "\n"
        hs = vcs._hunks("a.tex", old, more, 0)
        self.assertEqual(len(hs), 61)
        self.assertEqual([h["restore"][:14] for h in hs if h["restore"] != "remaining"], ["Observation 9 ", ""])
        text = more
        for h in reversed(hs):
            text = text[:h["span"][0]] + h["restore"] + text[h["span"][1]:]
        self.assertEqual(text, old)
        moved = new.replace("Observation 7 shows", "\\begin{quote} Observation 7 shows").replace("Observation 9 shows", "\\end{quote} Observation 9 shows")
        self.assertEqual(len(vcs._hunks("a.tex", old, moved, 0)), 1)  # 拆开会撤掉半个环境：不拆

    def test_change_counts_match_the_list(self):
        """版本菜单里写的“改了几处”，和点开后列出的一样多。"""
        root = self.tmp / "p"
        line = "Observation {} shows that the value stays stable when the trial is repeated under the same conditions between two runs of the model."
        old = [line.format(i) for i in range(6)]
        self.write(root / "main.tex", "\n".join(old) + "\n")
        self.write(root / "节 1.tex", "alpha\nbeta\n")
        self.write(root / "notes.md", "a\n")
        git(root, "init", "-q")
        git(root, "add", "-A")
        git(root, "commit", "-qm", "init")
        new = [x.replace("shows", "clearly indicates").replace("two runs", "three runs") if i % 3 == 1 else x for i, x in enumerate(old)]
        self.write(root / "main.tex", "\n".join(new) + "\nA new line.\n")
        self.write(root / "节 1.tex", "alpha\n--- gamma\n")
        self.write(root / "notes.md", "b\n")
        git(root, "commit", "-qam", "two")
        (root / "节 1.tex").unlink()
        git(root, "commit", "-qam", "three")
        shas = [c["sha"] for c in vcs.log(root)]
        counts = vcs.change_counts(root, "build")
        for base, head in ((shas[1], shas[0]), (shas[2], shas[1])):
            files = vcs.load(root, head, [f for f in vcs.files_at(root, head) if f.lower().endswith(vcs.TEXT_EXT)])
            self.assertEqual(counts[head], len(vcs.compare(root, base, files, whole=True)))
        self.assertEqual([counts[s] for s in shas[:2]], [1, 7])

    def test_compare_hunks(self):
        root = self.tmp / "p"
        self.write(root / "main.tex", "a\nb\nc\nd\n")
        git(root, "init", "-q")
        git(root, "add", "-A")
        git(root, "commit", "-qm", "v1")
        sha = vcs.log(root)[0]["sha"]
        hs = vcs.compare(root, sha, {"main.tex": b"a\nB\nc\nd\ne\n", "new.tex": b"x\n"})
        self.assertEqual([(h["file"], h["kind"], h["old_lines"], h["new_lines"]) for h in hs],
                         [("main.tex", "text", [2, 2], [2, 2]), ("main.tex", "text", [5, 4], [5, 5]),
                          ("new.tex", "added", [1, 0], [1, 1])])
        self.assertEqual((hs[0]["old_text"], hs[0]["new_text"], hs[0]["new_char"]), ("b\n", "B\n", 2))
        # 只有行尾不同（Windows 检出为 CRLF）不算改动
        self.assertEqual(vcs.compare(root, sha, {"main.tex": b"a\r\nb\r\nc\r\nd\r\n"}), [])
        # 只问是不是一样时，结果要和逐处比较一致
        (root / "main.tex").unlink()
        for now in ({"main.tex": b"a\nb\nc\nd\n"}, {"main.tex": b"a\r\nb\r\nc\r\nd\r\n"}, {"main.tex": b"a\nb\nc\nd"}, {"main.tex": b"a\nb\nc\nd\n\n"}, {"main.tex": b"a\nb\nd\n"},
                    {"main.tex": b"a\nb\nc\nd\n", "new.tex": b""}, {"main.tex": b"a\nb\nc\nd\n", "new.tex": b"x"}, {"main.tex": b"a\nb\nc\nd\n", "fig.pdf": b"x"}, {}, {"main.tex": b""}):
            self.assertEqual(vcs.same(root, sha, now), not vcs.compare(root, sha, now), now)
        self.assertTrue(vcs.same(root, sha, {"main.tex": b"a\nb\nc\nd"}))

    def test_commit_when_build_ignored(self):
        root = self.tmp / "q"
        self.write(root / "main.tex", "a\n")
        self.write(root / ".gitignore", "/build/\n")
        self.write(root / "build" / "main.pdf", "pdf")
        git(root, "init", "-q")
        vcs.commit(root, "build", "v1")
        self.write(root / "main.tex", "b\n")
        self.assertEqual(vcs.dirty_files(root, "build"), ["main.tex"])
        vcs.commit(root, "build", "v2")
        self.assertEqual(sorted(git(root, "ls-files").split()), [".gitignore", "main.tex"])

    def test_git_is_not_asked_again_when_nothing_changed(self):
        """界面每几秒查询一次：稿件没动过就不启动 git；动了任何一处，马上看得出来。"""
        root = self.tmp / "repo" / "paper"
        self.write(root / "main.tex", "a\n")
        self.write(root / "figs" / "old.tex", "x\n")
        self.write(root / "build" / "main.log", "1\n")
        self.write(root.parent / "shared" / "refs.bib", "@a\n")
        git(root.parent, "init", "-q")
        git(root.parent, "add", "-A")
        git(root.parent, "commit", "-qm", "v1")
        extra, past = ("../shared/refs.bib",), time.time() - 60

        def settle():  # 刚改过的文件不算数：当作一分钟前改的
            for f in [*root.parent.rglob("*"), root.parent / ".git" / "index"]:
                if f.is_file():
                    os.utime(f, (past, past))

        def now():
            asked.clear()
            return vcs.dirty_now(root, "build", extra), len(asked)
        asked, real = [], vcs._run
        with mock.patch.object(vcs, "_run", side_effect=lambda r, *a, **k: (asked.append(a), real(r, *a, **k))[1]):
            settle()
            self.assertEqual(now()[0], [])
            self.assertEqual(now(), ([], 0))
            self.write(root / "build" / "main.log", "22\n")  # 编译输出不算
            self.assertEqual(now(), ([], 0))
            self.write(root / "main.tex", "b\n")
            self.assertEqual([now()[0], now()[1] > 0], [["main.tex"], True])  # 刚写过的，过一会儿才作数
            for change, want in (
                    (lambda: self.write(root / "main.tex", "ab\n"), ["main.tex"]),
                    (lambda: self.write(root / "figs" / "new.tex", "y\n"), ["figs/new.tex", "main.tex"]),
                    (lambda: (root / "figs" / "old.tex").unlink(), ["figs/new.tex", "figs/old.tex", "main.tex"]),
                    (lambda: self.write(root.parent / ".gitignore", "new.tex\n"), ["figs/old.tex", "main.tex"]),
                    (lambda: self.write(root.parent / "shared" / "refs.bib", "@ab\n"), ["../shared/refs.bib", "figs/old.tex", "main.tex"]),
                    (lambda: (git(root.parent, "add", "-A"), git(root.parent, "commit", "-qm", "v2")), [])):
                change()
                files, n = now()
                self.assertEqual((sorted(files), n > 0), (want, True))
                settle()
                self.assertEqual(sorted(now()[0]), want)
                self.assertEqual((sorted(now()[0]), now()[1]), (want, 0))
            with mock.patch.object(vcs, "RECHECK", -1):  # 隔一阵总要问一次
                self.assertGreater(now()[1], 0)

    def test_not_a_repo(self):
        root = self.tmp / "plain"
        self.write(root / "main.tex", "x\n")
        self.assertFalse(vcs.info(root, "build")["enabled"])


@unittest.skipUnless(HAS_TEX, "需要 TeX")
class VersionFlowTest(_Env):
    def test_flow(self):
        root = self.tmp / "paper"
        shutil.copytree(SAMPLE, root, ignore=shutil.ignore_patterns("build"), copy_function=shutil.copyfile)
        p = Project(root)
        try:
            p.init(main="main.tex", engine="xelatex")
            versions.init(p)
            self.assertTrue((root / ".gitignore").read_text(encoding="utf-8").startswith("/build/"))
            p.build()
            g = versions.git_state(p)
            self.assertTrue(g["build_matches_head"])
            c = p.add_comment_source("sections/method.tex", 15, "三个数据集？")
            time.sleep(1.1)
            f = root / "sections" / "method.tex"
            self.write(f, f.read_text(encoding="utf-8").replace("all three", "both"))
            p.build()
            g = versions.git_state(p)  # 尚未提交：默认对比最新提交
            self.assertFalse(g["build_matches_head"])
            self.assertEqual(g["default_base"], g["head"])
            self.assertEqual(p.get_comment(c["id"])["status"], "pending")  # 未出现新版本，批注保留
            cmp = versions.compare(p, None, g["default_base"])
            self.assertEqual(len(cmp["hunks"]), 1)
            h = cmp["hunks"][0]
            self.assertEqual((h["file"], h["new_lines"]), ("sections/method.tex", [15, 15]))
            self.assertEqual(h["pos"][0]["page"], 1)  # 经 SyncTeX 定位到 PDF 第 1 页
            self.assertTrue(h["pos"][0]["rects"])
            src = f.read_text(encoding="utf-8")
            self.assertEqual(src[h["new_char"]:h["new_char"] + len(h["new_text"])], h["new_text"])
            versions.commit(p, "three → both")
            self.assertEqual(p.get_comment(c["id"])["status"], "pending")  # 没有标明处理的批注保留
            p.submit(c["id"], p.get_comment(c["id"])["version"], "改为两个")
            self.write(f, f.read_text(encoding="utf-8").replace("both", "two"))
            versions.commit(p, "both → two")
            p.build()
            self.assertEqual(p.get_comment(c["id"])["status"], "awaiting_review")  # 已处理的留着等作者确认
            g = versions.git_state(p)
            self.assertEqual(g["default_base"], g["commits"][1]["sha"])  # 已提交：默认对比上一版
            self.assertEqual(len(versions.compare(p, None, g["default_base"])["hunks"]), 1)
        finally:
            p.conn.close()



class SplitTest(unittest.TestCase):
    """一段写在一行里的稿件：段内几处改动各算各的。"""
    OLD = ("head\n" + "The dominant models are based on complex networks that include an encoder and a decoder. "
           "We propose a new simple architecture based solely on attention, and it trains in 3.5 days on eight machines. "
           "Our model achieves 28.4 BLEU on the task, improving over the existing best results by a margin.\n" + "tail\n")

    def hunks(self, *pairs, crlf=False, old=None):
        old = old or self.OLD
        new = old
        for a, b in pairs:
            self.assertIn(a, new)
            new = new.replace(a, b, 1)
        if crlf:
            new = new.replace("\n", "\r\n")
        return old, new, vcs._hunks("a.tex", old, new, 0)

    def restored(self, new, hs):
        from prooftex import patch
        return patch.apply_edits(new, new, vcs.restore_edits(new, hs))

    def test_split_and_restore_each(self):
        pairs = (("complex ", ""), ("3.5 days", "4 days"), ("existing best", "previous best"))
        for crlf in (False, True):
            old, new, hs = self.hunks(*pairs, crlf=crlf)
            self.assertEqual(len(hs), 3)
            for h in hs:
                self.assertEqual(h["new_lines"], [2, 2])
                self.assertEqual(new[h["new_char"]:h["new_char"] + len(h["new_text"])], h["new_text"])
                self.assertLess(len(h["new_text"]), 170)
            self.assertNotIn("3.5", hs[0]["old_text"])
            self.assertIn("3.5 days", hs[1]["old_text"])
            self.assertIn("4 days", hs[1]["new_text"])
            one = self.restored(new, [hs[1]]).replace("\r\n", "\n")
            self.assertEqual(one, old.replace("complex ", "").replace("existing best", "previous best"))
            self.assertEqual(self.restored(new, hs).replace("\r\n", "\n"), old)
            self.assertEqual(self.restored(new, hs[:2]).replace("\r\n", "\n"), old.replace("existing best", "previous best"))

    def test_near_changes_stay_together(self):
        self.assertEqual(len(self.hunks(("new simple", "novel, simpler"))[2]), 1)
        self.assertEqual(len(self.hunks(("an encoder and a decoder", "one encoder and one decoder"))[2]), 1)

    def test_rewrite_and_unbalanced_stay_whole(self):
        old = "a\nWe show that the first thing holds in general for all cases.\n"
        self.assertEqual(len(vcs._hunks("a", old, "a\nNothing here resembles whatever was written before, really.\n", 0)), 1)
        o, n, hs = self.hunks(("dominant models are", "\\emph{dominant models are"), ("eight machines", "eight machines}"))
        self.assertEqual(len(hs), 1)
        self.assertEqual(self.restored(n, hs), o)

    def test_chinese(self):
        old = "本文提出一种新的方法，用来解决训练速度缓慢的问题，并在三个公开数据集上验证了它的效果和稳定性。\n"
        o, n, hs = self.hunks(("新的", ""), ("三个", "两个"), old=old)
        self.assertEqual(len(hs), 2)
        self.assertEqual(self.restored(n, hs[1:]), old.replace("新的", ""))

    def test_multi_line_block(self):
        old = "x\none two three four five six\nseven eight nine ten eleven twelve\ny\ngone\nz\n"
        o, n, hs = self.hunks(("two", "TWO"), ("eleven", "ELEVEN"), ("gone\n", ""), old=old)
        self.assertEqual([h["new_lines"] for h in hs], [[2, 2], [3, 3], [5, 4]])
        for k in range(3):
            part = self.restored(n, [hs[k]])
            self.assertEqual(len(vcs._hunks("a", old, part, 0)), 2)
        self.assertEqual(self.restored(n, hs), old)

    def test_random_round_trip(self):
        import random
        r = random.Random(7)
        for _ in range(150):
            words = [r.choice(["alpha", "beta", "gamma", "delta", "3.14", "模", "型", "\\cite{a}", "x,", "end."]) for _ in range(60)]
            old = "".join(w + r.choice([" ", " ", " ", "\n"]) for w in words)
            w2 = [w if r.random() > .12 else r.choice(["", "NEW", "omega psi", "新"]) for w in words]
            new = "".join(w + r.choice([" ", " ", " ", "\n"]) if r.random() < .05 else w + " " for w in w2)
            hs = vcs._hunks("a", old, new, 0)
            same = lambda t: self.assertEqual(t.rstrip("\n"), old.rstrip("\n"))  # 文件末尾有没有换行不算改动
            same(self.restored(new, hs))
            some = [h for h in hs if r.random() < .5]
            mid = self.restored(new, some)
            same(self.restored(mid, vcs._hunks("a", old, mid, 0)))

    def test_no_newline_at_end_of_file(self):
        """新文件末尾没有换行（AI 工具常这样保存）：恢复删掉的几行时要另起一行，不能接到上一行的注释里。"""
        for nl in ("\n", "\r\n"):
            old, new = nl.join(["text", "keep % note", "gone one", "gone two", ""]), nl.join(["text", "keep % note"])
            self.assertEqual(self.restored(new, vcs._hunks("a", old, new, 0)), old)
        old, new = "first\nlast", "first\nlast\nadded\nmore"  # 旧文件末尾没有换行
        self.assertEqual(self.restored(new, vcs._hunks("a", old, new, 0)).rstrip("\n"), old)

    def test_random_edits_undo_one_by_one(self):
        """增删行、合并行、改词混在一起，逐处随机撤回，直到回到原稿。"""
        import random
        words = "the model 74.9 \\cite{a} \\emph{x} $x=1$ 数据 方法 improves, 显著 % & \\\\ { } and 我们 。".split(" ")
        for seed in range(400):
            r = random.Random(seed)
            line = lambda: " ".join(r.choice(words) for _ in range(r.randint(0, 20)))
            a = [line() for _ in range(r.randint(1, 10))]
            b = list(a)
            for _ in range(r.randint(1, 6)):
                i, k = r.randrange(len(b) + 1), r.random()
                if k < .25:
                    b[i:i] = [line()]
                elif k < .5:
                    del b[i:i + r.randint(1, 3)]
                elif i < len(b):
                    w = b[i].split(" ")
                    j = r.randrange(len(w))
                    w[j:j + r.randint(0, 2)] = [r.choice(words)]
                    b[i] = " ".join(w)
            nl = r.choice(["\n", "\r\n"])
            old, cur = (nl.join(x) + r.choice(["", nl]) for x in (a, b))
            for _ in range(80):
                hs = vcs._hunks("a", old, cur, 0)
                if not hs:
                    break
                cur = self.restored(cur, [r.choice(hs)])
            self.assertEqual(cur.replace("\r\n", "\n").rstrip("\n"), old.replace("\r\n", "\n").rstrip("\n"), seed)


if __name__ == "__main__":
    unittest.main()
