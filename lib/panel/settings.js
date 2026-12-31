/**
 * Persistent user model settings for the local Chimera Memory panel.
 *
 * Storage lives under <memoryRoot>/_meta/model-settings.json, never inside the
 * plugin source tree. Only an explicit whitelist of model configuration keys
 * can be written; rule/DB/path settings from cordis.patch.yml are not
 * editable through this channel. The browser never receives stored secrets.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, } from 'node:fs';
import { dirname, join } from 'node:path';
import { getProviderPreset } from "../judge/providers.js";
export const KEY_UNCHANGED_SENTINEL = '__CHIMERA_KEY_UNCHANGED__';
export const KEY_MASK_SENTINEL = '••••••••';
export const MODEL_JUDGE_KEYS = [
    'judgeProvider',
    'judgeHostProvider',
    'judgeHostModel',
    'judgeApiPreset',
    'judgeApiBase',
    'judgeApiModel',
    'judgeApiKeyEnv',
    'judgeApiKey',
    'judgeApiFormat',
    'judgeApiHeaders',
    'judgeApiExtraBody',
    'judgeApiEffort',
    'judgeApiNoThink',
    'judgeApiJsonMode',
    'judgeApiConcurrency',
    'judgeRerankScoreSpace',
];
export const MODEL_EMBED_KEYS = [
    'embedProvider',
    'embedApiPreset',
    'embedApiBase',
    'embedApiModel',
    'embedApiKeyEnv',
    'embedApiKey',
    'embedApiHeaders',
    'embedApiExtraBody',
    'embedTimeoutMs',
    'embedWriteTimeoutMs',
    'embedApiDim',
    'embedApiDimensions',
    'embedDevice',
    'embedModel',
];
export const MODEL_SETTING_KEYS = [...MODEL_JUDGE_KEYS, ...MODEL_EMBED_KEYS];
const MODEL_KEY_SET = new Set(MODEL_SETTING_KEYS);
export class SettingsValidationError extends Error {
    field;
    constructor(field, message) {
        super(message);
        this.name = 'SettingsValidationError';
        this.field = field;
    }
}
function isObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}
function hasOwn(o, key) {
    return Object.prototype.hasOwnProperty.call(o, key);
}
function pickWhitelisted(input) {
    const out = {};
    if (!isObject(input))
        return out;
    for (const key of MODEL_SETTING_KEYS) {
        if (hasOwn(input, key))
            out[key] = input[key];
    }
    return out;
}
function isLoopbackUrl(url) {
    try {
        const h = new URL(url).hostname.toLowerCase();
        return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
    }
    catch {
        return false;
    }
}
function isHttpUrl(url) {
    try {
        const u = new URL(url);
        return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '';
    }
    catch {
        return false;
    }
}
export function modelSettingsPath(memoryRoot) {
    return join(memoryRoot, '_meta', 'model-settings.json');
}
/** Never throws: a corrupt/absent file falls back to config defaults. */
export function readModelSettings(memoryRoot) {
    const filePath = modelSettingsPath(memoryRoot);
    if (!existsSync(filePath))
        return { filePath, exists: false, updatedAt: null, overrides: {} };
    try {
        const raw = JSON.parse(readFileSync(filePath, 'utf8'));
        const obj = isObject(raw) ? raw : {};
        const updatedAt = typeof obj.updatedAt === 'string' ? obj.updatedAt : null;
        return {
            filePath,
            exists: true,
            updatedAt,
            overrides: pickWhitelisted(obj.overrides),
        };
    }
    catch (e) {
        return {
            filePath,
            exists: true,
            updatedAt: null,
            overrides: {},
            error: '无法读取模型设置文件：' + String(e?.message ?? e).slice(0, 160),
        };
    }
}
/** Atomic best-effort write (same directory temp file + rename), mode 0600. */
export function writeModelSettings(memoryRoot, overrides) {
    const filePath = modelSettingsPath(memoryRoot);
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const updatedAt = new Date().toISOString();
    const body = JSON.stringify({ version: 1, updatedAt, overrides: pickWhitelisted(overrides) }, null, 2) + '\n';
    const tmp = join(dir, '.model-settings-' + randomBytes(6).toString('hex') + '.tmp');
    let wroteTmp = false;
    try {
        writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        wroteTmp = true;
        try {
            chmodSync(tmp, 0o600);
        }
        catch { /* best effort on Windows */ }
        try {
            renameSync(tmp, filePath);
            wroteTmp = false;
        }
        catch {
            // Windows may refuse rename over an existing file held briefly by a scanner.
            writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o600 });
        }
        try {
            chmodSync(filePath, 0o600);
        }
        catch { /* best effort */ }
        return { filePath, updatedAt };
    }
    finally {
        if (wroteTmp) {
            try {
                unlinkSync(tmp);
            }
            catch { /* best effort */ }
        }
    }
}
/** Remove the UI override file (reset to cordis.patch.yml + built-in defaults). */
export function clearModelSettings(memoryRoot) {
    const filePath = modelSettingsPath(memoryRoot);
    if (!existsSync(filePath))
        return false;
    try {
        unlinkSync(filePath);
    }
    catch (e) {
        if (e?.code !== 'ENOENT')
            throw e;
    }
    return true;
}
/**
 * Merge DEFAULTS + cordis raw config + UI overlay, then materialize provider
 * preset defaults only where neither higher layer explicitly supplied them.
 * `base` is normally {...DEFAULTS, ...rawConfig}; path/db settings are fixed
 * before this function and never come from the UI overlay.
 */
