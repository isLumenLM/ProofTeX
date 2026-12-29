import http.client
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock
from urllib.parse import quote

from prooftex.server import make_server
from prooftex.service import Project
from tests.helpers import TempProject

TARGET = "The improvement is consistent across all three synthetic datasets."


class RestartTest(unittest.TestCase):
    def test_restart_replaces_the_running_one(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as home:
            env = {**os.environ, "PROOFTEX_HOME": home, "PYTHONIOENCODING": "utf-8"}
            def start():
                p = subprocess.Popen([sys.executable, "-B", "-m", "prooftex", "serve", "--port", str(port), "--restart"], stdout=subprocess.PIPE, env=env, encoding="utf-8")
                self.addCleanup(p.stdout.close)
                self.addCleanup(p.wait)
                self.addCleanup(p.kill)
                return p, next(x for x in p.stdout if "http://" in x)
            old, _ = start()
            new, line = start()
            self.assertIn(f":{port}/", line)
            self.assertEqual(old.wait(10), 0)  # 正常退出，旧窗口随之关闭
            self.assertIsNone(new.poll())


class ServerTest(unittest.TestCase):
    def test_wrong_paper_is_refused(self):
        def post(paper):
            c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
            self.addCleanup(c.close)
            c.request("POST", "/api/comments", json.dumps({"general": True, "body": "x"}), {
                "Host": f"127.0.0.1:{self.port}", "X-ProofTeX-Token": self.app.token, "Content-Type": "application/json", "X-ProofTeX-Paper": quote(paper)})
            return json.loads(c.getresponse().read())
        self.assertEqual(post(str(self.t.tmp / "别的论文"))["error"]["code"], "switched")
        self.assertEqual(len(post(self.app.project_path)["comments"]), 1)

        def get(path, paper):
            c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
            self.addCleanup(c.close)
            c.request("GET", path, headers={"Host": f"127.0.0.1:{self.port}", "X-ProofTeX-Token": self.app.token, "X-ProofTeX-Paper": quote(paper)})
            r = c.getresponse()
            r.read()
            return r.status
        other = str(self.t.tmp / "别的论文")
        self.assertEqual([get("/api/pdf/1", other), get("/api/pdf/1", self.app.project_path)], [409, 200])  # 编号会重复：别把这一份的 PDF 当成那一份的
        self.assertEqual(get("/api/state", other), 200)  # 靠它得知已经换了稿件

    def test_switch_while_building(self):
        other = self.t.tmp / "other"
        shutil.copytree(self.t.root, other)
        first = self.app.build_lock
        with first:
            self.assertEqual(json.loads(self.req("POST", "/api/build", {})[1])["error"]["code"], "build_running")
            self.assertEqual(self.req("POST", "/api/projects/open", {"path": str(other)})[0].status, 200)
            self.assertFalse(self.app.build_lock.locked())
        light, full = (json.loads(self.req("GET", f"/api/papers{q}")[1])["papers"][0] for q in ("", "?full=1"))
        self.assertEqual((light["name"], "progress" in light, "progress" in full), ("other", False, True))

    def setUp(self):
        self.t = TempProject().__enter__()
        self.t.fake_build(Project(self.t.root))
        self.httpd, self.app = make_server(str(self.t.root), 0)
        self.port = self.app.port
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.t.__exit__(None, None, None)

    def req(self, method, path, body=None, token=True, host=None, origin=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        headers = {"Host": host or f"127.0.0.1:{self.port}"}
        if token:
            headers["X-ProofTeX-Token"] = self.app.token
        if origin:
            headers["Origin"] = origin
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        conn.request(method, path, body=data, headers=headers)
        r = conn.getresponse()
        payload = r.read()
        conn.close()
        return r, payload

    def test_index_has_token_and_csp(self):
        r, body = self.req("GET", "/", token=False)
        self.assertEqual(r.status, 200)
        self.assertIn(self.app.token.encode(), body)
        csp = r.getheader("Content-Security-Policy")
        self.assertIn("default-src 'none'", csp)
        self.assertIn("connect-src 'self'", csp)

    def test_index_has_ui_stamp(self):
        """服务重启后页面靠它判断要不要刷新：界面文件不变就不变。"""
        from prooftex.server import ui_stamp
        self.assertRegex(ui_stamp(), r"^[0-9a-f]{16}$")
        self.assertEqual(ui_stamp(), ui_stamp())

    def test_page_knows_the_program_was_updated_but_not_restarted(self):
        from unittest import mock
        from prooftex import server
        def page():
            return self.req("GET", "/", token=False)[1].decode()
        self.assertIn('name="prooftex-stale" content=""', page())
        with mock.patch.object(server, "RUNNING", "更新前"):
            self.assertIn('name="prooftex-stale" content="1"', page())

    def test_api_requires_token(self):
        r, _ = self.req("GET", "/api/state", token=False)
        self.assertEqual(r.status, 401)
        r, body = self.req("GET", "/api/state")
        self.assertEqual(r.status, 200)
        self.assertEqual(json.loads(body)["shown_build"]["page_sizes"][0], [612.0, 792.0])

    def test_rejects_foreign_host_origin_and_preflight(self):
        self.assertEqual(self.req("GET", "/api/state", host="evil.example:80")[0].status, 403)
        r, _ = self.req("POST", "/api/build", {}, origin="https://evil.example")
        self.assertEqual(r.status, 403)
        self.assertEqual(self.req("OPTIONS", "/api/state", token=False)[0].status, 403)

    def test_unexpected_error_still_answers(self):
        with mock.patch("prooftex.translate.models", side_effect=RuntimeError("boom")), mock.patch("traceback.print_exc") as log:
            r, body = self.req("POST", "/api/translate/models", {"via": "api"})
        self.assertEqual((r.status, json.loads(body)["error"]["code"]), (500, "internal"))
        log.assert_called_once()

    def test_static_cannot_escape_web_dir(self):
        for path in ("/static/../prooftex/server.py", "/static/%2e%2e/prooftex/server.py",
                     "/static/index.html"):
            self.assertEqual(self.req("GET", path, token=False)[0].status, 404, path)
        r, _ = self.req("GET", "/static/vendor/pdfjs/pdf.min.mjs", token=False)
        self.assertEqual((r.status, r.getheader("Content-Type")), (200, "text/javascript"))

    def test_create_comment_and_author_actions(self):
        r, body = self.req("POST", "/api/comments", {"page": 1, "rects": [[126, 637, 470, 647]],
                                                     "text": TARGET, "body": "核对数据集"},
                           origin=f"http://127.0.0.1:{self.port}")
        data = json.loads(body)
        self.assertEqual(r.status, 200, data)
        self.assertEqual(data["comment"]["anchor"]["line_start"], 15)
        self.assertEqual(len(data["comments"]), 1)
        r, body = self.req("POST", "/api/comments/C001/reply", {"text": "补充"})
        self.assertEqual(json.loads(body)["comments"][0]["version"], 2)  # 作者回复递增版本
        r, body = self.req("POST", "/api/comments/C001/resolve", {})
        self.assertEqual(json.loads(body)["comments"][0]["status"], "resolved")
        r, body = self.req("POST", "/api/comments/C999/resolve", {})
        self.assertEqual(r.status, 404)

    def test_close_several_and_undo(self):
        for text in ("甲", "乙"):
            self.req("POST", "/api/comments", {"general": True, "body": text})
        ids = [c["id"] for c in json.loads(self.req("GET", "/api/state")[1])["comments"]][-2:]
        r, body = self.req("POST", "/api/comments/resolve", {"ids": ids})
        self.assertEqual([c["status"] for c in json.loads(body)["comments"] if c["id"] in ids], ["resolved"] * 2)
        r, body = self.req("POST", "/api/comments/undo", {"ids": ids[:1]})
        self.assertEqual([c["status"] for c in json.loads(body)["comments"] if c["id"] in ids], ["pending", "resolved"])
        self.req("POST", f"/api/comments/{ids[0]}/delete", {})
        r, body = self.req("POST", "/api/comments/undo", {"ids": ids[:1]})
        self.assertIn(ids[0], [c["id"] for c in json.loads(body)["comments"]])
        self.assertEqual(self.req("POST", "/api/comments/undo", {"ids": ["C999"]})[0].status, 404)

    def test_fonts_are_cached(self):
        r, body = self.req("GET", "/static/vendor/fonts/cm.woff2", token=False)
        self.assertEqual((r.status, r.getheader("Content-Type"), r.getheader("Cache-Control")), (200, "font/woff2", "max-age=3600"))
        self.assertTrue(body.startswith(b"wOF2"))

    def test_scripts_are_checked_not_resent(self):
        """界面脚本每次都问一声变了没有：没变只回一句，变了马上拿到新的。"""
        r, body = self.req("GET", "/static/place.js", token=False)
        self.assertEqual((r.status, r.getheader("Cache-Control")), (200, "no-cache"))
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        self.addCleanup(c.close)
        for tag, want in ((r.getheader("ETag"), (304, b"")), ('"旧的"'.encode().decode("latin-1"), (200, body)), (r.getheader("ETag"), (304, b""))):
            c.request("GET", "/static/place.js", headers={"Host": f"127.0.0.1:{self.port}", "If-None-Match": tag})
            q = c.getresponse()
            self.assertEqual((q.status, q.read()), want)

    def test_connection_is_reused(self):
        """一个连接接着用；没读的正文不会被当成下一个请求。"""
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        self.addCleanup(c.close)
        host, token = {"Host": f"127.0.0.1:{self.port}"}, {"X-ProofTeX-Token": self.app.token}
        def ask(method, path, body=None, headers=()):
            c.request(method, path, body, {**host, **dict(headers)})
            r = c.getresponse()
            return r.status, r.read(), c.sock
        first = ask("GET", "/")[2]
        sneak = f"GET /api/state HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\nX-ProofTeX-Token: {self.app.token}\r\n\r\n".encode()
        for method, path, body, headers, want in (
                ("POST", "/api/build", sneak, (), 401), ("POST", "/api/nothing", sneak, {**token, "Origin": "https://evil.example"}, 403),
                ("OPTIONS", "/api/state", None, (), 403), ("GET", "/static/nothing.js", None, (), 404), ("GET", "/api/state", None, token, 200)):
            status, data, sock = ask(method, path, body, headers)
            self.assertEqual((status, sock), (want, first), path)
        self.assertEqual(json.loads(data)["ok"], True)
        status, _, sock = ask("POST", "/api/comments", b"x" * ((1 << 20) + 1), token)  # 太大的不读，回完就断开
        self.assertEqual((status, sock), (400, None))

    def test_browse_folders(self):
        from urllib.parse import quote
        r, body = self.req("GET", "/api/projects/browse?path=" + quote(str(self.t.root.parent)))
        d = json.loads(body)
        self.assertEqual([x["name"] for x in d["dirs"] if x["tex"]], ["paper"])
        self.assertEqual(self.req("GET", "/api/projects/browse?path=/nope/nope")[0].status, 404)
        self.assertEqual(self.req("GET", "/api/projects/browse", token=False)[0].status, 401)

    def test_pdf_served_from_snapshot(self):
        state = json.loads(self.req("GET", "/api/state")[1])
        r, body = self.req("GET", f"/api/pdf/{state['shown_build']['id']}")
        self.assertEqual((r.status, r.getheader("Content-Type")), (200, "application/pdf"))
        self.assertTrue(body.startswith(b"%PDF-"))


if __name__ == "__main__":
    unittest.main()
