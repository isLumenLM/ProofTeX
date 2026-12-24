import unittest

from prooftex import patch

BASE = "".join(f"line {i}\n" for i in range(1, 21))


class ApplyTest(unittest.TestCase):
    def test_apply_on_unchanged_target(self):
        out = patch.apply_edits(BASE, BASE, [(2, 3, "line 3\n", "THREE\n"), (19, 20, "line 20\n", "")])
        self.assertIn("THREE\n", out)
        self.assertNotIn("line 20", out)

    def test_apply_on_shifted_target_keeps_author_edits(self):
        target = "author added\n" * 3 + BASE.replace("line 18\n", "author edit 18\n")
        out = patch.apply_edits(BASE, target, [(2, 3, "line 3\n", "THREE\n")])
        self.assertTrue(out.startswith("author added\n" * 3 + "line 1\nline 2\nTHREE\n"))
        self.assertIn("author edit 18\n", out)

    def test_conflict_when_author_touched_same_lines(self):
        target = BASE.replace("line 3\n", "author 3\n")
        with self.assertRaises(patch.Conflict):
            patch.apply_edits(BASE, target, [(2, 3, "line 3\n", "THREE\n")])
        target = BASE.replace("line 4\n", "author 4\n")  # 紧邻行也视为冲突
        with self.assertRaises(patch.Conflict):
            patch.apply_edits(BASE, target, [(2, 3, "line 3\n", "THREE\n")])

    def test_insertion_at_end(self):
        out = patch.apply_edits(BASE, "x\n" + BASE, [(20, 20, "", "line 21\n")])
        self.assertTrue(out.endswith("line 20\nline 21\n"))

    def test_rejects_wrong_expected_text(self):
        with self.assertRaises(ValueError):
            patch.apply_edits(BASE, BASE, [(2, 3, "nope\n", "x\n")])


class IntegrityTest(unittest.TestCase):
    def test_new_undefined_ref(self):
        base = {"a.tex": "\\label{x} see \\ref{x}\n"}
        final = {"a.tex": "\\label{x} see \\ref{x} and \\ref{y}\n% \\ref{z}\n"}
        kinds = [(p["kind"], p.get("label")) for p in patch.integrity_problems(base, final)]
        self.assertEqual(kinds, [("undefined_ref", "y")])

    def test_unbalanced_environment(self):
        probs = patch.integrity_problems({"a.tex": ""}, {"a.tex": "\\begin{table}\nx\n"})
        self.assertEqual(probs[0]["kind"], "unbalanced_environment")


if __name__ == "__main__":
    unittest.main()
