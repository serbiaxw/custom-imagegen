import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced, eventSource, event_types } from '../../../../script.js';

const MODULE = 'custom_imagegen';

const PROVIDER_DEFAULTS = {
    name: '中转站',
    mode: 'auto',
    baseUrl: '',
    apiKey: '',
    model: '',
    size: '1024x1024',
    n: 1,
    responseFormat: '',
    timeout: 120,
    extraHeaders: '',
    bodyTemplate: '',
    enabled: true,
};

const GLOBAL_DEFAULTS = {
    promptSource: 'llm_scene',
    promptEngine: 'st_raw',
    promptBaseUrl: '',
    promptApiKey: '',
    promptModel: '',
    promptLang: 'en_tags',
    contextDepth: 10,
    includeCharCard: true,
    includeUserPersona: true,
    stylePrefix: 'masterpiece, best quality, highly detailed, cinematic lighting',
    negativePrompt: '',
    insertMode: 'media',
    saveLocal: true,
    autoInsert: true,
    autoGenerate: false,
    fallback: true,
    showMesButton: true,
    activeId: '',
};

function newProvider(patch = {}) {
    return Object.assign({ id: crypto.randomUUID?.() || String(Date.now() + Math.random()) }, PROVIDER_DEFAULTS, patch);
}

function S() {
    if (!extension_settings[MODULE]) {
        extension_settings[MODULE] = { providers: [newProvider({ name: '中转站 1' })], ...GLOBAL_DEFAULTS };
    }
    const s = extension_settings[MODULE];
    for (const k of Object.keys(GLOBAL_DEFAULTS)) {
        if (s[k] === undefined) s[k] = GLOBAL_DEFAULTS[k];
    }
    if (!Array.isArray(s.providers) || !s.providers.length) {
        s.providers = [newProvider({ name: '中转站 1' })];
    }

    // 迁移旧版误存到 provider 上的全局字段
    for (const p of s.providers) {
        if (p.contextDepth !== undefined) {
            if (s.contextDepth === GLOBAL_DEFAULTS.contextDepth && Number(p.contextDepth) >= 2) {
                s.contextDepth = Number(p.contextDepth);
            }
            delete p.contextDepth;
        }
        if (p.stylePrefix !== undefined) {
            if (s.stylePrefix === GLOBAL_DEFAULTS.stylePrefix && String(p.stylePrefix).trim()) {
                s.stylePrefix = String(p.stylePrefix);
            }
            delete p.stylePrefix;
        }
        for (const k of Object.keys(PROVIDER_DEFAULTS)) {
            if (p[k] === undefined) p[k] = PROVIDER_DEFAULTS[k];
        }
    }
    return s;
}

function activeProvider() {
    const s = S();
    let p = s.providers.find(x => x.id === s.activeId);
    if (!p) {
        p = s.providers[0];
        s.activeId = p.id;
    }
    return p;
}

/* ================= 提示条 & 运行状态 ================= */

let busyToast = null;
let currentAbort = null;
let lastAutoGenKey = '';

function cigToast(msg, type = 'info') {
    try {
        if (typeof toastr !== 'undefined' && typeof toastr[type] === 'function') {
            toastr[type](msg, '自定义生图', { timeOut: 4500, extendedTimeOut: 2000, positionClass: 'toast-bottom-right' });
        }
    } catch (e) { /* ignore */ }
    console.log(`[custom-imagegen][${type}]`, msg);
}

function busyStart(msg) {
    busyStop();
    try {
        if (typeof toastr !== 'undefined') {
            busyToast = toastr.info(msg, '自定义生图', {
                timeOut: 0,
                extendedTimeOut: 0,
                closeButton: true,
                positionClass: 'toast-bottom-right',
                tapToDismiss: false,
            });
        }
    } catch (e) { /* ignore */ }
    console.log('[custom-imagegen]', msg);
}

function busyStop() {
    try { busyToast?.remove?.(); } catch (e) { /* ignore */ }
    busyToast = null;
}

function setGeneratingUi(active) {
    const cancelBtn = document.getElementById('cig_cancel');
    if (cancelBtn) cancelBtn.classList.toggle('cig-hidden', !active);
}

function cancelGeneration() {
    if (currentAbort) {
        currentAbort.abort();
        currentAbort = null;
    }
    window.__cigGenerating = false;
    busyStop();
    setGeneratingUi(false);
    setStatus('已取消生图');
    cigToast('已取消生图', 'warning');
}

/* ================= URL / 请求构建 ================= */

function cleanBase(baseUrl) {
    return String(baseUrl || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/(images\/generations|chat\/completions|models|generateContent)$/i, '');
}

function joinOpenAiUrl(baseUrl, path) {
    const raw = String(baseUrl || '').trim();
    if (!raw) throw new Error('Base URL 为空');
    if (raw.endsWith('#')) {
        return `${cleanBase(raw.slice(0, -1))}/${path}`;
    }
    const b = cleanBase(raw);
    if (!b) throw new Error('Base URL 为空');
    return /\/v\d+[a-z]*$/i.test(b) ? `${b}/${path}` : `${b}/v1/${path}`;
}

function geminiUrl(p) {
    let b = cleanBase(p.baseUrl).replace(/\/models$/i, '');
    if (!b) throw new Error('Base URL 为空');
    if (!/\/v\d+[a-z]*$/i.test(b)) b += '/v1beta';
    return `${b}/models/${encodeURIComponent(p.model)}:generateContent`;
}

function buildHeaders(p, mode) {
    const headers = { 'Content-Type': 'application/json' };
    if (p.apiKey) {
        if (mode === 'gemini') headers['x-goog-api-key'] = p.apiKey;
        else headers['Authorization'] = `Bearer ${p.apiKey}`;
    }
    const extra = String(p.extraHeaders || '').trim();
    if (extra) {
        try {
            Object.assign(headers, JSON.parse(extra));
        } catch (e) {
            throw new Error('附加请求头不是合法 JSON：' + e.message);
        }
    }
    return headers;
}

function buildBody(p, prompt, mode, negativePrompt = '') {
    const tpl = String(p.bodyTemplate || '').trim();
    const nVal = Math.max(1, Number(p.n) || 1);
    if (tpl) {
        const raw = tpl
            .replace(/\{\{prompt\}\}/g, JSON.stringify(prompt))
            .replace(/\{\{negative_prompt\}\}/g, JSON.stringify(negativePrompt || ''))
            .replace(/\{\{model\}\}/g, JSON.stringify(p.model || ''))
            .replace(/\{\{size\}\}/g, JSON.stringify(p.size || '1024x1024'))
            .replace(/\{\{n\}\}/g, String(nVal));
        try {
            return JSON.parse(raw);
        } catch (e) {
            throw new Error('请求体模板不是合法 JSON：' + e.message);
        }
    }

    const negSuffix = negativePrompt ? `\n\nAvoid / negative elements: ${negativePrompt}` : '';
    if (mode === 'gemini') {
        return {
            contents: [{ parts: [{ text: prompt + negSuffix }] }],
            generationConfig: { responseModalities: ['IMAGE', 'TEXT'] },
        };
    }
    if (mode === 'chat') {
        return {
            model: p.model,
            messages: [{ role: 'user', content: prompt + negSuffix }],
            stream: true,
        };
    }
    const body = { model: p.model, prompt, n: nVal };
    if (p.size) body.size = p.size;
    if (p.responseFormat) body.response_format = p.responseFormat;
    return body;
}