export function buildEffectiveModelConfig(base, rawConfig, overlay) {
    const raw = isObject(rawConfig) ? rawConfig : {};
    const ov = pickWhitelisted(overlay);
    const cfg = { ...base, ...ov };
    const ovHas = (k) => hasOwn(ov, k);
    const rawHas = (k) => hasOwn(raw, k);
    const judgeSelector = cfg.judgeApiPreset || cfg.judgeProvider;
    const judgePreset = getProviderPreset(typeof judgeSelector === 'string' ? judgeSelector : '')
        ?? getProviderPreset(typeof cfg.judgeProvider === 'string' ? cfg.judgeProvider : '');
    if (judgePreset) {
        const overlaySwitched = ovHas('judgeProvider') || ovHas('judgeApiPreset');
        if (!ovHas('judgeApiBase') && (overlaySwitched || !rawHas('judgeApiBase')))
            cfg.judgeApiBase = judgePreset.baseUrl;
        if (!ovHas('judgeApiKeyEnv') && (overlaySwitched || !rawHas('judgeApiKeyEnv')))
            cfg.judgeApiKeyEnv = judgePreset.apiKeyEnv;
        if ((cfg.judgeApiPreset === undefined || cfg.judgeApiPreset === null || cfg.judgeApiPreset === '')
            && getProviderPreset(typeof cfg.judgeProvider === 'string' ? cfg.judgeProvider : '')) {
            cfg.judgeApiPreset = judgePreset.id;
        }
    }
    const embedProviderValue = cfg.embedProvider === false ? 'none' : cfg.embedProvider;
    const embedSelector = cfg.embedApiPreset || embedProviderValue;
    const embedPreset = getProviderPreset(typeof embedSelector === 'string' ? embedSelector : '')
        ?? getProviderPreset(typeof embedProviderValue === 'string' ? embedProviderValue : '');
    if (embedPreset) {
        const overlaySwitched = ovHas('embedProvider') || ovHas('embedApiPreset');
        if (!ovHas('embedApiBase') && (overlaySwitched || !rawHas('embedApiBase')))
            cfg.embedApiBase = embedPreset.baseUrl;
        if (!ovHas('embedApiKeyEnv') && (overlaySwitched || !rawHas('embedApiKeyEnv')))
            cfg.embedApiKeyEnv = embedPreset.apiKeyEnv;
        if ((cfg.embedApiPreset === undefined || cfg.embedApiPreset === null || cfg.embedApiPreset === '')
            && getProviderPreset(typeof embedProviderValue === 'string' ? embedProviderValue : '')) {
            cfg.embedApiPreset = embedPreset.id;
        }
    }
    if (!ovHas('embedTimeoutMs') && !rawHas('embedTimeoutMs') && isLoopbackUrl(String(cfg.embedApiBase ?? ''))) {
        cfg.embedTimeoutMs = 6000;
    }
    return cfg;
}
function stringField(obj, key, field, opts = {}) {
    if (!hasOwn(obj, key))
        return;
    const v = obj[key];
    if (typeof v !== 'string')
        throw new SettingsValidationError(field, field + ' 必须是字符串');
    obj[key] = v.trim();
    if (opts.allowEmpty !== true && obj[key] === '')
        throw new SettingsValidationError(field, field + ' 不能为空');
}
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
function normalizeHeadersInput(input, prevEffectiveHeaders, field) {
    if (input === null)
        return null;
    const entries = [];
    if (Array.isArray(input)) {
        for (let i = 0; i < input.length; i++) {
            const row = input[i];
            if (!isObject(row))
                throw new SettingsValidationError(field + '[' + i + ']', '请求头条目需要 {key, value}');
            entries.push([String(row.key ?? ''), row.value]);
        }
    }
    else if (isObject(input)) {
        for (const [k, v] of Object.entries(input))
            entries.push([k, v]);
    }
    else {
        throw new SettingsValidationError(field, '自定义请求头必须是数组或对象');
    }
    if (entries.length > 32)
        throw new SettingsValidationError(field, '自定义请求头最多 32 条');
    const prev = isObject(prevEffectiveHeaders) ? prevEffectiveHeaders : {};
    const prevLower = new Map();
    for (const [k, v] of Object.entries(prev)) {
        if (typeof v === 'string')
            prevLower.set(k.toLowerCase(), v);
    }
    const out = {};
    for (const [rawKey, rawValue] of entries) {
        const key = rawKey.trim();
        if (key === '')
            continue;
        if (!HEADER_NAME_RE.test(key))
            throw new SettingsValidationError(field, '非法请求头名称: ' + key.slice(0, 60));
        if (typeof rawValue !== 'string' && typeof rawValue !== 'number') {
            throw new SettingsValidationError(field, '请求头 ' + key + ' 的值必须是字符串');
        }
        let value = String(rawValue);
        if (/[\r\n]/.test(value))
            throw new SettingsValidationError(field, '请求头 ' + key + ' 含非法换行');
        if (value === '' || value === KEY_UNCHANGED_SENTINEL || value === KEY_MASK_SENTINEL) {
            const existing = prevLower.get(key.toLowerCase());
            if (existing !== undefined && existing !== '')
                value = existing;
        }
        if (value !== '')
            out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : null;
}
function normalizeExtraBodyInput(input, field) {
    if (input === null || input === undefined)
        return null;
    let value = input;
    if (typeof input === 'string') {
        const t = input.trim();
        if (t === '')
            return null;
        try {
            value = JSON.parse(t);
        }
        catch (e) {
            throw new SettingsValidationError(field, '附加 JSON 不是合法 JSON：' + String(e?.message ?? e).slice(0, 120));
        }
    }
    if (!isObject(value))
        throw new SettingsValidationError(field, '附加 JSON 必须是对象');
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
            throw new SettingsValidationError(field, '附加 JSON 不允许字段 ' + k);
        }
        out[k] = v;
    }
    if (JSON.stringify(out).length > 16384)
        throw new SettingsValidationError(field, '附加 JSON 过大（上限 16KB）');
    return out;
}
function normalizeSecretInput(input, next, prevOverlay, keyField, clearKeys, field) {
    const explicitClear = clearKeys.some((k) => input[k] === true)
        || input[keyField + 'Action'] === 'clear'
        || input[keyField] === null;
    if (explicitClear) {
        next[keyField] = null;
        return;
    }
    if (!hasOwn(input, keyField))
        return;
    const v = input[keyField];
    if (typeof v !== 'string')
        throw new SettingsValidationError(field, field + ' 必须是字符串');
    const t = v.trim();
    if (t === '' || t === KEY_UNCHANGED_SENTINEL || t === KEY_MASK_SENTINEL) {
        // Keep the stored override only when one already existed; never copy an
        // environment/credential-file secret into the UI settings file.
        if (hasOwn(prevOverlay, keyField))
            next[keyField] = prevOverlay[keyField];
        return;
    }
    if (t.length > 8192 || /[\r\n]/.test(t))
        throw new SettingsValidationError(field, field + ' 格式不合法');
    next[keyField] = t;
}
function normalizePresetField(input, next, key, field) {
    if (!hasOwn(input, key))
        return;
    const raw = input[key];
    if (raw === null || raw === undefined || raw === '' || raw === false) {
        next[key] = null;
        return;
    }
    if (typeof raw !== 'string')
        throw new SettingsValidationError(field, field + ' 必须是字符串或 null');
    const t = raw.trim().toLowerCase();
    if (t === '' || t === 'custom' || t === 'none') {
        next[key] = null;
        return;
    }
    const preset = getProviderPreset(t);
    if (!preset)
        throw new SettingsValidationError(field, '未知供应商预设: ' + raw.slice(0, 40));
    next[key] = preset.id;
}
function canonicalJudgeProvider(raw, field) {
    if (typeof raw !== 'string' || raw.trim() === '')
        throw new SettingsValidationError(field, '请选择判官模型来源');
    const low = raw.trim().toLowerCase();
    if (low === 'host' || low === 'dsh')
        return 'host';
    if (low === 'rerank' || low === 'http-rerank')
        return 'rerank';
    if (low === 'local')
        return 'local';
    if (low === 'cloud' || low === 'openai' || low === 'llm')
        return low;
    const preset = getProviderPreset(low);
    if (preset)
        return preset.id;
    throw new SettingsValidationError(field, '未知判官供应商: ' + raw.slice(0, 40));
}
function canonicalEmbedProvider(raw, field) {
    if (raw === false)
        return 'none';
    if (typeof raw !== 'string' || raw.trim() === '')
        throw new SettingsValidationError(field, '请选择向量模型来源');
    const low = raw.trim().toLowerCase();
    if (low === 'off' || low === 'none' || low === 'false')
        return 'none';
    if (low === 'local' || low === 'http' || low === 'openai' || low === 'glm')
        return low;
    const preset = getProviderPreset(low);
    if (preset)
        return preset.id;
    throw new SettingsValidationError(field, '未知向量供应商: ' + raw.slice(0, 40));
}
/**
 * Validate and normalize a POST /settings/models form. Missing fields preserve
 * previous overrides; blank/sentinel passwords preserve a previously stored
 * direct key; explicit clear writes null (so an env key may still apply).
 */
