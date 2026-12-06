import { Router } from 'express';
import fs from 'node:fs';
import type { ComfyOutputSettings } from '@prompt-forge/shared';
import {
  loadProviderConfig,
  saveProviderConfig,
  loadVisionConfig,
  saveVisionConfig,
  PROVIDER_IDS,
  PROVIDER_KINDS,
  normalizeBaseUrl,
  resolveApiKey,
  resolveVisionApiKey,
  type ProviderId,
  type ProviderKind,
  type ProviderSettings,
} from '../llm/config.js';
import {
  loadSearchConfig,
  saveSearchConfig,
  SEARCH_PROVIDERS,
  type SearchConfig,
  type SearchProvider,
} from '../search/config.js';
import {
  loadPromptsConfig,
  savePromptsConfig,
} from '../prompts/config.js';
import {
  loadComfyConfig,
  resolveComfyOutputDir,
  saveComfyConfig,
} from '../comfy/config.js';

const DEFAULT_CATEGORY_MAX = 50;

function publicShape(id: string, settings: ProviderSettings) {
  return {
    id,
    kind: settings.kind,
    baseUrl: settings.baseUrl,
    model: settings.model,
    hasApiKey: Boolean(settings.apiKey),
    envApiKey: Boolean(process.env.PF_LLM_API_KEY),
  };
}

function visionPublicShape(settings: ProviderSettings) {
  return {
    kind: settings.kind,
    baseUrl: settings.baseUrl,
    model: settings.model,
    hasApiKey: Boolean(settings.apiKey),
    envApiKey: Boolean(process.env.PF_VISION_API_KEY),
  };
}

function searchPublicShape(config: SearchConfig) {
  return {
    provider: config.provider,
    hasApiKey: Boolean(config.apiKey),
    envApiKey: Boolean(process.env.PF_SEARCH_API_KEY),
  };
}

function comfyPublicShape(): ComfyOutputSettings {
  const config = loadComfyConfig();
  return {
    outputDir: resolveComfyOutputDir(),
    envOutputDir: Boolean(process.env.COMFY_OUTPUT_DIR?.trim()),
    deleteAfterCopy: config.deleteAfterCopy,
  };
}

function extractModelIds(payload: unknown): string[] {
  const ids: string[] = [];
  const record = (payload ?? {}) as Record<string, unknown>;
  for (const key of ['data', 'models']) {
    const arr = record[key];
    if (Array.isArray(arr)) {
      for (const m of arr) {
        const o = (m ?? {}) as Record<string, unknown>;
        if (typeof o.id === 'string') ids.push(o.id);
        else if (typeof o.name === 'string') ids.push(o.name);
      }
    }
  }
  if (Array.isArray(payload)) {
    for (const m of payload) {
      const o = (m ?? {}) as Record<string, unknown>;
      if (typeof o.id === 'string') ids.push(o.id);
      else if (typeof o.name === 'string') ids.push(o.name);
    }
  }
  return [...new Set(ids)];
}

export interface SettingsDeps {
  fetchImpl?: typeof fetch;
}

