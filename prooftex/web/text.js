// 纯函数：查找用的文本处理。不依赖 DOM，可在 Node 中测试。

/** 去掉空白并转小写，跨行、跨片段都能匹配；map[i] 为第 i 个字符的来源。 */
export function squash(parts) {
  let text = "";
  const map = [];
  parts.forEach((s, p) => {
    for (let i = 0; i < s.length; i++) {
      if (/\s/.test(s[i])) continue;
      const c = s[i].toLowerCase();
      text += c.length === 1 ? c : s[i];
      map.push([p, i]);
    }
  });
  return { text, map };
}

/**
 * 一句话跨页时，落在相邻那页上的部分。part 为原文，there 为批注所在页各行的文字，own 为相邻页各行的文字，
 * dir 为 1 时相邻页在后面，-1 时在前面。返回 [{ line, from, to }]，对不上时为空。
 * 断开处必须正好在一页的行末和另一页的行首，免得把别处相同的字标出来。
 */
export function restOnPage(part, there, own, dir) {
  const want = squash([part]).text, a = squash(there), b = squash(own);
  if (want.length < 2 || a.text.includes(want)) return [];
  const span = (k, n) => { // 相邻页上第 k 个字符起的 n 个字符，按行分开
    const out = [];
    for (const [line, i] of b.map.slice(k, k + n)) {
      const l = out.at(-1);
      if (l?.line === line) l.to = i + 1;
      else out.push({ line, from: i, to: i + 1 });
    }
    return out;
  };
  const edge = (m, k) => k <= 0 || k >= m.length || m[k - 1][0] !== m[k][0]; // k 处是不是换行的地方
  const whole = allMatches(b.text, want);
  if (whole.length === 1 && want.length >= 8) return span(whole[0], want.length); // 这一段整个在相邻页上
  for (let n = want.length - 1; n > 0; n--) { // n：留在批注所在页上的字数
    const [here, rest] = dir > 0 ? [want.slice(0, n), want.slice(n)] : [want.slice(-n), want.slice(0, -n)];
    if (!a.text.includes(here)) continue;
    if (!allMatches(a.text, here).some((k) => edge(a.map, dir > 0 ? k + n : k))) continue;
    const at = allMatches(b.text, rest).filter((k) => edge(b.map, dir > 0 ? k : k + rest.length));
    if (at.length) return span(dir > 0 ? at[0] : at.at(-1), rest.length);
  }
  return [];
}

export function allMatches(text, want) {
  const out = [];
  if (want) for (let k = text.indexOf(want); k >= 0; k = text.indexOf(want, k + want.length)) out.push(k);
  return out;
}
