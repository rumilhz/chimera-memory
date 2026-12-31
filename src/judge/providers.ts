/**
 * src/judge/providers.ts -- 主流模型供应商预设与协议兼容层（纯函数，零外部依赖）。
 *
 * 解决的问题：不同云端 / 本地接口虽然都叫 "OpenAI 兼容"，但细节各有差异：
 *   - OpenCode Go / OpenCode：必须带 `x-opencode-session` 请求头，否则返回 HTTP 400
 *   - OpenRouter：建议带 `HTTP-Referer` / `X-Title`，关闭思考用 `reasoning: { effort: 'none' }`
 *   - 阿里百炼 (DashScope / Qwen) / SiliconFlow：关闭思考用顶层 `enable_thinking: false`
 *   - DeepSeek / 智谱 GLM (z.ai) / 小米 MiMo / Moonshot / 火山方舟：关闭思考用 `thinking: { type: 'disabled' }`
 *   - Anthropic / MiniMax Anthropic 端点：走 `/v1/messages` + `x-api-key` + `anthropic-version`
 *   - Azure OpenAI：走 `api-key` 请求头而非 `Authorization: Bearer`
 *   - Ollama / vLLM / LM Studio：回环地址默认免 API Key，默认不塞多余字段避免 400
 *
 * 使用方式（二选一，也可混用）：
 *   1. 在配置里直接填预设名（如 `judgeProvider: opencode-go` / `judgeApiPreset: openrouter`），
 *      自动带出默认 baseUrl、apiKeyEnv、必需请求头与思考关闭格式；
 *   2. 保持 `judgeProvider: cloud | openai` 只改 `judgeApiBase`，同样会按 URL 自动识别对应兼容规则；
 *   3. 任意自定义/中转接口都可用 `headers` / `extraBody` 兜底覆盖。
 */
import { randomUUID } from 'node:crypto';

export type ApiFormat = 'openai' | 'anthropic';
export type AuthHeaderKind = 'bearer' | 'x-api-key' | 'api-key';
export type ThinkingFormat = 'auto' | 'deepseek' | 'qwen' | 'openrouter' | 'ollama' | 'chat-template' | 'none';

export interface ProviderPreset {
  id: string;
  aliases?: readonly string[];
  baseUrl: string;
  apiKeyEnv: string;
  apiFormat?: ApiFormat;
  authHeader?: AuthHeaderKind;
  thinkingFormat?: ThinkingFormat;
  /** 可选默认模型（仅作参考；实际以配置为准） */
  defaultModel?: string;
  /** 该供应商必需或推荐的默认请求头（大小写不敏感，可被用户 headers 覆盖） */
  headers?: Record<string, string>;
  /** 是否需要自动生成稳定的 `x-opencode-session` 请求头 */
  requiresOpenCodeSession?: boolean;
}

