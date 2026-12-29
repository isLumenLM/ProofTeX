"""外部 AI 通过命令行改稿的完整流程，以及作者的取舍（假编译，真 git）。"""
import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from prooftex import edit, handoff, prompt, vcs, versions
from prooftex.build import find_errors, parse_errors, parse_undefined
from prooftex.errors import ProofTeXError
from prooftex.service import Project, find_headings
from tests.helpers import TempProject

METHOD = "sections/method.tex"


def fake_run(cfg, root, timeout=600):
    text = (root / METHOD).read_text(encoding="utf-8")
    if "\\brokenmacro" in text:
        return 12, "./sections/method.tex:15: Undefined control sequence.\n", "fake"
    return 0, "ok", "fake"


class AgentCase(unittest.TestCase):
    def setUp(self):
        self.t = TempProject().__enter__()
        self.addCleanup(self.t.__exit__, None, None, None)
        env = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid", "GIT_COMMITTER_NAME": "t",
               "GIT_COMMITTER_EMAIL": "t@example.invalid"}
        for patcher in (mock.patch.dict(os.environ, env), mock.patch("prooftex.build.run", side_effect=fake_run)):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.p = Project(self.t.root)
        self.addCleanup(self.p.conn.close)
        versions.init(self.p)
        self.p.build()

    def src(self):
        return (self.t.root / METHOD).read_text(encoding="utf-8")

    def run_ai(self):
        """外部 AI 改两处并交回。"""
        said = handoff.start(self.p, None, "Codex", "paper")
        on = f'--project "{self.p.root.as_posix()}"'  # 作者中途打开别的稿件时也不会弄混
        for verb in ("reply", "finish", "cancel"):
            self.assertTrue(all(on in ln for ln in said.split("\n") if f"paper {verb} " in ln), verb)
        self.assertGreaterEqual(said.count(on), 2)
        self.t.edit(METHOD, lambda s: s.replace("all three", "both").replace("74.9", "79.9"))
        for c in self.p.list_comments()["comments"]:
            handoff.reply(self.p, c["id"], "已改", True)
        return handoff.finish(self.p, "改两处")

    def status(self, cid):
        return self.p.get_comment(cid)["status"]


class ExternalAgentTest(AgentCase):
    def test_commit_message_closes_comments(self):
        """在别处运行的 AI 只用 git 提交，也能把批注标成已改并留下说明。"""
        self.p.add_comment_source(METHOD, 15, "一")
        self.p.add_comment_source(METHOD, 15, "二")
        self.t.edit(METHOD, lambda s: s.replace("all three", "both"))
        subprocess.run(["git", "commit", "-qam", "改数据集\n\nC001: 改为两个"], cwd=self.t.root, check=True)
        versions.git_state(self.p)
        self.assertEqual((self.status("C001"), self.status("C002")), ("awaiting_review", "pending"))
        self.assertEqual(self.p.get_comment("C001")["replies"][0]["text"], "改为两个")
        self.p.resolve("C001")
        self.p.reopen("C001")
        versions.git_state(self.p)
        self.assertEqual(self.status("C001"), "pending")  # 重新打开后不会又被同一提交标成已改

    def test_done_with_a_question_stays_open(self):
        """改好了又问了作者一句：等作者回答，不会再派给 AI。"""
        self.p.add_comment_source(METHOD, 15, "一")
        self.p.add_comment_source(METHOD, 12, "二")
        handoff.start(self.p, None, "Codex", "paper")
        self.t.edit(METHOD, lambda s: s.replace("all three", "both"))
        handoff.reply(self.p, "C001", "已改。引言也一起改吗？", True)
        handoff.reply(self.p, "C002", "已改。", True)
        handoff.finish(self.p, "改")
        self.assertEqual((self.status("C001"), self.status("C002")), ("pending", "awaiting_review"))
        self.assertTrue(prompt.waits_author(self.p.get_comment("C001")))
        self.assertIn("这里已按批注改写，现在的源码：\n<<<\nThe improvement is consistent across both", prompt.show(self.p, ["C001"]))
        self.p.reply("C001", "一起改", "author")
        self.assertFalse(prompt.waits_author(self.p.get_comment("C001")))

    def test_question_in_the_middle_and_followup(self):
        for text, want in (("参数量各是多少？建议加一列。", True), ("Which metric? I left a marker.", True), ("原句“R 是什么？”已删", False),
                           ("见 http://a.b/?x=1", False), ("已改。", False)):
            self.assertEqual(versions.asks_author(text), want, text)
        a, b, c = (self.p.add_comment_general(x)["id"] for x in ("一", "二", "三"))
        handoff.start(self.p, None, "Codex", "paper")
        self.t.edit(METHOD, lambda s: s.replace("all three", "both"))
        handoff.reply(self.p, a, "数字改了。参数量各是多少？建议加一列。", True)
        handoff.reply(self.p, b, "已改", True)
        handoff.reply(self.p, c, "已改", True)
        handoff.finish(self.p, "改")
        self.assertEqual([self.status(x) for x in (a, b, c)], ["pending", "awaiting_review", "awaiting_review"])
        handoff.reply(self.p, b, "补充：顺带统一了拼写。")
        self.assertEqual(self.status(b), "awaiting_review")
        self.assertEqual(handoff.reply(self.p, b, "还有一处要确认：保留 half 吗？")["status"], "pending")  # 交回后才想起来问
        self.p.resolve(c)
        with self.assertRaises(ProofTeXError):  # 作者自己关的，不再打扰
            handoff.reply(self.p, c, "真的不改吗？")

    def test_comment_beyond_end_of_file(self):
        with self.assertRaises(ProofTeXError) as e:
            self.p.add_comment_source(METHOD, 4000, "一")
        self.assertEqual(e.exception.code, "line_not_found")

    def test_author_reply_returns_to_pending(self):
        self.p.add_comment_source(METHOD, 15, "一")
        self.p.agent_result("C001", "已改", True)
        self.p.reply("C001", "还是不对", "author")
        self.assertEqual(self.status("C001"), "pending")

    def test_manual_prompt_mentions_commit(self):
        self.p.add_comment_source(METHOD, 15, "一")
        text = prompt.build_prompt(self.p, prompt.open_comments(self.p))
        self.assertIn("C001: ", text)
        self.assertIn(str(self.p.root), text)


