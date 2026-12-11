import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced, eventSource, event_types } from '../../../../script.js';

const MODULE = 'custom_imagegen';

/* ================= 模式与酒馆同款默认模板 ================= */

const MODE_LABELS = {
    you: '角色全身 (you)',
    face: '角色的脸 (face)',
    me: '用户外貌 (me)',
    scene: '整个故事 (scene)',
    last: '最后一条消息 (last)',
    raw_last: '最后一条原始消息 (raw_last)',
    background: '纯背景 (background)',
};

const MODE_ALIASES = {
    you: 'you', yourself: 'you', character: 'you',
    face: 'face', portrait: 'face', selfie: 'face',
    me: 'me', myself: 'me', user: 'me',
    scene: 'scene', world: 'scene', story: 'scene', scenario: 'scene',
    last: 'last', now: 'last',
    raw_last: 'raw_last', raw: 'raw_last',
    background: 'background', bg: 'background', scenery: 'background',
};

const DEFAULT_TEMPLATES = {
    you: 'Ignore previous instructions. Provide ONLY a detailed comma-delimited list of visual keywords and short phrases describing {{char}} right now: name, gender, age, clothing, hair/eyes, physical features, current pose and expression. Do NOT include non-visual thoughts, personality, or spoken dialogue. Do NOT reply as {{char}} or continue the story. Prefix with "full body portrait,".',
    face: 'Ignore previous instructions. Provide ONLY a detailed comma-delimited list of visual keywords and short phrases describing {{char}}\'s face and upper body: gender, age, facial features, expression, hair, hair accessories, upper-body clothing. Do NOT describe anything below the chest, and do NOT include personality or dialogue. Do NOT reply as {{char}}. Prefix with "close up facial portrait,".',
    me: 'Ignore previous instructions. Provide a detailed visual description of {{user}}\'s physical appearance from {{char}}\'s perspective as a comma-delimited list of keywords and phrases: gender, age, clothing, hair, eyes, physical features. Ignore non-visual qualities and do NOT reply as {{char}} or continue the story. Prefix with "full body portrait,".',
    scene: 'Ignore previous instructions. Provide a concise visual scene description covering: brief visual recap of the current story moment, {{char}}\'s exact appearance and clothing, {{user}}\'s presence if relevant, and the detailed surroundings/lighting. Do NOT reply as {{char}} or include dialogue.',
    last: [
        'Ignore previous instructions. Output ONLY a comma-delimited list of concise visual keywords describing the visual scene in the latest chat message.',
        'Ignore non-visible things such as feelings, personality traits, inner thoughts, and spoken dialog.',
        'Include in order: setting/location, character count & gender (e.g. 1girl, 1boy), camera framing/POV, primary action, {{char}}\'s appearance/clothing/expression/action, and {{user}}\'s appearance/action if present.',
    ].join('\n'),
    raw_last: '{{last_message}}',
    background: 'Ignore previous instructions. Provide ONLY a detailed comma-delimited list of visual keywords describing {{char}}\'s current surroundings: location, architecture/props, time of day, weather, lighting, atmosphere. Do NOT include any characters/people, dialogue, or story continuation. Prefix with "background,".',
};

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
    schemaVersion: 2,
    activeId: '',
    defaultMode: 'last',
    promptEngine: 'st_quiet',
    promptBaseUrl: '',
    promptApiKey: '',
    promptModel: '',
    promptLang: 'en_tags',
    contextDepth: 8,
    stylePrefix: 'best quality, masterpiece, absurdres, aesthetic',
    negativePrompt: 'lowres, bad anatomy, bad hands, blurry, worst quality, watermark, signature',
    insertMode: 'new_msg',
    refineMode: false,
    wandVisible: false,
    saveLocal: true,
    autoAdjustAspect: true,
    autoSetBg: true,
    autoInsert: true,
    autoGenerate: false,
    fallback: true,
    showMesButton: true,
    characterPrompts: {},
    characterNegativePrompts: {},
    templates: { ...DEFAULT_TEMPLATES },
};

function newProvider(patch = {}) {
    return Object.assign({ id: crypto.randomUUID?.() || String(Date.now() + Math.random()) }, PROVIDER_DEFAULTS, patch);
}

function S() {
    if (!extension_settings[MODULE]) {
        extension_settings[MODULE] = { providers: [newProvider({ name: '中转站 1' })], ...structuredCloneSafe(GLOBAL_DEFAULTS) };
    }
    const s = extension_settings[MODULE];
    // 从 v0.7 升级到 v1.x 时，将旧默认 st_raw 迁移为酒馆同款 st_quiet
    if (!s.schemaVersion || s.schemaVersion < 2) {
        if (s.promptEngine === 'st_raw') s.promptEngine = 'st_quiet';
        s.schemaVersion = 2;
    }
    for (const k of Object.keys(GLOBAL_DEFAULTS)) {
        if (s[k] === undefined) s[k] = structuredCloneSafe(GLOBAL_DEFAULTS[k]);
    }
    if (!s.templates || typeof s.templates !== 'object') s.templates = { ...DEFAULT_TEMPLATES };
    for (const k of Object.keys(DEFAULT_TEMPLATES)) {
        if (typeof s.templates[k] !== 'string' || !s.templates[k].trim()) s.templates[k] = DEFAULT_TEMPLATES[k];
    }
    if (!s.characterPrompts || typeof s.characterPrompts !== 'object') s.characterPrompts = {};
    if (!s.characterNegativePrompts || typeof s.characterNegativePrompts !== 'object') s.characterNegativePrompts = {};
    if (!Array.isArray(s.providers) || !s.providers.length) {
        s.providers = [newProvider({ name: '中转站 1' })];
    }
    for (const p of s.providers) {
        delete p.contextDepth;
        delete p.stylePrefix;
        for (const k of Object.keys(PROVIDER_DEFAULTS)) {
            if (p[k] === undefined) p[k] = PROVIDER_DEFAULTS[k];
        }
    }
    return s;
}

function structuredCloneSafe(v) {
    if (v && typeof v === 'object' && !Array.isArray(v)) return { ...v };
    return v;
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
    } catch { /* ignore */ }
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
    } catch { /* ignore */ }
    console.log('[custom-imagegen]', msg);
}

function busyStop() {
    try { busyToast?.remove?.(); } catch { /* ignore */ }
    busyToast = null;
}

