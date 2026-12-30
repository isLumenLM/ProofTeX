"""制作界面随附的字体：从完整的开源字体中取出常用字，改名后存成 woff2。

只有更换字体或字符范围时才需要运行，平时用不到。需要 fonttools 和 brotli：

    python scripts/make_fonts.py --sans NotoSansSC.ttf --inter Inter.ttf --cm NewCM10-Book.otf --cm-italic NewCM10-BookItalic.otf --cm-math NewCMMath-Book.otf

来源和许可证见 prooftex/web/vendor/fonts/VENDOR.md。
"""
import argparse
import hashlib
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

OUT = Path(__file__).resolve().parent.parent / "prooftex/web/vendor/fonts"


def gb2312() -> set[int]:
    """GB 2312 的全部字符：6763 个汉字和中文标点。"""
    got = set()
    for hi in range(0xA1, 0xF8):
        for lo in range(0xA1, 0xFF):
            try:
                got.add(ord(bytes((hi, lo)).decode("gb2312")))
            except UnicodeDecodeError:
                pass
    return got


# 人名和论文里常见、GB 2312 没有收的字；其余的由系统字体补上
EXTRA = "囧镕瞭堃喆犇碁祇玥珺晞翀彧昇琤珮頔晟璟睿旻昀昱晔烨煜炜煊琦琪琨璇璐玮珂瑾瑜瑞璋骞骁翊翎羿羽轩辕逸逍遥遒邈鑫鋆锴锟镔闫阎霁霏霖霄飏馥骅骐骕骥鹏鹍麒麟黛龢"
CJK = gb2312() | set(map(ord, EXTRA)) | set(range(0x3000, 0x3030)) | set(range(0xFF00, 0xFF60)) | set(map(ord, "—…“”‘’·"))
LATIN = set(range(0x20, 0x7F)) | set(range(0xA0, 0x180)) | {0x2C6, 0x2C7, 0x2D8, 0x2D9, 0x2DA, 0x2DB, 0x2DC, 0x2DD}
PUNCT = set(range(0x2010, 0x2028)) | {0x2030, 0x2032, 0x2033, 0x2039, 0x203A, 0x2044, 0x20AC, 0x2116, 0x2122, 0x2190, 0x2191, 0x2192, 0x2193}
ACCENT = set(range(0x300, 0x305)) | {0x306, 0x307, 0x308, 0x30A, 0x30B, 0x30C, 0x327, 0x338, 0x20D7}  # 叠在字母上的横线、尖角、点等，公式里的 c̄、x̂ 要用
GREEK = set(range(0x391, 0x3CA)) | {0x3D1, 0x3D5, 0x3D6, 0x3F1, 0x3F5}
MATH = {0x2102, 0x210B, 0x2110, 0x2112, 0x2115, 0x211D, 0x2124} | set(range(0x2200, 0x2270)) | {0x2282, 0x2283, 0x2286, 0x2287, 0x2295, 0x2297, 0x22A2, 0x22A4, 0x22A5, 0x22C5, 0x2308, 0x2309, 0x230A, 0x230B, 0x27E8, 0x27E9, 0x25A1, 0x25CB, 0x25CF, 0x2713}
# 正文字体里没有的数学符号，从同一套字体的数学版里取
SIGNS = (MATH | set(map(ord, "ϑ⇐⇒⇔↦↔⋯⋮⋱ℓℏℚℙ𝔼𝟙⊙⊂⊆⊄⋆⋂⋃⟂≔‖"))) - {0x2212, 0x221E, 0x22C5, 0x25CB, 0x25CF, 0x25A1, 0x2713}


WEIGHTS = (300, 700)  # 可变字体留下的字重范围：正文、强调和标题用同一个文件


def make(src: str, name: str, chars: set[int], out: str, axes: dict | None = None, features=("ccmp", "kern", "liga", "mark", "mkmk", "onum", "lnum", "tnum", "pnum", "smcp")) -> None:
    font = TTFont(src, recalcTimestamp=False)  # 同样的来源每次得到同样的文件
    opt = subset.Options()
    opt.layout_features = list(features)
    opt.name_IDs = [0, 13, 14]  # 版权和许可证留着，名字换成自己的
    opt.notdef_outline = True
    opt.hinting = True
    opt.drop_tables += ["FFTM", "PfEd", "MATH", "BASE", "vhea", "vmtx", "VORG"]
    s = subset.Subsetter(opt)
    s.populate(unicodes=chars)
    s.subset(font)
    if axes:
        font = instancer.instantiateVariableFont(font, axes)
    for i, v in ((1, name), (2, "Regular"), (3, f"{name} (subset)"), (4, name), (6, name.replace(" ", ""))):
        font["name"].setName(v, i, 3, 1, 0x409)
    font.flavor = "woff2"
    OUT.mkdir(parents=True, exist_ok=True)
    f = OUT / out
    font.save(f)
    print(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  {out}  {f.stat().st_size // 1024} KB  {len(font.getBestCmap())} 个字符", flush=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for x in ("sans", "inter", "cm", "cm-italic", "cm-math"):
        ap.add_argument(f"--{x}")
    ap.add_argument("--out", type=Path)
    a = ap.parse_args()
    OUT = a.out or OUT
    if a.cm:
        make(a.cm, "ProofTeX CM", LATIN | PUNCT | GREEK | MATH | ACCENT, "cm.woff2")
    if a.cm_italic:
        make(a.cm_italic, "ProofTeX CM Italic", LATIN | PUNCT | GREEK | ACCENT, "cm-italic.woff2")
    if a.cm_math:
        make(a.cm_math, "ProofTeX CM Math", SIGNS, "cm-math.woff2", features=())
    if a.sans:
        make(a.sans, "ProofTeX Sans", CJK, "sans.woff2", {"wght": WEIGHTS})
    if a.inter:
        make(a.inter, "ProofTeX Latin", LATIN | PUNCT | GREEK, "latin.woff2", {"opsz": 14, "wght": WEIGHTS}, ("ccmp", "kern", "mark", "mkmk", "tnum", "calt", "case"))
