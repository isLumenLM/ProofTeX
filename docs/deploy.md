# 部署指南

ProofTeX 是在你自己电脑上运行的网页程序，一个人用一份，不需要数据库或 Web 服务器。

- [准备](#准备)
- [方式一：从仓库运行](#方式一从仓库运行推荐)
- [方式二：用 pipx 安装](#方式二用-pipx-安装)
- [连接 AI](#连接-ai)
- [开机自动启动](#开机自动启动)
- [在服务器上使用](#在服务器上使用)
- [更新、备份、卸载](#更新)
- [环境变量](#环境变量)
- [常见问题](#常见问题)

## 准备

| 程序 | 用途 | 必需 |
| --- | --- | --- |
| Python 3.10+ | 运行 ProofTeX，不需要其他 Python 包 | 是 |
| latexmk 和一种引擎（pdflatex、xelatex 或 lualatex） | 编译稿件 | 是 |
| Git | 版本、对比、撤回 | 是 |
| latexdiff | 把修改排进正文；没有时只在页面上标出位置 | 建议 |
| 较新的浏览器 | Edge、Chrome；其他浏览器没有测试过 | 是 |

**Windows**：安装 [Python](https://www.python.org/downloads/)、[Git](https://git-scm.com/download/win) 和 [TeX Live](https://tug.org/texlive/windows.html)（完整安装已含 latexmk 和 latexdiff）。用 MiKTeX 时要另装 [Strawberry Perl](https://strawberryperl.com/)，否则 latexmk 和 latexdiff 不能运行。

**macOS**：安装 [MacTeX](https://tug.org/mactex/)，运行 `xcode-select --install` 得到 Git。系统自带的 Python 可能太旧，可从 [python.org](https://www.python.org/downloads/) 安装。

**Debian、Ubuntu**：

```bash
sudo apt install git python3 latexmk latexdiff texlive-latex-extra texlive-xetex texlive-lang-chinese texlive-bibtex-extra texlive-science biber
```

缺宏包时装 `texlive-full` 最省事，但要占用数 GB。

装好后重新打开终端，用 `doctor` 命令检查，它会列出缺什么、怎么装：

```bash
scripts\prooftex.cmd doctor        # Windows
sh scripts/prooftex doctor         # macOS、Linux
prooftex doctor                    # 用 pipx 安装的
```

## 方式一：从仓库运行（推荐）

```bash
git clone https://github.com/isLumenLM/ProofTeX.git
```

不用 git 时，也可以在 GitHub 页面下载 zip 解压。请放在固定的位置，AI 会按完整路径调用它。

- **Windows**：双击 `scripts\start.cmd`。它会自己查找 Python，包括不在 PATH 里的。运行一次 `scripts\create-shortcut.cmd`，桌面和开始菜单就有图标。
- **macOS、Linux**：在仓库目录运行 `sh scripts/start.sh`。

浏览器会打开 `http://127.0.0.1:8765/`。关闭那个终端窗口（或按 Ctrl+C）就停止；再次启动会自动关掉旧的。换端口时，macOS、Linux 用 `sh scripts/start.sh --port 9000`，Windows 用 `scripts\prooftex.cmd serve --open --port 9000`。

## 方式二：用 pipx 安装

适合想在任何目录直接用 `prooftex` 命令的人。先安装 [pipx](https://pipx.pypa.io/)，然后：

```bash
pipx install git+https://github.com/isLumenLM/ProofTeX.git
pipx ensurepath          # 之后重新打开终端
prooftex doctor
prooftex serve --open --restart
```

也可以从 Releases 页下载 `.whl` 文件，运行 `pipx install 文件路径`。ProofTeX 没有发布到 PyPI，请不要用 `pip install prooftex`。

## 连接 AI

ProofTeX 不内置 AI。运行一次，把用法装给这台电脑上的 AI，然后重新打开它：

| 情况 | 命令 |
| --- | --- |
| Windows | `scripts\prooftex.cmd skill --install` |
| macOS、Linux | `sh scripts/prooftex skill --install` |
| ProofTeX 在 Windows，AI 在 WSL | 在 WSL 里进入仓库目录（`/mnt/…`），运行 `sh scripts/prooftex skill --install` |
| 用 pipx 安装的 | `prooftex skill --install` |

它只在 `~/.agents/skills`、`~/.claude/skills` 等位置写说明文件。AI 在另一台电脑或隔离环境里时，见[使用指南](guide.md#连接-ai只需一次)。

## 开机自动启动

**Windows**：在仓库目录的命令提示符（cmd）里运行下面两行，会在“启动”文件夹里放一个快捷方式。删掉它就取消。

```bat
set "PROOFTEX_SHORTCUT_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
scripts\create-shortcut.cmd
```

**Linux（systemd）**：新建 `~/.config/systemd/user/prooftex.service`，两处路径按实际情况改。systemd 不读取终端里设置的 PATH，TeX 不在系统目录时要写进去。

```ini
[Unit]
Description=ProofTeX

[Service]
ExecStart=/bin/sh %h/ProofTeX/scripts/prooftex serve
Environment=PATH=/usr/local/texlive/2026/bin/x86_64-linux:/usr/local/bin:/usr/bin:/bin
Restart=on-failure

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now prooftex
journalctl --user -u prooftex        # 看日志
```

**macOS**：没有现成的配置，在终端里运行 `sh scripts/start.sh` 即可。

## 在服务器上使用

稿件和 TeX 都在 Linux 服务器上时，在服务器上启动 ProofTeX，用 ssh 把端口转到自己的电脑：

```bash
# 服务器上（退出登录后要继续运行，就放在 tmux 里或用上面的 systemd）
sh scripts/prooftex serve --port 8765

# 自己的电脑上，然后打开 http://127.0.0.1:8765/
ssh -N -L 8765:127.0.0.1:8765 用户名@服务器
```

- 两边的端口号必须相同，否则会提示“仅允许通过 127.0.0.1 访问”。
- 端口被占用时，ProofTeX 会改用另一个空闲端口并在终端里写出来，转发要用它写出的那个。
- AI 也在服务器上运行时，在服务器上执行 `sh scripts/prooftex skill --install`。

**不要用反向代理或改监听地址把它放到公网或局域网。** 它没有登录功能，打开页面的人就能读写你的文件、运行编译。同一台服务器上的其他用户也能访问 127.0.0.1，所以多人共用的服务器上不要使用。它也不支持多人同时批注同一份稿件。

没有提供 Docker 镜像：ProofTeX 要和你的 AI 使用同一份稿件、同一条命令和同一套 git 设置，放进容器后这些都得另外打通。

## 更新

| 安装方式 | 操作 |
| --- | --- |
| 仓库 | `git pull`，然后重新启动 |
| zip | 解压覆盖原文件夹，然后重新启动 |
| pipx | `pipx reinstall prooftex`；从 `.whl` 装的，下载新文件后运行 `pipx install --force 文件路径` |

更新并重新启动后，开着的页面会自己换上新的。再运行一次 `skill --install`，让 AI 拿到新的说明。数据会自动升级；升级后不保证能换回旧版本，更新前可以先备份。

## 备份

稿件在你自己的文件夹里，用 git 管理。批注和设置在数据目录：

| 系统 | 数据目录 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\ProofTeX` |
| macOS、Linux | `~/.local/share/prooftex` |

先停止 ProofTeX，再复制整个目录。恢复时放回原处。其中 `translate.json` 含有翻译接口的密钥，不要分享。

批注按稿件文件夹的完整路径保存。文件夹改了名、挪了位置，或把数据目录恢复到另一台电脑后路径不同，都没关系：打开新的文件夹，ProofTeX 按内容认出是同一份稿件，把批注、进度和译文接过来。要是离上次编译改动太大、没认出来，把文件夹放回原路径就能看到。

## 卸载

1. 停止 ProofTeX。
2. 删除仓库文件夹，或运行 `pipx uninstall prooftex`。
3. 删除数据目录。**全部批注会一起删除**，稿件不受影响。
4. 删除 AI 的说明：先删 `~/.claude/skills/prooftex` 和 `~/.gemini/config/skills/prooftex`（它们是链接），再删 `~/.agents/skills/prooftex`。
5. 删除快捷方式；用了 systemd 的，先运行 `systemctl --user disable --now prooftex`，再删服务文件。

## 环境变量

都不是必需的。

| 名称 | 作用 |
| --- | --- |
| `PROOFTEX_PYTHON` | 指定启动脚本使用的 Python 的完整路径 |
| `PROOFTEX_HOME` | 更改数据目录。启动 ProofTeX 和运行 AI 的环境要设成一样，否则 AI 读不到批注 |

## 常见问题

**提示需要 Python，但已经装了。** 把 `PROOFTEX_PYTHON` 设为 Python 的完整路径。Windows 上 PATH 里的 `python` 可能只是应用商店的占位程序。

**提示缺少 latexmk，但已经装了 TeX。** 重新打开终端，再启动 ProofTeX。还不行就运行 `doctor`；若写着“装了但不能运行”，在 MiKTeX 上多半是缺 Perl。

**能编译，但看不到正文里的修订标记。** 需要 latexdiff，用 `doctor` 检查。长论文要排几秒，期间先显示普通 PDF。

**打开的 PDF 和 ProofTeX 里的不一样。** ProofTeX 只更新稿件里 `build` 文件夹中的 PDF。稿件根目录那份多半是以前用别的编辑器编译的，不会跟着更新。

**AI 说没有批注，或找不到稿件。** 先在 ProofTeX 里打开这份稿件，再让 AI 在稿件文件夹里运行。改过 `PROOFTEX_HOME` 的，检查两边是否一致。

**AI 不知道怎么用 ProofTeX。** 重新运行 `skill --install`，并重新打开 AI。移动过仓库文件夹也要再运行一次。

**页面打不开。** 看终端里写的地址；8765 被别的程序占用时会换端口。
