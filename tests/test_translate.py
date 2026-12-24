"""翻译：假的 AI 工具和假的接口，不联网、不消耗额度。"""
import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

from prooftex import translate
from prooftex.errors import ProofTeXError

FAKE = '''import json, os, re, sys, time
if "rpc" in sys.argv:
    M = {"provider": "toy", "id": "a", "name": "Toy A", "reasoning": True, "thinkingLevelMap": {"minimal": None, "medium": None, "max": "max"}}
    for line in sys.stdin:
        q = json.loads(line)
        print("starting up")
        print(json.dumps({"id": q["id"], "data": {"model": M} if q["type"] == "get_state" else {"models": [M, {"provider": "toy", "id": "b", "reasoning": False}]}}), flush=True)
    sys.exit()
text = sys.stdin.buffer.read().decode("utf-8")
if "SLOW" in text: time.sleep(60)
if "LOGIN" in text: sys.exit("Error: authentication timed out")
if "BAD" in text: sys.exit("model overloaded")
sys.stderr.write("noise")
if "<p id=" in text:
    ps = re.findall(r'<p id="(\\d+)" to="([^"]+)">\\n(.*?)\\n</p>', text, re.S)
    sys.stdout.buffer.write("\\n".join(f'<p id="{i}">[{to}] {t.upper()}</p>' for i, to, t in ps if "LOST" not in t).encode("utf-8"))
    sys.exit()
out = "\\x1b[0m<think>hmm</think>\\n译文：" + ("原文收到" if "teaching examples" in text else "?") + "|" + "|".join(sys.argv[1:])
sys.stdout.buffer.write(out.encode("utf-8"))
'''


class TranslateCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        p = mock.patch.dict(os.environ, {"PROOFTEX_HOME": str(self.tmp / "home"), "LOCALAPPDATA": str(self.tmp / "local"), "CODEX_HOME": str(self.tmp / "codex")})
        p.start()
        self.addCleanup(p.stop)

    def fails(self, code, fn, *a):
        with self.assertRaises(ProofTeXError) as cm:
            fn(*a)
        self.assertEqual(cm.exception.code, code)
        return cm.exception.message


