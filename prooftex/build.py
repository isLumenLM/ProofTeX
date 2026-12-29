"""调用 latexmk 编译项目。

- 未信任的项目不读取项目自带的 latexmkrc（它是 Perl 脚本），用 -norc 并在命令行指定引擎；
- 始终启用 SyncTeX、禁用 shell escape；
- 支持通过 SSH 在另一台共享同一目录的机器上编译（PROOFTEX_REMOTE_HOST + PROOFTEX_PATH_MAP）。
"""
from __future__ import annotations

import os
import re
import shlex
import subprocess
from dataclasses import dataclass
from pathlib import Path, PureWindowsPath

ENGINES = {"xelatex": "-xelatex", "pdflatex": "-pdf", "lualatex": "-lualatex"}


@dataclass
class BuildConfig:
    main: str = "main.tex"
    out_dir: str = "build"
    engine: str = "xelatex"
    trusted: bool = False

    @property
    def stem(self) -> str:
        return Path(self.main).stem


def latexmk_args(cfg: BuildConfig, root: Path, revision: bool = False) -> list[str]:
    if cfg.engine not in ENGINES:
        raise ValueError(f"不支持的引擎：{cfg.engine}")
    args = ["latexmk"]
    if cfg.trusted and (root / "latexmkrc").is_file():
        args += ["-r", "latexmkrc"]  # 信任后沿用项目自己的编译配置
    else:
        args += ["-norc"]
    args += [
        ENGINES[cfg.engine],
        "-synctex=1",
        "-interaction=nonstopmode",
        "-file-line-error",
        "-halt-on-error",
        f"-outdir={cfg.out_dir}",
        # latexmk 自身选项，透传给 TeX 引擎。有 EPS 插图时 pdfLaTeX 要调用 TeX 自带的转换程序：
        # 改用受限模式，只放行 TeX 发行版白名单中的程序，仍不能执行任意命令
        "-latexoption=-shell-restricted" if _has_eps(root) else "-no-shell-escape",
        # 修订稿沿用已有的参考文献；同名文件换了读取位置时 latexmk 看不出变化，要强制编译
        *(["-bibtex-", "-g"] if revision else []),
        cfg.main,
    ]
    return args


def _has_eps(root: Path) -> bool:
    for _, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        if any(f.lower().endswith((".eps", ".ps")) for f in files):
            return True
    return False


def _remote() -> tuple[str, str, str] | None:
    host = os.environ.get("PROOFTEX_REMOTE_HOST")
    mapping = os.environ.get("PROOFTEX_PATH_MAP")  # 形如 /projects/x/ProofTeX=D:\Projects\ProofTeX
    if not host or not mapping or "=" not in mapping:
        return None
    local, remote = mapping.split("=", 1)
    return host, local.rstrip("/"), remote.rstrip("\\/")


def _cmd_quote(arg: str) -> str:
    if arg and not any(c in arg for c in ' \t"&|<>^%'):
        return arg
    return '"' + arg.replace('"', '""') + '"'


def run(cfg: BuildConfig, root: Path, timeout: int = 600, search: str | None = None) -> tuple[int, str, str]:
    """编译项目。返回 (退出码, 合并输出, 实际命令描述)。search：编译修订稿，优先从这个文件夹读取输入文件。"""
    code, out, desc = run_tool(latexmk_args(cfg, root, bool(search)), root, timeout, search=search)
    return code, _decode(out), desc