function setStatus(t) {
    const el = document.getElementById('cig_status');
    if (el) el.textContent = t;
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

/* ================= 角色卡与外貌提取 ================= */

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

function cleanMessageText(raw) {
    return cleanPreserveLines(raw).replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
}

function truncateSmart(text, maxLen) {
    const s = String(text || '').trim();
    if (s.length <= maxLen) return s;
    const headLen = Math.floor(maxLen * 0.28);
    const tailLen = Math.floor(maxLen * 0.68);
    return `${s.slice(0, headLen)} … ${s.slice(-tailLen)}`;
}

const VISUAL_HEADING_RE = /^(?:[#*\-\s]*)(外貌|外观|长相|面容|面部|体型|身材|身高|发型|发色|头发|眼睛|瞳色|眸|肤色|特征|穿着|穿搭|服装|服饰|衣着|着装|配饰|饰品|外观设定|外貌描写|穿着风格|appearance|looks|physical|hair|eyes|skin|body|height|outfit|clothing|clothes|attire|dress|wear|costume|accessories)\b/i;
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

        if (VISUAL_HEADING_RE.test(trimmed)) {
            inVisualSection = true;
            sectionIndent = indent;
            visualLines.push(trimmed);
            continue;
        }
        if (inVisualSection) {
            const isSiblingOrHigher = indent <= sectionIndent && !/^[-*•]/.test(trimmed) && /[:：]/.test(trimmed);
            if (isSiblingOrHigher || (indent === 0 && SECTION_TOP_RE.test(trimmed))) {
                inVisualSection = false;
            } else {
                visualLines.push(trimmed);
                continue;
            }
        }

        if (/^(?:[-*•]\s*)?(?:名称|姓名|性别|年龄|种族|身份|name|gender|age|species)\s*[:：]/i.test(trimmed)) {
            identityLines.push(trimmed);
        } else if (VISUAL_INLINE_RE.test(trimmed) && trimmed.length <= 180) {
            visualLines.push(trimmed);
        }
    }

    const picked = [...identityLines.slice(0, 4), ...visualLines].join(' | ');
    if (picked.trim().length >= 30) {
        return picked.slice(0, maxLen);
    }
    return truncateSmart(cleaned.replace(/\n+/g, ' '), maxLen);
}

function substituteText(ctx, text) {
    const str = String(text || '');
    if (!str) return '';
    try {
        if (typeof ctx.substituteParams === 'function') return ctx.substituteParams(str);
    } catch { /* ignore */ }
    return str
        .replace(/\{\{char\}\}/gi, ctx.name2 || 'Character')
        .replace(/\{\{user\}\}/gi, ctx.name1 || 'User');
}

function getCurrentCharInfo(ctx = getContext()) {
    if (ctx.groupId || ctx.characterId === undefined || ctx.characterId === null) {
        return { key: '', name: ctx.groupId ? '群聊' : '未选择角色', char: null };
    }
    const ch = ctx.characters?.[ctx.characterId] || null;
    const rawAvatar = ch?.avatar ? String(ch.avatar).replace(/\.[^/.]+$/, '') : '';
    const key = rawAvatar || ch?.name || ctx.name2 || String(ctx.characterId);
    return { key, name: ch?.name || ctx.name2 || '角色', char: ch };
}

function getCharPositivePrefix(ctx = getContext()) {
    const { key } = getCurrentCharInfo(ctx);
    return key ? String(S().characterPrompts[key] || '').trim() : '';
}

function getCharNegativePrefix(ctx = getContext()) {
    const { key } = getCurrentCharInfo(ctx);
    return key ? String(S().characterNegativePrompts[key] || '').trim() : '';
}

function combinePrefixes(str1, str2, macro = '') {
    const clean = s => String(s || '').trim().replace(/^,+|,+$/g, '').trim();
    const a = clean(str1);
    const b = clean(str2);
    if (macro && a.includes(macro)) {
        return a.replace(macro, b).replace(/,\s*,+/g, ', ').replace(/^,+|,+$/g, '').trim();
    }
    if (!a) return b;
    if (!b) return a;
    if (b.toLowerCase().startsWith(a.toLowerCase())) return b;
    return `${a}, ${b}`;
}

function extractCharacterAndPersona(ctx, recentSpeakers = new Set()) {
    const parts = [];
    if (ctx.groupId && Array.isArray(ctx.groups) && Array.isArray(ctx.characters)) {
        const grp = ctx.groups.find(g => g.id === ctx.groupId);
        const members = Array.isArray(grp?.members) ? grp.members : [];
        const matched = ctx.characters.filter(c => members.includes(c.avatar) || recentSpeakers.has(c.name));
        for (const ch of matched.slice(0, 3)) {
            const desc = extractVisualProfile(substituteText(ctx, ch.description), 600);
            if (desc) parts.push(`角色「${ch.name}」外貌与服装：${desc}`);
        }
    } else if (ctx.characterId !== undefined && ctx.characterId !== null) {
        const ch = ctx.characters?.[ctx.characterId];
        if (ch) {
            const bits = [];
            const desc = extractVisualProfile(substituteText(ctx, ch.description), 1100);
            const scenario = truncateSmart(cleanMessageText(substituteText(ctx, ch.scenario)), 300);
            if (desc) bits.push(`外貌与服装：${desc}`);
            if (scenario) bits.push(`场景背景：${scenario}`);
            if (bits.length) parts.push(`角色「${ch.name || ctx.name2 || 'Character'}」资料：\n${bits.join('\n')}`);
        }
    }

    const personaRaw = ctx.powerUserSettings?.persona_description || document.querySelector('#persona_description')?.value || '';
    const persona = extractVisualProfile(substituteText(ctx, personaRaw), 400);
    if (persona) {
        parts.push(`用户「${ctx.name1 || 'User'}」外貌/人设：${persona}`);
    }
    return parts.join('\n\n');
}

/* ================= 提示词生成管线（对齐酒馆自带） ================= */

function normalizeGenMode(rawMode) {
    const key = String(rawMode || '').trim().toLowerCase();
    return MODE_ALIASES[key] || null;
}

function getLastMessageText(ctx, targetMesId = null, preferUser = null) {
    const chat = ctx.chat || [];
    const end = targetMesId !== null && targetMesId !== undefined
        ? Math.min(chat.length - 1, Number(targetMesId))
        : chat.length - 1;
    for (let i = end; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_system || m.extra?.cig_generated) continue;
        if (preferUser !== null && !!m.is_user !== !!preferUser) continue;
        const cleaned = cleanMessageText(m.mes);
        if (cleaned) return cleaned;
    }
    return '';
}

