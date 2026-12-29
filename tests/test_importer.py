import http.client
import io
import json
import os
import shutil
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from prooftex import cli, importer
from prooftex.errors import ProofTeXError
from prooftex.server import make_server
from prooftex.service import Project
from tests.helpers import FIXTURE, TempProject

DOC = "\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n"


class Tmp:
    def __enter__(self):
        self.dir = Path(tempfile.mkdtemp(prefix="prooftex-imp-")).resolve()
        self._env = mock.patch.dict(os.environ, {"PROOFTEX_HOME": str(self.dir / "home")})
        self._env.start()
        return self

    def __exit__(self, *_):
        self._env.stop()
        shutil.rmtree(self.dir, ignore_errors=True)

    def write(self, rel, text):
        f = self.dir / "paper" / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(text, encoding="utf-8", newline="")
        return f


class DetectTest(unittest.TestCase):
    def test_prefers_top_level_main_over_subfiles_and_standalone(self):
        with Tmp() as t:
            t.write("paper.tex", "\\documentclass{article}\n\\begin{document}\n\\input{sec/a}\n\\end{document}\n")
            t.write("sec/a.tex", "Body.\n")
            t.write("figs/plot.tex", "\\documentclass{standalone}\n\\begin{document}x\\end{document}\n")
            t.write("old/draft.tex", DOC)
            d = importer.detect(t.dir / "paper")
            self.assertEqual(d["main"], "paper.tex")
            self.assertFalse(d["ambiguous"])
            self.assertEqual(d["engine"], "pdflatex")

    def test_commented_documentclass_is_ignored(self):
        with Tmp() as t:
            t.write("notes.tex", "% \\documentclass{article}\n% \\begin{document}\n")
            t.write("a/real.tex", DOC)
            self.assertEqual(importer.detect(t.dir / "paper")["main"], "a/real.tex")

    def test_own_leftovers_are_not_the_paper(self):
        """以前排过修订稿的文件夹改名后重新打开：编译输出里那份改写过的源文件不能当成主文件，输出目录也还是原来的。"""
        with Tmp() as t:
            for top in ("", "build/prooftex-rev/"):
                t.write(top + "main.tex", DOC)
                for i in range(4):
                    t.write(f"{top}sections/s{i}.tex", "% !TEX root = ../main.tex\n文字")
            t.write("build/prooftex-rev/preamble.txt", "x")
            t.write("build/main.pdf", "x")
            d = importer.detect(t.dir / "paper")
            self.assertEqual((d["main"], d["candidates"], d["ambiguous"], d["out_dir"]), ("main.tex", ["main.tex"], False, "build"))

    def test_two_equal_candidates_are_ambiguous(self):
        with Tmp() as t:
            t.write("a.tex", DOC)
            t.write("b.tex", DOC)
            d = importer.detect(t.dir / "paper")
            self.assertTrue(d["ambiguous"])
            self.assertEqual(sorted(d["candidates"]), ["a.tex", "b.tex"])

    def test_tex_root_magic_points_to_main(self):
        with Tmp() as t:
            t.write("a.tex", DOC)
            t.write("b.tex", DOC)
            t.write("chap.tex", "% !TEX root = b.tex\nText.\n")
            d = importer.detect(t.dir / "paper")
            self.assertEqual(d["main"], "b.tex")

    def test_no_main_reports_tex_files(self):
        with Tmp() as t:
            t.write("x.tex", "just text\n")
            with self.assertRaises(ProofTeXError) as cm:
                importer.detect(t.dir / "paper")
            self.assertEqual(cm.exception.code, "no_main")

    def test_engine_guess(self):
        g = lambda body: importer.guess_engine(body)[0]
        self.assertEqual(g("\\documentclass{ctexart}\n"), "xelatex")
        self.assertEqual(g("\\documentclass{article}\n\\usepackage[UTF8]{ctex}\n"), "xelatex")
        self.assertEqual(g("\\documentclass{article}\n\\usepackage{luatexja}\n"), "lualatex")
        self.assertEqual(g("% !TEX program = lualatex\n\\documentclass{article}\n"), "lualatex")
        self.assertEqual(g("\\documentclass{article}\n% \\usepackage{fontspec}\n"), "pdflatex")
        self.assertEqual(g("\\documentclass{IEEEtran}\n\\usepackage{amsmath,graphicx}\n"), "pdflatex")

    def test_out_dir_avoids_authors_own_build_folder(self):
        with Tmp() as t:
            t.write("main.tex", DOC)
            self.assertEqual(importer.choose_out_dir(t.dir / "paper"), "build")
            t.write("build/main.aux", "")
            self.assertEqual(importer.choose_out_dir(t.dir / "paper"), "build")
            t.write("build/make.sh", "echo")
            self.assertEqual(importer.choose_out_dir(t.dir / "paper"), ".prooftex-build")


