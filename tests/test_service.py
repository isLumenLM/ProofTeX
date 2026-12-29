import io
import json
import os
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from prooftex import build as bld
from prooftex.cli import main
from prooftex.errors import ProofTeXError
from prooftex.paths import safe_rel
from prooftex.service import Project
from tests.helpers import TempProject

TARGET = "The improvement is consistent across all three synthetic datasets."
DUP = "Our method significantly improves accuracy."


def add_target(p):
    return p.add_comment_pdf(1, [[126, 637, 470, 647]], "请核对数据集数量", TARGET)


def add_dup(p):
    return p.add_comment_pdf(1, [[126, 620, 480, 629]], "弱化结论", DUP)


class WorkflowTest(unittest.TestCase):
    def test_comment_from_pdf_and_agent_cycle(self):
        with TempProject() as t:
            p = Project(t.root)
            self.assertEqual(t.fake_build(p)["build"]["status"], "ok")
            c = add_target(p)
            a = c["anchor"]
            self.assertEqual((c["id"], a["file"], a["line_start"], a["locate_status"]),
                             ("C001", "sections/method.tex", 15, "ok"))
            self.assertEqual(a["source_text"], TARGET)
            self.assertAlmostEqual(a["rects_norm"][0][0], 126 / 612, places=4)
            self.assertIn(TARGET, [e["text"] for e in c["excerpt"]])
            self.assertTrue(c["actionable"])

            p.claim("C001", 1, "codex")
            with self.assertRaises(ProofTeXError) as e:
                p.submit("C001", 1, "stale")
            self.assertEqual(e.exception.code, "stale_version")
            p.reply("C001", "已改为 both", "agent", "codex")  # Agent 回复不改变版本
            r1 = p.submit("C001", 2, "three -> both", agent="codex")
            r2 = p.submit("C001", 2, "three -> both", agent="codex")
            self.assertEqual((r1["duplicate"], r2["duplicate"]), (False, True))
            self.assertEqual(len(r2["submissions"]), 1)
            self.assertEqual(r2["status"], "awaiting_review")

            p.reject("C001", "中文句也要改")
            self.assertEqual(p.get_comment("C001")["status"], "needs_rework")
            p.submit("C001", 4, "中英文都改了")
            self.assertEqual(p.resolve("C001")["status"], "resolved")

    def test_undo_brings_back_what_the_author_closed_or_deleted(self):
        """解决、确认、删除都不先问，所以都要能撤销：状态、位置和往来原样回来。"""
        with TempProject() as t:
            p = Project(t.root)
            t.fake_build(p)
            a, b = add_target(p)["id"], add_dup(p)["id"]
            p.reply(a, "已改为 both", "agent", "codex")
            p.agent_result(b, "语气弱了一些", True)
            before = [p.get_comment(x) for x in (a, b)]
            p.resolve_many([a, b])
            self.assertEqual([p.get_comment(x)["status"] for x in (a, b)], ["resolved", "resolved"])
            p.undo_close([a, b])
            self.assertEqual([p.get_comment(x)["status"] for x in (a, b)], ["pending", "awaiting_review"])
            p.delete_comment(a)
            with self.assertRaises(ProofTeXError):
                p.get_comment(a)
            p.undo_close([a])
            c = p.get_comment(a)
            self.assertEqual((c["status"], c["body"], c["anchor"]["rects"], [r["text"] for r in c["replies"]]),
                             ("pending", before[0]["body"], before[0]["anchor"]["rects"], ["已改为 both"]))
            self.assertEqual(p.add_comment_general("新的一条")["id"], "C003")  # 编号不重用
            p.undo_close([a])  # 已经在了：不做什么
            p.delete_comment(a)
            p.delete_comment(b)
            with self.assertRaises(ProofTeXError) as e:  # 只留最近删的那一条
                p.undo_close([a])
            self.assertEqual(e.exception.code, "comment_not_found")
            p.undo_close([b])
            self.assertEqual(p.get_comment(b)["status"], "awaiting_review")

    def test_resolving_many_is_all_or_nothing(self):
        with TempProject() as t:
            p = Project(t.root)
            t.fake_build(p)
            a = add_target(p)["id"]
            with self.assertRaises(ProofTeXError):
                p.resolve_many([a, "C999"])
            self.assertEqual(p.get_comment(a)["status"], "pending")

    def test_outline_has_the_printed_numbers(self):
        """左侧章节用排版出来的编号：取自辅助文件，标题对得上才算；带星号的没有编号。"""
        with TempProject() as t:
            p = Project(t.root)
            aux = "\\relax\n\\@writefile{toc}{\\contentsline {section}{\\numberline {1}Introduction}{1}{section.1}\\protected@file@percent }\n\\@input{sections/method.aux}\n"
            (t.root / "build" / "main.aux").write_text(aux, encoding="utf-8")
            (t.root / "build" / "sections").mkdir(exist_ok=True)
            (t.root / "build" / "sections" / "method.aux").write_text("\\@writefile{toc}{\\contentsline {section}{\\numberline {\\textup {2}}Method}{1}{section.2}}\n\\@input{main.aux}\n", encoding="utf-8")
            t.fake_build(p)
            (t.root / "build" / "main.aux").unlink()  # 编译时就记下了，之后清掉辅助文件也不影响
            heads = p.outline(p.latest_build()["id"])
            self.assertEqual([(h["title"].split()[0], h["no"]) for h in heads], [("Introduction", "1"), ("Method", "2")])

    def test_outline_reads_one_column_after_the_other(self):
        """双栏：先左栏从上到下，再右栏，不是谁高谁在前；编号照这个次序去对。"""
        with TempProject() as t:
            p = Project(t.root)
            t.fake_build(p)
            st = p._synctex(p.latest_build(), None)
            want, spots = [], iter([(1, 320.0, 90.0), (1, 60.0, 400.0)])
            with mock.patch.object(type(st), "heading", lambda self, rel, line: next(spots, (2, 60.0, 80.0 + line))):
                want = p.outline(p.latest_build()["id"])
            self.assertEqual([(h["page"], h["x"]) for h in want][:2], [(1, 60.0), (1, 320.0)])
            self.assertTrue(all(h["page"] == 2 for h in want[2:]))

    def test_numbers_follow_the_order_of_headings(self):
        from prooftex.service import _numbered
        heads = [{"level": 1, "title": t} for t in ("Setup", "Notes", "Setup")]
        toc = [["section", "1", "Setup"], ["section", "", "Notes"], ["section", "3", "Setup"]]
        self.assertEqual([h["no"] for h in _numbered(heads, toc)], ["1", "", "3"])
        self.assertEqual([h["no"] for h in _numbered([{"level": 1, "title": "Other"}], toc)], [""])

    def test_duplicate_sentence_maps_to_selected_occurrence(self):
        with TempProject() as t:
            p = Project(t.root)
            t.fake_build(p)
            a = add_dup(p)["anchor"]
            self.assertEqual((a["file"], a["line_start"]), ("sections/method.tex", 12))

    def test_deleted_sentence_needs_confirm_not_jump_to_other_file(self):
        with TempProject() as t:
            p = Project(t.root)
            t.fake_build(p)
            add_dup(p)
            add_target(p)
            t.edit("sections/method.tex", lambda s: s.replace(DUP + "\n", "", 1))
            summary = p.refresh_anchors()
            self.assertEqual(summary["needs_confirm"], 1)
            c = p.get_comment("C001")
            self.assertEqual(c["anchor"]["locate_status"], "needs_confirm")
            self.assertEqual(c["anchor"]["line_start"], 12)  # 保留旧位置
            self.assertFalse(c["actionable"])
            self.assertIn({"file": "sections/intro.tex", "line": 8}, [
                {"file": x.get("file"), "line": x["line"]} for x in c["anchor"]["candidates"]])
            with self.assertRaises(ProofTeXError) as e:
                p.claim("C001", 1)
            self.assertEqual(e.exception.code, "anchor_needs_confirm")
            # 目标句随删除上移一行
            self.assertEqual(p.get_comment("C002")["anchor"]["line_start"], 14)
            # 作者手动确认后恢复可处理
            c = p.confirm_anchor("C001", "sections/intro.tex", 8)
            self.assertEqual((c["anchor"]["locate_status"], c["version"]), ("ok", 2))
            self.assertTrue(c["actionable"])

    def test_comment_on_stale_pdf_migrates_to_current_source(self):
        with TempProject() as t:
            p = Project(t.root)
            t.fake_build(p)
            t.edit("sections/method.tex", lambda s: s.replace("The loss", "% note\n% note\nThe loss", 1))
            a = add_target(p)["anchor"]
            self.assertEqual((a["line_start"], a["locate_status"]), (17, "ok"))
            cur = (t.root / "sections/method.tex").read_text(encoding="utf-8")
            self.assertEqual(cur[a["char_start"]:a["char_end"]], TARGET)

    def test_failed_build_keeps_last_success(self):
        with TempProject() as t:
            p = Project(t.root)
            ok = t.fake_build(p)
            bad = t.fake_build(p, code=1)
            self.assertEqual(bad["build"]["status"], "failed")
            self.assertEqual(bad["showing_build"], ok["build"]["id"])
            self.assertEqual(p.latest_build()["id"], ok["build"]["id"])

    def test_locating_uses_build_snapshot_not_overwritten_outputs(self):
        with TempProject() as t:
            p = Project(t.root)
            ok = t.fake_build(p)
            (t.root / "build" / "main.synctex.gz").write_bytes(b"garbage from failed run")
            (t.root / "build" / "main.pdf").write_bytes(b"%PDF-broken")
            t.fake_build(p, code=1)
            self.assertEqual(add_target(p)["anchor"]["line_start"], 15)
            self.assertTrue(p.pdf_path().read_bytes().startswith(b"%PDF-1"))
            self.assertEqual(p.pdf_path().parent.name, str(ok["build"]["id"]))

    def test_file_changed_during_build_is_not_trusted(self):
        with TempProject() as t:
            p = Project(t.root)

            def run(cfg, root, timeout=600):
                t.edit("sections/method.tex", lambda s: s + "\n% saved during build\n")
                for name in ("main.pdf", "main.synctex.gz"):
                    os.utime(root / "build" / name, None)
                return 0, "ok", "fake"
            with mock.patch("prooftex.build.run", side_effect=run):
                p.build()
            with self.assertRaises(ProofTeXError) as e:
                add_target(p)
            self.assertEqual(e.exception.code, "build_source_unknown")
            # 未被修改的文件仍可正常批注
            c = p.add_comment_pdf(1, [[126, 431, 480, 441]], "x", DUP)
            self.assertEqual(c["anchor"]["file"], "sections/intro.tex")

    def test_region_comment_on_figure(self):
        with TempProject() as t:
            p = Project(t.root)
            t.fake_build(p)
            c = p.add_comment_pdf(2, [[240, 240, 360, 340]], "图太小")
            self.assertEqual((c["anchor"]["kind"], c["anchor"]["line_start"]), ("region", 35))

    def test_objects_and_object_comment(self):
        with TempProject() as t:
            p = Project(t.root)
            t.fake_build(p)
            objs = {o["kind"]: o for o in p.objects()}
            self.assertEqual((objs["equation"]["page"], objs["table"]["page"], objs["figure"]["page"]), (1, 2, 2))
            fig = objs["figure"]
            c = p.add_comment_object(fig["page"], fig["bbox"], "图太小", fig["file"], fig["line_start"], fig["line_end"])
            a = c["anchor"]
            self.assertEqual((a["kind"], a["line_start"], a["line_end"]), ("region", 33, 38))
            self.assertTrue(a["source_text"].startswith("\\begin{figure}"))

    def test_prose_filed_under_a_formula_is_put_right(self):
        """以前双栏稿的公式外框会占满整页，选中的正文记成了公式：下次编译时改回来；公式里选的、拿不准的不动。"""
        with TempProject() as t:
            p = Project(t.root)
            t.fake_build(p)
            o = next(o for o in p.objects() if o["kind"] == "equation")
            at = (o["page"], o["bbox"], "改一改", o["file"], o["line_start"], o["line_end"])
            p.add_comment_object(*at, text="widely used as teach- ing")
            p.add_comment_object(*at, text="1 N")
            p.add_comment_object(*at, text="words that are nowhere in this manuscript")
            wrong = p.add_comment_object(*at, text="widely used as teaching examples")
            p.refresh_anchors()
            a = p.get_comment(wrong["id"])["anchor"]
            self.assertEqual((a["kind"], a["file"], a["source_text"], a["locate_status"]), ("text", "sections/intro.tex", "widely used as teaching examples", "ok"))
            self.assertEqual((a["page"], a["build_id"]), (1, p.latest_build()["id"]))
            self.assertEqual([p.get_comment(f"C00{i}")["anchor"]["kind"] for i in (1, 2, 3)], ["region"] * 3)

    def test_part_of_formula(self):
        from prooftex.prompt import build_prompt
        with TempProject() as t:
            p = Project(t.root)
            t.fake_build(p)
            o = next(o for o in p.objects() if o["kind"] == "equation")
            c = p.add_comment_object(o["page"], o["bbox"], "N 是什么", o["file"], o["line_start"], o["line_end"], text="1 N")
            a = c["anchor"]
            self.assertEqual((a["kind"], a["line_start"], a["line_end"], a["selected_text"], a["locate_status"]), ("region", 5, 8, "1 N", "ok"))
            out = build_prompt(p, [c])
            self.assertIn("\\begin{equation}", out)
            self.assertIn("可能打乱）：1 N", out)
            c["anchor"].update(kind="text", selected_text="The loss is defined as 〔公式〕", source_text="The loss is defined as\n\\begin{equation} x \\end{equation}")
            out = build_prompt(p, [c])
            self.assertNotIn("〔公式〕", out)
            self.assertIn("\\begin{equation} x", out)

    def test_find_objects_dollars(self):
        from prooftex.service import find_objects
        self.assertEqual(find_objects("a \\$5 and $x$ text\n$$\ny\n$$\n$$z$$\n$a$$b$\n"),
                         [("equation", "$$", 2, 4), ("equation", "$$", 5, 5)])

    def test_find_objects_ignores_comments_and_nesting(self):
        from prooftex.service import find_objects
        src = "% \\begin{figure}\n\\begin{figure}\n\\begin{equation}x\\end{equation}\n\\end{figure}\n\\[ y \\]\n"
        self.assertEqual(find_objects(src), [("figure", "figure", 2, 4), ("equation", "\\[", 5, 5)])

    def test_find_objects_line_break_spacing_is_not_math(self):
        from prooftex.service import find_objects
        src = "\\newcommand{\\a}{x \\\\[-.1em] y}\n\\begin{table*}\na \\\\[2pt]\n\\end{table*}\n\\begin{equation}\nx\n\\end{equation}\n"
        self.assertEqual(find_objects(src), [("table", "table*", 2, 4), ("equation", "equation", 5, 7)])
        # 公式里不能有空行：没配对的开头不会一直连到后面的公式
        self.assertEqual(find_objects("a \\[\n\ntext\n\ntext $$\n\nmore\n\\[ x \\]\n$$ y $$\n"), [("equation", "\\[", 8, 8), ("equation", "$$", 9, 9)])
        # 未配对的开头不影响后面
        self.assertEqual(find_objects("\\begin{table}\n\\[\n\\end{table}\n"), [("table", "table", 1, 3)])

    def test_data_dir_outside_project(self):
        with TempProject() as t:
            p = Project(t.root)
            self.assertFalse(Path(p.data_dir).resolve().is_relative_to(t.root.resolve()))
            self.assertEqual(list(t.root.rglob("*.db")), [])


