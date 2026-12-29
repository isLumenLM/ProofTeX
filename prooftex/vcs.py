"""用 git 管理稿件版本。

稿件可以位于一个更大的仓库中（例如一个仓库里有几份稿件）：所有命令都在稿件目录下执行，
并用路径 "." 限定范围，只读写这份稿件，不碰仓库里的其他文件。编译输出目录始终排除在外。
"""
from __future__ import annotations

import bisect
import difflib
import re
import os
import functools
import subprocess
import threading
import time
from pathlib import Path

from prooftex.errors import ProofTeXError

TEXT_EXT = (".tex", ".bib", ".sty", ".cls", ".bst", ".txt", ".md")
SEP = "\x1f"


def _run(root: Path, *args: str, check: bool = True, binary: bool = False, timeout: int = 60, feed: bytes | None = None):
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0", "LC_ALL": "C"}
    try:
        r = subprocess.run(["git", "-c", "core.quotepath=off", *args], cwd=root, capture_output=True,
                           timeout=timeout, env=env, input=feed)
    except FileNotFoundError:
        raise ProofTeXError("git_missing", "没有找到 git，请先安装 Git") from None
    except subprocess.TimeoutExpired:
        raise ProofTeXError("git_timeout", f"git {args[0]} 超时") from None
    if check and r.returncode != 0:
        msg = r.stderr.decode("utf-8", errors="replace").strip() or r.stdout.decode("utf-8", errors="replace").strip()
        raise ProofTeXError("git_failed", f"git {args[0]} 失败：{msg}")
    if binary:
        return r
    return r.returncode, r.stdout.decode("utf-8", errors="replace")


def _skip(out_dir: str) -> list[str]:
    """只读的命令排除编译输出目录。"""
    out = out_dir.strip("/").replace("\\", "/")
    return [f":(exclude){out}"] if out and out != "." else []


def _excludes(root: Path, out_dir: str) -> list[str]:
    """提交时排除编译输出目录；已被 .gitignore 忽略时不必（也不能）再写进路径参数。"""
    skip = _skip(out_dir)
    return [] if skip and _run(root, "check-ignore", "-q", f"{skip[0].partition(')')[2]}/", check=False)[0] == 0 else skip


_roots: dict[str, tuple[Path, Path]] = {}  # 稿件目录 → (最近的含 .git 的上级目录, git 报告的仓库根)


def repo_root(root: Path) -> Path | None:
    """稿件所在的 git 仓库。界面每几秒查询一次，仓库没变时不重复启动 git。"""
    full = root.resolve()
    near = next((d for d in (full, *full.parents) if (d / ".git").exists()), None)
    hit = _roots.get(str(full))
    if near is not None and hit and hit[0] == near:
        return hit[1]
    top = _ask_root(root)
    if near is not None and top is not None:
        _roots[str(full)] = (near, top)
    return top


def _ask_root(root: Path) -> Path | None:
    try:
        code, out = _run(root, "rev-parse", "--show-toplevel", check=False)
    except ProofTeXError:
        return None
    if code != 0 or not out.strip():
        return None
    top = Path(out.strip())
    if top.resolve() != root.resolve() and _ignored(root):
        return None
    return top


def _ignored(root: Path) -> bool:
    """稿件放在别的仓库里、又被那个仓库忽略：那里不会记录它的改动，当作还没有版本记录。"""
    code, _ = _run(root, "check-ignore", "-q", str(root.resolve()), check=False)
    return code == 0 and not _run(root, "ls-files", "--", ".", check=False)[1].strip()


def _git_dir(top: Path) -> Path:
    d = top / ".git"
    return (top / d.read_text(encoding="utf-8").partition("gitdir:")[2].strip()).resolve() if d.is_file() else d  # 工作树、子模块


def _head(root: Path) -> str | None:
    """现在是哪个提交。直接读仓库里的文件：界面每几秒查询一次，而 Windows 上启动一次 git 要几十毫秒。读不出来时返回 None。"""
    try:
        d = _git_dir(repo_root(root))
        ref = (d / "HEAD").read_text(encoding="utf-8").strip()
        if ref.startswith("ref:"):
            name, common = ref[4:].strip(), d / "commondir"
            base = (d / common.read_text(encoding="utf-8").strip()).resolve() if common.is_file() else d
            loose = next((x for x in (d / name, base / name) if x.is_file()), None)
            packed = [] if loose else (base / "packed-refs").read_text(encoding="utf-8").splitlines()
            ref = loose.read_text(encoding="utf-8").strip() if loose else next((x[:-len(name)].strip() for x in packed if x.endswith(f" {name}")), "")
        return ref if re.fullmatch(r"[0-9a-f]{40,64}", ref) else None
    except (OSError, TypeError, ValueError):
        return None


