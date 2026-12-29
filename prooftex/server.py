"""界面的本地 HTTP 服务。

安全约束：
- 只监听 127.0.0.1；校验 Host 头，防止 DNS 重绑定；
- 每次启动生成随机令牌，所有 /api 请求必须带 X-ProofTeX-Token 头。自定义头会触发 CORS 预检，
  本服务不响应预检，因此其他网页无法代替作者发请求；
- 只提供 web/ 目录下的静态文件和当前项目最近编译的 PDF 快照；
- CSP 只允许加载本机资源，不连外网。
"""
from __future__ import annotations

import functools
import hashlib
import json
import mimetypes
import os
import re
import secrets
import shutil
import signal
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.request
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from prooftex import __version__, doctor, handoff, edit, importer, letter, markup, papers, progress, reviews, translate, vcs, versions
from prooftex.paths import app_home, project_data_dir, project_root
from prooftex.errors import ProofTeXError
from prooftex.service import Project, _union

WEB = Path(__file__).resolve().parent / "web"
SAMPLE = Path(__file__).resolve().parent / "sample"
CSP = ("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; "
       "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data: blob:; "
       "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
MAX_BODY = 1 << 20
MAX_ZIP_UPLOAD = 300 << 20
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("font/woff2", ".woff2")

_ROUTE_ACTION = re.compile(r"^/api/comments/(C\d{3,})/(reply|resolve|reopen|edit|delete|respond|place)$")


class App:
    def __init__(self, project_path: str | None, port: int):
        self.project_path = None
        self.port = port
        self.token = secrets.token_urlsafe(24)
        self._locks: dict[str, threading.Lock] = {}
        if project_path:
            self.switch(project_path)

    @property
    def build_lock(self) -> threading.Lock:
        """每份稿件一把：一份在编译时，照样可以切换到另一份并编译。"""
        return self._locks.setdefault(self.project_path or "", threading.Lock())

    def switch(self, path: str, main: str | None = None, engine: str | None = None,
               extra_paths: list[str] | None = None, fresh: bool = False) -> dict:
        res = importer.open_project(path, main, engine, extra_paths, fresh)  # 校验目录、首次打开时识别主文件和引擎
        self.project_path = res["project"]["root"]
        return res

    def project(self) -> Project:
        if not self.project_path:
            raise ProofTeXError("no_project", "还没有打开稿件")
        return Project(self.project_path)  # 每个请求独立连接，SQLite WAL 处理并发


class Handler(BaseHTTPRequestHandler):
    app: App  # 由 make_server 注入
    server_version = "ProofTeX"
    sys_version = ""
    protocol_version = "HTTP/1.1"  # 连接留着接着用。打开一次页面要取几十个文件，每个都新建连接，电脑忙时会有连不上的，页面就缺一块
    disable_nagle_algorithm = True  # 头和正文是分开写的，不关掉的话正文要等对方先确认
    timeout = 120  # 秒。连接空着这么久就关掉
    _left = 0  # 请求的正文还有多少没读

    # ---------- 通用 ----------
    def log_message(self, fmt, *args):  # 日志不记录请求内容（可能含原文或批注）
        pass

    def _host_ok(self) -> bool:
        host = (self.headers.get("Host") or "").lower()
        return host in (f"127.0.0.1:{self.app.port}", f"localhost:{self.app.port}")

    def parse_request(self) -> bool:
        ok, self._left = super().parse_request(), 0
        if ok:
            n = self.headers.get("Content-Length") or "0"
            self._left = int(n) if n.isdecimal() else 0
            if not n.isdecimal() or self.headers.get("Transfer-Encoding"):
                self.close_connection = True  # 不知道正文到哪里为止
        return ok

    def _read(self, n: int) -> bytes:
        data = self.rfile.read(min(n, self._left))
        self._left -= len(data)
        return data

    def _send(self, status: int, body: bytes, ctype: str, extra: dict | None = None) -> None:
        if self._left > MAX_BODY:
            self.close_connection = True
        elif self._left:  # 没用到的正文也要读完，否则会当成下一个请求
            self._read(self._left)
        self.send_response(status)
        if self.close_connection:
            self.send_header("Connection", "close")
        self.send_header("Content-Type", ctype)
        if status != HTTPStatus.NOT_MODIFIED:
            self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for k, v in {"Cache-Control": "no-store", **(extra or {})}.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: int, obj: dict) -> None:
        self._send(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def _error(self, status: int, code: str, message: str) -> None:
        self._json(status, {"ok": False, "error": {"code": code, "message": message}})

    def _authorized(self) -> bool:
        return secrets.compare_digest(self.headers.get("X-ProofTeX-Token", ""), self.app.token)

    def _body(self) -> dict:
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            raise ProofTeXError("too_large", "请求过大")
        if not (self.headers.get("Content-Type") or "").startswith("application/json"):
            raise ProofTeXError("bad_content_type", "需要 application/json")
        data = json.loads(self._read(n) or b"{}")
        if not isinstance(data, dict):
            raise ProofTeXError("bad_body", "请求体应为 JSON 对象")
        return data

    # ---------- 分发 ----------
    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_OPTIONS(self):  # 不响应 CORS 预检
        self._error(HTTPStatus.FORBIDDEN, "forbidden", "不支持跨源请求")

    def _dispatch(self, method: str) -> None:
        if not self._host_ok():
            return self._error(HTTPStatus.FORBIDDEN, "bad_host", "仅允许通过 127.0.0.1 访问")
        path = urlsplit(self.path).path
        try:
            if method == "GET" and path in ("/", "/index.html"):
                return self._index()
            if method == "GET" and path.startswith("/static/"):
                return self._static(path[len("/static/"):])
            if not path.startswith("/api/"):
                return self._error(HTTPStatus.NOT_FOUND, "not_found", "不存在")
            if not self._authorized():
                return self._error(HTTPStatus.UNAUTHORIZED, "unauthorized", "缺少或错误的令牌")
            if method == "POST" and (self.headers.get("Origin") or "").lower() not in (
                    "", f"http://127.0.0.1:{self.app.port}", f"http://localhost:{self.app.port}"):
                return self._error(HTTPStatus.FORBIDDEN, "bad_origin", "来源不被允许")
            return self._api(method, path)
        except ProofTeXError as e:
            status = HTTPStatus.CONFLICT if e.code == "switched" else HTTPStatus.NOT_FOUND if e.code.endswith("not_found") else HTTPStatus.BAD_REQUEST
            self._json(status, {"ok": False, "error": {"code": e.code, "message": e.message, **e.details}})
        except (ValueError, KeyError, TypeError) as e:
            self._error(HTTPStatus.BAD_REQUEST, "bad_request", str(e))
        except ConnectionError:  # 页面已经关掉或刷新，不用再回应
            self.close_connection = True
        except Exception as e:  # 没预料到的错误也要回应，否则页面会误报“连接不上服务”
            traceback.print_exc()
            self._error(HTTPStatus.INTERNAL_SERVER_ERROR, "internal", f"ProofTeX 内部出错：{type(e).__name__}: {e}")

    def _index(self) -> None:
        html = (WEB / "index.html").read_text(encoding="utf-8")
        html = html.replace("__PROOFTEX_TOKEN__", self.app.token).replace("__PROOFTEX_UI__", ui_stamp())
        html = html.replace("__PROOFTEX_STALE__", "" if code_stamp() == RUNNING else "1")
        self._send(HTTPStatus.OK, html.encode("utf-8"), "text/html; charset=utf-8")

    def _static(self, rel: str) -> None:
        target = (WEB / rel).resolve()
        if not target.is_relative_to(WEB) or not target.is_file() or target.name == "index.html":
            return self._error(HTTPStatus.NOT_FOUND, "not_found", "不存在")
        ctype, st = mimetypes.guess_type(target.name)[0] or "application/octet-stream", target.stat()
        tag = f'"{st.st_mtime_ns:x}-{st.st_size:x}"'
        extra = {"ETag": tag, "Cache-Control": "max-age=3600" if target.suffix == ".woff2" else "no-cache"}  # 每次都问一声变了没有；字体很少变，一小时问一次
        same = self.headers.get("If-None-Match") == tag
        self._send(HTTPStatus.NOT_MODIFIED if same else HTTPStatus.OK, b"" if same else target.read_bytes(), ctype, extra)

    def _locked(self, fn):
        lock = self.app.build_lock
        if not lock.acquire(blocking=False):
            raise ProofTeXError("build_running", "已有编译正在进行，请稍后再试")
        try:
            return fn()
        finally:
            lock.release()

    def _projects_api(self, method: str, path: str) -> None:
        """稿件管理：最近打开、打开文件夹、导入 zip、修改配置、信任 latexmkrc。"""
        if method == "GET" and path == "/api/projects":
            return self._json(HTTPStatus.OK, {"ok": True, "current": self.app.project_path,
                                              "recent": importer.recent(), "tools": check_tools(),
                                              "sample": SAMPLE.is_dir(), "version": __version__})
        if method == "POST" and path == "/api/projects/open":
            b = self._body()
            res = self.app.switch(str(b["path"]).strip().strip('"'), b.get("main") or None, b.get("engine") or None)
            return self._json(HTTPStatus.OK, {"ok": True, **res})
        if method == "GET" and path == "/api/projects/browse":
            return self._json(HTTPStatus.OK, {"ok": True, **browse((parse_qs(urlsplit(self.path).query).get("path") or [""])[0])})
        if method == "POST" and path == "/api/projects/sample":
            self._body()
            return self._json(HTTPStatus.OK, {"ok": True, **self.app.switch(str(copy_sample()), fresh=True)})
        if method == "POST" and path == "/api/projects/import-zip":
            q = parse_qs(urlsplit(self.path).query)
            name = (q.get("name") or ["稿件.zip"])[0]
            dest = (q.get("dest") or [""])[0].strip().strip('"') or str(importer.default_import_dir(name))
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > MAX_ZIP_UPLOAD:
                raise ProofTeXError("too_large", f"压缩包为空或超过 {MAX_ZIP_UPLOAD >> 20} MB")
            tmpdir = app_home() / "tmp"
            tmpdir.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(suffix=".zip", dir=tmpdir)
            try:
                with os.fdopen(fd, "wb") as f:
                    left = n
                    while left > 0:
                        chunk = self._read(min(left, 1 << 20))
                        if not chunk:
                            raise ProofTeXError("upload_incomplete", "上传中断")
                        f.write(chunk)
                        left -= len(chunk)
                root = importer.import_zip(tmp, dest)
                res = {"imported_to": str(root), **self.app.switch(str(root))}
            finally:
                os.unlink(tmp)
            return self._json(HTTPStatus.OK, {"ok": True, **res})
        if method == "POST" and path == "/api/projects/config":
            b = self._body()
            self.app.project().conn.close()  # 未打开稿件时报 no_project
            extra = b.get("extra_paths")
            res = self._locked(lambda: self.app.switch(self.app.project_path or "", b.get("main") or None,
                                                       b.get("engine") or None,
                                                       [str(x) for x in extra] if isinstance(extra, list) else None))
            return self._json(HTTPStatus.OK, {"ok": True, **res})
        if method == "POST" and path == "/api/projects/trust":
            self._body()
            return self._json(HTTPStatus.OK, {"ok": True, "project": self.app.project().trust()})
        if method == "POST" and path == "/api/projects/detect":
            b = self._body()
            return self._json(HTTPStatus.OK, {"ok": True, "detected": importer.detect(
                Path(str(b["path"]).strip().strip('"')).expanduser().resolve())})
        self._error(HTTPStatus.NOT_FOUND, "not_found", "不存在")

    def _api(self, method: str, path: str) -> None:
        if method == "POST" and path == "/api/shutdown":  # 重新启动时，新的那个让旧的退出
            self._body()
            self._json(HTTPStatus.OK, {"ok": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return None
        if path == "/api/projects" or path.startswith("/api/projects/"):
            return self._projects_api(method, path)
        if path == "/api/papers" or path.startswith("/api/papers/"):
            return self._papers_api(method, path)
        if method == "GET" and path == "/api/state" and not self.app.project_path:
            return self._json(HTTPStatus.OK, {"ok": True, "project": None, "shown_build": None, "last_build": None,
                                              "comments": [], "git": None, "ai": None})
        if path == "/api/translate" or path.startswith("/api/translate/"):
            return self._translate_api(method, path)
        if method == "POST" and path in ("/api/translation", "/api/translation/known", "/api/translation/keep"):  # 可能要等几分钟：不占着数据库连接
            if not self.app.project_path:
                raise ProofTeXError("no_project", "还没有打开稿件")
            b, folder = self._body(), project_data_dir(project_root(self.app.project_path))
            if path.endswith("known"):
                return self._json(HTTPStatus.OK, {"ok": True, "texts": translate.known(folder, b.get("texts")), "picks": translate.picks(folder)})
            if path.endswith("keep"):
                translate.keep(folder, str(b.get("text") or ""), str(b.get("out") or ""), str(b.get("para") or ""))
                return self._json(HTTPStatus.OK, {"ok": True})
            return self._json(HTTPStatus.OK, {"ok": True, **translate.translate_many(folder, b.get("texts"), str(b.get("job") or ""), str(b.get("about") or ""))})
        p = self.app.project()
        try:
            seen = self.headers.get("X-ProofTeX-Paper")
            # 刚切换了稿件（也可能在另一个窗口里）：别把批注写进别的论文，也别把这一份的 PDF 当成那一份的给出去。
            # 页面靠 /api/state 得知换了稿件，它不受限制
            if seen and unquote(seen) != str(p.root) and path != "/api/state":
                raise ProofTeXError("switched", "ProofTeX 已切换到另一份稿件，这一步没有执行")
            self._project_api(method, path, p)
        finally:
            p.conn.close()

    def _papers_api(self, method: str, path: str) -> None:
        """全部稿件：切换菜单和总览。"""
        if method == "GET" and path == "/api/papers":
            full = "full" in parse_qs(urlsplit(self.path).query)
            return self._json(HTTPStatus.OK, {"ok": True, "current": self.app.project_path, "papers": papers.overview(full)})
        if method == "POST" and path == "/api/papers/deadline":
            b = self._body()
            papers.set_deadline(str(b.get("path") or ""), str(b.get("date") or "") or None)
            return self._json(HTTPStatus.OK, {"ok": True})
        if method == "POST" and path == "/api/papers/forget":
            papers.forget(str(self._body().get("path") or ""))
            return self._json(HTTPStatus.OK, {"ok": True})
        self._error(HTTPStatus.NOT_FOUND, "not_found", "不存在")

    def _translate_api(self, method: str, path: str) -> None:
        if method == "GET" and path == "/api/translate/settings":
            return self._json(HTTPStatus.OK, {"ok": True, "settings": translate.settings()})
        if method == "POST":
            b = self._body()
            if path == "/api/translate/settings":
                return self._json(HTTPStatus.OK, {"ok": True, "settings": translate.save(b)})
            if path == "/api/translate/models":
                return self._json(HTTPStatus.OK, {"ok": True, **translate.models(b)})
            if path == "/api/translate/cancel":
                translate.cancel(str(b.get("job") or ""))
                return self._json(HTTPStatus.OK, {"ok": True})
            if path == "/api/translate":
                return self._json(HTTPStatus.OK, {"ok": True, **translate.translate(str(b.get("text") or ""), str(b.get("job") or ""))})
        self._error(HTTPStatus.NOT_FOUND, "not_found", "不存在")

    def _view(self) -> str | None:
        return (parse_qs(urlsplit(self.path).query).get("view") or [None])[0]

    def _state(self, p: Project, view: str | None = None, **extra) -> None:
        ai = handoff.view(p)  # 先于批注和版本读取：显示“改完了”时结果一定已就绪
        s = state(p)
        if view:
            try:
                places = p.places(view)
            except ProofTeXError:  # 修订稿已清理：界面稍后会换上新的
                places = None
            for c in s["comments"] if places is not None else ():
                if c["anchor"]:
                    c["anchor"].update(places.get(c["id"]) or {"page": None, "rects": None})
        self._json(HTTPStatus.OK, {"ok": True, **extra, **s, "ai": ai})

    def _project_api(self, method: str, path: str, p: Project) -> None:
        if method == "GET" and path == "/api/state":
            return self._state(p, view=self._view())
        if method == "GET" and path.startswith("/api/pdf/"):
            build_id = int(path.rsplit("/", 1)[1])
            return self._send(HTTPStatus.OK, p.pdf_path(build_id, self._view()).read_bytes(), "application/pdf")
        if method == "POST" and path == "/api/build":
            result = self._locked(p.build)
            return self._state(p, result=result)
        if method == "GET" and path.startswith("/api/compare/"):
            q = parse_qs(urlsplit(self.path).query)
            return self._json(HTTPStatus.OK, {"ok": True, "compare": versions.compare(
                p, int(path.rsplit("/", 1)[1]), (q.get("base") or [""])[0])})
        if method == "POST" and path == "/api/markup":
            b = self._body()
            return self._json(HTTPStatus.OK, {"ok": True, **markup.make(p, int(b["build"]), str(b["base"]), _ids(b.get("keep")) or [])})
        if method == "GET" and path == "/api/versions/changes":
            return self._json(HTTPStatus.OK, {"ok": True, "changes": vcs.change_counts(p.root, p.config().out_dir, extra=p.extra_paths())})
        if method == "GET" and path == "/api/versions/between":
            q = parse_qs(urlsplit(self.path).query)
            return self._json(HTTPStatus.OK, {"ok": True, **versions.between(p, (q.get("base") or [""])[0], (q.get("head") or [""])[0])})
        if method == "POST" and path == "/api/versions/restore":
            handoff.require_idle(p, "恢复旧版本")
            return self._state(p, result=edit.restore(p, str(self._body().get("sha") or "")))
        if method == "POST" and path == "/api/versions/commit":
            handoff.require_idle(p, "保存版本")
            c = versions.commit(p, str(self._body().get("message") or ""))
            return self._state(p, commit=c)
        if method == "POST" and path == "/api/versions/init":
            c = versions.init(p)
            return self._state(p, commit=c)
        if method == "GET" and path.startswith("/api/objects/"):
            return self._json(HTTPStatus.OK, {"ok": True, "objects": p.objects(int(path.rsplit("/", 1)[1]), self._view())})
        if method == "GET" and path == "/api/progress":
            return self._json(HTTPStatus.OK, {"ok": True, "progress": progress.report(p, self._view(), places=True)})
        if method == "POST" and path == "/api/progress/final":
            b = self._body()
            progress.set_final(p, str(b.get("id") or ""), bool(b.get("on")))
            return self._json(HTTPStatus.OK, {"ok": True})
        if method == "GET" and path.startswith("/api/outline/"):
            return self._json(HTTPStatus.OK, {"ok": True, "outline": p.outline(int(path.rsplit("/", 1)[1]), self._view())})
        if method == "GET" and path == "/api/ai/setup":
            cmd = handoff.script_command()
            return self._json(HTTPStatus.OK, {"ok": True, "command": cmd, "wsl": handoff.wsl_command(cmd)})
        if method == "POST" and path == "/api/ai/cancel":
            self._body()
            handoff.cancel(p)
            return self._state(p)
        if method == "POST" and path in ("/api/revert", "/api/undo", "/api/source"):
            b = self._body()
            handoff.require_idle(p, "修改源码")
            if path == "/api/revert":
                res = edit.revert(p, int(b["build"]), str(b["base"]), _ids(b.get("hunks")), _ids(b.get("done")))
            elif path == "/api/undo":
                res = edit.undo(p)
            else:
                res = edit.write_source(p, str(b["file"]), int(b["line_start"]), int(b["line_end"]),
                                        str(b["expected"]), str(b["text"]))
            return self._state(p, result=res)
        if method == "POST" and path == "/api/source/locate":
            b = self._body()
            if near := b.get("near"):
                return self._json(HTTPStatus.OK, {"ok": True, "source": edit.read_near(p, str(near["file"]), int(near["line"]))})
            obj = b.get("object")
            loc = ({k: obj[k] for k in ("file", "line_start", "line_end")} if obj else
                   p.locate(int(b["page"]), _rects(b), str(b.get("text") or ""), b.get("build"), b.get("view")))
            src = edit.read_source(p, str(loc["file"]), int(loc["line_start"]), int(loc["line_end"]))
            return self._json(HTTPStatus.OK, {"ok": True, "source": {**src, "said": loc.get("said", "")}})  # said：选中的是其中哪几个字
        if method == "POST" and path == "/api/reviews/split":
            return self._json(HTTPStatus.OK, {"ok": True, "items": reviews.split(str(self._body().get("text") or ""))})
        if method == "POST" and path == "/api/reviews":
            b = self._body()
            ids = reviews.add(p, [x for x in b.get("items") or [] if isinstance(x, dict)], bool(b.get("new_round")))
            return self._state(p, added=ids)
        if method == "GET" and path == "/api/letter":
            data, _ = letter.make(p, (parse_qs(urlsplit(self.path).query).get("format") or ["docx"])[0])
            return self._send(HTTPStatus.OK, data, "application/octet-stream")
        if method == "POST" and path == "/api/comments":
            b = self._body()
            obj = b.get("object")
            if b.get("general"):
                c = p.add_comment_general(str(b["body"]))
            elif b.get("change"):
                ref = b["change"]
                hs = versions.compare(p, int(b["build"]), str(ref["base"]))["hunks"]
                h = next((x for x in hs if x["id"] == ref["id"]), None)
                if h is None:
                    raise ProofTeXError("change_gone", "这处修改已经不在了，请刷新页面")
                c = p.add_comment_change(h, str(b["body"]), int(b["build"]))
            elif obj:
                c = p.add_comment_object(int(b["page"]), _union(_rects(b)), str(b["body"]), str(obj["file"]),
                                         int(obj["line_start"]), int(obj["line_end"]), b.get("build"), b.get("view"),
                                         str(b.get("text") or ""))
            else:
                c = p.add_comment_pdf(int(b["page"]), _rects(b), str(b["body"]), str(b.get("text") or ""), b.get("build"),
                                      b.get("view"))
            return self._state(p, comment=c)
        if method == "POST" and path == "/api/comments/resolve":
            p.resolve_many(_ids(self._body().get("ids")) or [])
            return self._state(p)
        if method == "POST" and path == "/api/comments/undo":
            p.undo_close(_ids(self._body().get("ids")) or [])
            return self._state(p)
        m = _ROUTE_ACTION.match(path)
        if method == "POST" and m:
            cid, action = m.groups()
            b = self._body()
            if action == "reply":
                p.reply(cid, str(b["text"]), "author", to=None if b.get("to") is None else int(b["to"]))
            elif action == "respond":
                reviews.respond(p, cid, str(b["text"]), "author")
            elif action == "place":
                obj = b.get("object")
                if obj:
                    p.add_comment_object(int(b["page"]), _union(_rects(b)), "", str(obj["file"]), int(obj["line_start"]), int(obj["line_end"]),
                                         b.get("build"), b.get("view"), str(b.get("text") or ""), cid=cid)
                else:
                    p.add_comment_pdf(int(b["page"]), _rects(b), "", str(b.get("text") or ""), b.get("build"), b.get("view"), cid=cid)
            elif action == "edit":
                p.edit_comment(cid, str(b["body"]))
            elif action == "delete":
                p.delete_comment(cid)
            elif action == "resolve":
                p.resolve(cid)
            else:
                p.reopen(cid)
            return self._state(p)
        self._error(HTTPStatus.NOT_FOUND, "not_found", "不存在")


def _ids(v) -> list[str] | None:
    return [str(x) for x in v] if isinstance(v, list) else None


def _rects(b: dict) -> list[list[float]]:
    return [[float(v) for v in r] for r in b.get("rects") or []]


def browse(path: str) -> dict:
    """列出一个文件夹中的子文件夹，供界面选择稿件；只返回名称，并标出含 .tex 的。"""
    if path == "/" and sys.platform == "win32":  # 顶层：各个盘符
        return {"path": "", "parent": None, "has_tex": False,
                "dirs": [{"name": f"{c}:\\", "path": f"{c}:\\", "tex": False} for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
                         if os.path.isdir(f"{c}:\\")]}
    docs = Path.home() / "Documents"
    base = Path(path.strip().strip('"')).expanduser() if path.strip() else (docs if docs.is_dir() else Path.home())
    if not base.is_dir():
        raise ProofTeXError("folder_not_found", f"找不到这个文件夹：{base}")
    base = base.resolve()

    def has_tex(d: str) -> bool:
        try:
            with os.scandir(d) as it:
                return any(e.name.lower().endswith(".tex") for _, e in zip(range(500), it))
        except OSError:
            return False
    try:
        with os.scandir(base) as it:
            subs = [e for e in it if not e.name.startswith((".", "$")) and e.is_dir()]
    except OSError:
        raise ProofTeXError("folder_denied", f"没有权限查看这个文件夹：{base}") from None
    subs.sort(key=lambda e: e.name.lower())
    parent = str(base.parent) if base.parent != base else ("/" if sys.platform == "win32" else None)
    return {"path": str(base), "parent": parent, "has_tex": has_tex(str(base)),
            "dirs": [{"name": e.name, "path": e.path, "tex": has_tex(e.path)} for e in subs[:500]]}


def ui_stamp() -> str:
    """界面文件的版本：服务重启后，页面据此判断能直接接着用，还是要刷新。"""
    return _stamp(tuple((str(f), st.st_mtime_ns, st.st_size) for f in sorted(WEB.iterdir()) if f.is_file() for st in [f.stat()]))


def code_stamp() -> str:
    """后台程序的版本。和启动时的不一样，就是更新后还没有重新启动，页面会提醒。"""
    return _stamp(tuple((str(f), st.st_mtime_ns, st.st_size) for f in sorted(Path(__file__).parent.glob("*.py")) for st in [f.stat()]))


@functools.lru_cache(maxsize=4)  # 文件没动过就不用重读
def _stamp(files: tuple) -> str:
    h = hashlib.sha256()
    for path, *_ in files:
        h.update(Path(path).name.encode() + b"\0" + Path(path).read_bytes())
    return h.hexdigest()[:16]


RUNNING = code_stamp()


def check_tools() -> list[dict]:
    """编译和版本管理需要的外部程序是否可用，缺少时在界面中提示安装。"""
    remote = bool(os.environ.get("PROOFTEX_REMOTE_HOST"))
    return [{"name": n, "ok": (remote and n == "latexmk") or shutil.which(n) is not None, "hint": hint} for n, hint in (
        ("latexmk", f"编译论文需要 TeX：{doctor.install_hint('latexmk')}，然后重新启动 ProofTeX"),
        ("git", f"版本对比和撤回需要 Git：{doctor.install_hint('git')}，然后重新启动 ProofTeX"))]


def copy_sample() -> Path:
    """把示例稿件复制到“文档”，供第一次使用时体验。"""
    if not SAMPLE.is_dir():
        raise ProofTeXError("no_sample", "没有随附的示例稿件")
    dest = importer.default_import_dir("示例稿件")
    for f in SAMPLE.rglob("*"):
        rel = f.relative_to(SAMPLE)
        if f.is_file() and rel.parts[0] != "build" and f.suffix != ".log":
            (dest / rel).parent.mkdir(parents=True, exist_ok=True)
            (dest / rel).write_bytes(f.read_bytes())
    return dest


def state(p: Project) -> dict:
    info = p.info()
    shown = p.latest_build()
    last = p.latest_build(ok_only=False)
    try:
        git = versions.git_state(p)  # 先于读取批注：新版本出现时会更新已处理的批注
    except ProofTeXError as e:
        git = {"enabled": False, "error": e.message if hasattr(e, "message") else str(e), "commits": []}
    issues = json.loads(last["issues"] or "{}") if last else {}
    return {
        # 上次编译（含失败的）之后源文件又变过：界面据此自动编译
        "sources_changed": bool(issues.get("source")) and issues["source"] != p.source_digest(),
        "project": {"root": info["root"], "name": Path(info["root"]).name, "main": info["main"],
                    "engine": info["engine"], "trusted": info["trusted"],
                    "has_latexmkrc": any((p.root / n).is_file() for n in ("latexmkrc", ".latexmkrc")),
                    "extra_paths": info["extra_paths"]},
        "shown_build": {"id": shown["id"], "finished_at": shown["finished_at"],
                        "page_sizes": json.loads(shown["page_sizes"] or "[]")} if shown else None,
        "last_build": {"id": last["id"], "status": last["status"], "finished_at": last["finished_at"], "started_at": last["started_at"],
                       "log_tail": last["log_tail"] if last["status"] == "failed" else None,
                       "seconds": (last["finished_at"] or 0) - last["started_at"],
                       "errors": issues.get("errors", []), "undefined": issues.get("undefined", [])} if last else None,
        "git": git,
        "comments": [p.get_comment(c["id"], context_lines=1) for c in p.list_comments()["comments"]],
    }


class _Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128  # 同时来的连接多于这个数，Windows 会直接拒绝
    # Windows 上允许地址复用会让两个服务同时占用同一端口，请求随机落到其中一个
    allow_reuse_address = sys.platform != "win32"

    def server_bind(self):
        socketserver.TCPServer.server_bind(self)  # 跳过 HTTPServer 的反查域名：用不到，在有的 macOS 上要卡好几秒
        self.server_name, self.server_port = self.server_address[:2]


def make_server(project_path: str | None, port: int = 0) -> tuple[ThreadingHTTPServer, App]:
    handler = type("BoundHandler", (Handler,), {})  # 每个服务实例独立的处理类
    httpd = _Server(("127.0.0.1", port), handler)
    app = App(project_path, httpd.server_address[1])
    handler.app = app
    return httpd, app


def serve(project_path: str | None, port: int = 8765, open_browser: bool = False, restart: bool = False) -> int:
    try:
        httpd, app = (restart and _replace(project_path, port)) or make_server(project_path, port)
    except OSError:
        url = f"http://127.0.0.1:{port}/"
        if _is_prooftex(url):  # 重复启动：直接用已经在运行的那个
            print(f"ProofTeX 已在运行：{url}", flush=True)
            if open_browser:
                webbrowser.open(url)
            return 0
        print(f"端口 {port} 被其他程序占用，改用空闲端口。", flush=True)
        httpd, app = make_server(project_path, 0)
    url = f"http://127.0.0.1:{app.port}/"
    print(f"ProofTeX 阅读页：{url}  （Ctrl+C 退出，仅本机可访问）", flush=True)
    if app.project_path:
        threading.Thread(target=_warm, args=(app,), daemon=True).start()
    else:
        print("尚未打开稿件：点页面左上角“打开稿件”，选择文件夹或导入 zip。", flush=True)
    if open_browser:
        webbrowser.open(url)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


def _warm(app: App) -> None:
    """服务刚启动时，趁浏览器还没打开，把打开页面要用的先算好。"""
    try:
        p = app.project()
        base, b = versions.git_state(p).get("default_base"), p.latest_build()
        if base and b:
            versions.compare(p, b["id"], base)
            if view := markup.last(p, b["id"]):
                p.places(view)
    except Exception:  # 算不出来就算了：打开页面时会再算，并说明原因
        pass


def _replace(project_path: str | None, port: int) -> tuple[ThreadingHTTPServer, App] | None:
    """这个端口上已有 ProofTeX 时，让它退出后接手端口。没有旧的、或没能让它退出时返回 None。"""
    url = f"http://127.0.0.1:{port}/"
    token = _is_prooftex(url)
    if not token:
        return None
    print("正在关闭之前的 ProofTeX", flush=True)
    try:
        req = urllib.request.Request(url + "api/shutdown", b"{}", {"Content-Type": "application/json", "X-ProofTeX-Token": token})
        urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=5).close()
    except OSError:  # 旧版本没有这个接口：结束占着端口的那个进程
        try:
            for pid in _listeners(port):
                os.kill(pid, signal.SIGTERM)
        except OSError:
            return None
    for _ in range(50):
        try:
            return make_server(project_path, port)
        except OSError:
            time.sleep(0.2)
    return None


def _listeners(port: int) -> set[int]:
    if os.name != "nt":
        return set()
    out = subprocess.run(["netstat", "-ano", "-p", "TCP"], capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW).stdout.decode("ascii", "ignore")
    return {int(x[4]) for x in map(str.split, out.splitlines()) if len(x) == 5 and x[1] == f"127.0.0.1:{port}" and x[2].endswith(":0")}


def _is_prooftex(url: str) -> str:
    """是 ProofTeX 时返回它的令牌，否则返回空。"""
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # 本机地址不走代理
        with opener.open(url, timeout=10) as r:  # 电脑很忙时旧的那个回应会慢
            m = re.search(rb'name="prooftex-token" content="([^"]+)"', r.read(4000))
            return m[1].decode() if m else ""
    except OSError:
        return ""
