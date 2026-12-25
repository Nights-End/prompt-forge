import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { copyText } from '../utils/clipboard';
import { useEscape } from '../utils/useEscape';
import {
  Asset,
  GenJobView,
  Prompt,
  extractVariables,
  getAssetGenParams,
  normalizeVariablePools,
  renderTemplate,
} from '@prompt-forge/shared';
import PromptForm from '../components/PromptForm';
import { SparklesIcon, ChevronLeftIcon, ChevronRightIcon } from '../components/icons';
import { FormState, formToInput } from '../types';
import { loadDetailNav, removeFromDetailNav } from '../utils/navSeq';
import styles from './DetailPage.module.css';

function promptToForm(p: Prompt, assets: Asset[]): FormState {
  const poolStrings: Record<string, string> = {};
  for (const [name, values] of Object.entries(p.variablePools ?? {})) {
    poolStrings[name] = values.join(', ');
  }
  return {
    title: p.title,
    content: p.content,
    description: p.description ?? '',
    category: p.category,
    tags: p.tags.join(', '),
    isFavorite: p.isFavorite,
    type: p.type,
    variablePools: poolStrings,
    images: [],
    existingImages: assets
      .filter((a) => a.kind === 'image')
      .map((a) => ({
        id: a.id,
        fileName: a.fileName,
        params: getAssetGenParams(a),
      })),
  };
}