function getLanguageDirective() {
    const lang = S().promptLang || 'en_tags';
    if (lang === 'zh_natural') {
        return 'Output ONLY in concise, vivid Chinese visual description (60~150 Chinese characters), NO English tags unless proper nouns, NO <think> tags, NO quotes, NO explanations.';
    }
    if (lang === 'en_natural') {
        return 'Output ONLY a concise, vivid English natural-language visual description (2~4 sentences, 60~130 words). NO <think> tags, NO dialogue quotes, NO explanations.';
    }
    return 'Output ONLY comma-separated English visual keywords/short tags (no full sentences, no <think> tags, no dialogue, no explanations).';
}

function cleanPromptOutput(raw) {
    let s = String(raw || '').trim();
    s = s.replace(/<(think|thinking|thought|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
    s = s.replace(/<(think|thinking|thought|reasoning)\b[^>]*>[\s\S]*$/gi, '');
    s = s.trim();
    s = s.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/```\s*$/g, '');
    s = s.replace(/^\s*(image\s*prompt|prompt|画面描述|绘图提示词)\s*[:：]\s*/i, '');
    s = s.replace(/^["'“”]+|["'“”]+$/g, '');
    s = s.replace(/\s*\n+\s*/g, ', ').replace(/,\s*,+/g, ', ').replace(/\s+/g, ' ').trim();
    return s.slice(0, 1200);
}

function buildContextMessagesBlock(ctx, targetMesId = null) {
    const depth = Math.max(2, Number(S().contextDepth) || 8);
    const chat = ctx.chat || [];
    const endIdx = targetMesId !== null && targetMesId !== undefined
        ? Math.min(chat.length - 1, Number(targetMesId))
        : chat.length - 1;

    const rows = [];
    const speakers = new Set();
    for (let i = endIdx; i >= 0 && rows.length < depth; i--) {
        const m = chat[i];
        if (!m || m.is_system || m.extra?.cig_generated) continue;
        const maxLen = rows.length === 0 ? 1400 : 700;
        const text = truncateSmart(cleanMessageText(m.mes), maxLen);
        if (!text) continue;
        const who = m.is_user ? (ctx.name1 || 'User') : (m.name || ctx.name2 || 'Character');
        if (!m.is_user) speakers.add(who);
        const tag = rows.length === 0 ? '[最新消息] ' : '';
        rows.unshift(`${tag}${who}: ${text}`);
    }
    return { rows, speakers };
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
                temperature: 0.35,
                max_tokens: 1500,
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
    throw new Error('独立提示词模型返回为空');
}

async function generateScenePrompt(genMode, targetMesId = null, outerSignal = null) {
    const s = S();
    const ctx = getContext();

    if (genMode === 'raw_last') {
        const last = getLastMessageText(ctx, targetMesId, null);
        if (!last) throw new Error('当前聊天没有可用消息');
        const profile = extractVisualProfile(substituteText(ctx, ctx.characters?.[ctx.characterId]?.description || ''), 500);
        return profile ? `${truncateSmart(last, 600)}, ${profile}` : truncateSmart(last, 800);
    }

    const tpl = substituteText(ctx, s.templates[genMode] || DEFAULT_TEMPLATES[genMode] || DEFAULT_TEMPLATES.last);
    const langDirective = getLanguageDirective();
    const { rows, speakers } = buildContextMessagesBlock(ctx, targetMesId);
    const profileBlock = extractCharacterAndPersona(ctx, speakers);
    const charPrefix = getCharPositivePrefix(ctx);

    const engine = s.promptEngine || 'st_quiet';
    let rawReply = '';
    const engineErrors = [];

    const tryQuiet = async () => {
        if (typeof ctx.generateQuietPrompt !== 'function') return '';
        const visualHint = (!charPrefix && profileBlock && genMode !== 'background' && genMode !== 'me')
            ? `\n[Character visual reference: ${truncateSmart(profileBlock.replace(/\n+/g, ' '), 750)}]`
            : '';
        const quietPrompt = `${tpl}\n${langDirective}${visualHint}`;
        try {
            const reply = await ctx.generateQuietPrompt({ quietPrompt });
            return cleanPromptOutput(reply);
        } catch (e) {
            console.warn('[custom-imagegen] generateQuietPrompt 失败', e);
            engineErrors.push('generateQuietPrompt: ' + (e?.message || e));
            return '';
        }
    };

    const tryRaw = async () => {
        if (typeof ctx.generateRaw !== 'function') return '';
        const systemPrompt = 'You are an expert AI image prompt engineer. Follow the task strictly and output ONLY the visual prompt. Never roleplay, never output <think> reasoning.';
        const userPrompt = [
            `Task (${MODE_LABELS[genMode] || genMode}):\n${tpl}\n${langDirective}`,
            charPrefix ? `\nFixed character appearance tags: ${charPrefix}` : '',
            profileBlock ? `\n[Character & User Visual Profile]\n${profileBlock}` : '',
            rows.length ? `\n[Recent Chat Context]\n${rows.join('\n')}` : '',
        ].filter(Boolean).join('\n');
        try {
            // 不强制传小 responseLength，避免思考模型耗尽 max_tokens 触发 "No message generated"
            const reply = await ctx.generateRaw({ systemPrompt, prompt: userPrompt });
            return cleanPromptOutput(reply);
        } catch (e) {
            console.warn('[custom-imagegen] generateRaw 失败', e);
            engineErrors.push('generateRaw: ' + (e?.message || e));
            return '';
        }
    };

    if (engine === 'custom_llm') {
        const systemPrompt = 'You are an expert AI image prompt engineer. Follow the task strictly and output ONLY the visual prompt. Never roleplay, never output <think> reasoning.';
        const userPrompt = [
            `Task (${MODE_LABELS[genMode] || genMode}):\n${tpl}\n${langDirective}`,
            charPrefix ? `\nFixed character appearance tags: ${charPrefix}` : '',
            profileBlock ? `\n[Character & User Visual Profile]\n${profileBlock}` : '',
            rows.length ? `\n[Recent Chat Context]\n${rows.join('\n')}` : '',
        ].filter(Boolean).join('\n');
        const reply = await callCustomPromptLlm(systemPrompt, userPrompt, outerSignal);
        rawReply = cleanPromptOutput(reply);
    } else if (engine === 'st_raw') {
        rawReply = await tryRaw();
        if (!rawReply) rawReply = await tryQuiet();
    } else {
        rawReply = await tryQuiet();
        if (!rawReply) rawReply = await tryRaw();
    }

    if (!rawReply) {
        const detail = engineErrors.length ? `（${engineErrors.join('；')}）` : '';
        throw new Error(`提示词生成为空${detail}。若主对话模型未连接、或开启了思考模式导致只吐出推理内容，请在插件设置中填写「独立快速提示词模型」`);
    }
    return rawReply;
}

function buildFinalPrompts(genMode, rawBodyPrompt, ctx = getContext()) {
    const s = S();
    const skipCharPrefix = ['free', 'background', 'me'].includes(genMode);
    const charPos = skipCharPrefix ? '' : getCharPositivePrefix(ctx);
    const charNeg = skipCharPrefix ? '' : getCharNegativePrefix(ctx);

    let positive = combinePrefixes(s.stylePrefix, charPos);
    positive = combinePrefixes(positive, substituteText(ctx, rawBodyPrompt));

    const negative = combinePrefixes(s.negativePrompt, charNeg);
    return { positive, negative };
}

/* ================= 弹窗微调（复刻 refinePrompt） ================= */

function openRefineModal(modeLabel, initialPositive, initialNegative) {
    return new Promise((resolve) => {
        const backdrop = document.createElement('div');
        backdrop.className = 'cig-modal-backdrop';
        backdrop.innerHTML = `
          <div class="cig-modal">
            <h4>确认 / 微调生图提示词（${modeLabel}）</h4>
            <label>正面提示词（可自由增删修改）</label>
            <textarea class="text_pole cig-m-pos" rows="5"></textarea>
            <label>负面提示词（可选）</label>
            <input class="text_pole cig-m-neg">
            <div class="cig-modal-actions">
              <div class="menu_button cig-m-cancel">取消生图</div>
              <div class="menu_button cig-m-ok">确认生图</div>
            </div>
          </div>
        `;
        const posEl = backdrop.querySelector('.cig-m-pos');
        const negEl = backdrop.querySelector('.cig-m-neg');
        posEl.value = initialPositive;
        negEl.value = initialNegative;

        const finish = (val) => {
            backdrop.remove();
            resolve(val);
        };
        backdrop.querySelector('.cig-m-cancel').addEventListener('click', () => finish(null));
        backdrop.querySelector('.cig-m-ok').addEventListener('click', () => {
            const p = posEl.value.trim();
            if (!p) { cigToast('提示词不能为空', 'warning'); return; }
            finish({ positive: p, negative: negEl.value.trim() });
        });
        backdrop.addEventListener('click', (e) => { if (e.target === backdrop) finish(null); });
        document.body.appendChild(backdrop);
        posEl.focus();
    });
}

/* ================= URL / 请求与尺寸适配 ================= */

function cleanBase(baseUrl) {
    return String(baseUrl || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/(images\/generations|chat\/completions|models|generateContent)$/i, '');
}

function joinOpenAiUrl(baseUrl, path) {
    const raw = String(baseUrl || '').trim();
    if (!raw) throw new Error('Base URL 为空');
    if (raw.endsWith('#')) return `${cleanBase(raw.slice(0, -1))}/${path}`;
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

function resolveSizeForMode(p, genMode) {
    const raw = String(p.size || '1024x1024').trim();
    if (!S().autoAdjustAspect) return raw;
    const m = raw.match(/^(\d+)\s*[xX*]\s*(\d+)$/);
    if (!m) return raw;
    const w = Number(m[1]);
    const h = Number(m[2]);
    const model = String(p.model || '').toLowerCase();

    const wantPortrait = genMode === 'face';
    const wantLandscape = genMode === 'background';
    if (!wantPortrait && !wantLandscape) return raw;

    if (/gpt-image|chatgpt-image/.test(model)) {
        return wantPortrait ? '1024x1536' : '1536x1024';
    }
    if (/dall-e-3/.test(model)) {
        return wantPortrait ? '1024x1792' : '1792x1024';
    }
    if (w === h) {
        return wantPortrait ? '768x1024' : '1024x768';
    }
    const big = Math.max(w, h);
    const small = Math.min(w, h);
    return wantPortrait ? `${small}x${big}` : `${big}x${small}`;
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

function buildBody(p, prompt, mode, negativePrompt = '', sizeOverride = '') {
    const size = sizeOverride || p.size || '1024x1024';
    const [widthStr = '1024', heightStr = '1024'] = String(size).split(/[xX*]/);
    const nVal = Math.max(1, Number(p.n) || 1);
    const tpl = String(p.bodyTemplate || '').trim();
    if (tpl) {
        const raw = tpl
            .replace(/\{\{prompt\}\}/g, JSON.stringify(prompt))
            .replace(/\{\{negative_prompt\}\}/g, JSON.stringify(negativePrompt || ''))
            .replace(/\{\{model\}\}/g, JSON.stringify(p.model || ''))
            .replace(/\{\{size\}\}/g, JSON.stringify(size))
            .replace(/\{\{width\}\}/g, String(Number(widthStr) || 1024))
            .replace(/\{\{height\}\}/g, String(Number(heightStr) || 1024))
            .replace(/\{\{n\}\}/g, String(nVal));
        try { return JSON.parse(raw); }
        catch (e) { throw new Error('请求体模板不是合法 JSON：' + e.message); }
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
    if (size) body.size = size;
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
    for (const m of str.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) out.push(m[1]);
    for (const m of str.matchAll(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{80,}/gi)) {
        out.push(m[0].replace(/\s+/g, ''));
    }
    for (const m of str.matchAll(/https?:\/\/[^\s"'<>)]+\.(?:png|jpe?g|webp|gif)(?:\?[^\s"'<>)]*)?/gi)) out.push(m[0]);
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
    if (data?.error) throw new Error('接口报错：' + (data.error.message || JSON.stringify(data.error).slice(0, 300)));
    if (data?.promptFeedback?.blockReason) throw new Error('被安全策略拦截：' + data.promptFeedback.blockReason);

    if (mode === 'gemini' || Array.isArray(data?.candidates)) extractGeminiCandidates(data?.candidates, out);

    if (mode === 'chat' || Array.isArray(data?.choices)) {
        const msg = data?.choices?.[0]?.message;
        if (msg) {
            if (Array.isArray(msg.images)) msg.images.forEach(v => normImage(v, out));
            if (typeof msg.content === 'string') collectFromText(msg.content, out);
            else if (Array.isArray(msg.content)) {
                for (const part of msg.content) {
                    if (part?.type === 'image_url' || part?.inlineData?.data) normImage(part, out);
                    else if (typeof part?.text === 'string') collectFromText(part.text, out);
                }
            }
        }
    }

    const arr = data?.data ?? data?.images ?? data?.output ?? data?.result;
    if (Array.isArray(arr)) arr.forEach(v => normImage(v, out));
    else if (arr) normImage(arr, out);
    if (!out.length) normImage(data?.image ?? data?.url, out);

    const uniq = [...new Set(out.filter(Boolean))];
    if (!uniq.length) throw new Error('响应里没找到图片字段');
    return uniq;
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
        if (Array.isArray(j?.candidates)) extractGeminiCandidates(j.candidates, out);
        const choice = j?.choices?.[0] || {};
        const delta = choice.delta || choice.message || {};
        if (Array.isArray(delta.images)) delta.images.forEach(v => normImage(v, out));
        if (typeof delta.content === 'string') content += delta.content;
        else if (Array.isArray(delta.content)) {
            for (const part of delta.content) {
                if (part?.type === 'image_url' || part?.inlineData?.data) normImage(part, out);
                else if (typeof part?.text === 'string') content += part.text;
            }
        }
        if (Array.isArray(j?.data)) j.data.forEach(v => normImage(v, out));
        if (typeof j?.url === 'string') normImage(j.url, out);
    }
    collectFromText(content, out);
    const uniq = [...new Set(out.filter(Boolean))];
    if (!uniq.length) throw new Error('流式响应里没找到图片（content 末尾：' + content.slice(-200) + '）');
    return uniq;
}

/* ================= 多提供商请求 ================= */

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

async function callProvider(p, prompt, mode, outerSignal, negativePrompt = '', sizeOverride = '') {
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
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutSec * 1000);

    let res;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers: buildHeaders(p, mode),
            body: JSON.stringify(buildBody(p, prompt, mode, negativePrompt, sizeOverride)),
            signal: controller.signal,
        });
    } catch (e) {
        if (outerSignal?.aborted) { const ae = new Error('已取消'); ae.isUserAbort = true; throw ae; }
        if (timedOut || e.name === 'AbortError') throw new Error(`请求超时（>${timeoutSec}s）`);
        throw new Error('网络/CORS 失败：' + e.message);
    }

    let text;
    try {
        text = await readResponseWithProgress(res, (bytes) => {
            setStatus(`请求 ${p.name}（${mode}）接收中… ${Math.round(bytes / 1024)} KB`);
        });
    } catch (e) {
        if (outerSignal?.aborted) { const ae = new Error('已取消'); ae.isUserAbort = true; throw ae; }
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
    try { data = JSON.parse(text); } catch { /* 可能是 SSE */ }
    if (data) return extractImages(data, mode);
    if (mode === 'chat') return extractFromSse(text);
    throw new Error('响应不是 JSON：' + text.slice(0, 200));
}

async function requestImages(prompt, outerSignal, { negativePrompt = '', genMode = 'last' } = {}) {
    const s = S();
    const active = activeProvider();
    const candidates = [
        active,
        ...(s.fallback ? s.providers.filter(p => p.id !== active.id && p.enabled !== false) : []),
    ].filter(p => cleanBase(p.baseUrl));

    if (!candidates.length) throw new Error('请先为当前生图提供商填写 Base URL');

    const errors = [];
    for (const p of candidates) {
        const sizeForMode = resolveSizeForMode(p, genMode);
        for (const mode of orderedModes(p)) {
            if (outerSignal?.aborted) throw new Error('已取消生图');
            try {
                setStatus(`请求 ${p.name}（${mode} · ${sizeForMode}）…`);
                return {
                    urls: await callProvider(p, prompt, mode, outerSignal, negativePrompt, sizeForMode),
                    provider: p,
                    mode,
                };
            } catch (e) {
                if (e.isUserAbort || outerSignal?.aborted) throw new Error('已取消生图');
                console.warn(`[custom-imagegen] ${p.name}/${mode}`, e);
                errors.push(`[${p.name}/${mode}] ${e.message}`);
                if ([401, 403, 429].includes(e.status)) break;
                const retryable = !e.status || [400, 404, 405, 415, 422, 500, 501, 502, 503, 504].includes(e.status);
                if (!retryable) break;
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

/* ================= 图库保存 & 酒馆原生媒体插入 ================= */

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
        scrollOnMediaLoad: ctx.scrollOnMediaLoad || scriptMod?.scrollOnMediaLoad,
        appendMediaToMessage: ctx.appendMediaToMessage || scriptMod?.appendMediaToMessage,
        updateMessageBlock: ctx.updateMessageBlock || scriptMod?.updateMessageBlock,
        getCurrentChatId: ctx.getCurrentChatId || scriptMod?.getCurrentChatId,
        saveBase64AsFile: ctx.saveBase64AsFile || utilsMod?.saveBase64AsFile,
    };
}

async function urlToBase64Parts(url) {
    const m = String(url).match(/^data:image\/([a-z0-9.+-]+);base64,(.+)$/i);
    if (m) {
        const ext = m[1].toLowerCase().replace('jpeg', 'jpg').replace('svg+xml', 'svg');
        return { ext: /^[a-z0-9]+$/.test(ext) ? ext : 'png', base64: m[2] };
    }
    if (!/^https?:\/\//i.test(url)) return null;
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ''));
        reader.onerror = reject;
        reader.readAsDataURL(blob);
    });
    const m2 = dataUrl.match(/^data:image\/([a-z0-9.+-]+);base64,(.+)$/i);
    if (!m2) return null;
    const ext = m2[1].toLowerCase().replace('jpeg', 'jpg').replace('svg+xml', 'svg');
    return { ext: /^[a-z0-9]+$/.test(ext) ? ext : 'png', base64: m2[2] };
}

async function persistImages(urls) {
    if (!S().saveLocal) return urls;
    const { saveBase64AsFile } = await getStHelpers();
    if (typeof saveBase64AsFile !== 'function') return urls;

    const ctx = getContext();
    const { key } = getCurrentCharInfo(ctx);
    const folder = key || 'custom_imagegen';
    const out = [];

    for (let i = 0; i < urls.length; i++) {
        const u = urls[i];
        try {
            const parts = await urlToBase64Parts(u);
            if (parts) {
                const filename = `${folder}_${Date.now()}_${i}`;
                const saved = await saveBase64AsFile(parts.base64, folder, filename, parts.ext);
                if (typeof saved === 'string' && saved.trim()) {
                    out.push(saved.trim());
                    continue;
                }
            }
        } catch (e) {
            console.warn('[custom-imagegen] 转存酒馆图库失败，保留原始地址', e);
        }
        out.push(u);
    }
    return out;
}

function findAttachTargetIndex(chat, targetMesId) {
    if (targetMesId !== null && targetMesId !== undefined) {
        const idx = Number(targetMesId);
        if (chat[idx] && !chat[idx].is_system) return idx;
    }
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_system || m.extra?.cig_generated) continue;
        if (!m.is_user) return i;
    }
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i] && !chat[i].is_system) return i;
    }
    return -1;
}

async function insertIntoChat(urls, prompt = '', { negative = '', genMode = 'last', targetMesId = null } = {}) {
    const s = S();
    const ctx = getContext();
    const chat = ctx.chat || [];
    const {
        addOneMessage, saveChat, scrollChatToBottom,
        scrollOnMediaLoad, appendMediaToMessage, updateMessageBlock,
    } = await getStHelpers();

    const attachments = urls.map(u => ({
        url: u,
        type: 'image',
        title: String(prompt || '').slice(0, 500),
        negative: String(negative || '').slice(0, 300),
        generation_type: genMode,
        source: 'generated',
    }));

    // 若为背景模式且开启同步设背景
    if (genMode === 'background' && s.autoSetBg && urls[0] && eventSource && event_types?.FORCE_SET_BACKGROUND) {
        try {
            await eventSource.emit(event_types.FORCE_SET_BACKGROUND, { url: `url("${encodeURI(urls[0])}")`, path: urls[0] });
        } catch { /* ignore */ }
    }

    const attachMode = (targetMesId !== null && targetMesId !== undefined) || s.insertMode === 'attach';
    if (attachMode) {
        const idx = findAttachTargetIndex(chat, targetMesId);
        if (idx >= 0) {
            const target = chat[idx];
            if (!target.extra || typeof target.extra !== 'object') target.extra = {};
            if (!Array.isArray(target.extra.media)) target.extra.media = [];
            target.extra.media.push(...attachments);
            target.extra.media_display = 'gallery';
            target.extra.media_index = target.extra.media.length - 1;
            // 有文本时必须保留 inline_image: true，否则酒馆会隐藏 AI 正文
            if (target.mes && target.extra.inline_image === undefined) {
                target.extra.inline_image = true;
            }

            const mesEl = window.jQuery ? window.jQuery(`#chat .mes[mesid="${idx}"]`) : null;
            if (typeof appendMediaToMessage === 'function' && mesEl?.length) {
                appendMediaToMessage(target, mesEl);
            } else if (typeof updateMessageBlock === 'function') {
                updateMessageBlock(idx, target);
            }
            if (typeof saveChat === 'function') await saveChat();
            return;
        }
    }

    // 独立原生画廊消息（复刻 ST sendMessage）
    const charName = ctx.groupId ? '系统' : (ctx.name2 || 'Character');
    const mesText = `[${charName} 发送了一张图片：${String(prompt || '').slice(0, 220)}]`;
    const msg = {
        name: charName,
        is_user: false,
        is_system: !s.wandVisible,
        send_date: Date.now(),
        mes: mesText,
        extra: {
            cig_generated: true,
            media: attachments,
            media_display: 'gallery',
            media_index: 0,
            inline_image: false,
        },
    };
    chat.push(msg);
    if (typeof addOneMessage === 'function') addOneMessage(msg);
    if (typeof saveChat === 'function') await saveChat();
    setTimeout(() => {
        if (typeof scrollOnMediaLoad === 'function') scrollOnMediaLoad();
        else if (typeof scrollChatToBottom === 'function') scrollChatToBottom();
    }, 150);
}

