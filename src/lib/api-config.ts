import { useProviderStore, type ApiProvider } from '../stores/providerStore';
import type { ProviderApiFormat, ProviderAuthScheme } from './provider-presets';

/**
 * Canonical JSON format for API provider config import/export (v2).
 * Supports both new multi-provider format and legacy v1 single-provider format.
 */
export interface ApiConfigFileV2 {
  version: 2;
  provider: {
    name: string;
    baseUrl: string;
    apiFormat: ProviderApiFormat;
    authScheme?: ProviderAuthScheme;
    apiKey?: string;
    modelMappings: { tier: string; model: string; contextWindowTokens?: number; contextWindowOverride?: boolean }[];
    extra_env?: Record<string, string>;
  };
}

// Legacy v1 format (version: 1) is also accepted by parseAndValidate for backward compatibility.
// V1 has the same shape as V2 minus extra_env.


/**
 * Build an exportable JSON string from a provider.
 */
export function exportProvider(provider: ApiProvider): string {
  const config: ApiConfigFileV2 = {
    version: 2,
    provider: {
      name: provider.name,
      baseUrl: provider.baseUrl,
      apiFormat: provider.apiFormat,
      ...(provider.authScheme ? { authScheme: provider.authScheme } : {}),
      modelMappings: provider.modelMappings
        .filter((m) => m.providerModel)
        .map((m) => ({
          tier: m.tier,
          model: m.providerModel,
          ...(m.contextWindowTokens ? { contextWindowTokens: m.contextWindowTokens } : {}),
          ...(m.contextWindowOverride ? { contextWindowOverride: true } : {}),
        })),
      ...(provider.extraEnv && Object.keys(provider.extraEnv).length > 0
        ? { extra_env: provider.extraEnv }
        : {}),
      ...(provider.proxyUrl ? { proxyUrl: provider.proxyUrl } : {}),
    },
  };
  return JSON.stringify(config, null, 2);
}

/**
 * Parse and validate a raw JSON string as an API config file.
 * Supports both v1 and v2 formats.
 * Returns a normalized ApiProvider-compatible object.
 */