class AgentTest(TranslateCase):
    def setUp(self):
        super().setUp()
        d = self.tmp / "bin"
        d.mkdir()
        (d / "fake.py").write_text(FAKE, encoding="utf-8")
        if os.name == "nt":
            (d / "pi.cmd").write_text(f'@"{sys.executable}" "{d / "fake.py"}" %*\r\n', encoding="utf-8")
            exe = str(d / "pi.cmd")
        else:
            exe = str(d / "pi")
            Path(exe).write_text("#!/bin/sh\n", encoding="utf-8")
            real = translate.subprocess.Popen  # 临时目录可能不允许直接执行脚本：改为交给 python 运行
            p = mock.patch.object(translate.subprocess, "Popen", lambda cmd, **kw: real([sys.executable, str(d / "fake.py"), *cmd[1:]], **kw))
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch.object(translate.shutil, "which", lambda name: exe if name == "pi" else None)
        p.start()
        self.addCleanup(p.stop)

    def test_agent(self):
        self.fails("translate_not_set", translate.translate, "Hello there")
        self.assertEqual([a["id"] for a in translate.settings()["agents"]], ["pi"])
        translate.save({"via": "agent", "agent": "pi", "agent_model": "x/y-1", "agent_effort": "low"})
        r = translate.translate('Used as teaching examples & "quotes" %PATH%')
        self.assertTrue(r["text"].startswith("译文：原文收到|"), r)  # 颜色代码、思考过程都去掉
        self.assertIn("--model|x/y-1|--thinking|low", r["text"])
        self.assertIn("--no-tools", r["text"])
        self.assertNotIn("quotes", r["text"])  # 原文不进命令行
        self.assertEqual((r["by"], r["lang"]), ("Pi（y-1）", "zh"))
        self.assertIn("model overloaded", self.fails("translate_failed", translate.translate, "BAD"))
        with mock.patch.object(translate, "_background", lambda: False):
            self.assertIn("还没有登录", self.fails("translate_failed", translate.translate, "LOGIN"))
        with mock.patch.object(translate, "_background", lambda: True):
            self.assertIn("双击 start.cmd", self.fails("translate_failed", translate.translate, "LOGIN"))
        self.fails("bad_translate_config", translate.save, {"via": "agent", "agent": "pi", "agent_model": "--yolo"})
        self.fails("bad_translate_config", translate.save, {"via": "agent", "agent": "pi", "agent_effort": "low --yolo"})
        self.fails("bad_translate_config", translate.save, {"via": "agent", "agent": "rm"})
        translate.save({"via": "agent", "agent": "claude"})
        self.fails("agent_not_found", translate.translate, "Hello")

    def test_models(self):
        with mock.patch.object(translate, "_models", {}):
            r = translate.models({"via": "agent", "agent": "pi"})
            self.assertEqual(r["models"], [{"id": "toy/a", "name": "Toy A", "efforts": ["off", "low", "high", "max"]}, {"id": "toy/b", "name": "b", "efforts": []}])
            self.assertEqual(r["default"]["name"], "Toy A")
            self.fails("agent_not_found", translate.models, {"via": "agent", "agent": "claude"})
            with mock.patch.dict(translate.LISTERS, {"pi": lambda exe: {}["x"]}):
                self.assertEqual(translate.models({"via": "agent", "agent": "pi"}), r)  # 半小时内不重复查
                self.fails("models_failed", translate.models, {"via": "agent", "agent": "pi", "refresh": True})

    @unittest.skipUnless(os.name == "nt", "Codex 在 Windows 上的安装位置")
    def test_codex_outside_path(self):
        self.assertIsNone(translate.find_agent("codex"))
        for rel in ("local/OpenAI/Codex/bin/abc/codex.exe", "codex/packages/standalone/releases/1.0/bin/codex.exe", "local/Programs/OpenAI/Codex/bin/codex.exe"):  # 越往后越优先
            f = self.tmp / rel
            f.parent.mkdir(parents=True)
            f.write_bytes(b"")
            self.assertEqual(Path(translate.find_agent("codex")), f)

    def test_effort_args(self):
        """各工具指定模型和强度的写法。"""
        want = {"claude": "--model|toy/m|--effort|high", "codex": "exec|--model|toy/m|-c|model_reasoning_effort=high", "opencode": "run|--model|toy/m#high", "agy": "--model|toy/m|--effort|high"}
        for agent, args in want.items():
            translate.save({"via": "agent", "agent": agent, "agent_model": "toy/m", "agent_effort": "high"})
            seen = []
            with mock.patch.object(translate, "find_agent", lambda a: a), mock.patch.object(translate, "_spawn", lambda exe, a, env, **kw: seen.extend(a) or (_ for _ in ()).throw(OSError("stop"))):
                self.fails("translate_failed", translate.translate, "Hello")
            self.assertTrue("|".join(seen).startswith(args), seen)

    def test_many(self):
        translate.save({"via": "agent", "agent": "pi"})
        folder = self.tmp / "proj"
        r = translate.translate_many(folder, ["one apple", "LOST item", "两个苹果"], about="A toy paper")
        self.assertEqual(r["texts"], ["[Simplified Chinese] ONE APPLE", None, "[English] 两个苹果"])
        self.assertEqual(translate.known(folder, ["LOST item", "one apple", "new"]), [None, "[Simplified Chinese] ONE APPLE", None])
        translate.save({"via": "agent", "agent": "pi", "target": "en"})
        self.assertEqual(translate.known(folder, ["one apple"]), [None])  # 换了译成的语言
        self.fails("translate_failed", translate.translate_many, folder, ["LOST one", "LOST two"])
        self.fails("too_long", translate.translate_many, folder, ["x" * 7000, "y" * 7000])
        self.fails("nothing_to_translate", translate.translate_many, folder, ["a", " "])

    def test_keep_from_composer(self):
        """批注框里的译文存进译文页：整句整段按原文存，零散的几个字记下所在段落，可以移除。"""
        folder = self.tmp / "proj"
        translate.keep(folder, "One sentence.", "一句。")
        translate.keep(folder, "few words", "几个字", "A few words here.")
        translate.keep(folder, "few words", "几个词", "A few words here.")
        self.assertEqual(translate.known(folder, ["One sentence."]), ["一句。"])
        self.assertEqual(translate.picks(folder), [{"text": "few words", "para": "A few words here.", "out": "几个词"}])
        translate.keep(folder, "few words", "", "A few words here.")
        self.assertEqual(translate.picks(folder), [])
        self.fails("bad_request", translate.keep, folder, " ", "x")

    def test_stop(self):
        translate.save({"via": "agent", "agent": "pi"})
        got = []
        t = threading.Thread(target=lambda: got.append(self.fails("translate_stopped", translate.translate, "SLOW", "j1")))
        t0 = time.time()
        t.start()
        while not translate._jobs.get("j1") and time.time() - t0 < 10:
            time.sleep(0.05)
        translate.cancel("j1")
        t.join(20)
        self.assertEqual(got, ["已停止翻译"])
        self.assertLess(time.time() - t0, 20)
        self.assertFalse(translate._jobs or translate._stopped)

    def test_limits(self):
        translate.save({"via": "agent", "agent": "pi"})
        self.fails("nothing_to_translate", translate.translate, " \n")
        self.fails("too_long", translate.translate, "x" * (translate.MAX_CHARS + 1))

    def test_direction(self):
        self.assertEqual([translate.direction(t, "auto") for t in ("We use Adam.", "我们使用 Adam 优化器。", "x = 1")], ["zh", "en", "zh"])
        self.assertEqual(translate.direction("We use Adam.", "en"), "en")


