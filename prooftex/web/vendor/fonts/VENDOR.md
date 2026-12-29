# 界面字体（随包提供，运行时不联网）

从下列开源字体中取出常用字，改名后存成 woff2，由 `scripts/make_fonts.py` 生成。中文收 GB 2312 的全部汉字和少量人名用字，其余的字由系统字体补上。

| 文件 | 用在哪里 | 来源 | 许可证 |
| --- | --- | --- | --- |
| `cm.woff2`、`cm-italic.woff2` | 论文里的西文、页码和数字 | New Computer Modern 7.1.1 的 `NewCM10-Book.otf`、`NewCM10-BookItalic.otf`，Antonis Tsolomitis，取自 TeX Live 2026 | GUST Font License，见 `GUST-FONT-LICENSE.txt` |
| `song.woff2` | 稿件名、标题和论文原文 | Noto Serif SC 2.02 可变字体，字重 500，Adobe、Google | SIL OFL 1.1，见 `OFL-NotoSerifSC.txt` |
| `kai.woff2` | 作者写的批注 | 霞鹜文楷 屏幕阅读版（LXGW WenKai Screen）1.530，<https://github.com/lxgw/LxgwWenKai-Screen> | SIL OFL 1.1，见 `OFL-LXGWWenKai.txt` |

原字体文件的校验值（SHA-256）：

```
2e3d9e40a23ae028d24c5dce657478fb50bd300ae765467a678b556a90c76903  NewCM10-Book.otf
015ebc3aaab52eff3c5a35e94e7c57487e6244d4fc22ebba4eee8d479d8b800a  NewCM10-BookItalic.otf
a4aed9985a5916fbf6690456f8732a9fccd517938e353165d4142b4f11a39280  Noto Serif SC 可变字体
abd13364163e3cd84372b333f2fdcee9efb848634668f1c0ce5788dcd059ee61  LXGW WenKai Screen
```

随包文件的校验值：

```
c9521936bd9bac5ef6de0743c06259ec48e172236359312a840a46cd36b9ee49  cm.woff2
c18eb3848ff83603e8aed6cee204c89e3d781f406315f961d318ec2724585235  cm-italic.woff2
cd9adc4938c455c80610f25410a69ef812ffa553aee2d4401bff1e1882e6952e  song.woff2
94d65578cc3a22f346932133f08d8c63d0fe1fcadf05658b7733500ada3c3b37  kai.woff2
```
