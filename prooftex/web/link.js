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