/* ================= 响应解析 ================= */

function collectFromText(text, out) {
    if (!text) return;
    const str = String(text);
    for (const m of str.matchAll(/!\[[^\]]*\]\((https?:\/\/[^\s)]+|data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+)\)/gi)) {
        out.push(m[1].replace(/\s+/g, ''));
    }
    for (const m of str.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
        out.push(m[1]);
    }
    for (const m of str.matchAll(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{80,}/gi)) {
        out.push(m[0].replace(/\s+/g, ''));
    }
    for (const m of str.matchAll(/https?:\/\/[^\s"'<>)]+\.(?:png|jpe?g|webp|gif)(?:\?[^\s"'<>)]*)?/gi)) {
        out.push(m[0]);
    }
}

function normImage(v, out) {
    if (!v) return;
    if (typeof v === 'string') {
        out.push(/^(https?:|data:)/.test(v) ? v : `data:image/png;base64,${v}`);
        return;
    }
    if (v.b64_json) out.push(`data:image/png;base64,${v.b64_json}`);
    else if (v.base64) out.push(`data:image/png;base64,${v.base64}`);
    else if (v.inlineData?.data) out.push(`data:${v.inlineData.mimeType || 'image/png'};base64,${v.inlineData.data}`);
    else if (v.image_url?.url) out.push(v.image_url.url);
    else if (v.url) out.push(v.url);
    else if (v.image) normImage(v.image, out);
}

function uniqImages(out) {
    const uniq = [...new Set(out.filter(Boolean))];
    if (!uniq.length) throw new Error('响应里没找到图片字段');
    return uniq;
}

function extractGeminiCandidates(candidates, out) {
    for (const cand of candidates || []) {
        for (const part of cand?.content?.parts || []) {
            if (part.inlineData?.data) normImage(part, out);
            else if (typeof part.text === 'string') collectFromText(part.text, out);
        }
    }
}

function extractImages(data, mode) {
    const out = [];
    if (data?.error) {
        throw new Error('接口报错：' + (data.error.message || JSON.stringify(data.error).slice(0, 300)));
    }
    if (data?.promptFeedback?.blockReason) {
        throw new Error('被安全策略拦截：' + data.promptFeedback.blockReason);
    }

    if (mode === 'gemini' || Array.isArray(data?.candidates)) {
        extractGeminiCandidates(data?.candidates, out);
    }

    if (mode === 'chat' || Array.isArray(data?.choices)) {
        const msg = data?.choices?.[0]?.message;
        if (msg) {
            if (Array.isArray(msg.images)) msg.images.forEach(v => normImage(v, out));
            if (typeof msg.content === 'string') collectFromText(msg.content, out);
            else if (Array.isArray(msg.content)) {
                for (const part of msg.content) {
                    if (part?.type === 'image_url') normImage(part, out);
                    else if (part?.inlineData?.data) normImage(part, out);
                    else if (typeof part?.text === 'string') collectFromText(part.text, out);
                }
            }
        }
    }

    const arr = data?.data ?? data?.images ?? data?.output ?? data?.result;
    if (Array.isArray(arr)) arr.forEach(v => normImage(v, out));
    else if (arr) normImage(arr, out);
    if (!out.length) normImage(data?.image ?? data?.url, out);

    return uniqImages(out);
}

function extractFromSse(text) {
    const out = [];
    let content = '';
    for (const rawLine of String(text).split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let j;
        try {
            j = JSON.parse(payload);
        } catch {
            continue;
        }
        if (j?.error) {
            throw new Error('接口报错：' + (j.error.message || JSON.stringify(j.error).slice(0, 200)));
        }
        if (Array.isArray(j?.candidates)) extractGeminiCandidates(j.candidates, out);
        const choice = j?.choices?.[0] || {};
        const delta = choice.delta || choice.message || {};
        if (Array.isArray(delta.images)) delta.images.forEach(v => normImage(v, out));
        if (typeof delta.content === 'string') {
            content += delta.content;
        } else if (Array.isArray(delta.content)) {
            for (const part of delta.content) {
                if (part?.type === 'image_url') normImage(part, out);
                else if (part?.inlineData?.data) normImage(part, out);
                else if (typeof part?.text === 'string') content += part.text;
            }
        }
        if (Array.isArray(j?.data)) j.data.forEach(v => normImage(v, out));
        if (typeof j?.url === 'string') normImage(j.url, out);
    }
    collectFromText(content, out);
    const uniq = [...new Set(out.filter(Boolean))];
    if (!uniq.length) {
        throw new Error('流式响应里没找到图片（content 末尾：' + content.slice(-200) + '）');
    }
    return uniq;
}

/* ================= 模式猜测 ================= */

function guessMode(p) {
    const m = String(p.model || '').toLowerCase();
    const base = String(p.baseUrl || '').toLowerCase();
    if (/generativelanguage\.googleapis\.com/.test(base) && /gemini|imagen/.test(m)) return 'gemini';
    if (/gpt-?4o-image|gpt4o-image|4o-image|gpt-4\.1-image|gpt-4o-all|chatgpt-image/.test(m)) return 'chat';
    if (/gemini.*image|nano-?banana/.test(m)) return 'chat';
    if (/imagen/.test(m)) return 'gemini';
    return 'images';
}

function orderedModes(p) {
    if (p.mode !== 'auto') return [p.mode];
    const guess = guessMode(p);
    return [guess, ...['images', 'chat', 'gemini'].filter(m => m !== guess)];
}

/* ================= 生图请求 ================= */

async function readResponseWithProgress(res, onProgress) {
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.body?.getReader || (!ct.includes('text/event-stream') && !ct.includes('stream'))) {
        return await res.text();
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let full = '';
    let bytes = 0;
    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
            bytes += value.byteLength;
            full += decoder.decode(value, { stream: true });
            onProgress?.(bytes);
        }
    }
    full += decoder.decode();
    return full;
}