class EditTest(AgentCase):
    def after_ai(self):
        self.before = self.src()
        self.run_ai()
        self.base = vcs.log(self.t.root)[1]["sha"]
        b = self.p.latest_build()["id"]
        return b, versions.compare(self.p, b, self.base)["hunks"]

    def test_revert_one_change_keeps_the_other(self):
        b, hs = self.after_ai()
        self.assertEqual(len(hs), 2)
        edit.revert(self.p, b, self.base, [hs[0]["id"]])
        self.assertIn("all three", self.src())
        self.assertIn("79.9", self.src())
        edit.undo(self.p)
        self.assertNotIn("all three", self.src())
        with self.assertRaises(ProofTeXError):
            edit.undo(self.p)

    def test_revert_all_restores_exactly(self):
        b, _ = self.after_ai()
        edit.revert(self.p, b, self.base)
        self.assertEqual(self.src(), self.before)

    def test_revert_conflict_writes_nothing(self):
        b, hs = self.after_ai()
        self.t.edit(METHOD, lambda s: s.replace("across both", "for both"))
        now = self.src()
        with self.assertRaises(ProofTeXError) as cm:
            edit.revert(self.p, b, self.base, [hs[0]["id"]])
        self.assertEqual(cm.exception.code, "conflict")
        self.assertEqual(self.src(), now)

    def test_revert_next_one_before_rebuilding(self):
        """不等编译，接着撤回同一行和相邻行上的另一处。"""
        para = "We use large sets in the first study of this kind, and the second study keeps the small models.\nThe second line follows it here.\n"
        self.t.edit(METHOD, lambda s: s.rstrip("\n") + "\n\n" + para)
        base = versions.commit(self.p, "加一段")["sha"]
        now = para.replace("large", "big").replace("small", "tiny").replace("follows it", "comes after it")
        self.t.edit(METHOD, lambda s: s.replace(para, now))
        self.p.build()
        b = self.p.latest_build()["id"]
        ids = [h["id"] for h in versions.compare(self.p, b, base)["hunks"]]
        self.assertEqual(len(ids), 3)
        edit.revert(self.p, b, base, ids[:1])
        with self.assertRaises(ProofTeXError):  # 不说明前面撤回过什么，就分不清是不是别人改的
            edit.revert(self.p, b, base, ids[1:2])
        edit.revert(self.p, b, base, ids[1:2], ids[:1])
        self.assertIn("We use large sets in the first study of this kind, and the second study keeps the small models.", self.src())
        self.assertIn("comes after it", self.src())
        edit.revert(self.p, b, base, ids[2:], ids[:2])
        self.assertIn(para, self.src())
        self.assertEqual(vcs.dirty_files(self.p.root, "build"), [])
        edit.undo(self.p)  # 一步步撤销回去
        self.assertIn("large sets", self.src())
        self.assertIn("comes after it", self.src())
        edit.undo(self.p)
        edit.undo(self.p)
        self.assertIn(now, self.src())
        with self.assertRaises(ProofTeXError):
            edit.undo(self.p)

    def test_revert_keeps_crlf(self):
        f = self.t.root / METHOD
        b, hs = self.after_ai()
        f.write_bytes(f.read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
        self.p.build()
        edit.revert(self.p, self.p.latest_build()["id"], self.base, [hs[0]["id"]])
        data = f.read_bytes()
        self.assertIn(b"all three", data)
        self.assertEqual(data.count(b"\n"), data.count(b"\r\n"))

    def test_revert_everything_leaves_no_git_change(self):
        """AI 保存时去掉了文件末尾的换行：全部撤回后，git 里不残留改动。"""
        f = self.t.root / METHOD
        f.write_bytes(f.read_bytes().replace(b"all three", b"both").rstrip())
        base = vcs.log(self.p.root)[0]["sha"]
        self.p.build()
        edit.revert(self.p, self.p.latest_build()["id"], base)
        self.assertEqual(vcs.dirty_files(self.p.root, "build"), [])

    def test_restore_version(self):
        root = self.t.root
        first = vcs.log(root)[0]["sha"]
        original = self.src()
        self.t.edit(METHOD, lambda s: s.replace("all three", "both"))
        (root / "sections" / "extra.tex").write_text("New\n", encoding="utf-8")
        second = versions.commit(self.p, "第二版")["sha"]
        d = versions.between(self.p, first, second)
        self.assertEqual(sorted({h["kind"] for h in d["hunks"]}), ["added", "text"])
        self.assertTrue(next(h for h in d["hunks"] if h["kind"] == "text")["section"])  # 在哪一节
        self.assertIn("deleted", {h["kind"] for h in versions.between(self.p, second, first)["hunks"]})  # 倒过来：文件是删掉的
        self.t.edit(METHOD, lambda s: s.replace("74.9", "79.9"))  # 还没保存的改动
        res = edit.restore(self.p, first)
        self.assertEqual((self.src(), (root / "sections" / "extra.tex").exists()), (original, False))
        self.assertEqual([c["subject"] for c in vcs.log(root)][:3], ["恢复到“初始版本”", "恢复旧版本之前的改动", "第二版"])
        self.assertEqual((res["shared"], vcs.dirty_files(root, "build")), ([], []))
        with self.assertRaises(ProofTeXError) as cm:
            edit.restore(self.p, first)
        self.assertEqual(cm.exception.code, "nothing_to_restore")
        edit.restore(self.p, vcs.log(root)[1]["sha"])  # 反悔：恢复到之前没保存的样子
        self.assertIn("79.9", self.src())
        self.assertTrue((root / "sections" / "extra.tex").exists())

    def test_edit_source(self):
        s = edit.read_source(self.p, METHOD, 15, 15)
        edit.write_source(self.p, METHOD, 15, 15, s["text"], "New sentence.\nSecond line.")
        lines = self.src().splitlines()
        self.assertEqual(lines[14:16], ["New sentence.", "Second line."])
        with self.assertRaises(ProofTeXError) as cm:
            edit.write_source(self.p, METHOD, 15, 15, s["text"], "x")
        self.assertEqual(cm.exception.code, "conflict")
        for bad in ("../outside.tex", "/etc/passwd"):
            with self.assertRaises(ProofTeXError):
                edit.read_source(self.p, bad, 1, 1)

    def test_locate_selection(self):
        loc = self.p.locate(1, [[126, 637, 470, 647]], "The improvement is consistent")
        self.assertEqual((loc["file"], loc["line_start"], loc["said"]), (METHOD, 15, "The improvement is consistent"))

    def test_read_near_takes_whole_bib_entries(self):
        (self.p.root / "x.bib").write_text("% note\n@article{a,\n  title = {A\n}\n\n@book{b,\n  title = {B}\n}\n\n@misc{c,\n  title = {C}\n}\n", encoding="utf-8")
        span = lambda n: (lambda s: (s["line_start"], s["line_end"]))(edit.read_near(self.p, "x.bib", n))
        self.assertEqual(span(7), (6, 8))  # 条目里面：这一条
        self.assertEqual(span(6), (2, 8))  # 条目开头：多半是前一条没有合上
        self.assertEqual(span(2), (2, 4))
        self.assertEqual(span(99), (10, 12))


class HandoffTest(AgentCase):
    """外部 AI 通过命令行：领取、交回、编译失败、放弃。"""
    def cli(self, *args):
        import contextlib
        import io

        from prooftex.cli import main
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = main([*args, "--project", str(self.t.root)])
        return code, out.getvalue()

    def test_round(self):
        self.p.add_comment_source(METHOD, 15, "改成两个")
        self.p.add_comment_general("说明 N")
        self.t.edit("sections/intro.tex", lambda s: s + "\n作者自己的改动\n")
        code, text = self.cli("start", "--agent", "Codex")
        self.assertEqual(code, 0)
        for want in ("C001", "改成两个", " finish", " reply C001 ", "不要编造"):
            self.assertIn(want, text)
        self.assertEqual(self.status("C001"), "in_progress")
        self.assertEqual(vcs.log(self.t.root)[0]["subject"], "交给 AI 前的稿件")
        good = self.src()
        self.t.edit(METHOD, lambda s: s.replace("all three", "\\brokenmacro both"))
        code, out = self.cli("reply", "C001", '表里只有 "两个" 数据集', "--done")
        self.assertEqual((code, json.loads(out)["status"]), (0, "awaiting_review"))
        code, out = self.cli("finish", "-m", "改为两个")
        self.assertEqual((code, json.loads(out)["error"]["ids"]), (2, ["C002"]))
        f = self.t.tmp / "r.txt"
        f.write_text("N 是样本数吗？\n100% 确定？", encoding="utf-8")
        self.assertEqual(self.cli("reply", "c002", "--file", str(f))[0], 0)
        self.assertEqual(self.p.get_comment("C002")["replies"][0]["text"], "N 是样本数吗？\n100% 确定？")
        code, out = self.cli("finish", "-m", "改为两个")
        self.assertEqual(json.loads(out)["error"]["code"], "build_failed")
        self.assertEqual(json.loads(out)["error"]["errors"][0]["line"], 15)
        self.assertIn("编译失败", self.cli("comments")[1])
        (self.t.root / METHOD).write_text(good.replace("all three", "both"), encoding="utf-8")
        code, out = self.cli("finish", "-m", "改为两个")
        self.assertEqual(code, 0, out)
        versions.git_state(self.p)
        self.assertEqual((self.status("C001"), self.status("C002")), ("awaiting_review", "pending"))
        self.assertEqual(self.p.get_comment("C002")["replies"][0]["agent_name"], "Codex")
        self.assertEqual(vcs.log(self.t.root)[0]["subject"], "AI：改为两个")

    def test_reply_to_one_sentence(self):
        """作者针对某一句回复：AI 能看出说的是哪一句。"""
        self.p.add_comment_source(METHOD, 15, "这里为什么是三个？")
        self.cli("reply", "C001", "表 1 列了三个", "--agent", "Codex")
        first = self.p.get_comment("C001")["replies"][0]["id"]
        mine = self.p.reply("C001", "表 1 是旧的", "author", to=first)["replies"][-1]
        self.p.reply("C001", "再补一句", "author", to=mine["id"])
        self.p.reply("C001", "还有批注本身", "author", to=0)
        self.p.reply("C001", "随口一说", "author")
        text = self.cli("comments")[1]
        for want in ("作者后续说（针对AI说的“表 1 列了三个”）：表 1 是旧的", "作者后续说（针对作者自己说的“表 1 是旧的”）：再补一句",
                     "作者后续说（针对作者自己说的“这里为什么是三个？”）：还有批注本身", "作者后续说：随口一说"):
            self.assertIn(want, text)
        self.p.add_comment_source(METHOD, 12, "另一条")
        with self.assertRaises(ProofTeXError):
            self.p.reply("C002", "串了", "author", to=first)
        self.p.resolve("C001")
        self.assertEqual(self.p.reply("C001", "再看看", "author", to=first)["status"], "pending")  # 回复已关闭的批注会重新打开

    def test_read_and_reply_only(self):
        """不改稿件：AI 读批注、回复，作者接着说，来回几轮。"""
        self.p.add_comment_source(METHOD, 15, "这里为什么是三个？")
        code, text = self.cli("comments")
        for want in ("C001", "这里为什么是三个？", METHOD, "等你处理的批注（1 条）", " reply "):
            self.assertIn(want, text)
        self.assertEqual(self.status("C001"), "pending")  # 只读
        self.assertEqual(self.cli("reply", "C001", "表 1 列了", "三个", "--agent", "Codex")[0], 0)
        c = self.p.get_comment("C001")
        self.assertEqual((c["status"], c["replies"][0]["text"], c["replies"][0]["agent_name"]), ("pending", "表 1 列了 三个", "Codex"))
        text = self.cli("comments")[1]
        self.assertIn("没有等你处理的批注", text)
        self.assertIn("等作者看（1 条）", text)
        self.assertNotIn("C001", self.cli("start")[1])
        self.cli("cancel")
        self.p.reply("C001", "其实只有两个", "author")
        text = self.cli("comments")[1]
        self.assertIn("等你处理的批注（1 条）", text)
        self.assertIn("作者后续说：其实只有两个", text)
        self.assertEqual(len(json.loads(self.cli("comments", "--json")[1])["comments"]), 1)
        self.assertEqual(self.cli("reply", "C001", " ")[0], 2)
        self.assertEqual(self.cli("reply", "C009", "x")[0], 2)
        self.p.resolve("C001")
        self.assertEqual(json.loads(self.cli("reply", "C001", "x")[1])["error"]["code"], "closed")

    def test_finish_without_start(self):
        self.p.add_comment_source(METHOD, 15, "改成两个")
        self.assertEqual(json.loads(self.cli("finish", "-m", "x")[1])["error"]["code"], "nothing_to_do")
        self.t.edit(METHOD, lambda s: s.replace("all three", "both"))
        self.cli("reply", "C001", "已改为两个", "--done")
        self.assertEqual(self.cli("finish", "-m", "改为两个")[0], 0)
        self.assertEqual(self.status("C001"), "awaiting_review")
        self.assertEqual(len(self.p.get_comment("C001")["replies"]), 1)

    def test_handled_comment_waits_for_author(self):
        """AI 改好的批注留在新版本里，跟着改写后的文字走，作者确认才关闭；不满意就回复，再改一轮。"""
        self.p.add_comment_source(METHOD, 15, "改成两个")
        other = self.p.add_comment_source(METHOD, 12, "另一条")["id"]
        handoff.start(self.p, ["C001"], "Codex", "paper")
        self.t.edit(METHOD, lambda s: "% 新的一行\n" + s.replace("all three", "both"))
        handoff.reply(self.p, "C001", "已改。\n共两处。", True)
        handoff.finish(self.p, "改")
        c = self.p.get_comment("C001")
        self.assertEqual((c["status"], c["anchor"]["locate_status"], c["anchor"]["line_start"], c["anchor"]["note"]), ("awaiting_review", "ok", 16, "rewritten"))
        self.assertIn("across both", c["anchor"]["source_text"])
        self.assertEqual(len(c["replies"]), 1)  # 提交说明里的同一句话不重复记
        # 别的批注又改了一轮：这条不重复算，也不写进新版本的说明
        handoff.start(self.p, None, "Codex", "paper")
        self.assertEqual(self.status("C001"), "awaiting_review")
        self.t.edit(METHOD, lambda s: "% 又一行\n" + s)
        handoff.reply(self.p, other, "好了", True)
        handoff.reply(self.p, "C001", "补充：表格没有动。")
        handoff.finish(self.p, "再改")
        self.assertNotIn("C001", vcs.log(self.t.root)[0]["body"])
        c = self.p.get_comment("C001")
        self.assertEqual((c["status"], c["anchor"]["line_start"], c["anchor"]["note"]), ("awaiting_review", 17, "rewritten"))
        with self.assertRaises(ProofTeXError) as e:  # 等确认的不算这次改的
            handoff.finish(self.p, "没有改动")
        self.assertEqual(e.exception.code, "nothing_to_do")
        self.assertEqual(self.p.reply("C001", "还是三个吧", "author")["status"], "pending")
        self.assertIn("C001", handoff.start(self.p, None, "Codex", "paper"))
        self.t.edit(METHOD, lambda s: s.replace("both", "three"))
        handoff.reply(self.p, "C001", "改回三个", True)
        handoff.finish(self.p, "改回")
        self.assertIn("C001: 改回三个", vcs.log(self.t.root)[0]["body"])
        self.p.add_comment_general("还没处理")
        self.p.resolve_many(["C001", other])
        self.assertEqual([self.status(x) for x in ("C001", other, "C003")], ["resolved", "resolved", "pending"])

    def test_rest_of_the_repository(self):
        """稿件在更大的仓库里：改稿期间可以提交别的文件；交回只提交稿件，并说明还剩什么；正好有别的提交时等它做完。"""
        big = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, big, ignore_errors=True)
        git = lambda *a: subprocess.run(["git", *a], cwd=big, capture_output=True, text=True, encoding="utf-8")
        shutil.copytree(self.t.root, big / "paper", ignore=shutil.ignore_patterns(".git", ".gitignore"), copy_function=shutil.copyfile)
        (big / "other.txt").write_text("a", encoding="utf-8")
        for a in (("init", "-q"), ("add", "-A"), ("commit", "-qm", "0")):
            self.assertEqual(git(*a).returncode, 0)
        p = Project(big / "paper")
        self.addCleanup(p.conn.close)
        p.build()
        cid = p.add_comment_source(METHOD, 15, "改成两个")["id"]
        self.assertIn("作者要你提交仓库里稿件以外的文件时，照常用 git", handoff.start(p, None, "Codex", "paper"))
        f = big / "paper" / METHOD
        f.write_text(f.read_text(encoding="utf-8").replace("all three", "both"), encoding="utf-8")
        (big / "other.txt").write_text("b", encoding="utf-8")
        self.assertEqual(git("commit", "-qm", "别的", "--", "other.txt").returncode, 0)
        self.assertNotIn("paper/", git("show", "--name-only", "--format=").stdout)
        (big / "other.txt").write_text("c", encoding="utf-8")
        (big / "新图.py").write_text("n", encoding="utf-8")
        handoff.reply(p, cid, "好", True)
        lock = big / ".git" / "index.lock"
        lock.write_text("", encoding="utf-8")
        t = threading.Timer(1.0, lock.unlink)
        t.start()
        res = handoff.finish(p, "改")
        t.join()
        self.assertEqual((res["files"], sorted(res["not_committed"])), ([METHOD], ["other.txt", "新图.py"]))
        self.assertEqual(vcs.dirty_files(p.root, p.config().out_dir), [])
        lock.write_text("", encoding="utf-8")
        with self.assertRaises(ProofTeXError) as e:
            vcs._write(p.root, "add", "-A", "--", ".", wait=0.5)
        self.assertEqual((e.exception.code, lock.exists()), ("git_busy", True))  # 不替别人删锁

    def test_a_question_is_only_answered(self):
        """作者只是提问：AI 被告知只回答；不改稿件也能交回，不产生新版本，批注留给作者看。"""
        self.p.add_comment_source(METHOD, 15, "为什么是三个数据集？")
        self.assertIn(prompt.ASKING, self.cli("comments")[1])
        self.assertIn(prompt.ASKING, self.cli("start")[1])
        head = vcs.log(self.t.root)[0]["sha"]
        self.cli("reply", "C001", "因为表 1 之前列了三个，现在只剩两个。建议改成两个，要改吗？")
        code, out = self.cli("finish", "-m", "回答了一个问题")
        self.assertEqual((code, json.loads(out)["version"]), (0, None), out)
        self.assertEqual((vcs.log(self.t.root)[0]["sha"], self.status("C001")), (head, "pending"))
        self.assertIn("没有等你处理的批注", self.cli("comments")[1])
        self.p.reply("C001", "改吧", "author")
        self.assertIn("作者后续说：改吧", self.cli("start")[1])

    def test_settled_comments_cost_the_ai_little(self):
        """已关闭的不发给 AI；等作者看的只留一行或编号，不会越攒越长。"""
        self.p.add_comment_source(METHOD, 15, "要处理的这一条")
        base = len(self.cli("comments")[1])
        def more(n, done):
            for _ in range(n):
                self.p.agent_result(self.p.add_comment_source(METHOD, 12, "一条很长的批注" * 20)["id"], "很长的答复" * 30, done)
        more(60, True)
        text = self.cli("comments")[1]
        self.assertIn("要处理的这一条", text)
        self.assertIn("等 60 条", text)
        self.assertLess(len(text) - base, 500)
        self.assertNotIn("很长的批注", self.cli("start")[1])
        self.cli("cancel")
        self.assertIn("很长的答复", self.cli("comments", "show", "c002")[1])
        more(30, False)
        self.assertLess(len(self.cli("comments")[1]) - base, 4000)
        self.p.resolve_many([r["id"] for r in self.p.conn.execute("SELECT id FROM comments WHERE status = 'awaiting_review'")])
        self.assertEqual(json.loads(self.cli("comments", "--json")[1])["closed"], 60)
        self.assertEqual(len(json.loads(self.cli("comments", "list")[1])["comments"]), 31)
        self.assertEqual(len(json.loads(self.cli("comments", "list", "--all")[1])["comments"]), 91)

    def test_comments_closed_by_the_old_rule_come_back(self):
        """旧规则下最近一版自动关闭的批注放回来等确认；更早的、作者自己关的不动。"""
        ids = [self.p.add_comment_general(x)["id"] for x in "甲乙丙"]
        for cid, v in zip(ids, ("aaa", "bbb", "bbb")):
            self.p.resolve(cid)
            self.p._event("system", "closed_by_version", cid, payload={"version": v})
        self.p.reopen(ids[2])
        self.p.resolve(ids[2])
        self.p._set_meta("keeps_handled", "")
        versions.git_state(self.p)
        self.assertEqual([self.status(x) for x in ids], ["resolved", "awaiting_review", "resolved"])
        self.p.resolve(ids[1])
        versions.git_state(self.p)
        self.assertEqual(self.status(ids[1]), "resolved")

    def test_finds_open_project(self):
        import os
        from prooftex import importer
        from prooftex.cli import _find_project
        other = self.t.tmp / "elsewhere"
        other.mkdir()
        old = os.getcwd()
        self.addCleanup(os.chdir, old)
        with mock.patch.object(importer, "recent", return_value=[{"path": str(other)}, {"path": str(self.t.root)}]):
            os.chdir(self.t.root / "sections")
            self.assertEqual(Path(_find_project(None)).resolve(), self.t.root.resolve())
            os.chdir(self.t.tmp)
            self.assertEqual(_find_project(None), str(other))
            self.assertEqual(_find_project("x"), "x")
            os.chdir(old)

    def test_skill(self):
        import contextlib
        import io
        from prooftex.cli import main
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(main(["skill", "--install", str(self.t.tmp / "s")]), 0)
        text = (self.t.tmp / "s" / "SKILL.md").read_text(encoding="utf-8")
        self.assertTrue(text.startswith("---\nname: prooftex\n"))
        self.assertIn(" reply C001 ", text)
        self.assertEqual(handoff.wsl_command('"D:/My Tools/scripts/prooftex.cmd"'), 'sh "/mnt/d/My Tools/scripts/prooftex"')
        self.assertIsNone(handoff.wsl_command("sh /opt/p/scripts/prooftex"))

    def test_comment_on_change(self):
        """评论一处修改：AI 看得到改前和改后；讨论不丢。"""
        base = vcs.log(self.p.root)[0]["sha"]
        f = self.t.root / METHOD
        f.write_text(self.src().replace("all three", "both"), encoding="utf-8")
        self.p.build()
        d = versions.compare(self.p, None, base)
        h = next(x for x in d["hunks"] if "both" in x["new_text"])
        c = self.p.add_comment_change(h, "换个说法", d["build_id"])
        self.assertEqual((c["anchor"]["file"], c["anchor"]["line_start"]), (METHOD, h["new_lines"][0]))
        text = self.cli("comments")[1]
        self.assertIn("改之前：", text)
        self.assertIn("all three", text)
        self.assertNotIn("针对的原文", text)
        # 整个文件被删除：没有位置，也能评论
        c = self.p.add_comment_change({"file": "gone.tex", "old_text": "旧内容", "new_text": "", "new_lines": None}, "为什么删", d["build_id"])
        self.assertIsNone(c["anchor"])
        self.assertIn("gone.tex（文件已不在稿件中）", self.cli("comments")[1])

    def test_one_agent_at_a_time(self):
        self.cli("start", "--agent", "Codex")
        code, text = self.cli("start", "--agent", "Claude Code")
        self.assertEqual((code, json.loads(text)["error"]["code"]), (2, "busy"))
        self.assertIn("Codex 正在修改稿件", self.cli("comments")[1])
        self.assertEqual(self.cli("start", "--agent", "Claude Code", "--takeover")[0], 0)
        self.assertEqual(handoff.current(self.p)["agent"], "Claude Code")
        self.assertEqual(json.loads(self.cli("finish", "-m", "x", "--agent", "Codex")[1])["error"]["code"], "busy")

    def test_simultaneous_start(self):
        """几个 AI 同一时刻来领：只有一个领到。"""
        import threading
        got, gate = [], threading.Barrier(5)

        def go(i):
            p = Project(self.t.root)
            gate.wait()
            try:
                handoff.start(p, None, f"A{i}", "prooftex")
                got.append(i)
            except ProofTeXError as e:
                self.assertEqual(e.code, "busy")
            finally:
                p.conn.close()
        ts = [threading.Thread(target=go, args=(i,)) for i in range(5)]
        [t.start() for t in ts]
        [t.join() for t in ts]
        self.assertEqual(len(got), 1)

    def test_skill_for_every_agent(self):
        from prooftex import skills
        home = self.t.tmp / "home"
        (home / ".claude").mkdir(parents=True)
        (home / ".gemini" / "config" / "skills" / "prooftex").mkdir(parents=True)  # 别人的同名文件夹：不动
        text = prompt.skill_text("prooftex")
        for t in (text, text + "新版\n"):  # 再次运行即更新
            rows = dict(skills.install(t, skills.default_targets(home)))
            self.assertEqual((home / ".agents/skills/prooftex/SKILL.md").read_text(encoding="utf-8"), t)
            self.assertEqual((home / ".claude/skills/prooftex/SKILL.md").read_text(encoding="utf-8"), t)
        self.assertIn("没有写入", rows["antigravity"])
        self.assertEqual(list((home / ".gemini/config/skills/prooftex").iterdir()), [])

    def test_mistakes_point_to_the_right_command(self):
        """AI 用错命令时，输出里要有下一步。"""
        import contextlib
        import io
        from prooftex.cli import main

        def run(*args):
            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                try:
                    code = main(list(args))
                except SystemExit as e:
                    code = e.code
            return code, out.getvalue()
        root = str(self.t.root)
        code, text = run("comment")
        self.assertEqual(code, 2)
        self.assertIn("是不是要用 comments", text)
        self.assertIn("skill", run("frobnicate")[1])
        self.assertIn("finish --help", run("finish")[1])
        code, text = run("reply", "C999", "x", "--project", root)
        self.assertEqual((code, "comments" in json.loads(text)["error"]["next"]), (2, True))
        self.assertIn("comments", json.loads(run("start", "C999", "--project", root)[1])["error"]["next"])
        self.assertIn("没有等你处理的批注", run("start", "--project", root)[1])

    def test_view_and_blocking(self):
        self.p.add_comment_source(METHOD, 15, "改成两个")
        self.assertIsNone(handoff.view(self.p))
        self.cli("start", "--agent", "Codex")
        v = handoff.view(self.p)
        self.assertEqual((v["status"], v["agent"], v["ids"]), ("running", "Codex", ["C001"]))
        with self.assertRaises(ProofTeXError):
            handoff.require_idle(self.p, "修改源码")
        self.cli("reply", "C001", "哪两个？")
        self.cli("finish", "-m", "没看懂")
        v = handoff.view(self.p)
        self.assertEqual((v["status"], v["version"], v["questions"]), ("done", None, ["C001"]))
        handoff.require_idle(self.p, "修改源码")
        self.p.reply("C001", "A 和 B", "author")
        self.cli("start")
        with mock.patch("prooftex.handoff.now", return_value=v["finished"] + 3 * 3600):  # AI 早已关掉、没有交回
            handoff.require_idle(self.p, "修改源码")
        self.assertIsNone(handoff.view(self.p))
        self.assertNotEqual(self.p.get_comment("C001")["status"], "in_progress")

    def test_start_creates_versions(self):
        import shutil
        for f in (self.t.root / ".git").rglob("*"):  # Windows 上 git 对象是只读的，不改权限删不掉
            if f.is_file():
                f.chmod(0o600)
        shutil.rmtree(self.t.root / ".git")
        self.assertEqual(self.cli("start")[0], 0)
        self.assertEqual(len(vcs.log(self.t.root)), 1)

    def test_cancel_and_no_changes(self):
        self.p.add_comment_source(METHOD, 15, "改成两个")
        self.cli("start", "C001")
        self.cli("reply", "C001", "改了", "--done")
        code, out = self.cli("finish", "-m", "x")
        self.assertEqual(json.loads(out)["error"]["code"], "no_changes")
        self.cli("reply", "C001", "没改，想问一下")
        self.assertEqual(self.cli("cancel")[0], 0)
        self.assertEqual(self.status("C001"), "pending")
        self.assertEqual(self.cli("start", "C009")[0], 2)

    def test_builds_from_two_processes_do_not_overlap(self):
        from prooftex.paths import file_lock
        with file_lock(self.p.data_dir / "build.lock", 1):
            with self.assertRaises(ProofTeXError):
                self.p.build(timeout=0)