def has_commits(root: Path) -> bool:
    code, _ = _run(root, "rev-parse", "--verify", "-q", "HEAD", check=False)
    return code == 0


def _specs(root: Path, extra=()) -> list[str]:
    """路径参数：稿件目录本身，加上同一仓库中、位于稿件目录外的附加路径（如共用的参考文献）。"""
    out = ["."]
    top = repo_root(root)
    for e in extra or ():
        target = (root / e).resolve()
        if top is not None and target.is_relative_to(top.resolve()):
            out.append(e.rstrip("/") or ".")
    return out


def _to_root(root: Path, top: Path, repo_rel: str) -> str:
    """仓库相对路径 → 稿件相对路径（稿件目录外的文件为 ../ 开头）。"""
    return Path(os.path.relpath(top / repo_rel, root.resolve())).as_posix()


def log(root: Path, limit: int = 60, extra=()) -> list[dict]:
    """改动过这份稿件（含附加路径）的提交，新的在前。"""
    head, specs = _head(root), tuple(_specs(root, extra))
    commits = _log_at(root, head, max(limit, 60), specs) if head else _log(root, "HEAD", limit, specs)
    return [dict(c) for c in commits[:limit]]


def _log(root: Path, head: str, limit: int, specs: tuple) -> list[dict]:
    code, out = _run(root, "log", f"-n{limit}", f"--format=%H{SEP}%h{SEP}%an{SEP}%ct{SEP}%P{SEP}%s{SEP}%b%x1e", head, "--",
                  *specs, check=False)
    if code != 0:
        if not has_commits(root):
            return []
        raise ProofTeXError("git_failed", "读取 git 历史失败")
    commits = []
    for rec in out.split("\x1e"):
        rec = rec.strip("\n")
        if not rec:
            continue
        sha, short, author, ct, parents, subject, body = (rec.split(SEP) + [""] * 7)[:7]
        commits.append({"sha": sha, "short": short, "author": author, "time": int(ct or 0),
                        "root": not parents.strip(), "subject": subject, "body": body.strip()})
    return commits


_log_at = functools.lru_cache(maxsize=32)(_log)  # 从同一个提交往前看，历史不会变


def change_counts(root: Path, out_dir: str, limit: int = 60, extra=()) -> dict[str, int]:
    """每个版本相对它的上一版改了几处：{sha: 处数}，和逐处列出时（_hunks）数得一样。合并提交没有自己的改动，不计。"""
    code, out = _run(root, "log", f"-n{limit}", "-p", "-U0", "--no-color", "--no-ext-diff", "--format=%x1e%H", "--",
                     *_specs(root, extra), *_skip(out_dir), check=False)
    if code != 0:
        return {}
    counts = {}
    for rec in out.split("\x1e")[1:]:
        sha, _, body = rec.partition("\n")
        counts[sha.strip()] = sum(_count(old, new) for old, new in _pieces(body))
    return counts


def _pieces(diff: str):
    """git log -p -U0 里文本文件的每一段：(原来的几行, 现在的几行)。"""
    for part in re.split(r"^diff --git ", diff, flags=re.M)[1:]:
        head, *blocks = re.split(r"^@@ .*\n", part, flags=re.M)
        names = re.findall(r"^(?:---|\+\+\+) \"?(.+?)\"?\t?$", head, re.M)
        if any(n.lower().endswith(TEXT_EXT) for n in names):
            for block in blocks:
                rows = block.replace("\r\n", "\n").splitlines(keepends=True)
                yield "".join(r[1:] for r in rows if r[0] == "-"), "".join(r[1:] for r in rows if r[0] == "+")


def _count(old: str, new: str) -> int:
    return 0 if old == new else len(_split(old, new)) if old and new else 1


def dirty_files(root: Path, out_dir: str, extra=()) -> list[str]:
    top = repo_root(root)
    _, out = _run(root, "status", "--porcelain", "--untracked-files=all", "--", *_specs(root, extra), *_skip(out_dir))
    files = []
    for line in out.splitlines():
        if not line.strip():
            continue
        path = line[3:].split(" -> ")[-1].strip('"')  # porcelain 的路径相对仓库根目录
        files.append(_to_root(root, top, path))
    return files