export function parseAndValidate(
  raw: string,
): { ok: true; provider: Omit<ApiProvider, 'id' | 'createdAt' | 'updatedAt'> } | { ok: false; error: string } {
  // Strip UTF-8 BOM (Windows Notepad)
  let text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  text = text.trim();

  if (!text) {
    return { ok: false, error: '文件内容为空' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: '文件不是有效的 JSON 格式' };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: '配置文件格式不正确，应为 JSON 对象' };
  }

  const obj = parsed as Record<string, unknown>;
  const version = obj.version;

  if (version !== 1 && version !== 2) {
    return { ok: false, error: `不支持的配置版本：${version ?? '缺失'}` };
  }

  if (typeof obj.provider !== 'object' || obj.provider === null) {
    return { ok: false, error: '缺少 provider 配置' };
  }
  const p = obj.provider as Record<string, unknown>;

  // baseUrl — allow empty for cloud providers (Bedrock/Vertex)
  let baseUrl = '';
  if (typeof p.baseUrl === 'string' && p.baseUrl.trim()) {
    baseUrl = p.baseUrl.trim();
    if (!/^https?:\/\//i.test(baseUrl)) {
      baseUrl = 'https://' + baseUrl;
    }
    baseUrl = baseUrl.replace(/\/+$/, '');
  }

  // apiFormat
  const validFormats: readonly string[] = ['anthropic', 'openai', 'gemini'];
  const apiFormat = typeof p.apiFormat === 'string' ? p.apiFormat : 'anthropic';
  if (!validFormats.includes(apiFormat)) {
    return { ok: false, error: `API 格式无效：${apiFormat}，仅支持 anthropic、openai 或 gemini` };
  }

  const validAuthSchemes: readonly string[] = ['x-api-key', 'bearer', 'x-goog-api-key'];
  const authScheme = typeof p.authScheme === 'string' ? p.authScheme : undefined;
  if (authScheme && !validAuthSchemes.includes(authScheme)) {
    return { ok: false, error: `鉴权方式无效：${authScheme}，仅支持 x-api-key、bearer 或 x-goog-api-key` };
  }
  const normalizedApiFormat = apiFormat as ProviderApiFormat;
  const allowedAuthSchemes: Record<ProviderApiFormat, readonly ProviderAuthScheme[]> = {
    anthropic: ['x-api-key', 'bearer'],
    openai: ['bearer'],
    gemini: ['x-goog-api-key'],
  };
  if (
    authScheme
    && !allowedAuthSchemes[normalizedApiFormat].includes(authScheme as ProviderAuthScheme)
  ) {
    return {
      ok: false,
      error: `鉴权方式 ${authScheme} 不适用于 ${apiFormat} 协议`,
    };
  }

  // apiKey
  if (p.apiKey !== undefined && p.apiKey !== null && typeof p.apiKey !== 'string') {
    return { ok: false, error: 'API Key 格式不正确，应为字符串' };
  }
  const apiKey = typeof p.apiKey === 'string' ? p.apiKey.trim() : undefined;

  // modelMappings
  let rawMappings: unknown[] = [];
  if (p.modelMappings !== undefined) {
    if (!Array.isArray(p.modelMappings)) {
      return { ok: false, error: 'modelMappings 应为数组' };
    }
    rawMappings = p.modelMappings;
  }

  const validTiers = ['fable', 'opus', 'sonnet', 'haiku'];
  const mappings: {
    tier: 'fable' | 'opus' | 'sonnet' | 'haiku';
    providerModel: string;
    contextWindowTokens?: number;
    contextWindowOverride?: boolean;
  }[] = [];
  for (const item of rawMappings) {
    if (typeof item !== 'object' || item === null) {
      return { ok: false, error: '模型映射条目格式不正确' };
    }
    const m = item as Record<string, unknown>;
    const tier = String(m.tier ?? '');
    if (!validTiers.includes(tier)) {
      return { ok: false, error: `无效的模型层级：${tier}，仅支持 fable / opus / sonnet / haiku` };
    }
    const model = String(m.model ?? m.providerModel ?? '');
    const rawContextWindow = m.contextWindowTokens;
    const rawContextOverride = m.contextWindowOverride;
    if (
      rawContextWindow !== undefined
      && (!Number.isInteger(rawContextWindow) || Number(rawContextWindow) < 1_024 || Number(rawContextWindow) > 10_000_000)
    ) {
      return { ok: false, error: `模型 ${tier} 的 contextWindowTokens 应为 1024 到 10000000 之间的整数` };
    }
    if (rawContextOverride !== undefined && typeof rawContextOverride !== 'boolean') {
      return { ok: false, error: `模型 ${tier} 的 contextWindowOverride 应为布尔值` };
    }
    if (rawContextOverride === true && rawContextWindow === undefined) {
      return { ok: false, error: `模型 ${tier} 的 contextWindowOverride 需要 contextWindowTokens` };
    }
    mappings.push({
      tier: tier as 'fable' | 'opus' | 'sonnet' | 'haiku',
      providerModel: model,
      ...(rawContextWindow !== undefined ? { contextWindowTokens: Number(rawContextWindow) } : {}),
      ...(rawContextOverride === true ? { contextWindowOverride: true } : {}),
    });
  }

  // extra_env (v2 only)
  let extra_env: Record<string, string> | undefined;
  if (version === 2 && p.extra_env && typeof p.extra_env === 'object') {
    extra_env = p.extra_env as Record<string, string>;
  }

  // proxyUrl (v2 only)
  const proxyUrl = typeof p.proxyUrl === 'string' ? p.proxyUrl.trim() : undefined;

  return {
    ok: true,
    provider: {
      name: typeof p.name === 'string' ? p.name : '',
      baseUrl,
      apiFormat: normalizedApiFormat,
      ...(authScheme ? { authScheme: authScheme as ProviderAuthScheme } : {}),
      ...(apiKey ? { apiKey } : {}),
      modelMappings: mappings,
      ...(extra_env ? { extraEnv: extra_env } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
    },
  };
}

/**
 * Import a validated config as a new provider (does NOT auto-activate).
 */
export function importAsProvider(provider: Omit<ApiProvider, 'id' | 'createdAt' | 'updatedAt'>): void {
  const store = useProviderStore.getState();
  store.addProvider(provider);
}
