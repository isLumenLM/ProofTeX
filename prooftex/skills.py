"""把使用说明（skill）装给本机的各个 AI 工具。

和 Orca 的做法一致：正本放在共享目录 ~/.agents/skills，不读共享目录的 AI 在自己的目录里放一个指向它的链接。
装了 Orca 时向它查询管着哪些 AI、各自的目录在哪；没装时按常见位置。只写本机文件，不联网、不发布。
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

NAME = "prooftex"


def orca_targets() -> tuple[Path, list[str], dict[Path, list[str]]] | None:
    """(共享的 skills 目录, 读它的 AI, {需要链接的 skills 目录: AI})。用 Orca 的预演模式查询，不会改动任何东西。"""
    exe = shutil.which("orca")
    if not exe:
        return None
    try:
        r = subprocess.run([exe, "skills", "install", "--skill", "orca-cli", "--dry-run", "--json"],
                           capture_output=True, encoding="utf-8", errors="replace", timeout=30, stdin=subprocess.DEVNULL)
        ops = json.loads(r.stdout)["plan"]["skills"][0]["ops"]
        shared = next(o for o in ops if o["role"] == "shared")
        return (Path(shared["path"]).parent, list(shared["agents"]),
                {Path(o["path"]).parent: list(o["agents"]) for o in ops if o["role"] == "agent"})
    except (OSError, ValueError, LookupError, TypeError, StopIteration, subprocess.SubprocessError):
        return None  # 版本不同或没有响应：按常见位置


def default_targets(home: Path) -> tuple[Path, list[str], dict[Path, list[str]]]:
    links = {home / ".claude": "claude", home / ".gemini" / "config": "antigravity"}
    return home / ".agents" / "skills", ["codex", "opencode", "pi", "copilot"], {
        d / "skills": [a] for d, a in links.items() if d.is_dir()}


def _write(d: Path, text: str) -> None:
    d.mkdir(parents=True, exist_ok=True)
    (d / "SKILL.md").write_text(text, encoding="utf-8", newline="\n")


def _link(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        import _winapi
        _winapi.CreateJunction(str(src), str(dst))  # 目录联接不需要管理员权限
    else:
        dst.symlink_to(src, target_is_directory=True)


def install(text: str, targets=None) -> list[tuple[str, str]]:
    """返回 [(AI, 结果)]。重复运行即更新。"""
    shared, readers, links = targets or orca_targets() or default_targets(Path.home())
    src = shared / NAME
    old = src / "SKILL.md"
    if src.exists() and not (old.is_file() and f"name: {NAME}\n" in old.read_text(encoding="utf-8", errors="replace")):
        return [("、".join(readers), f"没有写入：{src} 已有别的内容")]
    _write(src, text)
    out = [("、".join(readers), f"已写入 {src}")]
    for d, agents in links.items():
        dst, who = d / NAME, "、".join(agents)
        try:
            if dst.exists() and dst.resolve() == src.resolve():
                out.append((who, f"已链接 {dst}"))
            elif (dst / "SKILL.md").is_file() and f"name: {NAME}\n" in (dst / "SKILL.md").read_text(encoding="utf-8", errors="replace"):
                _write(dst, text)  # 以前单独装的一份：就地更新
                out.append((who, f"已更新 {dst}"))
            elif os.path.lexists(dst):
                out.append((who, f"没有写入：{dst} 已有别的内容"))
            else:
                try:
                    _link(src, dst)
                    out.append((who, f"已链接 {dst}"))
                except (OSError, ImportError, AttributeError):  # 文件系统不支持链接
                    _write(dst, text)
                    out.append((who, f"已写入 {dst}"))
        except OSError as e:
            out.append((who, f"没有写入：{e}"))
    return out