export function normalizeModelSettingsUpdate(body, opts) {
    if (!isObject(body))
        throw new SettingsValidationError('body', '请求体必须是 JSON 对象');
    const hasJudge = hasOwn(body, 'judge');
    const hasEmbed = hasOwn(body, 'embed');
    if (!hasJudge && !hasEmbed)
        throw new SettingsValidationError('body', '缺少 judge 或 embed 配置');
    const prevOverlay = pickWhitelisted(opts.prevOverrides);
    const prevEffective = isObject(opts.prevEffective) ? opts.prevEffective : {};
    const next = { ...prevOverlay };
    if (hasJudge) {
        const input = body.judge;
        if (!isObject(input))
            throw new SettingsValidationError('judge', 'judge 必须是对象');
        let providerValue = prevEffective.judgeProvider;
        if (hasOwn(input, 'judgeProvider')) {
            providerValue = canonicalJudgeProvider(input.judgeProvider, 'judge.judgeProvider');
            next.judgeProvider = providerValue;
        }
        const provider = String(providerValue ?? '').trim().toLowerCase();
        const providerPreset = getProviderPreset(provider);
        if (hasOwn(input, 'judgeApiPreset')) {
            normalizePresetField(input, next, 'judgeApiPreset', 'judge.judgeApiPreset');
        }
        else if (hasOwn(input, 'judgeProvider')) {
            if (providerPreset)
                next.judgeApiPreset = providerPreset.id;
            else
                next.judgeApiPreset = null;
        }
        if (providerPreset && next.judgeApiPreset === null && !hasOwn(input, 'judgeApiPreset')) {
            next.judgeApiPreset = providerPreset.id;
        }
        for (const key of ['judgeHostProvider', 'judgeHostModel', 'judgeApiBase', 'judgeApiModel', 'judgeApiKeyEnv']) {
            if (hasOwn(input, key))
                stringField(input, key, 'judge.' + key, { allowEmpty: true });
        }
        if (hasOwn(input, 'judgeApiBase'))
            next.judgeApiBase = input.judgeApiBase;
        if (hasOwn(input, 'judgeApiModel'))
            next.judgeApiModel = input.judgeApiModel;
        if (hasOwn(input, 'judgeApiKeyEnv'))
            next.judgeApiKeyEnv = input.judgeApiKeyEnv;
        if (hasOwn(input, 'judgeApiEffort')) {
            const effort = input.judgeApiEffort;
            if (effort === null || effort === undefined || effort === '')
                next.judgeApiEffort = null;
            else if (typeof effort === 'string')
                next.judgeApiEffort = effort.trim() === '' ? null : effort.trim();
            else
                throw new SettingsValidationError('judge.judgeApiEffort', 'judge.judgeApiEffort 必须是字符串或 null');
        }
        if (hasOwn(input, 'judgeApiFormat')) {
            const v = String(input.judgeApiFormat ?? '').trim().toLowerCase();
            if (v !== 'auto' && v !== 'openai' && v !== 'anthropic')
                throw new SettingsValidationError('judge.judgeApiFormat', '协议格式只能是 auto / openai / anthropic');
            next.judgeApiFormat = v;
        }
        if (hasOwn(input, 'judgeApiNoThink')) {
            const v = input.judgeApiNoThink;
            if (v !== 'auto' && v !== true && v !== false)
                throw new SettingsValidationError('judge.judgeApiNoThink', '关闭思考选项不合法');
            next.judgeApiNoThink = v;
        }
        if (hasOwn(input, 'judgeApiJsonMode')) {
            const v = input.judgeApiJsonMode;
            if (v !== 'auto' && v !== true && v !== false)
                throw new SettingsValidationError('judge.judgeApiJsonMode', 'JSON 模式选项不合法');
            next.judgeApiJsonMode = v;
        }
        if (hasOwn(input, 'judgeRerankScoreSpace')) {
            const v = String(input.judgeRerankScoreSpace ?? '').trim().toLowerCase();
            if (v !== 'auto' && v !== 'prob' && v !== 'logit')
                throw new SettingsValidationError('judge.judgeRerankScoreSpace', 'Reranker 分数空间只能是 auto / prob / logit');
            next.judgeRerankScoreSpace = v;
        }
        if (hasOwn(input, 'judgeApiConcurrency')) {
            const n = Number(input.judgeApiConcurrency);
            if (!Number.isInteger(n) || n < 1 || n > 20)
                throw new SettingsValidationError('judge.judgeApiConcurrency', '并发数必须是 1..20 的整数');
            next.judgeApiConcurrency = n;
        }
        if (hasOwn(input, 'judgeHostProvider'))
            next.judgeHostProvider = input.judgeHostProvider === '' ? null : input.judgeHostProvider;
        if (hasOwn(input, 'judgeHostModel'))
            next.judgeHostModel = input.judgeHostModel === '' ? null : input.judgeHostModel;
        if (hasOwn(input, 'judgeApiHeaders')) {
            next.judgeApiHeaders = normalizeHeadersInput(input.judgeApiHeaders, prevEffective.judgeApiHeaders, 'judge.judgeApiHeaders');
        }
        if (hasOwn(input, 'judgeApiExtraBody')) {
            next.judgeApiExtraBody = normalizeExtraBodyInput(input.judgeApiExtraBody, 'judge.judgeApiExtraBody');
        }
        normalizeSecretInput(input, next, prevOverlay, 'judgeApiKey', ['judgeApiKeyClear', 'apiKeyClear'], 'judge.judgeApiKey');
        // Validate the effective shape after applying partial updates.
        let providerNow = String(next.judgeProvider ?? prevEffective.judgeProvider ?? 'cloud').trim().toLowerCase();
        if (providerNow === 'dsh')
            providerNow = 'host';
        if (providerNow === 'http-rerank')
            providerNow = 'rerank';
        const candidate = { ...prevEffective, ...next };
        if (providerNow === 'host') {
            if (!String(candidate.judgeHostProvider ?? '').trim() || !String(candidate.judgeHostModel ?? '').trim()) {
                throw new SettingsValidationError('judge.judgeHostModel', '复用 DSH 模型时需要选择供应商与模型');
            }
        }
        else if (providerNow !== 'local') {
            const preset = getProviderPreset(String(candidate.judgeApiPreset ?? ''))
                ?? getProviderPreset(providerNow)
                ?? getProviderPreset(String(candidate.judgeProvider ?? ''));
            const base = hasOwn(next, 'judgeApiBase') && typeof next.judgeApiBase === 'string' && next.judgeApiBase !== ''
                ? next.judgeApiBase
                : (preset ? preset.baseUrl : String(candidate.judgeApiBase ?? ''));
            if (!isHttpUrl(base))
                throw new SettingsValidationError('judge.judgeApiBase', 'Base URL 需为 http:// 或 https:// 地址');
            if (providerNow !== 'rerank' && !String(candidate.judgeApiModel ?? '').trim()) {
                throw new SettingsValidationError('judge.judgeApiModel', '请填写模型名称');
            }
        }
    }
    if (hasEmbed) {
        const input = body.embed;
        if (!isObject(input))
            throw new SettingsValidationError('embed', 'embed 必须是对象');
        let providerValue = prevEffective.embedProvider === false ? 'none' : prevEffective.embedProvider;
        if (hasOwn(input, 'embedProvider')) {
            providerValue = canonicalEmbedProvider(input.embedProvider, 'embed.embedProvider');
            next.embedProvider = providerValue;
        }
        const provider = String(providerValue ?? 'glm').trim().toLowerCase();
        const providerPreset = getProviderPreset(provider);
        if (hasOwn(input, 'embedApiPreset')) {
            normalizePresetField(input, next, 'embedApiPreset', 'embed.embedApiPreset');
        }
        else if (hasOwn(input, 'embedProvider')) {
            next.embedApiPreset = providerPreset ? providerPreset.id : null;
        }
        if (providerPreset && next.embedApiPreset === null && !hasOwn(input, 'embedApiPreset')) {
            next.embedApiPreset = providerPreset.id;
        }
        for (const key of ['embedApiBase', 'embedApiModel', 'embedApiKeyEnv', 'embedDevice', 'embedModel']) {
            if (hasOwn(input, key))
                stringField(input, key, 'embed.' + key, { allowEmpty: true });
        }
        if (hasOwn(input, 'embedApiBase'))
            next.embedApiBase = input.embedApiBase;
        if (hasOwn(input, 'embedApiModel'))
            next.embedApiModel = input.embedApiModel;
        if (hasOwn(input, 'embedApiKeyEnv'))
            next.embedApiKeyEnv = input.embedApiKeyEnv;
        if (hasOwn(input, 'embedDevice'))
            next.embedDevice = input.embedDevice;
        if (hasOwn(input, 'embedModel'))
            next.embedModel = input.embedModel === '' ? null : input.embedModel;
        for (const key of ['embedTimeoutMs', 'embedWriteTimeoutMs']) {
            if (!hasOwn(input, key))
                continue;
            const n = Number(input[key]);
            const max = key === 'embedTimeoutMs' ? 60000 : 120000;
            if (!Number.isInteger(n) || n < 1000 || n > max) {
                throw new SettingsValidationError('embed.' + key, key + ' 必须是 1000..' + max + ' 的整数毫秒');
            }
            next[key] = n;
        }
        for (const key of ['embedApiDim', 'embedApiDimensions']) {
            if (!hasOwn(input, key))
                continue;
            const rawVal = input[key];
            if (rawVal === null || rawVal === '') {
                next[key] = null;
                continue;
            }
            const n = Number(rawVal);
            if (!Number.isInteger(n) || n < 1 || n > 8192)
                throw new SettingsValidationError('embed.' + key, key + ' 必须是 1..8192 的整数或留空');
            next[key] = n;
        }
        if (hasOwn(input, 'embedApiHeaders')) {
            next.embedApiHeaders = normalizeHeadersInput(input.embedApiHeaders, prevEffective.embedApiHeaders, 'embed.embedApiHeaders');
        }
        if (hasOwn(input, 'embedApiExtraBody')) {
            next.embedApiExtraBody = normalizeExtraBodyInput(input.embedApiExtraBody, 'embed.embedApiExtraBody');
        }
        normalizeSecretInput(input, next, prevOverlay, 'embedApiKey', ['embedApiKeyClear', 'apiKeyClear'], 'embed.embedApiKey');
        let providerNow = String(next.embedProvider ?? (prevEffective.embedProvider === false ? 'none' : prevEffective.embedProvider) ?? 'glm').trim().toLowerCase();
        if (providerNow === 'off')
            providerNow = 'none';
        const candidate = { ...prevEffective, ...next };
        if (providerNow !== 'none' && providerNow !== 'local') {
            const preset = getProviderPreset(String(candidate.embedApiPreset ?? ''))
                ?? getProviderPreset(providerNow)
                ?? getProviderPreset(String(candidate.embedProvider ?? ''));
            const base = hasOwn(next, 'embedApiBase') && typeof next.embedApiBase === 'string' && next.embedApiBase !== ''
                ? next.embedApiBase
                : (preset ? preset.baseUrl : String(candidate.embedApiBase ?? ''));
            if (!isHttpUrl(base))
                throw new SettingsValidationError('embed.embedApiBase', 'Base URL 需为 http:// 或 https:// 地址');
            if (!String(candidate.embedApiModel ?? '').trim()) {
                throw new SettingsValidationError('embed.embedApiModel', '请填写向量模型名称');
            }
        }
    }
    return pickWhitelisted(next);
}
const SENSITIVE_HEADER_RE = /auth|key|token|secret|cookie|session|credential|password/i;
function looksLikeSecretValue(value) {
    const v = value.trim();
    if (v === '')
        return false;
    if (/^(Bearer|Basic)\s+/i.test(v))
        return true;
    if (/^(sk-|fc-|ghp_|github_pat_|xox[baprs]-|AIza|eyJ)/.test(v))
        return true;
    // Long opaque single-token header values are treated as credentials too.
    return v.length >= 24 && /^[A-Za-z0-9_\-\.=+\/]+$/.test(v);
}
/** Never returns a value for sensitive/custom secret-looking headers. */
export function sanitizeHeadersForGet(input) {
    if (!isObject(input))
        return [];
    const out = [];
    for (const [rawKey, rawValue] of Object.entries(input)) {
        const key = rawKey.trim();
        if (key === '')
            continue;
        const value = typeof rawValue === 'string' ? rawValue : String(rawValue ?? '');
        const masked = SENSITIVE_HEADER_RE.test(key) || looksLikeSecretValue(value);
        out.push({ key, value: masked ? '' : value, masked });
    }
    return out;
}
export function safeExtraBodyForGet(input) {
    if (!isObject(input))
        return null;
    return { ...input };
}
/** All secret-bearing values inside a config (for error-message redaction). */
export function collectConfigSecretStrings(cfg) {
    const out = [];
    for (const field of ['judgeApiKey', 'embedApiKey']) {
        const v = cfg[field];
        if (typeof v === 'string' && v.trim() !== '')
            out.push(v.trim());
    }
    for (const field of ['judgeApiHeaders', 'embedApiHeaders']) {
        const headers = cfg[field];
        if (!isObject(headers))
            continue;
        for (const [k, v] of Object.entries(headers)) {
            if (typeof v !== 'string' || v.length < 4)
                continue;
            if (SENSITIVE_HEADER_RE.test(k) || looksLikeSecretValue(v)) {
                out.push(v.trim().replace(/^Bearer\s+/i, ''));
            }
        }
    }
    return out;
}
