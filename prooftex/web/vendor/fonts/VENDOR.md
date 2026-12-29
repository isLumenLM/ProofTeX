# 界面字体（随包提供，运行时不联网）

从下列开源字体中取出常用字，改名后存成 woff2，由 `scripts/make_fonts.py` 生成。中文收 GB 2312 的全部汉字和少量人名用字，其余的字由系统字体补上。

| 文件 | 用在哪里 | 来源 | 许可证 |
| --- | --- | --- | --- |
| `cm.woff2`、`cm-italic.woff2` | 论文里的西文、页码和数字 | New Computer Modern 7.1.1 的 `NewCM10-Book.otf`、`NewCM10-BookItalic.otf`，Antonis Tsolomitis，取自 TeX Live 2026 | GUST Font License，见 `GUST-FONT-LICENSE.txt` |
| `cm-math.woff2` | ≤ ∑ ∈ ⟨⟩ 等一百多个数学符号，正文字体里没有 | 同上，`NewCMMath-Book.otf` | 同上 |
| `song.woff2` | 稿件名、标题和论文原文 | Noto Serif SC 2.02 可变字体，字重 500，Adobe、Google | SIL OFL 1.1，见 `OFL-NotoSerifSC.txt` |
| `kai.woff2` | 作者写的批注 | 霞鹜文楷 屏幕阅读版（LXGW WenKai Screen）1.530，<https://github.com/lxgw/LxgwWenKai-Screen> | SIL OFL 1.1，见 `OFL-LXGWWenKai.txt` |

原字体文件的校验值（SHA-256）：

```
2e3d9e40a23ae028d24c5dce657478fb50bd300ae765467a678b556a90c76903  NewCM10-Book.otf
015ebc3aaab52eff3c5a35e94e7c57487e6244d4fc22ebba4eee8d479d8b800a  NewCM10-BookItalic.otf
ac2f4393db81faa7242751483e52de8fd784c89bd00c20d07aaa938c68441ff8  NewCMMath-Book.otf
a4aed9985a5916fbf6690456f8732a9fccd517938e353165d4142b4f11a39280  Noto Serif SC 可变字体
abd13364163e3cd84372b333f2fdcee9efb848634668f1c0ce5788dcd059ee61  LXGW WenKai Screen
```

随包文件的校验值：

```
5e13afeb20d6cdbe3066284213e55b9a4884390fd64466d615089e52b7377525  cm.woff2
45aa6dfdd8132a14d9eaf1a009e3428d57380da843f1bf4e28fcf54f8311fc4b  cm-italic.woff2
200de3551ac1b5c91f79790cf6aa533b0e249d11d06b051f6027b4c6afdb4b99  cm-math.woff2
cd9adc4938c455c80610f25410a69ef812ffa553aee2d4401bff1e1882e6952e  song.woff2
94d65578cc3a22f346932133f08d8c63d0fe1fcadf05658b7733500ada3c3b37  kai.woff2
```
