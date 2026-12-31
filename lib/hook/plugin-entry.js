/**
 * src/hook/plugin-entry.js -- Chimera Memory 的 cordis 插件外壳
 *
 * 钩子契约**已在实机核实**（不再是猜的）：
 *   来源：<DSH profile>/node_modules/dsh-ops/lib/prompt-injection/index.js:139
 *   原文：
 *     const decision = await next();
 *     if (payload.agent !== agent) return decision;
 *     return { ...decision, messages: [...decision.messages, ...messages] };
 *   消息形状（同文件）：
 *     { id, role: 'user', source: { kind: 'plugin', plugin: <id>, revision }, turn, step,
 *       content: [{ type: 'text', text }] }
 *   ⇒ 结论：先 await next()，再在 decision.messages 末尾追加。
 *     v4 会话格式拒绝 source.kind='plugin'（报 "format v4 message requires a
 *     producer-owned source kind"），必须用生产者自有 kind（形如 <producer>:<slot>，
 *     参照 dsh-ops 的 'dsh-ops:step-tail'）；也绝不能是 'user'，否则下一轮会被当成
 *     用户提问重新召回。
 *
 * 仍然要在真宿主上确认的（只剩两条）：
 *   1. payload.step 的取值（本文件要求 step===1 才注入；若宿主不提供 step，则退化为"每轮只注入一次"）
 *   2. 消息是否必须自带宿主生成的 id（本文件生成 uuid 形式；若宿主拒绝，改为不传 id）
 *
 * 其余职责：
 *   ① 装配一次：openStore + JudgeClient（进程常驻，不每轮 spawn）
 *   ② payload -> PreStepInput
 *   ③ beforeStep(...) -> 追加合成消息
 *   ④ 永远 fail-open：任何异常都原样返回 decision（02 规格 §2.4「永不抛」）
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../core/store.js';
import { beforeStep, MEMORY_SOURCE_KIND } from './prestep.js';
import { colorForScope, projectPinText, resolveProject, shortProjectName } from '../project/registry.js';
import { buildProjectTree } from '../project/tree.js';
import { captureDecision, recordEpisode } from '../project/episodes.js';
import { registerRememberTool } from '../tools/remember.js';
import {
  registerProjectDeleteTool,
  registerProjectListTool,
  registerProjectSwitchTool,
  registerProjectTool,
} from '../tools/project.js';
// 读路径第二段：按需展开（只读）。注册在 remember/project_register 旁边，
// 不改面板/项目树/提取器触发。
import { registerInspectTool } from '../tools/inspect.js';
import { registerHistoryTool } from '../tools/history.js';
import { recordTurnAttribution, generatePromoteProposals } from '../obs/attrib.js';
import { listPending, approveProposal, rejectProposal, renderProposalsHtml } from '../panel/proposals.js';
import { listMemories, getMemoryDetail, setMemoryPinned, markMemorySuperseded, isLoopbackAddress } from '../panel/memories.js';
import { getGraphBuffers } from '../panel/graph.js';
// 回填：memory_backfill。默认 dry-run（只读）；非 dry-run 只入队，走提取器同一条写路径。
import { registerBackfillTool } from '../tools/backfill.js';
// 环境探针：memory_env 工具（主动查）+ pre-step 的实时环境行（自动带）。两者共用同一份 60s 缓存。
import { registerEnvTool } from '../tools/env.js';
import { warmupEnv } from '../env/probe.js';
import { appendFileSync, mkdirSync } from 'node:fs';
// 后台提取器（P0）：只碰这个公开入口；结果只进 SQLite，绝不写主会话。
import { createExtractRuntime, EXTRACT_INJECT, readEpisodes } from '../extract/index.js';
import { getProviderPreset, PROVIDER_PRESETS } from '../judge/providers.js';
import { HostLlmJudge, listHostLlmProviders, resolveHostLlm } from '../judge/host-llm.js';
import {
  buildEffectiveModelConfig,
  clearModelSettings,
  collectConfigSecretStrings,
  normalizeModelSettingsUpdate,
  readModelSettings,
  safeExtraBodyForGet,
  sanitizeHeadersForGet,
  SettingsValidationError,
  writeModelSettings,
} from '../panel/settings.js';

/**
 * 启动自证：把"加载到哪一步了"写成一行 JSON，落在 _meta/plugin-boot.jsonl。
 *
 * 为什么需要它：这一版在真宿主里出现过两种"完全没反应"——fiber 永远 pending（apply 没被调用），
 * 和 apply 跑了一半就 fail-open。两种现象在界面上都只是"没注入"，没有任何线索。
 * 有了这个文件，"到底跑没跑、卡在哪一步"是可查的，不用猜。
 */
function resolveDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function diag(stage, detail) {
  try {
    // 自测用 CHIMERA_MEMORY_META_DIR 指到临时目录，避免测试写生产 _meta；
    // 生产不设这个变量，行为与旧版一致。
    const dir = process.env.CHIMERA_MEMORY_META_DIR
      || path.join(resolveDshHome(), 'memory', '_meta');
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      path.join(dir, 'plugin-boot.jsonl'),
      JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, stage, ...detail }) + '\n',
      'utf8',
    );
  } catch { /* 诊断自己不许影响主流程 */ }
}

export const name = 'chimera-memory';

// ⚠️ 必须是【字符串数组】，不是 {required, optional}。
//    实机症状：设置里能看到这一行、配置状态"已启用"，但运行状态永远停在"等待依赖"。
//    原因：这个宿主（cordis 分支）按数组读 inject，写对象会被当成"依赖了名为
//    required/optional 的服务"，那两个服务永远不存在 —— 于是 fiber 永远 pending，
//    apply() 一次都不会被调用，trace 自然一行都没有。
//    对照：同 profile 下能跑的插件（dsh-ops）就是 export const inject = ['slots','locale','remote']。
//    我们依赖 webServer 只为了注册面板的只读路由；没有 webServer 的 profile
//    会停在"等待依赖"（桌面 Web 一定有 web-runtime，没问题）。
//
//    P0 后台提取器再需要 host 的 `subagents`（起独立 caller-delivery 子会话）和
//    `tools`（给提取器子会话装执行期 guard）。inject 里缺一个，apply 就永远不跑，
//    所以这里用 EXTRACT_INJECT 统一拼，避免两处口径漂移。
export const inject = [...new Set(['webServer', ...EXTRACT_INJECT])];

diag('module-load', { injectShape: 'array' });

export const DEFAULTS = {
  memoryRoot: null,
  dbPath: null,
  pythonPath: process.env.CHIMERA_JUDGE_PYTHON || process.env.JUDGE_PYTHON ||
    (process.platform === 'win32' ? 'python.exe' : 'python3'),
  /** judge/service.py 的绝对路径；null = 让 client 自己从模块目录向上找 */
  judgeService: null,
  /** 装配后立刻预热判官。false = 不预热（训练占着 GPU 时用，代价是首轮赶不上注入） */
  prewarm: true,
  /**
   * 判官后端（通用可配）：
   *   'cloud' | 'openai' | 'llm' | 内置供应商预设名（opencode-go / deepseek / openrouter / glm / qwen /
   *     xiaomi / moonshot / kimi-coding / siliconflow / volcengine / anthropic / gemini / ollama / vllm / lmstudio 等）
   *   'rerank' | 'http-rerank'   = 任意 HTTP Rerank API（SiliconFlow/Jina/Cohere/vLLM/DashScope/TEI）
   *   'local'                    = 本机 Python Reranker（需自备 Python）
   */
  judgeProvider: 'cloud',
  /** 复用 DSH 主路由：'host'（兼容 'dsh'）；provider/model 由主路由已配置的凭据托管 */
  judgeHostProvider: null,
  judgeHostModel: null,
  /** 可选内置供应商预设覆盖（留空时若 judgeProvider 是预设名或 baseUrl 命中已知域名会自动识别） */
  judgeApiPreset: null,
  /** 协议格式：'auto' | 'openai' | 'anthropic' */
  judgeApiFormat: 'auto',
  judgeApiKeyEnv: 'DEEPSEEK_API_KEY',
  /** 可选直接传 key（留空则从 judgeApiKeyEnv / .credentials.yaml 读取；回环地址可免 key） */
  judgeApiKey: null,
  judgeApiBase: 'https://api.deepseek.com',
  judgeApiModel: 'deepseek-chat',
  judgeApiEffort: null,
  /** 可选自定义附加请求头（例如 { 'x-opencode-session': '...' }），覆盖同名默认头 */
  judgeApiHeaders: null,
  /** 可选自定义附加请求体字段（浅合并到发出的 JSON body，兼容任意网关/模型） */
  judgeApiExtraBody: null,
  /** 是否关闭思考：'auto'（按供应商自动选对应字段）| true | false */
  judgeApiNoThink: 'auto',
  /** 是否发送 response_format: json_object：'auto'（默认发送）| false */
  judgeApiJsonMode: 'auto',
  /** HTTP Rerank 分数空间：'auto' | 'prob' | 'logit' */
  judgeRerankScoreSpace: 'auto',
  /** 判官并发上限（Spec v2 §3.4：默认 3，防并发触发 429） */
  judgeApiConcurrency: 3,
  /**
   * 向量后端（通用可配）：
   *   'http' | 'openai' | 'glm' = 任意 OpenAI 兼容 /embeddings 端点（云端或本地 Ollama/vLLM/TEI）
   *   'local'                   = 本机 Python 嵌入
   *   'none' | 'off'            = 关闭 B 路（保留字面/精确/标签三路）
   */
  embedProvider: 'glm',
  embedDevice: 'cpu',
  /** 可选本地 Python 嵌入模型覆盖；null 时沿用 JudgeClient 默认 */
  embedModel: null,
  /** 任意 OpenAI 兼容嵌入端点（base 到 /embeddings 之前，或直接传完整 .../embeddings URL） */
  embedApiBase: 'https://open.bigmodel.cn/api/paas/v4',
  embedApiModel: 'embedding-2',
  embedApiKeyEnv: 'GLM_API_KEY',
  /** 可选直接传 key（留空则从 embedApiKeyEnv / .credentials.yaml 读取；回环地址可免 key） */
  embedApiKey: null,
  /** 可选内置向量供应商预设覆盖 */
  embedApiPreset: null,
  /** 可选自定义向量请求头 */
  embedApiHeaders: null,
  /** 可选自定义向量请求体字段 */
  embedApiExtraBody: null,
  /** 可选期望维度校验；null = 自动适应任意一致正维度 */
  embedApiDim: null,
  /** 可选请求体 dimensions 参数（供支持降维的模型使用） */
  embedApiDimensions: null,
  /** 向量检索单次超时（必须远小于 prestep 8s 总预算，避免偶发慢请求拖垮整轮注入） */
  embedTimeoutMs: 2500,
  /** 写路径（remember/backfill/审批补向量）单次超时：允许慢于读路径，避免冷启动/大批次误杀但不阻塞落库 */
  embedWriteTimeoutMs: 15000,
  judgeModel: 'Qwen/Qwen3-Reranker-0.6B',
  judgeDevice: 'cuda',
  /** 本地判官权重精度：bf16 在 6GB 上 p95 明显更好；实测真实 1380 对 AUC 0.9396（与 fp32 0.9397 持平） */
  judgeDtype: 'bf16',
  judgeMaxLen: 2048,
  budgetTotal: 1500,
  perSegmentMax: 4,
  judgeThreshold: 0.5,
  /** 运行时校准（logit 空间 z/temperature+bias）：来自 judge-calib 真实语料拟合 */
  judgeCalibration: {
    local: { temperature: 2, bias: -1.4 },
    cloud: { temperature: 1, bias: -1.5 },
    rerank: { temperature: 1, bias: 0 },
  },
  /** 相邻段重叠字数；段数不设上限（A1），由输入长度自然决定 */
  segOverlapChars: 80,
  /** B1：上一轮 user/assistant 上下文总预算（码点） */
  maxContextChars: 400,
  /** Q4：pinned=1 的项目决议栈独立注入（≤300 字，不挤占召回预算） */
  pinnedOn: true,
  commonOn: true,
  writeTrace: true,
  /** trace query 落盘模式：redacted（默认，脱敏）| full | hash_only */
  traceQueryMode: 'redacted',
  deadlineMs: 8000,
  /** 未传或 'auto' 时在 apply 内解析为 os.hostname()；显式 'local' 等原样保留。 */
  hostId: 'auto',
  domains: [],
  /** 面板/项目树本地 HTTP 服务（17890/17891）。自测环境设 false，避免占端口/碰生产面板。 */
  localServers: true,
  /** 面板 HTTP 监听端口（默认 17890；仅沙盒测试覆盖，生产不要改）。 */
  panelPort: 17890,
  /** 面板 API 额外允许的 Origin 精确匹配名单（回环/app/dsh 协议默认放行，不在此列） */
  panelAllowedOrigins: [],
  /**
   * 后台提取器配置（原样透传给 src/extract 的 resolveConfig）。
   *
   * ⚠️ P0 评审修复：默认 **关闭**。只有显式 `extract: true` 或
   *    `extract: {enabled: true, ...}` 才启动提取器；`null`/缺省/false 一律不动。
   *    理由：提取器每轮起一个宿主 LLM 子会话，是一次真实花钱的模型调用；
   *    配置缺省就偷偷开跑是不可接受的（P0 #7）。要打开必须显式写 enabled:true。
   *
   *    关闭时 turn-stopping 仍然会同步补写本轮 assistant/tool 的 episodes
   *    （原始事件台账与提取器开关无关），只是不做 L0 / 不入队。
   */
  extract: false,
  /** 只在 subagent tree 的 root 会话收轮时提取；子代理的中间轮不提取。 */
  extractRootOnly: true,
  /**
   * 成本硬闸门（P0 #6，trigger 侧计数；0 = 不限）：
   *   - extractPerSessionHourly：每 session 每小时最多起几个提取 job（默认 6，docs/28 §4）；
   *   - extractDailyCap：每进程每天最多起几个（默认 40，本地日期；重启清零）；
   *   - extractFailureTrip / extractFailureCooldownMs：连续 N 个 job error → 暂停 N 分钟（默认 3 / 30min）。
   * job status=error 的同一 (session,turn) 不再自动重跑（熔断 + 去重双保险，防止反复烧钱）。
   */
  extractPerSessionHourly: 6,
  extractDailyCap: 40,
  extractFailureTrip: 3,
  extractFailureCooldownMs: 30 * 60_000,
};

/** L0 过滤：够短才跳过；阈值集中在这里，测试直接断言。 */
const EXTRACT_MIN_TURN_CHARS = 12;
/** 确认/寒暄且助手回复也不长时，认为这一轮没有可沉淀内容。 */
const EXTRACT_CONFIRM_MAX_ASSISTANT_CHARS = 200;
const EXTRACT_CONFIRM_RE =
  /^(ok|okay|yes|yep|yeah|sure|go|go on|continue|thanks|thank you|thx|lgtm|好的?|好|行|可以|可|是的?|对|嗯+|哦+|噢+|收到|继续|继续吧|接着|好的继续|谢谢|多谢|辛苦了|没问题|就这样|按你说的|开始吧|开工|冲|去吧|做吧|👍+|👌+)[\s。.!！?？~～]*$/i;
/** 框架块 / 子代理任务提示：不是用户内容，也不该被当成"值得记的知识"。 */
const EXTRACT_FRAME_RE =
  /^\s*(<system-reminder>|<goal_round>|<available_skills>|Current runtime context|Objective:|你在 |你是 |You are |Task:)/i;

/**
 * 后台提取器的 L0 规则（纯函数，零 I/O）。
 *
 * 只决定「这一轮值不值得花一次 LLM」：空轮 / 琐碎轮 / 纯确认轮 / 只剩工具报错的轮直接跳过。
 * 不做打分、不选条目——那些在 src/extract 里（seed + 宿主 LLM）。
 *
 * @param {{turn?: number, userText?: string, assistantText?: string, toolCalls?: number, toolErrors?: number}} input
 * @returns {{skip: boolean, reason: string}}
 */