class CommentEditTest(AgentCase):
    def test_edit_and_delete(self):
        self.p.add_comment_source(METHOD, 15, "一")
        self.p.reply("C001", "好", "agent")
        c = self.p.edit_comment("C001", "一（改）")
        self.assertEqual((c["body"], c["version"]), ("一（改）", 2))
        with self.assertRaises(ProofTeXError):
            self.p.edit_comment("C001", " ")
        self.p.delete_comment("C001")
        self.assertEqual(self.p.list_comments()["comments"], [])
        self.assertEqual(self.p.add_comment_general("二")["id"], "C002")  # 编号不重用

    def test_comment_on_older_build(self):
        """写批注期间出现新的编译：仍按作者当时看到的那一版定位。"""
        old = self.p.latest_build()["id"]
        self.t.edit(METHOD, lambda s: "\n\n" + s)
        self.p.build()
        c = self.p.add_comment_pdf(1, [[126, 637, 470, 647]], "x", "The improvement is consistent", old)
        self.assertEqual(c["anchor"]["line_start"], 17)

    def test_source_digest(self):
        a = self.p.source_digest()
        self.assertEqual(a, self.p.source_digest())
        self.assertEqual(json.loads(self.p.latest_build()["issues"])["source"], a)
        self.t.edit(METHOD, lambda s: s + "\n% x\n")
        self.assertNotEqual(a, self.p.source_digest())