class BuildArgsTest(unittest.TestCase):
    def test_untrusted_ignores_project_latexmkrc(self):
        with TempProject() as t:
            args = bld.latexmk_args(bld.BuildConfig(), t.root)
            self.assertIn("-norc", args)
            self.assertNotIn("-r", args)
            self.assertIn("-no-shell-escape", args)
            self.assertIn("-synctex=1", args)
            args = bld.latexmk_args(bld.BuildConfig(trusted=True), t.root)
            self.assertEqual(args[1:3], ["-r", "latexmkrc"])
            self.assertIn("-no-shell-escape", args)
            (t.root / "fig.eps").write_text("%!PS", encoding="utf-8")
            eps = bld.latexmk_args(bld.BuildConfig(), t.root)
            self.assertNotIn("-no-shell-escape", eps)
            self.assertIn("-latexoption=-shell-restricted", eps)

    def test_remote_command_quotes_windows_paths(self):
        with TempProject() as t:
            env = {"PROOFTEX_REMOTE_HOST": "win", "PROOFTEX_PATH_MAP": f"{t.tmp.as_posix()}=D:\\My Papers"}
            with mock.patch.dict(os.environ, env), mock.patch("subprocess.run") as run:
                run.return_value = mock.Mock(returncode=0, stdout=b"", stderr=b"")
                _, _, desc = bld.run(bld.BuildConfig(), t.root)
            argv = run.call_args[0][0]
            self.assertEqual(argv[:4], ["ssh", "-o", "BatchMode=yes", "win"])
            self.assertTrue(argv[4].startswith('cd /d "D:\\My Papers\\paper" && set "max_print_line=1000" && latexmk -norc'))