MANY = 5000  # 文件再多，自己看一遍就不比问 git 快了
FRESH = 2.5  # 秒。刚改过的文件，修改时间可能分不出先后（FAT 只精确到两秒）
RECHECK = 60  # 秒。有些东西不在这几处，如用户自己的忽略规则
_seen: dict[tuple, tuple] = {}  # (稿件目录, 输出目录, 附加路径) → (什么时候问的, 当时的样子, 没存进版本的文件)


def _looks(root: Path, out_dir: str, extra) -> tuple | None:
    """git status 的结果由什么决定：现在的提交、索引、忽略规则，和稿件里每个文件的修改时间与大小。说不准时返回 None。"""
    top, head, full = repo_root(root), _head(root), root.resolve()
    if top is None or head is None:
        return None
    skip, out, newest = _skip(out_dir) and os.path.normcase(full / out_dir), [head], 0.0

    def add(path, st) -> None:
        nonlocal newest
        newest = max(newest, st.st_mtime)
        out.append((str(path), st.st_mtime_ns, st.st_size, st.st_mode))
    git = _git_dir(top)
    rules = [d / ".gitignore" for d in (full, *full.parents) if d.is_relative_to(top.resolve())]
    for f in (git / "index", git / "info" / "exclude", git / "config", *rules):
        try:
            add(f, f.stat())
        except OSError:
            out.append(str(f))
    todo = [full, *((full / e).resolve() for e in _specs(root, extra)[1:])]
    while todo:
        d = todo.pop()
        try:
            if not d.is_dir():
                add(d, d.stat())
                continue
            with os.scandir(d) as it:
                for e in it:
                    if e.is_dir(follow_symlinks=False):
                        if e.name != ".git" and os.path.normcase(e.path) != skip:
                            todo.append(Path(e.path))
                    else:
                        add(e.path, e.stat(follow_symlinks=False))
                    if len(out) > MANY:
                        return None
        except OSError:
            return None
    return tuple(out) if time.time() - newest > FRESH else None


def dirty_now(root: Path, out_dir: str, extra=()) -> list[str]:
    """同 dirty_files，给界面用：每几秒查询一次，稿件没动过就沿用上次的结果，不启动 git。"""
    key, now = (str(root), out_dir, tuple(extra or ())), time.monotonic()
    looks, hit = _looks(root, out_dir, extra), _seen.get(key)
    if looks and hit and hit[1] == looks and now - hit[0] < RECHECK:
        return list(hit[2])
    files = dirty_files(root, out_dir, extra)
    _seen[key] = (now, looks, files)
    return list(files)


def info(root: Path, out_dir: str, extra=()) -> dict:
    top = repo_root(root)
    if top is None:
        return {"enabled": False}
    try:
        prefix = root.resolve().relative_to(top.resolve()).as_posix()
    except ValueError:
        prefix = ""
    commits = log(root, extra=extra)
    specs = _specs(root, extra)
    return {"enabled": True, "repo": str(top), "prefix": "" if prefix == "." else prefix,
            "extra": specs[1:], "extra_outside_repo": [e for e in extra if e.rstrip("/") not in specs],
            "head": commits[0]["sha"] if commits else None, "commits": commits,
            "dirty": dirty_now(root, out_dir, extra) if commits else []}


def files_at(root: Path, sha: str, extra=()) -> list[str]:
    return list(_files_at(root, sha, tuple(extra or ())))


@functools.lru_cache(maxsize=64)  # 提交的内容不会变
def _files_at(root: Path, sha: str, extra: tuple) -> tuple[str, ...]:
    top = repo_root(root)
    _, out = _run(root, "ls-tree", "-r", "--name-only", "--full-name", sha, "--", *_specs(root, extra))
    return tuple(_to_root(root, top, x) for x in out.splitlines() if x)


_files: dict[tuple, bytes | None] = {}  # (稿件目录, 提交, 文件) → 内容；提交的内容不会变
_guard = threading.Lock()


def show(root: Path, sha: str, rel: str) -> bytes | None:
    """某个版本里的一个文件；没有时为 None。"""
    return load(root, sha, [rel])[rel]


