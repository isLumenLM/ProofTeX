"""稿件文件正被别的程序占用时：等一等再写；写不成就不动稿件、不留临时文件，并说清楚原因。"""
import os
import threading
import unittest
from unittest import mock

from prooftex import edit
from prooftex.errors import ProofTeXError
from prooftex.service import Project
from tests.helpers import TempProject

MAIN, METHOD = "main.tex", "sections/method.tex"


class BusyFileCase(unittest.TestCase):
    def setUp(self):
        self.t = TempProject().__enter__()
        self.addCleanup(self.t.__exit__, None, None, None)
        self.p = Project(self.t.root)
        self.addCleanup(self.p.conn.close)
        self.old = {f: (self.t.root / f).read_bytes() for f in (MAIN, METHOD)}

    def bytes(self, f):
        return (self.t.root / f).read_bytes()

    def leftovers(self):
        return [f.name for f in self.t.root.rglob("*") if f.name.endswith(".prooftex-tmp")]

    def test_waits_while_another_program_has_the_file_open(self):
        h = open(self.t.root / MAIN, "rb")  # Windows 上，只要有程序这样开着，就换不进去
        t = threading.Timer(0.3, h.close)
        t.start()
        self.addCleanup(t.join)
        edit._write_all(self.p, {MAIN: b"new"}, "source_edited")
        self.assertEqual((self.bytes(MAIN), self.leftovers()), (b"new", []))

    def test_gives_up_without_touching_anything(self):
        real = os.replace

        def busy(a, b):
            if str(b).endswith("method.tex"):
                raise PermissionError(13, "Access is denied", str(a), None, str(b))
            real(a, b)

        with mock.patch("prooftex.files.os.replace", side_effect=busy), mock.patch("prooftex.files.time.sleep"):
            with self.assertRaises(ProofTeXError) as e:
                edit._write_all(self.p, {MAIN: b"new", METHOD: b"new"}, "source_edited")
        self.assertIn("method.tex", str(e.exception))
        self.assertNotIn(str(self.t.root), str(e.exception))  # 不甩出内部路径
        self.assertEqual({f: self.bytes(f) for f in self.old}, self.old)
        self.assertEqual(self.leftovers(), [])
        self.assertEqual(edit._edits(self.p), [])

    def test_undo_can_be_tried_again(self):
        edit._write_all(self.p, {MAIN: b"new"}, "source_edited")
        with mock.patch("prooftex.files.os.replace", side_effect=PermissionError(13, "x")), mock.patch("prooftex.files.time.sleep"):
            self.assertRaises(ProofTeXError, edit.undo, self.p)
        self.assertEqual(self.bytes(MAIN), b"new")
        edit.undo(self.p)
        self.assertEqual(self.bytes(MAIN), self.old[MAIN])


if __name__ == "__main__":
    unittest.main()
