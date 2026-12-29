"""`prooftex` 命令行。默认输出 JSON，供外部 Agent 解析。

AI 常用：`comments` 读批注，`reply` 回复；要改稿件时 `start`、改、逐条 `reply`、`finish`。
`prooftex author ...` 是作者操作，供脚本和测试使用。
注意：CLI 无法验证调用者身份，author 子命令不是安全边界，Agent 不应调用。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
from pathlib import Path

from prooftex import __version__
from prooftex.errors import ProofTeXError
from prooftex import doctor, handoff, importer, letter, progress, papers, prompt, remote, reviews, skills, vcs, versions
from prooftex.service import STATUSES, Project


def _rect(s: str) -> list[float]:
    parts = [float(x) for x in s.split(",")]
    if len(parts) != 4:
        raise argparse.ArgumentTypeError("矩形格式为 x0,y0,x1,y1（PDF 点，左上原点）")
    x0, y0, x1, y1 = parts
    return [min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)]


class _Parser(argparse.ArgumentParser):
    """用错命令时，除了 argparse 的说明，再给出最可能想用的命令。读这些输出的多半是 AI。"""

    def error(self, message: str):
        import difflib
        m = re.search(r"argument cmd: invalid choice: '([^']*)'", message)
        hint = f"用法说明：{_command()} skill；全部命令：{_command()} --help"
        if m:
            message = f"没有 {m[1]} 这个命令。"
            near = difflib.get_close_matches(m[1], ["comments", "reply", "start", "finish", "cancel", "build", "papers", "skill"], 1)
            if near:
                message += f"是不是要用 {near[0]}？"
        else:
            hint = f"完整用法：{_command()} {' '.join(self.prog.split()[1:] + ['--help'])}"
            self.print_usage(sys.stderr)
        self.exit(2, f"{message}\n{hint}\n")


def build_parser() -> argparse.ArgumentParser:
    common = _Parser(add_help=False)
    common.add_argument("--project", help="稿件目录；省略时为当前目录所在的稿件，否则为界面中打开的稿件")
    common.add_argument("--json", action="store_true", help="输出 JSON（默认即为 JSON，保留以兼容）")

    p = _Parser(prog="prooftex", description="ProofTeX：与 AI 共同撰写 LaTeX 论文")
    p.add_argument("--version", action="version", version=f"prooftex {__version__}")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("doctor", help="检查这台电脑上需要的程序是否齐全（只读，不联网）")
    s.add_argument("--json", action="store_true", help="输出 JSON")
    s.set_defaults(fn=None)

    s = sub.add_parser("info", parents=[common], help="项目配置与最近编译")
    s.set_defaults(fn=lambda pr, a: pr.info())

    s = sub.add_parser("init", parents=[common], help="设置主文件、输出目录和引擎")
    s.add_argument("--main")
    s.add_argument("--out-dir")
    s.add_argument("--engine", choices=["xelatex", "pdflatex", "lualatex"])
    s.add_argument("--extra-path", action="append", help="稿件文件夹外、属于这份稿件的路径（可重复），如 ../shared/refs.bib")
    s.add_argument("--detect-extra", action="store_true", help="自动识别稿件引用的文件夹外路径")
    s.set_defaults(fn=_init)

    s = sub.add_parser("build", parents=[common], help="编译并迁移批注位置")
    s.add_argument("--timeout", type=int, default=600)
    s.set_defaults(fn=lambda pr, a: pr.build(timeout=a.timeout))

    # ---- Agent 接口 ----
    s = sub.add_parser("progress", parents=[common], help="写作进度：每一节的字数、待补的地方、批注和是否定稿（纯文本，只读）")
    s.set_defaults(fn=lambda pr, a: progress.report(pr) if a.json else progress.text(pr))

    s = sub.add_parser("papers", help="全部稿件：各有多少批注待处理、写作进度和截止日期（纯文本，只读）")
    s.add_argument("--json", action="store_true", help="输出 JSON")
    s.set_defaults(fn=None)

    s = sub.add_parser("reply", parents=[common], help="AI 回复一条批注，作者的界面立即显示")
    s.add_argument("id")
    s.add_argument("text", nargs="*", help="回复内容")
    s.add_argument("--file", help="从 UTF-8 文本文件读取回复内容；- 为标准输入")
    s.add_argument("--done", action="store_true", help="已按这条批注改好稿件")
    s.add_argument("--agent", help="AI 的名字，显示在回复旁")
    s.set_defaults(fn=lambda pr, a: handoff.reply(pr, a.id.upper(), _reply_text(a), a.done, a.agent))

    s = sub.add_parser("respond", parents=[common], help="审稿意见：写给审稿人的回复，进回复信")
    s.add_argument("id")
    s.add_argument("text", nargs="*", help="回复内容")
    s.add_argument("--file", help="从 UTF-8 文本文件读取；- 为标准输入")
    s.add_argument("--where", action="append", metavar="文件:起-止", help="改在了哪里，改动后的行号；可重复")
    s.add_argument("--replace", action="store_true", help="覆盖作者改过的回复")
    s.add_argument("--agent", help="AI 的名字")
    s.set_defaults(fn=lambda pr, a: reviews.respond(pr, a.id.upper(), _reply_text(a), "agent", a.agent, a.where, a.replace))

    s = sub.add_parser("reviews", parents=[common], help="审稿意见：列出进度；--file 从文本导入")
    s.add_argument("--file", help="审稿意见的 UTF-8 文本文件；- 为标准输入")
    s.add_argument("--new-round", action="store_true", help="新一轮审稿的意见")
    s.set_defaults(fn=_reviews)

    s = sub.add_parser("letter", parents=[common], help="导出回复信（.docx 或 .tex）")
    s.add_argument("--out", required=True, help="保存到哪个文件，按扩展名决定格式")
    s.set_defaults(fn=_letter)

    s = sub.add_parser("start", parents=[common], help="AI 要改稿件时先运行：领取批注，输出任务、规则和交回方法")
    s.add_argument("ids", nargs="*", help="只处理这些批注，如 C001 C003（默认全部等待处理的）")
    s.add_argument("--agent", help="AI 的名字，显示在界面上")
    s.add_argument("--takeover", action="store_true", help="前一个 AI 已经停下、没有交回时，接过来重新领取")
    s.set_defaults(fn=lambda pr, a: handoff.start(pr, [i.upper() for i in a.ids] or None, a.agent, _command(), a.takeover))

    s = sub.add_parser("finish", parents=[common], help="AI 改完后：编译，存为新版本")
    s.add_argument("-m", "--message", required=True, help="一句话概括改了什么")
    s.add_argument("--agent")
    s.set_defaults(fn=lambda pr, a: handoff.finish(pr, a.message, a.agent))

    s = sub.add_parser("cancel", parents=[common], help="AI 放弃这次处理，批注恢复为待处理")
    s.set_defaults(fn=lambda pr, a: handoff.cancel(pr))

    s = sub.add_parser("skill", help="输出给 AI 工具的使用说明；--install 装给本机的各个 AI")
    s.add_argument("--install", nargs="?", const="", metavar="文件夹", help="装给 Orca 管理的各个 AI（没有 Orca 时按常见位置）；给出文件夹则只写入那里")
    s.add_argument("--for-ssh", metavar="主机名", help="输出安装脚本：AI 在隔离环境或另一台电脑里、经 ssh 连接这台电脑时使用")
    s.set_defaults(fn=None)

    sub.add_parser("remote", help="由 --for-ssh 装的转发脚本调用：从标准输入读取命令")

    s = sub.add_parser("comments", parents=[common], help="读批注：位置、原文、作者的话和讨论（纯文本，只读）")
    s.set_defaults(fn=lambda pr, a: _live(pr.list_comments()) if a.json else prompt.comments_text(pr, _command(), handoff.current(pr)))
    cm = s.add_subparsers(dest="sub", required=False)

    s = cm.add_parser("list", parents=[common])
    s.add_argument("--status", choices=STATUSES)
    s.add_argument("--all", action="store_true", help="连同已解决的")
    s.set_defaults(fn=lambda pr, a: pr.list_comments(a.status) if a.status or a.all else _live(pr.list_comments()))

    s = cm.add_parser("show", parents=[common], help="一条或几条批注的全文和讨论（纯文本）")
    s.add_argument("ids", nargs="+")
    s.set_defaults(fn=lambda pr, a: prompt.show(pr, [i.upper() for i in a.ids]))

    s = cm.add_parser("get", parents=[common])
    s.add_argument("id")
    s.add_argument("--context-lines", type=int, default=3)
    s.set_defaults(fn=lambda pr, a: pr.get_comment(a.id, a.context_lines))

    s = cm.add_parser("claim", parents=[common], help="开始处理（状态改为处理中）")
    s.add_argument("id")
    s.add_argument("--version", type=int, required=True, help="get 返回的版本号")
    s.add_argument("--agent")
    s.set_defaults(fn=lambda pr, a: pr.claim(a.id, a.version, a.agent))

    s = cm.add_parser("reply", parents=[common])
    s.add_argument("id")
    s.add_argument("--text", required=True)
    s.add_argument("--agent")
    s.set_defaults(fn=lambda pr, a: pr.reply(a.id, a.text, "agent", a.agent))

    s = cm.add_parser("submit", parents=[common], help="标明已处理，等作者确认")
    s.add_argument("id")
    s.add_argument("--version", type=int, required=True, help="get 返回的版本号；过期会被拒绝")
    s.add_argument("--summary", help="修改说明")
    s.add_argument("--revision", type=int)
    s.add_argument("--agent")
    s.set_defaults(fn=lambda pr, a: pr.submit(a.id, a.version, a.summary, a.revision, a.agent))

    s = sub.add_parser("prompt", parents=[common], help="给不能运行命令的 AI：输出任务说明，由它改文件后用 git 提交")
    s.add_argument("--instruction", default="", help="批注之外的要求")
    s.set_defaults(fn=lambda pr, a: {"prompt": prompt.build_prompt(
        pr, [c for c in prompt.open_comments(pr) if not prompt.waits_author(c)], a.instruction)})

    ve = sub.add_parser("version", help="git 版本：查看、对比、提交新版本（只作用于本稿件目录）").add_subparsers(dest="sub", required=True)
    s = ve.add_parser("log", parents=[common], help="改动过本稿件的提交，新的在前")
    s.set_defaults(fn=lambda pr, a: {"commits": vcs.log(pr.root, extra=pr.extra_paths())})
    s = ve.add_parser("diff", parents=[common], help="当前编译所用源码相对某个版本的改动（默认：上一版）")
    s.add_argument("--base")
    s.set_defaults(fn=_version_diff)
    s = ve.add_parser("commit", parents=[common], help="把本稿件的全部改动提交为新版本；已处理的批注等作者确认")
    s.add_argument("-m", "--message", required=True)
    s.set_defaults(fn=lambda pr, a: {"commit": versions.commit(pr, a.message)})
    s = ve.add_parser("init", parents=[common], help="稿件不在 git 仓库中时：初始化并提交初始版本")
    s.set_defaults(fn=lambda pr, a: {"commit": versions.init(pr)})

    # ---- 作者操作 ----
    au = sub.add_parser("author", help="作者操作；Agent 不应调用").add_subparsers(dest="sub", required=True)

    s = au.add_parser("trust", parents=[common], help="信任项目：允许使用项目自带的 latexmkrc")
    s.set_defaults(fn=lambda pr, a: pr.trust())

    s = au.add_parser("add", parents=[common], help="新建批注（PDF 选区或源码行）")
    s.add_argument("--body", required=True)
    s.add_argument("--page", type=int)
    s.add_argument("--rect", type=_rect, action="append", help="x0,y0,x1,y1，可重复")
    s.add_argument("--text", default="", help="选中的文字；框选图片等可省略")
    s.add_argument("--file")
    s.add_argument("--line", type=int)
    s.add_argument("--line-end", type=int)
    s.set_defaults(fn=_author_add)

    s = au.add_parser("reply", parents=[common])
    s.add_argument("id")
    s.add_argument("--text", required=True)
    s.set_defaults(fn=lambda pr, a: pr.reply(a.id, a.text, "author"))

    s = au.add_parser("resolve", parents=[common], help="确认已解决")
    s.add_argument("id")
    s.set_defaults(fn=lambda pr, a: pr.resolve(a.id))

    s = au.add_parser("reject", parents=[common], help="退回，要求重写")
    s.add_argument("id")
    s.add_argument("--reason", required=True)
    s.set_defaults(fn=lambda pr, a: pr.reject(a.id, a.reason))

    s = au.add_parser("reopen", parents=[common])
    s.add_argument("id")
    s.set_defaults(fn=lambda pr, a: pr.reopen(a.id))

    s = au.add_parser("confirm-anchor", parents=[common], help="手动确认待确认批注的位置")
    s.add_argument("id")
    s.add_argument("--file", required=True)
    s.add_argument("--line", type=int, required=True)
    s.add_argument("--line-end", type=int)
    s.set_defaults(fn=lambda pr, a: pr.confirm_anchor(a.id, a.file, a.line, a.line_end))

    s = sub.add_parser("serve", help="启动本机阅读页（作者界面）")
    s.add_argument("--project", help="稿件文件夹；省略时打开最近一次的稿件，没有则在页面中选择")
    s.add_argument("--port", type=int, default=8765)
    s.add_argument("--open", action="store_true", help="启动后用默认浏览器打开")
    s.add_argument("--restart", action="store_true", help="已在运行时先关掉旧的再启动")
    s.set_defaults(fn=None)

    s = sub.add_parser("import", help="导入稿件：本机文件夹或 zip 压缩包（如 Overleaf 导出）")
    s.add_argument("source", help="稿件文件夹或 .zip 文件")
    s.add_argument("--to", help="zip 解压到的文件夹（默认：文档/ProofTeX 稿件/<名称>）")
    s.add_argument("--main", help="主文件（默认自动识别）")
    s.add_argument("--engine", choices=["xelatex", "pdflatex", "lualatex"], help="编译引擎（默认自动识别）")
    s.add_argument("--build", action="store_true", help="导入后立即编译")
    s.set_defaults(fn=None)

    an = sub.add_parser("anchors", help="批注定位").add_subparsers(dest="sub", required=True)
    s = an.add_parser("refresh", parents=[common], help="按源码变动迁移批注位置")
    s.set_defaults(fn=lambda pr, a: pr.refresh_anchors())
    return p


def _reply_text(a) -> str:
    if a.file:
        data = sys.stdin.buffer.read() if a.file == "-" else Path(a.file).read_bytes()
        return data.decode("utf-8-sig").replace("\r\n", "\n")
    return " ".join(a.text)


def _find_project(given: str | None) -> str:
    """AI 不一定在稿件目录里运行：当前目录不属于任何稿件时，用作者在界面中打开的那一份。"""
    if given:
        return given
    cwd = Path.cwd().resolve()
    known = [Path(r["path"]) for r in importer.recent()]
    for k in known:
        if cwd == k or cwd.is_relative_to(k):
            return str(k)
    if any(cwd.glob("*.tex")) or not known:
        return "."
    return str(known[0])


def _skill(a) -> int:
    if a.for_ssh:
        script = Path(__file__).resolve().parents[1] / "scripts" / "prooftex"
        here = os.environ.get("PROOFTEX_COMMAND") or (str(script) if script.is_file() else shutil.which("prooftex"))
        if not here:
            sys.stderr.write("找不到 prooftex 命令。按包安装时，先把它所在的文件夹加进 PATH（pipx ensurepath）。\n")
            return 2
        sys.stdout.buffer.write(remote.installer(a.for_ssh, here).encode("utf-8"))  # 按原样输出：Windows 会把换行改成 CRLF，sh 不认
        return 0
    text = prompt.skill_text(_command())
    if a.install is None:
        sys.stdout.write(text)
        return 0
    if not a.install:
        rows = skills.install(text)
        sys.stdout.write("\n".join(f"{who}：{what}" for who, what in rows) + "\n重新打开 AI 后生效。\n")
        return 1 if any(what.startswith("没有写入") for _, what in rows) else 0
    d = Path(a.install).expanduser()
    d.mkdir(parents=True, exist_ok=True)
    (d / "SKILL.md").write_text(text, encoding="utf-8", newline="\n")
    sys.stdout.write(f"已写入 {d / 'SKILL.md'}。重新打开 AI 后生效。\n")
    return 0


def _command() -> str:
    """说明中给 AI 用的命令：经启动脚本运行时是脚本的完整路径，在任何目录都能用。"""
    cmd = os.environ.get("PROOFTEX_COMMAND")
    cmd = cmd and cmd.replace("\\", "/")  # 正斜杠在 cmd、PowerShell 和 bash 中都能用
    if cmd and cmd.startswith("/"):  # Linux、macOS 和 WSL：不依赖脚本的可执行权限
        return f'sh "{cmd}"' if " " in cmd else f"sh {cmd}"
    return (f'"{cmd}"' if " " in cmd else cmd) if cmd else f'"{Path(sys.executable).as_posix()}" -m prooftex'


def _init(pr: Project, a) -> dict:
    pr.init(a.main, a.out_dir, a.engine)
    if a.extra_path is not None or a.detect_extra:
        paths = list(a.extra_path or [])
        if a.detect_extra:
            paths += importer.external_refs(pr.root)
        pr.set_extra_paths(paths)
    return pr.info()


def _version_diff(pr: Project, a) -> dict:
    base = a.base
    if not base:
        g = versions.git_state(pr)
        if not g.get("enabled"):
            raise ProofTeXError("no_git", "稿件不在 git 仓库中，可先运行 version init")
        base = g["default_base"]
    return versions.compare(pr, None, base)


def _reviews(pr: Project, a) -> dict:
    if a.file:
        a.text = []
        items = reviews.split(_reply_text(a))
        ids = reviews.add(pr, items, a.new_round)
        return {"added": ids, "skipped": len(items) - len(ids)}
    rows = [c for c in (pr.get_comment(x["id"], 0) for x in pr.list_comments()["comments"]) if c["review"]]
    return {"reviews": [{"id": c["id"], "round": c["review"]["round"], "from": reviews.label(c["review"]), "status": c["status"],
                         "responded": bool(c["review"].get("response")), "text": c["body"]} for c in rows]}


def _live(d: dict) -> dict:
    """默认不列已解决的批注：越积越多，AI 用不上。"""
    n = len(d["comments"])
    d["comments"] = [c for c in d["comments"] if c["status"] != "resolved"]
    return {**d, "closed": n - len(d["comments"])}


def _letter(pr: Project, a) -> dict:
    out = Path(a.out).expanduser()
    data, _ = letter.make(pr, out.suffix.lower().lstrip("."))
    out.write_bytes(data)
    return {"file": str(out)}


def _author_add(pr: Project, a) -> dict:
    if a.page is not None:
        if not a.rect:
            raise ProofTeXError("bad_args", "PDF 批注需要 --rect")
        return pr.add_comment_pdf(a.page, a.rect, a.body, a.text)
    if a.file and a.line:
        return pr.add_comment_source(a.file, a.line, a.body, a.line_end, a.text)
    raise ProofTeXError("bad_args", "需要 --page/--rect 或 --file/--line")


def _import(a) -> dict:
    src = Path(a.source).expanduser().resolve()
    out: dict = {}
    if src.is_file() and src.suffix.lower() == ".zip":
        dest = importer.import_zip(src, a.to or importer.default_import_dir(src.name))
        out["imported_to"] = str(dest)
        src = dest
    elif not src.is_dir():
        raise ProofTeXError("source_not_found", f"找不到稿件文件夹或 zip：{src}")
    out.update(importer.open_project(src, a.main, a.engine))
    if a.build:
        p = Project(src)
        try:
            out["build"] = p.build()
        finally:
            p.conn.close()
    return out


def main(argv: list[str] | None = None) -> int:
    if os.name == "nt" and "PYTHONIOENCODING" not in os.environ:  # 按包安装时没有启动脚本替我们设置；AI 按 UTF-8 读输出
        for f in (sys.stdout, sys.stderr):
            if hasattr(f, "reconfigure"):
                f.reconfigure(encoding="utf-8")
    args = build_parser().parse_args(argv)
    if args.cmd == "remote":
        try:
            sys.stdin, data = open(os.devnull, encoding="utf-8"), sys.stdin.buffer.read()
            argv = remote.unpack(data)
        except ProofTeXError as e:
            sys.stdout.write(json.dumps({"ok": False, "error": {"code": e.code, "message": e.message}}, ensure_ascii=False, indent=2) + "\n")
            return 2
        return main(argv)
    if args.cmd == "serve":
        from prooftex.server import serve
        try:
            project = args.project
            if project is None:
                last = importer.recent()
                project = last[0]["path"] if last else None
            return serve(project, args.port, args.open, args.restart)
        except ProofTeXError as e:
            sys.stdout.write(json.dumps({"ok": False, "error": {"code": e.code, "message": e.message}},
                                        ensure_ascii=False) + "\n")
            return 2
    if args.cmd == "doctor":
        r = doctor.report()
        sys.stdout.write((json.dumps({"ok": r["ready"], **r}, ensure_ascii=False, indent=2) if args.json else doctor.text(r)) + "\n")
        return 0 if r["ready"] else 1
    if args.cmd == "papers":
        sys.stdout.write((json.dumps({"ok": True, "papers": papers.overview()}, ensure_ascii=False, indent=2) if args.json else papers.text()) + "\n")
        return 0
    if args.cmd == "skill":
        return _skill(args)
    if args.cmd == "import":
        try:
            out, code = {"ok": True, **_import(args)}, 0
        except ProofTeXError as e:
            out, code = {"ok": False, "error": {"code": e.code, "message": e.message, **e.details}}, 2
        sys.stdout.write(json.dumps(out, ensure_ascii=False, indent=2) + "\n")
        return code
    pr = None
    try:
        pr = Project(_find_project(args.project))
        result = args.fn(pr, args)
        if isinstance(result, str):  # 给 AI 直接阅读的纯文本
            sys.stdout.write(result + "\n")
            return 0
        out, code = {"ok": True, **result}, 0
    except ProofTeXError as e:
        out, code = {"ok": False, "error": {"code": e.code, "message": e.message, **e.details}}, 2
        if e.code in ("comment_not_found", "not_found") and "批注" in e.message:
            out["error"]["next"] = f"运行 {_command()} comments 查看现有批注的编号"
    finally:
        if pr:
            pr.conn.close()
    sys.stdout.write(json.dumps(out, ensure_ascii=False, indent=2) + "\n")
    return code