async function callProvider(p, prompt, mode, outerSignal) {
    if (!cleanBase(p.baseUrl)) throw new Error('Base URL 为空');
    if (!p.model && mode !== 'images') throw new Error('未填写模型');

    const url = mode === 'gemini'
        ? geminiUrl(p)
        : joinOpenAiUrl(p.baseUrl, mode === 'chat' ? 'chat/completions' : 'images/generations');

    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

    const timeoutSec = Math.max(10, Number(p.timeout) || 120);
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutSec * 1000);

    const neg = String(S().negativePrompt || '').trim();
    let res;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers: buildHeaders(p, mode),
            body: JSON.stringify(buildBody(p, prompt, mode, neg)),
            signal: controller.signal,
        });
    } catch (e) {
        if (outerSignal?.aborted) {
            const abortErr = new Error('已取消');
            abortErr.isUserAbort = true;
            throw abortErr;
        }
        if (timedOut || e.name === 'AbortError') throw new Error(`请求超时（>${timeoutSec}s）`);
        throw new Error('网络/CORS 失败：' + e.message);
    }

    let text;
    try {
        text = await readResponseWithProgress(res, (bytes) => {
            setStatus(`请求 ${p.name}（${mode}）接收中… ${Math.round(bytes / 1024)} KB`);
        });
    } catch (e) {
        if (outerSignal?.aborted) {
            const abortErr = new Error('已取消');
            abortErr.isUserAbort = true;
            throw abortErr;
        }
        if (timedOut || e.name === 'AbortError') throw new Error(`流式读取超时（>${timeoutSec}s）`);
        throw new Error('读取响应失败：' + e.message);
    } finally {
        clearTimeout(timer);
        outerSignal?.removeEventListener('abort', onOuterAbort);
    }

    window.__cigLastRaw = { url, mode, status: res.status, text };
    if (!res.ok) {
        const err = new Error(`HTTP ${res.status}：${text.slice(0, 220)}`);
        err.status = res.status;
        throw err;
    }

    let data = null;
    try {
        data = JSON.parse(text);
    } catch { /* 可能是 SSE */ }
    if (data) return extractImages(data, mode);
    if (mode === 'chat') return extractFromSse(text);
    throw new Error('响应不是 JSON：' + text.slice(0, 200));
}

async function requestImages(prompt, outerSignal) {
    const s = S();
    const active = activeProvider();
    const candidates = [
        active,
        ...(s.fallback ? s.providers.filter(p => p.id !== active.id && p.enabled !== false) : []),
    ].filter(p => cleanBase(p.baseUrl));

    if (!candidates.length) {
        throw new Error('请先为当前生图提供商填写 Base URL');
    }

    const errors = [];
    for (const p of candidates) {
        for (const mode of orderedModes(p)) {
            if (outerSignal?.aborted) throw new Error('已取消生图');
            try {
                setStatus(`请求 ${p.name}（${mode}）…`);
                return { urls: await callProvider(p, prompt, mode, outerSignal), provider: p, mode };
            } catch (e) {
                if (e.isUserAbort || outerSignal?.aborted) throw new Error('已取消生图');
                console.warn(`[custom-imagegen] ${p.name}/${mode}`, e);
                errors.push(`[${p.name}/${mode}] ${e.message}`);

                // 401/403/429 属于账号权限或限流错误，换同站其它接口无意义，直接切下一个提供商
                if ([401, 403, 429].includes(e.status)) break;

                const retryableMode = !e.status || [400, 404, 405, 415, 422, 500, 501, 502, 503, 504].includes(e.status);
                if (!retryableMode) break;
            }
        }
        if (!s.fallback) break;
    }
    throw new Error(errors.join('\n'));
}

/* ================= 模型列表 ================= */

const IMAGE_MODEL_RE = /(image|dall-?e|flux|stable-?diffusion|kolors|seedream|doubao|imagen|banana|qwen|wanx|wan\d|hunyuan|kling|midjourney|recraft|ideogram|cogview|hidream|z-image|grok|sd[-_]?\d|mj[-_])/i;
const NOT_IMAGE_RE = /(embed|rerank|tts|whisper|audio|moderation)/i;

async function fetchModels(p) {
    if (!cleanBase(p.baseUrl)) throw new Error('先填 Base URL');
    const url = joinOpenAiUrl(p.baseUrl, 'models');
    const res = await fetch(url, { headers: buildHeaders(p, 'images') });
    const text = await res.text();
    window.__cigLastRaw = { url, mode: 'models', status: res.status, text };
    if (!res.ok) throw new Error(`拉取模型失败 HTTP ${res.status}：${text.slice(0, 150)}`);
    const data = JSON.parse(text);
    return (data?.data || data?.models || []).map(m => m.id || m.name || '').filter(Boolean);
}

/* ================= 上下文清理 & 角色卡提取 ================= */

