"""测试辅助：在临时目录复制夹具项目，并用假的编译替代 latexmk（不需要 TeX）。"""
from __future__ import annotations

import os
import shutil
import tempfile
import time
from pathlib import Path
from unittest import mock

FIXTURE = Path(__file__).parent / "fixtures" / "synthetic-v1"


class TempProject:
    def __enter__(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="prooftex-test-")).resolve()  # 有的系统给的是短路径或链接
        self.root = self.tmp / "paper"
        shutil.copytree(FIXTURE, self.root)
        self.home = self.tmp / "home"
        self._env = mock.patch.dict(os.environ, {"PROOFTEX_HOME": str(self.home)}, clear=False)
        self._env.start()
        for k in ("PROOFTEX_REMOTE_HOST", "PROOFTEX_PATH_MAP"):
            os.environ.pop(k, None)
        self.age_sources()
        return self

    def __exit__(self, *_):
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def age_sources(self):
        """把源文件时间设为过去，模拟“编译开始前已保存”。"""
        past = time.time() - 3600
        for p in self.root.rglob("*.tex"):
            os.utime(p, (past, past))

    def fake_build(self, project, code: int = 0):
        """用夹具里的 PDF 与 SyncTeX 充当编译产物。"""
        def run(cfg, root, timeout=600):
            if code == 0:
                for name in ("main.pdf", "main.synctex.gz"):
                    os.utime(root / "build" / name, None)
                return 0, "fake latexmk ok", "fake-latexmk"
            return code, "! LaTeX Error: fake failure", "fake-latexmk"
        with mock.patch("prooftex.build.run", side_effect=run):
            return project.build()

    def edit(self, rel: str, fn):
        p = self.root / rel
        p.write_text(fn(p.read_text(encoding="utf-8")), encoding="utf-8", newline="")