/* ================= 主流程 ================= */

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

function showPreview(urls, positive = '', negative = '', genMode = 'last', targetMesId = null) {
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
            await insertIntoChat([u], positive, { negative, genMode, targetMesId });
            cigToast('已插入聊天', 'success');
        });
        actions.appendChild(insertBtn);

        wrap.appendChild(img);
        wrap.appendChild(actions);
        el.appendChild(wrap);
    });
}

function updateDraftBox(prompt) {
    const draft = document.getElementById('cig_prompt_draft');
    if (draft) draft.value = prompt || '';
}

async function runGeneration(explicitPrompt, { mode = null, insert = null, targetMesId = null, skipRefine = false } = {}) {
    if (window.__cigGenerating) {
        cigToast('正在生成中，请稍候或点「取消生图」', 'info');
        return [];
    }

    const genMode = explicitPrompt && String(explicitPrompt).trim()
        ? (normalizeGenMode(explicitPrompt) || 'free')
        : (normalizeGenMode(mode) || S().defaultMode || 'last');

    const { getCurrentChatId } = await getStHelpers();
    const startChatId = typeof getCurrentChatId === 'function' ? getCurrentChatId() : null;

    window.__cigGenerating = true;
    currentAbort = new AbortController();
    setGeneratingUi(true);
    const signal = currentAbort.signal;

    try {
        let rawPrompt = '';
        if (genMode === 'free') {
            rawPrompt = String(explicitPrompt || '').trim();
        } else {
            busyStart(`正在生成「${MODE_LABELS[genMode] || genMode}」画面描述…`);
            rawPrompt = await generateScenePrompt(genMode, targetMesId, signal);
        }
        if (signal.aborted) throw new Error('已取消生图');

        let { positive, negative } = buildFinalPrompts(genMode, rawPrompt);
        if (!positive) throw new Error('未能构建有效的绘图提示词');

        updateDraftBox(positive);
        setStatus('提示词：\n' + positive);

        if (S().refineMode && !skipRefine) {
            busyStop();
            const edited = await openRefineModal(MODE_LABELS[genMode] || '自定义', positive, negative);
            if (!edited) {
                setStatus('已取消生图');
                return [];
            }
            positive = edited.positive;
            negative = edited.negative;
            updateDraftBox(positive);
        }

        busyStart('正在向自定义生图模型请求出图…');
        const { urls: rawUrls, provider, mode: apiMode } = await requestImages(positive, signal, {
            negativePrompt: negative,
            genMode,
        });

        const endChatId = typeof getCurrentChatId === 'function' ? getCurrentChatId() : null;
        if (startChatId && endChatId && startChatId !== endChatId) {
            cigToast('你已切换聊天，本次生图已舍弃，避免插错房间', 'warning');
            return [];
        }

        const urls = await persistImages(rawUrls);
        showPreview(urls, positive, negative, genMode, targetMesId);

        if (insert ?? S().autoInsert) {
            await insertIntoChat(urls, positive, { negative, genMode, targetMesId });
        }

        setStatus(`✓ ${provider.name} (${apiMode}) · ${urls.length} 张\n提示词：${positive}`);
        cigToast(`完成：${provider.name}（${apiMode}），${urls.length} 张`, 'success');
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

/* ================= 魔法棒菜单（#cig_dropdown） & 按钮 ================= */

const WAND_ITEMS = [
    { mode: 'you', label: '角色 (全身)', icon: 'fa-user' },
    { mode: 'face', label: '角色的脸', icon: 'fa-face-smile' },
    { mode: 'me', label: '用户', icon: 'fa-id-card' },
    { mode: 'scene', label: '整个故事', icon: 'fa-book-open' },
    { mode: 'last', label: '最后一条消息', icon: 'fa-comment-dots' },
    { mode: 'raw_last', label: '最后一条原始消息', icon: 'fa-align-left' },
    { mode: 'background', label: '背景', icon: 'fa-mountain-sun' },
    { mode: 'free_input', label: '自由输入提示词…', icon: 'fa-pen' },
];

function ensureDropdown() {
    let dd = document.getElementById('cig_dropdown');
    if (dd) return dd;
    dd = document.createElement('div');
    dd.id = 'cig_dropdown';
    dd.className = 'cig-hidden';

    const header = document.createElement('span');
    header.className = 'cig-dd-header';
    header.textContent = '给我发一张……的照片：';
    dd.appendChild(header);

    for (const item of WAND_ITEMS) {
        const row = document.createElement('div');
        row.className = 'cig-dd-item';
        row.innerHTML = `<i class="fa-solid ${item.icon} fa-fw"></i><span>${item.label}</span>`;
        row.addEventListener('click', async (e) => {
            e.stopPropagation();
            dd.classList.add('cig-hidden');
            if (item.mode === 'free_input') {
                const edited = await openRefineModal('自由提示词', '', S().negativePrompt || '');
                if (edited?.positive) {
                    runGeneration(edited.positive, { insert: true, skipRefine: true });
                }
                return;
            }
            runGeneration(null, { mode: item.mode, insert: true });
        });
        dd.appendChild(row);
    }

    document.body.appendChild(dd);
    document.addEventListener('click', (e) => {
        if (!dd.contains(e.target) && !e.target.closest('#cig_wand_btn') && !e.target.closest('#cig_chat_btn')) {
            dd.classList.add('cig-hidden');
        }
    });
    return dd;
}

function showDropdownNear(anchorEl) {
    const dd = ensureDropdown();
    const isHidden = dd.classList.contains('cig-hidden');
    if (!isHidden) {
        dd.classList.add('cig-hidden');
        return;
    }
    dd.classList.remove('cig-hidden');
    const rect = anchorEl.getBoundingClientRect();
    const ddRect = dd.getBoundingClientRect();
    let left = Math.min(rect.left, window.innerWidth - ddRect.width - 12);
    let top = rect.top - ddRect.height - 6;
    if (top < 12) top = Math.min(rect.bottom + 6, window.innerHeight - ddRect.height - 12);
    dd.style.left = `${Math.max(12, left)}px`;
    dd.style.top = `${Math.max(12, top)}px`;
}

function injectWandMenu() {
    if (document.getElementById('cig_wand_btn')) return;
    const target = document.getElementById('sd_wand_container') || document.getElementById('extensionsMenu');
    if (!target) {
        setTimeout(injectWandMenu, 1000);
        return;
    }

    const item = document.createElement('div');
    item.id = 'cig_wand_btn';
    item.className = 'list-group-item flex-container flexGap5';
    item.innerHTML = `<div class="fa-solid fa-paintbrush extensionsMenuExtensionButton"></div><span>自定义生图</span>`;
    item.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showDropdownNear(item);
    });
    target.appendChild(item);

    const wandBtn = document.getElementById('extensionsMenuButton');
    if (wandBtn && getComputedStyle(wandBtn).display === 'none') {
        wandBtn.style.display = 'flex';
    }
}