export function decideExtractTurn(input) {
  const turn = Number(input?.turn ?? 0);
  if (!Number.isFinite(turn) || turn < 1) return { skip: true, reason: 'no-turn' };

  const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const dense = (s) => String(s ?? '').replace(/\s+/g, '');
  const userRaw = squash(input?.userText);
  const userText = EXTRACT_FRAME_RE.test(userRaw) ? '' : userRaw;
  const assistantText = squash(input?.assistantText);
  const toolCalls = Math.max(0, Math.trunc(Number(input?.toolCalls ?? 0)) || 0);
  const toolErrors = Math.max(0, Math.trunc(Number(input?.toolErrors ?? 0)) || 0);

  // ① 空轮：没有用户内容、没有助手内容、也没有工具活动
  if (!userText && !assistantText && toolCalls === 0) return { skip: true, reason: 'empty-turn' };

  // ② 琐碎轮：去掉空白后两边加起来还不够 12 字
  if (dense(userText).length + dense(assistantText).length < EXTRACT_MIN_TURN_CHARS) {
    return { skip: true, reason: 'trivial-turn' };
  }

  // ③ 纯确认/寒暄：用户只说"继续/好的"，助手也没给出实质内容
  if (EXTRACT_CONFIRM_RE.test(userText) && dense(assistantText).length < EXTRACT_CONFIRM_MAX_ASSISTANT_CHARS) {
    return { skip: true, reason: 'confirmation-only' };
  }

  // ④ 只剩工具报错：助手没有解释，工具调用全部失败 —— 没有可沉淀的知识
  if (!assistantText && toolCalls > 0 && toolErrors === toolCalls) {
    return { skip: true, reason: 'tool-error-only' };
  }

  return { skip: false, reason: '' };
}

// ================================================================ 本轮 episode 补写（P0 #3）
//
// turn-stopping 必须自己补「本轮 assistant 文本 + tool 摘要」：
//   pre-step 只写「本轮 user + 上一轮 assistant」，本轮 assistant 要等下一轮
//   pre-step 才补上。所以 turn-stopping 不补的话，L0 看到的 assistant 永远是空的
//   （短提问 + 长回答会被判成 trivial-turn 直接跳过），seed 也缺当前轮。
//
// 补写 hash 必须与 pre-step 完全一致：sha1('assistant\n' + messageId + '\n' + text)，
// 由 episodes 的 UNIQUE(session_id,turn,role,hash) 保证下一轮 pre-step 不会重复写。
// 全部同步、纯 CPU；任何失败只落 trace，绝不抛给宿主。

/** 单条 assistant episode 的文本上限（实测回答 ≤1.2 万字；超长只截存储，hash 仍按原文算）。 */
const MAX_TURN_ASSISTANT_CHARS = 20_000;
/** 单条 tool 摘要的文本上限（seed 侧还会按 role 再截）。 */
const MAX_TURN_TOOL_CHARS = 2_000;

function sha1Hex(s) {
  return createHash('sha1').update(String(s)).digest('hex');
}

/** message.content → 纯文本（只取 text 块；reasoning / tool-call 不算回答）。 */
function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text')
    .map((b) => String(b.text ?? ''))
    .join('');
}

function squashText(s, max) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

/**
 * 从 session events 里取出「这一轮产出的东西」（纯函数、零 I/O、永不抛）。
 *
 * 事件形状（实机核实，session.v4.jsonl）：
 *   assistant/message { data: { turn, step, message: { id, role:'assistant', content:[...] } } }
 *   tool/call         { data: { turn, step, callId, name, arguments } }
 *   tool/result       { data: { turn, step, message: { toolCallId, content, isError } } }
 *
 * 返回：
 *   assistant: [{messageId, step, text}]                              每条 assistant/message 一行
 *   tools:     [{callId, name, argsDigest, text, isError, hasResult}]  每个 tool/call 一行（结果摘要并入）
 *   toolCalls / toolErrors：只给 L0 的 tool-error-only 判定用。⚠️ 按 call 计，
 *   不能再把 tool/call 和 tool/result 各算一次（旧实现会把 1 次失败算成 calls=2/errors=1，
 *   于是「只剩工具报错」规则永远不成立）。
 */
export function collectTurnEvents(events, turn) {
  const assistant = [];
  const calls = new Map();
  const order = [];
  let toolErrors = 0;
  const wantTurn = Number(turn);
  try {
    for (const ev of Array.isArray(events) ? events : []) {
      const data = ev?.data ?? {};
      // 事件轮号在 data.turn（实机）；个别宿主版本只给 ev.turn，做个兜底
      if (Number(data?.turn ?? ev?.turn) !== wantTurn) continue;
      if (ev?.type === 'assistant/message') {
        const message = data?.message ?? {};
        // ⚠️ 不做 trim：pre-step/captureDecision 存的是 text 块原样拼接（join('')），
        //    这里一旦 trim，hash 就和下一轮 pre-step 对不上 → 会重复写一条 episode。
        const text = messageText(message);
        if (!text.trim()) continue; // 只有 reasoning/tool-call 的步骤不算文本回答
        assistant.push({
          messageId: String(message.id ?? data?.messageId ?? ''),
          step: Number.isFinite(data?.step) ? Number(data.step) : null,
          text,
        });
      } else if (ev?.type === 'tool/call') {
        const callId = String(data?.callId ?? data?.message?.id ?? '');
        if (!callId || calls.has(callId)) continue;
        const name = String(data?.name ?? data?.toolName ?? 'tool');
        const argsText = typeof data?.arguments === 'string' ? data.arguments : JSON.stringify(data?.arguments ?? '');
        calls.set(callId, {
          callId,
          name,
          argsText,
          argsDigest: sha1Hex(argsText),
          resultText: '',
          isError: false,
          hasResult: false,
        });
        order.push(callId);
      } else if (ev?.type === 'tool/result') {
        const message = data?.message ?? {};
        const callId = String(message?.toolCallId ?? data?.callId ?? message?.source?.callId ?? '');
        const isError = message?.isError === true || (data?.error !== undefined && data?.error !== null);
        if (isError) toolErrors += 1;
        const entry = callId ? calls.get(callId) : undefined;
        if (entry) {
          entry.hasResult = true;
          entry.isError = isError;
          entry.resultText = messageText(message);
        }
      }
    }
  } catch {
    return { assistant: [], tools: [], toolCalls: 0, toolErrors: 0 };
  }
  const tools = order.map((callId) => {
    const c = calls.get(callId);
    const head = c.name + ' ' + squashText(c.argsText, 300);
    const tail = c.hasResult
      ? '→ ' + (c.isError ? 'ERROR' : 'OK') + ': ' + squashText(c.resultText, 600)
      : '→ (no result)';
    return {
      callId: c.callId,
      name: c.name,
      argsDigest: c.argsDigest,
      isError: c.hasResult ? c.isError : null,
      hasResult: c.hasResult,
      text: (head + '\n' + tail).slice(0, MAX_TURN_TOOL_CHARS),
    };
  });
  return { assistant, tools, toolCalls: order.length, toolErrors };
}

// ================================================================ 成本闸门（P0 #6）
//
// 计数放在模块级：宿主会把插件 apply 两次，计数必须跨实例共享；
// 「每进程每天」按本地日期、进程重启清零（宁可少跑，不失控）。
const TRIGGER_HOUR_MS = 60 * 60_000;
const triggerGuards = {
  /** sessionId -> 已入队 job 的毫秒时间戳（只保留最近 1 小时） */
  hourly: new Map(),
  /** 进程内当日已入队 job 数（本地日期） */
  daily: { day: '', count: 0 },
  /** 连续失败熔断：连续 N 个 job error → 暂停 cooldown */
  failure: { consecutive: 0, pausedUntil: 0 },
};

function localDayKey(now) {
  const d = new Date(now);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function pruneHourly(sessionId, now) {
  const kept = (triggerGuards.hourly.get(sessionId) || []).filter((t) => t > now - TRIGGER_HOUR_MS);
  if (kept.length > 0) triggerGuards.hourly.set(sessionId, kept);
  else triggerGuards.hourly.delete(sessionId);
  return kept;
}

/** 自测专用：清空进程级闸门计数（生产不要调，会把当日成本计数清零）。 */
export function resetExtractTriggerGuards() {
  triggerGuards.hourly.clear();
  triggerGuards.daily = { day: '', count: 0 };
  triggerGuards.failure = { consecutive: 0, pausedUntil: 0 };
}

/** 入队前检查：熔断 > 每 session 每小时 > 每进程每天。0 = 不限。 */
export function evaluateTriggerBudget(config, sessionId, now = Date.now()) {
  const failure = triggerGuards.failure;
  if (failure.pausedUntil > now) {
    return { ok: false, reason: 'circuit-open', retryInMs: failure.pausedUntil - now };
  }
  const hourlyLimit = Math.trunc(Number(config?.extractPerSessionHourly ?? 0)) || 0;
  if (hourlyLimit > 0) {
    const used = pruneHourly(sessionId, now).length;
    if (used >= hourlyLimit) return { ok: false, reason: 'session-hourly-cap', limit: hourlyLimit, used };
  }
  const dailyLimit = Math.trunc(Number(config?.extractDailyCap ?? 0)) || 0;
  if (dailyLimit > 0) {
    const today = localDayKey(now);
    if (triggerGuards.daily.day !== today) triggerGuards.daily = { day: today, count: 0 };
    if (triggerGuards.daily.count >= dailyLimit) {
      return { ok: false, reason: 'daily-cap', limit: dailyLimit, used: triggerGuards.daily.count };
    }
  }
  return { ok: true, reason: '' };
}

/** 入队成功后记账（只有真正起 job 才消耗额度；duplicate/inflight 不消耗）。 */
export function noteTriggerAccepted(sessionId, now = Date.now()) {
  const kept = pruneHourly(sessionId, now);
  kept.push(now);
  triggerGuards.hourly.set(sessionId, kept);
  const today = localDayKey(now);
  if (triggerGuards.daily.day !== today) triggerGuards.daily = { day: today, count: 0 };
  triggerGuards.daily.count += 1;
}

/**
 * job 结算后记账：success 清零连续失败，error 累加；达到阈值 → 熔断 cooldown。
 * cancelled/duplicate 不算失败（用户中断、幂等命中都不是路由/输出坏）。
 */
export function noteTriggerOutcome(config, result, now = Date.now()) {
  const failure = triggerGuards.failure;
  if (result?.kind === 'success') {
    failure.consecutive = 0;
    return { tripped: false };
  }
  if (result?.kind !== 'error') return { tripped: false };
  failure.consecutive += 1;
  const threshold = Math.trunc(Number(config?.extractFailureTrip ?? 0)) || 0;
  if (threshold > 0 && failure.consecutive >= threshold) {
    const cooldown = Math.max(0, Math.trunc(Number(config?.extractFailureCooldownMs ?? 0)) || 0);
    failure.pausedUntil = now + cooldown;
    const consecutive = failure.consecutive;
    failure.consecutive = 0; // 冷却结束后重新计数
    return { tripped: true, consecutive, pausedUntil: failure.pausedUntil };
  }
  return { tripped: false, consecutive: failure.consecutive };
}

/** 提取器总开关：默认关；只有显式 `extract:true` 或 `extract:{enabled:true}` 才开。 */
export function isExtractEnabled(raw) {
  if (raw === true) return true;
  if (raw && typeof raw === 'object') return raw.enabled === true;
  return false;
}

let nextMsgSeq = 0;
/** 面板专用小 HTTP 服务（模块级，进程内只起一次；插件热重载不重复占端口） */
let panelServer = null;
let panelPayloadRef = null;
/**
 * 取「当前活跃实例的 store」。
 *
 * 为什么需要它：面板/项目树的小服务只在第一个 apply 里创建一次，闭包捕获的是
 * **那个实例的 `store` 变量**。实例被 dispose 后 `store=null`，而 pre-step 的
 * self-heal 会重开一个新的 store —— 于是召回照常、面板却全空
 * （2026-12-03 实测：/turn 返回 stats.injected=3 但 items=[]，/project-tree 500
 *  "Cannot read properties of null (reading 'database')"）。
 * 每个 apply 刷新这个 getter，面板永远读当前实例。
 */
let storeGetter = null;
// ui-spec1: panel API (/memories, pin, supersede) + 17891 merged into 17890.
/** 项目树只读服务（17891，和召回面板 17890 分开，互不影响） */
let projectTreeServer = null;
function makeId() {
  nextMsgSeq += 1;
  return 'chimera-' + Date.now().toString(36) + '-' + nextMsgSeq;
}

/** 从 payload 里尽量稳地取会话/工作区/轮号 */
function locate(payload) {
  const agent = payload?.agent;
  const session = agent?.session;
  const sessionId = String(session?.id ?? agent?.id ?? 'unknown');
  const cwd = session?.header?.cwd ?? session?.cwd ?? agent?.cwd ?? null;
  const turn = Number.isFinite(payload?.turn) ? Number(payload.turn) : undefined;
  const step = Number.isFinite(payload?.step) ? Number(payload.step) : undefined;
  return { sessionId, cwd, turn, step };
}

/** 宿主每轮追加的"框架文本"，不是用户在说话；拿它当召回查询等于瞎找。 */
const BOILERPLATE_RE = /^\s*(<system-reminder>|Current runtime context|<available_skills>|<goal_round>|Objective:)/i;

function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    // ① 插件自己注入的那条也是 role:'user' —— 绝不能再被当成用户提问召回一次
    if (String(m?.source?.kind ?? '').startsWith('plugin')) continue;
    const parts = Array.isArray(m.content) ? m.content : [];
    const text = parts.filter((p) => p && p.type === 'text').map((p) => String(p.text ?? '')).join('\n');
    if (!text.trim()) continue;
    // ② 实锤：真宿主里最后一条 user 往往是 <system-reminder> 或 Current runtime context，
    //    于是召回被"框架文本"驱动，每轮只出常识层（trace 里 query 就是这个样子）。
    if (BOILERPLATE_RE.test(text)) { diag('skip-boilerplate', { head: text.slice(0, 40) }); continue; }
    return text;
  }
  return '';
}

/** 框架消息 / plugin 注入：不是用户在说话，B1 上下文必须剥掉 */
function isFrameworkMessage(m) {
  if (!m) return true;
  const k = String((m.source && m.source.kind) || '');
  if (k.startsWith('plugin:')) return true;
  if (k === 'runtime-context' || k === 'skill-catalog' || k === 'time-context' || k === 'subagent-settled') {
    return true;
  }
  const text = messageText(m);
  return text !== '' && BOILERPLATE_RE.test(text);
}

/** 有效字数：只数字母/数字/CJK，用来判断"这条用户话是不是太短、需要上上轮" */
function effectiveCharCount(s) {
  if (typeof s !== 'string') return 0;
  const m = s.match(/[\p{L}\p{N}]/gu);
  return m ? m.length : 0;
}

/**
 * 实例序号：同一个插件在一个进程里会被 apply 【不止一次】。
 *
 * 实测（宿主启动 15:49:40~41）：apply-start 出现了两次，只隔 1ms；
 * 而 hook-registered 只有一次。之后第一轮对话时钩子却在报
 * "disabled-or-not-ready, ready:false" —— 说明【被 dispose 的那个实例】的监听还活着，
 * 它的状态已经被 close() 清掉，于是永远不注入。这就是"插件已启用但不工作"的真因。
 */
let instanceSeq = 0;

