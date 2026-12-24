import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { api } from '../api/client';
import { Asset, Prompt } from '@prompt-forge/shared';
import { Link, useNavigate } from 'react-router-dom';
import styles from './ListPage.module.css';

const LIST_STATE_KEY = 'prompt-forge:list-state';
const PAGE_SIZE = 50;
// 恢复滚动位置时最多重试的帧数:首次渲染后列表可能还在布局(缩略图/字体),
// 单次 scrollTo 可能被当时更矮的文档高度截断。
const SCROLL_RESTORE_MAX_FRAMES = 30;

interface SavedListState {
  q: string;
  category: string;
  favorite: boolean;
  prompts: Prompt[];
  assetMap: Record<string, Asset[]>;
  hasMore: boolean;
  scrollY: number;
}

function loadSavedState(): SavedListState | null {
  try {
    const raw = sessionStorage.getItem(LIST_STATE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as SavedListState;
    if (!Array.isArray(s.prompts)) return null;
    return s;
  } catch {
    return null;
  }
}

export default function ListPage() {
  const saved = useRef<SavedListState | null>(loadSavedState()).current;
  const [prompts, setPrompts] = useState<Prompt[]>(saved?.prompts ?? []);
  const [assetMap, setAssetMap] = useState<Record<string, Asset[]>>(
    saved?.assetMap ?? {},
  );
  const [categories, setCategories] = useState<string[]>([]);
  const [q, setQ] = useState(saved?.q ?? '');
  const [category, setCategory] = useState(saved?.category ?? '');
  const [favorite, setFavorite] = useState(saved?.favorite ?? false);
  const [loading, setLoading] = useState(!saved);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [hasMore, setHasMore] = useState(saved?.hasMore ?? false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const navigate = useNavigate();

  // 已加载条数:静默刷新时按当前数量取回。如果只请求第一页,从详情返回后
  // 列表会被截断、文档变矮,浏览器就会把滚动位置夹到顶部。
  const loadedCount = useRef(saved?.prompts.length ?? 0);
  const restoredScrollY = useRef(saved?.scrollY ?? 0);
  // 滚动过程中持续记录。导航离开时 DOM 已经换成详情页,直接读 window.scrollY
  // 会被浏览器按更矮的新文档夹成 0,而夹紧后的 scroll 事件是在保存之后才派发。
  const scrollYRef = useRef(saved?.scrollY ?? 0);
  const scrollRestoreScheduled = useRef(false);
  const lastFiltersKey = useRef<string | null>(null);
  // 只让最新一次加载写状态:搜索每键一次、筛选又会重载,慢响应不能覆盖新结果。
  const loadSeqRef = useRef(0);
  const filtersKeyRef = useRef('');
  const filtersKey = `${q}\u0000${category}\u0000${favorite}`;
  filtersKeyRef.current = filtersKey;
  // 卸载时保存的是"最新"状态,而不是某个 effect 创建时的旧闭包。
  const stateRef = useRef<Omit<SavedListState, 'scrollY'>>({
    q,
    category,
    favorite,
    prompts,
    assetMap,
    hasMore,
  });
  stateRef.current = { q, category, favorite, prompts, assetMap, hasMore };

  const restoreScroll = useCallback(() => {
    if (scrollRestoreScheduled.current) return;
    const target = restoredScrollY.current;
    if (target <= 0) return;
    scrollRestoreScheduled.current = true;
    let frames = 0;
    const step = () => {
      window.scrollTo(0, target);
      if (Math.abs(window.scrollY - target) <= 2) {
        // 恢复完成即失效:后续静默刷新的兜底不再把滚动拉回这个旧位置。
        restoredScrollY.current = 0;
        return;
      }
      // 目标超过当前文档高度时浏览器会夹住;重试几帧等列表布局完成。
      if (++frames >= SCROLL_RESTORE_MAX_FRAMES) return;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }, []);

  const load = useCallback(async (quiet = false) => {
    const seq = ++loadSeqRef.current;
    if (!quiet) setLoading(true);
    setError('');
    const limit = quiet ? Math.max(PAGE_SIZE, loadedCount.current) : PAGE_SIZE;
    try {
      const [list, cats] = await Promise.all([
        api.listPrompts({
          q: q || undefined,
          category: category || undefined,
          favorite: favorite || undefined,
          limit,
        }),
        api.getCategories(),
      ]);
      if (seq !== loadSeqRef.current) return;
      loadedCount.current = list.length;
      setPrompts(list);
      setCategories(cats);
      setHasMore(list.length >= limit);
      if (list.length > 0) {
        try {
          const assets = await api.listAssetsByPrompts(list.map((p) => p.id));
          if (seq !== loadSeqRef.current) return;
          setAssetMap(assets);
        } catch {
          if (seq === loadSeqRef.current) setAssetMap({});
        }
      } else {
        setAssetMap({});
      }
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      setError(e instanceof Error ? e.message : '加载提示词失败');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
      // 静默刷新结束后再兜底恢复一次:首次挂载的 rAF 可能早于本次渲染。
      if (quiet) restoreScroll();
    }
  }, [q, category, favorite, restoreScroll]);

  const loadMore = useCallback(async () => {
    if (loadingMore) return;
    const key = filtersKeyRef.current;
    setLoadingMore(true);
    setError('');
    try {
      const list = await api.listPrompts({
        q: q || undefined,
        category: category || undefined,
        favorite: favorite || undefined,
        limit: PAGE_SIZE,
        offset: prompts.length,
      });
      if (filtersKeyRef.current !== key) return;
      setPrompts((prev) => {
        const next = [...prev, ...list];
        loadedCount.current = next.length;
        return next;
      });
      setHasMore(list.length >= PAGE_SIZE);
      if (list.length > 0) {
        try {
          const more = await api.listAssetsByPrompts(list.map((p) => p.id));
          if (filtersKeyRef.current !== key) return;
          setAssetMap((prev) => ({ ...prev, ...more }));
        } catch {
          // asset thumbs are best-effort
        }
      }
    } catch (e) {
      if (filtersKeyRef.current !== key) return;
      setError(e instanceof Error ? e.message : '加载更多失败');
    } finally {
      setLoadingMore(false);
    }
  }, [q, category, favorite, prompts.length, loadingMore]);

  useEffect(() => {
    // 同一组筛选条件只加载一次:StrictMode 会在挂载后重跑 effect,第二次若
    // 走非 quiet 加载,loading 骨架会盖住刚恢复的列表并破坏滚动位置。
    if (lastFiltersKey.current === filtersKey) return;
    const firstRun = lastFiltersKey.current === null;
    lastFiltersKey.current = filtersKey;
    if (firstRun) {
      load(!!saved);
      return;
    }
    // 输入框每键触发一次;等用户停手再请求,避免请求风暴和乱序覆盖。
    const timer = window.setTimeout(() => load(false), 250);
    return () => window.clearTimeout(timer);
  }, [load, filtersKey, saved]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore || loading || loadingMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMore();
      },
      { rootMargin: '200px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, loading, loadingMore, loadMore]);

  // 用缓存数据渲染后立即恢复一次;load(true) 结束时还会兜底一次。
  useLayoutEffect(() => {
    restoreScroll();
  }, [restoreScroll]);

  useEffect(() => {
    const onScroll = () => {
      scrollYRef.current = window.scrollY;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const saveState = useCallback(() => {
    const write = (state: SavedListState) => {
      sessionStorage.setItem(LIST_STATE_KEY, JSON.stringify(state));
    };
    const state = stateRef.current;
    const scrollY = scrollYRef.current;
    try {
      write({ ...state, scrollY });
      return;
    } catch {
      // 5MB quota: drop thumbnails and keep only the first page, which still
      // restores the top of the list instead of losing all navigation state.
    }
    try {
      write({
        ...state,
        prompts: state.prompts.slice(0, PAGE_SIZE),
        assetMap: {},
        scrollY,
      });
    } catch {
      // still too large -> state preservation is best-effort
    }
  }, []);

  // layout cleanup 在提交阶段同步执行,保证先于夹紧后的 scroll 事件写入。
  useLayoutEffect(() => {
    return () => saveState();
  }, [saveState]);

  useEffect(() => {
    // 刷新/关闭标签页不会走组件卸载。
    window.addEventListener('pagehide', saveState);
    return () => window.removeEventListener('pagehide', saveState);
  }, [saveState]);

  useEffect(() => {
    if (saved) {
      api
        .getCategories()
        .then(setCategories)
        .catch(() => {
          // categories are best-effort when restoring state
        });
    }
  }, [saved]);

  useEffect(() => {
    setSelected(new Set());
  }, [q, category, favorite]);

  useEffect(() => {
    if (!previewUrl) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewUrl(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewUrl]);

  // 删除后不走整页重载:load() 会把已加载的几百条截回第一页,
  // 文档骤矮,浏览器把滚动位置夹回固定处,表现为每删一条跳一次。
  // 从已加载列表移除即可:滚动不动,后续条目上移;删得多时
  // sentinel 仍在视口内会自动补页,offset 基于剩余条数,与服务器一致。
  function removePromptsLocally(ids: string[]) {
    const idSet = new Set(ids);
    const remaining = prompts.filter((p) => !idSet.has(p.id));
    setPrompts(remaining);
    setAssetMap((prev) => {
      const next = { ...prev };
      for (const id of idSet) delete next[id];
      return next;
    });
    loadedCount.current = remaining.length;
  }

  async function handleDelete(id: string) {
    if (!confirm('删除这条提示词？')) return;
    try {
      await api.deletePrompt(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败');
      return;
    }
    removePromptsLocally([id]);
  }

  function toggleSelect(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function exitSelectMode() {
    setSelectMode(false);
    setSelected(new Set());
  }

  async function handleBatchDelete() {
    if (selected.size === 0 || batchDeleting) return;
    if (!confirm(`删除选中的 ${selected.size} 条提示词?`)) return;
    setBatchDeleting(true);
    setError('');
    const ids = [...selected];
    const results = await Promise.allSettled(
      ids.map((id) => api.deletePrompt(id)),
    );
    const failed = results.filter((r) => r.status === 'rejected').length;
    setBatchDeleting(false);
    if (failed > 0) {
      setError(`${ids.length - failed} 条已删除,${failed} 条删除失败`);
    }
    removePromptsLocally(
      ids.filter((_, i) => results[i].status === 'fulfilled'),
    );
    exitSelectMode();
  }

  async function handleExport() {
    const blob = await api.exportZip();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'prompt-forge-export.zip';
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleImport(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const result = await api.importFile(file);
      const parts = [`已导入 ${result.imported} 条提示词`];
      if ('assets' in result) parts.push(`${result.assets} 个附件`);
      alert(parts.join(', '));
    } catch (err) {
      alert(err instanceof Error ? err.message : '导入失败');
    }
    e.target.value = '';
    load();
  }

  return (
    <div className={styles.page}>
      <div className={styles.toolbar}>
        <input
          className={styles.search}
          type="search"
          aria-label="搜索提示词"
          placeholder="搜索提示词…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select value={category} onChange={(e) => setCategory(e.target.value)}>
          <option value="">全部分类</option>
          {categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={favorite}
            onChange={(e) => setFavorite(e.target.checked)}
          />
          只看收藏
        </label>
        <div className={styles.spacer} />
        {selectMode ? (
          <>
            <span className={styles.selCount}>已选 {selected.size} 条</span>
            <button
              className={styles.batchDeleteBtn}
              onClick={handleBatchDelete}
              disabled={selected.size === 0 || batchDeleting}
            >
              {batchDeleting ? '删除中…' : '删除所选'}
            </button>
            <button className={styles.exitBatchBtn} onClick={exitSelectMode}>
              退出批量
            </button>
          </>
        ) : (
          <button
            className={styles.batchBtn}
            onClick={() => setSelectMode(true)}
          >
            批量删除
          </button>
        )}
        <label className={styles.importBtn}>
          导入
          <input
            type="file"
            accept=".json,.zip,application/json,application/zip"
            hidden
            onChange={handleImport}
          />
        </label>
        <button className={styles.exportBtn} onClick={handleExport}>
          导出
        </button>
      </div>

      {error && <div className={styles.error}>{error}</div>}
      {loading && (
        <ul className={styles.list} aria-hidden="true">
          {Array.from({ length: 8 }).map((_, i) => (
            <li key={i} className={styles.skeletonCard}>
              <div className={styles.skeletonThumb} />
              <div className={styles.skeletonBody}>
                <div
                  className={styles.skeletonLine}
                  style={{ width: `${60 + ((i * 13) % 30)}%` }}
                />
                <div className={styles.skeletonLine} style={{ width: '92%' }} />
                <div className={styles.skeletonLine} style={{ width: '45%' }} />
              </div>
            </li>
          ))}
        </ul>
      )}
      {!loading && prompts.length === 0 && (
        <div className={styles.state}>
          还没有提示词。<Link to="/new">创建第一条提示词</Link>。
        </div>
      )}

      <ul className={styles.list}>
        {prompts.map((p) => {
          const thumbAsset = (assetMap[p.id] ?? []).find((a) => a.kind === 'image');
          const thumb = thumbAsset ? api.assetFileUrl(thumbAsset.id) : null;
          return (
            <li
              key={p.id}
              className={
                selectMode && selected.has(p.id)
                  ? `${styles.card} ${styles.cardSelected}`
                  : styles.card
              }
            >
              <div
                className={styles.cardBody}
                role="button"
                tabIndex={0}
                aria-pressed={selectMode ? selected.has(p.id) : undefined}
                onClick={() =>
                  selectMode ? toggleSelect(p.id) : navigate(`/prompts/${p.id}`)
                }
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return;
                  e.preventDefault();
                  if (selectMode) toggleSelect(p.id);
                  else navigate(`/prompts/${p.id}`);
                }}
              >
                {thumb && (
                  <img
                    className={styles.thumb}
                    src={thumb}
                    alt=""
                    loading="lazy"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (selectMode) toggleSelect(p.id);
                      else setPreviewUrl(thumb);
                    }}
                  />
                )}
                <div className={styles.cardTitle}>
                  {p.isFavorite && <span className={styles.fav}>★</span>}
                  {p.title}
                </div>
                <div className={styles.cardContent}>{p.content}</div>
                <div className={styles.meta}>
                  {p.category && <span className={styles.badge}>{p.category}</span>}
                  <span
                    className={
                      p.type === 'multimodal' ? styles.typeBadgeMultimodal : styles.badge
                    }
                  >
                    {p.type === 'multimodal' ? '多模态' : '文本'}
                  </span>
                  {p.tags.map((t) => (
                    <span key={t} className={styles.badge}>
                      #{t}
                    </span>
                  ))}
                  {p.variables.length > 0 && (
                    <span className={styles.vars}>{p.variables.length} 个变量</span>
                  )}
                </div>
              </div>
              {selectMode ? (
                <button
                  className={
                    selected.has(p.id)
                      ? `${styles.checkBubble} ${styles.checkBubbleOn}`
                      : styles.checkBubble
                  }
                  onClick={() => toggleSelect(p.id)}
                  aria-label={selected.has(p.id) ? '取消选择' : '选择'}
                >
                  {selected.has(p.id) ? '✓' : ''}
                </button>
              ) : (
                <button
                  className={styles.deleteBtn}
                  onClick={() => handleDelete(p.id)}
                  aria-label="删除"
                >
                  ✕
                </button>
              )}
            </li>
          );
        })}
      </ul>

      {!loading && hasMore && (
        <div className={styles.loadMoreWrap} ref={sentinelRef}>
          {loadingMore && <span className={styles.loadMoreHint}>加载中…</span>}
          <button
            className={styles.loadMoreBtn}
            onClick={loadMore}
            disabled={loadingMore}
          >
            {loadingMore ? '加载中…' : '加载更多'}
          </button>
        </div>
      )}

      {previewUrl && (
        <div
          className={styles.lightbox}
          onClick={() => setPreviewUrl(null)}
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
        >
          <img
            className={styles.lightboxImg}
            src={previewUrl}
            alt=""
            onClick={(e) => e.stopPropagation()}
          />
          <button
            className={styles.lightboxClose}
            aria-label="关闭预览"
            onClick={() => setPreviewUrl(null)}
          >
            ✕
          </button>
        </div>
      )}
    </div>
  );
}