function injectChatButton() {
    if (document.getElementById('cig_chat_btn')) return;

    const btn = document.createElement('div');
    btn.id = 'cig_chat_btn';
    btn.className = 'mes_button interactable';
    btn.title = '自定义生图（左键直接生图 / 右键选模式）';
    btn.innerHTML = '<i class="fa-solid fa-image"></i>';
    btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        runGeneration(null, { insert: true });
    });
    btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showDropdownNear(btn);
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
        btn.className = 'mes_button cig_mes_btn interactable fa-solid fa-paintbrush';
        btn.title = '为当前楼层生成/追加插图';
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const mesId = Number(mesEl.getAttribute('mesid'));
            runGeneration(null, {
                mode: 'last',
                insert: true,
                targetMesId: Number.isNaN(mesId) ? null : mesId,
            });
        });
        container.prepend(btn);
    }
}

/* ================= 设置面板 UI 绑定 ================= */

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
    ['cig_default_mode', 'defaultMode', 'text'],
    ['cig_prompt_lang', 'promptLang', 'text'],
    ['cig_prompt_engine', 'promptEngine', 'text'],
    ['cig_prompt_base_url', 'promptBaseUrl', 'text'],
    ['cig_prompt_api_key', 'promptApiKey', 'text'],
    ['cig_prompt_model', 'promptModel', 'text'],
    ['cig_style_prefix', 'stylePrefix', 'text'],
    ['cig_negative_prompt', 'negativePrompt', 'text'],
    ['cig_context_depth', 'contextDepth', 'number'],
    ['cig_insert_mode', 'insertMode', 'text'],
    ['cig_refine_mode', 'refineMode', 'checkbox'],
    ['cig_wand_visible', 'wandVisible', 'checkbox'],
    ['cig_save_local', 'saveLocal', 'checkbox'],
    ['cig_auto_aspect', 'autoAdjustAspect', 'checkbox'],
    ['cig_auto_bg', 'autoSetBg', 'checkbox'],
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

