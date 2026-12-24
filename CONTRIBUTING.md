# 参与贡献

## 报告问题

请写明：

- 系统、浏览器，以及 `prooftex doctor` 的输出（发出前删掉里面的用户名）；
- 做了什么、期望什么、实际发生了什么；
- 能重现问题的最小稿件，内容用虚构的。**不要上传未发表的论文、审稿意见或密钥。**

安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 提交代码

较大的改动请先开 issue 说明想法。代码结构、测试方法和约定见[开发说明](docs/development.md)。提交前运行：

```bash
python3 -m unittest discover -s tests -t .
node --test tests/web/*.test.mjs
```

改了界面、编译或定位时，再跑一遍冒烟测试。修复 bug 请附上能重现它的测试。

提交的代码按本项目的 MIT 许可证发布。
