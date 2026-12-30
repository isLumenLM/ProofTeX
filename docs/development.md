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
| `prooftex/files.py` | 把写好的文件换到位；被别的程序占用时等一等再试 |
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
| `prooftex/server.py`、`web/` | 本地服务与界面。`app.js` 主逻辑，`fulltext.js` 译文，`find.js` 查找，`util.js` 通用函数；其余是纯函数：`diff.js` 改动怎么显示，`say.js` 批注和回复里的话怎么排，`geometry.js` `lines.js` `text.js` 坐标、行和句子、查找，`place.js` 阅读次序，`link.js` 哪处修改是按哪条批注改的，`links.js` 论文自带的链接，`refs.js` 从文字里认出编号和它指的地方（没有链接的论文，以及批注和回复），`texerrors.js` 把编译错误说成白话 |
| `prooftex/web/vendor/fonts/` | 界面字体，由 `scripts/make_fonts.py` 从开源字体生成，来源见其中的 `VENDOR.md` |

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
- 界面先变、再保存：`app.js` 的 `commit()` 先改页面上的数据，后台失败时退回来并说明原因。可以撤销的操作不弹确认框，给“撤销”。
- 右侧两个列表按卡片更新（`util.js` 的 `fill()`）：卡片的 `sig` 要写明它会变的一切，漏一样，那一样变了卡片不会跟着变。页面上的标记也只重画受影响的页（`renderOverlays(ids)`）。
- 界面文件每次都从磁盘读，后台程序要重新启动才更新。两边不一致时页面顶上会提醒，所以新接口不存在时旧后台也不能让页面出错。
- 打开要快：`boot.js` 最先执行，不等其余脚本读完就去要稿件状态；PDF 引擎同时启动，之后换稿件也接着用；以前排好过的修订稿直接打开，不先画一遍普通的。等不到 0.4 秒的事不显示“正在……”。
- `/api/state` 每几秒就要一次，不要在里面启动外部程序：稿件没动过时 `vcs.dirty_now()` 不问 git。

### 样子

黑底、白纸：四周退到黑里，论文是唯一亮着的东西。颜色都在 `app.css` 开头的变量里，默认是黑的，开灯后换成浅灰和白，不要在别处写死颜色。画在论文上的线和按钮用 `--pen`，论文页面也变暗时它会跟着反过来。

- 界面只用黑、白、灰，靠深浅分层：桌面、侧栏、便签和弹窗一层比一层亮。
- 字只有一种黑体（中文 Noto Sans SC，西文 Inter），用粗细和深浅分轻重：标题粗，作者写的亮，AI 说的退半步。`font` 简写里写上 `var(--w)`：黑底白字显粗，那时正文用细一点的字重。公式用 Computer Modern。
- 颜色只给内容：黄是批注，绿是增加，红是删除。主要按钮在黑底上是白的，开灯后是黑的。
- 图标都取自 Lucide，24 格、线宽 1.75，放在 `index.html` 开头；要加就从同一版里取，不要自己画。定稿、全部看完用实心的对勾。
- 动效只用来回应操作，系统设了“减少动态效果”时不动。
- 手指着的字不能跑掉：点列表或页边的一条，它在原地展开，别的滑开（`util.js` 的 `slide()`、`app.js` 的 `openAt()`）；便签打开前后，已有的字行距、换行都一样。

## 发布

1. 改 `prooftex/__init__.py` 里的版本号，在 `CHANGELOG.md` 写明变化。
2. 提交后打标签并推送：`git tag v1.0.0 && git push origin v1.0.0`。标签必须和版本号一致。
3. GitHub Actions 会构建安装包、装一遍验证，再放到 Releases 页。不会发布到 PyPI。
