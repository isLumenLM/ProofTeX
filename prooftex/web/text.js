// 纯函数：查找用的文本处理。不依赖 DOM，可在 Node 中测试。

/** 去掉空白并转小写，跨行、跨片段都能匹配；map[i] 为第 i 个字符的来源。
 *  loose：连字符也去掉——重新排版后，单词在行末断开的地方会变。 */
export function squash(parts, loose = false) {
  const skip = loose ? /[\s\u00ad\u2010-]/ : /\s/;
  let text = "";
  const map = [];
  parts.forEach((s, p) => {
    for (let i = 0; i < s.length; i++) {
      if (skip.test(s[i])) continue;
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
  const want = squash([part], true).text, a = squash(there, true), b = squash(own, true);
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
  const ends = !whole.length && !byEnds(a.text, want) && byEnds(b.text, want);
  if (ends) return span(ends[0], ends[1] - ends[0]);
  for (let n = want.length - 1; n > 0; n--) { // n：留在批注所在页上的字数
    const [here, rest] = dir > 0 ? [want.slice(0, n), want.slice(n)] : [want.slice(-n), want.slice(0, -n)];
    if (!a.text.includes(here)) continue;
    if (!allMatches(a.text, here).some((k) => edge(a.map, dir > 0 ? k + n : k))) continue;
    const at = allMatches(b.text, rest).filter((k) => edge(b.map, dir > 0 ? k : k + rest.length));
    if (at.length) return span(dir > 0 ? at[0] : at.at(-1), rest.length);
  }
  return [];
}

/**
 * 修订稿里，原句中间夹着被删去的字。跳过夹着的部分去找，返回整句的 [开头, 结尾之后]；找不到、对得太碎时为 null。
 * text、want 都已去掉空白；most 为一处最多夹多少字。
 */
export function withGaps(text, want, most = 500) {
  for (const seed of [6, 2]) {
    const found = [];
    for (const from of want.length > seed ? allMatches(text, want.slice(0, seed)) : []) {
      let i = seed, j = from + seed, skipped = 0, gaps = 0;
      while (i < want.length) {
        if (text[j] === want[i]) { i++; j++; continue; }
        const k = text.indexOf(want.slice(i, i + 6), j + 1);
        if (k < 0 || k - j > most) break;
        skipped += k - j;
        gaps++;
        j = k;
      }
      if (i === want.length && want.length / (gaps + 1) >= 4) found.push({ from, to: j, skipped });
    }
    found.sort((a, b) => a.skipped - b.skipped);
    if (found.length) return found[1]?.skipped === found[0].skipped ? null : [found[0].from, found[0].to];
  }
  return null;
}

/**
 * 公式里的上下标、根号，从 PDF 取出来的先后每次排版可能不同，整句逐字对不上：认开头和结尾，中间用的字也要基本一样。
 * text、want 都已去掉空白；返回 [开头, 结尾之后]，找不到、分不出是哪一处时为 null。
 */
export function byEnds(text, want) {
  if (want.length < 24) return null;
  const bag = (s) => { const m = new Map(); for (const c of s) m.set(c, (m.get(c) || 0) + 1); return m; };
  const need = bag(want), off = (s) => { const h = bag(s); let d = 0; for (const c of new Set([...h.keys(), ...need.keys()])) d += Math.abs((h.get(c) || 0) - (need.get(c) || 0)); return d; };
  const pick = (cut) => { for (let n = Math.min(20, want.length >> 1); n >= 8; n -= 4) { const k = allMatches(text, cut(n)); if (k.length) return k.map((x) => [x, n]); } return []; };
  const found = [];
  const tails = pick((n) => want.slice(-n));
  for (const [a] of pick((n) => want.slice(0, n))) {
    for (const [b, n] of tails) {
      const long = b + n - a;
      if (long > want.length * 0.85 && long < want.length * 1.15) found.push([a, b + n, off(text.slice(a, b + n))]);
    }
  }
  found.sort((x, y) => x[2] - y[2]);
  return !found.length || found[0][2] > want.length * 0.12 || found[1]?.[2] === found[0][2] ? null : found[0].slice(0, 2);
}

const LATIN = /[a-z0-9]/, UPPER = /\p{Lu}/u;
/**
 * 全文查找用的文字：不计空白、连字符、重音和直弯引号的分别，合字和数学字体当普通字母。parts 各段文字，ends[p] 为真时这一段后面换行。
 * map[k] 为第 k 个字的来源 [段, 起, 止]；apart[k] 为真时，它和前一个字分属两个词。
 */
export function searchable(parts, ends = []) {
  let text = "", gap = "", last = "";
  const map = [], apart = [], first = [], dash = []; // first[k]：第 k 个字是一行的开头；dash[k]：它前面是连字符
  let fresh = true;
  parts.forEach((s, p) => {
    let i = 0;
    for (const c of s) {
      const from = i;
      i += c.length;
      if (/\s/.test(c)) { gap ||= " "; continue; }
      if (/[\u00ad\u2010-\u2015\u2212-]/.test(c)) { gap = "-"; continue; }
      const plain = c.normalize("NFKD").toLowerCase().replace(/[\p{M}\s¯ˉˆ¨˙ˇ˘˝´`˜˚~¸]/gu, "").replace(/[‘’‚′]/g, "'").replace(/[“”„″]/g, '"');
      for (const x of plain) {
        apart[map.length] = gap === " " && LATIN.test(x) && LATIN.test(text.at(-1) || "") && !(UPPER.test(c) && UPPER.test(last)); // 小型大写的首字母后面常多出一个空格
        text += x;
        first[map.length] = fresh;
        dash[map.length] = gap === "-";
        fresh = false;
        for (let n = 0; n < x.length; n++) map.push([p, from, i]);
        gap = "";
      }
      if (plain) last = c;
    }
    if (ends[p]) { gap ||= " "; fresh = true; }
  });
  dash[map.length] = gap === "-";
  return { text, map, apart, first, dash };
}

/** 要找的字：joint[i] 为真时，第 i 个字前面本来就有空格或连字符。 */
function sought(value) {
  const { text: want, map } = searchable([value]), joint = map.map((m, i) => i > 0 && m[1] > map[i - 1][2]);
  /** 页上从 k 起的 n 个字，和要找的从 i 起的 n 个字，词是不是断在一样的地方。 */
  const fits = ({ apart }, i, k, n) => { for (let d = 0; d < n; d++) if (apart[k + d] && i + d && !joint[i + d]) return false; return true; };
  return { want, joint, fits };
}

/**
 * 跨页的一句：前半在这一页某行的末尾，后半在下一页某行的开头。中间隔着页码、脚注和页眉，所以认行，不要求紧挨着。
 * 返回 [这一页上的 [起, 止], 下一页上的 [起, 止]]，没有时为 null。
 */
export function acrossPages(page, next, value) {
  const { want, joint, fits } = sought(value), long = page.text.length;
  for (let n = want.length > 7 ? want.length - 2 : 0; n > 1; n--) {
    const ends = (k) => (k + n === long || page.first[k + n]) && long - k - n < 2500 && (joint[n] || page.dash[k + n] || !LATIN.test(want[n])) && fits(page, 0, k, n);
    const a = allMatches(page.text, want.slice(0, n)).findLast(ends);
    if (a === undefined) continue;
    const b = allMatches(next.text, want.slice(n)).find((k) => next.first[k] && k < 400 && fits(next, n + 1, k + 1, want.length - n - 1));
    if (b !== undefined) return [[a, a + n], [b, b + want.length - n]];
  }
  return null;
}

/**
 * value 在一页文字里的每一处，每处为几段 [起, 止]。page 见 searchable。
 * 词中间不跨空格：找 the，不会标出 with errors 里的 th e。修订稿里删去的字和新加的字挨着排，整句找不到时跳过夹在中间的那些；
 * edits 为这一页上的改动 [{ parts: 删去或新加的各段, sides: [改前, 改后] }]。
 */
export function places(page, value, edits = []) {
  const { text } = page, { want, joint, fits } = sought(value);
  if (!want) return [];
  const out = [];
  for (let k = text.indexOf(want); k >= 0; k = text.indexOf(want, k + 1)) {
    if (k >= (out.at(-1)?.[0][1] ?? 0) && fits(page, 0, k, want.length)) out.push([[k, k + want.length]]);
  }
  if (want.length < 8 || !edits.length) return out;
  const pure = edits.map((e) => ({ parts: new Set(e.parts.map((x) => searchable([x]).text)), sides: e.sides.map((x) => searchable([x])) }));
  const edge = (t, k) => t.apart[k] || !LATIN.test(t.text[k] || "") || !LATIN.test(t.text[k - 1] || "");
  const within = (t, s) => allMatches(t.text, s).some((k) => edge(t, k) && edge(t, k + s.length));
  const known = new Map();
  const passed = (s) => { // 夹着的正好是删去或新加的字：改前改后只有一边有
    if (!known.has(s)) known.set(s, pure.some((e) => e.parts.has(s) || (s.length > 3 && within(e.sides[0], s) !== within(e.sides[1], s))));
    return known.get(s);
  };
  const walk = (i, k, gaps) => {
    let n = 0;
    while (i + n < want.length && text[k + n] === want[i + n]) n++;
    if (i + n === want.length) return fits(page, i, k, n) ? [[k, k + n]] : null;
    if (gaps > 5) return null;
    const cuts = Array.from({ length: n }, (_, d) => n - d); // 在哪个字之后断开：先试两个词之间
    for (const m of [...cuts.filter((d) => joint[i + d]), ...cuts.filter((d) => !joint[i + d])]) {
      for (let e = k + m + 1; e < Math.min(text.length, k + m + 600); e++) {
        if (text[e] !== want[i + m] || !passed(text.slice(k + m, e))) continue;
        const rest = fits(page, i, k, m) && walk(i + m, e, gaps + 1);
        if (rest) return [[k, k + m], ...rest];
      }
    }
    return null;
  };
  const split = [], wide = (s) => s.at(-1)[1] - s[0][0];
  for (const k of allMatches(text, want[0])) {
    const spans = edge(page, k) && walk(0, k, 0);
    if (!(spans?.length > 1)) continue;
    if (split.length && split.at(-1).at(-1)[1] > k) { if (wide(spans) < wide(split.at(-1))) split[split.length - 1] = spans; } // 开头的词改前改后都有：取挨得近的那个
    else split.push(spans);
  }
  out.push(...split);
  return out.sort((a, b) => a[0][0] - b[0][0]);
}

const MARKS = { "¯": "\u0304", "ˉ": "\u0304", "ˆ": "\u0302", "˜": "\u0303", "˙": "\u0307", "¨": "\u0308", "´": "\u0301", "`": "\u0300", "ˇ": "\u030c", "˘": "\u0306", "˚": "\u030a", "˝": "\u030b", "\u20d7": "\u20d7" };
const LOOSE = /([¯ˉˆ¨˙ˇ˘˝\u20d7]|(?<!\/)˜) ?(\p{L})|(´)([aceilnoruyzıACEILNORSUYZ]|s(?=\p{L}))|(?<=\p{L})(`)([aeiouıAEIOU])|(˚)([AaUu])/gu;
/** 公式和老字体里的重音是另画上去的，从 PDF 取出来时跑到了字母前面（¯c、Andr´e）：放回字母头上。只用来显示，不用来查找。 */
export function tidy(text) {
  return text.replace(LOOSE, (all, ...g) => {
    const [mark, letter] = g.slice(0, 8).filter(Boolean);
    return ({ ı: "i", ȷ: "j" }[letter] || letter).concat(MARKS[mark]).normalize("NFC");
  }).replace(/([cCsS]) ?¸/g, (all, letter) => `${letter}\u0327`.normalize("NFC"));
}

export function allMatches(text, want) {
  const out = [];
  if (want) for (let k = text.indexOf(want); k >= 0; k = text.indexOf(want, k + want.length)) out.push(k);
  return out;
}
