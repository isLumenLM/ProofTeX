# PDF.js（随包提供，运行时不联网）

- 来源：npm `pdfjs-dist@6.5.438`（Mozilla，Apache-2.0，见 LICENSE），2026-12-21 获取
- 使用文件：build/pdf.min.mjs、build/pdf.worker.min.mjs、web/pdf_viewer.css、web/images/、cmaps/（中文等 CID 字体必需）、standard_fonts/（各自带 LICENSE_FOXIT、LICENSE_LIBERATION）、wasm/（图像解码器，各自带 LICENSE_*；已删除 quickjs-eval，即 PDF 内嵌脚本的执行沙箱，本项目不执行 PDF 中的脚本）
- 已检查：文件中只有 XML 命名空间等标识符，没有加载远程资源的地址

```
3a88402882cfa3e7e72c2c9b5149f52f0f88baf1c5b62aa11a41abdbc2072440  pdf.min.mjs
1e64c8240e54735ec5913b37acd5134747799cb8c6bb3777c70adbc01232d2aa  pdf.worker.min.mjs
d341eac2069f7f3c1f68d1edc297b665fd8a0e2a593e145b85200729823df2a2  pdf_viewer.css
```