class ParseTest(unittest.TestCase):
    def test_error_shows_source_and_skips_launcher(self):
        out = ("./a.tex:9: Missing $ inserted.\r\n<inserted text> \r\n   $\r\nl.9 Here p_\r\n      \\theta\r\n"
               "...ogram Files (x86)\\texlive\\2026\\bin\\windows\\runscript.tlu:933: command failed with exit code 12:\r\n")
        self.assertEqual(parse_errors(out), [{"file": "a.tex", "line": 9, "message": "Missing $ inserted.", "near": "Here p_"}])

    def test_errors_and_undefined(self):
        out = "junk\n./sections/a b.tex:12: Undefined control sequence.\nl.12 \\foo\nD:\\x\n"
        long = "./sections/method.tex:5: LaTeX Error: \\begin{equation} on input line 3 ended by"
        self.assertEqual(len(long), 79)  # TeX 在这里折行
        self.assertEqual(parse_errors(long + "\n \\end{equaton}.\n\nSee the LaTeX manual")[0]["message"], long.split(": ", 1)[1] + " \\end{equaton}.")
        self.assertEqual(parse_errors("./main.tex:3: Missing $ inserted.\n" + out)[0],
                         {"file": "main.tex", "line": 3, "message": "Missing $ inserted."})
        log = "LaTeX Warning: Citation `smith2020' on page 1 undefined on input line 3.\n" \
              "LaTeX Warning: Reference `fig:x' on page 2 undefined on input line 9.\n"
        self.assertEqual(parse_undefined(log), [{"kind": "citation", "key": "smith2020"},
                                                {"kind": "reference", "key": "fig:x"}])

    def test_failures_without_a_line_number(self):
        """TeX 没有给出行号的失败，也要说得出原因，能指到源码的就指到源码。"""
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "main.tex").write_text("\\documentclass{article}\n\\usepackage{amsmath, fontspec}\n\\setmainfont{No Such Font}\n\\begin{document}\nFine. \\textbf{It is very\n  good \\par and so on.\n"
                                           "% \\textbf{It is very good\n\\end{document}\n", encoding="utf-8")
            (root / "bib").mkdir()
            (root / "bib/refs.bib").write_text("@article{a,\n title={T}\n year=2020}\n", encoding="utf-8")
            find = lambda out, main="main.tex": find_errors(out, root, main, ["bib/refs.bib", "main.tex"])
            ended = "! File ended while scanning use of \\textbf .\r\n<inserted text> \r\n"
            self.assertEqual(find("Runaway argument?\r\n{It is very good \\par and so on. \\end {document} \r\n" + ended),
                             [{"file": "main.tex", "line": 5, "message": "File ended while scanning use of \\textbf .", "near": "Fine. \\textbf"}])
            self.assertEqual(find(ended)[0]["file"], None)
            (root / "part.tex").write_text("One.\nWe \\emph{follow the rule.\n", encoding="utf-8")
            inner = "Runaway argument?\n{follow the rule. \n./main.tex:5: File ended while scanning use of \\emph .\n<inserted text> \n"
            self.assertEqual([(e["file"], e["line"]) for e in find_errors(inner, root, "main.tex", ["main.tex", "part.tex"])], [("part.tex", 2)])
            locked = [{"file": None, "line": None, "message": "I can't write on file `main.pdf'."}]
            self.assertEqual(find('xdvipdfmx:fatal: Unable to open "build/main.pdf".\n'), locked)
            self.assertEqual(find("./main.tex:8: I can't write on file `main.pdf'.\n./main.tex:8: Emergency stop.\n"), locked)
            self.assertEqual(find("I was expecting a `,' or a `}'---line 3 of file refs.bib\n")[0], {"file": "bib/refs.bib", "line": 3, "message": "I was expecting a `,' or a `}'"})
            biber = "INFO - Found BibTeX data source 'bib/refs.bib'\nERROR - BibTeX subsystem: C:\\Temp\\x_58672.utf8, line 3, syntax error: found \"year\", expected end of entry\nINFO - ERRORS: 1\n"
            self.assertEqual([(e["file"], e["line"]) for e in find(biber)], [("bib/refs.bib", 3)])
            self.assertEqual(find("ERROR - Cannot find 'x.bib'!\n")[0], {"file": None, "line": None, "message": "Cannot find 'x.bib'!"})
            font = "./main.tex:4: Package fontspec Error: \r\n(fontspec)                The font \"No Such Font\" cannot be found; this\r\n(fontspec)                may be a bug.\r\n\r\nl.4 \\begin\r\n"
            self.assertEqual((find(font)[0]["line"], find(font)[0]["message"]), (3, 'Package fontspec Error: The font "No Such Font" cannot be found; this may be a bug.'))
            engine = "d:/Program Files (x86)/texlive/fontspec/fontspec.sty:101: Fatal Package fontspec Error: The fontspec package requires either XeTeX or\r\n(fontspec)                      LuaTeX.\r\n"
            self.assertEqual((find(engine)[0]["file"], find(engine)[0]["line"]), ("main.tex", 2))
            self.assertIn("XeTeX or LuaTeX", find(engine)[0]["message"])
            stop = "! Emergency stop.\n<*> main.tex\n"
            self.assertEqual(find(stop)[0]["message"], "Emergency stop: no legal \\end found.")
            (root / "short.tex").write_text("\\begin{document}\nText\n\n", encoding="utf-8")
            self.assertEqual(find(stop, "short.tex"), [{"file": "short.tex", "line": 2, "message": "Missing \\end{document}."}])
            self.assertEqual(find("运行超时（600s）")[0]["message"], "运行超时（600s）")
            self.assertEqual(find("Latexmk: Errors, so I did not complete making targets\n"), [])

    def test_headings(self):
        src = "% \\section{no}\n\\section{A \\textbf{b}\\label{s}}\ntext\n\\subsection*{C}\n"
        self.assertEqual(find_headings(src), [(1, "A b", 2), (2, "C", 4)])


if __name__ == "__main__":
    unittest.main()