class PathSafetyTest(unittest.TestCase):
    def test_rejects_escape_and_absolute(self):
        with TempProject() as t:
            for bad in ("../x.tex", "/etc/passwd", "C:\\Windows\\x", "sections/../../x"):
                with self.assertRaises(ProofTeXError, msg=bad):
                    safe_rel(t.root, bad)
            self.assertEqual(safe_rel(t.root, "sections\\intro.tex"), "sections/intro.tex")

    def test_rejects_symlink_outside(self):
        with TempProject() as t:
            outside = t.tmp / "secret.tex"
            outside.write_text("secret")
            link = t.root / "link.tex"
            try:
                link.symlink_to(outside)
            except OSError:
                self.skipTest("无法创建符号链接")
            with self.assertRaises(ProofTeXError):
                safe_rel(t.root, "link.tex")


class CliTest(unittest.TestCase):
    def run_cli(self, *args):
        buf = io.StringIO()
        with redirect_stdout(buf):
            code = main(list(args))
        return code, json.loads(buf.getvalue())

    def test_json_errors_and_list(self):
        with TempProject() as t:
            code, out = self.run_cli("comments", "get", "C999", "--project", str(t.root))
            self.assertEqual((code, out["ok"], out["error"]["code"]), (2, False, "comment_not_found"))
            code, out = self.run_cli("author", "add", "--project", str(t.root), "--file",
                                     "sections/method.tex", "--line", "15", "--body", "x")
            self.assertEqual((code, out["anchor"]["source_text"]), (0, TARGET))
            code, out = self.run_cli("comments", "list", "--project", str(t.root), "--status", "pending", "--json")
            self.assertEqual([c["id"] for c in out["comments"]], ["C001"])
            self.assertIn("notice", out)


if __name__ == "__main__":
    unittest.main()
