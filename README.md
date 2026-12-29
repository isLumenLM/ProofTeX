# ProofTeX

和 AI 一起写 LaTeX 论文：在排版好的 PDF 上写批注，你的 AI 用命令行读批注、回复你、修改源码，你再逐处查看、撤回或继续追问。

*ProofTeX is a local, browser-based review tool for LaTeX papers. You comment on the typeset PDF; your own AI agent (Claude Code, Codex, …) reads the comments through a CLI, replies, and edits the source; you keep or revert each change, shown as tracked changes in the PDF. The interface and documentation are in Chinese.*

![在句子上写批注，AI 的回复显示在页边，修改排在正文里](docs/images/comments.png)

## 能做什么

- **在 PDF 上批注**：选中文字、公式、图表，或点行首的“+”选中整句。批注对应到源码位置，稿件改动后跟着走。
- **读得顺手**：指着引用、图表和公式的编号就能看到内容，点一下过去，再退回来；编译出错时说明原因，在原地改。
- **AI 用命令行配合**：你照常使用自己的 AI，对它说“处理我的批注”。只想问一句也可以，它只回答，不改稿。
- **逐处取舍**：修改像 Word 修订一样排在正文里，用键盘就能一路看完：逐处保留、撤回或评论，点错了撤销，也能按数字、引用、公式等类型筛选。
- **版本用 git 管理**：任选一版对比或恢复。
- **返修**：把审稿意见拆成逐条处理，导出 Word 或 LaTeX 回复信。
- **写作进度**：每节字数、待补的地方、哪些节已定稿。
- **多份稿件**：一键切换，总览里看每份的进度、待处理的批注和截止日期。
- **翻译**：按句、按段或全文对照。

![修改直接标在 PDF 里，右侧逐处保留或撤回](docs/images/changes.png)

## 快速开始

需要 Python 3.10+、TeX Live 或 MiKTeX（含 latexmk）和 Git。没有其他 Python 依赖。

```bash
git clone https://github.com/isLumenLM/ProofTeX.git
cd ProofTeX
```

| 系统 | 启动 |
| --- | --- |
| Windows | 双击 `scripts\start.cmd` |
| macOS、Linux | `sh scripts/start.sh` |

浏览器会打开 `http://127.0.0.1:8765/`。点“打开示例稿件”试用，或打开自己的稿件文件夹，也可以导入 Overleaf 导出的 zip。

然后把用法装给你的 AI（只需一次），装完重新打开它：

```bash
scripts\prooftex.cmd skill --install      # Windows
sh scripts/prooftex skill --install       # macOS、Linux、WSL
```

启动不了，或缺什么程序，运行 `scripts\prooftex.cmd doctor`（macOS、Linux 为 `sh scripts/prooftex doctor`）查看。

## 文档

- [部署指南](docs/deploy.md)：各系统安装、开机启动、在服务器上使用、更新、备份、卸载、常见问题
- [使用指南](docs/guide.md)：批注、取舍、返修、翻译、快捷键、AI 命令、已知限制
- [开发说明](docs/development.md)、[参与贡献](CONTRIBUTING.md)、[安全说明](SECURITY.md)、[更新记录](CHANGELOG.md)

## 数据与隐私

- 稿件留在你自己的文件夹里，服务只监听 127.0.0.1，没有账号、遥测和自动更新。
- 只有点了翻译，要翻译的文字（附论文开头几百字作参考）才会发给你在设置里选的服务。
- **你的 AI 是单独的程序，它读到的内容会发给它的服务商。** 稿件需要保密时，请先确认这一点。
- 批注、编译快照和设置存在 `%LOCALAPPDATA%\ProofTeX`（macOS、Linux 为 `~/.local/share/prooftex`）。翻译接口的密钥也以明文存在这里。

## 许可证

[MIT](LICENSE)。随包提供的 PDF.js、字体和解码器使用各自的许可证，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
