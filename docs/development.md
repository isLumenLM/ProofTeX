# 开发

核心只用 Python 标准库；界面是无需构建的 ES 模块，PDF.js 随包提供。

| 路径 | 内容 |
| --- | --- |
| `prooftex/handoff.py`、`cli.py` | 外部 AI 的命令行：领取、交回、放弃 |
| `prooftex/skills.py` | 把使用说明装给本机的各个 AI |
| `prooftex/translate.py` | 翻译：调用本机 AI 工具或大模型 API，查询模型列表，保存全文译文 |
| `prooftex/remote.py` | 隔离环境或另一台电脑里的 AI 经 ssh 使用 |
| `prooftex/prompt.py` | 给 AI 的任务说明：批注、原文、位置、规则 |
| `prooftex/edit.py`、`patch.py` | 撤回修改、直接改源码、撤销；写入前检查冲突 |
| `prooftex/markup.py` | 修订稿：用 latexdiff 把修改排进正文，并把行号对应回稿件 |
| `prooftex/versions.py`、`vcs.py` | git 版本、对比、批注的去向 |
| `prooftex/service.py`、`db.py` | 项目、编译、批注；每份稿件一个 SQLite 数据库 |
| `prooftex/synctex.py`、`anchor.py` | PDF 与源码互相定位；源码变动后批注位置的迁移 |
| `prooftex/kinds.py` | 给每处修改分类：数字、引用、公式、图表、措辞、标点格式 |
| `prooftex/reviews.py`、`letter.py` | 审稿意见：拆分、写给审稿人的回复、导出回复信 |
| `prooftex/progress.py` | 写作进度：每节字数、待补处、定稿标记 |
| `prooftex/doctor.py` | 检查本机需要的程序 |
| `prooftex/sample/` | 随包提供的示例稿件，内容虚构 |
| `prooftex/build.py`、`importer.py` | latexmk 调用；稿件识别与 zip 导入 |
| `prooftex/server.py`、`web/` | 本地服务与界面（`app.js` 主逻辑，`find.js` 查找，`util.js` 通用函数，`diff.js` `geometry.js` `lines.js` `link.js` `text.js` 纯函数） |

```bash
python3 -m unittest discover -s tests -t .                        # 单元测试（有 TeX 时多一项完整流程）
node --test tests/web/*.test.mjs                                  # 前端纯函数
python3 scripts/e2e_windows.py                                    # 真实编译下的批注定位与迁移（需要 TeX）
```

浏览器冒烟测试（Windows，Node ≥ 22，由脚本扮演外部 AI，不调用模型；截图在 `.tmp-ui/shots/`）：

```bat
set "PROOFTEX_PYTHON=D:\path\to\python.exe"
set "PROOFTEX_BROWSER=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
node scripts\ui_smoke.mjs
```


冒烟测试需要 TeX Live。GitHub 上的自动检查只跑单元测试、前端纯函数和安装包，不跑它；改了界面、编译或定位，请在本机跑一遍。

## 约定

- 不引入运行时依赖；界面没有构建步骤，也不加载外部资源。
- 测试和截图只用虚构稿件，不要提交真实论文。
- SyncTeX 只能精确到行，反查时坐标偏一行就会命中相邻行，所以定位都要再用原文和上下文核对；拿不准时标成待确认，不自动改位置。
- 用户可见的文字用中文，写清楚发生了什么、接下来怎么做。

## 发布

1. 改 `prooftex/__init__.py` 里的版本号，在 `CHANGELOG.md` 写明变化。
2. 提交后打标签并推送：`git tag v1.0.0 && git push origin v1.0.0`。标签必须和版本号一致。
3. GitHub Actions 会构建安装包、装一遍验证，再放到 Releases 页。不会发布到 PyPI。