export function createSettingsRouter(deps: SettingsDeps = {}): Router {
  const router = Router();
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  router.get('/provider', (_req, res) => {
    const config = loadProviderConfig();
    res.json({
      providers: Object.fromEntries(
        PROVIDER_IDS.map((id) => [id, publicShape(id, config[id])]),
      ),
    });
  });

  router.put('/provider', (req, res) => {
    const body = (req.body ?? {}) as {
      providers?: Partial<Record<ProviderId, Partial<ProviderSettings> & { apiKey?: string | null }>>;
    };
    const raw = body.providers ?? {};
    const config = loadProviderConfig();

    for (const id of PROVIDER_IDS) {
      const patch = raw[id];
      if (!patch || typeof patch !== 'object') continue;

      const kind = patch.kind as ProviderKind | undefined;
      if (kind !== undefined && !(PROVIDER_KINDS as string[]).includes(kind)) {
        res.status(400).json({ error: `kind must be one of: ${PROVIDER_KINDS.join(', ')}` });
        return;
      }
      const baseUrl = typeof patch.baseUrl === 'string' ? patch.baseUrl.trim() : undefined;
      const model = typeof patch.model === 'string' ? patch.model.trim() : undefined;
      if (baseUrl === '') {
        res.status(400).json({ error: 'baseUrl is required' });
        return;
      }

      if (kind !== undefined) config[id].kind = kind;
      if (baseUrl !== undefined) config[id].baseUrl = baseUrl;
      if (model !== undefined) config[id].model = model;
      if (typeof patch.apiKey === 'string' && patch.apiKey) {
        config[id].apiKey = patch.apiKey;
      } else if (patch.apiKey === null) {
        config[id].apiKey = undefined;
      }
    }

    saveProviderConfig(config);
    res.json({
      providers: Object.fromEntries(
        PROVIDER_IDS.map((pid) => [pid, publicShape(pid, config[pid])]),
      ),
    });
  });

  router.post('/provider/models', async (req, res) => {
    const body = (req.body ?? {}) as {
      id?: unknown;
      kind?: unknown;
      baseUrl?: unknown;
      apiKey?: unknown;
    };

    const id = typeof body.id === 'string' ? body.id : undefined;
    if (id !== undefined && ![...PROVIDER_IDS, 'vision'].includes(id)) {
      res.status(400).json({ error: `id must be one of: ${[...PROVIDER_IDS, 'vision'].join(', ')}` });
      return;
    }
    const kind = body.kind as ProviderKind | undefined;
    if (kind !== undefined && !(PROVIDER_KINDS as string[]).includes(kind)) {
      res.status(400).json({ error: `kind must be one of: ${PROVIDER_KINDS.join(', ')}` });
      return;
    }
    const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    if (!baseUrl) {
      res.status(400).json({ error: 'baseUrl is required' });
      return;
    }
    let apiKey = typeof body.apiKey === 'string' ? body.apiKey : undefined;
    if (!apiKey) {
      if (id === 'vision') {
        apiKey = resolveVisionApiKey(loadVisionConfig());
      } else if (id !== undefined && (PROVIDER_IDS as string[]).includes(id)) {
        apiKey = resolveApiKey(loadProviderConfig()[id as ProviderId]);
      }
    }

    const url = `${normalizeBaseUrl(kind ?? 'openai-compatible', baseUrl)}/models`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      res.status(502).json({ error: `cannot reach ${url}` });
      return;
    }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 200);
      res
        .status(502)
        .json({ error: `failed to list models (${response.status}): ${detail}` });
      return;
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      res.status(502).json({ error: 'invalid JSON response from model endpoint' });
      return;
    }

    const models = extractModelIds(payload);
    if (models.length === 0) {
      res.status(502).json({ error: 'model endpoint returned no models' });
      return;
    }
    res.json({ models });
  });

  router.get('/vision', (_req, res) => {
    res.json(visionPublicShape(loadVisionConfig()));
  });

  router.put('/vision', (req, res) => {
    const body = (req.body ?? {}) as {
      kind?: unknown;
      baseUrl?: unknown;
      model?: unknown;
      apiKey?: unknown;
    };

    const config = loadVisionConfig();

    const kind = body.kind as ProviderKind | undefined;
    if (kind !== undefined && !(PROVIDER_KINDS as string[]).includes(kind)) {
      res.status(400).json({ error: `kind must be one of: ${PROVIDER_KINDS.join(', ')}` });
      return;
    }
    const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : undefined;
    const model = typeof body.model === 'string' ? body.model.trim() : undefined;
    if (baseUrl === '') {
      res.status(400).json({ error: 'baseUrl is required' });
      return;
    }

    if (kind !== undefined) config.kind = kind;
    if (baseUrl !== undefined) config.baseUrl = baseUrl;
    if (model !== undefined) config.model = model;
    if (typeof body.apiKey === 'string' && body.apiKey) {
      config.apiKey = body.apiKey;
    } else if (body.apiKey === null) {
      config.apiKey = undefined;
    }

    saveVisionConfig(config);
    res.json(visionPublicShape(config));
  });

  router.get('/search', (_req, res) => {
    const config = loadSearchConfig();
    res.json(searchPublicShape(config));
  });

  router.put('/search', (req, res) => {
    const body = (req.body ?? {}) as {
      provider?: unknown;
      apiKey?: unknown;
    };

    const provider = body.provider;
    if (provider !== undefined) {
      if (
        typeof provider !== 'string' ||
        !(SEARCH_PROVIDERS as string[]).includes(provider)
      ) {
        res.status(400).json({
          error: `provider must be one of: ${SEARCH_PROVIDERS.join(', ')}`,
        });
        return;
      }
    }

    const config = loadSearchConfig();
    const newConfig: SearchConfig = { ...config };
    if (provider !== undefined) newConfig.provider = provider as SearchProvider;
    if (body.apiKey !== undefined) {
      if (typeof body.apiKey === 'string' && body.apiKey) {
        newConfig.apiKey = body.apiKey;
      } else if (body.apiKey === null || body.apiKey === '') {
        newConfig.apiKey = undefined;
      }
    }

    saveSearchConfig(newConfig);
    res.json(searchPublicShape(newConfig));
  });

  router.get('/comfy', (_req, res) => {
    res.json(comfyPublicShape());
  });

  router.put('/comfy', (req, res) => {
    const body = (req.body ?? {}) as {
      outputDir?: unknown;
      deleteAfterCopy?: unknown;
    };
    const config = loadComfyConfig();

    if (body.outputDir !== undefined) {
      if (typeof body.outputDir !== 'string') {
        res.status(400).json({ error: 'outputDir must be a string' });
        return;
      }
      const dir = body.outputDir.trim();
      if (dir) {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(dir);
        } catch {
          res.status(400).json({ error: `outputDir does not exist: ${dir}` });
          return;
        }
        if (!stat.isDirectory()) {
          res.status(400).json({ error: `outputDir is not a directory: ${dir}` });
          return;
        }
      }
      config.outputDir = dir;
    }

    if (body.deleteAfterCopy !== undefined) {
      if (typeof body.deleteAfterCopy !== 'boolean') {
        res.status(400).json({ error: 'deleteAfterCopy must be a boolean' });
        return;
      }
      config.deleteAfterCopy = body.deleteAfterCopy;
    }

    saveComfyConfig(config);
    res.json(comfyPublicShape());
  });

  router.get('/prompts', (_req, res) => {
    res.json({ defaultCategory: loadPromptsConfig().defaultCategory });
  });

  router.put('/prompts', (req, res) => {
    const body = (req.body ?? {}) as { defaultCategory?: unknown };

    let defaultCategory = '';
    if (body.defaultCategory !== undefined) {
      if (typeof body.defaultCategory !== 'string') {
        res.status(400).json({ error: 'defaultCategory must be a string' });
        return;
      }
      defaultCategory = body.defaultCategory.trim();
    }
    if (defaultCategory.length > DEFAULT_CATEGORY_MAX) {
      res.status(400).json({
        error: `defaultCategory must be at most ${DEFAULT_CATEGORY_MAX} characters`,
      });
      return;
    }

    savePromptsConfig({ defaultCategory });
    res.json({ defaultCategory });
  });

  return router;
}
