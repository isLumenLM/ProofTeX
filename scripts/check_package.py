"""验证按包安装的 ProofTeX：在仓库之外启动，检查界面、随包文件、示例稿件和给 AI 的说明。

用法：python scripts/check_package.py <已安装的 prooftex 程序>
数据放在临时目录，结束后删除；只访问 127.0.0.1。
"""
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

exe = str(Path(sys.argv[1]).absolute())
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def get(url, data=None, headers=None):
    with opener.open(urllib.request.Request(url, data, headers or {}), timeout=20) as r:
        return r.read()


with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
    env = {k: v for k, v in os.environ.items() if k not in ("PYTHONPATH", "PYTHONIOENCODING", "PYTHONUTF8", "PROOFTEX_COMMAND")}
    env.update(PROOFTEX_HOME=str(Path(tmp) / "home"), HOME=tmp, USERPROFILE=tmp)
    skill = subprocess.run([exe, "skill"], cwd=tmp, env=env, capture_output=True, check=True).stdout.decode("utf-8")
    assert "name: prooftex" in skill and "批注" in skill
    doctor = json.loads(subprocess.run([exe, "doctor", "--json"], cwd=tmp, env=env, capture_output=True).stdout.decode("utf-8"))
    assert doctor["data_dir"].startswith(tmp), doctor
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    url = f"http://127.0.0.1:{port}/"
    p = subprocess.Popen([exe, "serve", "--port", str(port)], cwd=tmp, env=env, stdout=subprocess.DEVNULL)
    head = {}
    try:
        for i in range(100):
            try:
                page = get(url).decode("utf-8")
                break
            except OSError:
                if p.poll() is not None or i == 99:
                    raise
                time.sleep(0.2)
        head = {"X-ProofTeX-Token": re.search(r'name="prooftex-token" content="([^"]+)"', page)[1], "Content-Type": "application/json"}
        for f in ("boot.js", "app.js", "links.js", "place.js", "refs.js", "texerrors.js", "app.css", "vendor/fonts/song.woff2", "vendor/pdfjs/pdf.min.mjs", "vendor/pdfjs/cmaps/UniGB-UTF16-H.bcmap",
                  "vendor/pdfjs/standard_fonts/FoxitSerif.pfb", "vendor/pdfjs/wasm/openjpeg.wasm"):
            assert get(f"{url}static/{f}"), f
        sample = json.loads(get(url + "api/projects/sample", b"{}", head))
        assert sample["ok"], sample
        assert list(Path(tmp).rglob("示例稿件*/sections/method.tex")), "示例稿件没有复制出来"
    finally:
        try:  # Windows 上 prooftex.exe 会另开一个 Python 进程，只结束外层会留下它
            get(url + "api/shutdown", b"{}", head)
            p.wait(15)
        except (OSError, subprocess.TimeoutExpired):
            p.kill()
print("安装包可用")