def make_zip(entries: dict[str, str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, text in entries.items():
            z.writestr(name, text)
    return buf.getvalue()


class ZipTest(unittest.TestCase):
    def test_strips_single_top_folder_and_skips_macosx(self):
        with Tmp() as t:
            zp = t.dir / "x.zip"
            zp.write_bytes(make_zip({"proj/main.tex": DOC, "proj/sec/a.tex": "A", "__MACOSX/proj/._main.tex": "junk"}))
            dest = importer.import_zip(zp, t.dir / "out")
            self.assertTrue((dest / "main.tex").is_file())
            self.assertTrue((dest / "sec" / "a.tex").is_file())
            self.assertFalse((dest / "__MACOSX").exists())

    def test_flat_zip_kept_as_is(self):
        with Tmp() as t:
            zp = t.dir / "x.zip"
            zp.write_bytes(make_zip({"main.tex": DOC, "sec/a.tex": "A"}))
            dest = importer.import_zip(zp, t.dir / "out")
            self.assertTrue((dest / "sec" / "a.tex").is_file())

    def test_rejects_path_traversal(self):
        for bad in ("../evil.tex", "/abs.tex", "C:/x.tex", "a/../../evil.tex"):
            with self.subTest(bad=bad), Tmp() as t:
                zp = t.dir / "x.zip"
                zp.write_bytes(make_zip({"main.tex": DOC, bad: "x"}))
                with self.assertRaises(ProofTeXError) as cm:
                    importer.import_zip(zp, t.dir / "out")
                self.assertEqual(cm.exception.code, "zip_unsafe")
                self.assertFalse((t.dir / "evil.tex").exists())

    def test_refuses_non_empty_destination_and_bad_zip(self):
        with Tmp() as t:
            zp = t.dir / "x.zip"
            zp.write_bytes(make_zip({"main.tex": DOC}))
            (t.dir / "out").mkdir()
            (t.dir / "out" / "keep.txt").write_text("mine")
            with self.assertRaises(ProofTeXError) as cm:
                importer.import_zip(zp, t.dir / "out")
            self.assertEqual(cm.exception.code, "dest_not_empty")
            (t.dir / "bad.zip").write_bytes(b"not a zip")
            with self.assertRaises(ProofTeXError) as cm:
                importer.import_zip(t.dir / "bad.zip", t.dir / "out2")
            self.assertEqual(cm.exception.code, "bad_zip")


class OpenTest(unittest.TestCase):
    def test_open_configures_once_and_remembers(self):
        with Tmp() as t:
            t.write("thesis.tex", "\\documentclass{ctexbook}\n\\begin{document}\n中文\n\\end{document}\n")
            res = importer.open_project(t.dir / "paper")
            self.assertEqual(res["project"]["main"], "thesis.tex")
            self.assertEqual(res["project"]["engine"], "xelatex")
            self.assertFalse(res["configured_before"])
            # 作者改过配置后，再次打开不覆盖
            importer.open_project(t.dir / "paper", engine="lualatex")
            res = importer.open_project(t.dir / "paper")
            self.assertTrue(res["configured_before"])
            self.assertEqual(res["project"]["engine"], "lualatex")
            self.assertEqual(importer.recent()[0]["path"], str((t.dir / "paper").resolve()))

    def test_renamed_folder_keeps_its_comments(self):
        """文件夹改名或挪走后重新打开：批注、定稿标记都接过来，原来的那份数据留着。"""
        with TempProject() as t:
            importer.open_project(t.root, "main.tex")
            p = Project(t.root)
            t.fake_build(p)
            p.add_comment_general("改名之前写的")
            p._set_meta("deadline", "2027-01-15")
            p.conn.close()
            other = t.tmp / "同一个模板的另一篇"
            other.mkdir()
            (other / "main.tex").write_text("\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n完全不同的一篇，和原来的那份没有一句相同的话。\n\\end{document}\n", encoding="utf-8")
            copy = t.tmp / "复制出来的"
            shutil.copytree(t.root, copy)
            self.assertIsNone(importer.open_project(copy)["moved_from"])  # 原来的还在：是另一份稿件
            shutil.rmtree(copy)
            importer.forget(copy)
            new = t.tmp / "别处" / "改名以后"
            new.parent.mkdir()
            t.root.rename(new)
            self.assertIsNone(importer.open_project(other)["moved_from"])
            (new / "sections" / "intro.tex").write_text((new / "sections" / "intro.tex").read_text(encoding="utf-8") + "\n挪走以后又写了一段新的内容，不影响认出它。\n", encoding="utf-8")
            res = importer.open_project(new)
            self.assertEqual((res["moved_from"], res["configured_before"], res["project"]["main"]), (str(t.root), True, "main.tex"))
            q = Project(new)
            self.addCleanup(q.conn.close)
            self.assertEqual([c["body"] for c in q.list_comments()["comments"]], ["改名之前写的"])
            self.assertEqual((q._meta("deadline"), q._meta("root")), ("2027-01-15", str(new)))
            self.assertTrue(q.pdf_path().read_bytes().startswith(b"%PDF"))
            paths = [r["path"] for r in importer.remembered()]
            self.assertIn(str(new), paths)
            self.assertNotIn(str(t.root), paths)
            self.assertIsNone(importer.open_project(new)["moved_from"])  # 只接一次
            again = t.tmp / "又改名"
            q.conn.close()
            new.rename(again)
            shutil.copytree(again, t.tmp / "示例")
            self.assertIsNone(importer.open_project(t.tmp / "示例", fresh=True)["moved_from"])  # 重新打开示例稿件时，不要把删掉的那份接回来
            importer.forget(new)  # 不在“最近打开”里也认得出，如把备份的数据恢复到另一台电脑
            self.assertEqual(importer.open_project(again)["moved_from"], str(new))

    def test_cli_import_zip(self):
        with Tmp() as t:
            zp = t.dir / "overleaf.zip"
            zp.write_bytes(make_zip({"main.tex": DOC}))
            buf = io.StringIO()
            with mock.patch("sys.stdout", buf):
                code = cli.main(["import", str(zp), "--to", str(t.dir / "imported")])
            out = json.loads(buf.getvalue())
            self.assertEqual(code, 0, out)
            self.assertEqual(out["project"]["main"], "main.tex")
            self.assertTrue((t.dir / "imported" / "main.tex").is_file())


class ServerImportTest(unittest.TestCase):
    def setUp(self):
        self.t = Tmp().__enter__()
        self.httpd, self.app = make_server(None, 0)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.t.__exit__(None, None, None)

    def req(self, method, path, body=None, raw=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.app.port, timeout=10)
        headers = {"Host": f"127.0.0.1:{self.app.port}", "X-ProofTeX-Token": self.app.token}
        data = raw
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        elif raw is not None:
            headers["Content-Type"] = "application/zip"
        conn.request(method, path, body=data, headers=headers)
        r = conn.getresponse()
        out = json.loads(r.read())
        conn.close()
        return r.status, out

    def test_starts_without_project_then_opens_folder(self):
        st, s = self.req("GET", "/api/state")
        self.assertEqual((st, s["project"]), (200, None))
        st, s = self.req("POST", "/api/build", {})
        self.assertEqual(s["error"]["code"], "no_project")
        paper = self.t.dir / "paper"
        shutil.copytree(FIXTURE, paper)
        st, s = self.req("POST", "/api/projects/open", {"path": f'"{paper}"'})  # 资源管理器“复制路径”带引号
        self.assertEqual(st, 200, s)
        self.assertEqual(s["project"]["main"], "main.tex")
        self.assertEqual(s["detected"]["engine"], "xelatex")
        st, s = self.req("GET", "/api/state")
        self.assertEqual(s["project"]["name"], "paper")
        st, s = self.req("GET", "/api/projects")
        self.assertEqual(s["recent"][0]["path"], str(paper.resolve()))
        st, s = self.req("POST", "/api/projects/config", {"engine": "lualatex"})
        self.assertEqual(s["project"]["engine"], "lualatex")
        st, s = self.req("POST", "/api/projects/open", {"path": str(self.t.dir / "nope")})
        self.assertEqual(s["error"]["code"], "project_not_found")

    def test_upload_zip(self):
        data = make_zip({"proj/main.tex": DOC, "proj/refs.bib": ""})
        dest = self.t.dir / "unzipped"
        st, s = self.req("POST", f"/api/projects/import-zip?name=proj.zip&dest={dest}", raw=data)
        self.assertEqual(st, 200, s)
        self.assertEqual(Path(s["imported_to"]), dest.resolve())
        self.assertEqual(s["project"]["main"], "main.tex")
        self.assertEqual(self.app.project_path, str(dest.resolve()))
        st, s = self.req("POST", f"/api/projects/import-zip?name=proj.zip&dest={dest}", raw=data)
        self.assertEqual(s["error"]["code"], "dest_not_empty")
        self.assertEqual(len(list((self.t.dir / "home" / "tmp").iterdir())), 0)  # 临时上传文件已删除


if __name__ == "__main__":
    unittest.main()