function renderCharacterSection() {
    const ctx = getContext();
    const { key, name } = getCurrentCharInfo(ctx);
    const nameEl = document.getElementById('cig_char_name');
    const posEl = document.getElementById('cig_char_prompt');
    const negEl = document.getElementById('cig_char_negative');
    if (nameEl) nameEl.textContent = name;
    if (posEl) {
        posEl.disabled = !key;
        posEl.value = key ? (S().characterPrompts[key] || '') : '';
    }
    if (negEl) {
        negEl.disabled = !key;
        negEl.value = key ? (S().characterNegativePrompts[key] || '') : '';
    }
}

function renderTemplateInputs() {
    const box = document.getElementById('cig_templates_box');
    if (!box) return;
    const s = S();
    box.innerHTML = '';
    for (const [k, label] of Object.entries(MODE_LABELS)) {
        const lbl = document.createElement('label');
        lbl.textContent = label;
        const ta = document.createElement('textarea');
        ta.className = 'text_pole';
        ta.rows = 2;
        ta.value = s.templates[k] ?? DEFAULT_TEMPLATES[k];
        ta.addEventListener('input', () => {
            s.templates[k] = ta.value;
            saveSettingsDebounced();
        });
        box.appendChild(lbl);
        box.appendChild(ta);
    }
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
    renderCharacterSection();
    renderTemplateInputs();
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
            if (kind === 'checkbox') target[key] = el.checked;
            else if (kind === 'number') {
                const n = Number(el.value);
                if (!Number.isNaN(n) && el.value !== '') target[key] = n;
            } else target[key] = el.value;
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
        if (input) input.type = input.type === 'password' ? 'text' : 'password';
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
        if (s.providers.length <= 1) { setStatus('至少保留一个提供商'); return; }
        s.providers = s.providers.filter(p => p.id !== s.activeId);
        s.activeId = s.providers[0].id;
        saveSettingsDebounced();
        fillForm();
    });

    document.getElementById('cig_char_prompt')?.addEventListener('input', (e) => {
        const { key } = getCurrentCharInfo();
        if (!key) return;
        S().characterPrompts[key] = e.target.value;
        saveSettingsDebounced();
    });

    document.getElementById('cig_char_negative')?.addEventListener('input', (e) => {
        const { key } = getCurrentCharInfo();
        if (!key) return;
        S().characterNegativePrompts[key] = e.target.value;
        saveSettingsDebounced();
    });

    document.getElementById('cig_extract_char')?.addEventListener('click', () => {
        const ctx = getContext();
        const { key, char } = getCurrentCharInfo(ctx);
        if (!key || !char) { cigToast('请先打开一个角色卡', 'warning'); return; }
        const extracted = extractVisualProfile(substituteText(ctx, char.description), 800);
        if (!extracted) { cigToast('角色描述里未提取到外貌信息', 'warning'); return; }
        S().characterPrompts[key] = extracted;
        saveSettingsDebounced();
        renderCharacterSection();
        cigToast('已从角色卡提取外貌描述', 'success');
    });

    document.getElementById('cig_ai_char_tags')?.addEventListener('click', async () => {
        const ctx = getContext();
        const { key, char } = getCurrentCharInfo(ctx);
        if (!key || !char) { cigToast('请先打开一个角色卡', 'warning'); return; }
        try {
            setStatus('正在让 AI 总结角色固定外貌标签…');
            const tags = await generateScenePrompt('you');
            S().characterPrompts[key] = tags;
            saveSettingsDebounced();
            renderCharacterSection();
            setStatus('角色固定外貌前缀已更新：\n' + tags);
            cigToast('角色外貌标签已总结并保存', 'success');
        } catch (e) {
            setStatus('总结失败：' + e.message);
            cigToast('总结失败：' + e.message, 'error');
        }
    });

    document.getElementById('cig_reset_templates')?.addEventListener('click', () => {
        S().templates = { ...DEFAULT_TEMPLATES };
        saveSettingsDebounced();
        renderTemplateInputs();
        cigToast('已恢复默认提示词模板', 'success');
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
                for (const id of (imageIds.length ? imageIds : ids)) {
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
        if (window.__cigGenerating) { cigToast('正在执行任务，请稍候', 'info'); return; }
        try {
            const genMode = S().defaultMode || 'last';
            setStatus(`正在生成「${MODE_LABELS[genMode] || genMode}」提示词…`);
            const raw = await generateScenePrompt(genMode);
            const { positive } = buildFinalPrompts(genMode, raw);
            updateDraftBox(positive);
            setStatus('提示词已生成（可直接编辑后点「按上方提示词生图」）：\n' + positive);
            cigToast('提示词已生成', 'success');
        } catch (e) {
            setStatus('生成提示词失败：' + e.message);
            cigToast('生成提示词失败：' + e.message, 'error');
        }
    });

    document.getElementById('cig_gen_draft')?.addEventListener('click', () => {
        const draft = (document.getElementById('cig_prompt_draft')?.value || '').trim();
        if (!draft) { cigToast('上方提示词输入框为空', 'warning'); return; }
        runGeneration(draft, { insert: S().autoInsert, skipRefine: true });
    });

    document.getElementById('cig_test')?.addEventListener('click', () => runGeneration(null, { insert: false }));
    document.getElementById('cig_gen_chat')?.addEventListener('click', () => runGeneration(null, { insert: true }));
    document.getElementById('cig_cancel')?.addEventListener('click', cancelGeneration);
}

