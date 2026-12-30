# 界面字体（随包提供，运行时不联网）

从下列开源字体中取出常用字，改名后存成 woff2，由 `scripts/make_fonts.py` 生成。中文收 GB 2312 的全部汉字和少量人名用字，其余的字由系统字体补上。

| 文件 | 用在哪里 | 来源 | 许可证 |
| --- | --- | --- | --- |
| `cm.woff2`、`cm-italic.woff2` | 批注和回复里的公式、欢迎页上的样张 | New Computer Modern 7.1.1 的 `NewCM10-Book.otf`、`NewCM10-BookItalic.otf`，Antonis Tsolomitis，取自 TeX Live 2026 | GUST Font License，见 `GUST-FONT-LICENSE.txt` |
| `cm-math.woff2` | ≤ ∑ ∈ ⟨⟩ 等一百多个数学符号，正文字体里没有 | 同上，`NewCMMath-Book.otf` | 同上 |
| `sans.woff2` | 界面上的中文 | Noto Sans SC 可变字体（`ofl/notosanssc`，取自 <https://github.com/google/fonts>），字重留 300–700，Adobe、Google | SIL OFL 1.1，见 `OFL-NotoSansSC.txt` |
| `latin.woff2` | 界面上的西文和数字 | Inter 可变字体（`ofl/inter`，取自 <https://github.com/google/fonts>），opsz 14，字重留 300–700，The Inter Project Authors | SIL OFL 1.1，见 `OFL-Inter.txt` |

原字体文件的校验值（SHA-256）：

```
2e3d9e40a23ae028d24c5dce657478fb50bd300ae765467a678b556a90c76903  NewCM10-Book.otf
015ebc3aaab52eff3c5a35e94e7c57487e6244d4fc22ebba4eee8d479d8b800a  NewCM10-BookItalic.otf
ac2f4393db81faa7242751483e52de8fd784c89bd00c20d07aaa938c68441ff8  NewCMMath-Book.otf
a3041811a78c361b1de50f953c805e0244951c21c5bd412f7232ef0d899af0da  Noto Sans SC 可变字体
29160a80ff49ddcab2c97711247e08b1fab27a484a329ce8b813d820dc559031  Inter 可变字体
```

随包文件的校验值：

```
5e13afeb20d6cdbe3066284213e55b9a4884390fd64466d615089e52b7377525  cm.woff2
45aa6dfdd8132a14d9eaf1a009e3428d57380da843f1bf4e28fcf54f8311fc4b  cm-italic.woff2
200de3551ac1b5c91f79790cf6aa533b0e249d11d06b051f6027b4c6afdb4b99  cm-math.woff2
d097f4a2bc6bc8b49da53ba921da48b24be901a8034c57043939bd3da7f6ba50  sans.woff2
57388e4defa73964bc4ae8ba53e18f176836362dfaddea813a7322c316e35956  latin.woff2
```