function AssetThumb({
  asset,
  dragging,
  onDragStart,
  onDragEnd,
  onDrop,
  onDelete,
  i2vJob,
  i2vBusy,
  onStartI2v,
}: {
  asset: Asset;
  dragging: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDrop: () => void;
  onDelete: () => void;
  i2vJob?: GenJobView;
  i2vBusy?: boolean;
  onStartI2v: (assetId: string) => void;
}) {
  const url = api.assetFileUrl(asset.id);
  const genParams = getAssetGenParams(asset);
  const [paramsOpen, setParamsOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  useEscape(() => setParamsOpen(false));
  const jobActive =
    i2vJob?.status === 'pending' || i2vJob?.status === 'running';
  const cardCls = [
    dragging ? styles.assetCardDragging : styles.assetCard,
    jobActive ? styles.assetCardRunning : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <>
      <div
        className={cardCls}
        draggable
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          onDrop();
        }}
        title="拖动调整顺序"
      >
      {asset.kind === 'image' ? (
        <a href={url} target="_blank" rel="noreferrer" className={styles.assetLink} draggable={false}>
          <img className={styles.assetImg} src={url} alt={asset.fileName} draggable={false} />
        </a>
      ) : (
        <a href={url} target="_blank" rel="noreferrer" className={styles.assetFile} draggable={false}>
          {asset.fileName}
        </a>
      )}
      {asset.kind === 'image' && jobActive && (
        <div className={styles.jobchip} title={i2vJob?.error ?? undefined}>
          <span className={styles.jobSpin} />
          <span>
            {i2vJob?.status === 'pending' ? '视频排队中…' : '视频生成中… 约13分钟'}
            {i2vJob?.queue ? ` (${i2vJob.queue.running}跑/${i2vJob.queue.pending}等)` : ''}
          </span>
        </div>
      )}
      {asset.kind === 'image' && !jobActive && (
        <div className={styles.cardTools}>
          <button
            type="button"
            className={`${styles.toolBtn} ${styles.toolBtnPrimary}`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onStartI2v(asset.id);
            }}
            disabled={i2vBusy}
            title="Wan2.2 GGUF 图生视频:约13分钟"
          >
            {i2vBusy ? '提交中…' : '▶ 动起来'}
          </button>
          {Object.keys(genParams).length > 0 && (
            <button
              type="button"
              className={`${styles.toolBtn} ${styles.toolBtnIcon}`}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setParamsOpen((o) => !o);
              }}
              title={paramsOpen ? '收起生成参数' : '展开生成参数'}
            >
              ⓘ
            </button>
          )}
          {onDelete && (
            <button
              type="button"
              className={`${styles.toolBtn} ${styles.toolBtnIcon} ${styles.toolBtnDanger}`}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onDelete();
              }}
              aria-label="删除图片"
              title="删除图片"
            >
              ✕
            </button>
          )}
        </div>
      )}
      {i2vJob?.status === 'failed' && (
        <div className={styles.i2vError} title={i2vJob.error ?? undefined}>
          视频失败:{i2vJob.error ?? '未知错误'}
        </div>
      )}
      </div>
      {Object.keys(genParams).length > 0 && paramsOpen && (
        <div className={styles.modalOverlay} onClick={() => setParamsOpen(false)}>
          <div
            className={styles.modal}
            role="dialog"
            aria-modal="true"
            aria-label="生成参数"
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.modalHead}>
              <span>生成参数</span>
              <button className={styles.modalClose} onClick={() => setParamsOpen(false)}>
                ✕
              </button>
            </div>
            <div className={styles.paramGrid}>
              {displayParamEntries(Object.entries(genParams)).map(([key, value]) => (
                <div key={key} className={styles.paramItem}>
                  <span className={styles.paramKey}>{key}</span>
                  <span className={styles.paramValue}>{value}</span>
                </div>
              ))}
            </div>
            <div className={styles.modalActions}>
              <button
                onClick={async () => {
                  const lines = Object.entries(genParams)
                    .filter(([, v]) => v)
                    .map(([k, v]) => `${k}: ${v}`);
                  if (lines.length > 0) await copyText(lines.join('\n'));
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? '已复制 ✓' : '复制全部'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function VideoCard({ asset, onDelete }: { asset: Asset; onDelete: () => void }) {
  const url = api.assetFileUrl(asset.id);
  return (
    <div className={styles.videoCard}>
      <video
        className={styles.videoPlayer}
        src={url}
        controls
        loop
        muted
        playsInline
        preload="metadata"
      />
      <div className={styles.videoMeta}>
        <span className={styles.videoName}>{asset.fileName}</span>
        <button className={styles.assetDelete} onClick={onDelete} aria-label="删除视频">
          ✕
        </button>
      </div>
    </div>
  );
}

/** 参数展示口径:滤空值;'er_sde/beta' 这类拼接 sampler 拆成两行。 */
function displayParamEntries(entries: [string, unknown][]): [string, string][] {
  const out: [string, string][] = [];
  for (const [k, v] of entries) {
    if (v === null || v === undefined || v === '') continue;
    if (k === 'sampler' && typeof v === 'string' && v.includes('/')) {
      const [s, sch] = v.split('/');
      if (s) out.push(['sampler', s]);
      if (sch) out.push(['scheduler', sch]);
    } else {
      out.push([k, String(v)]);
    }
  }
  return out;
}

/** 从首图 genParams 容错取重生成预填值(酒馆线平铺 / C站 source 嵌套两口径)。 */
function regenDefaults(src: Record<string, unknown>) {
  const nested = (src.source && typeof src.source === 'object' ? src.source : {}) as Record<string, unknown>;
  const pick = (k: string): string => {
    const v = src[k] ?? nested[k];
    return v === undefined || v === null ? '' : String(v);
  };
  const res = pick('resolution') || pick('size');
  const m = res.match(/(\d+)\D+(\d+)/);
  // 部分入库口径把 sampler/scheduler 拼成一个字段('er_sde/beta'),拆开
  const rawSampler = pick('sampler') || pick('sampler_name');
  const sm = rawSampler.match(/^([^/]+)\/(.+)$/);
  return {
    model: pick('model') || pick('unetName') || pick('unet_name'),
    steps: pick('steps'),
    cfg: pick('cfg'),
    sampler: sm ? sm[1] : rawSampler,
    scheduler: pick('scheduler') || (sm ? sm[2] : ''),
    width: m ? m[1] : '720',
    height: m ? m[2] : '1280',
  };
}

function RegenerateModal({
  prompt,
  genParams,
  busy,
  onClose,
  onSubmit,
}: {
  prompt: Prompt;
  genParams: Record<string, unknown>;
  busy: boolean;
  onClose: () => void;
  onSubmit: (content: string, params: Record<string, unknown>) => void;
}) {
  const d = regenDefaults(genParams);
  const [content, setContent] = useState(prompt.content);
  const [models, setModels] = useState<string[] | null>(null);
  const [comfyDown, setComfyDown] = useState(false);
  const [model, setModel] = useState(d.model);
  const [seed, setSeed] = useState(() => String(Math.floor(Math.random() * 1_000_000)));
  const [steps, setSteps] = useState(d.steps || '8');
  const [cfg, setCfg] = useState(d.cfg || '1');
  const [sampler, setSampler] = useState(d.sampler || 'er_sde');
  const [scheduler, setScheduler] = useState(d.scheduler || 'beta');
  const [width, setWidth] = useState(d.width);
  const [height, setHeight] = useState(d.height);

  useEscape(onClose);

  useEffect(() => {
    api
      .listGenModels()
      .then((r) => {
        setModels(r.models);
        setComfyDown(!r.comfyReachable);
      })
      .catch(() => setModels([]));
  }, []);

  const same = content.trim() === prompt.content.trim();
  const modelMissing =
    models !== null && model !== '' && !models.includes(model);

  function submit() {
    const params: Record<string, unknown> = {};
    if (seed && Number.isFinite(Number(seed))) params.seed = Number(seed);
    if (model) params.model = model;
    if (steps && Number.isFinite(Number(steps))) params.steps = Number(steps);
    if (cfg && Number.isFinite(Number(cfg))) params.cfg = Number(cfg);
    if (sampler) params.sampler = sampler;
    if (scheduler) params.scheduler = scheduler;
    if (width && Number.isFinite(Number(width))) params.width = Number(width);
    if (height && Number.isFinite(Number(height))) params.height = Number(height);
    onSubmit(content, params);
  }

  return (
    <div className={styles.modalOverlay} onClick={onClose}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label="重新生成"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.modalHead}>
          <span>✦ 重新生成</span>
          <button className={styles.modalClose} onClick={onClose}>
            ✕
          </button>
        </div>
        <div className={same ? styles.originHint : `${styles.originHint} ${styles.originWarn}`}>
          {same
            ? '正文未修改：新图将挂回本条目名下。'
            : '正文已修改：将创建新条目（记 remixOf 指回本条），原条目不动。'}
        </div>
        <div className={styles.regenForm}>
          <label className={styles.regenLabel}>正文（可改）</label>
          <textarea
            rows={7}
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
          <div className={styles.regenGrid}>
            <div>
              <label className={styles.regenLabel}>模型</label>
              <select
                value={models && model && !models.includes(model) ? '__missing' : model}
                onChange={(e) => setModel(e.target.value === '__missing' ? model : e.target.value)}
              >
                {modelMissing && <option value="__missing">{model}（本机未找到）</option>}
                {models === null && <option value="">加载中…</option>}
                {(models ?? []).map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
              {modelMissing && (
                <div className={styles.modelWarn}>本机没有这个模型——换一个再生成。</div>
              )}
              {comfyDown && <div className={styles.modelWarn}>ComfyUI 未运行,提交会失败。</div>}
            </div>
            <div>
              <label className={styles.regenLabel}>seed（🎲 换随机）</label>
              <div className={styles.seedRow}>
                <input value={seed} onChange={(e) => setSeed(e.target.value)} />
                <button
                  type="button"
                  title="随机换一个 seed"
                  onClick={() => setSeed(String(Math.floor(Math.random() * 1_000_000)))}
                >
                  🎲
                </button>
              </div>
            </div>
            <div>
              <label className={styles.regenLabel}>steps</label>
              <input value={steps} onChange={(e) => setSteps(e.target.value)} />
            </div>
            <div>
              <label className={styles.regenLabel}>cfg</label>
              <input value={cfg} onChange={(e) => setCfg(e.target.value)} />
            </div>
            <div>
              <label className={styles.regenLabel}>sampler</label>
              <input value={sampler} onChange={(e) => setSampler(e.target.value)} />
            </div>
            <div>
              <label className={styles.regenLabel}>scheduler</label>
              <input value={scheduler} onChange={(e) => setScheduler(e.target.value)} />
            </div>
            <div>
              <label className={styles.regenLabel}>宽</label>
              <input value={width} onChange={(e) => setWidth(e.target.value)} />
            </div>
            <div>
              <label className={styles.regenLabel}>高</label>
              <input value={height} onChange={(e) => setHeight(e.target.value)} />
            </div>
          </div>
        </div>
        <div className={styles.modalActions}>
          <button onClick={onClose}>取消</button>
          <button className={styles.regenBtn} onClick={submit} disabled={busy}>
            {busy ? '提交中…' : '生成'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function DetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [editing, setEditing] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [values, setValues] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [batchCount, setBatchCount] = useState(10);
  const [batchResults, setBatchResults] = useState<string[]>([]);
  const [batchLoading, setBatchLoading] = useState(false);
  const [batchError, setBatchError] = useState('');
  const [taggingLoading, setTaggingLoading] = useState(false);
  const [taggingError, setTaggingError] = useState('');
  const [templatizing, setTemplatizing] = useState(false);
  const [templateDraft, setTemplateDraft] = useState<{
    template: string;
    variables: { name: string; values: string[] }[];
  } | null>(null);
  const [templatizeError, setTemplatizeError] = useState('');

  // 「上一条/下一条」翻页序列:进详情前的列表顺序(只存 id)。
  // 直接开 URL(无序列)时拉默认列表第一页定位,定位不到就不显示翻页。
  const [navIds, setNavIds] = useState<string[] | null>(() => loadDetailNav());
  const navLookupDone = useRef(false);

  useEscape(() => setTemplateDraft(null));

  // i2v:assetId → job 视图;轮询未完结任务,成功后刷新资产列表
  const [i2vJobs, setI2vJobs] = useState<Record<string, GenJobView>>({});
  const [i2vBusy, setI2vBusy] = useState<Set<string>>(new Set());

  // t2i:重新生成任务(详情页级,单个)
  const [regenOpen, setRegenOpen] = useState(false);
  const [regenBusy, setRegenBusy] = useState(false);
  const [t2iJob, setT2iJob] = useState<GenJobView | null>(null);

  // 生成参数的宿主是图(条目级 parameters 已废弃):详情页的参数展示
  // 与重生成预填都用首图的 genParams 原文(保留平铺/嵌套两口径容错)。
  const firstImage = assets.find((a) => a.kind === 'image');
  const rawGenParams = (firstImage?.metadata?.genParams ?? {}) as Record<string, unknown>;

  const refreshAssets = useCallback(async () => {
    try {
      setAssets(await api.listAssets(id));
    } catch {
      // best-effort refresh
    }
  }, [id]);

  const activeJobIds = Object.values(i2vJobs)
    .filter((j) => j.status === 'pending' || j.status === 'running')
    .map((j) => j.id);

  useEffect(() => {
    if (activeJobIds.length === 0) return;
    const timer = setInterval(async () => {
      const updates = await Promise.allSettled(
        activeJobIds.map((jid) => api.getGenJob(jid)),
      );
      let anyActive = false;
      const next: Record<string, GenJobView> = {};
      for (const r of updates) {
        if (r.status !== 'fulfilled') continue;
        const job = r.value;
        next[job.sourceAssetId] = job;
        if (job.status === 'pending' || job.status === 'running') anyActive = true;
      }
      setI2vJobs((prev) => ({ ...prev, ...next }));
      if (!anyActive) refreshAssets();
    }, 5000);
    return () => clearInterval(timer);
  }, [activeJobIds.join(','), refreshAssets]);

  async function handleStartI2v(assetId: string) {
    if (i2vBusy.has(assetId)) return;
    setI2vBusy((prev) => new Set(prev).add(assetId));
    try {
      const job = await api.startI2v(assetId, false);
      setI2vJobs((prev) => ({ ...prev, [assetId]: job }));
    } catch (e) {
      alert(e instanceof Error ? e.message : '提交失败');
    } finally {
      setI2vBusy((prev) => {
        const s = new Set(prev);
        s.delete(assetId);
        return s;
      });
    }
  }

  async function handleRegenerate(content: string, params: Record<string, unknown>) {
    setRegenBusy(true);
    try {
      const job = await api.regenerate(id, content, params);
      setT2iJob(job);
      setRegenOpen(false);
    } catch (e) {
      alert(e instanceof Error ? e.message : '提交失败');
    } finally {
      setRegenBusy(false);
    }
  }

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [p, list] = await Promise.all([api.getPrompt(id), api.listAssets(id)]);
      setPrompt(p);
      setAssets(list);
      const v: Record<string, string> = {};
      p.variables.forEach((name) => (v[name] = ''));
      setValues(v);
    } catch (e) {
      setError(e instanceof Error ? e.message : '未找到提示词');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  // 直接开 URL 进入(无翻页序列):拉默认列表第一页,当前 id 在其中
  // 就能翻页;不在(比如很老的条目)则不显示翻页按钮。
  useEffect(() => {
    if (navIds !== null || navLookupDone.current) return;
    navLookupDone.current = true;
    api
      .listPrompts({ limit: 50 })
      .then((list) => {
        const ids = list.map((p) => p.id);
        if (ids.includes(id)) setNavIds(ids);
      })
      .catch(() => {
        // best-effort:失败则没有翻页,不影响其他功能
      });
  }, [id, navIds]);

  const navIdx = navIds ? navIds.indexOf(id) : -1;
  const prevId = navIdx > 0 ? navIds![navIdx - 1] : null;
  const nextId =
    navIds && navIdx >= 0 && navIdx < navIds.length - 1
      ? navIds[navIdx + 1]
      : null;

  // 键盘 ←/→ 翻条目;表单/弹窗打开或焦点在输入控件时不抢键盘
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (editing || regenOpen || templateDraft) return;
      const el = document.activeElement;
      const tag = el ? el.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (e.key === 'ArrowLeft' && prevId) navigate(`/prompts/${prevId}`);
      else if (e.key === 'ArrowRight' && nextId) navigate(`/prompts/${nextId}`);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [prevId, nextId, editing, regenOpen, templateDraft, navigate]);

  // 刷新后恢复本条目的 t2i 任务状态(失败/进行中都要能接上,重试按钮不丢)
  useEffect(() => {
    if (!id) return;
    api
      .listGenJobs()
      .then((jobs) => {
        const mine = jobs.find((j) => j.kind === 't2i' && j.promptId === id);
        if (mine) setT2iJob(mine);
      })
      .catch(() => {
        // best-effort restore
      });
  }, [id]);

  // t2i 轮询:完成时,挂回本条目的刷新;新条目的跳过去
  useEffect(() => {
    if (!t2iJob || (t2iJob.status !== 'pending' && t2iJob.status !== 'running')) return;
    const timer = setInterval(async () => {
      try {
        const job = await api.getGenJob(t2iJob.id);
        setT2iJob(job);
        if (job.status !== 'pending' && job.status !== 'running') {
          if (job.status === 'success' && job.promptId && job.promptId !== id) {
            navigate(`/prompts/${job.promptId}`);
          } else {
            load();
          }
        }
      } catch {
        // best-effort poll
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [t2iJob?.id, t2iJob?.status, id, load, navigate]);

  const rendered = prompt ? renderTemplate(prompt.content, values) : '';

  async function handleSave(form: FormState) {
    setSaveError('');
    try {
      const input = formToInput(form);
      await api.updatePrompt(id, input);

      const keptIds = new Set(form.existingImages.map((e) => e.id));
      for (const a of assets) {
        if (a.kind !== 'image') continue;
        if (!keptIds.has(a.id)) await api.deleteAsset(id, a.id);
      }

      await Promise.all(
        form.existingImages.map((e) => {
          const original = assets.find((a) => a.id === e.id);
          if (
            original &&
            JSON.stringify(getAssetGenParams(original)) !== JSON.stringify(e.params)
          ) {
            return api.updateAssetGenParams(id, e.id, e.params);
          }
          return Promise.resolve();
        }),
      );

      if (form.images.length > 0) {
        const uploaded = await api.uploadAssets(
          id,
          form.images.map((im) => im.file),
        );
        await Promise.all(
          uploaded.map((asset, i) => {
            const params = form.images[i]?.params ?? {};
            if (Object.keys(params).length === 0) return Promise.resolve();
            return api.updateAssetGenParams(id, asset.id, params);
          }),
        );
      }
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : '保存失败');
      return;
    }

    setEditing(false);
    load();
  }

  async function handleDelete() {
    if (!confirm('删除这条提示词？')) return;
    setSaveError('');
    try {
      await api.deletePrompt(id);
      // 删除后不回列表:从翻页序列移除本条,直接跳下一条
      // (原是末条则跳上一条,序列删光才回列表)。
      const remaining = removeFromDetailNav(id);
      if (remaining && remaining.length > 0 && navIdx >= 0) {
        const target = remaining[Math.min(navIdx, remaining.length - 1)];
        navigate(`/prompts/${target}`);
        return;
      }
      navigate('/');
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : '删除失败');
    }
  }

  async function handleDeleteAsset(assetId: string) {
    if (!confirm('删除这张图片？')) return;
    setSaveError('');
    try {
      await api.deleteAsset(id, assetId);
      load();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : '删除图片失败');
    }
  }

  const [dragIndex, setDragIndex] = useState<number | null>(null);

  async function handleDrop(targetIndex: number) {
    const from = dragIndex;
    setDragIndex(null);
    if (from === null || from === targetIndex) return;
    const next = [...assets];
    const [item] = next.splice(from, 1);
    next.splice(targetIndex, 0, item);
    setAssets(next);
    try {
      const ordered = await api.reorderAssets(id, next.map((a) => a.id));
      setAssets(ordered);
    } catch (e) {
      setError(e instanceof Error ? e.message : '调整顺序失败');
      load();
    }
  }

  async function handleCopy() {
    if (!(await copyText(rendered))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  async function handleBatchRender() {
    setBatchLoading(true);
    setBatchError('');
    try {
      const result = await api.renderPromptBatch(id, batchCount);
      setBatchResults(Array.isArray(result.rendered) ? result.rendered : [result.rendered]);
    } catch (e) {
      setBatchError(e instanceof Error ? e.message : '批量渲染失败');
    } finally {
      setBatchLoading(false);
    }
  }

  async function handleGenerateTags() {
    setTaggingLoading(true);
    setTaggingError('');
    try {
      await api.generatePromptTags(id);
      await load();
    } catch (e) {
      setTaggingError(e instanceof Error ? e.message : '标签生成失败');
    } finally {
      setTaggingLoading(false);
    }
  }

  async function handleTemplatize() {
    setTemplatizing(true);
    setTemplatizeError('');
    try {
      const result = await api.templatizePrompt(id);
      setTemplateDraft({ template: result.template, variables: result.variables });
    } catch (e) {
      setTemplatizeError(e instanceof Error ? e.message : '转模板失败');
    } finally {
      setTemplatizing(false);
    }
  }

  function handleTemplateVarChange(index: number, value: string) {
    setTemplateDraft((d) =>
      d
        ? {
            ...d,
            variables: d.variables.map((v, i) =>
              i === index
                ? {
                    ...v,
                    values: value
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean),
                  }
                : v,
            ),
          }
        : d,
    );
  }

  async function handleSaveTemplate() {
    if (!templateDraft) return;
    const pools: Record<string, string[]> = {};
    for (const v of templateDraft.variables) pools[v.name] = v.values;
    const normalized = normalizeVariablePools(pools) ?? {};
    const placeholders = extractVariables(templateDraft.template);
    const missing = placeholders.filter((name) => !normalized[name]);
    if (missing.length > 0) {
      setTemplatizeError(
        `以下变量缺少有效候选值（每个变量至少 2 个）：${missing
          .map((m) => `{${m}}`)
          .join(', ')}`,
      );
      return;
    }
    if (Object.keys(normalized).length === 0) {
      setTemplatizeError('至少需要一个变量池');
      return;
    }
    try {
      const created = await api.createPrompt({
        title: `${prompt?.title || '模板'}（模板）`,
        content: templateDraft.template,
        category: prompt?.category,
        tags: prompt?.tags,
        variablePools: normalized,
      });
      setTemplateDraft(null);
      navigate(`/prompts/${created.id}`);
    } catch (e) {
      setTemplatizeError(e instanceof Error ? e.message : '保存模板失败');
    }
  }

  if (loading) return <div className={styles.state}>加载中…</div>;
  if (error || !prompt)
    return (
      <div className={styles.state}>
        <div className={styles.error}>{error}</div>
        <button onClick={() => navigate('/')}>返回列表</button>
      </div>
    );

  if (editing) {
    return (
      <div className={styles.page}>
        <h1 className={styles.title}>编辑：{prompt.title}</h1>
        {saveError && <div className={styles.error}>{saveError}</div>}
        <PromptForm
          initial={promptToForm(prompt, assets)}
          submitLabel="保存"
          onSubmit={handleSave}
          onCancel={() => setEditing(false)}
        />
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <div className={styles.backRow}>
        <button className={styles.back} onClick={() => navigate('/')}>
          ← Back
        </button>
        {navIds && navIdx >= 0 && (
          <div className={styles.navSeg}>
            <button
              className={styles.navBtn}
              disabled={!prevId}
              onClick={() => prevId && navigate(`/prompts/${prevId}`)}
              aria-label="上一条"
              title="上一条(←)"
            >
              <ChevronLeftIcon size={14} />
              上一条
            </button>
            <button
              className={styles.navBtn}
              disabled={!nextId}
              onClick={() => nextId && navigate(`/prompts/${nextId}`)}
              aria-label="下一条"
              title="下一条(→)"
            >
              下一条
              <ChevronRightIcon size={14} />
            </button>
          </div>
        )}
      </div>

      {saveError && <div className={styles.error}>{saveError}</div>}

      <div className={styles.head}>
        <h1 className={styles.title}>
          {prompt.isFavorite && <span className={styles.fav}>★</span>} {prompt.title}
        </h1>
        <div className={styles.headActions}>
          <button onClick={() => navigate(`/workshop?promptId=${prompt.id}`)}>
            <span className={styles.btnIcon}>
              <SparklesIcon size={14} />
              AI 优化
            </span>
          </button>
          <button
            onClick={handleTemplatize}
            disabled={templatizing}
            title="用 AI 把内容转成带 {变量} 的模板，另存为新提示词"
          >
            {templatizing ? '转换中…' : '✨ AI 转模板'}
          </button>
          <button
            onClick={() => {
              setSaveError('');
              setEditing(true);
            }}
          >
            编辑
          </button>
          <button className={styles.danger} onClick={handleDelete}>
            删除
          </button>
        </div>
      </div>
      {!templateDraft && templatizeError && (
        <div className={styles.batchError}>{templatizeError}</div>
      )}

      {prompt.description && <p className={styles.desc}>{prompt.description}</p>}

      <div className={styles.meta}>
        {prompt.category && <span className={styles.badge}>{prompt.category}</span>}
          <span className={styles.badge}>{prompt.type === 'multimodal' ? '多模态' : '文本'}</span>
        {prompt.tags.map((t) => (
          <span key={t} className={styles.badge}>
            #{t}
          </span>
        ))}
        {assets.some((a) => a.kind === 'image') && (
          <button
            className={styles.tagGenBtn}
            onClick={handleGenerateTags}
            disabled={taggingLoading}
            title="用视觉模型分析图片并生成标签"
          >
            {taggingLoading ? '分析中…' : '🖼 AI 生成标签'}
          </button>
        )}
        {taggingError && <div className={styles.batchError}>{taggingError}</div>}
      </div>

      {assets.length > 0 && (
        <div className={styles.assets}>
          {assets.map((a, i) => (
            a.kind === 'video' ? (
              <VideoCard key={a.id} asset={a} onDelete={() => handleDeleteAsset(a.id)} />
            ) : (
              <AssetThumb
                key={a.id}
                asset={a}
                dragging={dragIndex === i}
                onDragStart={() => setDragIndex(i)}
                onDragEnd={() => setDragIndex(null)}
                onDrop={() => handleDrop(i)}
                onDelete={() => handleDeleteAsset(a.id)}
                i2vJob={i2vJobs[a.id]}
                i2vBusy={i2vBusy.has(a.id)}
                onStartI2v={handleStartI2v}
              />
            )
          ))}
        </div>
      )}

      {Object.keys(rawGenParams).length > 0 && (
        <section className={styles.paramSection}>
          <div className={styles.paramHead}>
            <h2 className={styles.sectionTitle}>生成参数</h2>
            <div className={styles.paramActions}>
              <button
                onClick={async () => {
                  const lines = Object.entries(rawGenParams)
                    .filter(([, v]) => v)
                    .map(([k, v]) => `${k}: ${v}`);
                  if (lines.length > 0) await copyText(lines.join('\n'));
                }}
              >
                复制全部
              </button>
              <button
                className={styles.regenBtn}
                onClick={() => setRegenOpen(true)}
                disabled={regenBusy || (t2iJob?.status === 'pending' || t2iJob?.status === 'running')}
                title="用这份正文和参数重新生成一张图"
              >
                ✦ 重新生成
              </button>
            </div>
          </div>
          {t2iJob && (t2iJob.status === 'pending' || t2iJob.status === 'running') && (
            <div className={styles.regenStatus}>
              <span className={styles.jobSpin} />
              生成中…（Krea2 文生图，几分钟；可关页面，任务在后台跑）
            </div>
          )}
          {t2iJob?.status === 'failed' && (
            <div className={styles.batchError}>
              生成失败：{t2iJob.error ?? '未知错误'}{' '}
              <button
                className={styles.regenRetry}
                onClick={async () => {
                  try {
                    const job = await api.retryGenJob(t2iJob.id);
                    setT2iJob(job);
                  } catch (e) {
                    alert(e instanceof Error ? e.message : '重试失败');
                  }
                }}
              >
                重试
              </button>
            </div>
          )}
          {t2iJob?.status === 'cancelled' && (
            <div className={styles.batchError}>生成已取消</div>
          )}
          <div className={styles.paramGrid}>
            {displayParamEntries(
              Object.entries(rawGenParams).filter(([key]) => key !== 'remixOf'),
            ).map(([key, value]) => (
              <div key={key} className={styles.paramItem}>
                <span className={styles.paramKey}>{key}</span>
                <span className={styles.paramValue}>{value}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      <pre className={styles.raw}>{prompt.content}</pre>

      {prompt.variables.length > 0 && (
        <section className={styles.renderSection}>
          <h2 className={styles.sectionTitle}>渲染</h2>
          {Object.keys(prompt.variablePools).length > 0 && (
            <label className={styles.batchToggle}>
              <input
                type="checkbox"
                checked={batchMode}
                onChange={(e) => setBatchMode(e.target.checked)}
              />
              批量随机模式
            </label>
          )}

          {!batchMode ? (
            <>
              <div className={styles.vars}>
                {prompt.variables.map((name) => (
                  <label key={name} className={styles.varField}>
                    <span>{name}</span>
                    <input
                      type="text"
                      value={values[name] ?? ''}
                      placeholder={`{${name}} 的值`}
                      onChange={(e) =>
                        setValues((v) => ({ ...v, [name]: e.target.value }))
                      }
                    />
                  </label>
                ))}
              </div>

              <div className={styles.output}>
                <div className={styles.outputHead}>
                  <span>Result</span>
                  <button onClick={handleCopy}>{copied ? '已复制 ✓' : '复制'}</button>
                </div>
                <pre className={styles.rendered}>{rendered}</pre>
              </div>
            </>
          ) : (
            <div className={styles.batchSection}>
              <div className={styles.batchControls}>
                <label>
                  生成数量：
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={batchCount}
                    onChange={(e) => setBatchCount(parseInt(e.target.value) || 10)}
                  />
                </label>
                <button onClick={handleBatchRender} disabled={batchLoading}>
                  {batchLoading ? '生成中…' : '批量渲染'}
                </button>
              </div>
              {batchError && <div className={styles.batchError}>{batchError}</div>}
              {batchResults.length > 0 && (
                <div className={styles.batchOutput}>
                  <div className={styles.outputHead}>
                    <span>共 {batchResults.length} 条变体</span>
                  </div>
                  <ul className={styles.batchList}>
                    {batchResults.map((text, i) => (
                      <li key={i} className={styles.batchItem}>
                        <span className={styles.batchIndex}>#{i + 1}</span>
                        <pre className={styles.batchText}>{text}</pre>
                        <button
                          onClick={async () => {
                            await copyText(text);
                          }}
                        >
                          复制
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {templateDraft && (
        <div className={styles.modalOverlay} onClick={() => setTemplateDraft(null)}>
          <div
            className={styles.modal}
            role="dialog"
            aria-modal="true"
            aria-label="AI 转模板预览"
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.modalHead}>
              <span>AI 转模板预览</span>
              <button className={styles.modalClose} onClick={() => setTemplateDraft(null)}>
                ✕
              </button>
            </div>
            {templatizeError && <div className={styles.batchError}>{templatizeError}</div>}
            <label className={styles.templateField}>
              <span>模板内容</span>
              <textarea
                className={styles.templateTextarea}
                rows={8}
                value={templateDraft.template}
                onChange={(e) =>
                  setTemplateDraft((d) => d && { ...d, template: e.target.value })
                }
              />
            </label>
            <div className={styles.templateVars}>
              {templateDraft.variables.map((v, i) => (
                <label key={v.name} className={styles.templateVarRow}>
                  <span className={styles.templateVarName}>{`{${v.name}}`}</span>
                  <input
                    type="text"
                    value={v.values.join(', ')}
                    onChange={(e) => handleTemplateVarChange(i, e.target.value)}
                    placeholder="候选值，逗号分隔（≥2 个）"
                  />
                </label>
              ))}
            </div>
            <div className={styles.modalActions}>
              <button onClick={() => setTemplateDraft(null)}>取消</button>
              <button className={styles.templateSaveBtn} onClick={handleSaveTemplate}>
                另存为模板提示词
              </button>
            </div>
          </div>
        </div>
      )}

      {regenOpen && prompt && (
        <RegenerateModal
          prompt={prompt}
          genParams={rawGenParams}
          busy={regenBusy}
          onClose={() => setRegenOpen(false)}
          onSubmit={handleRegenerate}
        />
      )}
    </div>
  );
}