def load(root: Path, sha: str, rels) -> dict[str, bytes | None]:
    """某个版本里的这几个文件：{文件: 内容}，没有的为 None。没读过的一次读出来。"""
    with _guard:
        out = {r: _files[root, sha, r] for r in rels if (root, sha, r) in _files}
    need = [r for r in rels if r not in out]
    if need:
        out.update(_read(root, sha, need))
        with _guard:
            _files.update({(root, sha, r): out[r] for r in need})
            for k in list(_files)[:-512]:
                del _files[k]
    return out


def _read(root: Path, sha: str, rels: list[str]) -> dict[str, bytes | None]:
    top = repo_root(root).resolve()
    names = [Path(os.path.relpath((root / r).resolve(), top)).as_posix() for r in rels]
    ask = "".join(f"{sha}:{n}\n" for n in names if "\n" not in n)
    data = _run(root, "cat-file", "--batch", check=False, binary=True, feed=os.fsencode(ask)).stdout
    out, at = dict.fromkeys(rels), 0
    for rel, name in zip(rels, names):  # 每个文件：一行“编号 blob 字节数”，接着是内容和一个换行；没有的只有一行
        end = data.find(b"\n", at)
        if "\n" in name or end < 0:
            continue
        m = re.fullmatch(rb"[0-9a-f]{40,64} (\w+) (\d+)", data[at:end])
        at = end + 1
        if m:
            size = int(m[2])
            out[rel] = data[at:at + size] if m[1] == b"blob" else None
            at += size + 1
    return out


def init(root: Path, out_dir: str) -> dict:
    """在稿件目录初始化仓库并提交初始版本（已在某个仓库中时不做任何事）。"""
    if repo_root(root) is not None:
        raise ProofTeXError("git_exists", "这份稿件已经在 git 仓库中")
    _run(root, "init", "-q")
    gi = root / ".gitignore"
    out = out_dir.strip("/").replace("\\", "/")
    lines = gi.read_text(encoding="utf-8").splitlines() if gi.is_file() else []
    want = [f"/{out}/", "*.aux", "*.log", "*.synctex.gz", "*.fdb_latexmk", "*.fls", "*.out", "*.xdv"]
    add = [w for w in want if w not in lines]
    if add:
        with open(gi, "w", encoding="utf-8", newline="") as f:  # 统一用 LF，Windows 上也不会显示为已修改
            f.write("\n".join(lines + add) + "\n")
    return commit(root, out_dir, "初始版本")


def others(root: Path, extra=()) -> list[str]:
    """同一仓库里、这份稿件以外还没提交的改动（仓库相对路径；整个未跟踪的文件夹算一项）。"""
    top = repo_root(root)
    if top is None or top.resolve() == root.resolve():
        return []
    mine = [Path(os.path.relpath((root / s).resolve(), top.resolve())).as_posix() for s in _specs(root, extra)]
    _, out = _run(top, "status", "--porcelain", "--", ".", *[f":(exclude,literal){m}" for m in mine], check=False)
    return [line[3:].split(" -> ")[-1].strip('"') for line in out.splitlines() if line.strip()]


def _write(root: Path, *args: str, wait: float = 20):
    """会改动仓库的命令。别的程序正在同一个仓库里提交时，等它做完再来，不删它的锁。"""
    end = time.monotonic() + wait
    while True:
        r = _run(root, *args, check=False, binary=True)
        why = (r.stderr or r.stdout).decode("utf-8", errors="replace").strip()
        if r.returncode == 0:
            return
        busy = "index.lock" in why or "cannot lock ref" in why
        if not busy or time.monotonic() > end:
            raise ProofTeXError("git_busy" if busy else "git_failed",
                                f"另一个程序正在这个仓库里使用 git，等了 {wait:.0f} 秒还没有结束。请稍后再试" if busy else f"提交失败：{why}")
        time.sleep(0.4)


def _identity(root: Path) -> list[str]:
    """作者没有设置过 git 身份时，仅为这次提交使用本机占位身份，不改动 git 配置。"""
    code, _ = _run(root, "var", "GIT_COMMITTER_IDENT", check=False)
    return [] if code == 0 else ["-c", "user.name=ProofTeX", "-c", "user.email=prooftex@localhost"]


