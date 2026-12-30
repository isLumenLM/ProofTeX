"""导入作者自己的稿件：打开本机文件夹，或解压 Overleaf 等导出的 zip 包。

- 稿件留在原处，ProofTeX 只在其中生成编译输出目录；批注、快照等数据写在应用数据目录。
- 自动识别主文件（含 \\documentclass 与 \\begin{document} 的 .tex）和编译引擎；拿不准时列出候选让作者选。
- 稿件自带的 latexmkrc 默认不执行（可能含任意命令），需作者明确信任。
- zip 解压防路径穿越，并限制文件数与总大小。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import time
import zipfile
from pathlib import Path, PurePosixPath

from prooftex.db import connect, get_blob, now
from prooftex.errors import ProofTeXError
from prooftex.files import settle
from prooftex.paths import app_home, project_data_dir

MAX_SCAN_FILES = 2000
MAX_TEX_BYTES = 2 << 20
ZIP_MAX_FILES = 5000
ZIP_MAX_BYTES = 500 << 20
OURS = "prooftex-rev"  # 排修订稿时改写过的源文件（见 markup.py），在编译输出目录里：不是作者的稿件
SKIP_DIRS = {".git", ".svn", ".hg", "node_modules", "__pycache__", ".prooftex-build", OURS}
PREFERRED = ("main.tex", "paper.tex", "manuscript.tex", "ms.tex", "thesis.tex", "article.tex", "root.tex")
OUT_DIR_DEFAULT = "build"
OUT_DIR_FALLBACK = ".prooftex-build"
GENERATED = {".aux", ".log", ".out", ".toc", ".lof", ".lot", ".bbl", ".blg", ".fls", ".fdb_latexmk", ".synctex.gz",
             ".pdf", ".xdv", ".bcf", ".run.xml", ".nav", ".snm", ".vrb", ".gz", ".idx", ".ind", ".ilg"}

_COMMENT = re.compile(r"(?<!\\)%.*")
_DOCCLASS = re.compile(r"\\documentclass\s*(\[[^\]]*\])?\s*\{([^}]*)\}")
_PACKAGES = re.compile(r"\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}")
_MAGIC_PROGRAM = re.compile(r"^\s*%\s*!\s*TEX\s+(?:TS-)?program\s*=\s*(\w+)", re.I | re.M)
_MAGIC_ROOT = re.compile(r"^\s*%\s*!\s*TEX\s+root\s*=\s*(.+?)\s*$", re.I | re.M)

XE_HINTS = {"ctex", "xecjk", "fontspec", "unicode-math", "xeCJK", "polyglossia"}
XE_CLASSES = {"ctexart", "ctexrep", "ctexbook", "ctexbeamer", "elegantpaper", "elegantbook", "elegantnote"}
LUA_HINTS = {"luatexja", "luacode", "luatexja-fontspec", "luatexja-preset"}


def _strip(text: str) -> str:
    return "\n".join(_COMMENT.sub("", ln) for ln in text.splitlines())


def _tex_files(root: Path) -> list[Path]:
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith("."))
        for f in sorted(filenames):
            if f.lower().endswith(".tex"):
                out.append(Path(dirpath) / f)
                if len(out) >= MAX_SCAN_FILES:
                    return out
    return out


def _read(f: Path) -> str:
    try:
        if f.stat().st_size > MAX_TEX_BYTES:
            return ""
        return f.read_bytes().decode("utf-8", errors="replace")
    except OSError:
        return ""


def guess_engine(raw: str) -> tuple[str, str]:
    """返回 (引擎, 理由)。"""
    m = _MAGIC_PROGRAM.search(raw)
    if m and m.group(1).lower() in ("xelatex", "pdflatex", "lualatex"):
        return m.group(1).lower(), f"文件头注明 % !TEX program = {m.group(1)}"
    text = _strip(raw)
    cls = _DOCCLASS.search(text)
    if cls and cls.group(2).strip() in XE_CLASSES:
        return "xelatex", f"文档类 {cls.group(2).strip()} 需要 XeLaTeX"
    pkgs = {p.strip() for m in _PACKAGES.finditer(text) for p in m.group(1).split(",")}
    if pkgs & LUA_HINTS:
        return "lualatex", f"使用了 {', '.join(sorted(pkgs & LUA_HINTS))}"
    if pkgs & XE_HINTS:
        return "xelatex", f"使用了 {', '.join(sorted(pkgs & XE_HINTS))}"
    if re.search(r"[\u4e00-\u9fff]", text):
        return "xelatex", "正文含中文"
    return "pdflatex", "未发现需要 XeLaTeX/LuaLaTeX 的宏包"


def detect(root: Path) -> dict:
    """识别主文件、引擎和输出目录。candidates 按可能性排序。"""
    root = Path(root)
    files = _tex_files(root)
    if not files:
        raise ProofTeXError("no_tex", f"文件夹中没有 .tex 文件：{root}")
    cands = []
    for f in files:
        raw = _read(f)
        text = _strip(raw)
        if not (_DOCCLASS.search(text) and "\\begin{document}" in text):
            continue
        rel = f.relative_to(root).as_posix()
        score = 0
        if f.name.lower() in PREFERRED:
            score += 10 - PREFERRED.index(f.name.lower())
        if "/" not in rel:
            score += 5  # 顶层文件更可能是主文件
        if re.search(r"\\(?:input|include|subfile)\s*\{", text):
            score += 3
        if re.search(r"\\(?:bibliography|addbibresource|printbibliography)\b", text):
            score += 2
        if re.search(r"\\documentclass\s*(\[[^\]]*\])?\s*\{(?:subfiles|standalone)\}", text):
            score -= 20  # 子文件或独立图片
        cands.append((score, rel, raw))
    # 子文件里的 % !TEX root 指向主文件
    for f in files:
        m = _MAGIC_ROOT.search(_read(f)[:2000])
        if m:
            target = (f.parent / m.group(1).strip()).resolve()
            for i, (s, rel, raw) in enumerate(cands):
                if (root / rel).resolve() == target:
                    cands[i] = (s + 8, rel, raw)
    if not cands:
        raise ProofTeXError("no_main", "没有找到同时含 \\documentclass 和 \\begin{document} 的 .tex 文件",
                            tex_files=[f.relative_to(root).as_posix() for f in files[:50]])
    cands.sort(key=lambda c: (-c[0], c[1]))
    main_score, main, raw = cands[0]
    engine, reason = guess_engine(raw)
    ambiguous = len(cands) > 1 and cands[1][0] >= main_score - 2
    return {
        "main": main,
        "candidates": [c[1] for c in cands],
        "ambiguous": ambiguous,
        "engine": engine,
        "engine_reason": reason,
        "out_dir": choose_out_dir(root),
        "has_latexmkrc": any((root / n).is_file() for n in ("latexmkrc", ".latexmkrc")),
        "external": external_refs(root, files),
    }


_REF_PATTERNS = [
    (re.compile(r"\\graphicspath\s*\{((?:\s*\{[^{}]*\})+)\s*\}"), "graphicspath"),
    (re.compile(r"\\addbibresource\s*(?:\[[^\]]*\])?\s*\{([^{}]+)\}"), "file"),
    (re.compile(r"\\bibliography\s*\{([^{}]+)\}"), "bib"),
    (re.compile(r"\\(?:input|include|subfile|includegraphics|includepdf)\s*(?:\[[^\]]*\])?\s*\{([^{}]+)\}"), "file"),
]


def external_refs(root: Path, files: list[Path] | None = None) -> list[str]:
    """稿件引用的、位于稿件文件夹之外的路径（例如共用的图片目录和参考文献），按相对稿件根目录的写法返回。

    LaTeX 以编译目录（稿件根目录）为基准解析相对路径。只返回实际存在的路径；目录以 / 结尾。
    """
    root = Path(root).resolve()
    found: list[str] = []

    def add(raw: str, kind: str) -> None:
        raw = raw.strip().strip('"')
        if not raw or not raw.startswith(".."):
            return
        cands = [raw]
        if kind == "bib" and not raw.lower().endswith(".bib"):
            cands = [raw + ".bib"]
        elif kind == "file" and not Path(raw).suffix:
            cands = [raw, raw + ".tex"]
        for c in cands:
            target = (root / c).resolve()
            if target.is_relative_to(root) or not target.exists():
                continue
            rel = Path(os.path.relpath(target, root)).as_posix()
            rel = rel + "/" if target.is_dir() and not rel.endswith("/") else rel
            if rel not in found:
                found.append(rel)
            return

    for f in files if files is not None else _tex_files(root):
        text = _strip(_read(f))
        for pat, kind in _REF_PATTERNS:
            for m in pat.finditer(text):
                if kind == "graphicspath":
                    for d in re.findall(r"\{([^{}]*)\}", m.group(1)):
                        add(d, "dir")
                else:
                    for part in m.group(1).split(","):
                        add(part, kind)
    return found


def choose_out_dir(root: Path) -> str:
    """优先用 build/；已存在且里面有非编译产物（作者自己的东西）时改用隐藏目录。"""
    d = root / OUT_DIR_DEFAULT
    if not d.exists():
        return OUT_DIR_DEFAULT
    for p in d.rglob("*"):
        if p.is_file() and OURS not in p.parts and not any(p.name.endswith(s) for s in GENERATED):
            return OUT_DIR_FALLBACK
    return OUT_DIR_DEFAULT


def open_project(path: str | os.PathLike, main: str | None = None, engine: str | None = None,
                 extra_paths: list[str] | None = None, fresh: bool = False) -> dict:
    """打开稿件文件夹：首次打开时自动识别并保存配置；返回项目信息与识别结果。

    改名或挪了位置的，接上原来的批注；fresh：一定是新的，不去找。
    """
    from prooftex.service import Project  # 避免循环导入

    p = Project(path)
    try:
        configured = p._meta("main") is not None
        det = None
        moved = None if configured or fresh else _moved_from(p.root)
        if moved:
            p.conn.close()
            _adopt(moved[0], p.root)
            forget(moved[1])
            p = Project(path)
            configured = (p.root / p.config().main).is_file()
            p.set_extra_paths([e for e in dict.fromkeys([*p.extra_paths(), *external_refs(p.root)]) if (p.root / e).exists()])
        if not configured or main or engine:
            det = detect(p.root)
            p.init(main=main or (None if configured else det["main"]),
                   out_dir=None if configured else det["out_dir"],
                   engine=engine or (None if configured else det["engine"]))
        if extra_paths is not None:
            p.set_extra_paths(extra_paths)
        elif not configured and det and det["external"]:
            p.set_extra_paths(det["external"])  # 首次打开：自动加入稿件引用的文件夹外路径，可在“稿件”对话框中修改
        info = p.info()
        remember(p.root)
        return {"project": info, "detected": det, "configured_before": configured, "moved_from": moved and moved[1]}
    finally:
        p.conn.close()


def _moved_from(root: Path) -> tuple[Path, str] | None:
    """第一次打开的文件夹，是不是改了名、挪了位置或换了电脑的稿件：原来的文件夹已经不在，它上次编译时的正文又大半在这里。

    返回（数据目录，原来的路径）。
    """
    def lines(text: str) -> set[str]:
        return {s for x in text.splitlines() if len(s := x.strip()) >= 20}

    here = set().union(*(lines(_read(f)) for f in _tex_files(root)))
    best, found = (0.6, 0.0), None
    for f in (app_home() / "projects").glob("*/prooftex.db"):
        try:
            conn = connect(f)
        except sqlite3.Error:
            continue
        try:
            old = conn.execute("SELECT value FROM meta WHERE key = 'root'").fetchone()
            if not old or Path(old[0]).is_dir():
                continue
            b = conn.execute("SELECT file_hashes FROM builds WHERE status = 'ok' ORDER BY id DESC LIMIT 1").fetchone()
            tex = [h for r, h in json.loads(b[0] or "{}").items() if h and r.endswith(".tex")] if b else []
            was = set().union(*(lines((get_blob(conn, h) or b"").decode("utf-8", "replace")) for h in tex))
            touched = conn.execute("SELECT MAX(at) FROM events").fetchone()[0] or 0.0
        except sqlite3.Error:
            continue
        finally:
            conn.close()
        like = (round(len(was & here) / len(was), 1) if was else 0.0, touched)  # 一样像的，取最近用过的：可能不止一次改名
        if like >= best:
            best, found = like, (f.parent, old[0])
    return found


def _adopt(src: Path, root: Path) -> None:
    """把原来的批注、进度、译文和编译快照复制过来。原来的那份留着：文件夹也可能只是在没接上的移动硬盘里。"""
    dst = project_data_dir(root)
    for f in src.iterdir():
        if f.is_dir():
            shutil.copytree(f, dst / f.name, dirs_exist_ok=True)
        elif not f.name.startswith("prooftex.db") and f.suffix != ".lock":
            shutil.copyfile(f, dst / f.name)
    a, b = connect(src / "prooftex.db"), connect(dst / "prooftex.db")
    try:
        a.backup(b)
        b.execute("UPDATE meta SET value = ? WHERE key = 'root'", (str(root),))
        b.execute("INSERT INTO events(at, actor, action) VALUES (?, 'system', 'moved')", (now(),))
    finally:
        a.close()
        b.close()


# ---------- zip ----------
def _zip_members(zf: zipfile.ZipFile) -> tuple[list[tuple[zipfile.ZipInfo, PurePosixPath]], str | None]:
    infos = [i for i in zf.infolist() if not i.is_dir()]
    if len(infos) > ZIP_MAX_FILES:
        raise ProofTeXError("zip_too_many", f"压缩包文件过多（{len(infos)} 个，上限 {ZIP_MAX_FILES}）")
    if sum(i.file_size for i in infos) > ZIP_MAX_BYTES:
        raise ProofTeXError("zip_too_large", f"压缩包解压后超过 {ZIP_MAX_BYTES >> 20} MB")
    out = []
    for i in infos:
        name = i.filename.replace("\\", "/")
        pp = PurePosixPath(name)
        if name.startswith("/") or re.match(r"^[A-Za-z]:", name) or ".." in pp.parts:
            raise ProofTeXError("zip_unsafe", f"压缩包含不安全的路径：{i.filename}")
        if pp.parts and pp.parts[0] == "__MACOSX":
            continue
        out.append((i, pp))
    tops = {pp.parts[0] for _, pp in out if len(pp.parts) > 1}
    flat = any(len(pp.parts) == 1 for _, pp in out)
    strip = tops.pop() if len(tops) == 1 and not flat else None  # 整个包只有一个顶层文件夹时去掉它
    return out, strip


def import_zip(zip_path: str | os.PathLike, dest: str | os.PathLike) -> Path:
    """把 zip 解压到 dest（不存在或为空的文件夹）。返回 dest。"""
    dest = Path(dest).expanduser().resolve()
    if dest.exists() and (not dest.is_dir() or any(dest.iterdir())):
        raise ProofTeXError("dest_not_empty", f"目标文件夹已存在且不为空：{dest}")
    try:
        zf = zipfile.ZipFile(zip_path)
    except zipfile.BadZipFile:
        raise ProofTeXError("bad_zip", "不是有效的 zip 压缩包") from None
    with zf:
        members, strip = _zip_members(zf)
        dest.mkdir(parents=True, exist_ok=True)
        for info, pp in members:
            parts = pp.parts[1:] if strip else pp.parts
            if not parts:
                continue
            target = dest.joinpath(*parts)
            if not target.resolve().is_relative_to(dest):
                raise ProofTeXError("zip_unsafe", f"压缩包含不安全的路径：{info.filename}")
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info) as src, open(target, "wb") as out:
                while chunk := src.read(1 << 20):
                    out.write(chunk)
    return dest


def default_import_dir(name: str) -> Path:
    """zip 默认解压到“文档/ProofTeX 稿件/<名称>”，重名时加序号。"""
    base = Path.home() / "Documents" / "ProofTeX 稿件"
    stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", Path(name).stem).strip(" .") or "稿件"
    d, n = base / stem, 2
    while d.exists() and any(d.iterdir()):
        d, n = base / f"{stem}-{n}", n + 1
    return d


# ---------- 最近打开 ----------
def _recent_file() -> Path:
    return app_home() / "recent.json"


def remembered() -> list[dict]:
    """打开过的全部稿件，新的在前；包括文件夹暂时找不到的（移动硬盘没接上、网络盘断开）。"""
    try:
        items = json.loads(_recent_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return [i for i in items if isinstance(i, dict) and i.get("path")] if isinstance(items, list) else []


def recent() -> list[dict]:
    return [i for i in remembered() if Path(i["path"]).is_dir()]


def _others(root: str | Path) -> list[dict]:
    return [i for i in remembered() if os.path.normcase(i["path"]) != os.path.normcase(str(root))]


def remember(root: Path) -> None:
    _save_recent([{"path": str(root), "name": root.name, "opened_at": int(time.time())}, *_others(root)])


def forget(root: str | Path) -> None:
    _save_recent(_others(root))


def _save_recent(items: list[dict]) -> None:
    f = _recent_file()
    f.parent.mkdir(parents=True, exist_ok=True)
    tmp = f.with_suffix(".tmp")
    tmp.write_text(json.dumps(items[:200], ensure_ascii=False, indent=1), encoding="utf-8")
    settle(tmp, f)