class ApiTest(TranslateCase):
    def setUp(self):
        super().setUp()
        case = self
        self.seen, self.reply = [], []

        class H(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                self.do_POST()

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"null")
                case.seen.append((self.path, {k.lower(): v for k, v in self.headers.items()}, body))
                status, data, extra = case.reply.pop(0)
                raw = data if isinstance(data, bytes) else json.dumps(data).encode()
                self.send_response(status)
                for k, v in extra.items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
        self.httpd = HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.url = f"http://127.0.0.1:{self.httpd.server_port}"

    def use(self, fmt="openai", url=None, key="sk-secret"):
        return translate.save({"via": "api", "api": {"format": fmt, "url": url or self.url + "/v1", "model": "m-1", "key": key}})

    def ok(self, text="译文", end="stop"):
        return 200, {"choices": [{"message": {"content": text}, "finish_reason": end}]}, {}

    def test_openai(self):
        s = self.use()
        self.assertTrue(s["api"]["has_key"])
        self.assertNotIn("sk-secret", json.dumps(s))
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE((self.tmp / "home" / "translate.json").stat().st_mode), 0o600)
        self.reply = [self.ok()]
        self.assertEqual(translate.translate("Toy text"), {"text": "译文", "by": "m-1", "lang": "zh"})
        path, head, body = self.seen[0]
        self.assertEqual((path, head["authorization"], body["model"]), ("/v1/chat/completions", "Bearer sk-secret", "m-1"))
        self.assertIn("<passage>\nToy text\n</passage>", body["messages"][0]["content"])
        self.reply = [self.ok("半截", "length")]
        self.assertIn("截断", self.fails("translate_failed", translate.translate, "Toy text"))

    def test_anthropic(self):
        self.use("anthropic", self.url)
        self.reply = [(200, {"content": [{"type": "thinking", "thinking": ""}, {"type": "text", "text": "译文"}], "stop_reason": "end_turn"}, {})]
        self.assertEqual(translate.translate("Toy text")["text"], "译文")
        path, head, body = self.seen[0]
        self.assertEqual((path, head["x-api-key"], head["anthropic-version"]), ("/v1/messages", "sk-secret", "2023-06-01"))
        self.assertGreater(body["max_tokens"], 8000)
        self.reply = [(200, {"content": [], "stop_reason": "refusal"}, {})]
        self.assertIn("拒绝", self.fails("translate_failed", translate.translate, "Toy text"))

    def test_effort_and_models(self):
        api = {"format": "openai", "url": self.url + "/v1", "model": "m-1", "key": "k"}
        for effort, want in (("", {}), ("low", {"reasoning_effort": "low"}), ("off", {"thinking": {"type": "disabled"}})):
            translate.save({"via": "api", "api": {**api, "effort": effort}})
            self.reply = [self.ok()]
            translate.translate("Toy text")
            self.assertEqual({k: v for k, v in self.seen[-1][2].items() if k not in ("model", "messages")}, want)
        translate.save({"via": "api", "api": {**api, "format": "anthropic", "effort": "low"}})
        self.reply = [(200, {"content": [{"type": "text", "text": "译文"}], "stop_reason": "end_turn"}, {})]
        translate.translate("Toy text")
        self.assertEqual(self.seen[-1][2]["output_config"], {"effort": "low"})
        with mock.patch.object(translate, "_models", {}):
            self.reply = [(200, {"data": [{"id": "z"}, {"id": "a"}]}, {})]
            self.assertEqual([m["id"] for m in translate.models({"via": "api", "api": api})["models"]], ["a", "z"])
            self.assertEqual((self.seen[-1][0], self.seen[-1][1]["authorization"]), ("/v1/models", "Bearer k"))
            self.reply = [(200, {"data": [{"id": "c", "display_name": "C", "capabilities": {"effort": {"supported": True, "low": {"supported": True}, "max": {"supported": False}}}}]}, {})]
            r = translate.models({"via": "api", "api": {**api, "format": "anthropic"}})
            self.assertEqual(r["models"], [{"id": "c", "name": "C", "efforts": ["low"]}])
            self.reply = [(200, {"object": "list"}, {})]
            self.fails("models_failed", translate.models, {"via": "api", "api": {**api, "key": "other"}})

    def test_env_key_only_for_its_own_host(self):
        with mock.patch.dict(os.environ, {"DEEPSEEK_API_KEY": "sk-env"}):
            head = lambda url, key="": translate._headers({"format": "openai", "url": url, "key": key}).get("Authorization")
            self.assertEqual(head("https://api.deepseek.com"), "Bearer sk-env")
            self.assertEqual(head("https://api.deepseek.com/v1", "mine"), "Bearer mine")
            for url in ("http://api.deepseek.com", "https://api.deepseek.com.evil.test", "https://evil.test/api.deepseek.com", "https://api.deepseek.com@evil.test", self.url):
                self.assertIsNone(head(url), url)
            self.assertNotIn("sk-env", json.dumps(translate.settings()))

    def test_errors(self):
        self.use()
        self.reply = [(401, {"error": {"message": "bad key sk-secret"}}, {})]
        msg = self.fails("translate_failed", translate.translate, "Toy")
        self.assertIn("密钥不对", msg)
        self.assertNotIn("sk-secret", msg)
        self.reply = [(200, b"<html>", {})]
        self.fails("translate_failed", translate.translate, "Toy")
        self.reply = [(302, b"", {"Location": self.url + "/elsewhere"})]
        n = len(self.seen)
        self.fails("translate_failed", translate.translate, "Toy")
        self.assertEqual(len(self.seen), n + 1)  # 不跟着跳转，密钥不会被带走
        with mock.patch.object(translate.time, "sleep"):
            self.reply = [(503, {}, {}), self.ok()]
            self.assertEqual(translate.translate("Toy")["text"], "译文")

    def test_key_stays_with_its_url(self):
        self.use()
        self.assertTrue(self.use(key="")["api"]["has_key"])  # 没改地址：沿用
        self.assertFalse(self.use(url="http://other.invalid/v1", key="")["api"]["has_key"])
        for bad in ({"url": "file:///etc/passwd"}, {"model": ""}, {"key": "密 钥"}, {"format": "x"}):
            api = {"format": "openai", "url": self.url, "model": "m", "key": "k", **bad}
            self.fails("bad_translate_config", translate.save, {"via": "api", "api": api})


if __name__ == "__main__":
    unittest.main()