def commit(root: Path, out_dir: str, message: str, extra=()) -> dict:
    """提交这份稿件中的全部改动（只限稿件目录和附加路径，不含编译输出），成为一个新版本。"""
    message = (message or "").strip()
    if not message:
        raise ProofTeXError("empty_message", "请填写版本说明")
    if has_commits(root) and not dirty_files(root, out_dir, extra):
        raise ProofTeXError("nothing_to_commit", "稿件没有新的改动")
    ex = _excludes(root, out_dir)
    specs = _specs(root, extra)
    _write(root, "add", "-A", "--", *specs, *ex)
    scope = ["--", *specs, *ex] if has_commits(root) else []
    _write(root, *_identity(root), "commit", "-q", "-m", message, *scope)
    return log(root, 1, extra)[0]


# ---------- 对比 ----------
_TOKEN = re.compile(r"\s+|[\u3400-\u9fff\uf900-\ufaff]|\d{1,3}(?:,\d{3})+(?:\.\d+)?(?!\d)|\d+\.\d+|\\[A-Za-z]+|[^\W\u3400-\u9fff\uf900-\ufaff]+|[^\s\w]")
_NEAR = 3  # 两处改动之间没变的词少于这么多（汉字两个算一个词），算同一处
_CONTEXT = 60  # 每处改动前后带多少字的原文


def _line_offsets(lines: list[str]) -> list[int]:
    out = [0]
    for x in lines:
        out.append(out[-1] + len(x))
    return out


@functools.lru_cache(maxsize=2048)  # 改一处重新编译后，其余各段还是原来那几对，不用再比
def _split(old: str, new: str) -> list[tuple[int, int, int, int]]:
    """把一段改动拆成几处：[(原文起, 止, 新文起, 止)]。整段重写或拆开会弄坏括号的不拆。

    很多稿件一段只占一行，不拆的话整段都算一处，看不出改了什么，也只能整段撤回。
    """
    whole = [(0, len(old), 0, len(new))]
    a, b = _TOKEN.findall(old), _TOKEN.findall(new)
    if not a or not b:
        return whole
    if len(a) * len(b) > 4_000_000:
        return _by_line(old, new) or whole
    pa, pb = _line_offsets(a), _line_offsets(b)
    groups: list[list[int]] = []
    same = 0
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag == "equal":
            same += pa[i2] - pa[i1]
            if groups and sum((0.5 if "\u3400" <= t[0] else 1) for t in a[i1:i2] if t[0].isalnum()) >= _NEAR:
                groups[-1].append(-1)  # 到此为止是一处
            continue
        if groups and groups[-1][-1] != -1:
            groups[-1][1], groups[-1][3] = i2, j2
        else:
            groups.append([i1, i2, j1, j2])
    if same < 0.35 * max(len(old), len(new)):
        return whole
    out = [(pa[g[0]], pa[g[1]], pb[g[2]], pb[g[3]]) for g in groups]
    return out if _balanced(old, new, out) else whole


def _balanced(old: str, new: str, parts) -> bool:
    """每一处单独撤回时，括号、公式和环境都还配得上。"""
    def balance(t: str) -> tuple:
        return t.count("{") - t.count("}"), t.count("$") % 2, t.count("\\begin") - t.count("\\end")
    return all(balance(old[x0:x1]) == balance(new[y0:y1]) for x0, x1, y0, y1 in parts)


def _by_line(old: str, new: str) -> list[tuple[int, int, int, int]]:
    """连着改了很多行、整段比太慢时：先给每一行找到改之前的那一行，再在两行之间拆。多出来的、少了的行各算一处。对不上时返回空的。"""
    a, b = old.splitlines(keepends=True), new.splitlines(keepends=True)
    pairs = _pair_lines(a, b)
    if not pairs:
        return []
    pa, pb, out, i, j = _line_offsets(a), _line_offsets(b), [], 0, 0
    for p, q in [*pairs, (len(a), len(b))]:
        if p > i or q > j:
            out.append((pa[i], pa[p], pb[j], pb[q]))
        if p < len(a) and a[p] != b[q]:
            out += [(pa[p] + x0, pa[p] + x1, pb[q] + y0, pb[q] + y1) for x0, x1, y0, y1 in _split(a[p], b[q])]
        i, j = p + 1, q + 1
    return out if _balanced(old, new, out) else []


