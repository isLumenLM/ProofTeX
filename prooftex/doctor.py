"""`prooftex doctor`：检查这台电脑能不能正常使用 ProofTeX。只读本机，不联网，不改动任何设置。"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import tempfile

from prooftex import __version__
from prooftex.paths import app_home

# (程序, 是否必需, 缺少时的影响)
TOOLS = (
    ("latexmk", True, "不能编译稿件"),
    ("git", True, "没有版本、对比和撤回"),
    ("pdflatex", False, "英文稿常用的引擎"),
    ("xelatex", False, "中文稿和示例稿件需要"),
    ("lualatex", False, "只有用 LuaLaTeX 的稿件需要"),
    ("bibtex", False, "用 BibTeX 的稿件不能排参考文献"),
    ("biber", False, "用 biblatex 的稿件不能排参考文献"),
    ("latexdiff", False, "“修订”不能排进正文，改为在页面上标出位置"),
)


def install_hint(tool: str) -> str:
    """这个系统上怎么装。"""
    if tool == "git":
        return {"win32": "安装 Git for Windows：https://git-scm.com/download/win",
                "darwin": "运行 xcode-select --install"}.get(sys.platform, "用系统的包管理器安装 git")
    return {"win32": "安装 TeX Live（https://tug.org/texlive/）或 MiKTeX", "darwin": "安装 MacTeX：https://tug.org/mactex/"}.get(
        sys.platform, "安装 TeX Live，例如 Debian、Ubuntu：sudo apt install texlive-full")


def _version(exe: str) -> str | None:
    """程序的版本；装了但不能运行时返回 None（例如 Windows 上的 latexmk 缺 Perl）。"""
    flags = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
    try:
        r = subprocess.run([exe, "--version"], capture_output=True, stdin=subprocess.DEVNULL, timeout=30, **flags)
    except (OSError, subprocess.SubprocessError):
        return None
    if r.returncode:
        return None
    lines = [x.strip() for x in (r.stdout or r.stderr).decode("utf-8", "replace").splitlines() if x.strip()]
    return next((x for x in lines if re.search(r"\d\.\d", x)), lines[0] if lines else "")[:90]


def report() -> dict:
    from concurrent.futures import ThreadPoolExecutor

    def one(t):
        name, required, impact = t
        path = shutil.which(name)
        ver = _version(path) if path else None
        return {"name": name, "ok": ver is not None, "required": required, "path": path, "version": ver,
                **({} if ver is not None else {"impact": impact})}

    with ThreadPoolExecutor(4) as ex:
        tools = list(ex.map(one, TOOLS))
    home, error = app_home(), None
    try:
        home.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=home):
            pass
    except OSError as e:
        error = str(e)
    engine = any(t["ok"] for t in tools if t["name"] in ("pdflatex", "xelatex", "lualatex"))
    return {"ready": engine and not error and all(t["ok"] for t in tools if t["required"]),
            "version": __version__, "python": sys.version.split()[0], "executable": sys.executable,
            "data_dir": str(home), "data_error": error, "engine": engine, "tools": tools}


def text(r: dict) -> str:
    out = [f"ProofTeX {r['version']}，Python {r['python']}（{r['executable']}）",
           f"[{'缺' if r['data_error'] else '好'}] 数据目录  {r['data_dir']}" + (f"：不能写入，{r['data_error']}" if r["data_error"] else "")]
    for t in r["tools"]:
        if t["ok"]:
            out.append(f"[好] {t['name']}  {t['version']}")
        else:
            what = "装了但不能运行" if t["path"] else "没有找到"
            out.append(f"[{'缺' if t['required'] else '可选'}] {t['name']}  {what}：{t['impact']}")
    missing = [t["name"] for t in r["tools"] if t["required"] and not t["ok"]]
    if not r["engine"]:
        missing.append("pdflatex")
        out.append("[缺] 没有可用的 LaTeX 引擎")
    out += [""] + (["可以使用。"] if r["ready"] else ["还不能完整使用："])
    out += list(dict.fromkeys(f"- {install_hint(n)}" for n in missing))
    if missing:
        out.append("- 装好后重新打开终端，再启动 ProofTeX。仍然找不到时，检查程序所在的文件夹是否在 PATH 里")
    return "\n".join(out)
