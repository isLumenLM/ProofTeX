"""AI 在隔离环境、虚拟机或另一台电脑里运行时，经 ssh 使用这台电脑上的 ProofTeX。

那里看得到稿件文件夹（同一份文件），但读不到这台电脑上的 skill 和批注记录。做法：
- installer() 输出一段 shell 脚本，在那边运行一次，装上 skill 和转发脚本；
- 转发脚本把参数从标准输入传过来（不经过 cmd.exe 的引号规则，中文、换行、引号都不会变），由 unpack() 还原；
- 两边的路径不同，所以转发脚本在 AI 所在的文件夹放一个临时标记文件，这边据此认出是哪份稿件。认不出就拒绝，不猜。
"""
from __future__ import annotations

import io
import os
import re
import sys
from pathlib import Path

from prooftex import importer, prompt
from prooftex.errors import ProofTeXError

ALLOWED = ("comments", "progress", "reply", "respond", "reviews", "start", "finish", "cancel", "build", "info", "version", "papers", "skill")  # 作者的操作不转发
_PROBE = re.compile(r"\.prooftex-here-[\w-]+")

SCRIPT = r"""#!/bin/sh
# 使用另一台电脑上的 ProofTeX：把命令经 ssh 转过去运行。由 prooftex skill --for-ssh 生成。
self=$(cd "$(dirname "$0")" && pwd)/prooftex
probe= given= prev=
for a in "$@"; do case "$a" in --project | --project=*) given=1 ;; esac; done
if [ -z "$given" ]; then # 让那边认出当前文件夹是哪份稿件
  probe=.prooftex-here-$$-$(date +%s)
  : > "$probe" || { echo "当前文件夹不能写入，没法确认是哪份稿件。请在稿件文件夹里运行。" >&2; exit 1; }
  trap 'rm -f "$probe"' EXIT
  trap 'exit 1' INT TERM
fi
{
  printf '%s\0%s\0' "$self" "$probe"
  for a in "$@"; do
    if [ "$prev" = --file ]; then
      if [ "$a" = - ]; then cat; else cat -- "$a"; fi
      printf '\0'
    else printf '%s\0' "$a"; fi
    prev=$a
  done
} | ${PROOFTEX_SSH:-ssh} -o BatchMode=yes @HOST@ '@REMOTE@'
code=$?
[ $code -ne 255 ] || echo "没能连上运行 ProofTeX 的电脑。稍等再试一次；还不行就告诉作者。" >&2
exit $code
"""

NOTE = """
你所在的环境和作者的电脑是分开的，这个命令会替你转到作者的电脑上运行：

- 在稿件文件夹里运行，它会自动认出是哪份稿件。
- 输出里 `D:/…` 这样的稿件目录是作者电脑上的路径，和你当前的稿件文件夹是同一份文件。读写稿件用当前文件夹里的相对路径；命令里的 `--project "D:/…"` 照抄。
- 编译和存版本由 `finish` 在作者的电脑上完成，你这边不需要装 TeX，也不需要运行 git。
"""


def installer(host: str, script: str) -> str:
    """在 AI 所在的环境里运行一次的安装脚本。script：这台电脑上 prooftex.cmd 的完整路径。"""
    if not re.fullmatch(r"[\w.@-]+", host) or host.startswith("-"):
        raise ProofTeXError("bad_host", f"ssh 主机名不对：{host}")
    if "'" in script or '"' in script:
        raise ProofTeXError("bad_path", "ProofTeX 所在的路径里有引号，不能生成脚本")
    if script.lower().endswith((".cmd", ".exe")):
        remote = f'call "{script}" remote'
    else:  # 仓库里的是 sh 脚本；按包安装的是可直接运行的程序
        remote = f'sh "{script}" remote' if script.endswith("/scripts/prooftex") else f'"{script}" remote'
    skill = prompt.skill_text("@COMMAND@", NOTE)
    wrap = SCRIPT.replace("@HOST@", host).replace("@REMOTE@", remote)
    return f"""set -e
dir=${{PROOFTEX_SKILL_DIR:-$HOME/.agents/skills/prooftex}}
mkdir -p "$dir"
dir=$(cd "$dir" && pwd)
cat > "$dir/prooftex" <<'PROOFTEX_END'
{wrap}PROOFTEX_END
case "$dir" in *" "*) cmd="sh \\"$dir/prooftex\\"" ;; *) cmd="sh $dir/prooftex" ;; esac
cat > "$dir/SKILL.tmp" <<'PROOFTEX_END'
{skill}PROOFTEX_END
sed "s|@COMMAND@|$cmd|g" "$dir/SKILL.tmp" > "$dir/SKILL.md"
rm "$dir/SKILL.tmp"
echo "已写入 $dir"
if [ -z "$PROOFTEX_SKILL_DIR" ]; then
  for d in "$HOME/.claude" "$HOME/.gemini/config"; do
    [ -d "$d" ] || continue
    l=$d/skills/prooftex
    if [ -e "$l" ] && [ ! -L "$l" ]; then echo "没有写入：$l 已有别的内容"; continue; fi
    mkdir -p "$d/skills"
    ln -sfn "$dir" "$l"
    echo "已链接 $l"
  done
fi
echo "重新打开 AI 后生效。"
"""


def unpack(data: bytes) -> list[str]:
    """还原转发来的参数，并补上稿件目录。"""
    parts = data.split(b"\0")
    if len(parts) < 3 or parts[-1]:
        raise ProofTeXError("bad_request", "没有收到完整的命令，请再运行一次")
    command, probe, *args = parts[:-1]
    os.environ["PROOFTEX_COMMAND"] = command.decode("utf-8")
    if "--file" in [a.decode("utf-8", "replace") for a in args]:
        i = args.index(b"--file")
        if i + 1 < len(args):
            sys.stdin = io.TextIOWrapper(io.BytesIO(args[i + 1]), encoding="utf-8")
            args[i + 1] = b"-"
    argv = [a.decode("utf-8") for a in args]
    root = _find(probe.decode("utf-8")) if probe else None  # 先找到并删掉标记文件，免得被存进版本
    if not argv or argv[0].startswith("-"):
        return argv
    if argv[0] not in ALLOWED:
        raise ProofTeXError("not_for_ai", f"{argv[0]} 是作者的操作，不能从这里运行")
    if argv[0] in ("skill", "papers") or not probe:
        return argv
    if root is None:
        raise ProofTeXError("not_opened", "当前文件夹不是 ProofTeX 里打开过的稿件。请换到稿件文件夹运行，或请作者先在 ProofTeX 中打开它。")
    return [*argv, "--project", str(root)] if argv[0] == "version" else [argv[0], "--project", str(root), *argv[1:]]


def _find(probe: str) -> Path | None:
    """标记文件在哪份打开过的稿件里：可能就在稿件文件夹，也可能在它的上级（几份稿件共用的仓库）或子文件夹。"""
    if not _PROBE.fullmatch(probe):
        raise ProofTeXError("bad_request", "没有收到完整的命令，请再运行一次")
    for r in importer.recent():  # 当前打开的排在最前
        root = Path(r["path"])
        for f in (root / probe, *(d / probe for d in root.parents), *root.glob(f"*/{probe}"), *root.glob(f"*/*/{probe}")):
            if f.is_file():
                f.unlink(missing_ok=True)
                return root
    return None