def run_tool(args: list[str], root: Path, timeout: int = 600, search: str | None = None,
             stdout_only: bool = False) -> tuple[int, bytes, str]:
    """在 root 目录运行 TeX 工具（本机，或按 PROOFTEX_REMOTE_HOST 通过 SSH）。返回原始字节输出。"""
    remote = _remote()
    own = {"max_print_line": "1000"}  # TeX 默认满 79 个字符就折行，报错和告警会断成两截
    if search:
        sep, old = (";", "") if remote else (os.pathsep, os.environ.get("TEXINPUTS", ""))
        own["TEXINPUTS"] = f"{search}{sep}.{sep}{old}"  # 末尾的分隔符表示再查默认路径
    if remote:
        host, local, rdir = remote
        rel = root.resolve().as_posix()
        if not (rel == local or rel.startswith(local + "/")):
            raise ValueError(f"项目 {rel} 不在 PROOFTEX_PATH_MAP 的本地前缀 {local} 之下")
        win = str(PureWindowsPath(rdir) / PureWindowsPath(rel[len(local):].lstrip("/")))
        remote_cmd = f"cd /d {_cmd_quote(win)} && " + "".join(
            f'set "{k}={v}" && ' for k, v in own.items()) + " ".join(_cmd_quote(a) for a in args)
        full = ["ssh", "-o", "BatchMode=yes", host, remote_cmd]
        desc = f"ssh {host} {remote_cmd}"
    else:
        full = args
        desc = shlex.join(args)
    try:
        p = subprocess.run(full, cwd=root, capture_output=True, timeout=timeout, env={**os.environ, **own})
    except FileNotFoundError as e:
        return 127, f"找不到可执行文件：{e.filename}".encode("utf-8"), desc
    except subprocess.TimeoutExpired:
        return 124, f"运行超时（{timeout}s）".encode("utf-8"), desc
    if stdout_only and p.returncode == 0:
        return 0, p.stdout, desc
    return p.returncode, p.stdout + (b"\n" + p.stderr if p.stderr else b""), desc


def _decode(out: bytes) -> str:
    for enc in ("utf-8", "gbk"):
        try:
            return out.decode(enc)
        except UnicodeDecodeError:
            continue
    return out.decode("utf-8", "replace")


_ERR = re.compile(r"^(?:\./)?([^\s:][^:\n]*\.\w+):(\d+): (.+)$", re.M)
_UNDEF = re.compile(r"(Citation|Reference) [`']([^']+)' (?:on page \S+ )?undefined")


def parse_errors(output: str) -> list[dict]:
    """从 -file-line-error 格式的输出中取错误：[{file, line, message}]，去重，最多 5 条。"""
    out = []
    text = output.replace("\r\n", "\n")
    for m in _ERR.finditer(text):
        f, ln, msg = m.groups()
        if len(m[0]) == 79 and (rest := text[m.end() + 1:].split("\n", 1)[0].rstrip()):  # 不认 max_print_line 的 TeX：接上折到下一行的
            msg += rest
        if f.endswith(".tlu"):  # TeX Live 启动脚本自己的报错，与稿件无关
            continue
        e = {"file": f.replace("\\", "/"), "line": int(ln), "message": msg.strip()}
        near = re.search(rf"^l\.{ln} (.*)$", text[m.end():m.end() + 600], re.M)
        if near and near[1].strip():
            e["near"] = near[1].strip()  # 出错处之前的源码
        if e not in out:
            out.append(e)
    return out[:5]


_TOC = re.compile(r"\\contentsline\s*\{(part|chapter|(?:sub){0,2}section)\}\s*\{|\\@input\s*\{([^{}]+)\}")


def _group(s: str, i: int) -> tuple[str, int]:
    """从 i 开始（左括号之后）到配对的右括号：内容，和右括号之后的位置。"""
    a, depth = i, 1
    while i < len(s) and depth:
        if s[i] == "\\":
            i += 1
        else:
            depth += {"{": 1, "}": -1}.get(s[i], 0)
        i += 1
    return s[a:i - 1], i


def section_numbers(out: Path, stem: str) -> list[list[str]]:
    """排版出来的章节编号：[[命令, 编号, 标题]]，按在论文里的先后；没有编号的为空。取自 .aux 里写给目录的那几行，稿件里没有目录也有。"""
    rows, seen = [], set()

    def walk(name: str) -> None:
        f = out / name
        if f in seen or not f.is_file():
            return
        seen.add(f)
        s = f.read_bytes().decode("utf-8", "replace")
        for m in _TOC.finditer(s):
            if m[2]:
                walk(m[2])
                continue
            text, no = _group(s, m.end())[0], ""
            if num := re.match(r"\s*\\numberline\s*\{", text):
                no, end = _group(text, num.end())
                text = text[end:]
            rows.append([m[1], " ".join(re.sub(r"\\[A-Za-z@]+\*?|[{}$~]", " ", no).split()), text])
    walk(f"{stem}.aux")
    return rows


def parse_undefined(log: str) -> list[dict]:
    """最终日志中的未定义引用：[{kind: citation|reference, key}]。日志按 79 列折行，先接回。"""
    joined = re.sub(r"(?<=[^\n]{79})\n", "", log.replace("\r\n", "\n"))
    out = []
    for kind, key in _UNDEF.findall(joined):
        e = {"kind": kind.lower(), "key": key}
        if e not in out:
            out.append(e)
    return out[:50]