const PROCESS_OPENCODE_SESSION_ID = 'chimera-memory-' + randomUUID();

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    thinkingFormat: 'deepseek',
    defaultModel: 'deepseek-chat',
  },
  {
    id: 'opencode-go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    apiKeyEnv: 'OPENCODE_API_KEY',
    thinkingFormat: 'auto',
    requiresOpenCodeSession: true,
  },
  {
    id: 'opencode',
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    apiKeyEnv: 'OPENCODE_API_KEY',
    thinkingFormat: 'auto',
    requiresOpenCodeSession: true,
  },
  {
    id: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    thinkingFormat: 'none',
  },
  {
    id: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    thinkingFormat: 'openrouter',
    headers: {
      'HTTP-Referer': 'https://github.com/rumilhz/chimera-memory',
      'X-Title': 'Chimera Memory',
    },
  },
  {
    id: 'glm',
    aliases: ['zhipu'],
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyEnv: 'GLM_API_KEY',
    thinkingFormat: 'deepseek',
  },
  {
    id: 'zai-coding-cn',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    apiKeyEnv: 'ZAI_CODING_CN_API_KEY',
    thinkingFormat: 'deepseek',
  },
  {
    id: 'zai',
    baseUrl: 'https://api.z.ai/api/coding/paas/v4',
    apiKeyEnv: 'ZAI_API_KEY',
    thinkingFormat: 'deepseek',
  },
  {
    id: 'qwen',
    aliases: ['dashscope', 'bailian'],
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    thinkingFormat: 'qwen',
  },
  {
    id: 'qwen-token-plan-cn',
    baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
    apiKeyEnv: 'QWEN_TOKEN_PLAN_CN_API_KEY',
    thinkingFormat: 'qwen',
  },
  {
    id: 'siliconflow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
    thinkingFormat: 'qwen',
  },
  {
    id: 'moonshot',
    aliases: ['moonshotai-cn', 'kimi'],
    baseUrl: 'https://api.moonshot.cn/v1',
    apiKeyEnv: 'MOONSHOT_API_KEY',
    thinkingFormat: 'deepseek',
  },
  {
    id: 'kimi-coding',
    baseUrl: 'https://api.kimi.com/coding/v1',
    apiKeyEnv: 'KIMI_API_KEY',
    thinkingFormat: 'none',
  },
  {
    id: 'xiaomi',
    aliases: ['mimo'],
    baseUrl: 'https://api.xiaomimimo.com/v1',
    apiKeyEnv: 'XIAOMI_API_KEY',
    thinkingFormat: 'deepseek',
  },
  {
    id: 'volcengine',
    aliases: ['ark', 'doubao'],
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKeyEnv: 'ARK_API_KEY',
    thinkingFormat: 'deepseek',
  },
  {
    id: 'minimax',
    aliases: ['minimax-cn'],
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKeyEnv: 'MINIMAX_API_KEY',
    thinkingFormat: 'none',
  },
  {
    id: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    apiFormat: 'anthropic',
    authHeader: 'x-api-key',
    thinkingFormat: 'none',
  },
  {
    id: 'gemini',
    aliases: ['google'],
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyEnv: 'GEMINI_API_KEY',
    thinkingFormat: 'none',
  },
  {
    id: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnv: 'GROQ_API_KEY',
    thinkingFormat: 'none',
  },
  {
    id: 'together',
    baseUrl: 'https://api.together.ai/v1',
    apiKeyEnv: 'TOGETHER_API_KEY',
    thinkingFormat: 'none',
  },
  {
    id: 'xai',
    baseUrl: 'https://api.x.ai/v1',
    apiKeyEnv: 'XAI_API_KEY',
    thinkingFormat: 'none',
  },
  {
    id: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    apiKeyEnv: 'MISTRAL_API_KEY',
    thinkingFormat: 'none',
  },
  {
    id: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKeyEnv: '',
    thinkingFormat: 'ollama',
  },
  {
    id: 'vllm',
    baseUrl: 'http://127.0.0.1:8000/v1',
    apiKeyEnv: '',
    thinkingFormat: 'chat-template',
  },
  {
    id: 'lmstudio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    apiKeyEnv: '',
    thinkingFormat: 'none',
  },
  {
    id: 'llamacpp',
    aliases: ['llama.cpp', 'llama-cpp'],
    baseUrl: 'http://127.0.0.1:8080/v1',
    apiKeyEnv: '',
    thinkingFormat: 'chat-template',
  },
];

const PRESET_INDEX = new Map<string, ProviderPreset>();
for (const p of PROVIDER_PRESETS) {
  PRESET_INDEX.set(p.id.toLowerCase(), p);
  for (const a of p.aliases ?? []) PRESET_INDEX.set(a.toLowerCase(), p);
}

/** 按预设名查找内置供应商（不区分大小写；cloud/llm/http/rerank/local/none 等通用模式名返回 null） */
export function getProviderPreset(name: string | null | undefined): ProviderPreset | null {
  if (typeof name !== 'string') return null;
  const k = name.trim().toLowerCase();
  if (!k) return null;
  return PRESET_INDEX.get(k) ?? null;
}