def _pair_lines(a: list[str], b: list[str]) -> list[tuple[int, int]]:
    """哪一行对哪一行：前后次序不变，用词相近的总和最大。太长时只在行数没变时一行对一行。"""
    if len(a) * len(b) > 90_000:
        return [(k, k) for k in range(len(a))] if len(a) == len(b) else []
    wa, wb = ([{t.lower() for t in _TOKEN.findall(x) if t[0].isalnum() or t[0] == "\\"} for x in rows] for rows in (a, b))

    def like(x: set, y: set) -> float:
        s = 2 * len(x & y) / (len(x) + len(y)) if x and y else 0
        return s if s >= 0.4 else 0
    score = [[like(x, y) for y in wb] for x in wa]
    best = [[0.0] * (len(b) + 1) for _ in range(len(a) + 1)]
    for i in range(len(a) - 1, -1, -1):
        for j in range(len(b) - 1, -1, -1):
            best[i][j] = max(best[i + 1][j], best[i][j + 1], best[i + 1][j + 1] + score[i][j])
    out, i, j = [], 0, 0
    while i < len(a) and j < len(b):
        if score[i][j] and best[i][j] == best[i + 1][j + 1] + score[i][j]:
            out.append((i, j))
            i, j = i + 1, j + 1
        elif best[i][j] == best[i + 1][j]:
            i += 1
        else:
            j += 1
    return out


def _before(t: str) -> tuple[int, bool]:
    """改动前取多少字：不超过 _CONTEXT，从词的开头起。返回 (长度, 是否截断)。"""
    if len(t) <= _CONTEXT + 20:
        return len(t), False
    k = t.find(" ", len(t) - _CONTEXT)
    return len(t) - (k + 1 if k >= 0 else len(t) - _CONTEXT), True


def _after(t: str) -> tuple[int, bool]:
    if len(t) <= _CONTEXT + 20:
        return len(t), False
    k = t.rfind(" ", 0, _CONTEXT)
    return (k if k > 0 else _CONTEXT), True


def _hunks(rel: str, old: str, new: str, start: int) -> list[dict]:
    """逐处改动。old_text、new_text 带少量前后文，供显示；span 是新文件中真正变化的字符范围，restore 是它原来的内容。"""
    crlf = "\r\n" in new
    old = old.replace("\r\n", "\n")  # 只比较内容、不比较行尾：Windows 上检出的文件常为 CRLF，而仓库中是 LF
    if crlf:
        old = old.replace("\n", "\r\n")
    if old and not old.endswith("\n"):  # 文件末尾有没有换行不算改动；补上，恢复到中间时才不会和下一行连起来
        old += "\r\n" if crlf else "\n"
    a, b = old.splitlines(keepends=True), new.splitlines(keepends=True)
    oa, ob = _line_offsets(a), _line_offsets(b)
    out = []

    def add(old_lines, new_lines, old_text, new_text, char, span, restore, cut=(False, False)):
        out.append({"id": f"D{start + len(out) + 1}", "file": rel, "kind": "text", "old_lines": old_lines,
                    "new_lines": new_lines, "old_text": old_text, "new_text": new_text, "new_char": char,
                    "span": list(span), "restore": restore, "cut": list(cut)})

    def rows(offsets: list[int], s: int, e: int) -> list[int]:
        first = bisect.bisect_right(offsets, s, 0, len(offsets) - 1)
        return [first, max(first, bisect.bisect_left(offsets, e, 0, len(offsets) - 1))]

    sm = difflib.SequenceMatcher(None, [x.rstrip("\r\n") for x in a], [x.rstrip("\r\n") for x in b], autojunk=False)
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            continue
        ot, nt = "".join(a[i1:i2]), "".join(b[j1:j2])
        if nt and not nt.endswith("\n"):
            ot = ot.rstrip("\r\n")
        parts = _split(ot, nt) if tag == "replace" else [(0, len(ot), 0, len(nt))]
        if len(parts) == 1 and parts[0] == (0, len(ot), 0, len(nt)):
            add([i1 + 1, i2], [j1 + 1, j2], ot, nt, ob[j1], (ob[j1], ob[j2]), ot)
            continue
        for k, (x0, x1, y0, y1) in enumerate(parts):
            pre, cut0 = _before(nt[parts[k - 1][3] if k else 0:y0])  # 前后文不越过相邻的改动
            post, cut1 = _after(nt[y1:parts[k + 1][2] if k + 1 < len(parts) else len(nt)])
            left, right = nt[y0 - pre:y0], nt[y1:y1 + post]
            add(rows(oa, oa[i1] + x0, oa[i1] + x1), rows(ob, ob[j1] + y0, ob[j1] + y1),
                left + ot[x0:x1] + right, left + nt[y0:y1] + right, ob[j1] + y0 - pre,
                (ob[j1] + y0, ob[j1] + y1), ot[x0:x1], (cut0 or k > 0, cut1 or k + 1 < len(parts)))
    return out


