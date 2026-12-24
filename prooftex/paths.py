"""应用数据目录、项目标识与安全路径解析。

数据库、快照和日志放在用户应用数据目录，按项目隔离，不写入论文仓库。
"""
from __future__ import annotations

import hashlib
import os
import re
import sys
import time
from contextlib import contextmanager
from pathlib import Path

from prooftex.errors import ProofTeXError


def app_home() -> Path:
    env = os.environ.get("PROOFTEX_HOME")
    if env:
        return Path(env)
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "ProofTeX"
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "prooftex"


def project_root(path: str | os.PathLike) -> Path:
    root = Path(path).expanduser().resolve()
    if not root.is_dir():
        raise ProofTeXError("project_not_found", f"项目目录不存在：{root}")
    return root


def project_id(root: Path) -> str:
    key = os.path.normcase(str(root))
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:16]


def project_data_dir(root: Path) -> Path:
    d = app_home() / "projects" / project_id(root)
    d.mkdir(parents=True, exist_ok=True)
    return d


def safe_rel(root: Path, rel: str) -> str:
    """把用户或 Agent 给出的相对路径规范化为项目内的 POSIX 相对路径。

    拒绝绝对路径、路径穿越，以及解析后（符号链接、目录联接）落在项目外的路径。
    """
    if not rel:
        raise ProofTeXError("bad_path", "路径为空")
    norm = rel.replace("\\", "/")
    # 在 Linux 上 Windows 盘符路径和 UNC 路径不会被识别为绝对路径，需显式拒绝
    if re.match(r"^[A-Za-z]:", norm) or norm.startswith("//"):
        raise ProofTeXError("bad_path", f"只接受项目相对路径：{rel}")
    p = Path(norm)
    if p.is_absolute() or p.drive:
        raise ProofTeXError("bad_path", f"只接受项目相对路径：{rel}")
    resolved = (root / p).resolve()
    try:
        out = resolved.relative_to(root)
    except ValueError:
        raise ProofTeXError("path_outside_project", f"路径在项目之外：{rel}") from None
    return out.as_posix()


@contextmanager
def file_lock(path: Path, timeout: float):
    """跨进程互斥。进程退出（包括被强制结束）时由系统自动释放。"""
    with open(path, "a+b") as f:
        end = time.monotonic() + timeout
        while True:
            try:
                if sys.platform == "win32":
                    import msvcrt
                    f.seek(0)
                    msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() > end:
                    raise ProofTeXError("build_running", "另一个编译一直没有结束") from None
                time.sleep(0.2)
        try:
            yield
        finally:
            if sys.platform == "win32":
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