/** 按 baseUrl 自动推断已知供应商预设（没配 preset 时也能自动补齐请求头与协议差异） */
export function detectProviderFromUrl(baseUrl: string | null | undefined): ProviderPreset | null {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return null;
  let u: URL;
  try {
    u = new URL(baseUrl.trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname.toLowerCase();
  if (host === 'opencode.ai' || host.endsWith('.opencode.ai')) {
    return getProviderPreset(pathname.includes('/go/') ? 'opencode-go' : 'opencode');
  }
  if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) return getProviderPreset('deepseek');
  if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) return getProviderPreset('openrouter');
  if (host === 'open.bigmodel.cn') {
    return getProviderPreset(pathname.includes('/coding/') ? 'zai-coding-cn' : 'glm');
  }
  if (host === 'api.z.ai') return getProviderPreset('zai');
  if (host.endsWith('dashscope.aliyuncs.com') || host.endsWith('qianwenaiapi.com') || host.endsWith('qwencloudapi.com')) {
    return getProviderPreset('qwen');
  }
  if (host.endsWith('siliconflow.cn') || host.endsWith('siliconflow.com')) return getProviderPreset('siliconflow');
  if (host.endsWith('moonshot.cn') || host.endsWith('moonshot.ai')) return getProviderPreset('moonshot');
  if (host === 'api.kimi.com') return getProviderPreset('kimi-coding');
  if (host.endsWith('xiaomimimo.com')) return getProviderPreset('xiaomi');
  if (host.endsWith('volces.com')) return getProviderPreset('volcengine');
  if (host.endsWith('minimaxi.com') || host.endsWith('minimax.chat')) return getProviderPreset('minimax');
  if (host === 'api.anthropic.com' || host.endsWith('.anthropic.com')) return getProviderPreset('anthropic');
  if (host === 'generativelanguage.googleapis.com') return getProviderPreset('gemini');
  if (host === 'api.groq.com') return getProviderPreset('groq');
  if (host === 'api.together.xyz' || host === 'api.together.ai') return getProviderPreset('together');
  if (host === 'api.x.ai') return getProviderPreset('xai');
  if (host === 'api.mistral.ai') return getProviderPreset('mistral');
  if (host === 'api.openai.com') return getProviderPreset('openai');
  if ((host === '127.0.0.1' || host === 'localhost' || host === '::1') && u.port === '11434') {
    return getProviderPreset('ollama');
  }
  if ((host === '127.0.0.1' || host === 'localhost' || host === '::1') && u.port === '8080') {
    return getProviderPreset('llamacpp');
  }
  if ((host === '127.0.0.1' || host === 'localhost' || host === '::1') && u.port === '1234') {
    return getProviderPreset('lmstudio');
  }
  if ((host === '127.0.0.1' || host === 'localhost' || host === '::1') && u.port === '8000') {
    return getProviderPreset('vllm');
  }
  return null;
}

/** 大小写不敏感合并请求头（后者覆盖前者，避免同时出现 Authorization 与 authorization 等重复键） */
export function mergeHeaders(
  ...layers: Array<Record<string, string> | null | undefined>
): Record<string, string> {
  const out: Record<string, string> = {};
  const lowerToKey = new Map<string, string>();
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    for (const [rawKey, rawVal] of Object.entries(layer)) {
      const k = String(rawKey || '').trim();
      if (!k || rawVal === undefined || rawVal === null) continue;
      const v = String(rawVal);
      const lk = k.toLowerCase();
      const prev = lowerToKey.get(lk);
      if (prev !== undefined && prev !== k) delete out[prev];
      out[k] = v;
      lowerToKey.set(lk, k);
    }
  }
  return out;
}

export function hasHeader(headers: Record<string, string>, name: string): boolean {
  const target = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === target);
}

export interface ResolvedCompat {
  presetId: string | null;
  apiFormat: ApiFormat;
  authHeader: AuthHeaderKind;
  thinkingFormat: ThinkingFormat;
  headers: Record<string, string>;
}