def restore_edits(new: str, hunks: list[dict]) -> list[tuple[int, int, str, str]]:
    """把这几处恢复原样需要的行编辑（见 patch.apply_edits）。同一行上的几处合成一个编辑。"""
    lines = new.splitlines(keepends=True)
    nl = "\r\n" if "\r\n" in new else "\n"
    off = _line_offsets(lines)
    groups: list[list] = []  # [起始行, 结束行, 各处改动]
    for h in sorted(hunks, key=lambda h: h["span"]):
        s, e = h["span"]
        if h["new_lines"][1] < h["new_lines"][0]:  # 整行删除：在行首插回
            groups.append([h["new_lines"][1], h["new_lines"][1], [h]])
            continue
        l0 = bisect.bisect_right(off, s, 0, len(off) - 1) - 1
        l1 = max(l0 + 1, bisect.bisect_left(off, e))
        if groups and groups[-1][1] > l0:
            groups[-1][1] = max(groups[-1][1], l1)
            groups[-1][2].append(h)
        else:
            groups.append([l0, l1, [h]])
    out = []
    for l0, l1, hs in groups:
        text = expect = "".join(lines[l0:l1])
        for h in reversed(hs):
            text = text[:h["span"][0] - off[l0]] + h["restore"] + text[h["span"][1] - off[l0]:]
        # 新文件末尾没有换行时，在末尾恢复的内容要另起一行，否则会接在上一行后面，甚至被它的 % 注释掉
        if text and l0 and l0 == len(lines):
            before = out[-1][3] if out and out[-1][1] == l0 else lines[-1]
            if before and not before.endswith("\n"):
                text = nl + text
        out.append((l0, l1, expect, text))
    return out


def same(root: Path, base: str, current: dict[str, bytes], extra=()) -> bool:
    """某个提交和当前源码是不是一样，结果同 not compare(…)，但不必逐字去比：长稿比一次要几百毫秒。"""
    files = set(files_at(root, base, extra))
    olds = load(root, base, [f for f in files if f.lower().endswith(TEXT_EXT)])
    lines = lambda b: [x.rstrip("\r\n") for x in (b or b"").decode("utf-8", errors="replace").splitlines(keepends=True)]
    for rel in files | set(current):
        old, new = olds.get(rel), current.get(rel)
        if not rel.lower().endswith(TEXT_EXT) or old == new:
            continue
        changed = not (root / rel).exists() if new is None else lines(old) != lines(new)
        if changed:
            return False
    return True


def compare(root: Path, base: str, current: dict[str, bytes], extra=(), whole: bool = False) -> list[dict]:
    """某个提交与当前源码（编译快照）之间的改动。current：相对路径 → 内容。whole：current 是一整个版本，其中没有的文件就是删掉了。"""
    base_files = {f for f in files_at(root, base, extra)}
    olds = load(root, base, [f for f in base_files if f.lower().endswith(TEXT_EXT)])
    hunks: list[dict] = []
    for rel in sorted(base_files | set(current)):
        if not rel.lower().endswith(TEXT_EXT):
            continue
        old_b = olds.get(rel)
        new_b = current.get(rel)
        if old_b == new_b:
            continue
        if new_b is None and rel not in base_files:
            continue
        if new_b is None:  # 当前版本中已删除；只有编译用到的文件才在快照中，未用到的不算删除
            if not whole and (root / rel).exists():
                continue
            hunks.append({"id": f"D{len(hunks) + 1}", "file": rel, "kind": "deleted", "old_lines": None,
                          "new_lines": None, "old_text": old_b.decode("utf-8", errors="replace"), "new_text": "",
                          "new_char": None})
            continue
        old = old_b.decode("utf-8", errors="replace") if old_b is not None else ""
        new = new_b.decode("utf-8", errors="replace")
        hs = _hunks(rel, old, new, len(hunks))
        if old_b is None:
            for h in hs:
                h["kind"] = "added"
        hunks += hs
    return hunks
