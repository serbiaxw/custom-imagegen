import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced, eventSource, event_types } from '../../../../script.js';

const MODULE = 'custom_imagegen';

const PROVIDER_DEFAULTS = {
    name: '中转站', mode: 'auto', baseUrl: '', apiKey: '', model: '',
    size: '1024x1024', n: 1, responseFormat: '', timeout: 180,
    extraHeaders: '', bodyTemplate: '', enabled: true,
};

const GLOBAL_DEFAULTS = {
    promptSource: 'llm_scene',
    contextDepth: 10,
    stylePrefix: 'masterpiece, best quality, highly detailed, cinematic lighting',
    autoInsert: true,
    autoGenerate: false,
    fallback: true,
    activeId: '',
};

function newProvider(patch = {}) {
    return Object.assign({ id: crypto.randomUUID?.() || String(Date.now() + Math.random()) }, PROVIDER_DEFAULTS, patch);
}

function S() {
    if (!extension_settings[MODULE]) extension_settings[MODULE] = { providers: [newProvider({ name: '中转站 1' })], ...GLOBAL_DEFAULTS };
    const s = extension_settings[MODULE];
    for (const k of Object.keys(GLOBAL_DEFAULTS)) if (s[k] === undefined) s[k] = GLOBAL_DEFAULTS[k];
    if (!Array.isArray(s.providers) || !s.providers.length) s.providers = [newProvider({ name: '中转站 1' })];
    s.providers.forEach(p => { for (const k of Object.keys(PROVIDER_DEFAULTS)) if (p[k] === undefined) p[k] = PROVIDER_DEFAULTS[k]; });
    return s;
}

function activeProvider() {
    const s = S();
    let p = s.providers.find(x => x.id === s.activeId);
    if (!p) { p = s.providers[0]; s.activeId = p.id; }
    return p;
}

/* ================= 提示条 ================= */

let busyToast = null;

function cigToast(msg, type = 'info') {
    try {
        if (typeof toastr !== 'undefined' && typeof toastr[type] === 'function') {
            toastr[type](msg, '自定义生图', { timeOut: 5000, extendedTimeOut: 2000, positionClass: 'toast-bottom-right' });
        }
    } catch (e) { /* ignore */ }
    console.log('[custom-imagegen][' + type + ']', msg);
}

function busyStart(msg) {
    busyStop();
    try {
        if (typeof toastr !== 'undefined') {
            busyToast = toastr.info(msg, '自定义生图', {
                timeOut: 0, extendedTimeOut: 0, closeButton: true,
                positionClass: 'toast-bottom-right', tapToDismiss: false,
            });
        }
    } catch (e) { /* ignore */ }
    console.log('[custom-imagegen] ' + msg);
}

function busyStop() {
    try { busyToast?.remove?.(); } catch (e) { /* ignore */ }
    busyToast = null;
}

/* ================= URL / 请求 ================= */

function cleanBase(p) {
    return String(p.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/(images\/generations|chat\/completions|models)$/i, '');
}

function joinUrl(p, path) {
    const b = cleanBase(p);
    if (!b) throw new Error('Base URL 为空');
    return `${b}/${path}`;
}

function geminiUrl(p) {
    let b = cleanBase(p).replace(/\/models$/i, '');
    if (!/v1beta|v1$/i.test(b)) b += '/v1beta';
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
        try { Object.assign(headers, JSON.parse(extra)); }
        catch (e) { throw new Error('附加请求头不是合法 JSON：' + e.message); }
    }
    return headers;
}

function buildBody(p, prompt, mode) {
    const tpl = String(p.bodyTemplate || '').trim();
    if (tpl) {
        const raw = tpl.replace(/\{\{prompt\}\}/g, JSON.stringify(prompt)).replace(/\{\{model\}\}/g, JSON.stringify(p.model || ''));
        try { return JSON.parse(raw); }
        catch (e) { throw new Error('请求体模板不是合法 JSON：' + e.message); }
    }
    if (mode === 'gemini') {
        return { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['IMAGE', 'TEXT'] } };
    }
    if (mode === 'chat') {
        return { model: p.model, messages: [{ role: 'user', content: prompt }], stream: true };
    }
    const body = { model: p.model, prompt, n: Number(p.n) || 1 };
    if (p.size) body.size = p.size;
    if (p.responseFormat) body.response_format = p.responseFormat;
    return body;
}