/** 综合显式 preset + baseUrl 自动检测 + 用户覆盖，产出最终请求协议、认证头与附加头 */
export function resolveProviderCompat(opts: {
  preset?: string | null;
  baseUrl?: string | null;
  apiFormat?: ApiFormat | 'auto' | null;
  authHeader?: AuthHeaderKind | 'auto' | null;
  thinkingFormat?: ThinkingFormat | null;
  headers?: Record<string, string> | null;
}): ResolvedCompat {
  const explicitPreset = getProviderPreset(opts.preset);
  const urlPreset = detectProviderFromUrl(opts.baseUrl);
  // 显式 preset 优先，但若用户把 URL 指到另一家已知端点（如 cloud + opencode URL），按 URL 补齐其必需头
  const preset = explicitPreset ?? urlPreset;
  const baseUrlStr = String(opts.baseUrl || '').trim();

  let apiFormat: ApiFormat = 'openai';
  if (opts.apiFormat === 'anthropic' || opts.apiFormat === 'openai') {
    apiFormat = opts.apiFormat;
  } else if (
    preset?.apiFormat === 'anthropic' ||
    /\/anthropic\/?$/i.test(baseUrlStr) ||
    /\/v1\/messages\/?$/i.test(baseUrlStr)
  ) {
    apiFormat = 'anthropic';
  }

  let authHeader: AuthHeaderKind = apiFormat === 'anthropic' ? 'x-api-key' : 'bearer';
  if (opts.authHeader === 'bearer' || opts.authHeader === 'x-api-key' || opts.authHeader === 'api-key') {
    authHeader = opts.authHeader;
  } else if (/\.openai\.azure\.com/i.test(baseUrlStr)) {
    authHeader = 'api-key';
  } else if (preset?.authHeader) {
    authHeader = preset.authHeader;
  }

  const thinkingFormat: ThinkingFormat = opts.thinkingFormat ?? preset?.thinkingFormat ?? 'auto';

  const autoHeaders: Record<string, string> = {};
  if (urlPreset?.headers) Object.assign(autoHeaders, urlPreset.headers);
  if (explicitPreset?.headers) Object.assign(autoHeaders, explicitPreset.headers);
  if (urlPreset?.requiresOpenCodeSession || explicitPreset?.requiresOpenCodeSession) {
    autoHeaders['x-opencode-session'] = PROCESS_OPENCODE_SESSION_ID;
  }
  if (apiFormat === 'anthropic') {
    autoHeaders['anthropic-version'] = '2023-06-01';
  }

  const headers = mergeHeaders(autoHeaders, opts.headers);
  return {
    presetId: preset?.id ?? null,
    apiFormat,
    authHeader,
    thinkingFormat,
    headers,
  };
}

/** 按各供应商实际协议写入关闭思考字段（不向不认识该字段的接口盲塞参数） */
export function applyNoThinkToBody(
  body: Record<string, unknown>,
  opts: {
    noThink: boolean | 'auto';
    thinkingFormat: ThinkingFormat;
    baseUrl: string;
    model: string;
  },
): void {
  if (opts.noThink === false) return;
  const forced = opts.noThink === true;
  const hint = opts.baseUrl + ' ' + opts.model;
  switch (opts.thinkingFormat) {
    case 'deepseek':
      body.thinking = { type: 'disabled' };
      return;
    case 'qwen':
      body.enable_thinking = false;
      return;
    case 'openrouter':
      if (forced || /deepseek|glm|qwen3|r1|thinking|o1|o3/i.test(hint)) {
        body.reasoning = { effort: 'none' };
      }
      return;
    case 'ollama':
      if (forced) body.think = false;
      return;
    case 'chat-template':
      if (forced) body.chat_template_kwargs = { enable_thinking: false };
      return;
    case 'none':
      if (forced) body.thinking = { type: 'disabled' };
      return;
    case 'auto':
    default:
      if (forced || /deepseek|bigmodel|glm|mimo|moonshot|ark\.cn/i.test(hint)) {
        body.thinking = { type: 'disabled' };
      }
      return;
  }
}

/** 给认证头塞 API Key（如果用户自定义 headers 里已经手动给了对应认证头则不覆盖） */
export function applyAuthHeader(
  headers: Record<string, string>,
  apiKey: string,
  authHeader: AuthHeaderKind,
): Record<string, string> {
  if (!apiKey) return headers;
  if (authHeader === 'x-api-key') {
    if (hasHeader(headers, 'x-api-key') || hasHeader(headers, 'authorization')) return headers;
    return mergeHeaders(headers, { 'x-api-key': apiKey });
  }
  if (authHeader === 'api-key') {
    if (hasHeader(headers, 'api-key') || hasHeader(headers, 'authorization')) return headers;
    return mergeHeaders(headers, { 'api-key': apiKey });
  }
  if (hasHeader(headers, 'authorization')) return headers;
  return mergeHeaders(headers, { authorization: 'Bearer ' + apiKey });
}
