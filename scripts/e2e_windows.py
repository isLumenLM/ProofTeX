"""真实编译的端到端验证：通过 SSH 在 Windows 上用 latexmk 编译合成样例。

覆盖验收清单中的：选中第二章一句话并定位；第一章插入一页后批注跟随；删除原句后进入待确认、
不跳到同名句；Agent 读取、过期提交被拒绝、重复提交不重复记录。

前提：能 `ssh windows`，且本仓库目录与 Windows 上的 D:\\Projects\\ProofTeX 是同一份文件。
用法：python3 scripts/e2e_windows.py [--keep]（也可在 Windows 本机直接运行）
临时副本放在 .tmp-e2e/（结束后删除），数据库放在系统临时目录，不触碰 prooftex/sample/ 原稿。
"""
from __future__ import annotations

import os
import shutil
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))

from prooftex.errors import ProofTeXError  # noqa: E402
from prooftex.service import Project  # noqa: E402

TARGET = "The improvement is consistent across all three synthetic datasets."
DUP = "Our method significantly improves accuracy."
results: list[tuple[bool, str]] = []


def check(cond: bool, msg: str) -> None:
    results.append((bool(cond), msg))
    print(("PASS " if cond else "FAIL ") + msg, flush=True)


def copy_contents(src: Path, dst: Path) -> None:
    """只复制文件内容：共享目录（Windows 挂载）不允许修改权限位，shutil.copytree 会失败。"""
    for f in src.rglob("*"):
        rel = f.relative_to(src)
        if rel.parts[0] == "build" or f.suffix == ".log" or not f.is_file():
            continue
        (dst / rel).parent.mkdir(parents=True, exist_ok=True)
        (dst / rel).write_bytes(f.read_bytes())


def build(p: Project) -> dict:
    r = p.build()
    if r["build"]["status"] != "ok":
        print(r.get("log_tail", ""))
        raise SystemExit("编译失败，终止")
    return r


def main() -> int:
    keep = "--keep" in sys.argv
    if sys.platform != "win32":  # 在 Windows 本机运行时直接调用本地 latexmk
        os.environ.setdefault("PROOFTEX_REMOTE_HOST", "windows")
        os.environ.setdefault("PROOFTEX_PATH_MAP", f"{REPO.as_posix()}=D:\\Projects\\ProofTeX")
    home = tempfile.mkdtemp(prefix="prooftex-e2e-home-")
    os.environ["PROOFTEX_HOME"] = home
    work = REPO / ".tmp-e2e"
    shutil.rmtree(work, ignore_errors=True)
    root = work / "paper"
    try:
        copy_contents(REPO / "prooftex" / "sample", root)
        p = Project(root)
        build(p)
        c1 = p.add_comment_pdf(1, [[126, 637, 470, 647]], "三个数据集？", TARGET)
        c2 = p.add_comment_pdf(1, [[126, 620, 480, 629]], "弱化结论", DUP)
        c3 = p.add_comment_pdf(2, [[240, 240, 360, 340]], "图太小")
        a1, a2, a3 = c1["anchor"], c2["anchor"], c3["anchor"]
        check((a1["file"], a1["line_start"], a1["locate_status"]) == ("sections/method.tex", 15, "ok"),
              f"PDF 选中第二章句子 -> method.tex:15（实际 {a1['file']}:{a1['line_start']}）")
        check((a2["file"], a2["line_start"]) == ("sections/method.tex", 12),
              f"重复句定位到所选那一处 method.tex:12（实际 {a2['file']}:{a2['line_start']}）")
        check((a3["kind"], a3["line_start"]) == ("region", 35), "框选插图 -> \\includegraphics 所在行")

        # 第一章插入一页
        intro = root / "sections" / "intro.tex"
        filler = "\n\n".join(["Inserted filler text pushes later content to a new page. " * 8] * 3)
        intro.write_text(intro.read_text(encoding="utf-8").replace(
            "% PROOFTEX-INSERT-PAGE-HERE",
            "% PROOFTEX-INSERT-PAGE-HERE\n\\clearpage\n\\subsection{Inserted}\n" + filler + "\n\\clearpage\n"),
            encoding="utf-8")
        r = build(p)
        g1, g3 = p.get_comment("C001")["anchor"], p.get_comment("C003")["anchor"]
        check(r["anchors"]["pdf_remapped"] == 3, f"插页后 3 条批注映射到新 PDF（{r['anchors']}）")
        check(g1["page"] > a1["page"] and g1["line_start"] == 15 and g1["locate_status"] == "ok",
              f"C001 跟随到第 {g1['page']} 页，源码行不变")
        check(g3["page"] > a3["page"], f"C003 插图跟随到第 {g3['page']} 页")

        # 删除 C002 的原句（第一章仍有同名句）
        method = root / "sections" / "method.tex"
        method.write_text(method.read_text(encoding="utf-8").replace(DUP + "\n", "", 1), encoding="utf-8")
        r = build(p)
        g1, g2 = p.get_comment("C001"), p.get_comment("C002")
        check(g2["anchor"]["locate_status"] == "needs_confirm" and not g2["actionable"],
              "删除原句后 C002 待确认且暂停处理")
        check(g2["anchor"]["line_start"] == 12, "C002 保留旧位置，未改写")
        cands = g2["anchor"]["candidates"] or []
        check(any(c.get("file") == "sections/intro.tex" for c in cands), "第一章同名句只作为候选列出")
        check(g1["anchor"]["line_start"] == 14 and g1["anchor"]["rect_source"] == "synctex",
              f"C001 上移到第 14 行并更新 PDF 位置（实际 {g1['anchor']['line_start']}）")

        # Agent 流程
        p.claim("C001", g1["version"], "e2e")
        try:
            p.submit("C001", g1["version"], "stale")
            check(False, "过期版本提交被拒绝")
        except ProofTeXError as e:
            check(e.code == "stale_version", "过期版本提交被拒绝")
        v = p.get_comment("C001")["version"]
        s1, s2 = p.submit("C001", v, "ok"), p.submit("C001", v, "ok")
        check(not s1["duplicate"] and s2["duplicate"] and len(s2["submissions"]) == 1, "重复提交不产生重复记录")
    finally:
        if "p" in locals():  # Windows 上未关闭的 SQLite 连接会锁住文件，导致无法清理
            p.conn.close()
        if not keep:
            shutil.rmtree(work, ignore_errors=True)
        shutil.rmtree(home, ignore_errors=True)
    failed = [m for ok, m in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} 通过")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