export function apply(ctx, rawConfig) {
  const mySeq = ++instanceSeq;
  const rawCfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const baseConfig = { ...DEFAULTS, ...rawCfg };
  // 零配置默认值：未传 dbPath（且未显式置 false）时自动落到 <DSH_HOME>/memory/index.sqlite。
  if (rawCfg.dbPath !== false && (baseConfig.dbPath === null || baseConfig.dbPath === undefined || baseConfig.dbPath === '')) {
    baseConfig.memoryRoot = baseConfig.memoryRoot || path.join(resolveDshHome(), 'memory');
    baseConfig.dbPath = path.join(baseConfig.memoryRoot, 'index.sqlite');
  }
  // hostId 跨设备兜底：未传/'auto' → 本机名；显式值（含 'local'）原样保留。
  if (!baseConfig.hostId || baseConfig.hostId === 'auto') {
    try { baseConfig.hostId = os.hostname() || 'local'; } catch { baseConfig.hostId = 'local'; }
  }
  // 模型配置优先级：DEFAULTS < cordis.patch.yml(rawCfg) < 面板保存的 _meta/model-settings.json。
  // settings 文件只影响模型相关字段；DB/路径/端口等仍在 baseConfig 固定，且绝不写回 cordis 文件。
  const initialModelSettings = readModelSettings(baseConfig.memoryRoot);
  let modelOverrides = { ...initialModelSettings.overrides };
  let modelSettingsError = initialModelSettings.error || null;
  const resolveEffectiveConfig = () => buildEffectiveModelConfig(baseConfig, rawCfg, modelOverrides);
  let config = resolveEffectiveConfig();
  if (modelSettingsError) diag('model-settings-read', { ok: false, msg: modelSettingsError });
  diag('apply-start', {
    hasRawConfig: Object.keys(rawCfg).length > 0,
    rawConfigKeys: Object.keys(rawCfg),
    dbPath: config.dbPath ? 'set' : 'MISSING',
    judgeProvider: config.judgeProvider,
    ctxHasOn: typeof ctx?.on === 'function',
  });
  diag('apply-start', {
    hasRawConfig: Object.keys(rawCfg).length > 0,
    rawConfigKeys: Object.keys(rawCfg),
    dbPath: config.dbPath ? 'set' : 'MISSING',
    judgeProvider: config.judgeProvider,
    ctxHasOn: typeof ctx?.on === 'function',
    ctxHasEffect: typeof ctx?.effect === 'function',
  });
  let store = null;
  let client = null;
  // /health 诊断：最近一次判官/向量调用错误摘要（脱敏截断；成功清零）
  let lastJudgeError = '';
  let lastEmbedError = '';
  let ready = false;
  let disabled = false;
  /** 让面板/项目树始终拿到本实例（最新 apply）的 store，而不是首次 apply 的闭包。 */
  storeGetter = () => store;
  let lastTurn = -1;
  /** 会话历史长度快照：message 数显著回退 => 宿主做过上下文压缩（无侵入启发式） */
  const lastHistoryLen = new Map();
  /** 同会话已注入的 (memId -> rev)：rev 未变不重复注入；压缩/升版后放行 */
  const injectedRevBySession = new Map();
  /** 面板路由的 disposer；close 时摘掉，避免热重载后重复注册 */
  let routeOff = null;

  const optCtx = {
    ...config,
    commonOn: config.commonOn !== false,
    envOn: config.envOn !== false,
    // 跨项目借阅：本轮 query 命中别的项目 >=3 条时临时放行（只读，不改绑定）。
    borrowOn: config.borrowProjects !== false,
  };

  // ① 装配（失败不阻断宿主，只是本轮起不注入）
  try {
    if (!config.dbPath) throw new Error('config.dbPath 未配置（需要绝对路径）');
    if (config.memoryRoot) mkdirSync(config.memoryRoot, { recursive: true });
    store = openStore(config.dbPath, config.memoryRoot ? { memoryRoot: config.memoryRoot } : undefined);
    // 判官延迟加载：首次注入时才 spawn，避免拖慢启动
    // 环境探针预热：异步跑一次（不阻塞 apply），结果进 60s 缓存，供 pre-step 的 peekEnv 读。
    // 没有这一步，pekEnv 永远是 null，环境行就永远不出现（2026-11-27 接线的关键）。
    if (config.envOn !== false) {
      warmupEnv({
        hostId: config.hostId,
        pythonPath: config.pythonPath,
        repoPath: config.repoPath,
        memoryRoot: config.memoryRoot,
      }).catch(() => {});
    }
    ready = true;
  } catch (err) {
    diag('store-open-failed', { msg: String(err?.message ?? err).slice(0, 300) });
    disabled = true;
    ctx?.logger?.warn?.('[chimera-memory] 装配失败，本轮起不注入: ' + String(err?.message ?? err));
  }

  // ================================================================ 后台提取器（P0）
  //
  // 口径（lead 2026-11-20）：**显式启用后**，L0 通过就为每一轮起一个独立
  // caller-delivery 宿主会话做 LLM 提取；没有 L1/L2/stage gate；结果只写 SQLite +
  // _meta/extract-trace.jsonl，**不向主会话写任何消息**（不 append 事件、
  // 不发 send_message、turn-stopping 不返回内容）。
  //
  // ⚠️ P0 #7 修复：默认 **关闭**（DEFAULTS.extract=false），profile 里不写 extract
  //    就完全不起子会话、不花钱；要开必须在 profile config 里显式写
  //    `extract: {enabled: true}`（或 extract:true）。
  //
  // 这里只做四件事：
  //   ① 装配 runtime（懒装配：store 被 self-heal 换掉后仍拿到活的 store）；
  //   ② agent/turn-stopping 里先同步补写本轮 assistant/tool episodes（与开关无关）；
  //   ③ 再跑 L0（纯 CPU）+ 成本闸门，通过就 enqueue 并【立即 return】；
  //   ④ 在 agent/pre-step 里对提取器自己的子会话直接放行（否则召回文本会污染 JSON）。
  let extractRuntime = null;
  /** 装配失败的原因（只记一次，避免每轮重试刷 trace） */
  let extractInitError = null;

  function extractMetaRoot() {
    try {
      const root = config.memoryRoot || (config.dbPath ? path.dirname(String(config.dbPath)) : null);
      return root ? path.join(root, '_meta') : null;
    } catch {
      return null;
    }
  }

  /** 提取器诊断：只落 _meta/extract-trace.jsonl，永不抛、永不进对话。 */
  function diagExtract(stage, detail) {
    if (config.writeTrace === false) return;
    try {
      const dir = extractMetaRoot();
      if (!dir) return;
      mkdirSync(dir, { recursive: true });
      appendFileSync(
        path.join(dir, 'extract-trace.jsonl'),
        JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, stage, ...(detail || {}) }) + '\n',
        'utf8',
      );
    } catch { /* 诊断自己不许影响主流程 */ }
  }

  /** 插件 config -> src/extract 的 ExtractConfig patch（未给的键走 extract 模块默认）。 */
  function extractRuntimeConfig() {
    const raw = config.extract && typeof config.extract === 'object' ? config.extract : {};
    // 能走到装配就说明 trigger 已确认「显式启用」；把 enabled 固定成 true，
    // 避免 extract 模块自己的默认值（或 raw 里漏写）再把开关解成 off。
    const patch = { ...raw, enabled: true };
    if (config.hostId !== undefined && patch.hostId === undefined) patch.hostId = String(config.hostId);
    return patch;
  }

  /** 懒装配提取器 runtime（幂等；失败只记一次，返回 null 表示本轮不提取）。 */
  function ensureExtractRuntime() {
    if (extractRuntime) return extractRuntime;
    if (extractInitError) return null;
    if (!store || !ready) return null;
    // P0 #7：默认关闭。只有显式 extract:true / {enabled:true} 才装配提取器。
    if (!isExtractEnabled(config.extract)) {
      extractInitError = 'disabled-by-default';
      return null;
    }
    const subagents = ctx && ctx.subagents ? ctx.subagents : null;
    if (!subagents || typeof subagents.startActivation !== 'function') {
      extractInitError = 'no-subagents';
      diag('extract-runtime', { ok: false, why: 'no-subagents' });
      return null;
    }
    try {
      extractRuntime = createExtractRuntime({
        ctx,
        store,
        subagents,
        config: extractRuntimeConfig(),
        diag: diagExtract,
        // Reconciler 的 Read-Before-Write 向量召回 + 新写入补向量：复用常驻 embed 客户端
        // （GLM HTTP；judgeProvider=cloud 时 ensureClient 的 embed 走 GLM）。
        embedClient: {
          embed: async (texts, opts) => {
            const c = await ensureClient();
            if (!c || typeof c.embed !== 'function') throw new Error('NO_EMBED_METHOD');
            return c.embed(texts, opts);
          },
          embedModel: resolvedEmbedModelName(config),
          embedWriteTimeoutMs: Number.isFinite(config.embedWriteTimeoutMs) && config.embedWriteTimeoutMs > 0
            ? config.embedWriteTimeoutMs : 15000,
        },
      });
      diag('extract-runtime', {
        ok: true,
        guardInstalled: extractRuntime.guardInstalled,
        enabled: extractRuntime.config.enabled,
        providers: extractRuntime.config.providerOrder,
        label: extractRuntime.config.label,
        rootOnly: config.extractRootOnly !== false,
      });
      // 有界、幂等关闭；cordis 4 的 effect(callback) 立即执行 callback，返回值当 disposer。
      if (typeof ctx.effect === 'function') {
        try {
          ctx.effect(() => () => { try { void extractRuntime?.dispose?.(); } catch { /* ignore */ } });
        } catch (e) {
          diag('extract-runtime', { ok: false, why: 'effect', msg: String(e?.message ?? e).slice(0, 200) });
        }
      }
    } catch (e) {
      extractRuntime = null;
      extractInitError = String(e?.message ?? e).slice(0, 300);
      diag('extract-runtime', { ok: false, msg: extractInitError });
    }
    return extractRuntime;
  }

  /** 自愈：turn-stopping 也要能拿到活 store（插件可能在这一轮中途才加载）。 */
  function ensureStoreReady() {
    if (ready && store) return true;
    if (disabled || !config.dbPath) return false;
    try {
      store = openStore(config.dbPath, config.memoryRoot ? { memoryRoot: config.memoryRoot } : undefined);
      ready = true;
      diag('self-heal', { ok: true, where: 'turn-stopping' });
      return true;
    } catch (e) {
      diag('self-heal', { ok: false, where: 'turn-stopping', msg: String(e?.message ?? e).slice(0, 200) });
      return false;
    }
  }

  /**
   * 把本轮 assistant / tool 摘要补写进 episodes（同步、append-only、幂等）。
   *
   * ⚠️ assistant 的 hash 必须与 pre-step / captureDecision 完全一致：
   *    sha1('assistant\n' + messageId + '\n' + text)
   * 否则下一轮 pre-step 会为同一条回答再写一行（episodes 的 UNIQUE 键含 hash）。
   * tool 走 docs/28 §13.2 的 sha1('tool\n' + callId + '\n' + name + '\n' + argsDigest)。
   */
  function persistTurnEpisodes({ sessionId, turn, cwd, current }) {
    const written = { assistant: 0, tool: 0 };
    if (!store || !current) return written;
    const baseMeta = { cwd: cwd ?? null, source: 'turn-stopping' };
    for (const a of current.assistant || []) {
      const full = String(a.text ?? '');
      if (!full.trim()) continue;
      const truncated = full.length > MAX_TURN_ASSISTANT_CHARS;
      const rowId = recordEpisode(store, {
        sessionId,
        turn,
        role: 'assistant',
        kind: 'message',
        // 超长只截「存储」，hash 仍按原文算 —— 否则下一轮 pre-step 对不上，会多写一行
        text: truncated ? full.slice(0, MAX_TURN_ASSISTANT_CHARS) : full,
        hash: sha1Hex('assistant\n' + String(a.messageId ?? '') + '\n' + full),
        meta: {
          ...baseMeta,
          messageId: a.messageId || null,
          step: a.step ?? null,
          ...(truncated ? { truncated: true } : {}),
        },
      });
      if (rowId !== null) written.assistant += 1;
    }
    for (const t of current.tools || []) {
      const rowId = recordEpisode(store, {
        sessionId,
        turn,
        role: 'tool',
        kind: 'tool_call',
        text: t.text,
        toolName: t.name,
        hash: sha1Hex('tool\n' + t.callId + '\n' + t.name + '\n' + t.argsDigest),
        meta: { ...baseMeta, callId: t.callId, isError: t.isError, hasResult: t.hasResult },
      });
      if (rowId !== null) written.tool += 1;
    }
    return written;
  }

  /** 某 (session,turn) 最近一条 job 的 status；读不到返回 ''。 */
  function latestJobStatus(sessionId, turn) {
    if (!store) return '';
    try {
      const row = store.database
        .prepare(
          'SELECT status FROM extract_job WHERE session_id = ? AND turn_to = ? ORDER BY created_at DESC, id DESC LIMIT 1',
        )
        .get(sessionId, turn);
      return row ? String(row.status ?? '') : '';
    } catch {
      return '';
    }
  }

  /**
   * `agent/turn-stopping` 的全部逻辑：同步、纯 CPU、不 await 任何网络/LLM。
   *
   * 顺序（P0 #3 / #6 / #7 修复后）：
   *   ① 同步把【本轮】assistant 文本 + tool 摘要补写进 episodes（与提取器开关无关）；
   *   ② 提取器未显式启用 → 到此结束（只留事件台账，不做 L0、不入队）；
   *   ③ 读窗口 episodes + 本轮事件 → L0（L0 必须看到本轮 assistant/tool，不只是历史）；
   *   ④ 成本闸门：熔断 > 每 session 每小时 > 每进程每天 > 同 turn 已 error 不重跑；
   *   ⑤ 通过就 enqueue，立即 return；job 的 done 只挂 trace/熔断回调（fire-and-forget）。
   */
  function handleTurnStopping(payload) {
    const agent = payload?.agent;
    if (!agent) return;

    const runtime = ensureExtractRuntime();

    // 防递归：提取器自己的子会话收轮绝不再触发提取，也不往它的 episodes 里写东西
    // （启用提取时 runtime 一定在；未启用时进程内不存在提取器子会话）。
    if (runtime) {
      try {
        if (runtime.isExtractorAgent(agent)) return;
      } catch { /* 身份判定失败按普通会话处理（fail-open） */ }
    }

    const sessionId = String(
      agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id ?? '',
    );
    const turn = Number(payload?.turn);
    if (!sessionId || sessionId === 'unknown' || !Number.isFinite(turn) || turn < 1) {
      diag('extract-skip', { reason: 'no-turn', sessionId, turn: payload?.turn ?? null });
      return;
    }

    if (!ensureStoreReady()) {
      diag('extract-skip', { sessionId, turn, reason: 'store-not-ready' });
      return;
    }

    // ① 本轮 episode 台账：默认关闭提取时也要留（否则 L0 / seed / 证据永远缺当前轮）。
    const cwd = agent?.session?.header?.cwd ?? agent?.session?.cwd ?? agent?.cwd ?? null;
    let current = { assistant: [], tools: [], toolCalls: 0, toolErrors: 0 };
    try {
      const events = typeof agent?.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : [];
      current = collectTurnEvents(events, turn);
      const written = persistTurnEpisodes({ sessionId, turn, cwd, current });
      if (written.assistant > 0 || written.tool > 0) {
        diag('turn-episode-persist', { sessionId, turn, assistant: written.assistant, tool: written.tool });
      }
    } catch (e) {
      diag('turn-episode-error', { sessionId, turn, msg: String(e?.message ?? e).slice(0, 200) });
    }

    // ①.5 A_cited / 软负例 / C_reused（与提取器开关无关；只写 memory_feedback/proposal，不改记忆/不注入主会话）
    try {
      const replyText = current.assistant.map((a) => a.text).join('\n');
      if (replyText) {
        const rootDir = config.memoryRoot || (config.dbPath ? path.dirname(String(config.dbPath)) : '');
        const traceFile = rootDir ? path.join(rootDir, '_meta', 'trace.jsonl') : '';
        const attr = traceFile
          ? recordTurnAttribution(store, traceFile, { sessionId, turn, replyText })
          : { cited: [], softNegative: [], inspected: [] };
        const promote = generatePromoteProposals(store);
        if (attr.cited.length || attr.softNegative.length || promote.created.length) {
          diag('attrib-turn', {
            sessionId, turn,
            cited: attr.cited, softNegative: attr.softNegative.length,
            promoted: promote.created.map((x) => x.memoryId),
          });
        }
      }
    } catch (e) {
      diag('attrib-turn-error', { sessionId, turn, msg: String(e?.message ?? e).slice(0, 200) });
    }

    // ② 提取器未启用（默认）或装配失败：台账已写，到这里结束。
    if (!runtime) return;

    if (payload?.signal && payload.signal.aborted) {
      diag('extract-skip', { sessionId, turn, reason: 'turn-aborted' });
      return;
    }

    // 只提取主会话（subagent tree root）；子代理的中间轮没有独立项目语义，
    // 提取它只会制造噪音和重复成本。判定失败时不阻断（宁可多提一次）。
    if (config.extractRootOnly !== false) {
      try {
        const subagents = ctx && ctx.subagents;
        if (subagents && typeof subagents.rootOf === 'function' && subagents.rootOf(agent) !== agent) {
          diag('extract-skip', { sessionId, turn, reason: 'subagent-turn' });
          return;
        }
      } catch { /* rootOf 不可用：继续 */ }
    }

    // ③ L0：窗口 episodes 里包含 ① 刚补写的本轮 assistant/tool；即使用户原话那行
    //    还没落库，只要本轮有内容也不算「空轮」（user 仍优先取已落库的 pre-step 原文）。
    const windowTurns = Math.max(1, Math.trunc(Number(runtime.config.recentTurns) || 8));
    const turnFrom = Math.max(1, turn - windowTurns + 1);
    let rows = [];
    try {
      rows = readEpisodes(store, { sessionId, turnFrom, turnTo: turn, maxEpisodes: 400 });
    } catch (e) {
      diag('extract-skip', { sessionId, turn, reason: 'episode-read-failed', msg: String(e?.message ?? e).slice(0, 200) });
      return;
    }
    const turnRows = rows.filter((r) => Number(r?.turn) === turn);
    if (turnRows.length === 0) {
      diag('extract-skip', { sessionId, turn, reason: 'not-persisted' });
      return;
    }

    // L0 只看「这一轮」：assistant 优先用刚读到的事件（权威、不受 DB 写失败影响），
    // 事件读不到才退回刚落库的行。上一轮的 assistant 不参与本轮是否值得提取的判定。
    const assistantText = current.assistant.length > 0
      ? current.assistant.map((a) => a.text).join('\n')
      : turnRows.filter((r) => r.role === 'assistant').map((r) => r.text).join('\n');
    const l0 = decideExtractTurn({
      turn,
      userText: turnRows.filter((r) => r.role === 'user').map((r) => r.text).join('\n'),
      assistantText,
      toolCalls: current.toolCalls,
      toolErrors: current.toolErrors,
    });
    if (l0.skip) {
      diag('extract-skip', { sessionId, turn, reason: l0.reason });
      return;
    }

    // ④ 成本闸门：熔断 → 每 session 每小时 → 每进程每天 → 同 turn 已 error 不重跑。
    //    （P0 #6；job status error 不允许在后续 turn-stopping 里被反复重试烧钱。）
    const budget = evaluateTriggerBudget(config, sessionId);
    if (!budget.ok) {
      diag('extract-skip', {
        sessionId,
        turn,
        reason: budget.reason,
        limit: budget.limit ?? null,
        used: budget.used ?? null,
        retryInMs: budget.retryInMs ?? null,
      });
      return;
    }
    if (latestJobStatus(sessionId, turn) === 'error') {
      diag('extract-skip', { sessionId, turn, reason: 'job-error-no-retry' });
      return;
    }

    // ⑤ 同步入队，绝不 await：turn-stopping 是 serial，等 job 会卡死主轮。
    const outcome = runtime.enqueueTurn({
      sessionId,
      turn,
      turnFrom,
      turnTo: turn,
      parentAgent: agent,
      signal: payload?.signal,
      trigger: 'turn',
    });
    if (outcome.accepted) noteTriggerAccepted(sessionId);
    diag('extract-enqueued', {
      sessionId,
      turn,
      accepted: outcome.accepted,
      jobId: outcome.jobId,
      reason: outcome.reason ?? null,
      episodes: turnRows.length,
    });
    try {
      Promise.resolve(outcome.done).then((r) => {
        diag('extract-done', {
          sessionId,
          turn,
          jobId: r?.jobId ?? outcome.jobId,
          kind: r?.kind ?? null,
          written: r?.written ?? 0,
          candidates: r?.candidates ?? 0,
          inputEpisodes: r?.inputEpisodes ?? 0,
          reason: r?.reason ?? null,
        });
        const circuit = noteTriggerOutcome(config, r);
        if (circuit.tripped) {
          diag('extract-circuit-trip', {
            sessionId,
            turn,
            consecutive: circuit.consecutive,
            pausedUntil: new Date(circuit.pausedUntil).toISOString(),
          });
        }
      }, () => { /* done 永不 reject；这里只是兜底 */ });
    } catch { /* ignore */ }
  }

  // ---- 面板只读路由：GET /api/chimera-memory/turn?turn=N（或 last=1）----
  // 只返回本轮 trace 里的候选/判官分/注入状态；不暴露 SQL、不接受任意路径。
  function panelPayload(turnNo, sessionId) {
    const root = config.memoryRoot || (config.dbPath ? path.dirname(String(config.dbPath)) : null);
    if (!root) return { ok: false, error: 'NO_ROOT' };
    const traceFile = path.join(root, '_meta', 'trace.jsonl');
    let lines = [];
    try {
      lines = readFileSync(traceFile, 'utf8').trim().split(/\r?\n/);
    } catch {
      return { ok: false, error: 'NO_TRACE' };
    }
    let rec = null;
    let fallback = null;
    const wantSession = String(sessionId || '');
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const r = JSON.parse(lines[i]);
        // 多会话/子代理同 turn 时不能只看 turn：先按 sessionId 过滤。
        // 没有 sessionId 的旧 trace 行不再参与“有 session 的请求”，否则旧 turn 1 会串到当前面板。
        if (wantSession) {
          if (!r.sessionId) continue;
          if (String(r.sessionId) !== wantSession) continue;
        }
        if (!fallback) fallback = r;
        if (!Number.isFinite(turnNo) || r.turn === turnNo) {
          rec = r;
          break;
        }
      } catch { /* 跳过坏行 */ }
    }
    // 面板是挂在已完成 turn 上的；历史 turn 没 trace 时回退该会话最近一条，
    // 避免整条面板消失，也避免串到别的会话。
    if (!rec) rec = fallback;
    if (!rec) return { ok: false, error: 'NO_TURN' };

    const items = [];
    const seen = new Set();
    const injected = Array.isArray(rec.injected) ? rec.injected : [];
    const injectedIds = new Set(injected.map((x) => x && x.id).filter(Boolean));
    const cutIds = new Set(Array.isArray(rec.judgeCut) ? rec.judgeCut : []);
    const dedupedIds = new Set((Array.isArray(rec.deduped) ? rec.deduped : []).map((x) => x && x.id).filter(Boolean));
    const push = (id, extra) => {
      if (!id || seen.has(id)) return;
      const s = storeGetter ? storeGetter() : null;
      const row = s ? s.get(id) : null;
      if (!row) return;
      seen.add(id);
      const scope = String(row.scope || '');
      const scopeLabel = scope === 'global' ? 'Global' : shortProjectName(s, row.scope_key);
      const scopeColor = colorForScope(row.scope_key);
      items.push({
        id,
        title: row.title,
        summary: row.summary,
        layer: row.layer,
        state: row.state,
        scope,
        scopeLabel,
        scopeColor,
        path: row.body_path ? path.join(root, row.body_path) : null,
        ...extra,
      });
    };
    for (const c of Array.isArray(rec.candidates) ? rec.candidates : []) {
      if (!c || !c.id) continue;
      const p = rec.judgeScores && Object.prototype.hasOwnProperty.call(rec.judgeScores, c.id) ? rec.judgeScores[c.id] : null;
      push(c.id, {
        score: p,
        retrieval: typeof c.score === 'number' ? c.score : null,
        status: injectedIds.has(c.id) ? 'injected' : cutIds.has(c.id) ? 'cut' : dedupedIds.has(c.id) ? 'deduped' : 'candidate',
        routes: Array.isArray(c.routes) ? c.routes : [],
      });
    }
    for (const inj of injected) {
      if (!inj || !inj.id) continue;
      const p = inj.segment === 'common'
        ? null
        : (rec.judgeScores && Object.prototype.hasOwnProperty.call(rec.judgeScores, inj.id) ? rec.judgeScores[inj.id] : (typeof inj.score === 'number' ? inj.score : null));
      push(inj.id, {
        score: p,
        retrieval: null,
        status: inj.segment === 'common' ? 'common' : 'injected',
        routes: [],
      });
    }
    return {
      ok: true,
      turn: rec.turn,
      query: rec.query,
      seg: rec.seg,
      items,
      stats: {
        candidates: Array.isArray(rec.candidates) ? rec.candidates.length : 0,
        injected: injected.length,
        budgetUsed: rec.budgetUsed,
        budgetTotal: rec.budgetTotal,
      },
    };
  }

  function registerPanelRoute() {
    const web = (ctx && ctx.webServer) || (typeof ctx?.get === 'function' ? ctx.get('webServer') : null);
    if (!web || typeof web.register !== 'function') {
      diag('panel-route', { ok: false, why: 'no-webServer' });
      return;
    }
    try {
      routeOff = web.register({
        kind: 'exact',
        path: '/dsh-chimera-memory/turn',
        handler: (request, response) => {
          try {
            if (request.method !== 'GET') {
              response.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
              response.end('{"ok":false,"error":"METHOD"}');
              return;
            }
            const u = new URL(request.url || '/', 'http://local');
            const raw = u.searchParams.get('turn');
            const n = raw === null || raw === '' ? Number.NaN : Number(raw);
            const sess = u.searchParams.get('sessionId') || '';
            const payload = panelPayload(Number.isFinite(n) && n > 0 ? n : Number.NaN, sess);
            response.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            });
            response.end(JSON.stringify(payload));
          } catch (e) {
            try {
              response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
              response.end(JSON.stringify({ ok: false, error: String(e?.message ?? e) }));
            } catch { /* ignore */ }
          }
        },
      });
      diag('panel-route', { ok: true });
    } catch (e) {
      diag('panel-route', { ok: false, msg: String(e?.message ?? e).slice(0, 300) });
    }
  }
  registerPanelRoute();

  // ---- 面板数据：插件自己的 127.0.0.1 小服务 ----
  // 为什么不用宿主 webServer：插件热重载注册的路由会被 SPA 兜底吃掉（404）；
  // 这个服务独立于宿主路由，只读本地 trace，绑 127.0.0.1，跨源只允许 GET。
  function ensurePanelHttp() {
    panelPayloadRef = (turnNo, sessionId) => panelPayload(turnNo, sessionId || '');
    if (panelServer) return;
    const panelPort = Number.isInteger(config.panelPort) && config.panelPort > 0 && config.panelPort <= 65535
      ? config.panelPort : 17890;
    // 热重载自愈：同一进程里旧模块实例的 17890 监听不会自动释放，会撞 EADDRINUSE。
    // 用进程级 global 记住当前监听，新实例启动前先关旧实例（只关本进程的，不碰别的进程）。
    try {
      const prev = globalThis.__chimeraPanelServer;
      if (prev && prev !== panelServer && typeof prev.close === 'function') {
        try { prev.close(); } catch { /* ignore */ }
        globalThis.__chimeraPanelServer = null;
        diag('panel-http', { ok: true, note: 'closed previous instance listener' });
      }
    } catch { /* ignore */ }
    // 旧模块闭包里的监听（热重载前代码未写 global）变量已不可达；从进程活动句柄里按端口关掉本进程的 17890。
    try {
      const handles = typeof process._getActiveHandles === 'function' ? process._getActiveHandles() : [];
      for (const h of handles) {
        try {
          if (h && typeof h.address === 'function' && typeof h.close === 'function') {
            const a = h.address();
            if (a && (a.port === 17890 || a.port === 17891 || a.port === panelPort)) {
              h.close();
              diag('panel-http', { ok: true, note: 'closed orphan listener on ' + a.port });
            }
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    // Origin 白名单：无 Origin（本机 CLI/curl）放行但仍受回环+CSRF 约束；有 Origin 仅放行回环
    // http(s)、app://、dsh:// 与 config.panelAllowedOrigins 精确匹配；null/file:// 等一律拒绝。
    function isAllowedPanelOrigin(origin, extraOrigins) {
      if (origin === undefined || origin === null || String(origin).trim() === '') return true;
      const o = String(origin).trim();
      if (o.toLowerCase() === 'null') return false;
      if (Array.isArray(extraOrigins) && extraOrigins.includes(o)) return true;
      try {
        const u = new URL(o);
        const proto = u.protocol.toLowerCase();
        if (proto === 'http:' || proto === 'https:') {
          if (u.username !== '' || u.password !== '') return false;
          const h = u.hostname.toLowerCase();
          return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
        }
        if (proto === 'dsh-app:') {
          const h = u.hostname.toLowerCase();
          return h === 'app' || h === 'shell';
        }
        return proto === 'app:' || proto === 'dsh:';
      } catch { return false; }
    }
    const readJsonBody = (request) => new Promise((resolve) => {
      let raw = '';
      try {
        request.on('data', (chunk) => { if (raw.length < 65536) raw += String(chunk); });
        request.on('end', () => { try { const j = raw.trim() === '' ? {} : JSON.parse(raw); resolve(j && typeof j === 'object' ? j : {}); } catch { resolve({}); } });
        request.on('error', () => resolve({}));
      } catch { resolve({}); }
    });
    try {
      const server = createServer(async (request, response) => {
        const originRaw = request.headers ? request.headers.origin : undefined;
        const origin = Array.isArray(originRaw) ? originRaw[0] : originRaw;
        const originAllowed = isAllowedPanelOrigin(origin, config.panelAllowedOrigins);
        response.setHeader('vary', 'Origin');
        response.setHeader('cache-control', 'no-store');
        const originForbidden = () => {
          response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
          response.end('{"ok":false,"error":"ORIGIN_FORBIDDEN"}');
        };
        // 当带 Origin 时，以严格的 Origin 白名单为准（DSH Desktop 的 dsh-app://app 及 localhost:<port>
        // 请求 127.0.0.1:17890 会被浏览器标为 Sec-Fetch-Site: cross-site；恶意来源仍由 originAllowed 拦下）。
        // 无 Origin 时仍拦 cross-site，防止 <img>/<script>/导航等无 Origin 跨站请求。
        if (!origin && String((request.headers && request.headers['sec-fetch-site']) || '').toLowerCase() === 'cross-site') {
          originForbidden();
          return;
        }
        if (!originAllowed) {
          originForbidden();
          return;
        }
        if (origin) {
          response.setHeader('access-control-allow-origin', String(origin));
          response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
          response.setHeader('access-control-allow-headers', 'accept, content-type, x-chimera-client');
        }
        if (request.method === 'OPTIONS') {
          response.writeHead(204);
          response.end();
          return;
        }
        if (request.method !== 'GET' && request.method !== 'POST') {
          response.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
          response.end('{"ok":false,"error":"METHOD"}');
          return;
        }
        try {
          const u = new URL(request.url || '/', 'http://local');
          // 所有本地面板 API 仅接受回环地址（127.0.0.1 / ::1 / ::ffff:127.0.0.1）。
          if (!isLoopbackAddress(request.socket && request.socket.remoteAddress)) {
            response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
            response.end('{"ok":false,"error":"LOCALHOST_ONLY"}');
            return;
          }
          // CSRF：所有变更类 POST 必须带 x-chimera-client: 1 自定义头（跨源表单/预检无法伪造）；
          // 只读 POST（如 /graph）不走此门，仍按路由规则回 405。
          const isMutationPost = request.method === 'POST' && (
            /^\/memories\/[^/]+\/(pin|supersede)$/.test(u.pathname)
            || /^\/proposals\/[^/]+\/(approve|reject)$/.test(u.pathname)
            || u.pathname === '/settings/models'
            || u.pathname === '/settings/models/test'
            || u.pathname === '/settings/models/reset');
          if (isMutationPost && String(request.headers['x-chimera-client'] || '') !== '1') {
            response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
            response.end('{"ok":false,"error":"CSRF_HEADER_REQUIRED"}');
            return;
          }
          // ---- 模型设置：读取（脱敏）/ 保存热生效 / 测试连接 / 重置为配置文件默认 ----
          if (u.pathname === '/settings/models' || u.pathname === '/settings/models/test' || u.pathname === '/settings/models/reset') {
            await handleModelSettingsRequest(request, response, u, readJsonBody);
            return;
          }
          // ---- Q1 极简审批页：GET /proposals（HTML）+ POST /proposals/:id/approve|reject ----
          if (u.pathname === '/proposals' || u.pathname.startsWith('/proposals/')) {
            const s = storeGetter ? storeGetter() : null;
            if (!s) {
              response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
              response.end('{"ok":false,"error":"NO_STORE"}');
              return;
            }
            if (u.pathname === '/proposals' && request.method === 'GET') {
              response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
              response.end(renderProposalsHtml(listPending(s)));
              return;
            }
            const m = u.pathname.match(/^\/proposals\/([^/]+)\/(approve|reject)$/);
            if (m && request.method === 'POST') {
              const addr = String(request.socket?.remoteAddress || '');
              if (!(addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1')) {
                response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
                response.end('{"ok":false,"error":"LOCALHOST_ONLY"}');
                return;
              }
              const id = decodeURIComponent(m[1]);
              const writeClient = await ensureClient().catch(() => null);
              const result = m[2] === 'approve'
                ? approveProposal(s, id, {
                    embed: async (texts, o) => {
                      const c = writeClient || await ensureClient();
                      if (!c || typeof c.embed !== 'function') throw new Error('NO_EMBED_METHOD');
                      return c.embed(texts, o);
                    },
                    embedModel: writeClient && typeof writeClient.embedModel === 'string' ? writeClient.embedModel : undefined,
                    embedTimeoutMs: writeClient && Number.isFinite(writeClient.embedWriteTimeoutMs) ? writeClient.embedWriteTimeoutMs : undefined,
                    onEmbedError: (e) => diag('proposal-embed-failed', { id, msg: sanitizeErrText(e) }),
                  })
                : rejectProposal(s, id);
              response.writeHead(result.ok ? 200 : 409, { 'content-type': 'application/json; charset=utf-8' });
              response.end(JSON.stringify(result));
              return;
            }
            response.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
            response.end('{"ok":false,"error":"METHOD_OR_PATH"}');
            return;
          }
          // GET 走只读路由；POST 仅放行 /memories/:id/pin|supersede（人工操作，见下）。
          if (request.method !== 'GET' && !(request.method === 'POST' && /^\/memories\/[^/]+\/(pin|supersede)$/.test(u.pathname))) {
            response.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
            response.end('{"ok":false,"error":"METHOD"}');
            return;
          }
          // 同端口同时服务项目树：新 GUI 的 CSP 可能只放行 17890，不放行后加的 17891。
          if (u.pathname === '/project-tree') {
            const num = (name) => {
              const raw = u.searchParams.get(name);
              if (raw === null || raw === '') return undefined;
              const n = Number(raw);
              return Number.isFinite(n) ? n : undefined;
            };
            const s = storeGetter ? storeGetter() : null;
            if (!s) {
              response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
              response.end('{"ok":false,"error":"NO_STORE"}');
              return;
            }
            const payload = buildProjectTree(s, {
              key: u.searchParams.get('key') || null,
              sessionId: u.searchParams.get('sessionId') || null,
              evidence: num('evidence'),
              text: num('text'),
            });
            response.writeHead(payload.ok === true ? 200 : 404, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify(payload));
            return;
          }
          // ---- 面板：项目记忆列表 / 详情 / 人工钉选 / 人工标过时（仅本机；走 Store 权威写入口） ----
          if (u.pathname === '/memories' || u.pathname.startsWith('/memories/')) {
            const s = storeGetter ? storeGetter() : null;
            if (!s) {
              response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
              response.end('{"ok":false,"error":"NO_STORE"}');
              return;
            }
            if (u.pathname === '/memories' && request.method === 'GET') {
              const payload = listMemories(s, {
                sessionId: u.searchParams.get('sessionId') || '',
                projectKey: u.searchParams.get('projectKey') || '',
                state: u.searchParams.get('state') || 'active',
                pinned: u.searchParams.get('pinned') || '',
                q: u.searchParams.get('q') || '',
                limit: Number(u.searchParams.get('limit') || 300),
              });
              response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
              response.end(JSON.stringify(payload));
              return;
            }
            const dm = u.pathname.match(/^\/memories\/([^/]+)$/);
            if (dm && request.method === 'GET') {
              const r = getMemoryDetail(s, decodeURIComponent(dm[1]));
              response.writeHead(r.ok ? 200 : 404, { 'content-type': 'application/json; charset=utf-8' });
              response.end(JSON.stringify(r));
              return;
            }
            const pm = u.pathname.match(/^\/memories\/([^/]+)\/(pin|supersede)$/);
            if (pm && request.method === 'POST') {
              const body = await readJsonBody(request);
              const id = decodeURIComponent(pm[1]);
              const result = pm[2] === 'pin'
                ? setMemoryPinned(s, id, body.pinned === 0 || body.pinned === 1 ? Number(body.pinned) : undefined)
                : markMemorySuperseded(s, id, typeof body.reason === 'string' ? body.reason : undefined);
              response.writeHead(result.ok ? 200 : 409, { 'content-type': 'application/json; charset=utf-8' });
              response.end(JSON.stringify(result));
              return;
            }
            response.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
            response.end('{"ok":false,"error":"METHOD_OR_PATH"}');
            return;
          }
          // Q1：待审提案只读计数/清单（红点用；绝不进主会话上下文；附 title/summary/scope/mutability 供抽屉渲染）。
          if (u.pathname === '/pending') {
            const s = storeGetter ? storeGetter() : null;
            if (!s) {
              response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
              response.end('{"ok":false,"error":"NO_STORE"}');
              return;
            }
            try {
              const rows = listPending(s);
              const items = rows.map((r) => {
                let p = {};
                try { p = JSON.parse(String(r.payload_json || '{}')) || {}; } catch { p = {}; }
                const next = (p && (p.next || p.proposed)) || {};
                const title = String(next.title ?? p.title ?? '').trim();
                const summary = String(next.summary ?? p.summary ?? '').trim();
                const scope = String(next.scope ?? (r.op === 'PROMOTE_GLOBAL' ? 'global' : 'project'));
                const mutability = String(next.mutability ?? p.mutability ?? '');
                // 归属会话：新提案落库时带 sessionId；旧提案退化为从 evidence episodeId 推断（episodes.session_id）。
                let sid = String(p.sessionId ?? p.session_id ?? '').trim();
                if (sid === '') {
                  try {
                    const ev = Array.isArray(next.evidence) ? next.evidence : (Array.isArray(p.evidence) ? p.evidence : []);
                    const epId = ev.length > 0 ? Number(ev[0].episodeId ?? ev[0].episode_id) : Number.NaN;
                    if (Number.isFinite(epId)) {
                      const er = s.database.prepare('SELECT session_id FROM episodes WHERE id = ?').get(epId);
                      sid = String(er?.session_id ?? '').trim();
                    }
                  } catch { sid = ''; }
                }
                return { ...r, title, summary, scope, mutability, payload: p, sessionId: sid, projectKey: String(p.projectKey ?? '') };
              });
              response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
              response.end(JSON.stringify({ ok: true, count: items.length, items }));
            } catch (e) {
              response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
              response.end(JSON.stringify({ ok: false, error: String(e?.message ?? e).slice(0, 160) }));
            }
            return;
          }
          // ---- 只读诊断 GET /health（回环+Origin 校验已在上方统一通过；只回配置摘要与布尔 keyConfigured，绝不回显 key 值） ----
          if (u.pathname === '/health') {
            if (request.method !== 'GET') {
              response.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
              response.end('{"ok":false,"error":"METHOD"}');
              return;
            }
            const s = storeGetter ? storeGetter() : null;
            let activeCount = 0;
            if (s) {
              try {
                const r = s.database.prepare("SELECT COUNT(*) AS c FROM memories WHERE state = 'active'").get();
                activeCount = Number(r?.c ?? 0) || 0;
              } catch { activeCount = 0; }
            }
            const judgeHostMode = isJudprovHost(config);
            const judgeLocal = String(config.judgeProvider || '').toLowerCase() === 'local';
            const judgeKeyInfo = judgeHostMode
              ? { keyConfigured: true, keyHint: 'DSH 主路由托管认证' }
              : (judgeLocal ? { keyConfigured: true, keyHint: '本机 Python 模型' } : describeApiKey(config, 'judge'));
            const embedNone = isEmbedDisabled(config);
            const embedLocal = !embedNone && String(config.embedProvider ?? '').toLowerCase() === 'local';
            const embedKeyInfo = embedNone
              ? { keyConfigured: false, keyHint: '已关闭向量检索' }
              : (embedLocal ? { keyConfigured: true, keyHint: '本机 Python 嵌入' } : describeApiKey(config, 'embed'));
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({
              ok: true,
              version: '1.2.0',
              judge: {
                provider: judgeHostMode ? 'host' : (String(config.judgeProvider || 'cloud') === 'http-rerank' ? 'rerank' : config.judgeProvider),
                ...(judgeHostMode ? {
                  hostProvider: config.judgeHostProvider || '',
                  hostModel: config.judgeHostModel || '',
                  hostLlmAvailable: !!resolveHostLlm(ctx),
                } : {}),
                model: judgeHostMode ? String(config.judgeHostModel || '') : (judgeLocal ? String(config.judgeModel || '') : String(config.judgeApiModel || '')),
                baseUrl: judgeHostMode ? ('dsh://llm/' + String(config.judgeHostProvider || '')) : (judgeLocal ? '' : String(config.judgeApiBase || '')),
                keyConfigured: judgeKeyInfo.keyConfigured,
                keyHint: judgeKeyInfo.keyHint,
                lastError: lastJudgeError || null,
              },
              embed: {
                provider: embedNone ? 'none' : (embedLocal ? 'local' : config.embedProvider),
                model: embedNone ? '' : (embedLocal ? String(config.embedModel || 'Qwen/Qwen3-Embedding-0.6B') : String(config.embedApiModel || '')),
                baseUrl: embedNone || embedLocal ? '' : String(config.embedApiBase || ''),
                keyConfigured: embedKeyInfo.keyConfigured,
                keyHint: embedKeyInfo.keyHint,
                lastError: lastEmbedError || null,
              },
              store: { ready: !!s, activeCount },
            }));
            return;
          }
          // ---- UI Spec v2：只读图谱 GET /graph（回环校验已在上方统一通过；gzip 按 Accept-Encoding） ----
          if (u.pathname === '/graph') {
            if (request.method !== 'GET') {
              response.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
              response.end('{"ok":false,"error":"METHOD"}');
              return;
            }
            const s = storeGetter ? storeGetter() : null;
            if (!s) {
              response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
              response.end('{"ok":false,"error":"NO_STORE"}');
              return;
            }
            try {
              const incRaw = String(u.searchParams.get('includeSuperseded') || '');
              const bufs = getGraphBuffers(s, {
                sessionId: u.searchParams.get('sessionId') || '',
                includeSuperseded: incRaw === '1' || incRaw === 'true',
                projectKey: u.searchParams.get('projectKey') || undefined,
              });
              const acceptEncoding = String((request.headers && request.headers['accept-encoding']) || '');
              if (/(^|[\s,])gzip([\s,]|\b)/i.test(acceptEncoding) || /\bgzip\b/i.test(acceptEncoding)) {
                response.writeHead(200, {
                  'content-type': 'application/json; charset=utf-8',
                  'content-encoding': 'gzip',
                  'vary': 'Origin, Accept-Encoding',
                  'content-length': String(bufs.gzip.length),
                });
                response.end(bufs.gzip);
              } else {
                response.writeHead(200, {
                  'content-type': 'application/json; charset=utf-8',
                  'content-length': String(bufs.plain.length),
                });
                response.end(bufs.plain);
              }
            } catch (e) {
              response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
              response.end(JSON.stringify({ ok: false, error: String(e?.message ?? e).slice(0, 160) }));
            }
            return;
          }
          if (u.pathname !== '/turn') {
            response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
            response.end('{"ok":false,"error":"NOT_FOUND"}');
            return;
          }
          const raw = u.searchParams.get('turn');
          const n = raw === null || raw === '' ? Number.NaN : Number(raw);
          const payload = panelPayloadRef
            ? panelPayloadRef(Number.isFinite(n) && n > 0 ? n : Number.NaN, u.searchParams.get('sessionId') || '')
            : { ok: false, error: 'NO_PAYLOAD' };
          response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify(payload));
        } catch (e) {
          try {
            response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ ok: false, error: String(e?.message ?? e) }));
          } catch { /* ignore */ }
        }
      });
      server.on('error', (e) => {
        diag('panel-http', { ok: false, msg: String(e?.message ?? e).slice(0, 200) });
        panelServer = null;
        if (globalThis.__chimeraPanelServer === server) globalThis.__chimeraPanelServer = null;
      });
      server.listen(panelPort, '127.0.0.1', () => diag('panel-http', { ok: true, port: panelPort }));
      panelServer = server;
      globalThis.__chimeraPanelServer = server;
      try {
        process.once('exit', () => { try { panelServer?.close(); } catch { /* ignore */ } });
      } catch { /* ignore */ }
    } catch (e) {
      diag('panel-http', { ok: false, msg: String(e?.message ?? e).slice(0, 200) });
      panelServer = null;
    }
  }
  // 本地只读服务：生产默认开；自测（localServers:false）不占端口、不碰生产面板。
  if (config.localServers !== false) ensurePanelHttp();
  else diag('panel-http', { ok: false, why: 'disabled-by-config' });

  // 17891 已合并进 17890（/project-tree 同端口提供）；不再监听 17891，旧监听由 ensurePanelHttp 的孤儿句柄清理关闭。
  if (config.localServers !== false) diag('project-tree-http', { ok: true, note: 'merged into 17890; 17891 not listened' });

  // 显式沉淀工具：remember。工具定义进程级只注册一次；deps 每次 apply 更新。
  try {
    registerRememberTool(ctx, {
      getStore: () => store,
      getClient: () => ensureClient(),
      diag,
    });
  } catch (e) {
    diag('tool-register', { ok: false, name: 'remember', msg: String(e?.message ?? e).slice(0, 200) });
  }
  try {
    registerProjectTool(ctx, { getStore: () => store, diag });
  } catch (e) {
    diag('tool-register', { ok: false, name: 'project_register', msg: String(e?.message ?? e).slice(0, 200) });
  }
  // 项目切换：把已声明的另一个项目绑到当前会话（写侧由主 agent 判断后显式调用）。
  try {
    registerProjectSwitchTool(ctx, { getStore: () => store, diag });
  } catch (e) {
    diag('tool-register', { ok: false, name: 'project_switch', msg: String(e?.message ?? e).slice(0, 200) });
  }
  // 项目清单（只读）：让会话自己整理归档时先看到可选项目。
  try {
    registerProjectListTool(ctx, { getStore: () => store, diag });
  } catch (e) {
    diag('tool-register', { ok: false, name: 'project_list', msg: String(e?.message ?? e).slice(0, 200) });
  }
  // 项目软删（只归档空项目；有记忆/会话会拒绝）。
  try {
    registerProjectDeleteTool(ctx, { getStore: () => store, diag });
  } catch (e) {
    diag('tool-register', { ok: false, name: 'project_delete', msg: String(e?.message ?? e).slice(0, 200) });
  }
  // 读路径：memory_inspect 按需展开（只读；默认只回正文+证据引文，不吐整段 episode）。
  // 与 remember/project_register 并列注册；面板/项目树/提取器触发的接线保持原样。
  try {
    registerInspectTool(ctx, { getStore: () => store, diag });
    registerHistoryTool(ctx, { getStore: () => store, diag });
  } catch (e) {
    diag('tool-register', { ok: false, name: 'memory_inspect', msg: String(e?.message ?? e).slice(0, 200) });
  }
  // 回填：memory_backfill（与上面三个工具并列）。默认 dry-run 只读；非 dry-run 只调
  // runtime.enqueueTurn({trigger:'backfill', window, projectKey})，与 turn 触发同一条写路径，
  // 本工具不写库、不碰主会话。runtime 懒装配：extract 关闭时返回 null，工具回 ok:false。
  try {
    registerBackfillTool(ctx, {
      getStore: () => store,
      getRuntime: () => ensureExtractRuntime(),
      diag,
    });
  } catch (e) {
    diag('tool-register', { ok: false, name: 'memory_backfill', msg: String(e?.message ?? e).slice(0, 200) });
  }
  // 环境接口：memory_env（只读实时探针）。与上面四个工具并列；能力来自 src/env/probe.ts 的缓存。
  // 这就是 environment 层"可探事实不写记忆、需要时直接读"的那一半。
  try {
    registerEnvTool(ctx, { getHostId: () => config.hostId, diag });
  } catch (e) {
    diag('tool-register', { ok: false, name: 'memory_env', msg: String(e?.message ?? e).slice(0, 200) });
  }

  function isLoopbackBaseUrl(u) {
    try {
      const h = new URL(String(u || '')).hostname.toLowerCase();
      return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
    } catch { return false; }
  }
  function resolvedEmbedModelName(cfg) {
    const raw = !cfg || cfg.embedProvider === false ? 'none' : String(cfg.embedProvider ?? 'glm').toLowerCase();
    if (raw === 'http' || raw === 'openai' || raw === 'glm' || !!getProviderPreset(raw)) {
      return `${raw}:${cfg.embedApiModel || 'embedding-2'}`;
    }
    if (raw === 'none' || raw === 'off' || raw === '') return 'none';
    return `local:${cfg.embedModel || 'Qwen/Qwen3-Embedding-0.6B'}`;
  }
  function sanitizeErrText(e, cfgOverride) {
    // 先脱敏、后截断：错误文本可能恰好在 key 中间被截断，若先 slice(0,200) 则完整 key 匹配失败、
    // 会把 key 的前缀泄漏到 /health.lastError 或 diag。这里先替换完整/URL 编码 key，再处理
    // 截断边界上残留的 key 前缀（消息末尾）或后缀（消息开头），最后统一截到 200 字。
    let msg = String((e && e.message) || e || '');
    const scfg = cfgOverride && typeof cfgOverride === 'object' ? cfgOverride : config;
    try {
      const secrets = [
        ...collectConfigSecretStrings(scfg),
        resolveApiKey(scfg.judgeApiKeyEnv, scfg.judgeApiKey),
        resolveApiKey(scfg.embedApiKeyEnv, scfg.embedApiKey),
      ];
      for (const k of secrets) {
        if (!k) continue;
        const variants = [k, encodeURIComponent(k)];
        for (const v of variants) {
          if (v && v.length >= 4) msg = msg.split(v).join('***');
        }
        for (let n = k.length - 1; n >= 8; n--) {
          const pre = k.slice(0, n);
          if (msg.endsWith(pre)) { msg = msg.slice(0, -n) + '***'; break; }
        }
        for (let n = k.length - 1; n >= 8; n--) {
          const suf = k.slice(k.length - n);
          if (msg.startsWith(suf)) { msg = '***' + msg.slice(n); break; }
        }
      }
    } catch { /* ignore */ }
    return msg.slice(0, 200);
  }
  function noteJudgeError(e, cfgOverride) { try { lastJudgeError = sanitizeErrText(e, cfgOverride); } catch { /* ignore */ } }
  function noteEmbedError(e, cfgOverride) { try { lastEmbedError = sanitizeErrText(e, cfgOverride); } catch { /* ignore */ } }

  /** 从配置直传、环境变量或 DSH 凭据文件里取 key（不把 key 写进 patch/仓库） */
  function resolveApiKey(envName, directKey) {
    if (typeof directKey === 'string' && directKey.trim() !== '') return directKey.trim();
    if (!envName || typeof envName !== 'string') return '';
    const keyName = envName.trim();
    if (!keyName) return '';
    // 兼容用户把 OpenCode Go 的凭据存成 OPENCODE_GO_API_KEY（标准预设名仍是 OPENCODE_API_KEY）。
    const keyAliases = keyName === 'OPENCODE_API_KEY' ? ['OPENCODE_GO_API_KEY'] : [];
    let fromEnv = process.env && process.env[keyName];
    for (const alias of keyAliases) {
      if (!fromEnv && process.env && process.env[alias]) fromEnv = process.env[alias];
    }
    if (fromEnv) return String(fromEnv);
    try {
      const text = readFileSync(path.join(resolveDshHome(), '.credentials.yaml'), 'utf8');
      let m = text.match(new RegExp('^\\s*' + keyName + '\\s*:\\s*(\\S+)\\s*$', 'm'));
      for (const alias of keyAliases) {
        if (m) break;
        m = text.match(new RegExp('^\\s*' + alias + '\\s*:\\s*(\\S+)\\s*$', 'm'));
      }
      if (m) return m[1].replace(/["']/g, '');
    } catch {}
    return '';
  }

  function describeApiKey(cfg, prefix) {
    const envName = String(cfg[prefix + 'ApiKeyEnv'] || '').trim();
    const direct = cfg[prefix + 'ApiKey'];
    const directSet = typeof direct === 'string' && direct.trim() !== '';
    let resolved = '';
    try { resolved = resolveApiKey(envName, direct); } catch { resolved = ''; }
    const keyConfigured = resolved !== '';
    const apiKeySource = directSet ? 'stored' : (keyConfigured ? 'env' : 'none');
    const keyHint = directSet
      ? '已保存自定义密钥'
      : (envName ? envName + (keyConfigured ? '（已配置）' : '（未配置）') : '本机免 Key');
    return { keyConfigured, apiKeySource, keyHint };
  }

  function isJudprovHost(cfg) {
    const k = String(cfg.judgeProvider || 'cloud').toLowerCase();
    return k === 'host' || k === 'dsh';
  }
  function isEmbedDisabled(cfg) {
    const raw = cfg.embedProvider === false ? 'none' : String(cfg.embedProvider ?? 'glm').toLowerCase();
    return raw === 'none' || raw === 'off' || raw === '';
  }

  let hostModelsCache = null;
  async function getHostModelListing(refresh) {
    if (!refresh && hostModelsCache && Date.now() - hostModelsCache.at < 10000) return hostModelsCache.data;
    let data;
    try {
      data = await listHostLlmProviders(resolveHostLlm(ctx), { timeoutMs: 3000 });
    } catch (e) {
      data = { available: false, error: sanitizeErrText(e), providers: [] };
    }
    if (data && Array.isArray(data.providers)) {
      data = {
        ...data,
        ...(data.error ? { error: sanitizeErrText(data.error) } : {}),
        providers: data.providers.map((p) => (
          p && typeof p.error === 'string' && p.error !== ''
            ? { ...p, error: sanitizeErrText(p.error) }
            : p
        )),
      };
    }
    hostModelsCache = { at: Date.now(), data };
    return data;
  }

  /**
   * 按给定配置装配一套独立的判官/向量客户端（不触碰全局 client）。
   * 生产 ensureClient() 用它；设置页“测试连接”也用它，带 trackErrors:false 和 prewarm:false。
   */
  async function buildClientForConfig(cfg, options = {}) {
    const trackErrors = options.trackErrors !== false;
    const allowWarmup = options.prewarm !== false;
    const judgeKind = String(cfg.judgeProvider || 'cloud').toLowerCase();
    const isHostJudge = judgeKind === 'host' || judgeKind === 'dsh';
    const isRerankJudge = judgeKind === 'rerank' || judgeKind === 'http-rerank';
    const isLlmJudge = !isHostJudge && !isRerankJudge && (
      judgeKind === 'cloud' || judgeKind === 'openai' || judgeKind === 'llm' || !!getProviderPreset(judgeKind)
    );
    const embedRaw = cfg.embedProvider === false ? 'none' : String(cfg.embedProvider ?? 'glm').toLowerCase();
    const isHttpEmbed = embedRaw === 'http' || embedRaw === 'openai' || embedRaw === 'glm' || !!getProviderPreset(embedRaw);
    const isNoEmbed = embedRaw === 'none' || embedRaw === 'off' || embedRaw === '';
    const judgeTimeoutMs = options.testTimeoutMs !== undefined ? options.testTimeoutMs : (cfg.deadlineMs || 6000);
    const judgeHeaders = cfg.judgeApiHeaders && typeof cfg.judgeApiHeaders === 'object'
      ? cfg.judgeApiHeaders : undefined;
    const judgeExtraBody = cfg.judgeApiExtraBody && typeof cfg.judgeApiExtraBody === 'object'
      ? cfg.judgeApiExtraBody : undefined;
    const judgePreset = cfg.judgeApiPreset || (getProviderPreset(judgeKind) ? judgeKind : undefined);
    const recordJudgeErr = (e) => { if (trackErrors) noteJudgeError(e, cfg); };
    const clearJudgeErr = () => { if (trackErrors) lastJudgeError = ''; };
    const recordEmbedErr = (e) => { if (trackErrors) noteEmbedError(e, cfg); };
    const clearEmbedErr = () => { if (trackErrors) lastEmbedError = ''; };

    // ── 1) 装配判官 ──
    let scorer = null;
    let localJudgeClient = null;
    if (isHostJudge) {
      scorer = new HostLlmJudge({
        llm: resolveHostLlm(ctx),
        provider: typeof cfg.judgeHostProvider === 'string' ? cfg.judgeHostProvider : '',
        model: typeof cfg.judgeHostModel === 'string' ? cfg.judgeHostModel : '',
        timeoutMs: judgeTimeoutMs,
        maxConcurrency: Number.isFinite(Number(cfg.judgeApiConcurrency)) ? Number(cfg.judgeApiConcurrency) : 3,
      });
    } else if (isLlmJudge) {
      const { LlmJudge } = await import('../judge/llm.js');
      const apiKey = resolveApiKey(cfg.judgeApiKeyEnv, cfg.judgeApiKey);
      scorer = new LlmJudge({
        ...(apiKey ? { apiKey } : {}),
        baseUrl: cfg.judgeApiBase,
        model: cfg.judgeApiModel,
        ...(judgePreset ? { preset: String(judgePreset) } : {}),
        ...(cfg.judgeApiFormat ? { apiFormat: cfg.judgeApiFormat } : {}),
        ...(judgeHeaders ? { headers: judgeHeaders } : {}),
        ...(judgeExtraBody ? { extraBody: judgeExtraBody } : {}),
        ...(cfg.judgeApiEffort ? { effort: String(cfg.judgeApiEffort) } : {}),
        noThink: cfg.judgeApiNoThink ?? 'auto',
        jsonMode: cfg.judgeApiJsonMode ?? 'auto',
        maxConcurrency: cfg.judgeApiConcurrency,
        timeoutMs: judgeTimeoutMs,
      });
    } else if (isRerankJudge) {
      const { HttpRerankJudge } = await import('../judge/rerank-http.js');
      const apiKey = resolveApiKey(cfg.judgeApiKeyEnv, cfg.judgeApiKey);
      scorer = new HttpRerankJudge({
        ...(apiKey ? { apiKey } : {}),
        baseUrl: String(cfg.judgeApiBase || ''),
        ...(cfg.judgeApiModel ? { model: String(cfg.judgeApiModel) } : {}),
        ...(judgePreset ? { preset: String(judgePreset) } : {}),
        ...(judgeHeaders ? { headers: judgeHeaders } : {}),
        ...(judgeExtraBody ? { extraBody: judgeExtraBody } : {}),
        scoreSpace: cfg.judgeRerankScoreSpace ?? 'auto',
        maxConcurrency: cfg.judgeApiConcurrency,
        timeoutMs: judgeTimeoutMs,
      });
    } else {
      const { JudgeClient } = await import('../judge/client.js');
      localJudgeClient = new JudgeClient({
        pythonPath: cfg.pythonPath,
        model: cfg.judgeModel,
        device: cfg.judgeDevice,
        dtype: cfg.judgeDtype,
        maxLen: cfg.judgeMaxLen,
        ...(cfg.embedModel ? { embedModel: String(cfg.embedModel) } : {}),
        ...(cfg.judgeService ? { scriptPath: String(cfg.judgeService) } : {}),
      });
      if (allowWarmup) {
        try { localJudgeClient.warmup?.().catch((e) => recordJudgeErr(e)); } catch (e) { recordJudgeErr(e); }
      }
      scorer = localJudgeClient;
    }

    // ── 2) 装配向量嵌入（与判官完全解耦） ──
    let embedder = null;
    if (isHttpEmbed) {
      try {
        const { HttpEmbedder } = await import('../recall/embed-http.js');
        const apiKey = resolveApiKey(cfg.embedApiKeyEnv, cfg.embedApiKey);
        const expDim = Number.isInteger(cfg.embedApiDim) && cfg.embedApiDim > 0 ? cfg.embedApiDim : undefined;
        const reqDims = Number.isInteger(cfg.embedApiDimensions) && cfg.embedApiDimensions > 0
          ? cfg.embedApiDimensions : undefined;
        const embedHeaders = cfg.embedApiHeaders && typeof cfg.embedApiHeaders === 'object'
          ? cfg.embedApiHeaders : undefined;
        const embedExtraBody = cfg.embedApiExtraBody && typeof cfg.embedApiExtraBody === 'object'
          ? cfg.embedApiExtraBody : undefined;
        const embedPreset = cfg.embedApiPreset || (getProviderPreset(embedRaw) ? embedRaw : undefined);
        embedder = new HttpEmbedder({
          ...(apiKey ? { apiKey } : {}),
          baseUrl: cfg.embedApiBase,
          model: cfg.embedApiModel,
          ...(embedPreset ? { preset: String(embedPreset) } : {}),
          ...(embedHeaders ? { headers: embedHeaders } : {}),
          ...(embedExtraBody ? { extraBody: embedExtraBody } : {}),
          timeoutMs: cfg.embedTimeoutMs,
          ...(expDim !== undefined ? { dim: expDim } : {}),
          ...(reqDims !== undefined ? { dimensions: reqDims } : {}),
        });
      } catch (e) {
        recordEmbedErr(e);
        try { ctx?.logger?.warn?.('[chimera-memory] embedding(' + embedRaw + ') 不可用，B 路关闭: ' + sanitizeErrText(e, cfg)); } catch {}
        embedder = null;
      }
    } else if (!isNoEmbed) {
      if (localJudgeClient) {
        embedder = localJudgeClient;
      } else {
        const { JudgeClient } = await import('../judge/client.js');
        embedder = new JudgeClient({
          pythonPath: cfg.pythonPath,
          model: cfg.judgeModel,
          device: cfg.embedDevice || 'cpu',
          maxLen: cfg.judgeMaxLen,
          ...(cfg.embedModel ? { embedModel: String(cfg.embedModel) } : {}),
          ...(cfg.judgeService ? { scriptPath: String(cfg.judgeService) } : {}),
        });
        if (allowWarmup) {
          try { embedder.warmup?.().catch((e) => recordEmbedErr(e)); } catch (e) { recordEmbedErr(e); }
        }
      }
    }

    const embedWriteTimeoutMs = Number.isFinite(cfg.embedWriteTimeoutMs) && cfg.embedWriteTimeoutMs > 0
      ? cfg.embedWriteTimeoutMs : 15000;
    const embedModelName = embedder
      ? (isHttpEmbed
        ? `${embedRaw}:${embedder.modelName || cfg.embedApiModel}`
        : `local:${cfg.embedModel || embedder.embedModel || cfg.judgeModel}`)
      : 'none';

    if (cfg.prewarm !== false && allowWarmup && isHttpEmbed && embedder && typeof embedder.embedOne === 'function' && isLoopbackBaseUrl(cfg.embedApiBase)) {
      const warmMs = Math.max(20000, embedWriteTimeoutMs);
      Promise.resolve()
        .then(() => embedder.embedOne('warmup', { timeoutMs: warmMs }))
        .then(() => { clearEmbedErr(); })
        .catch((e) => {
          recordEmbedErr(e);
          try { diag('embed-warmup-failed', { msg: sanitizeErrText(e, cfg) }); } catch { /* ignore */ }
        });
    }

    // 统一鸭子类型客户端
    return {
      embedModel: embedModelName,
      embedWriteTimeoutMs,
      score: async (q, d, o) => {
        try { const r = await scorer.score(q, d, o); clearJudgeErr(); return r; }
        catch (e) { recordJudgeErr(e); throw e; }
      },
      scoreResult: async (q, d, o) => {
        try {
          const r = typeof scorer.scoreResult === 'function'
            ? await scorer.scoreResult(q, d, o)
            : { scores: await scorer.score(q, d, o), truncated: 0, ms: 0 };
          clearJudgeErr();
          return r;
        } catch (e) { recordJudgeErr(e); throw e; }
      },
      scoreBatch: async (reqs) => {
        try {
          const r = await Promise.all(reqs.map((rq) => (typeof scorer.scoreResult === 'function'
            ? scorer.scoreResult(rq.query, rq.docs, { timeoutMs: rq.timeoutMs })
            : scorer.score(rq.query, rq.docs, { timeoutMs: rq.timeoutMs }).then((scores) => ({ scores, truncated: 0, ms: 0 })))));
          clearJudgeErr();
          return r;
        } catch (e) { recordJudgeErr(e); throw e; }
      },
      ...(embedder ? { embed: async (texts, o) => {
        try {
          let r;
          if (Array.isArray(texts)) r = await embedder.embed(texts, o);
          else if (typeof embedder.embedOne === 'function') r = await embedder.embedOne(String(texts), o);
          else r = (await embedder.embed([String(texts)], o))[0];
          clearEmbedErr();
          return r;
        } catch (e) { recordEmbedErr(e); throw e; }
      } } : {}),
      close: async () => {
        try { await scorer?.close?.(); } catch {}
        if (embedder && embedder !== scorer) { try { await embedder?.close?.(); } catch {} }
      },
      killNow: () => {
        try { scorer?.killNow?.(); } catch {}
        if (embedder && embedder !== scorer) { try { embedder?.killNow?.(); } catch {} }
      },
    };
  }

  async function ensureClient() {
    if (client) return client;
    const built = await buildClientForConfig(config, { trackErrors: true, prewarm: true });
    client = built;
    return client;
  }

  function buildSettingsSnapshot(hostListing) {
    const cfg = config;
    const state = readModelSettings(baseConfig.memoryRoot);
    const jk = describeApiKey(cfg, 'judge');
    const ek = describeApiKey(cfg, 'embed');
    const judgeProviderRaw = String(cfg.judgeProvider ?? 'cloud').toLowerCase();
    const hostMode = isJudprovHost(cfg);
    const embedNone = isEmbedDisabled(cfg);
    const embedRaw = String(cfg.embedProvider ?? 'glm').toLowerCase();
    const judgeApiPreset = typeof cfg.judgeApiPreset === 'string' && cfg.judgeApiPreset.trim() !== ''
      ? cfg.judgeApiPreset.trim() : null;
    const embedApiPreset = typeof cfg.embedApiPreset === 'string' && cfg.embedApiPreset.trim() !== ''
      ? cfg.embedApiPreset.trim() : null;
    const judgeView = {
      judgeProvider: hostMode ? 'host' : (judgeProviderRaw === 'http-rerank' ? 'rerank' : judgeProviderRaw),
      judgeHostProvider: typeof cfg.judgeHostProvider === 'string' ? cfg.judgeHostProvider : '',
      judgeHostModel: typeof cfg.judgeHostModel === 'string' ? cfg.judgeHostModel : '',
      judgeApiPreset,
      judgeApiBase: cfg.judgeApiBase ?? '',
      judgeApiModel: cfg.judgeApiModel ?? '',
      judgeApiKeyEnv: cfg.judgeApiKeyEnv ?? '',
      judgeApiKeyConfigured: jk.keyConfigured,
      judgeApiKeyHint: jk.keyHint,
      judgeApiKeySource: jk.apiKeySource,
      judgeApiFormat: cfg.judgeApiFormat ?? 'auto',
      judgeApiHeaders: sanitizeHeadersForGet(cfg.judgeApiHeaders),
      judgeApiExtraBody: safeExtraBodyForGet(cfg.judgeApiExtraBody),
      judgeApiEffort: cfg.judgeApiEffort ?? null,
      judgeApiNoThink: cfg.judgeApiNoThink ?? 'auto',
      judgeApiJsonMode: cfg.judgeApiJsonMode ?? 'auto',
      judgeApiConcurrency: Number.isFinite(Number(cfg.judgeApiConcurrency)) ? Number(cfg.judgeApiConcurrency) : 3,
      judgeRerankScoreSpace: cfg.judgeRerankScoreSpace ?? 'auto',
      judgeLocalModel: cfg.judgeModel ?? '',
    };
    const embedView = {
      embedProvider: embedRaw,
      embedApiPreset,
      embedApiBase: cfg.embedApiBase ?? '',
      embedApiModel: cfg.embedApiModel ?? '',
      embedApiKeyEnv: cfg.embedApiKeyEnv ?? '',
      embedApiKeyConfigured: ek.keyConfigured,
      embedApiKeyHint: ek.keyHint,
      embedApiKeySource: ek.apiKeySource,
      embedApiHeaders: sanitizeHeadersForGet(cfg.embedApiHeaders),
      embedApiExtraBody: safeExtraBodyForGet(cfg.embedApiExtraBody),
      embedTimeoutMs: cfg.embedTimeoutMs ?? 2500,
      embedWriteTimeoutMs: cfg.embedWriteTimeoutMs ?? 15000,
      embedApiDim: cfg.embedApiDim ?? null,
      embedApiDimensions: cfg.embedApiDimensions ?? null,
      embedDevice: cfg.embedDevice ?? 'cpu',
      embedModel: cfg.embedModel ?? null,
    };
    const activeJudge = hostMode
      ? {
          mode: 'host', provider: 'host', hostProvider: judgeView.judgeHostProvider, hostModel: judgeView.judgeHostModel,
          model: judgeView.judgeHostModel, baseUrl: 'dsh://llm', keyConfigured: true, keyHint: 'DSH 主路由托管认证',
        }
      : judgeProviderRaw === 'local'
        ? { mode: 'local', provider: 'local', model: cfg.judgeModel ?? '', baseUrl: '', keyConfigured: true, keyHint: '本机 Python 模型' }
        : {
            mode: judgeProviderRaw === 'rerank' || judgeProviderRaw === 'http-rerank' ? 'rerank' : 'api',
            provider: judgeView.judgeProvider, model: judgeView.judgeApiModel, baseUrl: judgeView.judgeApiBase,
            keyConfigured: jk.keyConfigured, keyHint: jk.keyHint,
          };
    const activeEmbed = embedNone
      ? { mode: 'none', provider: 'none', model: '', baseUrl: '', keyConfigured: false, keyHint: '已关闭向量检索' }
      : embedRaw === 'local'
        ? { mode: 'local', provider: 'local', model: cfg.embedModel || 'Qwen/Qwen3-Embedding-0.6B', baseUrl: '', keyConfigured: true, keyHint: '本机 Python 嵌入' }
        : { mode: 'api', provider: embedRaw, model: embedView.embedApiModel, baseUrl: embedView.embedApiBase, keyConfigured: ek.keyConfigured, keyHint: ek.keyHint };
    return {
      ok: true,
      version: '1.2.0',
      storage: {
        exists: state.exists,
        hasOverrides: Object.keys(modelOverrides).length > 0,
        updatedAt: state.updatedAt,
        error: state.error || modelSettingsError || null,
      },
      config: { judge: judgeView, embed: embedView },
      active: { judge: activeJudge, embed: activeEmbed },
      host: hostListing || { available: false, error: 'HOST_LLM_UNAVAILABLE: 尚未读取主路由模型目录', providers: [] },
      presets: PROVIDER_PRESETS.map((p) => ({
        id: p.id,
        aliases: p.aliases ? [...p.aliases] : [],
        baseUrl: p.baseUrl,
        apiKeyEnv: p.apiKeyEnv,
        apiFormat: p.apiFormat ?? 'openai',
        thinkingFormat: p.thinkingFormat ?? 'auto',
        defaultModel: p.defaultModel ?? null,
        headers: p.headers ? { ...p.headers } : {},
      })),
    };
  }

  async function runModelSettingsTest(body) {
    const input = body && typeof body === 'object' ? body : {};
    const target = String(input.target || '').trim().toLowerCase();
    if (target !== 'judge' && target !== 'embed') {
      return { status: 400, body: { ok: false, latencyMs: 0, detail: null, error: 'INVALID_TARGET：target 只能是 judge 或 embed' } };
    }
    const draft = input.draft && typeof input.draft === 'object' && !Array.isArray(input.draft) ? input.draft : input;
    let testCfg = config;
    if (draft && typeof draft === 'object'
      && (Object.prototype.hasOwnProperty.call(draft, 'judge') || Object.prototype.hasOwnProperty.call(draft, 'embed'))) {
      try {
        const testOverlay = normalizeModelSettingsUpdate(
          { ...(Object.prototype.hasOwnProperty.call(draft, 'judge') ? { judge: draft.judge } : {}),
            ...(Object.prototype.hasOwnProperty.call(draft, 'embed') ? { embed: draft.embed } : {}) },
          { prevOverrides: modelOverrides, prevEffective: config },
        );
        testCfg = buildEffectiveModelConfig(baseConfig, rawCfg, testOverlay);
      } catch (e) {
        if (e instanceof SettingsValidationError) {
          return { status: 400, body: { ok: false, latencyMs: 0, detail: null, error: sanitizeErrText(e, config), field: e.field } };
        }
        throw e;
      }
    }
    const requestedTimeout = Number(input.timeoutMs);
    const testTimeoutMs = Math.max(1000, Math.min(60000,
      Number.isFinite(requestedTimeout) && requestedTimeout >= 1000 ? Math.floor(requestedTimeout)
        : Math.max(10000, Number(testCfg.deadlineMs) || 8000)));
    let temp = null;
    let latencyMs = 0;
    try {
      temp = await buildClientForConfig(testCfg, { trackErrors: false, prewarm: false, testTimeoutMs });
      if (target === 'judge') {
        if (typeof temp.score !== 'function') throw new Error('NO_JUDGE_CLIENT');
        const q = '连接测试：翻译任务应该优先使用本地模型还是云端模型？';
        const docs = [
          '翻译任务优先使用本机离线模型，可以避免数据外发并降低延迟。',
          '今天的天气晴朗，适合外出散步。',
        ];
        const t0 = performance.now();
        const rawScores = await temp.score(q, docs, { timeoutMs: testTimeoutMs });
        latencyMs = Math.round(performance.now() - t0);
        if (!Array.isArray(rawScores) || rawScores.length !== docs.length
          || rawScores.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
          throw new Error('测试打分返回不合法：期望 ' + docs.length + ' 个有限分数');
        }
        const hostMode = isJudprovHost(testCfg);
        const providerLabel = hostMode
          ? ('host:' + String(testCfg.judgeHostProvider || ''))
          : String(testCfg.judgeProvider || '');
        const modelLabel = hostMode ? String(testCfg.judgeHostModel || '') : String(testCfg.judgeApiModel || '');
        const probs = rawScores.map((v) => {
          const x = Math.max(-30, Math.min(30, v));
          return Math.round((1 / (1 + Math.exp(-x))) * 10000) / 10000;
        });
        return {
          status: 200,
          body: {
            ok: true, latencyMs, error: null,
            detail: { target: 'judge', provider: providerLabel, model: modelLabel, probabilities: probs, scores: rawScores, docs },
          },
        };
      }
      if (isEmbedDisabled(testCfg)) {
        return {
          status: 200,
          body: { ok: true, latencyMs: 0, error: null, detail: { target: 'embed', disabled: true, dim: 0, model: 'none', message: '向量检索已关闭，未发起网络请求' } },
        };
      }
      if (typeof temp.embed !== 'function') throw new Error('NO_EMBED_METHOD：当前向量配置没有可用的 embed 方法');
      const t0 = performance.now();
      const rawVecs = await temp.embed(['连接测试：奇美拉记忆语义检索'], { timeoutMs: testTimeoutMs });
      latencyMs = Math.round(performance.now() - t0);
      const vec = Array.isArray(rawVecs) && Array.isArray(rawVecs[0]) ? rawVecs[0] : null;
      if (!vec || vec.length === 0 || vec.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
        throw new Error('测试嵌入返回不合法：期望非空有限数值向量');
      }
      return {
        status: 200,
        body: {
          ok: true, latencyMs, error: null,
          detail: {
            target: 'embed', dim: vec.length, model: String(temp.embedModel || testCfg.embedApiModel || ''),
            provider: String(testCfg.embedProvider || ''),
          },
        },
      };
    } catch (e) {
      return { status: 200, body: { ok: false, latencyMs, detail: null, error: sanitizeErrText(e, testCfg) } };
    } finally {
      if (temp) {
        try { await temp.close?.(); } catch { /* ignore */ }
        try { temp.killNow?.(); } catch { /* ignore */ }
      }
    }
  }

  async function handleModelSettingsRequest(request, response, urlObj, readBody) {
    const sendJson = (status, payload) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(payload));
    };
    try {
      if (urlObj.pathname === '/settings/models') {
        if (request.method === 'GET') {
          const hostListing = await getHostModelListing(urlObj.searchParams.get('refresh') === '1');
          sendJson(200, buildSettingsSnapshot(hostListing));
          return;
        }
        if (request.method === 'POST') {
          const body = await readBody(request);
          let nextOverlay;
          try {
            nextOverlay = normalizeModelSettingsUpdate(body, { prevOverrides: modelOverrides, prevEffective: config });
          } catch (e) {
            if (e instanceof SettingsValidationError) {
              sendJson(400, { ok: false, error: e.message, field: e.field });
              return;
            }
            throw e;
          }
          const nextConfig = buildEffectiveModelConfig(baseConfig, rawCfg, nextOverlay);
          const written = writeModelSettings(baseConfig.memoryRoot, nextOverlay);
          const old = client;
          client = null;
          modelOverrides = nextOverlay;
          config = nextConfig;
          modelSettingsError = null;
          lastJudgeError = '';
          lastEmbedError = '';
          hostModelsCache = null;
          if (old) {
            try { old.killNow?.(); } catch { /* ignore */ }
            try { await Promise.resolve(old.close?.()); } catch { /* ignore */ }
          }
          if (config.prewarm !== false) {
            try { ensureClient().catch((e) => noteJudgeError(e, config)); } catch (e) { noteJudgeError(e, config); }
          }
          const hostListing = await getHostModelListing(true);
          sendJson(200, { ...buildSettingsSnapshot(hostListing), applied: true, savedAt: written.updatedAt });
          return;
        }
      }
      if (urlObj.pathname === '/settings/models/reset') {
        if (request.method !== 'POST') { sendJson(405, { ok: false, error: 'METHOD' }); return; }
        const nextConfig = buildEffectiveModelConfig(baseConfig, rawCfg, {});
        clearModelSettings(baseConfig.memoryRoot);
        const old = client;
        client = null;
        modelOverrides = {};
        config = nextConfig;
        modelSettingsError = null;
        lastJudgeError = '';
        lastEmbedError = '';
        hostModelsCache = null;
        if (old) {
          try { old.killNow?.(); } catch { /* ignore */ }
          try { await Promise.resolve(old.close?.()); } catch { /* ignore */ }
        }
        if (config.prewarm !== false) {
          try { ensureClient().catch((e) => noteJudgeError(e, config)); } catch (e) { noteJudgeError(e, config); }
        }
        const hostListing = await getHostModelListing(true);
        sendJson(200, { ...buildSettingsSnapshot(hostListing), applied: true, reset: true });
        return;
      }
      if (urlObj.pathname === '/settings/models/test') {
        if (request.method !== 'POST') { sendJson(405, { ok: false, error: 'METHOD' }); return; }
        const body = await readBody(request);
        const out = await runModelSettingsTest(body);
        sendJson(out.status, out.body);
        return;
      }
      sendJson(404, { ok: false, error: 'NOT_FOUND' });
    } catch (e) {
      try { sendJson(500, { ok: false, error: sanitizeErrText(e, config) }); } catch { /* ignore */ }
    }
  }
  // ①b 先清掉上一代遗留的判官进程。
  //    Windows 上子进程不会跟着父进程死：客户端被强关 / 崩溃过一次，就会留下一个
  //    4.4GB 的常驻判官。攒两三个就把 6GB 卡占满 —— 之后每一轮都"判官超时"，
  //    现象看起来完全像插件坏了，实际是显存被上一代的自己占着。实测漏过 6 个。
  //    ⚠️ 代价：若同时开两个 DSH 窗口，后启动的会把先启动的判官杀掉（先启动那边会自己重启一个）。
  try {
    // 只在真的会预热判官时才清场：prewarm:false 表示"这次不碰判官"（训练占卡/自测），
    // 这时杀 python 进程既没必要也有风险；生产配置 prewarm:true，行为不变。
    if (process.platform === 'win32' && config.dbPath && config.prewarm !== false
      && (config.judgeProvider === 'local' || config.embedProvider === 'local')) {
      const marker = String(config.judgeService || 'chimera-memory').replace(/'/g, "''");
      spawnSync('powershell', ['-NoProfile', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | " +
        "Where-Object { $_.CommandLine -like '*service.py*' -and $_.CommandLine -like '*" + marker + "*' } | " +
        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
      ], { stdio: 'ignore', windowsHide: true, timeout: 8000 });
    }
  } catch {}

  // ② 立刻预热判官（不 await）：Python 侧冷加载实测 10~19s，
  //    等到第一轮 pre-step 才热，那一轮必然超过 deadline 而"没有反应"。
  //    代价：插件一加载就占显存 —— 训练要用 GPU 时把 prewarm 设 false。
  // 进程退出时同步带走判官（否则每重启一次就漏一个常驻判官，把显存吃光）
  try {
    process.once('exit', () => { try { client?.killNow?.(); } catch {} });
  } catch {}

  if (config.prewarm !== false) {
    try { ensureClient().catch((e) => { noteJudgeError(e); }); } catch (e) { noteJudgeError(e); }
  }

  const dispose = ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    // P0 提取器自己的子会话：直接放行这一轮（不召回、不注入、不落 episode）。
    // 不跳过的话"【记忆参考】…"会被拼进提取器的 prompt，污染它的 JSON 输出。
    try {
      const runtime = ensureExtractRuntime();
      if (runtime && runtime.isExtractorAgent(payload?.agent)) return decision;
    } catch { /* 身份判定失败按普通会话处理（fail-open，不阻断主流程） */ }
    try {
      // 自愈：宿主会把这个插件 apply 两次，并且会 dispose 掉先注册的那个实例。
      // 被 dispose 的实例把 ready 置 false，可它的监听还活着 ——
      // 表现出来就是"配置状态已启用、每轮都跳过、一条 trace 都不写"（实测两次重启都一样）。
      // 不指望生命周期了：ready 掉了就自己重新装配。
      if (!ready && !disabled && config.dbPath) {
        try {
          store = openStore(config.dbPath, config.memoryRoot ? { memoryRoot: config.memoryRoot } : undefined);
          ready = true;
          diag('self-heal', { ok: true });
        } catch (e) {
          diag('self-heal', { ok: false, msg: String(e?.message ?? e).slice(0, 200) });
        }
      }
      if (disabled || !ready) { diag('hook-skip', { why: 'disabled-or-not-ready', disabled, ready }); return decision; }
      if (!decision || decision.kind !== 'enter') return decision;
      if (!Array.isArray(decision.messages) || decision.messages.length === 0) return decision;

      const { sessionId, cwd, turn, step } = locate(payload);
      // 只在首步注入；没有 step 字段时，每轮只注入一次（用 turn 去重）
      if (step !== undefined && step !== 1) return decision;
      if (step === undefined) {
        if (turn !== undefined && turn === lastTurn) return decision;
        if (turn !== undefined) lastTurn = turn;
      }

      const prompt = lastUserText(decision.messages);
      if (!prompt.trim()) return decision;

      // 当前会话绑定的项目：显式项目用 proj:<slug>，否则回落到工作区容器键。
      // 这决定 beforeStep 的准入 scopeKey，也决定 remember 默认挂到哪个项目根下。
      let projectKey = cwd ? String(cwd) : null;
      try {
        if (cwd) {
          const p = resolveProject(store, sessionId, String(cwd));
          if (p && p.key) projectKey = p.key;
        }
      } catch (e) {
        diag('project-resolve-error', { msg: String(e?.message ?? e).slice(0, 200) });
      }

      // 上一轮 assistant / user 只从会话历史取；decision.messages 里没有历史（宿主 0.2.2 实测）。
      let prevAssistant = null;
      let prevUser = null;
      let prev2User = null;
      let compacted = false;
      try {
        const session = payload && payload.agent && payload.agent.session;
        const history = session && typeof session.deriveMessages === 'function' ? session.deriveMessages() : null;
        if (Array.isArray(history)) {
          // 无侵入压缩检测：历史长度显著回退（< 上轮 70%）就认为宿主压缩过；
          // 这不是精确事件，只用于下一轮 injectedCache 清理，错误只会多注一次、不会漏。
          const prevLen = lastHistoryLen.get(sessionId);
          if (prevLen !== undefined && history.length > 0 && history.length < prevLen * 0.7) compacted = true;
          lastHistoryLen.set(sessionId, history.length);

          // 1) 最近一条有文本的 assistant
          let assistantIdx = -1;
          for (let i = history.length - 1; i >= 0; i--) {
            const m = history[i];
            if (m && m.role === 'assistant') {
              const text = messageText(m);
              if (!text.trim()) continue; // 只有 tool-call/reasoning：继续在本轮里找
              prevAssistant = { text, messageId: m.id ?? null };
              assistantIdx = i;
              break;
            }
            if (m && m.role === 'user' && !isFrameworkMessage(m)) break; // 撞到上一轮起点：上一轮没有文本回复
          }

          // 2) assistant 之前的最近 user（剥掉当前 prompt / 框架 / plugin 注入）
          const start = assistantIdx >= 0 ? assistantIdx - 1 : history.length - 1;
          let foundUsers = 0;
          for (let i = start; i >= 0; i--) {
            const m = history[i];
            if (!m || m.role !== 'user') continue;
            if (isFrameworkMessage(m)) continue;
            const text = messageText(m);
            if (!text.trim()) continue;
            if (text.trim() === prompt.trim()) continue; // 当前轮用户话不是"上一轮"
            if (foundUsers === 0) {
              prevUser = text;
              foundUsers = 1;
              if (effectiveCharCount(text) >= 20) break; // 够长就不必再取上上轮
            } else {
              prev2User = text;
              break;
            }
          }
        }
      } catch (e) {
        diag('episode-assistant-error', { msg: String(e?.message ?? e).slice(0, 200) });
      }

      // 原始事件：先把本轮用户原话 + 上一轮助手回答落 episodes（append-only，不注入）。
      try {
        captureDecision(store, {
          sessionId,
          turn: turn ?? null,
          cwd: cwd ? String(cwd) : null,
          step: step ?? null,
          messages: decision.messages,
          userText: prompt,
          prevAssistant,
        });
      } catch (e) {
        diag('episode-error', { msg: String(e?.message ?? e).slice(0, 200) });
      }

      // 项目小钉：每轮一条，最多 140 字；工作区没有项目根就先自动建容器 stub。
      // 即使本轮没有记忆可注入，也要有项目上下文；失败 fail-open，不影响主流程。
      let pinText = '';
      try {
        if (cwd) pinText = projectPinText(store, sessionId, String(cwd));
      } catch (e) {
        diag('project-pin-error', { msg: String(e?.message ?? e).slice(0, 200) });
      }

      const judge = await ensureClient();
      // 同会话 rev 感知去重（Spec v2 §3.5）：rev 未变的不再送判官/注入；
      // 压缩后清空缓存自动重注；rev 递增的强制放行并在头部提示“已更新”。
      let sessionInjected = injectedRevBySession.get(sessionId);
      if (!sessionInjected) {
        sessionInjected = new Map();
        injectedRevBySession.set(sessionId, sessionInjected);
      }
      if (compacted) sessionInjected.clear();
      const excludeIds = [];
      let revUpdated = false;
      for (const [id, rev] of sessionInjected) {
        let nowRev = 1;
        try { nowRev = store.latestRev(id); } catch { nowRev = rev; }
        if (nowRev === rev) excludeIds.push(id);
        else revUpdated = true;
      }
      const rawJudge = String(config.judgeProvider || 'cloud').toLowerCase();
      const calKey = (rawJudge === 'openai' || rawJudge === 'llm' || !!getProviderPreset(rawJudge))
        ? 'cloud'
        : (rawJudge === 'http-rerank' ? 'rerank' : rawJudge);
      let providerCal;
      if (config.judgeCalibration && typeof config.judgeCalibration === 'object') {
        if (rawJudge === 'host' || rawJudge === 'dsh') {
          const hostProvider = String(config.judgeHostProvider || '');
          providerCal = config.judgeCalibration[hostProvider] ?? config.judgeCalibration.cloud;
        } else {
          providerCal = config.judgeCalibration[rawJudge] ?? config.judgeCalibration[calKey];
        }
      }
      const out = await beforeStep(store, judge, {
        prompt,
        sessionId,
        scopeKey: projectKey,
        hostId: config.hostId,
        domains: Array.isArray(config.domains) ? config.domains : [],
        ...(turn !== undefined ? { turn } : {}),
        ...(prevUser || prevAssistant || prev2User
          ? {
              turnContext: {
                ...(prevUser ? { prevUser } : {}),
                ...(prevAssistant ? { prevAssistant: prevAssistant.text } : {}),
                ...(prev2User ? { prev2User } : {}),
              },
            }
          : {}),
        ...(compacted ? { compacted: true } : {}),
      }, {
        excludeIds,
        ...(revUpdated ? { header: '【记忆参考】本机记忆库自动召回（其中有记忆已更新，请以带 #rN 的新版为准）' } : {}),
        writeTrace: config.writeTrace !== false,
        traceQueryMode: config.traceQueryMode,
        judgeThreshold: config.judgeThreshold,
        ...(providerCal && typeof providerCal === 'object' ? { judgeCalibration: providerCal } : {}),
        segOverlapChars: config.segOverlapChars,
        maxContextChars: config.maxContextChars,
        pinnedOn: config.pinnedOn !== false,
        deadlineMs: config.deadlineMs,
        commonOn: optCtx.commonOn,
        envOn: optCtx.envOn,
        borrowOn: optCtx.borrowOn,
        budget: { total: config.budgetTotal, perSegmentMax: config.perSegmentMax },
      });
      for (const ref of out.trace.injected) {
        try { sessionInjected.set(ref.id, store.latestRev(ref.id)); } catch { /* 记账失败不阻断 */ }
      }

      const memMessages = out.inject && out.messages.length > 0
        ? out.messages.map((m) => ({
            id: makeId(),
            role: 'user',
            // v4 会话格式不再接受裸的 kind:'plugin' + plugin 字段（宿主会抛
            // "format v4 message requires a producer-owned source kind"）。插件消息
            // 一律用生产者自有的 `plugin:<name>` kind —— 这正是宿主 v3→v4 迁移为
            // 旧行推导出的形状，新写与回读统一。contributor 保留插件名便于回溯。
            source: { kind: `plugin:${MEMORY_SOURCE_KIND}`, contributor: name, revision: 'v1' },
            ...(turn !== undefined ? { turn } : {}),
            ...(step !== undefined ? { step } : {}),
            content: [{ type: 'text', text: String(m.content ?? '') }],
          }))
        : [];
      const pinMessage = pinText
        ? [{
            id: makeId(),
            role: 'user',
            source: { kind: `plugin:${MEMORY_SOURCE_KIND}`, contributor: name, revision: 'v1' },
            ...(turn !== undefined ? { turn } : {}),
            ...(step !== undefined ? { step } : {}),
            content: [{ type: 'text', text: pinText }],
          }]
        : [];
      const extra = [...pinMessage, ...memMessages];
      if (extra.length === 0) return decision;
      return { ...decision, messages: [...decision.messages, ...extra] };
    } catch (err) {
      diag('hook-error', { msg: sanitizeErrText(err) });
      // 永不抛：异常等于取消本轮提问（02 规格 §2.4）
      try { ctx?.logger?.warn?.('[chimera-memory] pre-step 降级: ' + sanitizeErrText(err)); } catch {}
      return decision;
    }
  });

  // ---- 后台提取器触发：agent/turn-stopping（serial；必须 fire-and-forget）----
  // 宿主契约（cordis inspect 实机）：
  //   'agent/turn-stopping'(this: Scoped<Agent>, payload: {agent, turn, signal}): Promise<void>|void
  // 它被 await，所以这里只做同步小活（查已落库 episodes + L0 规则 + enqueue），
  // 既不 await job.done，也不返回任何可注入主会话的内容。
  try {
    ctx.on('agent/turn-stopping', (payload) => {
      try {
        handleTurnStopping(payload);
      } catch (e) {
        // 永不把异常抛给宿主：抛了就等于主轮异常
        diag('extract-trigger-error', { msg: String(e?.message ?? e).slice(0, 300) });
      }
      return undefined;
    });
    diag('extract-trigger', { ok: true, hook: 'agent/turn-stopping', mode: 'serial', fireAndForget: true });
  } catch (e) {
    diag('extract-trigger', { ok: false, msg: String(e?.message ?? e).slice(0, 300) });
  }
  // 启动期先装配一次：boot 账本里能直接看出提取器是否可用（失败也不拖累主流程）。
  try { ensureExtractRuntime(); } catch { /* ignore */ }

  diag('hook-registered', { disabled, ready });

  // ② 清理
  const close = () => {
    // 已经有更新的实例接管了：不许把共享资源（库/判官）关掉，
    // 否则活着的那个实例会拿着已关闭的 store 干活，表现为"永远注入 0 条"。
    if (mySeq !== instanceSeq) { diag('close-skip', { mySeq, current: instanceSeq }); return; }
    // 提取器先关（有界、幂等；内部自己吞异常）
    try { void extractRuntime?.dispose?.(); } catch { /* ignore */ }
    extractRuntime = null;
    // 摘掉面板路由，避免热重载后重复注册/旧 handler 残留
    try { routeOff?.(); } catch { /* ignore */ }
    routeOff = null;
    // 同步杀：dispose 是同步回调，等不了 async close()；Windows 子进程不会自己跟死
    try { client?.killNow?.(); } catch {}
    try { client?.close?.()?.catch?.(() => {}); } catch {}
    try { store?.close?.(); } catch {}
    client = null; store = null; ready = false;
  };
  if (typeof ctx.effect === 'function') {
    // ⚠️ cordis 4 的 effect(callback) 会【立即执行】callback，并把返回值注册为 disposer。
    //    旧写法 ctx.effect(close, label) 会在 apply 当场执行 close()：store 立刻被关，
    //    之前靠每次首轮 pre-step 的 self-heal 重新打开。改成 () => close 后 dispose 才在
    //    插件卸载时发生（self-heal 保留作兜底）。
    try { ctx.effect(() => close); } catch { try { dispose?.(); } catch { /* ignore */ } }
  }
}
