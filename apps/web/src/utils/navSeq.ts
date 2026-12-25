/**
 * 详情页「上一条/下一条」的翻页序列。
 *
 * 只存 id 数组(顺序=进入详情时的列表顺序),不存条目数据——
 * 详情页按 id 现查接口,库再大内存里也只有当前一条。
 * 序列在跳详情前由列表页写入 sessionStorage;直接开 URL 进入时
 * 详情页拉默认列表第一页自行定位,拉不到就不显示翻页。
 */

const DETAIL_NAV_KEY = 'prompt-forge:detail-nav';

function parse(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as { ids?: unknown };
    if (!Array.isArray(s.ids) || s.ids.some((x) => typeof x !== 'string')) {
      return null;
    }
    return s.ids as string[];
  } catch {
    return null;
  }
}

export function saveDetailNav(ids: string[]): void {
  try {
    sessionStorage.setItem(DETAIL_NAV_KEY, JSON.stringify({ ids }));
  } catch {
    // best-effort:超出配额时详情页退化为无翻页,不影响其他功能
  }
}

export function loadDetailNav(): string[] | null {
  try {
    return parse(sessionStorage.getItem(DETAIL_NAV_KEY));
  } catch {
    return null;
  }
}

/** 删除条目后从序列里移除该 id,返回剩余序列(null=本就没有序列)。 */
export function removeFromDetailNav(id: string): string[] | null {
  const ids = loadDetailNav();
  if (ids === null) return null;
  const next = ids.filter((x) => x !== id);
  saveDetailNav(next);
  return next;
}