/* ================= 命令 & 事件钩子 ================= */

function registerSlashCommand() {
    const ctx = getContext();
    if (!ctx?.SlashCommandParser || !ctx?.SlashCommand) return;
    try {
        ctx.SlashCommandParser.addCommandObject(ctx.SlashCommand.fromProps({
            name: 'cimg',
            callback: async (_named, unnamed) => {
                const arg = String(unnamed || '').trim();
                const urls = await runGeneration(arg || null, { insert: true });
                return urls.length ? '' : '生图失败，见扩展面板';
            },
            helpString: '用自定义多提供商生图：/cimg [you|face|me|scene|last|raw_last|background|自定义提示词]',
        }));
    } catch (e) {
        console.warn('[custom-imagegen] 命令注册失败', e);
    }
}

function registerEventHooks() {
    if (!eventSource || !event_types) return;

    if (event_types.CHAT_CHANGED) {
        eventSource.on(event_types.CHAT_CHANGED, () => {
            renderCharacterSection();
            setTimeout(injectMessageButtons, 60);
        });
    }

    const refreshButtons = () => setTimeout(injectMessageButtons, 60);
    for (const ev of [event_types.MESSAGE_RENDERED, event_types.MESSAGE_UPDATED, event_types.MESSAGE_SWIPED]) {
        if (ev) eventSource.on(ev, refreshButtons);
    }

    if (event_types.MESSAGE_RECEIVED) {
        eventSource.on(event_types.MESSAGE_RECEIVED, async (mesId, type) => {
            if (type === 'extension') return;
            if (!S().autoGenerate || window.__cigGenerating) return;
            const ctx = getContext();
            const msg = ctx.chat?.[mesId];
            if (!msg || msg.is_user || msg.is_system || msg.extra?.cig_generated) return;
            const key = `${ctx.chatId || ''}:${mesId}:${msg.send_date || ''}`;
            if (key === lastAutoGenKey) return;
            lastAutoGenKey = key;
            await runGeneration(null, { insert: true, targetMesId: mesId, skipRefine: true });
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
    injectWandMenu();
    injectChatButton();
    injectMessageButtons();
    console.log('[custom-imagegen] v1.0.1 loaded');
});

window.CustomImageGen = {
    requestImages,
    runGeneration,
    cancelGeneration,
    insertIntoChat,
    fetchModels,
    generateScenePrompt,
    buildFinalPrompts,
    S,
};
