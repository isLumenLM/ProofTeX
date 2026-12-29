// 透明的文字层压在画好的论文上，选字、标记都靠它。pdf.js 用替代字体排这一层，再把整行拉到一样宽；
// 而 LaTeX 把一行撑满时只拉开空格，字越往中间错得越多。这里换成论文自己的字体，多出来的宽度只分给空格。

/** 一段文字里每个空格该多宽。bare：不算空格时的宽度，wide：实际的宽度，都以字号为 1；算出来不像空格时为 null，照原样。 */
export function spaceOf(text, bare, wide) {
  const n = text.split(" ").length - 1;
  if (!n) return Math.abs(bare / wide - 1) < 0.08 ? 0 : null;
  const each = (wide - bare) / n;
  return each > 0.12 && each < 1.3 ? each : null;
}

const pen = globalThis.document?.createElement("canvas").getContext("2d");
const width = (family, s) => { pen.font = `100px "${family}"`; return pen.measureText(s).width / 100; };

export function fitText(divs, items) {
  const loaded = new Set([...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replaceAll('"', "")));
  const jobs = [];
  divs.forEach((div, i) => {
    const it = items[i], size = it && Math.hypot(it.transform[2], it.transform[3]);
    if (!size || it.str.length < 2 || !it.str.trim() || it.transform[1] || it.str !== div.textContent || !loaded.has(it.fontName)) return; // 竖排、斜排的不动
    const bare = width(it.fontName, it.str.replaceAll(" ", "")), wide = it.width / size, each = spaceOf(it.str, bare, wide);
    if (each !== null) jobs.push([div, it.fontName, each ? 1 : wide / bare, each && each - width(it.fontName, " ")]);
  });
  for (const [div, family, scale, more] of jobs) {
    div.style.fontFamily = `"${family}"`;
    div.style.setProperty("--scale-x", scale.toFixed(4));
    if (more) div.style.wordSpacing = `${more.toFixed(4)}em`;
  }
}