function cleanPreserveLines(raw) {
    let t = String(raw || '');
    t = t.replace(/<(think|thinking|thought|reasoning|analysis|status|details|style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n');
    t = t.replace(/<(think|thinking|thought|reasoning)\b[^>]*>[\s\S]*$/gi, '\n');
    t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
    t = t.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, ' ');
    t = t.replace(/<[^>]+>/g, '');
    return t
        .split(/\r?\n/)
        .map(line => line.replace(/[ \t]+/g, ' ').trimEnd())
        .filter(line => line.trim())
        .join('\n');
}

const VISUAL_HEADING_RE = /^(?:[#*\-\s]*)(外貌|外观|长相|面容|面部|体型|身材|身高|发型|发色|头发|眼睛|瞳色|眸|肤色|特征|穿着|穿搭|服装|服饰|衣着|着装|配饰|饰品|外观设定|外貌描写|穿着风格|appearance|looks|physical|hair|eyes|skin|body|height|outfit|clothing|clothes|attire|dress|costume|accessories)\b/i;
const VISUAL_INLINE_RE = /(外貌|外观|长相|发型|发色|长发|短发|眼瞳|瞳色|肤色|身高|身材|穿着|穿搭|外套|衬衫|长裙|短裙|连衣裙|高跟鞋|礼服|制服|配饰|手链|耳钉|项链|紫发|黑发|金发|银发|白发|appearance|hair|eyes|outfit|wearing|dress|skirt|jacket|coat|shoes|heels)/i;
const SECTION_TOP_RE = /^[A-Za-z0-9_\u4e00-\u9fa5（）()]{1,20}\s*[:：]\s*$/;

function extractVisualProfile(rawText, maxLen = 1100) {
    const cleaned = cleanPreserveLines(rawText);
    if (!cleaned) return '';

    const lines = cleaned.split('\n');
    const visualLines = [];
    const identityLines = [];
    let inVisualSection = false;
    let sectionIndent = -1;

    for (const line of lines) {
        const trimmed = line.trim();
        const indent = line.length - line.trimStart().length;

        // 判断是否进入或退出顶层/子级分节（如 "外貌描写:"、"穿着风格:"）
        if (VISUAL_HEADING_RE.test(trimmed)) {
            inVisualSection = true;
            sectionIndent = indent;
            visualLines.push(trimmed);
            continue;
        }
        if (inVisualSection) {
            const isSiblingOrHigherHeader = indent <= sectionIndent && !/^[-*•]/.test(trimmed) && /[:：]/.test(trimmed);
            if (isSiblingOrHigherHeader || (indent === 0 && SECTION_TOP_RE.test(trimmed))) {
                inVisualSection = false;
            } else {
                visualLines.push(trimmed);
                continue;
            }
        }

        if (/^(?:[-*•]\s*)?(?:名称|姓名|性别|年龄|种族|身份|name|gender|age|species)\s*[:：]/i.test(trimmed)) {
            identityLines.push(trimmed);
        } else if (VISUAL_INLINE_RE.test(trimmed) && trimmed.length <= 160) {
            visualLines.push(trimmed);
        }
    }

    const picked = [...identityLines.slice(0, 4), ...visualLines].join(' | ');
    if (picked.trim().length >= 40) {
        return picked.slice(0, maxLen);
    }
    return truncateSmart(cleaned.replace(/\n+/g, ' '), maxLen);
}

function cleanMessageForScene(raw) {
    let t = String(raw || '');
    // 移除思考过程、状态栏、折叠块、样式脚本及隐藏标签内的全部内容
    t = t.replace(/<(think|thinking|thought|reasoning|analysis|status|details|style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
    t = t.replace(/<(think|thinking|thought|reasoning)\b[^>]*>[\s\S]*$/gi, ' ');
    // 移除 Markdown 图片与 base64 数据，避免把几千字图片编码喂给提示词模型
    t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
    t = t.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, ' ');
    // 移除其余 HTML 标签
    t = t.replace(/<[^>]+>/g, ' ');
    return t.replace(/\s+/g, ' ').trim();
}

function truncateSmart(text, maxLen) {
    const s = String(text || '').trim();
    if (s.length <= maxLen) return s;
    // 长消息优先保留结尾（最新动作/姿势/神态），同时保留少量开头铺垫
    const headLen = Math.floor(maxLen * 0.28);
    const tailLen = Math.floor(maxLen * 0.68);
    return `${s.slice(0, headLen)} … ${s.slice(-tailLen)}`;
}

function substituteText(ctx, text) {
    const str = String(text || '');
    if (!str) return '';
    try {
        if (typeof ctx.substituteParams === 'function') {
            return ctx.substituteParams(str);
        }
    } catch (e) { /* ignore */ }
    const charName = ctx.name2 || 'Character';
    const userName = ctx.name1 || 'User';
    return str.replace(/\{\{char\}\}/gi, charName).replace(/\{\{user\}\}/gi, userName);
}

function getLastMessage(isUser, targetMesId = null) {
    const chat = getContext().chat || [];
    const end = targetMesId !== null && targetMesId !== undefined
        ? Math.min(chat.length - 1, Number(targetMesId))
        : chat.length - 1;
    for (let i = end; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_system || m.extra?.cig_generated) continue;
        if (!!m.is_user === !!isUser) {
            const cleaned = cleanMessageForScene(m.mes);
            if (cleaned) return cleaned;
        }
    }
    return '';
}

function extractCharacterAndPersona(ctx, recentSpeakers) {
    const s = S();
    const parts = [];

    if (s.includeCharCard) {
        if (ctx.groupId && Array.isArray(ctx.groups) && Array.isArray(ctx.characters)) {
            const grp = ctx.groups.find(g => g.id === ctx.groupId);
            const members = Array.isArray(grp?.members) ? grp.members : [];
            const matchedChars = ctx.characters.filter(c => members.includes(c.avatar) || recentSpeakers.has(c.name));
            for (const ch of matchedChars.slice(0, 3)) {
                const desc = extractVisualProfile(substituteText(ctx, ch.description), 550);
                if (desc) parts.push(`角色「${ch.name}」外貌/服装：${desc}`);
            }
        } else if (ctx.characterId !== undefined && ctx.characterId !== null) {
            const ch = ctx.characters?.[ctx.characterId];
            if (ch) {
                const charBits = [];
                const desc = extractVisualProfile(substituteText(ctx, ch.description), 1100);
                const personality = truncateSmart(cleanMessageForScene(substituteText(ctx, ch.personality)), 220);
                const scenario = truncateSmart(cleanMessageForScene(substituteText(ctx, ch.scenario)), 320);
                if (desc) charBits.push(`外貌与服装：${desc}`);
                if (personality) charBits.push(`气质神态：${personality}`);
                if (scenario) charBits.push(`当前背景：${scenario}`);
                if (charBits.length) {
                    parts.push(`角色「${ch.name || ctx.name2 || 'Character'}」资料：\n${charBits.join('\n')}`);
                }
            }
        }
    }

    if (s.includeUserPersona) {
        const personaRaw = ctx.powerUserSettings?.persona_description
            || document.querySelector('#persona_description')?.value
            || '';
        const persona = extractVisualProfile(substituteText(ctx, personaRaw), 400);
        if (persona) {
            parts.push(`玩家「${ctx.name1 || 'User'}」外貌/人设：${persona}`);
        }
    }

    return parts.join('\n\n');
}

/* ================= 提示词生成 ================= */

function cleanPromptText(t) {
    let s = String(t || '').trim();
    // 清除完整或未闭合的思维链标签
    s = s.replace(/<(think|thinking|thought|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
    s = s.replace(/<(think|thinking|thought|reasoning)\b[^>]*>[\s\S]*$/gi, '');
    s = s.trim();

    // 清除代码块包裹和常见前缀
    s = s.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/```\s*$/g, '');
    s = s.replace(/^\s*(image\s*prompt|prompt|画面描述|绘图提示词)\s*[:：]\s*/i, '');
    s = s.replace(/^["'“”]+|["'“”]+$/g, '');
    s = s.replace(/\s+/g, ' ').trim();
    return s.slice(0, 1100);
}

function withStyle(prompt) {
    const p = String(prompt || '').trim();
    if (!p) return '';
    const style = String(S().stylePrefix || '').trim();
    if (!style) return p;
    if (p.toLowerCase().startsWith(style.toLowerCase())) return p;
    return `${style}, ${p}`;
}

function buildScenePromptInputs(targetMesId = null) {
    const s = S();
    const depth = Math.max(2, Number(s.contextDepth) || 10);
    const ctx = getContext();
    const chat = ctx.chat || [];
    const endIdx = targetMesId !== null && targetMesId !== undefined
        ? Math.min(chat.length - 1, Number(targetMesId))
        : chat.length - 1;

    const rows = [];
    const speakers = new Set();
    for (let i = endIdx; i >= 0 && rows.length < depth; i--) {
        const m = chat[i];
        if (!m || m.is_system || m.extra?.cig_generated) continue;
        const maxLen = rows.length === 0 ? 1400 : 750;
        const text = truncateSmart(cleanMessageForScene(m.mes), maxLen);
        if (!text) continue;
        const who = m.is_user ? (ctx.name1 || 'User') : (m.name || ctx.name2 || 'Character');
        if (!m.is_user) speakers.add(who);
        const tag = rows.length === 0 ? '[此刻最新回合] ' : '';
        rows.unshift(`${tag}${who}: ${text}`);
    }
    if (!rows.length) throw new Error('聊天记录为空，无法提取当前画面');

    const profileBlock = extractCharacterAndPersona(ctx, speakers);

    let formatRule;
    if (s.promptLang === 'zh_natural') {
        formatRule = [
            '1. 用中文输出一段可直接用于文生图模型的画面描述（80~160字）；',
            '2. 重点描绘「此刻最新回合」正在发生的画面：人物数量与身份、外貌发型发色与服装、动作姿势、表情神态、环境与道具、时间光线与天气、镜头景别与构图；',
            '3. 严格依据上方角色外貌设定和对话上下文，不要凭空捏造不相关的场景或角色；',
            '4. 不要包含任何对话台词、心理活动、思考过程(<think>)、引号或解释说明，只输出画面描述本身。',
        ].join('\n');
    } else if (s.promptLang === 'en_natural') {
        formatRule = [
            '1. Output ONE concise, vivid English visual description (60~130 words) ready for an image-generation model;',
            '2. Focus on what is happening right now in [此刻最新回合]: exact subject count & identity, hair/eyes/outfit from the character profile, current pose & interaction, facial expression, setting & background details, lighting/time/atmosphere, camera framing;',
            '3. Stay strictly faithful to the character profile and conversation — never invent unrelated characters or settings;',
            '4. Do NOT output dialogue quotes, <think> reasoning, explanations, markdown fences, or "Prompt:" prefix. Output ONLY the visual description.',
        ].join('\n');
    } else {
        formatRule = [
            '1. Output comma-separated English visual tags / short descriptive phrases (60~120 words), NOT full narrative sentences;',
            '2. Focus on what is happening right now in [此刻最新回合]: subject count (e.g. 1girl, 1boy), character appearance & clothing from profile, exact pose & action, expression, environment & props, lighting/time/weather, camera angle & framing;',
            '3. Stay strictly faithful to the character profile and conversation — never invent unrelated characters or settings;',
            '4. Do NOT include spoken dialogue, <think> reasoning, explanations, quotes, markdown fences, or "Prompt:" prefix. Output ONLY the prompt.',
        ].join('\n');
    }

    const systemPrompt = [
        'You are an expert AI illustration prompt writer for roleplay scenes.',
        'Your sole task is to convert the character profile and recent roleplay messages into a single accurate visual image prompt depicting the CURRENT scene.',
        'Never continue the roleplay, never reply in character, and never output reasoning or <think> blocks.',
    ].join(' ');

    const userPrompt = [
        '请根据以下角色设定与聊天上下文，为「此刻最新回合」生成用于 AI 绘图的画面提示词。',
        '输出要求：',
        formatRule,
        profileBlock ? `\n【角色与人物参考】\n${profileBlock}` : '',
        '\n【最近聊天记录（按时间顺序，最后一条为此刻画面）】',
        rows.join('\n'),
    ].filter(Boolean).join('\n');

    return { systemPrompt, userPrompt };
}

async function callCustomPromptLlm(systemPrompt, userPrompt, outerSignal) {
    const s = S();
    const active = activeProvider();
    const baseUrl = String(s.promptBaseUrl || '').trim() || active.baseUrl;
    const apiKey = String(s.promptApiKey || '').trim() || active.apiKey;
    const model = String(s.promptModel || '').trim();
    if (!cleanBase(baseUrl)) throw new Error('独立提示词模型未填写 Base URL');
    if (!model) throw new Error('独立提示词模型未填写模型名');

    const url = joinOpenAiUrl(baseUrl, 'chat/completions');
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    outerSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), 45000);

    let res;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers,
            signal: controller.signal,
            body: JSON.stringify({
                model,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt },
                ],
                temperature: 0.4,
                max_tokens: 450,
                stream: false,
            }),
        });
    } finally {
        clearTimeout(timer);
        outerSignal?.removeEventListener('abort', onAbort);
    }

    const text = await res.text();
    if (!res.ok) throw new Error(`提示词模型 HTTP ${res.status}：${text.slice(0, 180)}`);
    const data = JSON.parse(text);
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map(p => p?.text || '').join(' ');
    throw new Error('提示词模型返回内容为空');
}

async function callPromptLlm(systemPrompt, userPrompt, outerSignal) {
    const ctx = getContext();
    const engine = S().promptEngine || 'st_raw';

    if (engine === 'custom_llm') {
        return await callCustomPromptLlm(systemPrompt, userPrompt, outerSignal);
    }

    if (engine === 'st_raw' && typeof ctx.generateRaw === 'function') {
        const res = await ctx.generateRaw({
            systemPrompt,
            prompt: userPrompt,
            responseLength: 450,
        });
        if (typeof res === 'string' && res.trim()) return res;
    }

    const quietFn = ctx.generateQuietPrompt;
    if (typeof quietFn !== 'function') {
        throw new Error('当前酒馆版本不支持 generateRaw / generateQuietPrompt，可改用「独立快速模型」引擎');
    }
    const combined = `${systemPrompt}\n\n${userPrompt}`;
    const res = await quietFn.call(ctx, {
        quietPrompt: combined,
        quietToLoud: false,
        skipWIAN: true,
        responseLength: 450,
    });
    return String(res || '');
}

async function scenePromptFromChat(targetMesId = null, outerSignal = null) {
    const { systemPrompt, userPrompt } = buildScenePromptInputs(targetMesId);
    const rawOut = await callPromptLlm(systemPrompt, userPrompt, outerSignal);
    const cleaned = cleanPromptText(rawOut);
    if (!cleaned) {
        throw new Error('提示词模型未返回有效画面描述（可能只输出了 <think> 思考过程，建议换用「独立推理 generateRaw」或「独立快速模型」）');
    }
    return cleaned;
}

async function resolvePrompt(explicit, targetMesId = null, outerSignal = null) {
    if (explicit && String(explicit).trim()) {
        return withStyle(String(explicit).trim());
    }
    const s = S();
    if (s.promptSource === 'textarea') {
        const v = (document.querySelector('#send_textarea')?.value || '').trim();
        if (!v) throw new Error('输入框当前为空，请先输入画面描述，或将「提示词来源」改为「当前聊天场景」');
        return withStyle(v);
    }
    if (s.promptSource === 'llm_scene') {
        return withStyle(await scenePromptFromChat(targetMesId, outerSignal));
    }
    const wantUser = s.promptSource !== 'last_ai';
    const rawMsg = getLastMessage(wantUser, targetMesId);
    if (!rawMsg) {
        throw new Error(
            wantUser
                ? '你还没有发过消息，当前「提示词来源」为「最近一条我的消息原文」；请改为「当前聊天场景（AI 总结此刻画面）」后再试'
                : '当前聊天没有找到 AI 回复内容'
        );
    }
    return withStyle(truncateSmart(rawMsg, 700));
}

function updateDraftBox(prompt) {
    const draft = document.getElementById('cig_prompt_draft');
    if (draft) draft.value = prompt || '';
}

/* ================= 本地转存 & 插入聊天 ================= */

async function getStHelpers() {
    const ctx = getContext();
    let scriptMod = null;
    let utilsMod = null;
    try { scriptMod = await import('../../../../script.js'); } catch { /* ignore */ }
    try { utilsMod = await import('../../../utils.js'); } catch { /* ignore */ }
    return {
        addOneMessage: ctx.addOneMessage || scriptMod?.addOneMessage,
        saveChat: ctx.saveChat || scriptMod?.saveChat,
        scrollChatToBottom: ctx.scrollChatToBottom || scriptMod?.scrollChatToBottom,
        updateMessageBlock: ctx.updateMessageBlock || scriptMod?.updateMessageBlock,
        saveBase64AsFile: ctx.saveBase64AsFile || utilsMod?.saveBase64AsFile,
    };
}

async function persistImages(urls) {
    if (!S().saveLocal) return urls;
    const { saveBase64AsFile } = await getStHelpers();
    if (typeof saveBase64AsFile !== 'function') return urls;

    const out = [];
    for (let i = 0; i < urls.length; i++) {
        const u = urls[i];
        const m = String(u).match(/^data:image\/([a-z0-9.+-]+);base64,(.+)$/i);
        if (!m) {
            out.push(u);
            continue;
        }
        try {
            const rawExt = m[1].toLowerCase().replace('jpeg', 'jpg').replace('svg+xml', 'svg');
            const ext = /^[a-z0-9]+$/.test(rawExt) ? rawExt : 'png';
            const saved = await saveBase64AsFile(m[2], 'custom_imagegen', `cig_${Date.now()}_${i}`, ext);
            if (typeof saved === 'string' && saved.trim()) {
                out.push(saved.trim());
                continue;
            }
        } catch (e) {
            console.warn('[custom-imagegen] 本地转存 base64 失败，回退 data URL', e);
        }
        out.push(u);
    }
    return out;
}

function findAttachTargetIndex(chat, targetMesId) {
    if (targetMesId !== null && targetMesId !== undefined) {
        const idx = Number(targetMesId);
        if (chat[idx] && !chat[idx].is_system && !chat[idx].extra?.cig_generated) return idx;
    }
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_system || m.extra?.cig_generated) continue;
        if (!m.is_user) return i;
    }
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (m && !m.is_system && !m.extra?.cig_generated) return i;
    }
    return -1;
}

async function insertIntoChat(urls, prompt = '', targetMesId = null) {
    const ctx = getContext();
    const chat = ctx.chat || [];
    const { addOneMessage, saveChat, scrollChatToBottom, updateMessageBlock } = await getStHelpers();
    const mode = S().insertMode || 'media';

    if (mode === 'media' && typeof updateMessageBlock === 'function') {
        const idx = findAttachTargetIndex(chat, targetMesId);
        if (idx >= 0) {
            const target = chat[idx];
            if (!target.extra) target.extra = {};
            if (!Array.isArray(target.extra.media)) target.extra.media = [];
            for (const u of urls) {
                target.extra.media.push({
                    url: u,
                    type: 'image',
                    title: String(prompt || '').slice(0, 200),
                });
            }
            updateMessageBlock(idx, target);
            if (typeof saveChat === 'function') await saveChat();
            if (typeof scrollChatToBottom === 'function' && idx === chat.length - 1) scrollChatToBottom();
            return;
        }
    }

    const asUser = mode === 'user_msg';
    const mes = urls.map(u => `![image](${u})`).join('\n');
    const msg = {
        name: asUser ? (ctx.name1 || 'User') : '插图',
        is_user: asUser,
        is_system: false,
        send_date: Date.now(),
        mes,
        extra: { cig_generated: true, cig_prompt: prompt },
    };
    chat.push(msg);
    if (typeof addOneMessage === 'function') addOneMessage(msg);
    if (typeof saveChat === 'function') await saveChat();
    if (typeof scrollChatToBottom === 'function') scrollChatToBottom();
}

/* ================= 主流程 ================= */

function setStatus(t) {
    const el = document.getElementById('cig_status');
    if (el) el.textContent = t;
}

function openImageModal(src) {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.85);display:flex;align-items:center;justify-content:center;padding:24px;cursor:zoom-out;';
    const img = document.createElement('img');
    img.src = src;
    img.style.cssText = 'max-width:95vw;max-height:92vh;border-radius:8px;box-shadow:0 4px 24px rgba(0,0,0,0.6);';
    overlay.appendChild(img);
    overlay.addEventListener('click', () => overlay.remove());
    document.body.appendChild(overlay);
}

function showPreview(urls, prompt = '', targetMesId = null) {
    const el = document.getElementById('cig_preview');
    if (!el) return;
    el.innerHTML = '';
    urls.slice(0, 4).forEach(u => {
        const wrap = document.createElement('div');
        wrap.className = 'cig-preview-item';

        const img = document.createElement('img');
        img.src = u;
        img.title = '点击查看大图';
        img.addEventListener('click', () => openImageModal(u));
        img.addEventListener('error', () => {
            const err = document.createElement('small');
            err.textContent = '⚠ 图片加载失败，可能是防盗链或链接失效';
            wrap.appendChild(err);
        });

        const actions = document.createElement('div');
        actions.className = 'cig-preview-actions';
        const insertBtn = document.createElement('div');
        insertBtn.className = 'menu_button';
        insertBtn.textContent = '插入这张到聊天';
        insertBtn.addEventListener('click', async () => {
            try {
                await insertIntoChat([u], prompt, targetMesId);
                cigToast('已插入聊天', 'success');
            } catch (e) {
                cigToast('插入失败：' + e.message, 'error');
            }
        });
        actions.appendChild(insertBtn);

        wrap.appendChild(img);
        wrap.appendChild(actions);
        el.appendChild(wrap);
    });
}

async function runGeneration(explicitPrompt, { insert, targetMesId } = {}) {
    console.log('[custom-imagegen] 开始生图', { explicitPrompt, insert, targetMesId });
    if (window.__cigGenerating) {
        cigToast('正在生成中，请等这次完成或点“取消生图”', 'info');
        return [];
    }

    window.__cigGenerating = true;
    currentAbort = new AbortController();
    setGeneratingUi(true);
    const signal = currentAbort.signal;

    try {
        busyStart('正在根据当前对话写画面描述…');
        const prompt = await resolvePrompt(explicitPrompt, targetMesId, signal);
        if (signal.aborted) throw new Error('已取消生图');
        if (!prompt) throw new Error('没取到提示词');

        updateDraftBox(prompt);
        setStatus('提示词：\n' + prompt);
        busyStart('生图中，请稍候…');

        const { urls: rawUrls, provider, mode } = await requestImages(prompt, signal);
        const urls = await persistImages(rawUrls);
        showPreview(urls, prompt, targetMesId);

        if (insert ?? S().autoInsert) {
            await insertIntoChat(urls, prompt, targetMesId);
        }

        setStatus(`✓ ${provider.name} (${mode}) · ${urls.length} 张\n提示词：${prompt}`);
        cigToast(`完成：${provider.name}（${mode}），${urls.length} 张`, 'success');
        return urls;
    } catch (e) {
        console.error('[custom-imagegen] 失败', e);
        setStatus('✗ 失败：\n' + e.message);
        cigToast('失败：' + e.message, 'error');
        return [];
    } finally {
        busyStop();
        currentAbort = null;
        window.__cigGenerating = false;
        setGeneratingUi(false);
    }
}

/* ================= UI 绑定 ================= */

const PROVIDER_FIELDS = [
    ['cig_name', 'name', 'text'],
    ['cig_enabled', 'enabled', 'checkbox'],
    ['cig_mode', 'mode', 'text'],
    ['cig_base_url', 'baseUrl', 'text'],
    ['cig_api_key', 'apiKey', 'text'],
    ['cig_model', 'model', 'text'],
    ['cig_size', 'size', 'text'],
    ['cig_n', 'n', 'number'],
    ['cig_timeout', 'timeout', 'number'],
    ['cig_response_format', 'responseFormat', 'text'],
    ['cig_extra_headers', 'extraHeaders', 'text'],
    ['cig_body_template', 'bodyTemplate', 'text'],
];

const GLOBAL_FIELDS = [
    ['cig_prompt_source', 'promptSource', 'text'],
    ['cig_prompt_engine', 'promptEngine', 'text'],
    ['cig_prompt_base_url', 'promptBaseUrl', 'text'],
    ['cig_prompt_api_key', 'promptApiKey', 'text'],
    ['cig_prompt_model', 'promptModel', 'text'],
    ['cig_prompt_lang', 'promptLang', 'text'],
    ['cig_context_depth', 'contextDepth', 'number'],
    ['cig_include_char_card', 'includeCharCard', 'checkbox'],
    ['cig_include_user_persona', 'includeUserPersona', 'checkbox'],
    ['cig_style_prefix', 'stylePrefix', 'text'],
    ['cig_negative_prompt', 'negativePrompt', 'text'],
    ['cig_insert_mode', 'insertMode', 'text'],
    ['cig_save_local', 'saveLocal', 'checkbox'],
    ['cig_auto_insert', 'autoInsert', 'checkbox'],
    ['cig_auto_gen', 'autoGenerate', 'checkbox'],
    ['cig_fallback', 'fallback', 'checkbox'],
    ['cig_show_mes_btn', 'showMesButton', 'checkbox'],
];

let suppress = false;

function toggleCustomPromptBox() {
    const box = document.getElementById('cig_custom_llm_box');
    if (box) box.classList.toggle('cig-hidden', S().promptEngine !== 'custom_llm');
}

function setFieldValues(targetObj, fields) {
    for (const [id, key, kind] of fields) {
        const el = document.getElementById(id);
        if (!el) continue;
        if (kind === 'checkbox') el.checked = !!targetObj[key];
        else el.value = targetObj[key] ?? '';
    }
}

function fillForm() {
    suppress = true;
    setFieldValues(activeProvider(), PROVIDER_FIELDS);
    setFieldValues(S(), GLOBAL_FIELDS);
    renderProviderSelect();
    toggleCustomPromptBox();
    suppress = false;
}

function renderProviderSelect() {
    const sel = document.getElementById('cig_provider_select');
    if (!sel) return;
    const s = S();
    sel.innerHTML = '';
    for (const p of s.providers) {
        const opt = document.createElement('option');
        opt.value = p.id;
        const off = p.enabled === false ? '[停用] ' : '';
        opt.textContent = `${off}${p.name || '未命名'}${p.model ? ' · ' + p.model : ''}`;
        sel.appendChild(opt);
    }
    sel.value = s.activeId;
}

function bindFieldGroup(fields, getTarget, onAfterChange) {
    for (const [id, key, kind] of fields) {
        const el = document.getElementById(id);
        if (!el) continue;
        const evt = (kind === 'checkbox' || el.tagName === 'SELECT') ? 'change' : 'input';
        el.addEventListener(evt, () => {
            if (suppress) return;
            const target = getTarget();
            if (kind === 'checkbox') {
                target[key] = el.checked;
            } else if (kind === 'number') {
                const n = Number(el.value);
                if (!Number.isNaN(n) && el.value !== '') target[key] = n;
            } else {
                target[key] = el.value;
            }
            saveSettingsDebounced();
            onAfterChange?.(key, target[key]);
        });
    }
}

function bindUi() {
    bindFieldGroup(PROVIDER_FIELDS, activeProvider, (key) => {
        if (key === 'name' || key === 'model' || key === 'enabled') renderProviderSelect();
    });

    bindFieldGroup(GLOBAL_FIELDS, S, (key) => {
        if (key === 'promptEngine') toggleCustomPromptBox();
        if (key === 'showMesButton') injectMessageButtons();
    });

    document.getElementById('cig_provider_select')?.addEventListener('change', (e) => {
        S().activeId = e.target.value;
        saveSettingsDebounced();
        fillForm();
    });

    document.getElementById('cig_toggle_key')?.addEventListener('click', () => {
        const input = document.getElementById('cig_api_key');
        if (!input) return;
        input.type = input.type === 'password' ? 'text' : 'password';
    });

    document.getElementById('cig_add')?.addEventListener('click', () => {
        const s = S();
        const p = newProvider({ name: `中转站 ${s.providers.length + 1}` });
        s.providers.push(p);
        s.activeId = p.id;
        saveSettingsDebounced();
        fillForm();
    });

    document.getElementById('cig_dup')?.addEventListener('click', () => {
        const s = S();
        const src = activeProvider();
        const copy = newProvider({ ...src, id: newProvider().id, name: src.name + ' 副本' });
        s.providers.push(copy);
        s.activeId = copy.id;
        saveSettingsDebounced();
        fillForm();
    });

    document.getElementById('cig_del')?.addEventListener('click', () => {
        const s = S();
        if (s.providers.length <= 1) {
            setStatus('至少保留一个提供商');
            return;
        }
        s.providers = s.providers.filter(p => p.id !== s.activeId);
        s.activeId = s.providers[0].id;
        saveSettingsDebounced();
        fillForm();
    });

    document.getElementById('cig_fetch_models')?.addEventListener('click', async () => {
        const p = activeProvider();
        try {
            setStatus('拉取模型列表…');
            const ids = await fetchModels(p);
            const imageIds = ids.filter(id => IMAGE_MODEL_RE.test(id) && !NOT_IMAGE_RE.test(id));
            const list = document.getElementById('cig_model_list');
            if (list) {
                list.innerHTML = '';
                const source = imageIds.length ? imageIds : ids;
                for (const id of source) {
                    const opt = document.createElement('option');
                    opt.value = id;
                    list.appendChild(opt);
                }
            }
            setStatus(`共 ${ids.length} 个模型，疑似图像 ${imageIds.length} 个：\n${(imageIds.length ? imageIds : ids).slice(0, 20).join('\n')}`);
        } catch (e) {
            setStatus('拉取失败：' + e.message);
        }
    });

    document.getElementById('cig_preview_prompt')?.addEventListener('click', async () => {
        if (window.__cigGenerating) {
            cigToast('正在执行任务，请稍候', 'info');
            return;
        }
        try {
            setStatus('正在根据当前对话生成提示词…');
            const p = await resolvePrompt(null);
            updateDraftBox(p);
            setStatus('提示词已生成（可直接在上方编辑后点「按上方提示词生图」）：\n' + p);
            cigToast('提示词已生成', 'success');
        } catch (e) {
            setStatus('生成提示词失败：' + e.message);
            cigToast('生成提示词失败：' + e.message, 'error');
        }
    });

    document.getElementById('cig_gen_draft')?.addEventListener('click', () => {
        const draft = (document.getElementById('cig_prompt_draft')?.value || '').trim();
        if (!draft) {
            cigToast('上方提示词输入框为空', 'warning');
            return;
        }
        runGeneration(draft, { insert: S().autoInsert });
    });

    document.getElementById('cig_test')?.addEventListener('click', () => runGeneration(null, { insert: false }));
    document.getElementById('cig_gen_chat')?.addEventListener('click', () => runGeneration(null, { insert: true }));
    document.getElementById('cig_cancel')?.addEventListener('click', cancelGeneration);
}

/* ================= 聊天区按钮 & 每条消息按钮 ================= */

function injectChatButton() {
    if (document.getElementById('cig_chat_btn')) return;

    const btn = document.createElement('div');
    btn.id = 'cig_chat_btn';
    btn.className = 'mes_button interactable';
    btn.title = '根据当前对话生图';
    btn.innerHTML = '<i class="fa-solid fa-image"></i>';
    btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        runGeneration(null, { insert: true });
    });

    const place = () => {
        const right = document.getElementById('rightSendForm');
        if (!right) return false;
        right.prepend(btn);
        return true;
    };

    if (!place()) {
        setTimeout(() => {
            if (!place()) {
                btn.classList.add('cig-floating');
                document.body.appendChild(btn);
            }
        }, 1500);
    }
}

function injectMessageButtons() {
    const show = S().showMesButton !== false;
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;

    for (const mesEl of chatEl.querySelectorAll('.mes')) {
        const existing = mesEl.querySelector('.cig_mes_btn');
        if (!show) {
            existing?.remove();
            continue;
        }
        if (existing) continue;
        if (mesEl.getAttribute('is_system') === 'true') continue;

        const container = mesEl.querySelector('.extraMesButtons') || mesEl.querySelector('.mes_buttons');
        if (!container) continue;

        const btn = document.createElement('div');
        btn.className = 'mes_button cig_mes_btn interactable fa-solid fa-image';
        btn.title = '为当前楼层对话生成插图';
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const mesId = Number(mesEl.getAttribute('mesid'));
            runGeneration(null, {
                insert: true,
                targetMesId: Number.isNaN(mesId) ? null : mesId,
            });
        });
        container.prepend(btn);
    }
}

/* ================= 命令 & 自动生图 ================= */

function registerSlashCommand() {
    const ctx = getContext();
    if (!ctx?.SlashCommandParser || !ctx?.SlashCommand) return;
    try {
        ctx.SlashCommandParser.addCommandObject(ctx.SlashCommand.fromProps({
            name: 'cimg',
            callback: async (_named, unnamed) => (await runGeneration(unnamed, { insert: true })).length ? '' : '生图失败，见扩展面板',
            helpString: '用自定义提供商生图：/cimg [提示词]',
        }));
    } catch (e) {
        console.warn('[custom-imagegen] 命令注册失败', e);
    }
}

function registerEventHooks() {
    if (!eventSource || !event_types) return;

    const refreshButtons = () => setTimeout(injectMessageButtons, 50);
    for (const ev of [event_types.CHAT_CHANGED, event_types.MESSAGE_RENDERED, event_types.MESSAGE_UPDATED, event_types.MESSAGE_SWIPED]) {
        if (ev) eventSource.on(ev, refreshButtons);
    }

    if (event_types.MESSAGE_RECEIVED) {
        eventSource.on(event_types.MESSAGE_RECEIVED, async (mesId) => {
            if (!S().autoGenerate || window.__cigGenerating) return;
            const ctx = getContext();
            const msg = ctx.chat?.[mesId];
            if (!msg || msg.is_user || msg.is_system || msg.extra?.cig_generated) return;
            const key = `${ctx.chatId || ''}:${mesId}:${msg.send_date || ''}`;
            if (key === lastAutoGenKey) return;
            lastAutoGenKey = key;
            await runGeneration(null, { insert: true, targetMesId: mesId });
        });
    }
}

jQuery(async () => {
    S();
    try {
        const html = await fetch(new URL('./settings.html', import.meta.url)).then(r => r.text());
        document.getElementById('extensions_settings2')?.insertAdjacentHTML('beforeend', html);
    } catch (e) {
        console.error('[custom-imagegen] 面板加载失败', e);
    }
    fillForm();
    bindUi();
    registerSlashCommand();
    registerEventHooks();
    injectChatButton();
    injectMessageButtons();
    console.log('[custom-imagegen] v0.7.1 loaded');
});

window.CustomImageGen = {
    requestImages,
    runGeneration,
    cancelGeneration,
    insertIntoChat,
    fetchModels,
    resolvePrompt,
    S,
};