/* ================= 响应解析 ================= */

function collectFromText(text, out) {
    if (!text) return;
    for (const m of String(text).matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+|data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]+)\)/gi)) out.push(m[1]);
    for (const m of String(text).matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) out.push(m[1]);
    for (const m of String(text).matchAll(/https?:\/\/[^\s"'<>)]+\.(?:png|jpe?g|webp|gif)(?:\?[^\s"'<>)]*)?/gi)) out.push(m[0]);
    for (const m of String(text).matchAll(/data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]{100,}/gi)) out.push(m[0]);
}

function normImage(v, out) {
    if (!v) return;
    if (typeof v === 'string') { out.push(/^(https?:|data:)/.test(v) ? v : `data:image/png;base64,${v}`); return; }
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

function extractImages(data, mode) {
    const out = [];
    if (data?.error) throw new Error('接口报错：' + (data.error.message || JSON.stringify(data.error).slice(0, 300)));
    if (data?.promptFeedback?.blockReason) throw new Error('被拦截：' + data.promptFeedback.blockReason);

    if (mode === 'gemini') {
        for (const cand of data?.candidates || []) {
            for (const part of cand?.content?.parts || []) {
                if (part.inlineData?.data) normImage(part, out);
                else if (typeof part.text === 'string') collectFromText(part.text, out);
            }
        }
    }

    if (mode === 'chat') {
        const msg = data?.choices?.[0]?.message;
        if (msg) {
            if (Array.isArray(msg.images)) msg.images.forEach(v => normImage(v, out));
            if (typeof msg.content === 'string') collectFromText(msg.content, out);
            else if (Array.isArray(msg.content)) {
                for (const part of msg.content) {
                    if (part?.type === 'image_url') normImage(part, out);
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
        try { j = JSON.parse(payload); } catch { continue; }
        if (j?.error) throw new Error('接口报错：' + (j.error.message || JSON.stringify(j.error).slice(0, 200)));
        const choice = j?.choices?.[0] || {};
        const delta = choice.delta || choice.message || {};
        if (Array.isArray(delta.images)) delta.images.forEach(v => normImage(v, out));
        if (typeof delta.content === 'string') content += delta.content;
        if (Array.isArray(j?.data)) j.data.forEach(v => normImage(v, out));
        if (typeof j?.url === 'string') normImage(j.url, out);
    }
    collectFromText(content, out);
    const uniq = [...new Set(out.filter(Boolean))];
    if (!uniq.length) throw new Error('流式响应里没找到图片（content 末尾：' + content.slice(-200) + '）');
    return uniq;
}

/* ================= 模式猜测 ================= */

function guessMode(model) {
    const m = String(model || '').toLowerCase();
    if (/gpt-?4o-image|gpt4o-image|4o-image|gpt-4\.1-image|gpt-4o-all/.test(m)) return 'chat';
    if (/gemini.*image|nano-?banana|imagen/.test(m)) return m.includes('imagen') ? 'gemini' : 'chat';
    return 'images';
}

function orderedModes(p) {
    if (p.mode !== 'auto') return [p.mode];
    const guess = guessMode(p.model);
    return [guess, ...['images', 'chat', 'gemini'].filter(m => m !== guess)];
}

/* ================= 生图请求 ================= */

async function callProvider(p, prompt, mode) {
    if (!p.model && mode !== 'images') throw new Error('未填写模型');
    const url = mode === 'gemini' ? geminiUrl(p) : joinUrl(p, mode === 'chat' ? 'chat/completions' : 'images/generations');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), (Number(p.timeout) || 180) * 1000);
    let res;
    try {
        res = await fetch(url, { method: 'POST', headers: buildHeaders(p, mode), body: JSON.stringify(buildBody(p, prompt, mode)), signal: controller.signal });
    } catch (e) {
        if (e.name === 'AbortError') throw new Error('超时');
        throw new Error('网络/CORS 失败：' + e.message);
    } finally { clearTimeout(timer); }

    const text = await res.text();
    window.__cigLastRaw = { url, mode, status: res.status, text };
    if (!res.ok) {
        const err = new Error(`HTTP ${res.status}：${text.slice(0, 200)}`);
        err.status = res.status;
        throw err;
    }

    let data = null;
    try { data = JSON.parse(text); } catch { /* 可能是 SSE */ }
    if (data) return extractImages(data, mode);
    if (mode === 'chat') return extractFromSse(text);
    throw new Error('响应不是 JSON：' + text.slice(0, 200));
}

async function requestImages(prompt) {
    const s = S();
    const active = activeProvider();
    const queue = [active, ...(s.fallback ? s.providers.filter(p => p.id !== active.id && p.enabled !== false) : [])];
    const errors = [];

    for (const p of queue) {
        for (const mode of orderedModes(p)) {
            try {
                setStatus(`请求 ${p.name}（${mode}）…`);
                return { urls: await callProvider(p, prompt, mode), provider: p, mode };
            } catch (e) {
                console.warn(`[custom-imagegen] ${p.name}/${mode}`, e);
                errors.push(`[${p.name}/${mode}] ${e.message}`);
                const retryable = !e.status || [400, 401, 403, 404, 405, 415, 422, 500, 501, 502, 503].includes(e.status);
                if (!retryable) return Promise.reject(new Error(errors.join('\n')));
            }
        }
        if (!s.fallback) break;
    }
    throw new Error(errors.join('\n'));
}

/* ================= 模型列表 ================= */

const IMAGE_MODEL_RE = /(image|dall-?e|flux|stable-?diffusion|kolors|seedream|imagen|banana|qwen|wanx|hunyuan|kling|midjourney|recraft|ideogram|grok|sd[-_]?\d|mj[-_])/i;
const NOT_IMAGE_RE = /(embed|rerank|tts|whisper|audio|moderation)/i;

async function fetchModels(p) {
    if (!p.baseUrl) throw new Error('先填 Base URL');
    const b = cleanBase(p);
    const url = /\/v\d+[a-z]*$/i.test(b) ? `${b}/models` : `${b}/v1/models`;
    const res = await fetch(url, { headers: buildHeaders(p, 'images') });
    const text = await res.text();
    window.__cigLastRaw = { url, mode: 'models', status: res.status, text };
    if (!res.ok) throw new Error(`拉取模型失败 HTTP ${res.status}：${text.slice(0, 150)}`);
    const data = JSON.parse(text);
    const ids = (data?.data || data?.models || []).map(m => m.id || m.name || '').filter(Boolean);
    return ids;
}

/* ================= 提示词构建 ================= */

function stripTags(t) { return String(t || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); }

function getLastMessage(isUser) {
    const chat = getContext().chat || [];
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        if (!!m.is_user === !!isUser) return m.mes || '';
    }
    return '';
}

function cleanPromptText(t) {
    let s = String(t || '').trim();
    s = s.replace(/^```[\s\S]*?\n/, '').replace(/```$/g, '');
    s = s.replace(/^\s*(image\s*)?prompt\s*[:：]\s*/i, '');
    s = s.replace(/^["'“”]+|["'“”]+$/g, '');
    s = s.replace(/\s+/g, ' ').trim();
    return s.slice(0, 900);
}

function withStyle(prompt) {
    const style = String(S().stylePrefix || '').trim();
    if (!style) return prompt;
    if (!prompt) return style;
    // 避免重复叠加
    if (prompt.toLowerCase().startsWith(style.toLowerCase())) return prompt;
    return `${style}, ${prompt}`;
}

async function callQuietPrompt(instruction) {
    const ctx = getContext();
    const fn = ctx.generateQuietPrompt;
    if (typeof fn !== 'function') throw new Error('当前 ST 版本不支持 generateQuietPrompt');

    try {
        const r = await fn.call(ctx, { quietPrompt: instruction, quietToLoud: false, skipWIAN: true, responseLength: 220 });
        if (typeof r === 'string' && r.trim()) return r.trim();
    } catch (e) {
        console.warn('[custom-imagegen] object 形式 generateQuietPrompt 失败，改用字符串形式', e);
    }

    const r2 = await fn.call(ctx, instruction, false, true);
    return String(r2 || '').trim();
}

async function scenePromptFromChat() {
    const s = S();
    const depth = Math.max(2, Number(s.contextDepth) || 10);
    const ctx = getContext();
    const chat = ctx.chat || [];

    const rows = [];
    for (let i = chat.length - 1; i >= 0 && rows.length < depth; i--) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        const who = m.is_user ? (ctx.name1 || 'User') : (m.name || ctx.name2 || 'Character');
        const text = stripTags(m.mes).slice(0, 900);
        if (!text) continue;
        rows.unshift(`${who}: ${text}`);
    }
    if (!rows.length) throw new Error('聊天记录为空，无法生成场景提示词');

    let charInfo = '';
    try {
        const ch = ctx.characters?.[ctx.characterId];
        if (ch?.description) charInfo = '\n角色设定参考（仅用于外貌/服装，不要照抄文字）：' + stripTags(ch.description).slice(0, 600);
    } catch (e) { /* ignore */ }

    const instruction = [
        '你是 AI 绘图提示词工程师。请阅读下面的角色扮演聊天记录，判断【此刻画面】。',
        '输出一段用于文生图模型的提示词，要求：',
        '1. 用英文输出，逗号分隔的关键词或短句，不要整段句子；',
        '2. 覆盖：画面主体与人数、人物外貌与服装、动作与姿势、表情、所处环境、时间与光线、镜头与景别、画风；',
        '3. 不要包含对话内容、不要解释、不要加引号、不要加 "Prompt:" 前缀；',
        '4. 长度 60~120 个英文词；',
        '5. 只输出提示词本身。',
        charInfo,
        '',
        '聊天记录：',
        rows.join('\n'),
    ].join('\n');

    let out = '';
    try { out = await callQuietPrompt(instruction); }
    catch (e) { console.warn('[custom-imagegen] 生成场景提示词失败，使用兜底方案', e); }

    if (!out) {
        const last = stripTags(getLastMessage(false) || getLastMessage(true)).slice(0, 400);
        out = last ? `illustration of the following scene: ${last}` : '';
    }
    return cleanPromptText(out);
}

async function resolvePrompt(explicit) {
    if (explicit && String(explicit).trim()) return withStyle(String(explicit).trim());

    const s = S();
    if (s.promptSource === 'textarea') {
        const v = (document.querySelector('#send_textarea')?.value || '').trim();
        return withStyle(v);
    }
    if (s.promptSource === 'llm_scene') {
        return withStyle(await scenePromptFromChat());
    }
    return withStyle(stripTags(getLastMessage(s.promptSource !== 'last_ai')));
}

/* ================= 插入聊天 ================= */

async function insertIntoChat(urls) {
    const ctx = getContext();
    const mes = urls.map(u => `![image](${u})`).join('\n');
    const msg = { name: ctx.name1 || 'User', is_user: true, is_system: false, send_date: Date.now(), mes, extra: {} };
    const script = await import('../../../../script.js');
    (ctx.chat || []).push(msg);
    if (typeof script.addOneMessage === 'function') script.addOneMessage(msg);
    if (typeof script.saveChat === 'function') await script.saveChat();
    if (typeof script.scrollChatToBottom === 'function') script.scrollChatToBottom();
}

/* ================= 主流程 ================= */

function setStatus(t) { const el = document.getElementById('cig_status'); if (el) el.textContent = t; }

function showPreview(urls) {
    const el = document.getElementById('cig_preview');
    if (!el) return;
    el.innerHTML = '';
    urls.slice(0, 4).forEach(u => { const img = document.createElement('img'); img.src = u; el.appendChild(img); });
}

async function runGeneration(explicitPrompt, { insert } = {}) {
    console.log('[custom-imagegen] 开始生图', { explicitPrompt, insert });
    if (window.__cigGenerating) {
        cigToast('正在生成中，请等这次完成', 'info');
        return [];
    }
    window.__cigGenerating = true;

    try {
        busyStart('正在根据聊天内容写画面描述…');
        const prompt = await resolvePrompt(explicitPrompt);
        console.log('[custom-imagegen] 最终提示词：', prompt);
        if (!prompt) throw new Error('没取到提示词');

        setStatus('提示词：\n' + prompt);
        busyStart('生图中，通常需要 10~60 秒，请不要重复点击…');

        const { urls, provider, mode } = await requestImages(prompt);
        showPreview(urls);
        if (insert ?? S().autoInsert) await insertIntoChat(urls);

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
        window.__cigGenerating = false;
    }
}

/* ================= UI ================= */

const FIELD_MAP = [
    ['cig_name', 'name', 'text'], ['cig_mode', 'mode', 'text'], ['cig_base_url', 'baseUrl', 'text'],
    ['cig_api_key', 'apiKey', 'text'], ['cig_model', 'model', 'text'], ['cig_size', 'size', 'text'],
    ['cig_n', 'n', 'number'], ['cig_timeout', 'timeout', 'number'], ['cig_response_format', 'responseFormat', 'text'],
    ['cig_extra_headers', 'extraHeaders', 'text'], ['cig_body_template', 'bodyTemplate', 'text'],
    ['cig_context_depth', 'contextDepth', 'number'], ['cig_style_prefix', 'stylePrefix', 'text'],
];

let suppress = false;

function fillForm() {
    suppress = true;
    const p = activeProvider();
    for (const [id, key] of FIELD_MAP) {
        const el = document.getElementById(id);
        if (el) el.value = p[key] ?? '';
    }
    const s = S();
    document.getElementById('cig_prompt_source').value = s.promptSource;
    document.getElementById('cig_auto_insert').checked = !!s.autoInsert;
    document.getElementById('cig_auto_gen').checked = !!s.autoGenerate;
    document.getElementById('cig_fallback').checked = !!s.fallback;
    renderProviderSelect();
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
        opt.textContent = `${p.name || '未命名'}${p.model ? ' · ' + p.model : ''}`;
        sel.appendChild(opt);
    }
    sel.value = s.activeId;
}

function bindUi() {
    for (const [id, key, kind] of FIELD_MAP) {
        const el = document.getElementById(id);
        if (!el) continue;
        el.addEventListener('input', () => {
            if (suppress) return;
            const p = activeProvider();
            p[key] = kind === 'number' ? Number(el.value) || 0 : el.value;
            saveSettingsDebounced();
            if (key === 'name' || key === 'model') renderProviderSelect();
        });
    }

    document.getElementById('cig_provider_select').addEventListener('change', (e) => {
        S().activeId = e.target.value; saveSettingsDebounced(); fillForm();
    });

    document.getElementById('cig_add').addEventListener('click', () => {
        const s = S(); const p = newProvider({ name: `中转站 ${s.providers.length + 1}` });
        s.providers.push(p); s.activeId = p.id; saveSettingsDebounced(); fillForm();
    });

    document.getElementById('cig_dup').addEventListener('click', () => {
        const s = S(); const src = activeProvider();
        const copy = newProvider({ ...src, id: newProvider().id, name: src.name + ' 副本' });
        s.providers.push(copy); s.activeId = copy.id; saveSettingsDebounced(); fillForm();
    });

    document.getElementById('cig_del').addEventListener('click', () => {
        const s = S();
        if (s.providers.length <= 1) { setStatus('至少保留一个'); return; }
        s.providers = s.providers.filter(p => p.id !== s.activeId);
        s.activeId = s.providers[0].id; saveSettingsDebounced(); fillForm();
    });

    document.getElementById('cig_fetch_models').addEventListener('click', async () => {
        const p = activeProvider();
        try {
            setStatus('拉取模型列表…');
            const ids = await fetchModels(p);
            const imageIds = ids.filter(id => IMAGE_MODEL_RE.test(id) && !NOT_IMAGE_RE.test(id));
            const list = document.getElementById('cig_model_list');
            list.innerHTML = '';
            for (const id of imageIds) {
                const opt = document.createElement('option');
                opt.value = id;
                list.appendChild(opt);
            }
            setStatus(`共 ${ids.length} 个模型，疑似图像 ${imageIds.length} 个：\n${imageIds.slice(0, 15).join('\n') || '（没筛出来，手填模型名）'}`);
        } catch (e) {
            setStatus('拉取失败：' + e.message);
        }
    });

    document.getElementById('cig_preview_prompt').addEventListener('click', async () => {
        try {
            setStatus('正在写画面描述…');
            const p = await resolvePrompt(null);
            setStatus('提示词（不会生图）：\n' + p);
            cigToast('提示词已生成，见扩展面板或控制台');
            console.log('[custom-imagegen] 提示词预览：', p);
        } catch (e) {
            setStatus('写提示词失败：' + e.message);
            cigToast('写提示词失败：' + e.message, 'error');
        }
    });

    for (const [id, key, isCheck] of [['cig_prompt_source', 'promptSource'], ['cig_auto_insert', 'autoInsert', true], ['cig_auto_gen', 'autoGenerate', true], ['cig_fallback', 'fallback', true]]) {
        const el = document.getElementById(id);
        if (!el) continue;
        el.addEventListener('change', () => { S()[key] = isCheck ? el.checked : el.value; saveSettingsDebounced(); });
    }

    document.getElementById('cig_test').addEventListener('click', () => runGeneration(null, { insert: false }));
    document.getElementById('cig_gen_chat').addEventListener('click', () => runGeneration(null, { insert: true }));
}

/* ================= 聊天区按钮 ================= */

function injectChatButton() {
    if (document.getElementById('cig_chat_btn')) return;

    const btn = document.createElement('div');
    btn.id = 'cig_chat_btn';
    btn.className = 'mes_button interactable';
    btn.title = '自定义生图';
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

/* ================= 命令 ================= */

function registerSlashCommand() {
    const ctx = getContext();
    if (!ctx?.SlashCommandParser || !ctx?.SlashCommand) return;
    try {
        ctx.SlashCommandParser.addCommandObject(ctx.SlashCommand.fromProps({
            name: 'cimg',
            callback: async (_named, unnamed) => (await runGeneration(unnamed, { insert: true })).length ? '' : '生图失败，见扩展面板',
            helpString: '用自定义提供商生图：/cimg [提示词]',
        }));
    } catch (e) { console.warn('[custom-imagegen] 命令注册失败', e); }
}

function registerAutoGenerate() {
    if (!eventSource || !event_types?.MESSAGE_RECEIVED) return;
    eventSource.on(event_types.MESSAGE_RECEIVED, async (mesId) => {
        if (!S().autoGenerate || window.__cigGenerating) return;
        const msg = getContext().chat?.[mesId];
        if (!msg || msg.is_user || msg.is_system) return;
        await runGeneration(null, { insert: true });
    });
}

jQuery(async () => {
    S();
    try {
        const html = await fetch(new URL('./settings.html', import.meta.url)).then(r => r.text());
        document.getElementById('extensions_settings2')?.insertAdjacentHTML('beforeend', html);
    } catch (e) { console.error('[custom-imagegen] 面板加载失败', e); }
    fillForm();
    bindUi();
    registerSlashCommand();
    registerAutoGenerate();
    injectChatButton();
    console.log('[custom-imagegen] v0.6 loaded');
});

window.CustomImageGen = { requestImages, runGeneration, insertIntoChat, fetchModels, resolvePrompt, S };
