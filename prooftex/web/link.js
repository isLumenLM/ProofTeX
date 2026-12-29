// 修改和批注的对应关系：哪处修改是按哪条批注改的。纯函数，不接触页面。

const flat = (s) => (s || "").replace(/\s+/g, " ").trim();
const cross = (a, b) => a && b && a[0] <= Math.max(...b) && Math.max(...a) >= b[0];

/** 两个版本之间的提交说明里写明处理了的批注编号（“C001: 怎么改的”）。 */
export function handledIds(commits) {
  const out = new Set();
  for (const c of commits) for (const m of (c.body || "").matchAll(/^\s*(C\d{3,})\s*[:：]/gm)) out.add(m[1]);
  return out;
}

/**
 * 一条已处理的批注对应哪几处修改。
 * 先按行找；原文被改掉的批注保留的是改动前的行号，所以和修改前的行号比。
 * 一行里有好几处修改时（不少人一段只写一行），只取改到了所选文字的那几处。
 */
export function changesFor(comment, hunks) {
  const a = comment.anchor;
  if (!a?.line_start) return [];
  const lines = [a.line_start, a.line_end || a.line_start];
  const near = hunks.filter((h) => h.file === a.file && cross(lines, a.locate_status === "ok" ? h.new_lines : h.old_lines));
  if (near.length < 2) return near;
  const quote = flat(a.selected_text || a.source_text);
  if (!quote) return near;
  const hit = near.filter((h) => {
    const gone = flat(h.restore);
    return gone ? quote.includes(gone) || gone.includes(quote) : flat(h.old_text).includes(quote);
  });
  return hit.length ? hit : near;
}

/** 真正变了的那几个字，和它前后带着的原文。前后文不越过相邻的改动，所以旁边那处一撤回，它就会变长。 */
function core(h) {
  if (!h.span || h.new_char == null) return null;
  const a = h.span[0] - h.new_char, z = a + h.span[1] - h.span[0];
  return { before: h.new_text.slice(0, a), now: h.new_text.slice(a, z), after: h.new_text.slice(z) };
}
/** 是不是同一处同样的改动：改前改后都一样，前后文只有长短不同。 */
export function sameChange(a, b) {
  if (a.file !== b.file) return false;
  if ((a.old_text || "") === (b.old_text || "") && (a.new_text || "") === (b.new_text || "")) return true;
  const x = core(a), y = core(b);
  return !!x && !!y && a.restore === b.restore && x.now === y.now
    && (x.before.endsWith(y.before) || y.before.endsWith(x.before)) && (x.after.startsWith(y.after) || y.after.startsWith(x.after));
}

/** 重新对比后，每处修改对应新列表里的哪一处：Map(旧 → 新)，已经没有的不在里面。
 *  编号每次都重排，只能按内容认；内容相同的几处按先后对上，少了的先当作 gone 的那几处。
 *  改前的文字没变、只是又改写了一遍的，也算同一处。 */
export function sameHunks(old, now, gone = () => false) {
  const out = new Map(), taken = new Set(), pair = (key) => {
    const groups = new Map();
    for (const [i, list] of [old.filter((h) => !out.has(h)), now.filter((h) => !taken.has(h))].entries()) {
      for (const h of list) {
        const k = key(h);
        if (k === null) continue;
        if (!groups.has(k)) groups.set(k, [[], []]);
        groups.get(k)[i].push(h);
      }
    }
    return groups;
  };
  for (let [was, is] of pair((h) => `${h.file}\0${h.old_text || ""}\0${h.new_text || ""}`).values()) {
    for (const h of was.filter(gone)) if (was.length > is.length) was = was.filter((x) => x !== h);
    was.slice(0, is.length).forEach((h, i) => { out.set(h, is[i]); taken.add(is[i]); });
  }
  let from = 0;
  for (const h of old) { // 前后文变了长短的：按先后找
    if (out.has(h)) { from = now.indexOf(out.get(h)) + 1; continue; }
    const i = gone(h) ? -1 : now.findIndex((x, k) => k >= from && !taken.has(x) && sameChange(h, x));
    if (i < 0) continue;
    out.set(h, now[i]);
    taken.add(now[i]);
    from = i + 1;
  }
  for (const [was, is] of pair((h) => (h.old_text?.trim() ? `${h.file}\0${h.old_text}` : null)).values()) {
    if (was.length === 1 && is.length === 1 && !gone(was[0])) out.set(was[0], is[0]);
  }
  return out;
}
