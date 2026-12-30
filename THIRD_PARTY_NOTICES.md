# 第三方组件

ProofTeX 自己的代码使用 MIT 许可证。下列文件随包提供，使用各自的许可证，全文在对应目录里。

## PDF.js

未经修改，均来自 npm 包 `pdfjs-dist@6.5.438`，来源和校验值见 `prooftex/web/vendor/pdfjs/VENDOR.md`。

| 组件 | 位置（`prooftex/web/vendor/pdfjs/` 下） | 许可证 |
| --- | --- | --- |
| PDF.js，Mozilla Foundation | `pdf.min.mjs`、`pdf.worker.min.mjs`、`pdf_viewer.css`、`images/` | Apache-2.0，见 `LICENSE` |
| Adobe CMap 资源 | `cmaps/` | BSD 3-Clause，见 `cmaps/LICENSE` |
| Foxit 字体，PDFium Authors | `standard_fonts/Foxit*.pfb` | BSD 3-Clause，见 `standard_fonts/LICENSE_FOXIT` |
| Liberation Sans 字体，Red Hat | `standard_fonts/LiberationSans-*.ttf` | GPL-2.0 加字体例外，见 `standard_fonts/LICENSE_LIBERATION` |
| JBIG2 解码器，PDFium Authors | `wasm/jbig2*` | BSD 3-Clause 等，见 `wasm/LICENSE_JBIG2`、`LICENSE_PDFJS_JBIG2` |
| OpenJPEG | `wasm/openjpeg*` | BSD 2-Clause，见 `wasm/LICENSE_OPENJPEG`、`LICENSE_PDFJS_OPENJPEG` |
| qcms，Mozilla Corporation、Marti Maria | `wasm/qcms_bg.wasm` | MIT，见 `wasm/LICENSE_QCMS`、`LICENSE_PDFJS_QCMS` |

Liberation 字体是独立的数据文件，只在 PDF 没有嵌入字体时用来显示，不影响 ProofTeX 代码的许可证。字体源文件由上游提供：<https://github.com/liberationfonts>。

## 界面字体

在 `prooftex/web/vendor/fonts/` 下。都是修改版：只取出常用字，改了名，存成 woff2；不含原字体的保留名称。来源、校验值和制作方法见同目录的 `VENDOR.md`。

| 文件 | 原字体 | 许可证 |
| --- | --- | --- |
| `cm.woff2`、`cm-italic.woff2`、`cm-math.woff2` | New Computer Modern，Antonis Tsolomitis | GUST Font License（LPPL 1.3c），见 `GUST-FONT-LICENSE.txt` |
| `sans.woff2` | Noto Sans SC，Adobe、Google | SIL OFL 1.1，见 `OFL-NotoSansSC.txt` |
| `latin.woff2` | Inter，The Inter Project Authors | SIL OFL 1.1，见 `OFL-Inter.txt` |

## 界面图标

`prooftex/web/index.html` 里的线条图标取自 Lucide 0.460.0（<https://lucide.dev>），ISC 许可证：

```
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```
