"""把写好的临时文件换到位。"""
from __future__ import annotations

import os
import time
from pathlib import Path

WAITS = (0.02, 0.05, 0.1, 0.2, 0.4, 0.8)


def settle(tmp: Path, f: Path) -> None:
    """Windows 上，杀毒软件、同步盘或别的编辑器正好开着这个文件时，换不进去；多半一眨眼就好，等一等再试。换不成就不留下临时文件。"""
    try:
        for wait in (*WAITS, None):
            try:
                return os.replace(tmp, f)
            except PermissionError:
                if wait is None or os.name != "nt" or not os.access(f, os.W_OK):
                    raise
                time.sleep(wait)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


def why(e: OSError, f: Path) -> str:
    """写不进去的原因，说给作者听。"""
    if isinstance(e, PermissionError):
        if f.is_file() and not os.access(f, os.W_OK):
            return f"{f.name} 是只读文件，请先去掉只读"
        if os.name == "nt":
            return f"{f.name} 正被别的程序占用。关掉那个程序，或过一会儿再试"
        return f"没有权限写 {f.name}"
    return f"写不进 {f.name}（{e.strerror or e}）"
