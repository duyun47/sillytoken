import {
    eventSource,
    event_types,
    saveSettingsDebounced,
} from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { t } from '../../../i18n.js';
// v2.10.0：厂商模型目录（静态快照，随插件发布；不联网）
import {
    TF_BUILTIN_CATALOG,
    TF_CATALOG_SCHEMA,
    TF_CATALOG_UPDATED_AT,
    TF_CATALOG_CURRENCY,
    TF_CATALOG_CAPABILITIES,
    TF_CATALOG_STATUS_NOTE,
} from './catalog.js';
// v2.11.0：调用日志数据层（逐条流水 → IndexedDB；不进 settings）
import {
    TF_CALL_LOG_DEFAULTS,
    tfCallLogAppend,
    tfCallLogLoadRecent,
    tfCallLogClear,
    tfCallLogPrune,
    tfCallLogBuildCsv,
    tfCallLogBuildNdjson,
    tfCallLogRedact,
    tfCallLogModelName,
    tfCallLogDuration,
    tfCallLogRate,
    tfCallLogTime,
} from './calllog.js';

// 安全获取 SillyTavern 上下文（world-backstage 验证过的模式）
function getContext() {
    return globalThis.SillyTavern?.getContext?.() || null;
}

// 安全的 i18n 包装：避免 t() 在上下文未就绪时抛异常导致渲染中断
function safeT(key) {
    try {
        const result = t(key);
        return (typeof result === 'string' && result.length > 0) ? result : key;
    } catch {
        return key;
    }
}

const MODULE = 'token_flow';
const GENERATE_ENDPOINT = '/api/backends/chat-completions/generate';
const STREAM_DONE = '[DONE]';
// v2.9.9：主题白名单 —— getSettings 校验与面板主题菜单共用这一份，免得两处各写各的
const TF_THEMES = ['cyber-royal', 'ink-zen', 'aurora-midnight', 'molten-gold', 'mono-white'];

/* ===== v2.10.0：悬浮窗缩放档位 =====
 * 范围与步长是产品口径，写死在这里，UI（按钮/快捷键/设置区）都读这一份。
 * 为什么用离散档位而不是连续滑块：面板宽度是 JS 按档位算的，连续值会让
 * 「记忆上次尺寸」在跨设备恢复时产生 0.5px 级差异，真机上没意义还可疑。
 */
const TF_ZOOM_LEVELS = [80, 90, 100, 110, 120, 130, 140];
const TF_ZOOM_DEFAULT = 100;
const TF_ZOOM_STEP = 10;
const TF_ZOOM_NARROW_VW = 400;    // 视口小于这个宽度算「窄屏」
const TF_ZOOM_NARROW_MAX = 120;   // 窄屏上的放大上限（再大面板就只剩表头了）
let tfZoomMode = 'pending';       // 'ok' | 'window-only' | 'off'
let tfZoomHintShown = false;

// ===== 默认收录的旗舰型号 =====
// v2.11.3：价格不再在本文件维护 —— 唯一来源是 catalog.js 的 TF_BUILTIN_CATALOG
// （每个型号带 source 链接与 checkedAt，能追到出处）。
// 旧版这里和目录各存一份，17 个同名型号里 9 个价格不一致，差价最高 5 倍
// （gpt-5.6-luna $1.00 vs $0.20、claude-opus-4.6 $15 vs $5），
// 结果是「目录页显示的价」和「实际算钱用的价」不是一回事。
// 这里只决定「默认装哪几个型号」，单价一律现算。
const TF_PRESET_SEEDS = [
    'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
    'gemini-3.1-pro', 'gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-3.7-flash',
    'gemini-3-flash', 'gemini-2.5-pro', 'gemma-4-31b-it', 'gemma-4-26b-a4b-it',
    'claude-opus-4.6', 'claude-sonnet-4.6',
    'deepseek-v4-flash', 'deepseek-v4-pro',
    'kimi-k3', 'kimi-k2.6',
];

// 目录快照里「没标价」的字段才用这里的兜底 —— 2026-10-30 快照的实际缺口只有两处：
// kimi-k3 整条无价、gpt-5.6-terra 没有缓存价。缺省不是「免费」，保持 0 会让费用少算，
// 所以沿用上一版人工核过的值；目录哪天补上价，下面的合并逻辑会自动以目录为准。
const TF_PRESET_PRICE_FALLBACK = {
    'kimi-k3': { input: 3.00, output: 15.00, cached: 0.30 },
    'gpt-5.6-terra': { cached: 0.25 },
};

// 目录索引：id 与 aliases 都能查到（claude-opus-4.6 / claude-opus-4-6 这类写法差异靠它兜）
const TF_PRESET_MODEL_INDEX = (() => {
    const map = new Map();
    for (const v of (TF_BUILTIN_CATALOG.vendors || [])) {
        for (const m of (Array.isArray(v.models) ? v.models : [])) {
            map.set(tfNormModelId(m.id), m);
            for (const a of (Array.isArray(m.aliases) ? m.aliases : [])) {
                const key = tfNormModelId(a);
                if (key && !map.has(key)) map.set(key, m);
            }
        }
    }
    return map;
})();

const PRESET_MODELS = TF_PRESET_SEEDS.map((name) => {
    const hit = TF_PRESET_MODEL_INDEX.get(tfNormModelId(name));
    const prices = (hit && hit.prices && typeof hit.prices === 'object') ? hit.prices : {};
    const fallback = TF_PRESET_PRICE_FALLBACK[name] || {};
    const pick = (field) => {
        if (Number.isFinite(prices[field])) return prices[field];
        if (Number.isFinite(fallback[field])) return fallback[field];
        return 0;
    };
    return {
        name,
        input: pick('input'),
        output: pick('output'),
        cached: pick('cached'),
        perRequest: pick('perRequest'),
        multiplier: 1,
    };
});

const defaultSettings = {
    enabled: true,
    trackExact: true,
    useFallback: true,
    displayCurrency: '$',
    exchangeRate: 1,
    showOrb: true,
    orbPosition: null,
    models: structuredClone(PRESET_MODELS),
    // v2.11.3：改成从厂商目录取价后，这个数必须往前走一格，
    // 否则老用户的价格表还是旧的那份（getSettings 只在版本落后时才重建）。
    modelVersion: 20261207,
    stats: { models: {}, totalCost: 0, totalTokens: 0, totalRequests: 0 },
    session: { models: {}, totalCost: 0, totalTokens: 0, totalRequests: 0 },
    sessionStartedAt: Date.now(),
    // ===== v1.1.0 增强：历史归档 + 预算 + 上下文监控 =====
    history: [],                       // 按日归档 [{date, cost, tokens, req}]
    dailyStats: {},                    // 今日累计 {cost, tokens, req}
    budget: { enabled: false, dailyLimit: 0, monthlyLimit: 0 },
    contextSize: 128000,               // 默认上下文窗口（可编辑）
    lastDailyReport: '',               // 记录最近一次简报日期，避免重复
    autoArchive: true,                 // 是否自动归档
    archiveDays: 365,                  // 历史归档保留天数（「全部」视图要靠它）
    statsRange: { mode: 'preset', id: '7d', from: '', to: '' },   // 面板当前选的时间范围
    // ===== v1.2.0：五套大师级主题 =====
    theme: 'aurora-midnight',          // 默认主题
    // ===== v1.3.0：Gemini 风格用量限额 =====
    geminiQuota: {
        enabled: true,                  // 是否显示用量限额面板
        metric: 'tokens',               // 度量方式：tokens | cost | requests
        dailyLimit: 0,                  // 每日限额（metric 单位），0=不限
        weeklyLimit: 0,                 // 每周限额，0=不限
        dailyResetTime: '17:19',        // 每日重置时刻 (HH:MM)
        weeklyResetDay: 4,              // 每周重置日 (0=周日..6=周六)
        weeklyResetTime: '12:19',       // 每周重置时刻 (HH:MM)
        upgradeLabel: 'AI Plus',        // 升级卡片标题
        upgradePrice: 'SGD 6.98/月',    // 升级卡片价格
        upgradeMultiplier: 2,           // 升级后倍数
    },
    // ===== v1.4.0：悬浮球增强 =====
    autoRefresh: false,                // 自动刷新
    autoRefreshInterval: 15,           // 自动刷新间隔（秒）
    rpm: { window: [], peak: 0 },      // 每分钟请求数(RPM)滑动窗口
    // ===== v2.9.0：渠道 + 老数据天级补丁 =====
    // channels: [{ name, sources: ['makersuite', 'openrouter', 'custom:https://...'], builtin?: true }]
    // sources 元素 = 酒馆请求体里的 chat_completion_source 取值，或 'custom:' + 转口 origin
    channels: [],
    // dayPatches: [{ date: 'YYYY-MM-DD', allModels: true, pattern: '', channel: '渠道名' }]
    // 仅作用于「没有来源数据的老记录」；有真实来源的记录不受补丁影响
    dayPatches: [],
    // v2.9.9：用户明确删掉的预设型号（小写名）。存在这里，否则「补旗舰」逻辑
    // 会在下一次 getSettings() 把它整条加回来 —— 删除按钮等于没用
    removedPresets: [],
    // ===== v2.10.0：悬浮窗缩放 =====
    // 档位 80~140（%），默认 100；写入 settings 后跨页面/跨设备记忆
    panelZoom: 100,
    // ===== v2.10.0：厂商目录（静态快照 + 手动导入） =====
    // null = 使用内置 catalog.js；导入/编辑后物化为完整对象
    catalog: null,
    catalogSource: 'builtin',   // builtin | imported | edited
    catalogUpdatedAt: null,     // 目录数据自带的时间戳（内置时为 null，取内置常量）
    catalogImportedAt: null,    // 本地导入/编辑时刻（毫秒）
    // ===== v2.11.0：调用日志（逐条流水，落 IndexedDB） =====
    // 只有配置进 settings；日志本体绝不进 —— 这份设置会被酒馆同步/导出分享
    callLog: { enabled: true, retentionDays: 90, maxEntries: 20000 },
};

// v2.9.9：价格字段名（getSettings 兜底与 priceHasValue 共用一份）
const TF_PRICE_FIELDS = ['input', 'output', 'cached', 'perRequest'];

/**
 * v2.9.9：把任何来源的数值归一为「有限非负数」。
 * 导入的备份、手改的 settings.json、上游返回的字符串型 token 都可能给出
 * NaN / Infinity / 负数 / 数字字符串；它们进入算术后会一路污染成 $NaN 或负金额。
 * 一律在这里收口：算不出来就是 0。
 */
function tfNum(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 归一一条价格表条目：4 个价格字段 + 倍率；名称/别名/标记原样保留 */
function tfCleanPrice(entry) {
    const src = (entry && typeof entry === 'object') ? entry : {};
    const mult = Number(src.multiplier);
    return {
        ...src,
        input: tfNum(src.input),
        output: tfNum(src.output),
        cached: tfNum(src.cached),
        perRequest: tfNum(src.perRequest),
        multiplier: (Number.isFinite(mult) && mult > 0) ? mult : 1,
    };
}

function getSettings() {
    if (extension_settings[MODULE] === undefined) {
        extension_settings[MODULE] = structuredClone(defaultSettings);
    }
    const s = extension_settings[MODULE];
    for (const key of Object.keys(defaultSettings)) {
        if (s[key] === undefined) s[key] = structuredClone(defaultSettings[key]);
    }
    if (!Array.isArray(s.models)) s.models = structuredClone(PRESET_MODELS);
    // v2.9.7：非对象项先剔（手改文件可能混进 null —— 旧版在旗舰补回判断处直接抛 TypeError）
    // v2.9.9：只在真的混进脏项时才重建数组 —— 这个函数每次请求/每次渲染都会调，
    // 无条件 filter 会白白分配一个新数组（手机上是纯浪费）
    if (s.models.some((m) => !m || typeof m !== 'object')) {
        s.models = s.models.filter((m) => m && typeof m === 'object');
    }
    // v2.9.9：用户明确删掉的预设不再自动补回（否则删除按钮等于没用）
    if (!Array.isArray(s.removedPresets)) s.removedPresets = [];
    const removedPresets = new Set(s.removedPresets.map((x) => String(x).toLowerCase()));
    // v2.9.9：用户把同名条目又加回来了 → 撤销黑名单。等于给了「恢复内置预设」的入口
    // （不必再加按钮）：手动加回同名行、或从备份导入回来，都会自动解封。
    if (removedPresets.size) {
        for (const m of s.models) {
            const k = String((m && m.name) || '').toLowerCase().trim();
            if (k) removedPresets.delete(k);
        }
        if (removedPresets.size !== s.removedPresets.length) {
            s.removedPresets = [...removedPresets];
            saveSettingsDebounced();
        }
    }
    // 预设价格表升级（双保险）：
    // 1) 内置版本比用户保存的新时，整体刷新为最新旗舰报价
    // 2) 即便版本号未变，也主动剔除已淘汰的旧模型，并确保当前旗舰系列存在
    const OBSOLETE = ['gpt-4o', 'gpt-4o-mini', 'gpt-5', 'deepseek-chat', 'deepseek-reasoner', 'qwen3.5-plus', 'mimo-v2.5-pro'];
    const NEEDS = ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'deepseek-v4-flash', 'deepseek-v4-pro', 'gemini-3.7-flash'];
    const outdatedVersion = (s.modelVersion || 0) < (defaultSettings.modelVersion || 0);
    // 必须精确或「前缀 + 连字符」匹配：旧版用 includes，OBSOLETE 里的 'gpt-5'
    // 命中了内置的 'gpt-5.6-sol'，于是 hasObsolete 永远为真、每次 getSettings() 都重建价格表
    const isObsoleteName = (name) => {
        const n = String(name || '').toLowerCase().trim();
        return OBSOLETE.some((dep) => n === dep || n.startsWith(dep + '-') || n.startsWith(dep + '_'));
    };
    // v2.9.9：只有「会被丢弃的」残留才算数 —— 用户改过的条目在下面会原样保留，
    // 若把它们也算进来，hasObsolete 永远为真 → 每次 getSettings 都重建数组 + 落盘
    const hasObsolete = s.models.some((m) => m && !m.userEdited && isObsoleteName(m.name));
    const missingFlagships = NEEDS.some(need => !removedPresets.has(need)
        && !s.models.some(m => m && typeof m === 'object' && String(m.name).toLowerCase() === need));
    if (outdatedVersion || hasObsolete || missingFlagships) {
        // v2.1.0：不再整体覆盖。预设只负责「补新」，用户改过的条目原样保留 ——
        // 否则用户手填的单价会在版本升级时被无声抹掉。
        // v2.9.7：非对象项先剔掉（手改 settings 里混进 null 会在这里抛 TypeError 面板全空）
        s.models = s.models.filter((m) => m && typeof m === 'object');
        const remaining = new Map(s.models.map(m => [String(m.name).toLowerCase(), m]));
        const fresh = [];
        for (const preset of structuredClone(PRESET_MODELS)) {
            const key = String(preset.name).toLowerCase();
            const existing = remaining.get(key);
            remaining.delete(key);
            // v2.9.9：用户删过的预设不补回（还在 remaining 里的走下面的保留分支）
            if (!existing && removedPresets.has(key)) continue;
            if (existing && existing.userEdited) fresh.push(existing);   // 用户改过 → 尊重用户
            else if (existing) {
                // 值没变就复用原对象。旧版无条件新建对象，会让设置面板里
                // 已经打开的输入框闭包指向一个「脱离」的对象 —— 你敲进去的价格被静默丢弃
                const same = ['input', 'output', 'cached', 'perRequest'].every(
                    (f) => Number(existing[f] || 0) === Number(preset[f] || 0));
                fresh.push(same ? existing : { ...preset, userEdited: false });
            }
            else fresh.push(preset);                                     // 新增的预设型号
        }
        for (const [lower, entry] of remaining) {
            // 已淘汰、且用户从没改过的预设残留可以丢；其余（用户自建模型）一律保留
            // v2.9.9：判据与 hasObsolete 统一（不再用 includes 误伤自建模型名）
            const obsolete = !entry.userEdited && isObsoleteName(lower);
            if (!obsolete) fresh.push(entry);
        }
        s.models = fresh;
        s.modelVersion = defaultSettings.modelVersion;
        saveSettingsDebounced();
    }
    if (!s.stats || typeof s.stats !== 'object') s.stats = structuredClone(defaultSettings.stats);
    if (!s.session || typeof s.session !== 'object') s.session = structuredClone(defaultSettings.session);
    // ===== v1.6.0 兜底：每个模型倍率（缺省 x1）=====
    // v2.9.9：价格字段就地归一（不换对象）—— 导入/手改进来的 "abc"、Infinity、
    // 负价会被算成 $NaN 或负金额。就地改是关键：换新对象会让设置面板里
    // 已打开的输入框闭包脱离实际数据（v2.9.7 修过一次的老毛病）。
    if (Array.isArray(s.models)) {
        for (const mx of s.models) {
            if (!mx || typeof mx !== 'object') continue;
            for (const f of TF_PRICE_FIELDS) {
                const n = Number(mx[f]);
                mx[f] = (Number.isFinite(n) && n > 0) ? n : 0;
            }
            // v2.9.9：顺便转成数字 —— 手改的字符串 "2" 会让界面按 typeof 判成 ×1、
            // 计费却按 2 倍算，两处口径不一致
            const multNum = Number(mx.multiplier);
            mx.multiplier = (Number.isFinite(multNum) && multNum > 0) ? multNum : 1;
        }
    }
    if (!s.stats.models) s.stats.models = {};
    if (!s.session.models) s.session.models = {};
    // ===== v1.1.0 兜底：历史归档 / 预算 / 上下文 =====
    if (!Array.isArray(s.history)) s.history = [];
    if (!s.dailyStats || typeof s.dailyStats !== 'object') s.dailyStats = { cost: 0, tokens: 0, req: 0 };
    if (!s.dailyStats.models || typeof s.dailyStats.models !== 'object') s.dailyStats.models = {};
    if (!s.budget || typeof s.budget !== 'object') s.budget = { enabled: false, dailyLimit: 0, monthlyLimit: 0 };
    // v2.9.9：预算额度也归一 —— 脏值会让预警判定静默失效
    s.budget.dailyLimit = tfNum(s.budget.dailyLimit);
    s.budget.monthlyLimit = tfNum(s.budget.monthlyLimit);
    // v2.9.9：同样转成数字（字符串 "64000" 以前会原样留着）
    const ctxNum = Number(s.contextSize);
    s.contextSize = (Number.isFinite(ctxNum) && ctxNum > 0) ? ctxNum : 128000;
    if (typeof s.archiveDays !== 'number' || !Number.isFinite(s.archiveDays) || s.archiveDays <= 0) s.archiveDays = 365;
    // ===== v1.3.0 兜底：Gemini 用量限额 =====
    if (!s.geminiQuota || typeof s.geminiQuota !== 'object') {
        s.geminiQuota = structuredClone(defaultSettings.geminiQuota);
    } else {
        // 逐字段补齐，防止旧配置缺字段
        const dq = defaultSettings.geminiQuota;
        for (const k of Object.keys(dq)) {
            if (s.geminiQuota[k] === undefined) s.geminiQuota[k] = dq[k];
        }
    }
    // ===== v2.9.7 安全校验：汇率 / 币种 / 限额时钟（审查第 7、8 条修复）=====
    // 旧版只在导入处截币种长度；汇率不是有限正数会一路算出 $∞、落盘变 null、
    // 下次加载全部 $0。
    // v2.9.9：日/周窗口改为按天对齐后，两个 ResetTime 字段已不参与任何计算与
    // 显示（也没有编辑入口），这里保留格式校验只为把导入/手改的脏值挡住。
    if (typeof s.exchangeRate !== 'number' || !Number.isFinite(s.exchangeRate) || s.exchangeRate <= 0) s.exchangeRate = 1;
    if (typeof s.displayCurrency !== 'string' || !s.displayCurrency) s.displayCurrency = '$';
    else s.displayCurrency = s.displayCurrency.replace(/[<>&]/g, '').slice(0, 8) || '$';
    if (s.geminiQuota && typeof s.geminiQuota === 'object') {
        const clock = (v, def) => {
            const m = String(v ?? '').match(/^(\d{1,2}):(\d{2})$/);
            return m ? (Number(m[1]) <= 23 && Number(m[2]) <= 59 ? m[1] + ':' + m[2] : def) : def;
        };
        s.geminiQuota.dailyResetTime = clock(s.geminiQuota.dailyResetTime, '17:19');
        s.geminiQuota.weeklyResetTime = clock(s.geminiQuota.weeklyResetTime, '12:19');
        for (const k of ['dailyLimit', 'weeklyLimit']) {
            const num = Number(s.geminiQuota[k]);
            s.geminiQuota[k] = Number.isFinite(num) && num >= 0 ? num : 0;
        }
        // v2.9.9：周重置日也校验 —— 非数字会让 % 7 得 NaN → Invalid Date，
        // 周环变成「只算今天」、文案还会显示成空白「重置 · 」
        const wd = Number(s.geminiQuota.weeklyResetDay);
        s.geminiQuota.weeklyResetDay = (Number.isInteger(wd) && wd >= 0 && wd <= 6) ? wd : 4;
        for (const k of ['upgradeLabel', 'upgradePrice']) {
            if (typeof s.geminiQuota[k] !== 'string') s.geminiQuota[k] = defaultSettings.geminiQuota[k];
            else s.geminiQuota[k] = s.geminiQuota[k].replace(/[<>&]/g, '').slice(0, 40);
        }
    }
    // v2.9.9：主题白名单（README 第 26 节宣称过、代码里一直没做）。
    // setAttribute 本身不会注入，但非法主题会让面板整体退回兜底配色。
    if (typeof s.theme !== 'string' || !TF_THEMES.includes(s.theme)) s.theme = defaultSettings.theme;
    // ===== v2.10.0：缩放档位 / 目录（导入与手改都可能塞进脏值） =====
    // 档位必须落在白名单里：面板会把 panelZoom/100 直接写进 CSS 变量，
    // 手改成一个字符串或 0 会让整块 UI 缩到看不见（或字号算成 NaN）。
    const zoomNum = Number(s.panelZoom);
    s.panelZoom = TF_ZOOM_LEVELS.includes(zoomNum) ? zoomNum : TF_ZOOM_DEFAULT;
    // 目录：非对象 → 回到内置；对象但结构不对 → 也回内置（宁可显示旧快照，别整页空）
    if (s.catalog !== null && (typeof s.catalog !== 'object' || !Array.isArray(s.catalog.vendors))) {
        s.catalog = null;
        s.catalogSource = 'builtin';
    }
    if (!['builtin', 'imported', 'edited'].includes(s.catalogSource)) s.catalogSource = 'builtin';
    if (typeof s.catalogUpdatedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s.catalogUpdatedAt || '')) {
        s.catalogUpdatedAt = null;
    }
    if (typeof s.catalogImportedAt !== 'number' || !Number.isFinite(s.catalogImportedAt) || s.catalogImportedAt <= 0) {
        s.catalogImportedAt = null;
    }
    return s;
}

/**
 * v2.9.7：导入专用的值级归一。顶层键已有白名单；这里管「合法键里的脏值」。
 * getSettings 的校验负责运行时兜底，这层负责导入当场把数据修齐。
 * v2.9.9：扩到价格字段、dailyStats / history 的模型桶、模型桶里的 sources
 * 子桶与 removedPresets —— 这些以前漏掉的值会算出 $NaN / 负金额。
 */

/** 一张「模型名 → 桶」表的值级归一（stats / session / dailyStats / history 共用） */
function tfNormalizeModelBuckets(models) {
    if (!models || typeof models !== 'object') return;
    for (const [k, m] of Object.entries(models)) {
        if (!m || typeof m !== 'object' || TF_UNSAFE_KEYS.has(k)) { delete models[k]; continue; }
        for (const f of ['in', 'out', 'cached', 'req', 'cost', 'est', 'unpriced']) m[f] = tfNum(m[f]);
        if (m.sources && typeof m.sources === 'object' && !Array.isArray(m.sources)) {
            for (const [sk, sub] of Object.entries(m.sources)) {
                if (!sub || typeof sub !== 'object' || TF_UNSAFE_KEYS.has(sk)) { delete m.sources[sk]; continue; }
                for (const f of ['in', 'out', 'cached', 'req', 'cost', 'est', 'unpriced']) sub[f] = tfNum(sub[f]);
            }
            // v2.9.9：导入也执行口径上限 —— 运行时写入有 TF_SOURCE_CAP，但导入是另一条
            // 入口，一份大备份能把每桶的 sources 撑到无限（settings.json 膨胀）
            const srcKeys = Object.keys(m.sources);
            if (srcKeys.length > TF_SOURCE_CAP) {
                const keep = new Set(srcKeys.slice(0, TF_SOURCE_CAP));
                const other = (m.sources.other && typeof m.sources.other === 'object')
                    ? m.sources.other
                    : (m.sources.other = { in: 0, out: 0, cached: 0, req: 0, cost: 0, est: 0, unpriced: 0 });
                for (const sk of srcKeys) {
                    if (keep.has(sk) || sk === 'other') continue;
                    const src = m.sources[sk];
                    for (const f of ['in', 'out', 'cached', 'req', 'cost', 'est', 'unpriced']) {
                        other[f] = tfNum(other[f]) + tfNum(src[f]);
                    }
                    delete m.sources[sk];
                }
            }
        } else {
            delete m.sources;
        }
    }
}

function tfNormalizeImportedSettings(s) {
    if (Array.isArray(s.models)) {
        s.models = s.models.filter((m) => m && typeof m === 'object' && typeof m.name === 'string')
            .map(tfCleanPrice);          // v2.9.9：价格字段一并归一
    }
    if (!Array.isArray(s.removedPresets)) s.removedPresets = [];
    s.removedPresets = s.removedPresets.filter((x) => typeof x === 'string').slice(0, 200);
    if (!Array.isArray(s.channels)) s.channels = [];
    s.channels = s.channels.filter((c) => c && typeof c === 'object' && typeof c.name === 'string' && Array.isArray(c.sources))
        .map((c) => ({
            name: String(c.name).slice(0, 40),
            sources: c.sources.filter((x) => typeof x === 'string').slice(0, 40),
            // v2.9.9：保留「系统预填」标记，否则导入后官方渠道全显示「自建」
            ...(c.builtin === true ? { builtin: true } : {}),
        }));
    if (!Array.isArray(s.dayPatches)) s.dayPatches = [];
    s.dayPatches = s.dayPatches.filter((p) => p && typeof p === 'object' && p.channel && (p.date || p.from || p.to !== undefined))
        .slice(0, 500);
    for (const b of ['stats', 'session', 'dailyStats']) {
        if (s[b] && typeof s[b] === 'object') tfNormalizeModelBuckets(s[b].models);
    }
    // v2.9.9：dailyStats 的三个标量也要归一（此前只归了它的 models 桶）
    if (s.dailyStats && typeof s.dailyStats === 'object') {
        s.dailyStats.cost = tfNum(s.dailyStats.cost);
        s.dailyStats.tokens = tfNum(s.dailyStats.tokens);
        s.dailyStats.req = tfNum(s.dailyStats.req);
        s.dailyStats.est = tfNum(s.dailyStats.est);
    }
    if (Array.isArray(s.history)) {
        // 超长历史会让导入时的全量重算卡住界面；一份备份 5000 天已经是上限
        s.history = s.history.filter((rec) => rec && typeof rec === 'object' && rec.date).slice(-5000);
        for (const rec of s.history) {
            rec.cost = tfNum(rec.cost);
            rec.tokens = tfNum(rec.tokens);
            rec.req = tfNum(rec.req);
            if (rec.models) tfNormalizeModelBuckets(rec.models);
        }
    }
}

/* ============================================================
 *  费用计算引擎
 * ============================================================ */

const TF_EMPTY_PRICE = { input: 0, output: 0, cached: 0, perRequest: 0, multiplier: 1 };

// 返回里带 matchedBy / matchedName：让「用了哪一档价格」永远可见，
// 不再出现静默按 0 计费、或静默命中同族里最贵一档的情况。
function getPriceFor(settings, model) {
    // 过滤掉非对象项：导入的备份里可能混进 null（旧版会直接抛异常，把整个面板搞空）
    const models = (Array.isArray(settings?.models) ? settings.models : []).filter((m) => m && typeof m === 'object');
    const key = tfCanonicalModel(model);
    if (!key) return { ...TF_EMPTY_PRICE, name: model, matchedBy: 'none', matchedName: null };

    // 1) 归一化后精确命中（去 vendor 前缀 / 日期尾巴 / preview 之类的装饰）
    for (const m of models) {
        if (tfCanonicalModel(m.name) === key) return { ...tfCleanPrice(m), matchedBy: 'exact', matchedName: m.name };
    }
    // 2) 手动/自动别名
    for (const m of models) {
        if (tfAliasList(m).includes(key)) return { ...tfCleanPrice(m), matchedBy: 'alias', matchedName: m.name };
    }
    // 3) 显著词相同（忽略版本词）：deepseek-flash -> deepseek-v4-flash
    //    同族有多个候选时标成 ambiguous，界面上会提示手动指定别名
    const keyTokens = tfSignificantTokens(key);
    const keyVersions = tfVersionTokens(key);
    const tokenMatches = [];
    if (keyTokens.length) {
        for (const m of models) {
            const entryCanonical = tfCanonicalModel(m.name);
            const tokens = tfSignificantTokens(entryCanonical);
            if (!tokens.length || tokens.length !== keyTokens.length) continue;
            if (!tokens.every((tk) => keyTokens.includes(tk))) continue;
            // 关键：只有「请求里的模型名没带版本」时才允许跨版本推断。
            // 否则 gemini-2.5-flash 会被并到同族的 gemini-3.5-flash 上 ——
            // 同名不同版本的价格往往不一样，那就是实打实的算错钱。
            const entryVersions = tfVersionTokens(entryCanonical);
            if (keyVersions.length && entryVersions.join('.') !== keyVersions.join('.')) continue;
            tokenMatches.push(m);
        }
    }
    if (tokenMatches.length === 1) {
        return { ...tfCleanPrice(tokenMatches[0]), matchedBy: 'alias', matchedName: tokenMatches[0].name };
    }
    if (tokenMatches.length > 1) {
        const shortest = tokenMatches.slice().sort((a, b) =>
            String(tfCanonicalModel(a.name)).length - String(tfCanonicalModel(b.name)).length)[0];
        return { ...tfCleanPrice(shortest), matchedBy: 'ambiguous', matchedName: shortest.name };
    }
    // 4) 退化为包含匹配
    for (const m of models) {
        const name = tfCanonicalModel(m.name);
        if (!name) continue;
        if (key.includes(name) || name.includes(key)) return { ...tfCleanPrice(m), matchedBy: 'fuzzy', matchedName: m.name };
    }
    return { ...TF_EMPTY_PRICE, name: model, matchedBy: 'none', matchedName: null };
}

/**
 * 计算一次请求的费用（USD 原始 + 换算后显示货币）
 */
function calcCost(settings, model, inTok, outTok, cachedTok, requests = 1) {
    const price = getPriceFor(settings, model);
    // v2.9.9：入口再收一次口 —— 调用方可能拿着历史里存的脏数字进来（字符串/NaN）
    const i = tfNum(inTok), o = tfNum(outTok), c = tfNum(cachedTok), r = tfNum(requests);
    const tokenCost =
        (i / 1e6) * (price.input || 0) +
        (o / 1e6) * (price.output || 0) +
        (c / 1e6) * (price.cached || 0);
    const reqCost = (price.perRequest || 0) * r;
    const rawUsd = tokenCost + reqCost;
    const mult = (typeof price.multiplier === 'number' && price.multiplier > 0) ? price.multiplier : 1;
    const usd = rawUsd * mult;
    return {
        usd,
        display: usd * settings.exchangeRate,
        price,
        multiplier: mult,
    };
}

function fmtMoney(settings, usd) {
    const val = usd * settings.exchangeRate;
    if (val === 0) return `${settings.displayCurrency}0`;
    if (Math.abs(val) >= 1000) return `${settings.displayCurrency}${val.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
    if (Math.abs(val) >= 1) return `${settings.displayCurrency}${val.toFixed(3)}`;
    return `${settings.displayCurrency}${val.toFixed(6)}`;
}

// 角标专用的紧凑金额：$0.97 / $24.9 / $1.2K —— 位数固定得下那颗球
function fmtMoneyShort(settings, usd) {
    const rate = Number(settings.exchangeRate);
    const val = usd * (Number.isFinite(rate) && rate > 0 ? rate : 1);
    const cur = typeof settings.displayCurrency === 'string' ? settings.displayCurrency : '$';
    const abs = Math.abs(val);
    if (!Number.isFinite(val)) return cur + '0';
    if (abs >= 1e6) return cur + (val / 1e6).toFixed(1) + 'M';
    if (abs >= 1e4) return cur + Math.round(val / 1000) + 'K';
    if (abs >= 1000) return cur + (val / 1000).toFixed(1) + 'K';
    if (abs >= 100) return cur + Math.round(val);
    if (abs >= 1) return cur + val.toFixed(1);
    if (abs >= 0.01) return cur + val.toFixed(2);
    // 不足一分钱时显示 0.00 会让人以为"根本没花钱"，给一个明确的下界
    if (abs > 0) return cur + '<0.01';
    return cur + '0';
}

function fmtTokens(n) {
    if (!n) return '0';
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    return String(Math.round(n));
}

/* ============================================================
 *  数据记录（累计 + 会话双桶）
 * ============================================================ */

/** v2.9.0 渠道：把一笔用量按「来源口径」记进模型桶的子表（stats/session/daily 四层口径一致） */
function tfAccumulateSource(m, sourceKey, inTok, outTok, cachedTok, requests, costUsd, isEstimate, unpriced) {
    // v2.9.7：口径键同受原型污染防护
    if (!sourceKey || !m || !tfSafeKey(sourceKey)) return;
    if (!m.sources || typeof m.sources !== 'object') m.sources = {};
    // v2.9.7/2.9.9：兑现方案稿承诺 —— 每个模型桶最多 TF_SOURCE_CAP 个真实口径，
    // 超出的并入 other（other 自己占一个额外槽位）。旧版在别的判断里直接 return，
    // 于是满 20 后的用量既没进 other 也没进任何子桶 —— 渠道视图只剩「未知」。
    // 这里也是导入路径之外唯一能无限撑大 settings.json 的口子，所以必须封顶。
    if (m.sources[sourceKey] === undefined && Object.keys(m.sources).length >= TF_SOURCE_CAP) {
        sourceKey = 'other';
    }
    const sub = (typeof m.sources[sourceKey] === 'object' && m.sources[sourceKey])
        ? m.sources[sourceKey]
        : (m.sources[sourceKey] = { in: 0, out: 0, cached: 0, req: 0, cost: 0, est: 0, unpriced: 0 });
    // v2.9.9：累加前统一归一，字符串型 token 不会把桶拼成 "01000200"
    sub.in += tfNum(inTok);
    sub.out += tfNum(outTok);
    sub.cached += tfNum(cachedTok);
    sub.req += tfNum(requests);
    sub.cost += tfNum(costUsd);
    if (isEstimate) sub.est = tfNum(sub.est) + 1;
    if (unpriced) sub.unpriced = tfNum(sub.unpriced) + 1;
}

/** v2.9.7：外部字符串当对象键的统一防护 —— 这三个名字会命中 Object 键语义
 *  （__proto__ 取到原型本身、constructor/prototype 撞构造链），
 *  运行时代价是原型污染 + 账目蒸发。命中即返回 null，由调用方改走 fallback 键。 */
const TF_UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TF_SOURCE_CAP = 20;   // 每模型桶最多保留的口径数（超出并入 other）
function tfSafeKey(key) {
    const k = String(key ?? '').trim();
    return k && !TF_UNSAFE_KEYS.has(k) ? k : null;
}

function recordUsage(model, inTok, outTok, cachedTok, isEstimate, requests = 1, sourceKey = null) {
    const s = getSettings();
    if (!s.enabled) return;

    // v2.9.7：请求体里的模型名是不可信输入 —— `__proto__` 这类名字
    // 旧版会写进全局原型（账目还蒸发），现在并入 unknown
    let key = tfSafeKey(model) || 'unknown';
    if (sourceKey && !tfSafeKey(sourceKey)) sourceKey = 'unknown-source';
    // v2.9.9：上游可能给字符串型 token；算术之前全部归一，避免字符串拼接
    const iTok = tfNum(inTok), oTok = tfNum(outTok), cTok = tfNum(cachedTok), reqCount = tfNum(requests);
    const cost = calcCost(s, key, iTok, oTok, cTok, reqCount);
    const unpricedHit = !!(cost.price && cost.price.matchedBy === 'none');

    for (const bucketName of ['stats', 'session']) {
        const bucket = s[bucketName];
        // v2.9.9：桶本身也可能是脏值（手改 settings 里混进数字）——旧版会当场抛 TypeError
        if (!bucket.models[key] || typeof bucket.models[key] !== 'object') {
            bucket.models[key] = { in: 0, out: 0, cached: 0, req: 0, cost: 0, est: 0, unpriced: 0 };
        }
        const m = bucket.models[key];
        m.in = tfNum(m.in) + iTok;
        m.out = tfNum(m.out) + oTok;
        m.cached = tfNum(m.cached) + cTok;
        m.req = tfNum(m.req) + reqCount;
        if (isEstimate) m.est = tfNum(m.est) + 1;

        m.cost = tfNum(m.cost) + cost.usd;
        if (unpricedHit) m.unpriced = tfNum(m.unpriced) + 1;
        if (cost.price && cost.price.matchedBy === 'fuzzy') m.fuzzyMatched = cost.price.matchedName || '';

        // v2.9.0 渠道分桶：同一模型走不同口子时，费用/用量按口径拆开
        tfAccumulateSource(m, sourceKey, iTok, oTok, cTok, reqCount, cost.usd, isEstimate, unpricedHit);

        bucket.totalTokens = tfNum(bucket.totalTokens) + iTok + oTok + cTok;
        bucket.totalRequests = tfNum(bucket.totalRequests) + reqCount;
        bucket.totalCost = tfNum(bucket.totalCost) + cost.usd;
    }

    if (cost.price && cost.price.matchedBy === 'none') tfNotifyUnpricedModel(key, s);
    recordRPM(s, reqCount);
    recordDailyUsage(s, cost.usd, iTok + oTok + cTok, reqCount, isEstimate);
    // 按模型累计到当天：补上单价后，今日费用与历史归档都能被重算
    if (!s.dailyStats.models || typeof s.dailyStats.models !== 'object') s.dailyStats.models = {};
    if (!s.dailyStats.models[key] || typeof s.dailyStats.models[key] !== 'object') {
        // 字段要和 stats / session 的桶保持一致：之前这里漏了 est / unpriced，
        // 导致「含估算」在 今天 / 7 天 / 30 天 视图里永远是 0（只有「全部」是对的）
        s.dailyStats.models[key] = { in: 0, out: 0, cached: 0, req: 0, cost: 0, est: 0, unpriced: 0 };
    }
    const dailyModel = s.dailyStats.models[key];
    dailyModel.in = tfNum(dailyModel.in) + iTok;
    dailyModel.out = tfNum(dailyModel.out) + oTok;
    dailyModel.cached = tfNum(dailyModel.cached) + cTok;
    dailyModel.req = tfNum(dailyModel.req) + reqCount;
    // 费用必须一起累加：之前这里只加了 in/out/cached/req/est/unpriced，
    // 漏了 cost，于是「今天」的按模型费用恒为 0 —— 当天明细全是 $0，
    // 而且 近7天/近30天 的合计会整块少算今天这一天的钱。
    dailyModel.cost = tfNum(dailyModel.cost) + cost.usd;
    if (isEstimate) dailyModel.est = tfNum(dailyModel.est) + 1;
    if (cost.price && cost.price.matchedBy === 'none') dailyModel.unpriced = tfNum(dailyModel.unpriced) + 1;
    // v2.9.0 渠道分桶（今日）：maybeArchive 快照 dailyStats.models 时会连 sources 一起归档
    tfAccumulateSource(dailyModel, sourceKey, iTok, oTok, cTok, reqCount, cost.usd, isEstimate, unpricedHit);
    checkBudgetAlert(s, cost.usd);
    maybeArchive(s);

    saveSettingsDebounced();
    safeUpdateUI();
    updateOrbBadge();
    maybeDailyReport();
    return cost;
}

/* ============================================================
 *  v1.1.0 新增：每日/历史归档、预算、趋势、上下文监控
 * ============================================================ */

function _todayStr(d = new Date()) {
    const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), dd = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${dd}`;
}

/* ============================================================
 *  v1.5.0 · RPM（每分钟请求数）滑动窗口统计
 *  - window: 最近 60 秒内的请求时间戳队列（环形裁剪）
 *  - getRPM()   : 实时速率 = 最近 60 秒请求数（等效每分钟）
 *  - recordRPM(): 压入时间戳，裁剪过期项，更新峰值
 * ============================================================ */
const RPM_WINDOW_MS = 60 * 1000;   // 滑动窗口：60 秒

// v2.2.0：RPM 是纯瞬时数据，改为只存内存。旧版把最多 500 个时间戳
// 放进了 settings，并随每次请求 saveSettingsDebounced 落盘，settings.json
// 会一直膨胀。s.rpm 保留为兼容字段，但不再被写入。
const TF_RPM = { window: [], peak: 0 };

function _normRPM(s) {
    return TF_RPM;   // getRPM / recordRPM 都通过它拿窗口，无需改动
}

// 实时 RPM：最近 60 秒内的请求数（滑窗），��做惰性裁剪
function getRPM(s) {
    const r = _normRPM(s);
    const now = Date.now();
    const cutoff = now - RPM_WINDOW_MS;
    r.window = r.window.filter(t => t > cutoff);
    return r.window.length;
}

// 记录一次请求：压入时间戳，裁剪窗口，更新峰值 & 会话平均
function recordRPM(s, requests = 1) {
    if (!requests || requests <= 0) return;
    const r = _normRPM(s);
    const now = Date.now();
    const cutoff = now - RPM_WINDOW_MS;
    // 批量压入 requests 个时间戳（记录真正的请求次数）
    for (let i = 0; i < requests && i < 200; i++) r.window.push(now);
    // 裁剪过期项（保持队列 <= 60s + 200 上限，防止异常膨胀）
    r.window = r.window.filter(t => t > cutoff).slice(-500);
    const live = r.window.length;
    if (live > r.peak) r.peak = live;
    return live;
}

// 每日统计：按自然日累积
function recordDailyUsage(s, costUsd, tokens, req, isEstimate) {
    if (!s.dailyStats || typeof s.dailyStats !== 'object') s.dailyStats = { cost: 0, tokens: 0, req: 0 };
    // v2.9.9：四个标量全部归一 —— 导入/手改的字符串会让 "abc" + 0.003 拼成字符串，
    // 今日费用与预算预警会一起静默失效
    s.dailyStats.cost = tfNum(s.dailyStats.cost) + tfNum(costUsd);
    s.dailyStats.tokens = tfNum(s.dailyStats.tokens) + tfNum(tokens);
    s.dailyStats.req = tfNum(s.dailyStats.req) + tfNum(req);
    // 会话开始日期追踪（用于换天重置）
    s.dailyStats.date = s.dailyStats.date || _todayStr();
    if (s.dailyStats.date !== _todayStr()) {
        s.dailyStats = { cost: tfNum(costUsd), tokens: tfNum(tokens), req: tfNum(req), date: _todayStr(), est: isEstimate ? 1 : 0 };
    } else if (isEstimate) {
        s.dailyStats.est = tfNum(s.dailyStats.est) + 1;
    }
}

// 预算预警：超过 80%/100% 阈值 → 悬浮球角标
// 旧版只置位、从不清除，角标一旦变成「!」就永远是「!」，跨天也不恢复。
function checkBudgetAlert(s, costUsd) {
    // 判定口径统一在 orbAlertMode 里，角标渲染统一在 updateOrbBadge 里
    if (!s.budget || !s.budget.enabled) { clearOrbAlert(); return; }
    if (orbAlertMode(s)) setOrbAlert();
    else clearOrbAlert();
}

// 按日归档：每日记账一条，保留 archiveDays
function maybeArchive(s) {
    // v2.2.0：不再受 autoArchive 开关影响 —— 7 天 / 30 天 / 全部 视图都依赖按日历史，
    // 关掉归档等于把这些视图直接变空。（每天一条记录，开销可以忽略）
    const today = _todayStr();
    if (!Array.isArray(s.history)) s.history = [];
    let rec = s.history.find(h => h.date === today);
    if (!rec) {
        rec = { date: today, cost: 0, tokens: 0, req: 0 };
        s.history.push(rec);
    }
    // dailyStats 是「当天累计值」，所以这里是快照赋值而不是累加。
    // 旧版用 += 反复叠加当天总额，n 次请求后会膨胀成 n(n+1)/2 倍。
    rec.cost = (s.dailyStats ? s.dailyStats.cost : 0);
    rec.tokens = (s.dailyStats ? s.dailyStats.tokens : 0);
    rec.req = (s.dailyStats ? s.dailyStats.req : 0);
    // 一并存下当天的按模型用量，以后补价格时这条历史记录也能重算
    if (s.dailyStats && s.dailyStats.models) rec.models = structuredClone(s.dailyStats.models);
    // 保留最近 N 天
    // archiveDays 可能被脏数据写成字符串/对象 → NaN → 会把全部历史（含今天）删光，
    // 而且每次请求都再删一次。解析不出日期的行也保留，不静默丢。
    const keepDays = Number(s.archiveDays);
    const cutoff = Date.now() - (Number.isFinite(keepDays) && keepDays > 0 ? keepDays : 365) * 86400000;
    s.history = s.history.filter((h) => {
        if (!h || !h.date) return false;
        const ts = new Date(h.date + 'T00:00:00').getTime();
        return Number.isFinite(ts) ? ts >= cutoff : true;
    });
}

// 上下文占用监控（估算当前聊天上下文 token 占用比例）
function contextUsagePercent() {
    const s = getSettings();
    const ctx = s.contextSize || 128000;
    const chatArr = (() => { try { return getContext()?.chat || globalThis.chat || []; } catch { return []; } })();
    let est = 0;
    if (Array.isArray(chatArr)) {
        for (const msg of chatArr) {
            if (!msg || typeof msg !== 'object') continue;
            est += estimateTokens(msg.mes || msg.content || msg.name || '');
        }
    }
    return { used: est, limit: ctx, pct: Math.min(100, (est / ctx) * 100) };
}

// 浮动球角标 —— updateOrbBadge 是唯一的渲染口，别在别处直接改它
// （旧版 setOrbAlert / clearOrbAlert / updateOrbBadge 三处各写各的，
//   结果"预警态"和"价格态"会互相卡住：进过一次预警，价格就再也回不来）
function orbAlertMode(s) {
    if (!s.budget || !s.budget.enabled) return null;
    const dailyLimit = s.budget.dailyLimit || 0;
    const monthlyLimit = s.budget.monthlyLimit || 0;
    const dailyCost = tfTodayStats(s).cost || 0;
    // history 里「今天」那条也是当天总额，排除它、直接加 dailyCost，避免今日计两次
    const monthStr = _todayStr().slice(0, 7);
    const todayKey = _todayStr();
    const monthlyCost = (Array.isArray(s.history) ? s.history : [])
        .filter(h => h && h.date !== todayKey && (h.date || '').startsWith(monthStr))
        .reduce((a, h) => a + (h.cost || 0), 0) + dailyCost;

    if (dailyLimit > 0 && dailyCost >= dailyLimit) return 'over_daily';
    if (monthlyLimit > 0 && monthlyCost >= monthlyLimit) return 'over_month';
    if (dailyLimit > 0 && dailyCost >= dailyLimit * 0.8) return 'warn_daily';
    if (monthlyLimit > 0 && monthlyCost >= monthlyLimit * 0.8) return 'warn_month';
    return null;
}

function updateOrbBadge() {
    const badge = document.getElementById('token_flow_orb_badge');
    if (!badge) return;
    const s = getSettings();
    if (s.showOrb === false) {
        badge.style.display = 'none';
        badge.classList.remove('tf-alert');
        return;
    }

    // 1) 预算预警优先：显示 "!"，并让 CSS 换成警示色
    const mode = orbAlertMode(s);
    if (mode) {
        badge.classList.add('tf-alert');
        badge.setAttribute('data-mode', mode);
        badge.removeAttribute('data-scope');   // 别留着上一轮的价格口径
        badge.textContent = '!';
        badge.style.display = '';
        return;
    }
    badge.classList.remove('tf-alert');
    badge.removeAttribute('data-mode');

    // 2) 平时显示今日费用。今天还没消费（跨天 / 刚装好）就退回累计费用 ——
    //    旧版这里直接 display:none，用户看到的就是"价格有时候会消失"。
    const todayCost = tfTodayStats(s).cost || 0;
    const totalCost = (s.stats && s.stats.totalCost) || 0;
    const value = todayCost > 0 ? todayCost : totalCost;
    if (value > 0) {
        badge.textContent = fmtMoneyShort(s, value);
        badge.setAttribute('data-scope', todayCost > 0 ? 'today' : 'total');
        badge.style.display = '';
    } else {
        badge.style.display = 'none';
    }
}

// 保留旧名字：别处还在调
function setOrbAlert() { updateOrbBadge(); }
function clearOrbAlert() {
    const badge = document.getElementById('token_flow_orb_badge');
    if (badge) { badge.classList.remove('tf-alert'); badge.removeAttribute('data-mode'); }
    updateOrbBadge();
}

// 每日用量简报（写入聊天流提示，可关闭）
function maybeDailyReport() {
    const s = getSettings();
    const today = _todayStr();
    if (s.lastDailyReport === today) return;
    // 仅当日有记录时展示一次 —— 先判断再落标记，
    // 旧版先把日期标记写上，于是当天永远等不到「有数据」的那一刻。
    if (!s.dailyStats || (s.dailyStats.cost || 0) <= 0) return;
    s.lastDailyReport = today;
    const line = `${fmtMoney(s, s.dailyStats.cost)} · ${fmtTokens(s.dailyStats.tokens)} tokens · ${s.dailyStats.req}`;
    console.log('[SillyToken] 今日用量简报: ' + line);
    // v2.11.3：旧版只有 console.log —— 普通用户永远看不到这条简报，
    // 控制台是给开发者看的。同样内容也提示一次，保持「一天一次、只在有数据时」。
    tfNotify(safeT('今日用量简报：{line}').replace('{line}', line));
}

/* ============================================================
 *  本地估算兜底（中英混合字符估算）
 * ============================================================ */

function estimateTokens(text) {
    if (!text) return 0;
    const str = String(text);
    const cjk = (str.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g) || []).length;
    const other = str.length - cjk;
    return Math.max(1, Math.round(cjk * 0.9 + other / 4));
}

/* ============================================================
 *  Fetch 拦截：捕获真实 API usage（monkey-patch window.fetch）
 * ============================================================ */

function extractUsageFromBody(body) {
    if (!body) return null;
    const usage = body.usage || body.data?.usage || body.choices?.[0]?.usage || body.completions?.[0]?.usage;
    if (!usage) return null;
    // v2.9.7（审查第 5 条）：上游可能返回字符串型 token —— 必须在**算术之前**
    // 归一为数字：'1000'+0 会拼成 '10000'，之後再 Number 也救不回真值。
    const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
    const rawPrompt = num(usage.prompt_tokens ?? usage.input_tokens ?? usage.input ?? 0);
    const outTok = num(usage.completion_tokens || usage.output_tokens || usage.output || 0);
    const cacheRead = num(usage.prompt_cache_hit_tokens
        ?? usage.prompt_tokens_details?.cached_tokens
        ?? usage.cache_read_input_tokens
        ?? 0);
    const cacheWrite = num(usage.cache_creation_input_tokens ?? 0);

    // 各家语义不同，先归一化再计价：
    //   OpenAI / DeepSeek：prompt_tokens 已含缓存命中 → 未命中 = prompt - 命中
    //   Anthropic：input_tokens 既不含命中也不含写入 → 未命中 = input + 写入
    // 旧版用一条 `||` 链把「缓存命中」和「缓存写入」混成同一个数：两者同时
    // 出现时 cache_read 会被丢掉，而写入的 token 又完全没进账。
    const promptIncludesCache = usage.prompt_cache_hit_tokens != null
        || usage.prompt_tokens_details?.cached_tokens != null
        || (usage.prompt_tokens != null && usage.cache_read_input_tokens == null);
    const inUncached = promptIncludesCache
        ? Math.max(0, rawPrompt - cacheRead)
        : rawPrompt + cacheWrite;
    const inSafe = num(inUncached);
    // v2.9.9：只有 total_tokens 的响应归不出输入/输出/缓存三项。旧版靠 total_tokens
    // 通过守卫，然后记成 0/0/0 的「真实用量」——既丢了 token，也把估算兜底挡掉了。
    // 现在这种响应返回 null，交给估算兜底（面板会标「含估算」），不再记假精确账。
    if (!inSafe && !outTok && !cacheRead) return null;
    return { in: inSafe, out: outTok, cached: cacheRead };
}

/* ============================================================
 *  v2.0.0 · 通用请求捕获层
 *
 *  旧版只在「主窗口」patch 一次 fetch，只能看到主窗口发出的、URL 正好
 *  含生成端点的请求。漏掉的路径：
 *    · 酒馆助手的脚本 / 前端界面运行在 iframe 里（无沙盒 iframe），
 *      那是另一个 window，有自己的 fetch / XMLHttpRequest
 *    · jQuery $.ajax / axios 走 XMLHttpRequest，不经过 fetch；
 *      而酒馆助手脚本里的 $ 还是 window.parent.$，所以打的是主页面那个
 *    · TavernHelper.generateRaw() 等宿主函数，网络层可能不出现 fetch
 *    · TauriTavern / 其它扩展会重写 window.fetch —— 一次普通赋值就把
 *      旧版的捕获层整个丢掉，而它自己并不知道
 *
 *  本版改为「每个同源 window 都装一遍」，对每个 window 装上：
 *    fetch(属性访问器) / XMLHttpRequest / TavernHelper.generateRaw
 *  再用 500ms 看门狗周期补装，防止被宿主覆盖或 iframe 重建后失效。
 *
 *  跨层去重：宿主函数先建一条「待认领」记录，内层 fetch/XHR 看到同一次
 *  生成时把它认领走，于是只记一条、且带真实 usage；若内层网络层始终
 *  不可见，则按本地估算兜底（isEstimate=true，面板显示「含估算」）。
 * ============================================================ */

const CAPTURE_WATCHDOG_MS = 500;
const CAPTURE_PENDING_TTL_MS = 8000;

const CAPTURE_STATS = {
    windows: 0,
    seen: 0,        // 识别到的生成请求次数
    recorded: 0,    // 拿到真实 usage 记账的次数
    estimated: 0,   // 走本地估算兜底的次数
    missed: 0,      // 既没 usage 也没兜底的次数
    lastMissed: [],
};

// 只认真正的生成端点。绝不能写成 '/api/backends/' 前缀 —— 那样
// /api/backends/chat-completions/status 这类状态查询也会被当成生成请求，
// 一旦开着估算兜底就会凭空记账、把用量算虚。
function isCaptureTarget(url) {
    const u = String(url || '');
    return u.includes('/backends/') && u.includes('/generate');
}

function pushCaptureMiss(url, model, reason) {
    CAPTURE_STATS.lastMissed.push({
        at: new Date().toLocaleTimeString(),
        url: String(url || '').slice(0, 160),
        model: String(model || '?').slice(0, 60),
        reason: String(reason || ''),
    });
    while (CAPTURE_STATS.lastMissed.length > 10) CAPTURE_STATS.lastMissed.shift();
}

/**
 * 「精确追踪」开关必须在调用时读，不能只在启动时读一次。
 *
 * 旧版把判断写在 initialize() 里（if (settings.trackExact) installCaptureLayer()），
 * 于是：启动后再勾上 = 抓取层永远不会装（用户以为开了，其实一条都不记）；
 * 取消勾选 = 拦截器照旧在跑（用户以为关了，其实还在抓）。
 *
 * 关掉时不做卸载，而是让补丁层直接透传：抢回 window.fetch 很可能把别的
 * 扩展后来包的层一起丢掉，透传则只影响我们自己。
 */
function captureEnabled() {
    try {
        const s = getSettings();
        return !s || s.trackExact !== false;
    } catch { return true; }
}

/* ---------- 窗口发现：自身 + parent + top + 递归同源 iframe ---------- */

function safeSelfWindow() {
    try { return typeof window === 'undefined' ? null : window; } catch { return null; }
}

function safeRelatedWindow(key) {
    try { return window[key] || null; } catch { return null; }
}

function canReachWindow(win) {
    try { void win.location.href; return true; } catch { return false; }
}

function collectCaptureWindows() {
    const found = [];
    const add = (win) => {
        if (!win || found.includes(win)) return;
        if (!canReachWindow(win)) return;   // 跨域 iframe 够不到，直接放弃
        found.push(win);
        let frames = [];
        try { frames = Array.from(win.document?.querySelectorAll?.('iframe,frame') || []); } catch { frames = []; }
        for (const frame of frames) {
            let child = null;
            try { child = frame?.contentWindow || null; } catch { child = null; }
            if (child) add(child);
        }
    };
    add(safeSelfWindow());
    add(safeRelatedWindow('parent'));
    add(safeRelatedWindow('top'));
    return found;
}

function getCapturePatchState(win) {
    let state = null;
    try { state = win.__sillyTokenPatch || null; } catch { return null; }
    if (!state) {
        state = {
            delegateFetch: null,
            bypassFetch: null,      // 最原始的 fetch：深度保护时用它，避免与宿主包装互相递归
            patchedFetch: null,
            fetchAccessor: false,
            fetchDepth: 0,
            patchedXHR: null,
            hostPatches: [],
        };
        try { win.__sillyTokenPatch = state; } catch { return null; }
    }
    return state;
}

/* ---------- 载荷归一化（fetch / XHR / 宿主函数统一成 messages） ---------- */

/**
 * 从响应体里抠出「模型这次到底产出了什么文字」。
 * 旧版非流式路径没做这件事，于是没有 usage 时输出恒按 0 估 —— 回复几千字也只算输入。
 */
function extractOutputTextFromBody(body) {
    if (!body || typeof body !== 'object') return '';
    const choice = (Array.isArray(body.choices) && body.choices[0])
        || (Array.isArray(body.completions) && body.completions[0])
        || null;
    if (choice) {
        const raw = choice.message ? choice.message.content
            : (choice.text != null ? choice.text
                : (choice.delta ? choice.delta.content : ''));
        const text = contentToText(raw);
        if (text) return text;
        // 工具调用：正文为空但参数就是模型的输出，照样要算进输出 token
        const calls = choice.message && choice.message.tool_calls;
        if (Array.isArray(calls) && calls.length) {
            try { return JSON.stringify(calls); } catch { /* ignore */ }
        }
    }
    // Anthropic 原生：{ content: [{ type: 'text', text: '...' }] }
    const anth = contentToText(body.content);
    if (anth) return anth;
    // Gemini 原生：{ candidates: [{ content: { parts: [...] } }] }
    const cand = Array.isArray(body.candidates) && body.candidates[0];
    if (cand && cand.content) {
        const gem = contentToText(cand.content.parts);
        if (gem) return gem;
    }
    return '';
}

/**
 * 响应里带没带错误。
 *
 * 中转商（New API / one-api 这类）报错时最典型的两种回法：
 *   · HTTP 200 + {"error": {"message": "..."}} —— JSON 层错误
 *   · HTTP 200 + 一页 HTML 错误页 —— 连 JSON 都不是
 * 两者过去都会被当成"成功但没 usage"，然后被估算记成一笔真实消费。
 */
function extractErrorTextFromBody(body) {
    if (!body || typeof body !== 'object') return '';
    const err = body.error || body.errors
        || (body.data && typeof body.data === 'object' ? body.data.error : null);
    if (!err) {
        if (String(body.type || '').toLowerCase() === 'error') {
            return String(body.message || 'error').slice(0, 120);
        }
        return '';
    }
    // 空的 errors 数组 / error: null 不算错误
    if (Array.isArray(err)) {
        if (!err.length) return '';
        return String(err[0]?.message || err[0] || 'error').slice(0, 120);
    }
    if (typeof err === 'string') return err.slice(0, 120);
    if (typeof err === 'object') {
        const msg = err.message || err.msg || err.type || err.code;
        if (msg != null) return String(msg).slice(0, 120);
        try { return JSON.stringify(err).slice(0, 120); } catch { return 'error'; }
    }
    return String(err).slice(0, 120);
}

/**
 * 这个响应体看起来像一次「模型真的回复了」的完成响应吗？
 *
 * 用形状判断，而不是判断"有没有文字" —— 工具调用（tool_calls）的回复正文是空的，
 * 但那确实是一次成功且计费的生成，不能因为抠不出文字就当它没发生。
 */
function hasCompletionShape(body) {
    if (!body || typeof body !== 'object') return false;
    if (Array.isArray(body.choices) && body.choices.length) return true;
    if (Array.isArray(body.completions) && body.completions.length) return true;
    if (Array.isArray(body.candidates) && body.candidates.length) return true;
    // Anthropic 原生：{ content: [{...}] }。空数组不算 —— 那是"什么都没产出"，
    // 不能因为 object 字段写着 chat.completion 就当它成功（实测中转商会这么回）
    if (Array.isArray(body.content)) return body.content.length > 0;
    if (body.content != null) return true;
    return false;
}

/** 宿主函数（generateRaw）把错误当正常返回值给回来时，别把它算成一次生成 */
function isHostErrorPayload(value) {
    if (typeof value === 'string') {
        const s = value.trim();
        if (!s.startsWith('{')) return false;
        try {
            const json = JSON.parse(s);
            return !!extractErrorTextFromBody(json);
        } catch { return false; }
    }
    if (value && typeof value === 'object') {
        if (value.ok === false) return true;
        return !!extractErrorTextFromBody(value);
    }
    return false;
}

function contentToText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map((part) => {
            if (typeof part === 'string') return part;
            if (!part || typeof part !== 'object') return '';
            if (typeof part.text === 'string') return part.text;
            if (typeof part.content === 'string') return part.content;
            return '';
        }).join('');
    }
    if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
    return '';
}

function toMessageSnapshot(item) {
    if (typeof item === 'string') return { role: 'user', text: item };
    if (!item || typeof item !== 'object') return { role: 'unknown', text: '' };
    const role = typeof item.role === 'string' ? item.role : 'user';
    return { role, text: contentToText(item.content ?? item.text ?? item.prompt ?? '') };
}

function promptLikeToSnapshots(value) {
    if (typeof value === 'string') return value ? [{ role: 'user', text: value }] : [];
    if (!Array.isArray(value)) return [];
    return value.map(toMessageSnapshot).filter((m) => m.text);
}

function normalizeMessages(payload) {
    if (!payload || typeof payload !== 'object') return [];
    if (Array.isArray(payload.messages)) return payload.messages.map(toMessageSnapshot).filter((m) => m.text);
    if (Array.isArray(payload.ordered_prompts)) {
        return payload.ordered_prompts.map(toMessageSnapshot).filter((m) => m.text);
    }

    const out = [];
    out.push(...promptLikeToSnapshots(payload.prompt));
    out.push(...promptLikeToSnapshots(payload.user_input));
    if (typeof payload.input === 'string') {
        if (payload.input) out.push({ role: 'user', text: payload.input });
    } else if (Array.isArray(payload.input)) {
        out.push(...payload.input.map(toMessageSnapshot).filter((m) => m.text));
    }
    if (Array.isArray(payload.contents)) {
        for (const content of payload.contents) {
            if (!content || typeof content !== 'object') continue;
            const role = content.role === 'model' ? 'assistant' : (typeof content.role === 'string' ? content.role : 'user');
            const text = contentToText(content.parts ?? content.content ?? content.text ?? '');
            if (text) out.push({ role, text });
        }
    }
    return out;
}

function hashText(text) {
    const str = String(text || '');
    let hash = 5381;
    for (let i = 0; i < str.length; i++) hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
    return (hash >>> 0).toString(36);
}

// 用「条数 + 首条 + 末条」做指纹，避免整段 prompt 参与比较
function messagesDigest(messages) {
    if (!messages || !messages.length) return '';
    const first = messages[0];
    const last = messages[messages.length - 1];
    return [
        messages.length,
        hashText(first.role + ':' + first.text),
        hashText(last.role + ':' + last.text),
    ].join('|');
}

function pickModelFor(payload, win) {
    if (payload && typeof payload.model === 'string' && payload.model.trim()) return payload.model.trim();
    try {
        const ctx = win?.SillyTavern?.getContext?.() || globalThis.SillyTavern?.getContext?.();
        const settings = ctx?.chatCompletionSettings || {};
        return settings.openai_model || settings.claude_model || settings.google_model
            || settings.windowai_model || ctx?.main_api || 'tavern-helper';
    } catch { return 'tavern-helper'; }
}

/**
 * v2.9.0 渠道：从请求体提取「这笔消费从哪个口子走」。
 * 依据 SillyTavern release 源码：generate_data 每笔都带 chat_completion_source，
 * 选「自定义(兼容 OpenAI)」时还带 custom_url（实际转口地址）；
 * 官方类源挂了反向代理时带 reverse_proxy（v2.9.1 起记录其 origin，
 * 这样「官方协议 + 中转」与官方直连也能分开）。
 * 只存「来源类型」「custom + 地址 origin」「proxy + 反代 origin」；
 * 请求体里的凭据类字段（如 reverse_proxy 的 proxy_password）一律不读不存。
 * 拿不到标记（如旧路径 / generateRaw 宿主函数）返回 null，界面上归「未归类」，
 * 老数据的天级补丁只作用于这种「没有来源」的记录。
 */
function tfOriginOf(rawUrl) {
    try { return new URL(String(rawUrl).trim()).origin; }
    catch { return String(rawUrl).trim().split('/')[0] || String(rawUrl).trim(); }
}

function tfSourceKeyOf(payload) {
    try {
        if (!payload || typeof payload !== 'object') return null;
        const src = String(payload.chat_completion_source || '').trim();
        // 反代优先：挂着 reverse_proxy 时，真正接钱的是中转而非官方直连。
        // 只取 origin——不存路径，也不读 proxy_password。
        const rp = String(payload.reverse_proxy || '').trim();
        if (rp) return 'proxy:' + tfOriginOf(rp);
        if (!src) return null;
        if (src === 'custom') {
            const raw = String(payload.custom_url || '').trim();
            if (!raw) return 'custom';
            return 'custom:' + tfOriginOf(raw);
        }
        return src;
    } catch { return null; }
}

/* ---------- 捕获记录的创建 / 认领 / 结算 ---------- */

let captureSeq = 0;
let pendingCaptures = [];

function prunePendingCaptures(now = Date.now()) {
    pendingCaptures = pendingCaptures.filter((c) => !c.done && now - c.at <= CAPTURE_PENDING_TTL_MS * 2);
}

/**
 * claimable = true  由宿主函数层创建，等待内层网络层认领
 * claimable = false 由 fetch / XHR 创建；先尝试认领宿主层留下的那条
 */
function acquireCapture(payload, url, win, claimable, layer = 'fetch') {
    const messages = normalizeMessages(payload);
    const digest = messagesDigest(messages);
    const now = Date.now();
    prunePendingCaptures(now);

    if (!claimable) {
        const candidates = pendingCaptures.filter((c) => c.claimable && !c.claimed && !c.done
            && now - c.at <= CAPTURE_PENDING_TTL_MS);
        if (candidates.length) {
            const exact = digest ? candidates.find((c) => c.digest && c.digest === digest) : null;
            // 指纹对不上时（宿主函数的 prompt 与最终发出的 messages 常常不同），
            // 按「先进先出」认领最早那条：宿主调用与它内部发出的请求是同一个顺序，
            // 所以最早建的待认领记录对应对早发出的那次请求。
            //
            // 这里踩过两个坑，都别改回去：
            //   · 要求「候选唯一」→ 宿主先 await 再发请求时两条记录同时存在，
            //     于是谁都认领不到，同一次生成被 fetch 记一遍、又被宿主估算记一遍。
            //   · 认领「最近创建」的那条 → 第一次 fetch 会认领到后一次调用的记录，
            //     把自己那条晾着，结果一样是重复记账。
            const chosen = exact || candidates[0];
            chosen.claimed = true;
            // v2.9.6：宿主层待认领记录没有来源标记（generateRaw 的参数里不带 API 标记），
            // 但内层这层看得到真实 payload —— 认领时把来源补进被认领的记录。
            // 旧版在这一步把来源弄丢，导致这类请求被归进「未知（旧记录）」。
            if (!chosen.source) {
                const inner = tfSourceKeyOf(payload);
                if (inner) chosen.source = inner;
            }
            tfLog('info', 'capture.claim', '内层网络层认领了宿主层的待认领记录', {
                layer: String(url || '').slice(0, 60),
                candidates: candidates.length,
                exact: !!exact,
                hostId: chosen.id,
            });
            return chosen;
        }
    }

    const capture = {
        id: 'tf_' + now + '_' + (++captureSeq),
        at: now,
        url: String(url || '').slice(0, 160),
        model: pickModelFor(payload, win),
        source: tfSourceKeyOf(payload),
        digest,
        messages,
        stream: !!(payload && payload.stream),
        claimable: !!claimable,
        claimed: !claimable,
        done: false,
        // ===== v2.11.0：调用日志埋点（这些字段只给日志层用，不参与计费） =====
        layer: layer || 'fetch',
        promptChars: messages.reduce((n, m) => n + ((m && m.text) ? String(m.text).length : 0), 0),
        ttftMs: null,          // 首个正文 token 的相对毫秒（流式才有）
        endedAt: 0,            // 结算时刻
        httpStatus: null,      // 网络层能拿到就填数字，拿不到留 null
    };
    pendingCaptures.push(capture);
    CAPTURE_STATS.seen += 1;
    tfLog('info', 'capture.acquire', claimable ? '宿主层建立待认领记录' : '建立捕获记录', {
        layer: String(url || '').slice(0, 60),
        id: capture.id,
        model: capture.model,
        messages: messages.length,
    });
    return capture;
}

/**
 * 结算一条捕获，三种结局互斥、不会既算估算又算丢失：
 *   有真实 usage                      → 记账（精确）
 *   请求成功但没 usage + 开了估算兜底   → 用 estimateTokens 估算记账（isEstimate）
 *   其余（失败 / 没 usage 且关了兜底）  → 只计一笔「未捕获」，供面板诊断
 *
 * 注意：失败路径一律传 estimate:false。给失败请求凭空估算等于编数字。
 */
function finishCapture(capture, options = {}) {
    if (!capture || capture.done) return;
    capture.done = true;
    // v2.11.0：结束时刻只在这里取一次，三个出口共用（缺了它日志就没有「耗时」）
    capture.endedAt = Date.now();

    if (options.usage) {
        const cost = recordUsage(capture.model, options.usage.in, options.usage.out, options.usage.cached, false, 1, capture.source);
        CAPTURE_STATS.recorded += 1;
        // v2.11.0：真实 usage → 一条 ok 流水（费用取 recordUsage 算出来的那份）
        tfPushCallRecord(tfMakeCallRecord(capture, {
            status: 'ok',
            usage: options.usage,
            costUsd: cost ? cost.usd : 0,
            responseChars: options.outputText ? String(options.outputText).length : 0,
            meta: options.meta,
        }));
        tfLog('info', 'capture.recorded', capture.model, {
            layer: capture.url,
            // v2.9.6：把口径打进日志 —— 排查「为什么这条归类不对」不用再猜
            source: capture.source || '（无标记）',
            in: options.usage.in,
            out: options.usage.out,
            cached: options.usage.cached,
            usd: cost ? Number((cost.usd || 0).toFixed(6)) : 0,
            price: cost?.price ? (cost.price.matchedBy + (cost.price.matchedName ? ':' + cost.price.matchedName : '')) : 'none',
        });
        prunePendingCaptures();
        return;
    }

    const reason = options.reason || '未取到 usage';

    // 先尝试估算兜底：估算了就不计入「未捕获」，
    // 否则诊断条会把每一次估算同时报成一次丢失，数字自相矛盾。
    let settings = null;
    try { settings = getSettings(); } catch { settings = null; }
    const canEstimate = !!(settings && settings.useFallback && options.estimate !== false);

    if (canEstimate) {
        const inTok = capture.messages.reduce((sum, m) => sum + estimateTokens(m.text), 0);
        const outTok = estimateTokens(options.outputText || '');
        if (inTok > 0 || outTok > 0) {
            const cost = recordUsage(capture.model, inTok, outTok, 0, true, 1, capture.source);
            CAPTURE_STATS.estimated += 1;
            // v2.11.0：估算兜底也记一条，但 estimated=true —— 对账差异正是靠它解释
            tfPushCallRecord(tfMakeCallRecord(capture, {
                status: 'ok',
                inTok, outTok, cachedTok: 0,
                estimated: true,
                costUsd: cost ? cost.usd : 0,
                responseChars: String(options.outputText || '').length,
                reason,
                meta: options.meta,
            }));
            tfLog('warn', 'capture.estimated', capture.model, {
                layer: capture.url, reason, in: inTok, out: outTok,
                source: capture.source || '（无标记）',
                usd: cost ? Number((cost.usd || 0).toFixed(6)) : 0,
            });
            prunePendingCaptures();
            return;
        }
    }

    CAPTURE_STATS.missed += 1;
    // v2.11.0：失败/中止也要留一条，否则「后台显示 200 次、插件 198 次」永远解释不掉
    tfPushCallRecord(tfMakeCallRecord(capture, {
        status: (options.meta && options.meta.status) || 'error',
        reason,
        meta: options.meta,
    }));
    pushCaptureMiss(capture.url, capture.model, reason);
    tfLog('warn', 'capture.missed', capture.model, { layer: capture.url, reason });
    prunePendingCaptures();
}

/* ---------- 响应解析 ---------- */

function tryParseJson(text) {
    try {
        const json = JSON.parse(text);
        return (json && typeof json === 'object') ? json : null;
    } catch { return null; }
}

/**
 * 拿到「非流式响应体」之后的统一判账，fetch / XHR / 流式回退三处共用一份。
 *
 * 顺序很重要：usage > 错误 > 正文/形状 > 不估。
 * 旧版少了中间两步，于是 200 + {"error":...} 这种中转商标准报错会被当成
 * "成功但没 usage"，然后估算记成一笔真实消费 —— 用户反馈的"报错也算进去了"。
 */
function finishFromBody(capture, json, layer) {
    if (json && typeof json.model === 'string' && json.model) capture.model = json.model;

    const usage = extractUsageFromBody(json);
    if (usage) { finishCapture(capture, { usage }); return; }

    const err = extractErrorTextFromBody(json);
    if (err) { finishCapture(capture, { reason: layer + '里返回了错误: ' + err, estimate: false }); return; }

    const outputText = extractOutputTextFromBody(json);
    // v2.9.9：响应里带 usage 对象（哪怕只有 total_tokens、归不出输入/输出/缓存三项）
    // 说明请求确实完成了 —— 这种不算「未捕获」，交给估算兜底（面板标「含估算」），
    // 保住请求数与按次计价；旧版会把它记成 0/0/0 的「精确」账。
    const hadUsageObject = !!(json && json.usage);
    // 既不是完成响应、又抠不出正文、也没有 usage → 这次请求没产出东西，不能凭空估算
    if (!outputText && !hasCompletionShape(json) && !hadUsageObject) {
        const hint = [json && json.message, json && json.msg, json && json.detail, json && json.code]
            .filter((v) => v != null && v !== '').join(' / ').slice(0, 120);
        finishCapture(capture, {
            reason: layer + '里既没有 usage 也没有正文' + (hint ? '（' + hint + '）' : ''),
            estimate: false,
        });
        return;
    }

    // 有正文：交下去估输出。旧版没传 outputText，输出恒按 0 算
    finishCapture(capture, { outputText, reason: layer + '里没有 usage 字段' });
}

async function trackStreamResponse(response, capture) {
    let text = '';
    let raw = '';        // 原始文本：有的中转声明了 stream 却直接回 JSON
    try {
        const reader = response.clone().body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let usage = null;
        let sawDone = false;
        let sawSse = false;
        let errorText = '';

        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const piece = decoder.decode(value, { stream: true });
            raw += piece;
            buffer += piece;

            const parts = buffer.split(/\r?\n\r?\n/);   // 兼容 CRLF 分隔的 SSE
            buffer = parts.pop();

            for (const chunk of parts) {
                if (sawDone) continue;
                const line = chunk.split(/\r?\n/).find((l) => l.startsWith('data:'));
                if (!line) continue;
                sawSse = true;
                const data = line.slice(5).trim();
                if (!data) continue;
                if (data === STREAM_DONE) { sawDone = true; break; }
                try {
                    const json = JSON.parse(data);
                    // 假流式中转出错时也是 200 + SSE，只是 data 里装的是 error
                    const err = extractErrorTextFromBody(json);
                    if (err) errorText = err;
                    const found = extractUsageFromBody(json);
                    if (found) usage = found;
                    if (json.model) capture.model = json.model;
                    const piece2 = json.choices?.[0]?.delta?.content || json.choices?.[0]?.text || '';
                    if (typeof piece2 === 'string') text += piece2;
                    // v2.11.0：首个真正产出的 token 才是「首字耗时」；SSE 的 role 空帧不算
                    if (!capture.ttftMs && typeof piece2 === 'string' && piece2) {
                        capture.ttftMs = Date.now() - capture.at;
                    }
                    // 工具调用的参数是分片流过来的，正文为空但它就是这次的输出
                    const calls = json.choices?.[0]?.delta?.tool_calls;
                    if (!capture.ttftMs && Array.isArray(calls) && calls.length) {
                        capture.ttftMs = Date.now() - capture.at;
                    }
                    if (Array.isArray(calls)) {
                        for (const c of calls) {
                            const arg = c && c.function && c.function.arguments;
                            if (typeof arg === 'string') text += arg;
                        }
                    }
                } catch { /* 片段 JSON，跳过 */ }
            }
        }

        if (usage) {
            finishCapture(capture, { usage });
            return;
        }
        if (errorText) {
            // 有正文也照样不算：这次请求是失败的，宁可记「未捕获」也不编一笔消费
            finishCapture(capture, {
                reason: '流里返回了错误: ' + errorText + (text ? '（已产出 ' + text.length + ' 字，未计入）' : ''),
                estimate: false,
            });
            return;
        }
        if (text) {
            finishCapture(capture, { outputText: text, reason: '流式结束但没收到 usage chunk' });
            return;
        }
        // 完全没看到 SSE 帧：多半是"声明了 stream，服务器却直接回了 JSON"
        if (!sawSse) {
            const json = tryParseJson(raw);
            if (json) { finishFromBody(capture, json, '响应'); return; }
        }
        if (sawDone) {
            // 正常收到 [DONE]（例如纯工具调用、正文为空）：输入确实发出去了，可以估
            finishCapture(capture, { outputText: '', reason: '流式正常结束但没有正文' });
            return;
        }
        // 没有 usage、没有正文、也没有 [DONE]：这次生成没产出任何东西，不能凭空估算
        finishCapture(capture, { reason: '流式连接中断且没有正文', estimate: false });
    } catch (error) {
        finishCapture(capture, { reason: '流读取失败: ' + (error?.message || error), estimate: false });
    }
}

function trackResponse(response, capture) {
    try {
        // v2.11.0：状态码留成数字 —— 旧版只把它拼进中文 reason，日志层没法筛
        if (response && typeof response.status === 'number') capture.httpStatus = response.status;
        // 非 2xx 不计用量，也不走估算（错误响应里那点文本没有计费意义）
        if (response && response.ok === false) {
            finishCapture(capture, {
                reason: 'HTTP ' + response.status,
                estimate: false,
                meta: { httpStatus: response.status, status: 'error' },
            });
            return;
        }
        const contentType = String(response?.headers?.get?.('content-type') || '').toLowerCase();
        const isStream = contentType.includes('text/event-stream') || capture.stream === true;
        if (isStream && response.body && typeof response.body.getReader === 'function') {
            void trackStreamResponse(response, capture);
            return;
        }
        response.clone().json().then((json) => {
            finishFromBody(capture, json, '响应');
        }).catch(() => {
            // 连 JSON 都不是（HTML 错误页 / 空 body）→ 不知道成功与否，不能估算
            finishCapture(capture, { reason: '响应不是 JSON', estimate: false });
        });
    } catch (error) {
        finishCapture(capture, { reason: '响应解析异常: ' + (error?.message || error), estimate: false });
    }
}

async function readRequestPayload(input, init) {
    const body = init?.body;
    if (typeof body === 'string') {
        try { return JSON.parse(body); } catch { return null; }
    }
    if (body && typeof body === 'object' && typeof body !== 'function') {
        try { return JSON.parse(JSON.stringify(body)); } catch { return null; }
    }
    // Request 对象：clone 一份再读，不消费原请求体
    if (input && typeof input === 'object' && typeof input.clone === 'function') {
        try { return JSON.parse(await input.clone().text()); } catch { return null; }
    }
    return null;
}

function resolveRequestUrl(input) {
    try {
        if (typeof input === 'string') return input;
        if (input && typeof input.url === 'string') return input.url;
        return String(input);
    } catch { return ''; }
}

/* ---------- 层 1：fetch（用属性访问器，宿主重写也逃不掉） ---------- */

/**
 * 透传（不记账）也必须走深度保护。
 *
 * 宿主有时会把 fetch 包成「转调我们这一层」：`const o = fetch; fetch = (...a) => o(...a)`。
 * 这种情况下 state.delegateFetch 绕回我们自己的 patchedFetch ——
 * 旧版直接 `return state.delegateFetch(...args)`，于是在
 *   · 请求不是生成端点（状态查询、其它 API），或
 *   · 精确追踪开关被关掉
 * 时会自己调自己，一路递归到栈溢出，而这个异常发生在别人的 await 里，
 * 面板上只会看到请求全部失败。
 *
 * 深度 >0 时改调最初那个 fetch（bypassFetch），环路就断开了。
 */
function passthroughFetch(state, args) {
    if (state.fetchDepth > 0) return (state.bypassFetch || state.delegateFetch)(...args);
    state.fetchDepth += 1;
    try { return state.delegateFetch(...args); } finally { state.fetchDepth -= 1; }
}

function patchFetchOnWindow(win, state) {
    let current = null;
    try { current = typeof win.fetch === 'function' ? win.fetch : null; } catch { return; }
    // 只以「当前 fetch 是不是我们包的那层」为准，不能拿 fetchAccessor 标志当一劳永逸：
    // 宿主若用 Object.defineProperty 把访问器顶掉，标志还是 true，看门狗就再也装不回来了。
    if (!current || current === state.patchedFetch) return;

    const bound = current.bind(win);
    if (!state.bypassFetch) state.bypassFetch = bound;
    state.delegateFetch = bound;
    state.patchedFetch = createPatchedFetch(win, state);
    state.fetchAccessor = false;

    if (!installFetchAccessor(win, state)) {
        try { win.fetch = state.patchedFetch; } catch { /* 宿主冻结了，放弃这一层 */ }
    }
}

function createPatchedFetch(win, state) {
    return async function patchedFetch(...args) {
        // 深度保护走 bypassFetch（最初那个），不能走 delegateFetch：
        // 宿主若写 `const o = fetch; fetch = (...a) => o(...a)`，delegateFetch
        // 就是那个包装，两者会互相调用到栈溢出。
        if (state.fetchDepth > 0) return (state.bypassFetch || state.delegateFetch)(...args);

        const input = args[0];
        const init = args[1];
        const url = resolveRequestUrl(input);
        // 开关关掉时直接透传：补丁还挂在 fetch 上，但不解析 payload、不建记录。
        if (!captureEnabled() || !isCaptureTarget(url)) return passthroughFetch(state, args);

        const payload = await readRequestPayload(input, init);
        const capture = acquireCapture(payload, url, win, false);

        // 守卫只覆盖「同步派发」这一段。旧版让它跨越整个 await，
        // 于是模型思考期间（10-60 秒）由别的脚本发出的第二个请求会走 bypass 分支，
        // 既不记 seen 也不记 missed —— 直接漏记。
        state.fetchDepth += 1;
        let pending;
        try {
            // 只调用一次。旧版在这里的 catch 之后还会再调一次 originalFetch，
            // 网络失败或用户点「停止」产生 AbortError 时会把同一个请求重发一遍。
            pending = state.delegateFetch(...args);
        } finally {
            state.fetchDepth -= 1;
        }
        let response;
        try {
            response = await pending;
        } catch (error) {
            // v2.11.0：用户点「停止」是高频操作，不能和真失败混成一个状态
            const aborted = !!(error && (error.name === 'AbortError' || error.code === 20));
            finishCapture(capture, {
                reason: aborted ? '已中止（用户停止或切换）' : ('请求失败: ' + (error?.message || error)),
                estimate: false,
                meta: { status: aborted ? 'aborted' : 'error' },
            });
            throw error;
        }

        trackResponse(response, capture);
        return response;
    };
}

function installFetchAccessor(win, state) {
    try {
        const descriptor = Object.getOwnPropertyDescriptor(win, 'fetch');
        if (descriptor && descriptor.configurable === false) return false;

        Object.defineProperty(win, 'fetch', {
            configurable: true,
            enumerable: descriptor?.enumerable ?? true,
            get() { return state.patchedFetch; },
            set(nextFetch) {
                if (typeof nextFetch !== 'function' || nextFetch === state.patchedFetch) return;
                state.bypassFetch ??= state.delegateFetch;
                state.delegateFetch = nextFetch.bind(win);
                tfLog('info', 'capture.fetchOverride', '宿主重写了 fetch，捕获层保持在最外层', { href: tfWindowHref(win) });
            },
        });
        state.fetchAccessor = true;
        return true;
    } catch {
        state.fetchAccessor = false;
        return false;
    }
}

/* ---------- 层 2：XMLHttpRequest（覆盖 axios / jQuery.ajax） ---------- */

function patchXhrOnWindow(win, state) {
    let current = null;
    try { current = typeof win.XMLHttpRequest === 'function' ? win.XMLHttpRequest : null; } catch { return; }
    if (!current || current === state.patchedXHR) return;

    const PatchedXhr = function SillyTokenXhr() {
        const xhr = new current();
        const rawOpen = xhr.open;
        const rawSend = xhr.send;
        let requestUrl = '';

        xhr.open = function patchedOpen(method, url, ...rest) {
            requestUrl = resolveRequestUrl(url);
            return rawOpen.call(xhr, method, url, ...rest);
        };
        xhr.send = function patchedSend(body) {
            if (captureEnabled() && isCaptureTarget(requestUrl)) {
                let payload = null;
                try { payload = typeof body === 'string' ? JSON.parse(body) : null; } catch { payload = null; }
                const capture = acquireCapture(payload, requestUrl, win, false, 'xhr');
                xhr.addEventListener('loadend', () => {
                    try {
                    capture.httpStatus = xhr.status;
                    if (xhr.status >= 200 && xhr.status < 400) {
                        const json = tryParseJson(xhr.responseText || '');
                        if (!json) {
                            // 不是 JSON（HTML 错误页 / 空 body）→ 不知道成功与否，不能估算
                            finishCapture(capture, { reason: 'XHR 响应不是 JSON', estimate: false });
                            return;
                        }
                        finishFromBody(capture, json, 'XHR 响应');
                    } else {
                        finishCapture(capture, {
                            reason: 'XHR 失败：HTTP ' + xhr.status,
                            estimate: false,
                            meta: { httpStatus: xhr.status, status: 'error' },
                        });
                    }
                    } catch (e) {
                        // v2.9.7（审查 P3）：responseType='json' 时读 responseText 会抛异常，
                        // 旧版监听器无 try —— 这笔请求既不计账也不计「未捕获」，静默蒸发
                        finishCapture(capture, { reason: 'XHR 响应读取异常: ' + (e?.message || e), estimate: false });
                    }
                }, { once: true });
            }
            return rawSend.call(xhr, body ?? null);
        };
        return xhr;
    };

    try { PatchedXhr.prototype = current.prototype; } catch { /* 原型可能被冻结 */ }
    for (const key of Object.getOwnPropertyNames(current)) {
        if (key === 'length' || key === 'name' || key === 'prototype') continue;
        try { PatchedXhr[key] = current[key]; } catch { /* ignore */ }
    }

    try {
        win.XMLHttpRequest = PatchedXhr;
        state.patchedXHR = PatchedXhr;
    } catch { /* 宿主冻结了，放弃这一层 */ }
}

/* ---------- 层 3：TavernHelper.generateRaw 宿主函数 ---------- */

function generateRawArgsToPayload(args) {
    const options = args && args[0] && typeof args[0] === 'object' ? args[0] : {};
    const messages = [
        ...promptLikeToSnapshots(options.prompt),
        ...promptLikeToSnapshots(options.ordered_prompts),
        ...promptLikeToSnapshots(options.user_input),
    ];
    const customApi = options.custom_api && typeof options.custom_api === 'object' ? options.custom_api : null;
    const model = (customApi && typeof customApi.model === 'string' && customApi.model)
        || (typeof options.model === 'string' ? options.model : '');
    return { messages, model, stream: !!options.should_stream };
}

function wrapHostStreamResult(capture, stream, settle) {
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') return stream;
    return (async function* wrappedHostStream() {
        let text = '';
        try {
            for await (const value of stream) {
                if (typeof value === 'string') text += value;
                yield value;
            }
        } catch (error) {
            finishCapture(capture, { reason: '宿主流失败: ' + (error?.message || error), estimate: false });
            throw error;
        }
        settle(text);
    })();
}

function patchHostFunctionsOnWindow(win, state) {
    let helper = null;
    try { helper = win.TavernHelper || null; } catch { return; }
    if (!helper || typeof helper.generateRaw !== 'function') return;

    let entry = state.hostPatches.find((p) => p.key === 'generateRaw') || null;
    if (entry && helper.generateRaw === entry.patched) return;
    if (entry) {
        // 宿主每次换掉函数我们都得重新包一层，但如果对方是在包我们的补丁，
        // 这样会一层层叠加（两个窗口可达同一对象时 500ms 看门狗会让它无限增长）。
        // 给它一个上限，超过就不再叠。
        entry.wraps = (entry.wraps || 0) + 1;
        if (entry.wraps > 3) {
            tfLog('warn', 'capture.hostWrapLimit', '宿主反复改写 generateRaw，已达包装上限，停止叠加', { wraps: entry.wraps });
            return;
        }
        if (helper.generateRaw !== entry.original) entry.original = helper.generateRaw;
    }

    const original = entry ? entry.original : helper.generateRaw;
    const patched = function patchedGenerateRaw(...args) {
        if (!captureEnabled()) return original.apply(this, args);
        const payload = generateRawArgsToPayload(args);
        const capture = acquireCapture(payload, 'TavernHelper.generateRaw', win, true, 'host');

        let result;
        try {
            result = original.apply(this, args);
        } catch (error) {
            finishCapture(capture, { reason: '宿主函数抛错: ' + (error?.message || error), estimate: false });
            throw error;
        }

        // 内层 fetch/XHR 已经把这条认领走并写好 usage 时，这里什么都不做
        const settle = (value) => {
            if (capture.claimed || capture.done) return;
            // 有的宿主把错误当正常返回值（字符串 / {error}）给回来，
            // 那不是一次生成，别把它估成一笔消费
            if (isHostErrorPayload(value)) {
                const err = typeof value === 'string' ? value.slice(0, 120) : extractErrorTextFromBody(value);
                finishCapture(capture, { reason: '宿主函数返回了错误内容: ' + err, estimate: false });
                return;
            }
            finishCapture(capture, {
                outputText: typeof value === 'string' ? value : '',
                reason: '宿主函数调用未经过可见的网络层',
            });
        };

        if (result && typeof result.then === 'function') {
            result.then(
                (value) => settle(value),
                (error) => finishCapture(capture, { reason: '宿主函数失败: ' + (error?.message || error), estimate: false }),
            );
            return result;
        }
        if (result && typeof result.next === 'function') {
            return wrapHostStreamResult(capture, result, settle);
        }
        if (typeof result === 'function') {
            const factory = result;
            return function wrappedHostStreamFactory(...innerArgs) {
                return wrapHostStreamResult(capture, factory.apply(this, innerArgs), settle);
            };
        }
        settle(result);
        return result;
    };

    try {
        helper.generateRaw = patched;
        if (entry) entry.patched = patched;
        else state.hostPatches.push({ key: 'generateRaw', original, patched });
    } catch { /* 宿主可能冻结了 TavernHelper，放弃这一层 */ }
}

/* ---------- 安装 + 看门狗 ---------- */

let captureWatchdog = null;
let tfLastWindowCount = -1;

function installCaptureLayer() {
    const run = () => {
        let windows = [];
        try { windows = collectCaptureWindows(); } catch { windows = []; }
        CAPTURE_STATS.windows = windows.length;
        for (const win of windows) {
            const state = getCapturePatchState(win);
            if (!state) continue;
            try { patchFetchOnWindow(win, state); } catch { /* ignore */ }
            try { patchXhrOnWindow(win, state); } catch { /* ignore */ }
            try { patchHostFunctionsOnWindow(win, state); } catch { /* ignore */ }
        }
    };

    run();
    if (!captureWatchdog && typeof setInterval === 'function') {
        // 宿主会重写 fetch、iframe 会重建、预设切换会换掉函数 —— 周期补装
        captureWatchdog = setInterval(run, CAPTURE_WATCHDOG_MS);
    }
    if (tfLastWindowCount !== CAPTURE_STATS.windows) {
        tfLastWindowCount = CAPTURE_STATS.windows;
        // 只记窗口数：完整诊断快照由面板的「复制诊断」按钮提供，
        // 把整个对象塞进日志行会把那一行撑成一堵 JSON 墙。
        tfLog('info', 'capture.install', '捕获层就绪 · 窗口 ' + CAPTURE_STATS.windows + ' 个');
    }
}

// 兼容旧调用名
const installFetchInterceptor = installCaptureLayer;

function stopCaptureWatchdog() {
    if (!captureWatchdog) return;
    try { clearInterval(captureWatchdog); } catch { /* ignore */ }
    captureWatchdog = null;
}

/* ============================================================
 *  UI：设置面板
 * ============================================================ */

function makeInput(id, type, initial, oninput) {
    const inp = document.createElement('input');
    inp.id = id;
    inp.type = type;
    inp.value = initial;
    inp.className = 'text_pole';
    inp.addEventListener('input', oninput);
    return inp;
}

// v2.1.0：删除了 280 行死代码 addExtensionSettings()。它从未被调用，
// 却和在用的 addExtensionSettingsInto() 创建相同的元素 id（tf_currency /
// tf_rate 等），一旦被调用 getElementById 就会取到错误的那个元素。

/* ============================================================
 *  UI：统计 Dashboard
 * ============================================================ */

// v2.11.1：自动刷新触发的重绘时间戳（键盘用户正在面板里操作时跳过这一帧）
let tfAutoRefreshAt = 0;

function updateDashboard() {
    // 焦点在面板内 + 这一帧来自自动刷新 → 跳过重绘，避免把焦点踢回 body
    try {
        if (Date.now() - tfAutoRefreshAt < 2000) {
            const panelEl = document.getElementById('token_flow_panel');
            const active = document.activeElement;
            if (panelEl && active && active !== document.body && panelEl.contains(active)) return;
        }
    } catch { /* ignore */ }
    applyTheme();
    // v2.10.0：面板可能从多个入口打开（悬浮球/设置按钮/快捷键/跨设备同步），
    // 每次都把缩放档位同步到 UI —— 只是写一个 CSS 变量 + 一个标签，开销可以忽略。
    tfApplyPanelZoom();
    // 优先渲染到悬浮球弹层（主统计页），回退到设置面板内嵌容器
    const el = document.getElementById('token_flow_panel_body') || document.getElementById('token_flow_dashboard');
    if (!el) return;
    const s = getSettings();
    if (!s.enabled) {
        el.innerHTML = '<div class="tf-dash-muted">' + safeT('统计已关闭') + '</div>';
        return;
    }

    const statCard = (label, value, sub) => {
        const card = document.createElement('div');
        card.className = 'tf-stat-card';
        const lab = document.createElement('div');
        lab.className = 'tf-stat-label';
        lab.textContent = label;
        const val = document.createElement('div');
        val.className = 'tf-stat-value';
        val.textContent = value;
        card.appendChild(lab);
        card.appendChild(val);
        if (sub) {
            const s2 = document.createElement('div');
            s2.className = 'tf-stat-sub';
            s2.textContent = sub;
            card.appendChild(s2);
        }
        return card;
    };

    const total = s.stats;
    const session = s.session;
    const totalTokens = (total.totalTokens || 0);
    const totalCost = (total.totalCost || 0);
    const totalReq = (total.totalRequests || 0);
    const sessTokens = (session.totalTokens || 0);
    const sessCost = (session.totalCost || 0);
    const sessReq = (session.totalRequests || 0);

    const grid = document.createElement('div');
    grid.className = 'tf-grid';

    grid.appendChild(statCard(safeT('累计费用'), fmtMoney(s, totalCost), s.displayCurrency));
    grid.appendChild(statCard(safeT('累计 Token'), fmtTokens(totalTokens), totalReq + ' ' + safeT('次请求')));
    grid.appendChild(statCard(safeT('会话费用'), fmtMoney(s, sessCost), s.displayCurrency));
    grid.appendChild(statCard(safeT('会话 Token'), fmtTokens(sessTokens), sessReq + ' ' + safeT('次请求')));
    // ============ v1.5.0：RPM & 请求速率 ============
    const rpmNow = getRPM(s);
    const rpmPeak = TF_RPM.peak || 0;
    const rpmSessAvg = s.sessionStartedAt ? (sessReq * 60000) / Math.max(1000, Date.now() - s.sessionStartedAt) : 0;
    const rpmSessAvgDisp = rpmSessAvg >= 1 ? Math.round(rpmSessAvg) : (rpmSessAvg > 0 ? rpmSessAvg.toFixed(1) : '0');
    grid.appendChild(statCard(safeT('实时 RPM'), rpmNow, safeT('峰值') + ' ' + rpmPeak));
    grid.appendChild(statCard(safeT('会话速率'), rpmSessAvgDisp + (rpmSessAvg>=1?'':'') + ' /min', safeT('峰值') + ' ' + rpmPeak + ' rpm'));

    // ============ 写作画像：字数 + 消息条数（实时统计当前聊天） ============
    const chatArr = (() => { try { return getContext()?.chat || globalThis.chat || []; } catch { return []; } })();
    let uChars = 0, cChars = 0, uMsgs = 0, cMsgs = 0;
    const _strip = (t) => String(t || '').replace(/<thinking>[\s\S]*?<\/thinking>/gi, ' ');
    if (Array.isArray(chatArr)) {
        for (const msg of chatArr) {
            if (!msg || typeof msg !== 'object') continue;
            const isU = msg.is_user ? true : (msg.role === 'user');
            const body = _strip(msg.mes || msg.content || '');
            if (isU) { uChars += body.length; uMsgs++; }
            else { cChars += body.length; cMsgs++; }
        }
    }
    const allChars = uChars + cChars;
    const allMsgs = uMsgs + cMsgs;
    const classicBooks = [
        { name: '《红楼梦》', chars: 730000 },
        { name: '《三体》三部曲', chars: 900000 },
        { name: '《三国演义》', chars: 640000 },
        { name: '《活着》', chars: 120000 },
        { name: '《百年孤独》', chars: 300000 },
        { name: '《战争与和平》', chars: 1200000 },
    ];
    const theBook = tfPickStoryBook(classicBooks);   // 固定一本书，别每次重绘都换
    const bookQty = allChars > 0 ? (allChars / theBook.chars).toFixed(allChars / theBook.chars < 10 ? 2 : 1) : '0';

    const writingBlock = document.createElement('div');
    writingBlock.className = 'tf-writing';
    const wTitle = document.createElement('div');
    wTitle.className = 'tf-writing-title';
    wTitle.textContent = '✍ ' + safeT('写作画像');
    const wGrid = document.createElement('div');
    wGrid.className = 'tf-writing-grid';
    const cell = (label, val, hint) => {
        const d = document.createElement('div');
        d.className = 'tf-writing-cell';
        const v = document.createElement('div');
        v.className = 'tf-writing-val';
        v.textContent = val;
        const l = document.createElement('div');
        l.className = 'tf-writing-label';
        l.textContent = label;
        d.appendChild(v); d.appendChild(l);
        if (hint) { const t = document.createElement('div'); t.className = 'tf-writing-hint'; t.textContent = hint; d.appendChild(t); }
        return d;
    };
    wGrid.appendChild(cell(safeT('总字数'), allChars.toLocaleString(), safeT('约') + ' ' + allMsgs + ' ' + safeT('条消息')));
    wGrid.appendChild(cell(safeT('User 字数'), uChars.toLocaleString(), safeT('共') + ' ' + uMsgs + ' ' + safeT('条')));
    wGrid.appendChild(cell(safeT('角色字数'), cChars.toLocaleString(), safeT('共') + ' ' + cMsgs + ' ' + safeT('条')));
    wGrid.appendChild(cell(safeT('总消息'), allMsgs.toLocaleString(), safeT('User') + ' ' + uMsgs + ' · ' + safeT('角色') + ' ' + cMsgs));
    writingBlock.appendChild(wTitle);
    writingBlock.appendChild(wGrid);
    const wTip = document.createElement('div');
    wTip.className = 'tf-writing-tip';
    wTip.textContent = `🎯 ${allChars.toLocaleString()} ${safeT('字约相当于')} 【${theBook.name}】 ${bookQty} ${safeT('本')}`;
    writingBlock.appendChild(wTip);
    grid.appendChild(writingBlock);

    // v2.2.0：旧的 14 天趋势图（按数组下标画、缺日会错位）
    // 由 renderStatsPanel 取代：连续日期轴 + 点选某天看明细 + 范围切换
    renderStatsPanel(grid, s);

    // ============ v1.1.0：预算 + 上下文监控 ============
    const monoBlock = document.createElement('div');
    monoBlock.className = 'tf-mono';
    const monoGrid = document.createElement('div');
    monoGrid.className = 'tf-writing-grid';

    // 今日预算进度
    const dailyCostNow = tfTodayStats(s).cost || 0;
    const dailyLimit = (s.budget && s.budget.dailyLimit) || 0;
    const dPct = dailyLimit > 0 ? Math.min(100, (dailyCostNow / dailyLimit) * 100) : 0;
    const dCell = document.createElement('div');
    dCell.className = 'tf-writing-cell';
    dCell.innerHTML = `<div class="tf-writing-val">${fmtMoney(s, dailyCostNow)}</div><div class="tf-writing-label">${safeT('今日费用')}</div>`;
    if (dailyLimit > 0) {
        const dbar = document.createElement('div');
        dbar.className = 'tf-budget-bar';
        const dfill = document.createElement('div');
        dfill.className = 'tf-budget-fill' + (dPct >= 100 ? ' over' : dPct >= 80 ? ' warn' : '');
        dfill.style.width = dPct + '%';
        dbar.appendChild(dfill);
        dCell.appendChild(dbar);
        const dmeta = document.createElement('div');
        dmeta.className = 'tf-writing-hint';
        dmeta.textContent = `${safeT('日预算')} ${fmtMoney(s, dailyLimit)} · ${Math.round(dPct)}%`;
        dCell.appendChild(dmeta);
    }
    monoGrid.appendChild(dCell);

    // 上下文占用
    const ctx = contextUsagePercent();
    const cCell = document.createElement('div');
    cCell.className = 'tf-writing-cell';
    cCell.innerHTML = `<div class="tf-writing-val">${Math.round(ctx.pct)}%</div><div class="tf-writing-label">${safeT('上下文占用')}</div>`;
    const cbar = document.createElement('div');
    cbar.className = 'tf-budget-bar';
    const cfill = document.createElement('div');
    cfill.className = 'tf-budget-fill' + (ctx.pct >= 90 ? ' over' : ctx.pct >= 70 ? ' warn' : '');
    cfill.style.width = ctx.pct + '%';
    cbar.appendChild(cfill);
    cCell.appendChild(cbar);
    const cmeta = document.createElement('div');
    cmeta.className = 'tf-writing-hint';
    cmeta.textContent = `${fmtTokens(ctx.used)} / ${fmtTokens(ctx.limit)}`;
    cCell.appendChild(cmeta);
    monoGrid.appendChild(cCell);

    monoBlock.appendChild(monoGrid);
    grid.appendChild(monoBlock);
    // ============ v1.5.0：RPM 实时速率面板（可视化） ============
    const rpmBlock = document.createElement('div');
    rpmBlock.className = 'tf-rpm-panel';
    const rpmH = document.createElement('div');
    rpmH.className = 'tf-writing-title';
    rpmH.textContent = '⚡ ' + safeT('请求速率 (RPM)');
    rpmBlock.appendChild(rpmH);
    const rpmInner = document.createElement('div');
    rpmInner.className = 'tf-rpm-inner';
    // 大号实时数字 + 指示灯
    const rpmBig = document.createElement('div');
    rpmBig.className = 'tf-rpm-big';
    const dot = document.createElement('span');
    dot.className = 'tf-rpm-dot' + (rpmNow > 0 ? ' live' : '');
    const num = document.createElement('span');
    num.className = 'tf-rpm-num';
    num.textContent = rpmNow + (safeT('次/min'));
    const bigLab = document.createElement('span');
    bigLab.className = 'tf-rpm-biglab';
    bigLab.textContent = safeT('实时');
    rpmBig.appendChild(dot); rpmBig.appendChild(bigLab);
    rpmBig.appendChild(num);
    rpmInner.appendChild(rpmBig);
    // 峰值 + 会话均值
    const rpmMeta = document.createElement('div');
    rpmMeta.className = 'tf-rpm-meta';
    const mkMeta = (lab, val) => {
        const d = document.createElement('div');
        d.className = 'tf-writing-cell';
        const v = document.createElement('div');
        v.className = 'tf-writing-val';
        v.textContent = val;
        const l = document.createElement('div');
        l.className = 'tf-writing-label';
        l.textContent = lab;
        d.appendChild(v); d.appendChild(l);
        return d;
    };
    rpmMeta.appendChild(mkMeta(safeT('峰值'), rpmPeak));
    rpmMeta.appendChild(mkMeta(safeT('会话平均'), rpmSessAvgDisp));
    rpmMeta.appendChild(mkMeta(safeT('累计请求'), (s.stats.totalRequests||0).toLocaleString()));
    rpmInner.appendChild(rpmMeta);
    // 迷你速率条：按峰值归一化展示当前负载
    const barWrap = document.createElement('div');
    barWrap.className = 'tf-rpm-bar';
    const barFill = document.createElement('div');
    barFill.className = 'tf-rpm-bar-fill';
    const pct = rpmPeak > 0 ? Math.min(100, (rpmNow / rpmPeak) * 100) : 0;
    barFill.style.width = (rpmNow > 0 ? Math.max(8, pct) : 0) + '%';
    barWrap.appendChild(barFill);
    rpmInner.appendChild(barWrap);
    const rpmTip = document.createElement('div');
    rpmTip.className = 'tf-rpm-tip';
    rpmTip.textContent = safeT('基于 60 秒滑动窗口的实时请求速率');
    rpmInner.appendChild(rpmTip);
    rpmBlock.appendChild(rpmInner);
    grid.appendChild(rpmBlock);

    // v2.2.0：模型明细已并入 renderStatsPanel（带范围切换、缓存命中率、计价来源徽标）
    // ============ v2.0.0：抓取诊断（无 DevTools 的设备也能自查） ============
    const diag = document.createElement('div');
    diag.className = 'tf-capture-diag';
    const diagTxt = document.createElement('span');
    diagTxt.textContent = '🛰 ' + safeT('已捕获') + ' ' + CAPTURE_STATS.recorded
        + ' · ' + safeT('估算') + ' ' + CAPTURE_STATS.estimated
        + ' · ' + safeT('未捕获') + ' ' + CAPTURE_STATS.missed
        + ' · ' + safeT('窗口') + ' ' + CAPTURE_STATS.windows;
    const diagBtn = document.createElement('button');
    diagBtn.type = 'button';
    diagBtn.className = 'menu_button tf-diag-btn';
    diagBtn.textContent = safeT('复制诊断');
    diagBtn.addEventListener('click', () => {
        const txt = [
            'SillyToken 抓取诊断 · v' + TF_VERSION,
            '窗口 ' + CAPTURE_STATS.windows + ' 个；识别到生成请求 ' + CAPTURE_STATS.seen + ' 次',
            '精确记账 ' + CAPTURE_STATS.recorded + ' 次；估算兜底 ' + CAPTURE_STATS.estimated + ' 次；未捕获 ' + CAPTURE_STATS.missed + ' 次',
            '--- 最近未捕获 ---',
            ...(CAPTURE_STATS.lastMissed.length
                ? CAPTURE_STATS.lastMissed.map(m => m.at + ' | ' + m.model + ' | ' + m.url + ' | ' + m.reason)
                : ['（无）']),
        ].join('\n');
        tfCopy(txt, safeT('已复制'));
    });
    diag.appendChild(diagTxt);
    diag.appendChild(diagBtn);
    grid.appendChild(diag);
    renderPriceWarnings(grid, s);

    const started = document.createElement('div');
    started.className = 'tf-session-start';
    const d = new Date(s.sessionStartedAt || Date.now());
    started.textContent = safeT('会话开始于') + ' ' + d.toLocaleString();
    grid.appendChild(started);

    // v2.9.0：重绘前把滚动位置记下来，重绘后原样放回。
    // 旧版损失的两种典型场景：点柱子看明细（内容变高）时可视区漂移、
    // 改设置触发重算时看的地方跳走。面板自身位置由定位冻结保证不移动。
    const scrollSaved = (el.scrollTop || 0);
    el.innerHTML = '';

    // v2.9.0：统计 / 管理 双页签；v2.11.0 增加「记录」（调用日志 + 运行日志）。
    // 管理页是价格与渠道的唯一编辑入口；记录页只读，两者不要混。
    const tabBar = document.createElement('div');
    tabBar.className = 'tf-tabs';
    for (const tab of [['stats', '统计'], ['log', '记录'], ['manage', '管理']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'tf-tab-btn' + (tfManageTab === tab[0] ? ' active' : '');
        b.setAttribute('aria-pressed', String(tfManageTab === tab[0]));
        b.textContent = safeT(tab[1]);
        b.addEventListener('click', () => { if (tfManageTab !== tab[0]) { tfManageTab = tab[0]; safeUpdateUI(); } });
        tabBar.appendChild(b);
    }
    el.appendChild(tabBar);

    if (tfManageTab === 'log') {
        try {
            renderLogPage(el, s);
        } catch (error) {
            tfLog('error', 'ui.render', '记录页渲染失败: ' + (error?.message || error) + '，本帧回退到统计页');
            tfManageTab = 'stats';
            el.appendChild(grid);
        }
    } else if (tfManageTab === 'manage') {
        try {
            renderManagePage(el, s);
        } catch (error) {
            // 管理页一旦抛异常不能留白屏：回退显示统计页，细节进运行日志
            tfLog('error', 'ui.render', '管理页渲染失败: ' + (error?.message || error) + '，本帧回退到统计页');
            tfManageTab = 'stats';
            el.appendChild(grid);
        }
    } else {
        el.appendChild(grid);

        // 渲染后自检：真机上出现过「概览 6 张卡占着位置、却整块没画出来」，
        // 而用户设备上没有 DevTools —— 面板变空只能靠猜。这里把现场写进运行日志
        // （面板底部就能看到、也能复制出来），下次一出问题就有证据可查。
        if (s.enabled && el && typeof el.querySelectorAll === 'function') {
            let cardCount = -1;
            try { cardCount = el.querySelectorAll('.tf-stat-card').length; } catch { cardCount = -1; }
            if (cardCount >= 0 && cardCount < 6) {
                let theme = 'none';
                try {
                    const panelEl = document.getElementById('token_flow_panel');
                    theme = (panelEl && panelEl.getAttribute && panelEl.getAttribute('data-tf-theme')) || 'none';
                } catch { theme = 'none'; }
                tfLog('error', 'ui.blank', '概览卡片没渲染完整（' + cardCount + '/6）—— 面板可能看起来是空的', {
                    container: el.id || '(no id)',
                    children: el.childElementCount,
                    viewport: (window.innerWidth || 0) + 'x' + (window.innerHeight || 0),
                    theme,
                });
            }
        }

        // ============ v1.3.0：Gemini 风格用量限额面板 ============
        renderGeminiQuota(el, s);

        // ============ v2.1.0：运行日志 ============
        renderLogPanel(el, s);
    }
    if (scrollSaved > 0) { try { el.scrollTop = scrollSaved; } catch { /* ignore */ } }
}

/* ============================================================
 *  v1.3.0 · Gemini「用量限额」一比一还原
 * ============================================================ */
// 计算当日周期内的用量（按当前 metric）
function quotaMetricUsage(s) {
    const metric = (s.geminiQuota && s.geminiQuota.metric) || 'tokens';
    // 隔夜后 dailyStats 里还是昨天的数，不能当「今天」用
    const d = tfTodayStats(s);
    if (metric === 'cost') return d.cost || 0;
    if (metric === 'requests') return d.req || 0;
    return d.tokens || 0;
}

function quotaWeeklyUsage(s) {
    const cfg = s.geminiQuota || {};
    const metric = cfg.metric || 'tokens';
    const weekStart = weeklyResetMillis(s);
    let sum = 0;
    const todayKey = _todayStr();
    if (Array.isArray(s.history)) {
        for (const h of s.history) {
            if (!h || !h.date || h.date === todayKey) continue;  // 今天用 dailyStats 计
            const t = new Date(h.date + 'T00:00:00').getTime();
            if (t >= weekStart) {
                // v2.9.9：归一后再加 —— 手改 settings 里的字符串成本不会把 sum 拼成字符串
                if (metric === 'cost') sum += tfNum(h.cost);
                else if (metric === 'requests') sum += tfNum(h.req);
                else sum += tfNum(h.tokens);
            }
        }
    }
    const d = tfTodayStats(s);   // 隔夜后 dailyStats 里还是昨天的数，不能当「今天」用
    sum += (metric === 'cost') ? tfNum(d.cost)
        : (metric === 'requests') ? tfNum(d.req) : tfNum(d.tokens);
    return sum;
}

// 计算本周起始时间戳。v2.9.9：窗口按「天」对齐到 weeklyResetDay 的 00:00。
// 归档只有天粒度，旧版拿 12:19 这种时刻当窗口起点，会让重置日当天的用量
// 要么整块丢掉（今天不是重置日）要么整块算进（今天是重置日）——半天边界必错。
// 按天对齐后窗口与存储粒度一致：重置日那天的整天都属于本窗口。
function weeklyResetMillis(s) {
    const cfg = s.geminiQuota || {};
    const day = (cfg.weeklyResetDay == null) ? 4 : (cfg.weeklyResetDay % 7);
    const now = new Date();
    const m = new Date(now);
    m.setHours(0, 0, 0, 0);
    // 本周已过天数（今天就是重置日时为 0）
    const diff = (now.getDay() - day + 7) % 7;
    m.setDate(m.getDate() - diff);
    return m.getTime();
}
// v2.9.9：日/周窗口都按天对齐，界面不再显示不参与计算的时刻
// （dailyResetTime / weeklyResetTime 已无编辑入口，也不再影响任何计算，仅作兼容字段保留）
function fmtClock(s, mode) {
    if (mode === 'daily') return '00:00';
    const cfg = s.geminiQuota || {};
    return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][(cfg.weeklyResetDay == null ? 4 : cfg.weeklyResetDay % 7)];
}

// 渲染环形进度 SVG
function quotaRingHTML(pct, used, limit, label, mode, s) {
    const R = 34, C = 2 * Math.PI * R;
    const safe = Math.max(0, Math.min(100, pct));
    const off = C - (safe / 100) * C;
    const tone = safe >= 100 ? 'over' : safe >= 80 ? 'warn' : '';
    const usedStr = limit > 0 ? `${fmtCompact(s, used)} / ${fmtCompact(s, limit)}` : `${fmtCompact(s, used)}`;
    return `
        <div class="tf-quota-ring">
            <div class="tf-ring">
                <svg viewBox="0 0 78 78">
                    <circle class="tf-ring-bg" cx="39" cy="39" r="${R}"/>
                    <circle class="tf-ring-fg ${tone}" cx="39" cy="39" r="${R}"
                        stroke-dasharray="${C.toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}"/>
                </svg>
                <div class="tf-ring-center">
                    <div class="tf-ring-pct">${Math.round(safe)}%</div>
                    <div class="tf-ring-used">${safeT('已用')}</div>
                </div>
            </div>
            <div class="tf-ring-meta">
                <div class="tf-ring-label">${tfEscapeHtml(label)}${tone ? ' · <span class="tf-ring-state">' + (tone === 'over' ? safeT('已超额') : safeT('接近上限')) + '</span>' : ''}</div>
                <div class="tf-ring-desc">${tfEscapeHtml(usedStr)}</div>
                <div class="tf-ring-reset">🔄 ${safeT('重置')} · ${tfEscapeHtml(fmtClock(s, mode))}</div>
            </div>
        </div>`;
}
// 格式化用量：cost -> 金额，tokens -> 万，requests -> 次
function fmtCompact(s, v) {
    const metric = (s.geminiQuota && s.geminiQuota.metric) || 'tokens';
    if (metric === 'cost') return fmtMoney(s, v);
    if (metric === 'requests') return fmtTokens(v) + ' ' + safeT('次');
    return fmtTokens(v);
}

// 主渲染函数：Gemini 风格用量限额面板
function renderGeminiQuota(el, s) {
    const cfg = s.geminiQuota || {};
    if (cfg.enabled === false) return;
    try {
        const wrap = document.createElement('div');
        wrap.className = 'tf-writing';
        // 头部
        const head = document.createElement('div');
        head.className = 'tf-quota-head';
        const title = document.createElement('div');
        title.className = 'tf-quota-title';
        title.innerHTML = `<span class="tf-quota-icon">🧪</span>${safeT('用量限额')}`;
        const sub = document.createElement('div');
        sub.className = 'tf-quota-sub';
        sub.textContent = safeT('用量限额副标题');
        head.appendChild(title);
        head.appendChild(sub);
        wrap.appendChild(head);

        // 两个环形：今日用量 / 每周限额
        const rings = document.createElement('div');
        rings.className = 'tf-quota-ring-wrap';

        const dailyLimit = cfg.dailyLimit || 0;
        const dailyUsed = quotaMetricUsage(s);
        const dPct = dailyLimit > 0 ? (dailyUsed / dailyLimit) * 100 : 0;
        rings.innerHTML = quotaRingHTML(dPct, dailyUsed, dailyLimit, safeT('当前用量'), 'daily', s);

        const weeklyLimit = cfg.weeklyLimit || 0;
        const weeklyUsed = quotaWeeklyUsage(s);
        const wPct = weeklyLimit > 0 ? (weeklyUsed / weeklyLimit) * 100 : 0;
        rings.insertAdjacentHTML('beforeend', quotaRingHTML(wPct, weeklyUsed, weeklyLimit, safeT('每周限额'), 'weekly', s));
        wrap.appendChild(rings);

        // 升级卡片
        const up = document.createElement('div');
        up.className = 'tf-quota-upgrade';
        const info = document.createElement('div');
        info.className = 'tf-quota-upgrade-info';
        const emoji = document.createElement('div');
        emoji.className = 'tf-quota-upgrade-emoji';
        emoji.textContent = '⚡';
        const text = document.createElement('div');
        text.className = 'tf-quota-upgrade-text';
        const tb = document.createElement('b');
        tb.textContent = safeT('升级用量限额标题').replace('{n}', cfg.upgradeMultiplier || 2);
        const ts = document.createElement('span');
        ts.textContent = safeT('升级用量限额副标题');
        text.appendChild(tb);
        text.appendChild(ts);
        info.appendChild(emoji);
        info.appendChild(text);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tf-quota-upgrade-btn';
        btn.textContent = safeT('升级');
        btn.addEventListener('click', () => {
            console.log(`[SillyToken] quota upgrade: ${cfg.upgradeLabel} ${cfg.upgradePrice}`);
        });
        up.appendChild(info);
        up.appendChild(btn);
        wrap.appendChild(up);

        el.appendChild(wrap);
    } catch (e) {
        console.warn('[SillyToken] renderGeminiQuota:', e);
    }
}
// 主题 id → 展示名（i18n）
function themeNameOf(id) {
    const map = {
        'cyber-royal': '赛博帝京',
        'ink-zen': '水墨禅境',
        'aurora-midnight': '午夜极光',
        'molten-gold': '熔金斜阳',
        'mono-white': '纯白极简',
    };
    return map[id] || id;
}

// 构建用量摘要文本（供复制）
function buildUsageSummary(s) {
    const total = s.stats || {};
    const sess = s.session || {};
    const now = new Date();
    const lines = [
        `SillyToken · ${safeT('用量摘要')} — ${now.toLocaleString()}`,
        `── ${safeT('累计')} ──`,
        `${safeT('累计费用')}: ${fmtMoney(s, total.totalCost || 0)}`,
        `${safeT('累计')} Token: ${fmtTokens(total.totalTokens || 0)} · ${total.totalRequests || 0} ${safeT('次请求')}`,
        `── ${safeT('会话')} ──`,
        `${safeT('会话费用')}: ${fmtMoney(s, sess.totalCost || 0)}`,
        `${safeT('会话')} Token: ${fmtTokens(sess.totalTokens || 0)} · ${sess.totalRequests || 0} ${safeT('次请求')}`,
    ];
    const ctx = contextUsagePercent();
    if (ctx && ctx.limit) lines.push(`${safeT('上下文占用')}: ${Math.round(ctx.pct)}% (${fmtTokens(ctx.used)}/${fmtTokens(ctx.limit)})`);
    return lines.join('\n');
}

// 剪贴板兜底（textarea 全选 execCommand）
function fallbackCopy(text) {
    let ta = null;
    try {
        ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        // v2.9.7（审查 P3）：execCommand 返回值旧版没判 —— 非安全上下文下
        // 说法是「已复制」、粘贴出来是空。失败就明说，别假报成功。
        let copied = false;
        try {
            copied = document.execCommand('copy');
        } finally {
            // v2.11.3：execCommand 抛错时那个 textarea 会留在页面上（旧版只写了 ta.remove()，
            // 抛错就跳过），而且选区还压在它身上。收尾一律走 finally。
            try { globalThis.getSelection?.()?.removeAllRanges?.(); } catch { /* ignore */ }
            if (ta && ta.parentNode) ta.parentNode.removeChild(ta);
            ta = null;
        }
        globalThis.Toast?.system?.(safeT(copied ? '已复制' : '复制失败 —— 请手动选中复制'));
    } catch (err) {
        if (ta && ta.parentNode) { try { ta.parentNode.removeChild(ta); } catch { /* ignore */ } }
        console.warn('[SillyToken] fallbackCopy:', err);
    }
}

function applyTheme() {
    try {
        const s = getSettings();
        const theme = s.theme || 'aurora-midnight';
        const containers = [
            document.getElementById('token_flow_panel'),
            document.getElementById('token_flow_drawer'),
            document.getElementById('token_flow_dashboard'),
            // 悬浮球也要挂上：主题变量块选择器是 [data-tf-theme="x"]，
            // 不挂的话球永远只能用兜底色，浅色宿主下就成了一颗"白圈"（真机反馈难看）
            document.getElementById('token_flow_orb'),
        ];
        for (const el of containers) {
            if (el) el.setAttribute('data-tf-theme', theme);
        }
        // 图标颜色交给 CSS（.tf-orb-icon 用 var(--tf-accent)），这里不再写内联，
        // 否则内联样式会盖住主题色
        const orbIcon = document.querySelector('.tf-orb-icon');
        if (orbIcon) orbIcon.style.color = '';
    } catch (e) {
        console.warn('[SillyToken] applyTheme:', e);
    }
}

let tfRenderQueued = false;
let tfRenderTimer = null;

function safeUpdateUI() {
    // 面板渲染一旦抛异常，整块 UI 会变空白；用户设备上没有 DevTools，
    // 所以这里兜一层，并把异常写进运行日志（面板底部能看到）。
    //
    // 同时把同一帧里的多次请求合并成一次重绘：一次点击常常连着触发
    // 好几条 safeUpdateUI（改设置 → 重算 → 重画），旧版会排队排出一串
    // 全量重绘 —— 上千条历史记录时点一下要卡好几秒。
    if (tfRenderQueued) return;
    tfRenderQueued = true;
    const run = () => {
        if (!tfRenderQueued) return;   // 已被另一条路径先跑掉了
        tfRenderQueued = false;
        if (tfRenderTimer !== null) {
            try { clearTimeout(tfRenderTimer); } catch { /* ignore */ }
            tfRenderTimer = null;
        }
        try {
            updateDashboard();
            tfSyncFloatingGeometry();   // 视口变了/刚打开：把面板与遮罩摆正
        } catch (error) {
            tfLog('error', 'ui.render', '面板渲染失败: ' + (error?.message || error));
        }
    };
    if (typeof requestAnimationFrame === 'function') {
        // 后台标签页 / 熄屏时 rAF 不触发，旧版会一直停在「已排队」状态，
        // 回前台才补一次。定时器兜底保证最长约 0.8 秒内必定重绘一次。
        // 先挂定时器再挂 rAF：rAF 跑起来时会把它清掉。
        if (typeof setTimeout === 'function') tfRenderTimer = setTimeout(run, 800);
        requestAnimationFrame(run);
    } else {
        run();
    }
}

// 清空会话数据（每日/新会话时调用）
function resetSessionStats() {
    const s = getSettings();
    s.session = structuredClone(defaultSettings.session);
    s.sessionStartedAt = Date.now();
    saveSettingsDebounced();
    safeUpdateUI();
}

/* ============================================================
 *  悬浮球 + 统计弹层（对齐 world-backstage 的 orb 模式）
 *  - 悬浮球固定在屏幕，可拖动 + 自动贴边 + 记忆位置
 *  - 点击悬浮球展开/收起实时统计弹层
 * ============================================================ */

const ORB_SIZE = 56;
const ORB_MARGIN = 16;        // 球离屏幕边缘至少留这么多（右上角还有价格角标要放）
const ORB_BOTTOM_INSET = 96;  // 窄屏底部要避开酒馆输入栏 + 系统手势条
const ORB_SNAP_RANGE = 24;    // 松手时离边这么近才吸附，否则停在你放的位置
let orbDragState = null;
let orbSuppressClick = false;

const orbClamp01 = (v) => Math.min(1, Math.max(0, v));

/* ---------- 浮层定位：只认实测值（v2.8.0 重做） ----------

 * 以前这套 UI 的可见性建立在 7 个隐式假设上，每个都能被某个浏览器单独打破：
 *   ① position:fixed 相对视口      ② bottom/right 能正确贴边
 *   ③ vh/dvh = 真实视口高           ④ transform 居中可用
 *   ⑤ margin 能移动元素            ⑥ 媒体查询切换定位策略
 *   ⑦ env(safe-area) 一定可用
 * 荣耀 Edge 上 ①②③④⑥ 被同时打破（根元素带 transform / 缩放），于是
 * 「球看不见、面板跑到屏幕外、关不掉」。逐条打补丁只会等来第 8 个假设。
 *
 * 改成三条不随环境变化的规矩：
 *   1) 只认实测值：先量出「包含块原点」，再把目标位置换算成 left/top 的像素
 *   2) 先钳高度再算位置：H ≤ 视口高 − 2m ⇒ 位置必然落在 [m, 视口高 − m − H]
 *   3) 摆完就验，验不过就降级（贴满全屏 → 回到文档流）
 */

/** 视口尺寸。visualViewport 更接近肉眼可见区域，没有就退回 innerWidth/Height */
function tfViewport(win) {
    const w = win || (typeof window !== 'undefined' ? window : null);
    if (!w) return { vw: 0, vh: 0 };
    let vw = 0, vh = 0;
    try {
        const vv = w.visualViewport;
        if (vv && vv.width > 0 && vv.height > 0) { vw = vv.width; vh = vv.height; }
    } catch { /* ignore */ }
    if (!vw || !vh) { vw = w.innerWidth || 0; vh = w.innerHeight || 0; }
    return { vw: Math.round(vw), vh: Math.round(vh) };
}

/**
 * 量出「包含块原点」：元素摆到 left/top = 0 时，它在屏幕上的真实位置。
 *
 * 这是整套定位的基准。position:fixed 的包含块不一定是视口 —— 祖先带 transform、
 * 根元素被 zoom 时会变成别的东西（可能只有 0 高、还在页面顶部），那时候
 * bottom / vh / 百分比 / transform 居中全都会算错。
 * 但「摆到 0,0 量一次」在任何包含块下都是准的，这就是适配性的来源。
 */
function tfMeasureOrigin(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    const keep = { l: el.style.left, t: el.style.top, ml: el.style.marginLeft, mt: el.style.marginTop };
    el.style.left = '0px';
    el.style.top = '0px';
    el.style.marginLeft = '0px';
    el.style.marginTop = '0px';
    const r = el.getBoundingClientRect();
    el.style.left = keep.l;
    el.style.top = keep.t;
    el.style.marginLeft = keep.ml;
    el.style.marginTop = keep.mt;
    return r ? { x: r.left, y: r.top } : null;
}

/**
 * px 缩放系数。
 *
 * 有的浏览器（Edge 的「字体大小 / 缩放」在某些版本）会在根元素上做 zoom，
 * 这时我写进去的 "716px" 在屏幕上量回来是 716 × zoom ——
 * 尺寸被缩了、位置也会偏，遮罩就铺不满、面板会缩成一小块。
 *
 * 用一根 1000px 的探针把它实测出来，写值时除掉；正常环境下系数是 1，等于没做。
 */
function tfPixelScale(win) {
    try {
        const doc = win.document;
        if (!doc || !doc.createElement || !doc.documentElement) return 1;
        const probe = doc.createElement('div');
        probe.style.cssText = 'position:absolute;left:-99999px;top:0;width:1000px;height:1px;pointer-events:none;visibility:hidden';
        doc.documentElement.appendChild(probe);
        const w = probe.getBoundingClientRect().width;
        probe.remove();
        if (!w || !isFinite(w)) return 1;
        const s = w / 1000;
        return (s > 0.2 && s < 5) ? s : 1;
    } catch { return 1; }
}

/** 把元素摆到「屏幕坐标 (x, y)」——换算成相对包含块原点的像素，不用 bottom/transform */
function tfPlaceAt(el, origin, x, y, scale) {
    if (!el || !origin) return;
    const s = (typeof scale === 'number' && scale > 0) ? scale : 1;
    el.style.marginLeft = '0px';
    el.style.marginTop = '0px';
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    // v2.9.7（审查 P3）：写死 'none' 会压掉 CSS 的 :hover/:active/.is-dragging
    // 形变（内联优先级恒高于类）。改成清空内联 → CSS 状态形变恢复；
    // 定位只靠 left/top，内联 transform 本来就不参与。
    el.style.transform = '';
    el.style.left = Math.round((x - origin.x) / s) + 'px';
    el.style.top = Math.round((y - origin.y) / s) + 'px';
}

/**
 * 悬浮球可以待的「安全区」。
 *
 * 不能直接拿整个视口算：手机底部是酒馆的输入栏加系统手势条，
 * 按视口底边摆过去的球正好被它们盖住。而位置是按比例跨设备同步的 ——
 * 在电脑上把球拖到底部（fy≈1），到手机上就贴着视口底边 = 看不见。
 * 所以底部预留一段，比例映射到这个区间里。
 */
function orbRange(win, scale) {
    const vw = win.innerWidth || 0;
    const vh = win.innerHeight || 0;
    // 根元素被 zoom 时，球的 CSS 56px 在屏幕上会变成 56 × zoom，安全区要按实际占位算
    const s = (typeof scale === 'number' && scale > 0) ? scale : 1;
    const size = ORB_SIZE * s;
    const margin = ORB_MARGIN * s;
    const insBottom = (vw <= 768 ? ORB_BOTTOM_INSET : ORB_MARGIN) * s;
    const minX = margin;
    const minY = margin;
    const maxX = Math.max(minX, vw - size - margin);
    const maxY = Math.max(minY, vh - size - insBottom);
    return { minX, minY, maxX, maxY, spanX: Math.max(1, maxX - minX), spanY: Math.max(1, maxY - minY) };
}

/**
 * 读回悬浮球位置，返回当前屏幕安全区内的像素坐标。
 *
 * 存的是占安全区的比例（fx/fy ∈ 0~1），这样 PC 和手机各按自己的屏幕还原。
 * 旧数据是像素 { x, y }：用当前视口折算一次再夹到 0~1 —— 同一屏幕上结果完全一致，
 * 换到窄屏则被拉进安全区（而不是丢在屏幕外或底栏后面）。
 */
function readOrbPosition(win, scale) {
    const range = orbRange(win, scale);
    // 没存过位置 / 数据是脏的 → 用默认角落（右下，安全区内），
    // 不能返回 null：摆完要实测校准，得有一个明确的预期坐标
    const fallback = { x: range.maxX, y: range.maxY };
    let stored = null;
    try { stored = getSettings().orbPosition; } catch { return fallback; }
    if (!stored || typeof stored !== 'object') return fallback;

    const num = (v) => (typeof v === 'number' && Number.isFinite(v)) ? v : null;

    let fx = num(stored.fx);
    if (fx === null) {
        const legacyX = num(stored.x);
        if (legacyX === null) return fallback;   // 脏数据：回默认角落
        fx = (legacyX - range.minX) / range.spanX;
    }

    let fy = num(stored.fy);
    if (fy === null) {
        const legacyY = num(stored.y);
        if (legacyY === null) return fallback;
        fy = (legacyY - range.minY) / range.spanY;
    }

    fx = orbClamp01(fx);
    fy = orbClamp01(fy);
    return {
        x: range.minX + fx * range.spanX,
        y: range.minY + fy * range.spanY,
    };
}

function applyOrbPosition(win, orb, pos) {
    if (!pos) return;
    const origin = tfMeasureOrigin(orb);
    if (!origin) return;
    tfPlaceAt(orb, origin, pos.x, pos.y, tfPixelScale(win));
}

/** 松手后落盘：写比例，不写像素（比例要和还原时用同一个安全区） */
function saveOrbPosition(win, x, y, scale) {
    const range = orbRange(win, scale);
    const s = getSettings();
    s.orbPosition = {
        fx: orbClamp01((x - range.minX) / range.spanX),
        fy: orbClamp01((y - range.minY) / range.spanY),
    };
    saveSettingsDebounced();
}

/**
 * 浮层定位总入口（每次渲染后、视口变化后调用）。
 *
 * 三档，逐级降级，任何一档都保证「表头在屏内 + 底部关闭按钮可点」：
 *   L0 正常：量原点 → 钳高度 → 窄屏贴底 / 宽屏居中
 *   L1 贴满：视口多大就多大
 *   L2 回文档流：放弃 position:fixed（至少内容与关闭按钮看得见、能滚）
 */
const TF_OVERLAY_MARGIN = 8;
let tfLastPlaceLevel = -1;

// v2.9.0 定位冻结：面板开着期间，只要视口没变且现有摆放校验通过，就不再重新定位。
// 背景：旧版每次重画后都按「新内容高度」重新居中/贴底，于是点柱状图（明细块出现）、
// 改设置、一次请求进账……任何让内容变高/变矮的动作都会让整块面板跳一下。
// 冻结后内容增高只让 .tf-panel-body 内部滚动，外壳原地不动；重新定位只在
// 打开面板 / 视口变化 / 校验失败这三种情况下发生。
const TF_GEOM_EPS = 1;   // 视口尺寸比较的容差（地址栏收放有时差 1px）
let tfLastGeom = null;   // { vw, vh }

function tfPanelGeomValid(vw, vh) {
    return !!tfLastGeom
        && Math.abs(tfLastGeom.vw - vw) <= TF_GEOM_EPS
        && Math.abs(tfLastGeom.vh - vh) <= TF_GEOM_EPS;
}

function tfPanelOk(panel, vh) {
    try {
        const r = panel.getBoundingClientRect();
        if (!r || r.height <= 0 || r.width <= 0) return false;
        const header = panel.querySelector('.tf-panel-header');
        const hr = header ? header.getBoundingClientRect() : r;
        // 表头必须完整在屏内，面板底边也不能跑到屏幕外
        return hr.top >= -1 && hr.bottom <= vh + 1 && r.bottom <= vh + 2 && r.top >= -1;
    } catch { return false; }
}

/* ---------- v2.10.0：悬浮窗缩放 ----------

 * 为什么不用 transform: scale / CSS zoom：
 *   面板定位（v2.8.0 起）是「实测矩形 → 反算 left/top」，transform 与 zoom 都会让
 *   getBoundingClientRect 与写入值脱钩，等于把刚修稳的定位再砸一遍。
 * 这里的做法是两条腿：
 *   ① 字号：--tf-zoom 写在 .tf-panel 上，样式表里 font-size 统一乘这个变量；
 *   ② 窗口：宽度上限按 720px × 档位 计算，仍受「视口 − 边距」钳制（旧规则不动）。
 * 两者都不生效时降级为「仅窗口」，连按钮都点不了时标记 off 并把原因写进运行日志。
 */

/** 用户偏好的档位（持久化在 settings.panelZoom，跨页面/跨设备记忆） */
function tfZoomLevel(s = null) {
    const src = s || getSettings();
    const n = Number(src && src.panelZoom);
    return TF_ZOOM_LEVELS.includes(n) ? n : TF_ZOOM_DEFAULT;
}

/** 当前视口允许的档位区间（窄屏把上限收到 120%，避免只剩一条表头） */
function tfZoomLimits() {
    let vw = 0;
    try { vw = tfViewport(window).vw; } catch { vw = 0; }
    const narrow = vw > 0 && vw < TF_ZOOM_NARROW_VW;
    return {
        min: TF_ZOOM_LEVELS[0],
        max: narrow ? TF_ZOOM_NARROW_MAX : TF_ZOOM_LEVELS[TF_ZOOM_LEVELS.length - 1],
    };
}

/** 实际生效的档位：偏好档位被当前视口钳一次（不写回 settings，
 *  这样在手机上临时被钳到 120%，回到电脑仍是用户自己选的 140%） */
function tfZoomEff() {
    const { min, max } = tfZoomLimits();
    return Math.max(min, Math.min(max, tfZoomLevel()));
}

function tfZoomFactor() {
    return tfZoomEff() / 100;
}

/** 把档位写进 UI（CSS 变量 + 百分比标签 + 边界禁用态） */
function tfApplyPanelZoom() {
    const level = tfZoomEff();
    const { min, max } = tfZoomLimits();
    const panel = document.getElementById('token_flow_panel');
    if (panel) {
        panel.style.setProperty('--tf-zoom', String(level / 100));
        try { panel.dataset.tfZoom = String(level); } catch { /* ignore */ }
    }
    const label = document.getElementById('token_flow_zoom_level');
    if (label) {
        label.textContent = level + '%';
        const tip = [safeT('点击恢复 100%')];
        if (tfZoomMode === 'window-only') tip.push(safeT('当前环境只能缩放窗口'));
        if (level !== tfZoomLevel()) tip.push(safeT('已按屏幕上限显示'));
        label.title = tip.join(' · ');
    }
    const outBtn = document.getElementById('token_flow_zoom_out');
    const inBtn = document.getElementById('token_flow_zoom_in');
    if (outBtn) { outBtn.disabled = level <= min; outBtn.setAttribute('aria-disabled', String(outBtn.disabled)); }
    if (inBtn) { inBtn.disabled = level >= max; inBtn.setAttribute('aria-disabled', String(inBtn.disabled)); }
    return level;
}

/**
 * 自检：字号到底有没有跟着变量变？
 * 正常 → ok（字号 + 窗口都变）；字号没变 → window-only（只缩窗口，按钮仍可用）。
 * 只在档位 ≠ 100 时判定 —— 100% 下「没变化」本来就是预期，判不出东西。
 */
function tfVerifyPanelZoom() {
    const panel = document.getElementById('token_flow_panel');
    if (!panel) { tfZoomMode = 'off'; return tfZoomMode; }
    const level = tfZoomEff();
    if (level === 100) { tfZoomMode = 'ok'; return tfZoomMode; }
    let got = 0;
    try {
        const probe = panel.querySelector('.tf-panel-title b') || panel;
        got = parseFloat(window.getComputedStyle(probe).fontSize) || 0;
    } catch { got = 0; }
    const want = 16 * (level / 100);   // .tf-panel-title b 的基准字号（style.css）
    const prev = tfZoomMode;
    if (!got) tfZoomMode = 'window-only';
    else tfZoomMode = Math.abs(got - want) <= 1.5 ? 'ok' : 'window-only';

    if (prev !== tfZoomMode) {
        tfLog(tfZoomMode === 'ok' ? 'info' : 'warn', 'ui.zoom',
            tfZoomMode === 'ok' ? '面板缩放正常（字号 + 窗口）' : '面板缩放降级：只缩窗口，字号未变',
            { mode: tfZoomMode, level, fontSize: got, expected: Math.round(want * 10) / 10 });
        if (tfZoomMode === 'window-only' && !tfZoomHintShown) {
            tfZoomHintShown = true;
            try {
                globalThis.Toast?.warning?.(
                    safeT('当前环境无法缩放字号，已改为只调整窗口大小'),
                    'SillyToken', { timeOut: 6000, closeButton: true });
            } catch { /* 没有 Toast 就只写日志 */ }
        }
    }
    return tfZoomMode;
}

/** 调档：clamp 到当前视口区间；成功则落盘、重摆、自检 */
function tfSetZoom(level, opts = {}) {
    const s = getSettings();
    const { min, max } = tfZoomLimits();
    const want = Number(level);
    const next = Math.max(min, Math.min(max, Number.isFinite(want) ? Math.round(want) : TF_ZOOM_DEFAULT));
    const cur = tfZoomEff();
    if (next === cur) {
        if (opts.announce !== false) {
            try {
                globalThis.Toast?.system?.(
                    next >= max ? safeT('已到最大档') + ' ' + max + '%' : safeT('已到最小档') + ' ' + min + '%',
                    'SillyToken', { timeOut: 2500 });
            } catch { /* ignore */ }
        }
        return cur;
    }
    s.panelZoom = next;
    saveSettingsDebounced();
    tfApplyPanelZoom();
    // 宽度上限变了：允许重新摆位（否则定位冻结会把旧宽度一直复用）
    tfLastGeom = null;
    tfSyncFloatingGeometry();
    tfVerifyPanelZoom();
    tfLog('info', 'ui.zoom', '面板缩放 ' + next + '%', { level: next, mode: tfZoomMode });
    return next;
}

function tfStepZoom(dir) {
    return tfSetZoom(tfZoomEff() + dir * TF_ZOOM_STEP);
}

function tfSyncFloatingGeometry() {
    try {
        const win = window;
        const { vw, vh } = tfViewport(win);
        if (vw < 60 || vh < 60) return;
        const M = TF_OVERLAY_MARGIN;
        // px 缩放系数：根元素被 zoom 时，写进去的 px 会被再乘一次，这里除掉
        const S = tfPixelScale(win);

        // v2.10.0：视口一变（旋转 / 地址栏收放 / 桌面↔手机）允许的档位可能变，
        // 这里顺手把标签与变量刷一遍；不递归、不触发重摆。
        tfApplyPanelZoom();

        const scrim = document.getElementById('token_flow_panel_scrim');
        if (scrim && scrim.style.display !== 'none') {
            const so = tfMeasureOrigin(scrim);
            scrim.style.width = Math.round(vw / S) + 'px';
            scrim.style.height = Math.round(vh / S) + 'px';
            tfPlaceAt(scrim, so, 0, 0, S);
        }

        const panel = document.getElementById('token_flow_panel');
        if (!panel || panel.style.display === 'none') {
            tfLastGeom = null;
            return;
        }

        // v2.9.0 定位冻结：同视口 + 现有摆放仍通过校验 → 直接复用，不重新量、不重摆。
        // 校验是现摆的那套 tfPanelOk（表头在屏内、底边不出屏），摆歪了照样会走重摆路径。
        if (tfPanelGeomValid(vw, vh) && tfPanelOk(panel, vh)) {
            return;
        }

        // 每次都从「干净状态」量：清掉上一轮的写入，免得影响测量
        panel.style.position = '';
        panel.style.width = 'auto';
        panel.style.maxHeight = 'none';
        panel.style.height = 'auto';
        const origin = tfMeasureOrigin(panel);
        if (!origin) return;

        // ① 先钳高度（关键：位置只由视口决定，绝不由内容高度决定）
        const natural = panel.getBoundingClientRect().height || 0;
        // v2.10.0：宽度上限跟着缩放档位走（80% → 576px，140% → 1008px，再被视口钳住）
        const Z = tfZoomFactor();
        const W = Math.max(240, Math.min(720 * Z, vw - 2 * M));
        const H = Math.max(140, Math.min(natural, vh - 2 * M));

        // ② 再算位置：窄屏贴底、宽屏居中，都落在 [M, vh − M − H]
        const narrow = vw <= 560;
        const wantX = M + Math.max(0, (vw - 2 * M - W) / 2);
        const wantY = narrow ? (vh - M - H) : (M + Math.max(0, (vh - 2 * M - H) / 2));

        panel.style.width = Math.round(W / S) + 'px';
        panel.style.maxHeight = Math.round(H / S) + 'px';
        tfPlaceAt(panel, origin, wantX, wantY, S);
        let level = 0;

        // ③ 摆完就验，验不过降级
        if (!tfPanelOk(panel, vh)) {
            level = 1;
            panel.style.width = Math.round(vw / S) + 'px';
            panel.style.maxHeight = Math.round(vh / S) + 'px';
            tfPlaceAt(panel, origin, 0, 0, S);
        }
        if (!tfPanelOk(panel, vh)) {
            // 最后手段：不玩 fixed 了，回到文档流（内容与关闭按钮一定看得见）
            level = 2;
            panel.style.position = 'static';
            panel.style.width = '100%';
            panel.style.maxHeight = vh + 'px';
            panel.style.height = 'auto';
            panel.style.overflowY = 'auto';
            panel.style.marginLeft = '0px';
            panel.style.marginTop = '0px';
        }

        // 摆完（含降级）才记账：中途抛异常时旧标注会失效，下次进来照常重摆
        tfLastGeom = { vw, vh };

        if (level !== tfLastPlaceLevel) {
            tfLastPlaceLevel = level;
            const r = panel.getBoundingClientRect();
            const info = {
                level: ['正常', '贴满全屏', '回文档流'][level],
                viewport: vw + 'x' + vh,
                scale: S,
                origin: Math.round(origin.x) + ',' + Math.round(origin.y),
                panel: Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height),
            };
            if (level === 0) tfLog('info', 'ui.place', '浮层定位正常', info);
            else tfLog('warn', 'ui.place', '浮层定位降级到第 ' + level + ' 档', info);
        }
    } catch (e) {
        try { tfLog('error', 'ui.place', '浮层定位异常: ' + (e && e.message || e)); } catch { /* ignore */ }
    }
}

/**
 * 兜底：摆完之后球必须在视口里。
 *
 * 实测一次；不在就**强制摆到右上角**（不是清掉内联样式 —— 那样只会退回同一套
 * 算错的 CSS 默认位置，等于没救）。现场写进运行日志，真机出问题能留证。
 */
function ensureOrbVisible(win, orb) {
    try {
        if (!orb || !orb.getBoundingClientRect) return;
        if (win.getComputedStyle && win.getComputedStyle(orb).display === 'none') return;
        const rect = orb.getBoundingClientRect();
        if (!rect || rect.width === 0 || rect.height === 0) return;
        const { vw, vh } = tfViewport(win);
        if (rect.left >= 0 && rect.top >= 0 && rect.right <= vw && rect.bottom <= vh) return;
        const range = orbRange(win, tfPixelScale(win));
        applyOrbPosition(win, orb, { x: range.maxX, y: range.minY });
        const after = orb.getBoundingClientRect();
        tfLog('warn', 'ui.orb', '悬浮球位置异常，已强制摆到右上角', {
            left: Math.round(rect.left), top: Math.round(rect.top),
            right: Math.round(rect.right), bottom: Math.round(rect.bottom),
            fixedTo: Math.round(after.left) + ',' + Math.round(after.top),
            viewport: vw + 'x' + vh,
        });
    } catch { /* ignore */ }
}

function ensureFloatingUI() {
    if (document.getElementById('token_flow_orb')) return true;
    if (!document.body) return false;

    const fragment = document.createElement('div');
    fragment.innerHTML = `
        <button class="tf-orb" id="token_flow_orb" type="button" aria-label="${safeT('打开用量统计')}" title="SillyToken · ${safeT('用量统计')}">
            <span class="tf-orb-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 16.8 8.8 11l3.7 3.7L20.5 6.9"/><path d="M15.2 6.9h5.3v5.3"/></svg></span>
            <span class="tf-orb-badge" id="token_flow_orb_badge" style="display:none"></span>
        </button>
        <div id="token_flow_live" class="tf-sr-only" role="status" aria-live="polite"></div>
        <div class="tf-panel-scrim" id="token_flow_panel_scrim" style="display:none"></div>
        <section class="tf-panel" id="token_flow_panel" role="dialog" aria-modal="true" aria-labelledby="token_flow_panel_title" style="display:none">
            <header class="tf-panel-header">
                <div class="tf-panel-title">
                    <b id="token_flow_panel_title">SillyToken</b>
                    <span>${safeT('用量统计')}</span>
                </div>
                <div class="tf-panel-header-right">
                    <div class="tf-zoom" id="token_flow_zoom" role="group" aria-label="${safeT('面板缩放')}">
                        <button class="tf-zoom-btn" id="token_flow_zoom_out" type="button"
                                title="${safeT('缩小面板')}（Alt+-）" aria-label="${safeT('缩小面板')}">−</button>
                        <button class="tf-zoom-level" id="token_flow_zoom_level" type="button"
                                title="${safeT('点击恢复 100%')}" aria-label="${safeT('面板缩放')}">100%</button>
                        <button class="tf-zoom-btn" id="token_flow_zoom_in" type="button"
                                title="${safeT('放大面板')}（Alt++）" aria-label="${safeT('放大面板')}">+</button>
                    </div>
                    <div class="tf-theme-switcher" id="token_flow_theme_switcher" title="${safeT('主题')}">
                        <button class="tf-theme-switch-btn menu_button" type="button"
                                title="${safeT('切换主题')}" aria-label="${safeT('切换主题')}"><i
                                class="fa-solid fa-palette" aria-hidden="true"></i></button>
                        <div class="tf-theme-menu" id="token_flow_theme_menu">
                            ${TF_THEMES.map(id =>
                                `<button type="button" class="tf-theme-menu-item" data-theme-id="${id}" data-theme-name="${safeT(themeNameOf(id))}">${safeT(themeNameOf(id))}</button>`
                            ).join('')}
                        </div>
                    </div>
                    <div class="tf-panel-actions">
                        <button class="tf-panel-more menu_button tf-more-btn" id="token_flow_more_btn" type="button"
                                title="${safeT('更多操作')}" aria-label="${safeT('更多操作')}" aria-expanded="false"><i
                                class="fa-solid fa-ellipsis" aria-hidden="true"></i></button>
                        <button class="tf-panel-copy menu_button" id="token_flow_copy_summary" type="button"
                                title="${safeT('复制用量摘要')}" aria-label="${safeT('复制用量摘要')}"><i
                                class="fa-solid fa-copy" aria-hidden="true"></i></button>
                        <button class="tf-panel-auto menu_button" id="token_flow_auto_refresh" type="button"
                                title="${safeT('自动刷新')}" aria-label="${safeT('自动刷新')}" aria-pressed="false"><i
                                class="fa-solid fa-rotate" aria-hidden="true"></i></button>
                        <button class="tf-panel-dl menu_button" id="token_flow_dl_backup" type="button"
                                title="${safeT('导出备份')}" aria-label="${safeT('导出备份')}"><i
                                class="fa-solid fa-download" aria-hidden="true"></i></button>
                        <button class="tf-panel-refresh-tick menu_button" id="token_flow_manual_refresh" type="button"
                                title="${safeT('刷新')}" aria-label="${safeT('刷新')}"><i
                                class="fa-solid fa-arrows-rotate" aria-hidden="true"></i></button>
                        <button class="tf-panel-reset menu_button" id="token_flow_reset_session" type="button"
                                title="${safeT('重置会话')}" aria-label="${safeT('重置会话')}"><i
                                class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i></button>
                        <button class="tf-panel-close menu_button" id="token_flow_panel_close" type="button"
                                title="${safeT('关闭')}" aria-label="${safeT('关闭')}"><i
                                class="fa-solid fa-xmark" aria-hidden="true"></i></button>
                    </div>
                </div>
            </header>
            <div class="tf-panel-body" id="token_flow_panel_body"></div>
            <footer class="tf-panel-footer">
                <button class="menu_button tf-footer-close" id="token_flow_panel_close_bottom" type="button">${safeT('关闭')}</button>
            </footer>
        </section>
    `;

    // 挂到 <html> 而不是 <body>：body 一旦被加了 transform（手机浏览器为 GPU 合成
    // 很常见），它就变成 position:fixed 的包含块；而移动端 body 的文档流高度是 0，
    // 于是所有 fixed 元素都被摆到「页面顶部那个 0 高度盒子」上 ——
    // 悬浮球 bottom:96px 会跑到屏幕上方、面板 top:50% 会变成 0（上半截出屏）。
    // 挂在 body 外面就绕开了这个包含块。
    (document.documentElement || document.body).appendChild(fragment);

    const orb = document.getElementById('token_flow_orb');
    // v2.9.9：showOrb=false 时悬浮球本来就不该存在。设置页那个「打开统计面板」
    // 按钮会临时把它建出来，这里保证建出来也是隐藏的（面板自己能独立打开）。
    if (orb && getSettings().showOrb === false) orb.style.display = 'none';
    const panel = document.getElementById('token_flow_panel');
    const scrim = document.getElementById('token_flow_panel_scrim');
    const closeBtn = document.getElementById('token_flow_panel_close');
    const refreshBtn = document.getElementById('token_flow_manual_refresh') || document.getElementById('token_flow_refresh');
    const resetBtn = document.getElementById('token_flow_reset_session');
    // v2.9.9：宿主把 innerHTML 段过滤掉 / 别的扩展把元素移除时，getElementById 会拿到
    // null，后面一连串 addEventListener 会连环抛错，日志里只剩一句看不懂的 TypeError。
    // 在这里一次性判掉，失败原因写进运行日志（面板上没有 DevTools 的设备也能自查）。
    if (!orb || !panel || !scrim) {
        tfLog('error', 'ui.orb', '悬浮球/面板元素创建失败（DOM 被宿主过滤或移除）');
        return false;
    }

    // 恢复悬浮球位置：比例 -> 当前屏幕安全区内的像素
    // （旧版直接写像素，从宽屏同步到手机时球会被画到屏幕外，真机上就是"消失"）
    if (getSettings().showOrb !== false) {
        applyOrbPosition(window, orb, readOrbPosition(window, tfPixelScale(window)));
        ensureOrbVisible(window, orb);
    }
    // 横竖屏切换 / 手机地址栏收放都会改变 innerHeight，跟着重新摆一次
    const reclampOrb = () => {
        if (getSettings().showOrb !== false) {
            applyOrbPosition(window, orb, readOrbPosition(window, tfPixelScale(window)));
            ensureOrbVisible(window, orb);
        }
        tfSyncFloatingGeometry();   // 面板/遮罩也跟着重摆
    };
    window.addEventListener('resize', reclampOrb);
    window.addEventListener('orientationchange', reclampOrb);

    // 留证据：真机上"看不见悬浮球"时，运行日志里能看出它被摆到哪儿了
    try {
        const ob = orb.getBoundingClientRect();
        tfLog('info', 'ui.orb', '悬浮球就绪', {
            left: Math.round(ob.left), top: Math.round(ob.top),
            viewport: window.innerWidth + 'x' + window.innerHeight,
            showOrb: getSettings().showOrb !== false,
            stored: getSettings().orbPosition ? 'yes' : 'none',
        });
    } catch { /* ignore */ }

    // 拖动逻辑
    orb.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const rect = orb.getBoundingClientRect();
        // 拖动时只在视觉坐标里算，写回去要减掉包含块原点、再除掉 px 缩放系数
        const dragOrigin = tfMeasureOrigin(orb) || { x: 0, y: 0 };
        orbDragState = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            originX: rect.left,
            originY: rect.top,
            cbX: dragOrigin.x,
            cbY: dragOrigin.y,
            scale: tfPixelScale(window),
            range: orbRange(window),   // 拖动中地址栏收放会改视口，先锁一份
            moved: false,
        };
        orb.setPointerCapture?.(e.pointerId);
        orb.classList.add('is-dragging');
    });
    orb.addEventListener('pointermove', (e) => {
        if (!orbDragState || e.pointerId !== orbDragState.pointerId) return;
        const dx = e.clientX - orbDragState.startX;
        const dy = e.clientY - orbDragState.startY;
        if (Math.hypot(dx, dy) > 5) orbDragState.moved = true;
        if (!orbDragState.moved) return;
        let x = orbDragState.originX + dx;
        let y = orbDragState.originY + dy;
        // 夹在安全区里：窄屏底部要给酒馆输入栏留位置，别让球被拖到底栏后面去
        const range = orbDragState.range || orbRange(window);
        x = Math.max(range.minX, Math.min(range.maxX, x));
        y = Math.max(range.minY, Math.min(range.maxY, y));
        const sc = orbDragState.scale || 1;
        // v2.9.7（审查第 11 条）：旧版这里先写对（减包含块原点、除缩放系数），
        // 紧接着两行又用裸屏幕坐标把它覆盖掉 —— 包含块被劫持的机型按下就跳位。
        // 只保留正确写法。
        orb.style.left = Math.round((x - orbDragState.cbX) / sc) + 'px';
        orb.style.top = Math.round((y - orbDragState.cbY) / sc) + 'px';
        orb.style.right = 'auto';
        orb.style.bottom = 'auto';
        e.preventDefault();
    });
    const finishOrbDrag = (e) => {
        if (!orbDragState || e.pointerId !== orbDragState.pointerId) return;
        orb.classList.remove('is-dragging');
        orb.releasePointerCapture?.(e.pointerId);
        const drag = orbDragState;
        orbDragState = null;
        if (drag.moved) {
            const rect = orb.getBoundingClientRect();
            // 只在「贴着边」时才吸附；拖到中间就停在中间（旧版无条件吸边，
            // 于是球永远只能待在左右两条边上，用户反馈"没法自由移动"）
            const range = orbRange(window);
            // v2.9.7（审查第 11 条）：写回要走「包含块原点 + 缩放系数」换算，
            // 旧版直接用 rect 屏幕坐标写 left/top —— 只有 body 被 transform 劫持的
            // 机型（README 第 17/18 节那类）会按下就跳位。
            const sc = drag.scale || 1;
            const cbX = drag.cbX || 0;
            const cbY = drag.cbY || 0;
            let x = rect.left;
            if (x <= range.minX + ORB_SNAP_RANGE) x = range.minX;
            else if (x >= range.maxX - ORB_SNAP_RANGE) x = range.maxX;
            const y = Math.max(range.minY, Math.min(range.maxY, rect.top));
            orb.style.left = Math.round((x - cbX) / sc) + 'px';
            orb.style.top = Math.round((y - cbY) / sc) + 'px';
            orb.style.right = 'auto';
            orb.style.bottom = 'auto';
            saveOrbPosition(window, x, y, sc);
            ensureOrbVisible(window, orb);
            orbSuppressClick = true;
            setTimeout(() => { orbSuppressClick = false; }, 260);
        }
    };
    orb.addEventListener('pointerup', finishOrbDrag);
    orb.addEventListener('pointercancel', finishOrbDrag);

    // ===== v2.11.1：弹层焦点管理 =====
    // role=dialog / aria-modal 之前是空声明：打开后焦点仍在 body，背景能被 Tab 进去，
    // 关闭后焦点丢到 body。这里统一成「记录触发元素 → 焦点进面板 → 关时还原」，
    // 背景 inert；老 WebView 不支持 inert 时靠 Tab 循环兜底。
    let tfPanelReturnFocus = null;
    const tfPanelOpen = () => {
        if (panel.style.display !== 'none') return;
        tfPanelReturnFocus = document.activeElement;
        panel.style.display = 'flex';
        scrim.style.display = 'block';
        orb.classList.add('is-open');
        try { document.body.inert = true; } catch { /* 老 WebView */ }
        try { (document.getElementById('token_flow_panel_close') || panel).focus(); } catch { /* ignore */ }
        safeUpdateUI();
    };
    const tfPanelClose = () => {
        if (panel.style.display === 'none') return;
        panel.style.display = 'none';
        scrim.style.display = 'none';
        orb.classList.remove('is-open');
        try { document.body.inert = false; } catch { /* ignore */ }
        const back = tfPanelReturnFocus;
        tfPanelReturnFocus = null;
        try {
            // 触发元素按了才记录得到；合成点击/快捷键打开时是 body —— 退回悬浮球
            if (back && back !== document.body && back.isConnected && typeof back.focus === 'function') back.focus();
            else if (orb && typeof orb.focus === 'function') orb.focus();
        } catch { /* ignore */ }
    };
    panel.addEventListener('keydown', (e) => {
        if (e.key !== 'Tab') return;
        let items = [];
        try {
            items = [...panel.querySelectorAll('button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')];
        } catch { items = []; }
        if (!items.length) return;
        const first = items[0], last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });

    // 展开/收起
    orb.addEventListener('click', () => {
        if (orbSuppressClick) return;
        if (panel.style.display === 'none') tfPanelOpen();
        else tfPanelClose();
    });
    closeBtn.addEventListener('click', () => tfPanelClose());
    scrim.addEventListener('click', () => tfPanelClose());
    // 底部关闭按钮：表头被顶出屏幕时的唯一出路，必须能点
    const closeBottom = document.getElementById('token_flow_panel_close_bottom');
    if (closeBottom) closeBottom.addEventListener('click', () => tfPanelClose());
    refreshBtn.addEventListener('click', safeUpdateUI);
    // 重置会话会清空当天累计：先确认（写作域红线：破坏性操作无确认 = 高）
    resetBtn.addEventListener('click', () => {
        let yes = false;
        try { yes = confirm(safeT('重置本次会话统计？此操作不可撤销')); } catch { yes = false; }
        if (!yes) return;
        resetSessionStats();
    });

    // ===== v2.10.0：缩放按钮（表头右侧，主题按钮左边） =====
    const zoomOutBtn = document.getElementById('token_flow_zoom_out');
    const zoomInBtn = document.getElementById('token_flow_zoom_in');
    const zoomLevelBtn = document.getElementById('token_flow_zoom_level');
    if (zoomOutBtn) zoomOutBtn.addEventListener('click', (e) => { e.stopPropagation(); tfStepZoom(-1); });
    if (zoomInBtn) zoomInBtn.addEventListener('click', (e) => { e.stopPropagation(); tfStepZoom(1); });
    if (zoomLevelBtn) {
        zoomLevelBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            tfSetZoom(TF_ZOOM_DEFAULT);
        });
        // 桌面端习惯：双击回到默认档（手机端双击会触发缩放，故不绑）
        zoomLevelBtn.addEventListener('dblclick', (e) => { e.preventDefault(); tfSetZoom(TF_ZOOM_DEFAULT); });
    }
    tfApplyPanelZoom();
    tfVerifyPanelZoom();

    // v2.10.0：窄屏折叠 —— 手机表头放不下 6 个图标按钮，
    // 收进「⋯」里（关闭按钮始终可见）。桌面端这层不生效，按钮照旧全平铺。
    const moreBtn = document.getElementById('token_flow_more_btn');
    const actionsBar = document.querySelector('#token_flow_panel .tf-panel-actions');
    if (moreBtn && actionsBar) {
        moreBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const open = actionsBar.classList.toggle('is-open');
            moreBtn.setAttribute('aria-expanded', String(open));
        });
    }

    // ===== v1.4.0：主题切换下拉 + 快捷功能 =====
    const themeSwitchBtn = document.querySelector('#token_flow_theme_switcher .tf-theme-switch-btn');
    const themeMenu = document.getElementById('token_flow_theme_menu');

    // v2.11.3：判空顺序反了 —— 旧版先判按钮、回调里直接用 themeMenu，
    // 只要菜单节点缺失（改版/被别的扩展摘掉），点一下按钮就抛 TypeError。
    if (themeSwitchBtn && themeMenu) {
        themeSwitchBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            themeMenu.classList.toggle('open');
        });
    }
    if (themeMenu) {
        themeMenu.addEventListener('click', (e) => {
            const item = e.target.closest('.tf-theme-menu-item');
            if (!item) return;
            const s = getSettings();
            s.theme = item.getAttribute('data-theme-id') || s.theme;
            applyTheme();
            saveSettingsDebounced();
            themeMenu.classList.remove('open');
        });
        document.addEventListener('click', (e) => {
            if (!e.target.closest('#token_flow_theme_switcher')) themeMenu.classList.remove('open');
        });
    }
    applyTheme();
    updateOrbBadge();   // 刚挂载时角标是隐藏的，这里补一次，别等下一次请求

    // 复制用量摘要
    const copyBtn = document.getElementById('token_flow_copy_summary');
    if (copyBtn) copyBtn.addEventListener('click', () => {
        try {
            const s = getSettings();
            const txt = buildUsageSummary(s);
            tfCopy(txt, safeT('已复制'));
        } catch (err) { console.warn('[SillyToken] copy:', err); }
    });

    // 自动刷新
    const autoBtn = document.getElementById('token_flow_auto_refresh');
    if (autoBtn) {
        let autoTimer = null;
        let autoInterval = 0;   // 当前定时器用的间隔（秒）；设置里改了要重建
        const applyAutoState = () => {
            const s = getSettings();
            autoBtn.setAttribute('aria-pressed', String(!!s.autoRefresh));
            const want = s.autoRefresh ? Math.max(3, Number(s.autoRefreshInterval) || 15) : 0;
            if (!want) {
                autoBtn.classList.remove('active');
                if (autoTimer) { clearInterval(autoTimer); autoTimer = null; autoInterval = 0; }
                return;
            }
            autoBtn.classList.add('active');
            // v2.11.3：间隔被改过就要重建定时器。旧版只在「关 → 开」时才重建，
            // 于是把 15s 改成 60s 后仍然每 15s 重绘一次。
            if (autoTimer && autoInterval === want) return;
            if (autoTimer) clearInterval(autoTimer);
            autoInterval = want;
            autoTimer = setInterval(() => {
                // v2.11.3：标签页在后台、或面板已经关掉时不重绘。
                // 旧版不管这两件事，一直每 15 秒跑一次 safeUpdateUI —— 手机上是实打实的耗电。
                try { if (document.hidden) return; } catch { /* ignore */ }
                const p = document.getElementById('token_flow_panel');
                if (p && p.style.display === 'none') return;
                // v2.11.1：重绘会把焦点踢回 body，键盘用户每 15s 丢一次位置 —— 标记来源
                tfAutoRefreshAt = Date.now();
                safeUpdateUI();
            }, want * 1000);
        };
        autoBtn.addEventListener('click', () => {
            const s = getSettings();
            s.autoRefresh = !s.autoRefresh;
            saveSettingsDebounced();
            applyAutoState();
        });
        applyAutoState();
    }

    // 导出备份
    const dlBtn = document.getElementById('token_flow_dl_backup');
    if (dlBtn) dlBtn.addEventListener('click', () => {
        try {
            const s = getSettings();
            const payload = { version: 1, exportedAt: Date.now(), settings: s };
            const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url; a.download = 'sillytoken_backup.json'; document.body.appendChild(a); a.click();
            setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 500);
            globalThis.Toast?.system?.(safeT('已导出'));
        } catch (err) { console.warn('[SillyToken] export:', err); }
    });

    // ESC 关闭 & 面板标题栏拖动
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && panel.style.display !== 'none') {
            tfPanelClose();
            return;
        }
        // ===== v2.10.0：桌面端缩放缓捷键（面板开着才响应，避免和宿主抢按键） =====
        // 用 Alt 而不是 Ctrl/Cmd：Ctrl+±/0 是浏览器自己的页面缩放，抢过来会让人以为坏了
        if (panel.style.display !== 'none' && e.altKey && !e.ctrlKey && !e.metaKey) {
            const k = String(e.key || '');
            // 只认 +/-/0：方向键在不同宿主里另有用途（滚动面板正文），不抢
            if (k === '=' || k === '+') { e.preventDefault(); tfStepZoom(1); return; }
            if (k === '-' || k === '_') { e.preventDefault(); tfStepZoom(-1); return; }
            if (k === '0') { e.preventDefault(); tfSetZoom(TF_ZOOM_DEFAULT); return; }
        }
        // ===== v1.4.0：全局快捷键 Ctrl+Shift+T 开/关悬浮球面板 =====
        // v2.11.3：必须复用 tfPanelOpen / tfPanelClose。旧版这里自己改 style.display，
        // 绕过了那两个函数里的 document.body.inert 与焦点还原 —— 用悬浮球打开面板
        // （背景被冻结）再按快捷键关掉，整页就再也点不动了，用户会以为酒馆卡死。
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && String(e.key).toLowerCase() === 't') {
            e.preventDefault();
            e.stopPropagation();
            const open = panel.style.display !== 'none';
            if (open) tfPanelClose();
            else tfPanelOpen();
            globalThis.Toast?.system?.(open ? safeT('隐藏统计面板') : safeT('显示统计面板'));
        }
    });

    console.log('[SillyToken] floating orb + panel mounted');
    safeUpdateUI();
    return true;
}

/* ============================================================
 *  启动与事件绑定
 *  采用 world-backstage 验证过的模式：
 *  DOM 就绪后再注入 UI，并主动探测容器 + 重试兜底
 * ============================================================ */

function installSettingsEntry() {
    if (document.getElementById('token_flow_drawer')) return true;

    const host = document.querySelector('#extensions_settings2, #extensions_settings');
    if (!host) {
        console.warn('[SillyToken] settings container not found, will retry...');
        return false;
    }

    console.log('[SillyToken] injecting settings into', host.id);

    const entry = document.createElement('div');
    entry.id = 'token_flow_entry';
    entry.innerHTML = `
        <div class="inline-drawer" id="token_flow_drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>SillyToken</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="tf-settings-hint">
                    ${safeT('统计面板已移至悬浮球，点击右下角悬浮球即可展开。')}
                </div>
                <div class="tokenflow-settings" id="token_flow_settings_inner"></div>
            </div>
        </div>
    `;
    host.appendChild(entry);

    addExtensionSettingsInto(document.getElementById('token_flow_settings_inner'));
    console.log('[SillyToken] settings panel injected');
    return true;
}

function addExtensionSettingsInto(content) {
    const s = getSettings();
    const wrap = document.createElement('div');
    wrap.className = 'tokenflow-settings';

    const row = (label, el) => {
        const r = document.createElement('div');
        r.className = 'tf-row';
        r.appendChild(label);
        r.appendChild(el);
        wrap.appendChild(r);
    };
    const span = (text) => {
        const e = document.createElement('span');
        e.textContent = text;
        e.className = 'tf-label';
        return e;
    };

    // 开关
    const mkCheck = (key) => {
        const label = document.createElement('label');
        label.className = 'checkbox_label';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!s[key];
        cb.addEventListener('change', () => { s[key] = cb.checked; saveSettingsDebounced(); });
        label.append(cb);
        return label;
    };

    const sw1 = mkCheck('enabled');
    sw1.append(document.createTextNode(safeT('启用统计')));
    row(span(safeT('统计开关')), sw1);

    const sw2 = mkCheck('trackExact');
    sw2.append(document.createTextNode(safeT('捕获真实 API usage')));
    row(span(safeT('精确追踪')), sw2);
    // 旧版只在 initialize() 里读一次 trackExact：启动后再勾上，抓取层
    // 永远不会装（用户以为开了，其实一条都不记）；取消勾选则照旧在抓。
    const sw2Input = sw2.querySelector('input');
    sw2Input.addEventListener('change', () => {
        if (sw2Input.checked) {
            try {
                installCaptureLayer();
                tfLog('info', 'capture.toggle', '已开启精确追踪');
            } catch (e) {
                tfLog('error', 'capture.install', '补装捕获层失败: ' + (e?.message || e));
            }
        } else {
            // 只停看门狗，补丁层留着透传：抢回 window.fetch 会把别的扩展
            // 后来包的层一起丢掉，透传则只影响我们自己。
            stopCaptureWatchdog();
            tfLog('info', 'capture.toggle', '已关闭精确追踪：之后的请求不再记账，本地估算兜底仍可用');
        }
    });

    const sw3 = mkCheck('useFallback');
    sw3.append(document.createTextNode(safeT('本地估算兜底')));
    row(span(safeT('估算兜底')), sw3);

    // 悬浮球开关
    const sw4 = mkCheck('showOrb');
    sw4.append(document.createTextNode(safeT('显示统计悬浮球')));
    row(span(safeT('统计悬浮球')), sw4);
    // 监听悬浮球开关
    const sw4Input = sw4.querySelector('input');
    sw4Input.addEventListener('change', () => {
        const orbe = document.getElementById('token_flow_orb');
        if (orbe) orbe.style.display = sw4Input.checked ? '' : 'none';
        // 启动时这个开关如果是关的，悬浮球压根没被创建 —— 只把它 display 回来是不够的
        // （旧版就是这样：打开了开关却没反应，得重启酒馆）
        if (sw4Input.checked && !orbe) {
            try { ensureFloatingUI(); } catch (e) { tfLog('error', 'ui.orb', '补建悬浮球失败: ' + (e && e.message || e)); }
        }
        updateOrbBadge();   // 关掉再打开时，角标状态要跟着回来
    });

    // ===== v2.10.0：面板缩放（表头按钮的第二个入口，状态同一份） =====
    // 位置说明：表头右侧「− 百分比 +」是主入口；这里放一份是为了「找不到按钮时
    // 还能在设置里调」，两边读写同一个 settings.panelZoom。
    const zoomRow = document.createElement('div');
    zoomRow.className = 'tf-btn-row tf-zoom-settings';
    const mkZoomBtn = (text, title, onClick, cls) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'menu_button' + (cls ? ' ' + cls : '');
        b.textContent = text;
        b.title = title;
        b.addEventListener('click', onClick);
        return b;
    };
    const zsLabel = document.createElement('span');
    zsLabel.className = 'tf-zoom-settings-label';
    const syncZsLabel = () => { zsLabel.textContent = tfZoomEff() + '%'; };
    zoomRow.appendChild(mkZoomBtn('−', safeT('缩小面板'), () => { tfStepZoom(-1); syncZsLabel(); }));
    zoomRow.appendChild(mkZoomBtn('100%', safeT('点击恢复 100%'), () => { tfSetZoom(TF_ZOOM_DEFAULT); syncZsLabel(); }, 'tf-zoom-reset'));
    zoomRow.appendChild(mkZoomBtn('+', safeT('放大面板'), () => { tfStepZoom(1); syncZsLabel(); }));
    zoomRow.appendChild(zsLabel);
    syncZsLabel();
    row(span(safeT('面板缩放')), zoomRow);
    // 说明：范围与记忆方式写在这里，省得用户猜
    const zoomHint = document.createElement('div');
    zoomHint.className = 'tf-settings-hint tf-zoom-hint';
    zoomHint.textContent = safeT('范围 80%–140%，默认 100%；会记住上次档位。面板表头右上角的 −/+ 是同一个开关。');
    wrap.appendChild(zoomHint);

    // 打开统计面板按钮
    const openBtnRow = document.createElement('div');
    openBtnRow.className = 'tf-btn-row';    const openBtn = document.createElement('button');
    openBtn.textContent = safeT('打开统计面板');
    openBtn.className = 'menu_button';
    openBtn.addEventListener('click', () => {
        const panel = document.getElementById('token_flow_panel');
        const scrim = document.getElementById('token_flow_panel_scrim');
        const orbe = document.getElementById('token_flow_orb');
        if (panel) {
            panel.style.display = 'flex';
            scrim.style.display = 'block';
            orbe?.classList.add('is-open');
            safeUpdateUI();
        } else {
            // v2.9.7（审查 P3）：showOrb=false 时面板根本没创建，旧版静默跳过 ——
            // 按钮按了没反应像坏了。
            // v2.9.9：改成真的把面板打开（创建 + 直接展开），而不是只建个球让用户
            // 自己去找；悬浮球由 showOrb 决定隐藏与否，这个按钮不改用户的开关，
            // 刷新后按钮照样能用。
            try {
                ensureFloatingUI();
                const p2 = document.getElementById('token_flow_panel');
                const s2 = document.getElementById('token_flow_panel_scrim');
                const o2 = document.getElementById('token_flow_orb');
                if (p2 && s2) {
                    p2.style.display = 'flex';
                    s2.style.display = 'block';
                    o2?.classList.add('is-open');
                    safeUpdateUI();
                } else {
                    tfNotify(safeT('打不开统计面板 —— 请刷新页面重试'));
                }
            } catch (e) {
                tfLog('error', 'ui.panel', '创建统计面板失败: ' + (e?.message || e));
                tfNotify(safeT('打不开统计面板 —— 请刷新页面重试'));
            }
        }
    });
    openBtnRow.appendChild(openBtn);
    wrap.appendChild(openBtnRow);

    // 币种 + 汇率
    row(span(safeT('显示币种')),
        makeInput('tf_currency', 'text', s.displayCurrency, () => {
            s.displayCurrency = document.getElementById('tf_currency').value || '$';
            saveSettingsDebounced(); updateOrbBadge(); updateDashboard();
        }));
    row(span(safeT('汇率 (1 USD = ?)')),
        makeInput('tf_rate', 'number', s.exchangeRate, () => {
            const v = parseFloat(document.getElementById('tf_rate').value);
            if (v > 0) { s.exchangeRate = v; saveSettingsDebounced(); updateOrbBadge(); updateDashboard(); }
        }));

    // 模型价格编辑表
    const table = document.createElement('table');
    table.className = 'tf-price-table';
    const thead = document.createElement('thead');
    thead.innerHTML = '<tr>'
        + '<th>' + safeT('模型') + '</th>'
        + '<th>' + safeT('输入 $/1M') + '</th>'
        + '<th>' + safeT('输出 $/1M') + '</th>'
        + '<th>' + safeT('缓存 $/1M') + '</th>'
        + '<th>' + safeT('按次 $') + '</th>'
        + '<th>' + safeT('倍率 (x)') + '</th>'
        + '<th>' + safeT('别名') + '</th><th></th></tr>';
    table.appendChild(thead);
    const tbody = document.createElement('tbody');

    const renderRows = () => {
        tbody.innerHTML = '';
        s.models.forEach((m, i) => {
            const tr = document.createElement('tr');
            const tdName = document.createElement('td');
            const nameInput = document.createElement('input');
            nameInput.className = 'text_pole tf-name';
            nameInput.value = m.name;
            nameInput.addEventListener('change', () => { m.name = nameInput.value; m.userEdited = true; onPricesChanged(); });
            tdName.appendChild(nameInput);
            tr.appendChild(tdName);

            for (const f of ['input', 'output', 'cached', 'perRequest']) {
                const td = document.createElement('td');
                const inp = document.createElement('input');
                inp.className = 'text_pole tf-num';
                inp.type = 'number';
                inp.step = 'any';
                inp.value = m[f];
                inp.addEventListener('input', () => {
                    const v = parseFloat(inp.value);
                    // v2.9.9：负价/非数字一律当 0，并同步回输入框 —— 否则会出现
                    // 「框里显示 -5、实际按 0 算」这种表里不一
                    const ok = Number.isFinite(v) && v > 0;
                    m[f] = ok ? v : 0;
                    if (!ok && inp.value !== '') inp.value = '0';
                    m.userEdited = true;
                    onPricesChanged();
                });
                td.appendChild(inp);
                tr.appendChild(td);
            }

            // 倍率限制（v1.6.0）：默认 x1，可设为 x0.5/x2 等调整该模型计费成本
            const tdMult = document.createElement('td');
            const multInp = document.createElement('input');
            multInp.className = 'text_pole tf-num';
            multInp.type = 'number';
            multInp.step = 'any';
            multInp.min = '0.01';
            multInp.value = (typeof m.multiplier === 'number' && m.multiplier > 0) ? m.multiplier : 1;
            multInp.title = safeT('倍率限制，默认x1，用于调整计费成本');
            multInp.addEventListener('input', () => {
                const v = parseFloat(multInp.value);
                m.multiplier = (!isNaN(v) && v > 0) ? v : 1;
                m.userEdited = true;
                if (isNaN(v) || v <= 0) multInp.value = 1;
                onPricesChanged();
            });
            tdMult.appendChild(multInp);
            tr.appendChild(tdMult);

            // 别名（v2.2.0）：自动推断不确定时，用它把外部模型名钉到这一档价格
            const tdAlias = document.createElement('td');
            const aliasInp = document.createElement('input');
            aliasInp.className = 'text_pole tf-alias';
            aliasInp.value = m.aliases || '';
            aliasInp.placeholder = safeT('逗号分隔');
            aliasInp.title = safeT('手动指定别名，例如 deepseek-flash, deepseek-chat');
            // 用 change 而不是 input：别名是文本，每敲一个字就全量重算 + 落盘太浪费
            aliasInp.addEventListener('change', () => {
                m.aliases = aliasInp.value;
                m.userEdited = true;
                onPricesChanged();
            });
            tdAlias.appendChild(aliasInp);
            tr.appendChild(tdAlias);

            const tdDel = document.createElement('td');
            const delBtn = document.createElement('button');
            delBtn.textContent = '✕';
            delBtn.className = 'tf-del';
            delBtn.addEventListener('click', () => {
                if (s.models.length <= 1) return;
                // v2.9.9：删掉的要是内置预设，记进 removedPresets —— 否则 getSettings
                // 的「补旗舰」逻辑下一次读取就把它加回来，删除按钮等于没用
                const gone = s.models[i];
                const goneKey = gone && tfCanonicalModel(gone.name);
                const hit = goneKey && PRESET_MODELS.find((p) => tfCanonicalModel(p.name) === goneKey);
                if (hit) {
                    if (!Array.isArray(s.removedPresets)) s.removedPresets = [];
                    const lk = String(hit.name).toLowerCase();
                    if (!s.removedPresets.includes(lk)) s.removedPresets.push(lk);
                }
                s.models.splice(i, 1);
                onPricesChanged(); renderRows();
            });
            tdDel.appendChild(delBtn);
            tr.appendChild(tdDel);
            tbody.appendChild(tr);
        });
    };
    renderRows();
    // v2.9.7：导入会整块替换 s.models —— 设置区这张表的行闭包还握着旧对象
    // （改价落空、✕ 删错行）。把这个重绘入口挂到模块级，导入完成后调用它重建行。
    tfRefreshPriceTableRows = () => {
        try { renderRows(); } catch (e) { tfLog('warn', 'ui.render', '价格表重绘失败: ' + (e?.message || e)); }
    };
    table.appendChild(tbody);
    wrap.appendChild(span(safeT('模型价格表')));
    wrap.appendChild(table);

    const addBtn = document.createElement('button');
    addBtn.textContent = '+' + safeT('添加模型');
    addBtn.className = 'menu_button';
    addBtn.addEventListener('click', () => {
        s.models.push({ name: 'new-model', input: 0, output: 0, cached: 0, perRequest: 0, multiplier: 1, userEdited: true });
        onPricesChanged(); renderRows();
    });
    wrap.appendChild(addBtn);

    // 数据操作
    const btnRow = document.createElement('div');
    btnRow.className = 'tf-btn-row';
    const resetAll = document.createElement('button');
    resetAll.textContent = safeT('清空全部数据');
    resetAll.className = 'menu_button';
    resetAll.addEventListener('click', () => {
        // v2.11.1：清空四块数据且不可恢复，先确认（与「清空调用记录」同一套写法）
        let yes = false;
        try { yes = confirm(safeT('清空全部统计与历史？此操作不可撤销')); } catch { yes = false; }
        if (!yes) return;
        s.stats = structuredClone(defaultSettings.stats);
        s.session = structuredClone(defaultSettings.session);
        // 旧版漏了这几项：总量归零了，但 7 天/30 天/全部视图照样显示全部历史 —— 等于没擦
        s.history = [];
        s.dailyStats = { cost: 0, tokens: 0, req: 0, models: {}, date: _todayStr() };
        s.lastDailyReport = '';
        saveSettingsDebounced(); updateDashboard();
    });
    const resetSession = document.createElement('button');
    resetSession.textContent = safeT('重置会话');
    resetSession.className = 'menu_button';
    resetSession.addEventListener('click', () => {
        s.session = structuredClone(defaultSettings.session);
        saveSettingsDebounced(); updateDashboard();
    });
    btnRow.appendChild(resetAll);
    btnRow.appendChild(resetSession);
    wrap.appendChild(btnRow);

    // ============ v1.1.0 新增配置：预算监控 ============
    const budgetHead = document.createElement('div');
    budgetHead.className = 'tf-writing-title';
    budgetHead.textContent = '💰 ' + safeT('预算监控');
    wrap.appendChild(budgetHead);

    const mkCheck2 = (key, label) => {
        const lab = document.createElement('label');
        lab.className = 'checkbox_label';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!(s[key]);
        cb.addEventListener('change', () => {
            s[key] = cb.checked; saveSettingsDebounced(); updateDashboard();
        });
        lab.append(cb);
        lab.append(document.createTextNode(safeT(label)));
        return lab;
    };

    // 预算开关（嵌套路径 s.budget.enabled）
    const budgetLab = document.createElement('label');
    budgetLab.className = 'checkbox_label';
    const budgetCb = document.createElement('input');
    budgetCb.type = 'checkbox';
    budgetCb.checked = !!(s.budget && s.budget.enabled);
    budgetCb.addEventListener('change', () => {
        s.budget.enabled = budgetCb.checked; saveSettingsDebounced();
        // 旧版只有"取消勾选"才动角标：勾上预算后要等下一次请求才变 "!"，
        // 看着像开关没生效。统一交给 updateOrbBadge 立刻重画。
        clearOrbAlert();
        updateDashboard();
    });
    budgetLab.append(budgetCb);
    budgetLab.append(document.createTextNode(safeT('启用预算预警')));
    row(span(safeT('预算开关')), budgetLab);
    row(span(safeT('今日限额 ($/1M)')),
        makeInput('tf_budget_daily', 'number', s.budget && s.budget.dailyLimit, () => {
            const v = parseFloat(document.getElementById('tf_budget_daily').value);
            s.budget.dailyLimit = Number.isFinite(v) && v > 0 ? v : 0; saveSettingsDebounced(); updateOrbBadge(); updateDashboard();
        }));
    row(span(safeT('月度限额 ($/1M)')),
        makeInput('tf_budget_monthly', 'number', s.budget && s.budget.monthlyLimit, () => {
            const v = parseFloat(document.getElementById('tf_budget_monthly').value);
            s.budget.monthlyLimit = Number.isFinite(v) && v > 0 ? v : 0; saveSettingsDebounced(); updateOrbBadge(); updateDashboard();
        }));

    // ============ v1.1.0 新增配置：上下文监控 ============
    const ctxHead = document.createElement('div');
    ctxHead.className = 'tf-writing-title';
    ctxHead.textContent = '🧠 ' + safeT('上下文监控');
    wrap.appendChild(ctxHead);
    row(span(safeT('上下文窗口 (tokens)')),
        makeInput('tf_ctx_size', 'number', s.contextSize, () => {
            const v = parseInt(document.getElementById('tf_ctx_size').value);
            if (v > 0) { s.contextSize = v; saveSettingsDebounced(); updateDashboard(); }
        }));

    // ============ v1.1.0 新增功能：历史归档配置 + 导出/导入 ============
    const histHead = document.createElement('div');
    histHead.className = 'tf-writing-title';
    histHead.textContent = '🗂 ' + safeT('历史归档');
    wrap.appendChild(histHead);

    // v2.2.0：按日归档改为始终开启（范围统计依赖它），开关已无意义，故移除。
    row(span(safeT('保留天数')),
        makeInput('tf_archive_days', 'number', s.archiveDays, () => {
            const v = parseInt(document.getElementById('tf_archive_days').value);
            if (v > 0) { s.archiveDays = v; saveSettingsDebounced(); }
        }));

    const ioRow = document.createElement('div');
    ioRow.className = 'tf-btn-row';

    const exportBtn = document.createElement('button');
    exportBtn.textContent = safeT('导出数据');
    exportBtn.className = 'menu_button';
    exportBtn.addEventListener('click', () => {
        const payload = { version: 1, exportedAt: Date.now(), settings: s };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = 'sillytoken_backup.json'; a.click();
        URL.revokeObjectURL(url);
    });
    ioRow.appendChild(exportBtn);

    const importBtn = document.createElement('button');
    importBtn.textContent = safeT('导入数据');
    importBtn.className = 'menu_button';
    importBtn.addEventListener('click', () => {
        const fi = document.createElement('input');
        fi.type = 'file'; fi.accept = '.json';
        fi.addEventListener('change', () => {
            const file = fi.files && fi.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
                try {
                    const parsed = JSON.parse(reader.result);
                    if (parsed && parsed.settings) {
                        // 导入是整块覆盖：当前统计与价格表全被换掉，而且没有撤销。
                        // 面板上「导出数据」和「导入数据」就挨着，点错一下数据就没了，
                        // 所以先把「要覆盖什么、覆盖成什么」摆出来让用户确认。
                        const meta = [];
                        if (parsed.exportedAt) {
                            try { meta.push(safeT('备份时间') + ': ' + new Date(parsed.exportedAt).toLocaleString()); } catch { /* 时间戳不可信，忽略 */ }
                        }
                        if (Array.isArray(parsed.settings.models)) meta.push(safeT('价格表条目') + ': ' + parsed.settings.models.length);
                        const ask = (typeof globalThis.confirm === 'function') ? globalThis.confirm : null;
                        if (ask) {
                            const msg = safeT('导入会覆盖当前全部统计与价格设置，且无法撤销。')
                                + '\n\n' + meta.join('\n') + (meta.length ? '\n\n' : '')
                                + safeT('确定继续？');
                            if (!ask(msg)) return;
                        }
                        // 只接受已知字段，并挡掉 __proto__ / constructor —— 导入的 JSON 是不可信输入
                        const incoming = (parsed.settings && typeof parsed.settings === 'object') ? parsed.settings : {};
                        const safeIncoming = {};
                        for (const key of Object.keys(incoming)) {
                            if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
                            if (!Object.prototype.hasOwnProperty.call(defaultSettings, key)) continue;
                            safeIncoming[key] = incoming[key];
                        }
                        Object.assign(extension_settings[MODULE], safeIncoming);
                        // v2.11.3：备份里的时间范围要跟着换过来。renderStatsPanel 只在
                        // 第一次渲染时读一次 statsRange（tfRangeLoaded），不重置的话
                        // 导入完面板还停在旧范围上，看起来像「导入没生效」。
                        tfRangeLoaded = false;
                        // v2.9.9：老备份里没有 removedPresets 时清掉本会话的黑名单 ——
                        // 否则「整块覆盖」之后，之前删过的预设仍不会被补旗舰补回
                        if (!Object.prototype.hasOwnProperty.call(safeIncoming, 'removedPresets')) {
                            delete extension_settings[MODULE].removedPresets;
                        }
                        const imported = getSettings();
                        if (typeof imported.displayCurrency === 'string') imported.displayCurrency = imported.displayCurrency.slice(0, 8);
                        if (!Array.isArray(imported.models)) imported.models = structuredClone(PRESET_MODELS);
                        imported.models = imported.models.filter((m) => m && typeof m === 'object');
                        // v2.9.7：导入子结构做值级归一（数值/枚举），免得一个坏字段
                        // 让配额块静默消失甚至把不可信字符串送进 innerHTML
                        tfNormalizeImportedSettings(imported);
                        recomputeAllCosts(imported);
                        // v2.9.7：导入整块换掉了 s.models —— 旧表格行闭包还握着导入前的
                        // 对象（改价落空、✕ 删错行），管理页草稿还开着会把导入结果整表
                        // 覆盖回去。这里统统作废重画。
                        tfPriceDraft = null;
                        tfBatchOpen = false; tfBatchText = ''; tfBatchResult = null;
                        try { if (typeof tfRefreshPriceTableRows === 'function') tfRefreshPriceTableRows(); } catch { /* 表格未开时跳过 */ }
                        saveSettingsDebounced(); updateDashboard();
                        alert(safeT('导入成功'));
                    } else {
                        alert(safeT('导入失败：需要 SillyToken 导出的 JSON。请确认文件未被改动后重试'));
                    }
                } catch (e) { alert(safeT('导入失败') + ': ' + e.message); }
            };
            reader.readAsText(file);
        });
        fi.click();
    });
    ioRow.appendChild(importBtn);
    wrap.appendChild(ioRow);

    content.appendChild(wrap);
}

function initialize() {
    if (globalThis.__sillyTokenLoaded) return;
    globalThis.__sillyTokenLoaded = true;

    console.log('[SillyToken] initialize() called, readyState:', document.readyState);

    try {
        const settings = getSettings();
        tfConsoleMirror = true;   // 控制台镜像常开；日志本身有环形上限，不会刷屏
        // 旧版本把 RPM 时间戳写进过 settings，升上来会把那坨数据一直带着，清一次
        if (settings.rpm && Array.isArray(settings.rpm.window) && settings.rpm.window.length) {
            settings.rpm.window = [];
            settings.rpm.peak = 0;
        }
        recomputeAllCosts(settings);   // 价格表可能刚被升级或改过，费用从用量重算
        tfLog('info', 'app.init', 'SillyToken v' + TF_VERSION + ' 启动', {
            enabled: settings.enabled, trackExact: settings.trackExact,
            models: settings.models.length, windows: collectCaptureWindows().length,
        });

        // 注入设置面板（带重试，等待扩展设置容器出现）
        let retryCount = 0;
        let injectTimer = null;
        const tryInject = () => {
            if (installSettingsEntry()) return;
            retryCount++;
            if (retryCount > 30) {
                console.error('[SillyToken] settings container not found after 30 retries, giving up');
                return;
            }
            console.log('[SillyToken] retrying injection...', retryCount);
            injectTimer = setTimeout(tryInject, 300);
        };
        tryInject();

        // 挂载悬浮球 + 统计弹层（body 顶层，独立于设置面板）
        if (settings.showOrb !== false) {
            ensureFloatingUI();
        }

        // MutationObserver 兜底：即使重试窗口错过容器出现，这里也能捕获
        let mo = null;
        if (window.MutationObserver) {
            mo = new MutationObserver(() => {
                if (!document.getElementById('token_flow_drawer')) installSettingsEntry();
                if (!document.getElementById('token_flow_orb') && getSettings().showOrb !== false) ensureFloatingUI();
            });
            // 观察 body，等待 settings 容器被构建后注入
            mo.observe(document.body, { childList: true, subtree: true });
        }

        // 安装抓取层（多窗口 + fetch/XHR + 宿主函数，含 iframe）
        if (settings.trackExact) installCaptureLayer();

        // v2.11.0：把历史调用日志读回内存热区 + 按保留策略清理（异步，不阻塞启动）
        tfHydrateCallLog();

        // 事件绑定：优先通过 SILVYTAVERN 全局上下文获取（world-backstage 验证过的模式），
        // 失败则回退到静态 import 的事件源。
        const context = getContext();
        const source = context?.eventSource || eventSource;
        const events = context?.eventTypes || context?.event_types || event_types;

        const on = (ev, handler) => {
            try {
                const tgt = events[ev];
                if (source && tgt) source.on(tgt, handler);
                else console.warn('[SillyToken] missing event binding for', ev);
            } catch (e) { console.warn('[SillyToken] event bind error:', e); }
        };

        // 聊天切换时重新尝试注入设置面板（有时 settings 容器是切换后才挂载的）
        on('CHAT_CHANGED', () => {
            if (!document.getElementById('token_flow_drawer')) tryInject();
            safeUpdateUI();
        });
        on('GENERATION_ENDED', safeUpdateUI);
        on('MESSAGE_RECEIVED', safeUpdateUI);

        console.log('[SillyToken] initialized successfully');
    } catch (e) {
        console.error('[SillyToken] init error:', e);
    }
}

/* ============================================================
 *  v2.1.0 · 运行日志 / 诊断快照 / 价格缺失处理
 *
 *  日志部分借鉴世界书脚本 cache-inspector 的思路：
 *    · 定长环形缓冲，超限丢最旧，不让日志自己撑爆内存
 *    · 写入前做长度截断，避免把整段 prompt 灌进日志
 *    · 暴露 window 上的诊断入口，便于远程排障
 *  但目标设备是鸿蒙平板、没有 DevTools，看不了控制台，
 *  所以日志直接渲染进统计面板，并提供「复制 / 复制诊断 / 清空」。
 * ============================================================ */

const TF_VERSION = '2.11.3';
const TF_LOG_LIMIT = 400;
const TF_LOG_VIEW = 60;
const TF_LOG_STRING_LIMIT = 200;
const tfLogs = [];
let tfConsoleMirror = true;

function tfTruncate(value, limit = TF_LOG_STRING_LIMIT) {
    const str = String(value == null ? '' : value);
    return str.length > limit ? str.slice(0, limit) + '…(' + str.length + ')' : str;
}

// 受限序列化：长字符串截断、长数组截断、函数打标
function tfJson(value) {
    try {
        return JSON.stringify(value, (key, item) => {
            if (typeof item === 'string') return tfTruncate(item, 160);
            if (typeof item === 'function') return '[fn]';
            if (Array.isArray(item) && item.length > 20) return item.slice(0, 20).concat(['…+' + (item.length - 20)]);
            return item;
        });
    } catch { return '[unserializable]'; }
}

function tfLog(level, stage, message, details) {
    const entry = {
        at: new Date().toLocaleTimeString(),
        ms: Date.now(),
        level,
        stage,
        message: tfTruncate(message, 300),
        details: details === undefined ? null : details,
    };
    tfLogs.push(entry);
    if (tfLogs.length > TF_LOG_LIMIT) tfLogs.splice(0, tfLogs.length - TF_LOG_LIMIT);
    if (tfConsoleMirror) {
        try {
            const method = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
            method.call(console, '[SillyToken] ' + stage + ' · ' + entry.message, entry.details || '');
        } catch { /* 控制台不可用就算了 */ }
    }
    return entry;
}

function tfClearLogs() {
    tfLogs.length = 0;
}

function tfLogsToText(max = 200) {
    const take = Math.min(max, tfLogs.length);
    const lines = ['SillyToken 日志 · ' + new Date().toLocaleString() + ' · 共 ' + tfLogs.length + ' 条，导出最近 ' + take + ' 条'];
    for (const entry of tfLogs.slice(-max)) {
        lines.push(entry.at + ' [' + entry.level + '] ' + entry.stage + ' · ' + entry.message
            + (entry.details ? ' ' + tfJson(entry.details) : ''));
    }
    return lines.join('\n');
}

/* ============================================================
 *  v2.11.0 · 调用日志（逐条流水）
 *
 *  链路：finishCapture → tfMakeCallRecord → 内存热区（同步渲染）
 *        → 1s / 20 条批量 → IndexedDB（异步，失败降级为纯内存）
 *
 *  三条边界（别越线）：
 *    · 正文绝不入库：只留 promptMsgs / promptChars 两个数字
 *    · 日志不进 settings：settings.json 会同步/导出/分享，日志里有渠道名与错误摘要
 *    · 写失败不致命：IndexedDB 不可用就只留内存，插件照常工作
 * ============================================================ */

const TF_CALL_LOG_PAGE = 50;
let tfCallLogHot = [];         // 内存热区：渲染永远同步读它
let tfCallLogDirty = [];       // 待落盘队列
let tfCallLogTimer = null;
let tfCallLogHydrated = false;
let tfCallLogStoreOk = null;   // null=未知 true=可写 false=不可用
let tfCallLogStoreWarned = false;
let tfCallLogFlushFails = 0;   // 连续写入失败次数（v2.11.3：失败重试的预算）
let tfCallLogSub = 'calls';    // 'calls' | 'runtime'
let tfCallLogFilter = 'all';   // all | ok | error | estimated
let tfCallLogPage = 1;
let tfCallLogLastUiAt = 0;
let tfCallLogPushCount = 0;

/** 读配置并收口：settings 里的 callLog 可能被手改成字符串/负数 */
function tfCallLogConfig(s) {
    const raw = (s && s.callLog && typeof s.callLog === 'object') ? s.callLog : {};
    const cfg = Object.assign({}, TF_CALL_LOG_DEFAULTS, raw);
    cfg.enabled = cfg.enabled !== false;
    const days = Number(cfg.retentionDays);
    const max = Number(cfg.maxEntries);
    cfg.retentionDays = (Number.isFinite(days) && days > 0) ? Math.min(3650, Math.round(days)) : TF_CALL_LOG_DEFAULTS.retentionDays;
    cfg.maxEntries = (Number.isFinite(max) && max > 0) ? Math.min(200000, Math.round(max)) : TF_CALL_LOG_DEFAULTS.maxEntries;
    cfg.hotLimit = TF_CALL_LOG_DEFAULTS.hotLimit;
    return cfg;
}

/**
 * 把一条 capture 结算成日志记录。
 * 白名单构造（绝不 {...capture} 展开）—— capture.messages 是真实 prompt 快照，
 * 一旦展开就会把正文带进日志。
 */
function tfMakeCallRecord(capture, opts = {}) {
    const meta = opts.meta || {};
    const usage = opts.usage || null;
    const startedAt = Number(capture.at) || 0;
    const endedAt = Number(capture.endedAt) || 0;
    const duration = (startedAt > 0 && endedAt > 0) ? Math.max(0, endedAt - startedAt) : 0;
    const modelRaw = tfCallLogModelName(capture.model);

    let channel = null;
    try {
        const rules = tfChannelRules(getSettings());
        channel = (capture.source && rules[capture.source]) ? rules[capture.source] : null;
    } catch { channel = null; }

    let httpStatus = null;
    if (meta.httpStatus != null) httpStatus = Number(meta.httpStatus);
    else if (capture.httpStatus != null) httpStatus = Number(capture.httpStatus);
    if (!Number.isFinite(httpStatus)) httpStatus = null;

    const claim = capture.claimable ? (capture.claimed ? 'claimed' : 'host-only') : 'direct';

    return {
        id: String(capture.id || ('tf_' + endedAt + '_' + (++tfCallLogPushCount))),
        startedAt,
        endedAt,
        durationMs: duration,
        ttftMs: (capture.ttftMs != null && Number.isFinite(Number(capture.ttftMs))) ? Number(capture.ttftMs) : null,
        modelRaw,
        modelKey: tfCanonicalModel(modelRaw),
        sourceKey: capture.source ? String(capture.source).slice(0, 80) : null,
        channel: channel ? String(channel).slice(0, 24) : null,
        stream: !!capture.stream,
        in: usage ? tfNum(usage.in) : tfNum(opts.inTok),
        out: usage ? tfNum(usage.out) : tfNum(opts.outTok),
        cached: usage ? tfNum(usage.cached) : tfNum(opts.cachedTok),
        estimated: !!opts.estimated,
        requests: 1,
        costUsd: Number(opts.costUsd || 0),
        status: opts.status || 'ok',
        httpStatus,
        errorCode: meta.errorCode ? String(meta.errorCode).slice(0, 32) : null,
        errorSummary: opts.reason ? tfCallLogRedact(opts.reason) : (meta.errorSummary ? tfCallLogRedact(meta.errorSummary) : ''),
        digest: capture.digest || '',
        promptMsgs: Array.isArray(capture.messages) ? capture.messages.length : 0,
        promptChars: tfNum(capture.promptChars),
        responseChars: tfNum(opts.responseChars),
        layer: capture.layer || 'fetch',
        claim,
        appVersion: TF_VERSION,
    };
}

/** 写热区 + 排队落盘。单条成本是「一次 push」，不碰 settings、不触发重绘 */
function tfPushCallRecord(rec) {
    if (!rec) return;
    let cfg = null;
    try { cfg = tfCallLogConfig(getSettings()); } catch { cfg = TF_CALL_LOG_DEFAULTS; }
    if (!cfg.enabled) return;

    tfCallLogPushCount += 1;
    tfCallLogHot.push(rec);
    if (tfCallLogHot.length > cfg.hotLimit) tfCallLogHot.splice(0, tfCallLogHot.length - cfg.hotLimit);

    tfCallLogDirty.push(rec);
    tfScheduleCallLogFlush(tfCallLogDirty.length >= 20 ? 0 : 1000);

    // 只有当「记录」页正开着时才重绘，且 1.5s 内最多一次 —— 绝不给统计页添负担
    if (tfManageTab === 'log') {
        const now = Date.now();
        if (now - tfCallLogLastUiAt > 1500) { tfCallLogLastUiAt = now; safeUpdateUI(); }
    }
}

function tfScheduleCallLogFlush(delay = 1000) {
    // v2.11.3：旧版「已经有定时器就直接 return」，于是「攒够 20 条立刻写」永远不生效 ——
    // 第一条排了 1 秒，后面再急也得等满。要求更早时重排一次。
    if (tfCallLogTimer) {
        if (delay > 0) return;
        clearTimeout(tfCallLogTimer);
        tfCallLogTimer = null;
    }
    tfCallLogTimer = setTimeout(() => { tfCallLogTimer = null; tfFlushCallLog(); }, delay);
}

function tfFlushCallLog() {
    const batch = tfCallLogDirty.splice(0, tfCallLogDirty.length);
    if (!batch.length) return Promise.resolve();
    return tfCallLogAppend(batch).then((ok) => {
        tfCallLogStoreOk = !!ok;
        if (ok) { tfCallLogFlushFails = 0; return; }
        // v2.11.3：写失败要把这批放回队首、过几秒再试。
        // 旧版直接丢掉 —— 数据库一时不可用（另一个标签页占着、页面被后台冻结）时，
        // 这段记录就永久消失，而内存热区里还显示着，看起来像「写成功了」。
        if (tfCallLogFlushFails < 3 && tfCallLogDirty.length < 5000) {
            tfCallLogDirty.unshift(...batch);
            tfCallLogFlushFails += 1;
            tfScheduleCallLogFlush(4000);
        }
        if (!tfCallLogStoreWarned) {
            tfCallLogStoreWarned = true;
            tfLog('warn', 'calllog.write', '调用日志写不进本机数据库，本次只保留在内存里');
        }
    }).catch(() => {
        tfCallLogStoreOk = false;
        // 抛错也走同一条重试路径，别让异常分支把数据吞掉
        if (tfCallLogFlushFails < 3 && tfCallLogDirty.length < 5000) {
            tfCallLogDirty.unshift(...batch);
            tfCallLogFlushFails += 1;
            tfScheduleCallLogFlush(4000);
        }
    });
}

/** 启动时把历史日志读回热区（异步，不阻塞初始化） */
function tfHydrateCallLog() {
    if (tfCallLogHydrated) return;
    tfCallLogHydrated = true;
    let cfg = null;
    try { cfg = tfCallLogConfig(getSettings()); } catch { cfg = TF_CALL_LOG_DEFAULTS; }
    if (!cfg.enabled) return;

    tfCallLogLoadRecent(cfg.hotLimit).then((rows) => {
        if (!Array.isArray(rows)) { tfCallLogStoreOk = false; return; }
        tfCallLogStoreOk = true;
        if (!rows.length) return;
        const seen = new Set(tfCallLogHot.map((r) => r && r.id));
        const merged = rows.filter((r) => r && r.id && !seen.has(r.id)).concat(tfCallLogHot);
        merged.sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0));
        tfCallLogHot = merged.slice(0, cfg.hotLimit);
        if (tfManageTab === 'log') safeUpdateUI();
    }).catch(() => { tfCallLogStoreOk = false; });

    tfCallLogPrune(cfg.retentionDays, cfg.maxEntries).then((n) => {
        if (n > 0) tfLog('info', 'calllog.prune', '按保留策略清理了 ' + n + ' 条旧日志');
    }).catch(() => {});
}

function tfClearCallLog() {
    tfCallLogHot = [];
    tfCallLogDirty.length = 0;
    return tfCallLogClear().catch(() => false);
}

/** 当前筛选后的记录（新 → 旧） */
function tfCallLogFiltered() {
    const all = tfCallLogHot.slice().sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0));
    if (tfCallLogFilter === 'estimated') return all.filter((r) => r && r.estimated);
    if (tfCallLogFilter === 'error') return all.filter((r) => r && r.status !== 'ok');
    if (tfCallLogFilter === 'ok') return all.filter((r) => r && r.status === 'ok');
    return all;
}

function tfWindowHref(win) {
    try { return win.location?.href || '(no-href)'; } catch { return '(cross-origin)'; }
}

// 世界书脚本里 __wbmCacheInspectorDiagnostics() 的对应物
function tfDiagnostics() {
    let s = null;
    try { s = getSettings(); } catch { s = null; }

    const windows = collectCaptureWindows().map((win) => {
        let state = null;
        try { state = win.__sillyTokenPatch || null; } catch { state = null; }
        let fetchIsOutermost = false;
        try { fetchIsOutermost = !!state?.patchedFetch && win.fetch === state.patchedFetch; } catch { fetchIsOutermost = false; }
        let xhrIsOutermost = false;
        try { xhrIsOutermost = !!state?.patchedXHR && win.XMLHttpRequest === state.patchedXHR; } catch { xhrIsOutermost = false; }
        return {
            href: tfWindowHref(win),
            fetch: !!state?.patchedFetch,
            fetchIsOutermost,
            xhr: !!state?.patchedXHR,
            xhrIsOutermost,
            hostFunctions: (state?.hostPatches || []).map((p) => p.key),
        };
    });

    return {
        version: TF_VERSION,
        at: new Date().toISOString(),
        windows,
        capture: {
            seen: CAPTURE_STATS.seen,
            recorded: CAPTURE_STATS.recorded,
            estimated: CAPTURE_STATS.estimated,
            missed: CAPTURE_STATS.missed,
            lastMissed: CAPTURE_STATS.lastMissed.slice(-5),
        },
        totals: s ? {
            costUsd: s.stats?.totalCost || 0,
            tokens: s.stats?.totalTokens || 0,
            requests: s.stats?.totalRequests || 0,
        } : null,
        unpricedModels: s ? [...new Set(collectUnpricedModels(s).map((m) => m.name))] : [],
    };
}

// 把不可信字符串插进 innerHTML 之前先转义
function tfEscapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function tfCopy(text, okMessage) {
    try {
        if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(text)
                .then(() => globalThis.Toast?.system?.(okMessage))
                .catch(() => fallbackCopy(text));
            return;
        }
    } catch { /* 落到兜底 */ }
    fallbackCopy(text);
}

/* ============================================================
 *  价格缺失：「一开始没写价格 → 就不算钱」的补救
 *
 *  两个动作：
 *    1) 让缺失可见 —— 面板顶部警告条 + 模型明细行标注
 *    2) 让费用可追溯重算 —— 每个模型桶都保留了 in/out/cached/req，
 *       所以费用是从用量推导的，随时可以用新价格重算，
 *       不是记下来就固定死。今日与历史归档同样保存了按模型用量。
 * ============================================================ */

function priceHasValue(price) {
    if (!price) return false;
    // v2.9.7：改成「非零即有价值」—— 旧判据 >0 会把「全负价」判成未定价，
    // 界面列它未定价、重算却按负价扣钱，两处口径不一致。
    // v2.9.9：判据统一走 tfNum —— NaN/Infinity/负价都在 getSettings/getPriceFor
    // 里被归一为 0，所以这里等价于「有一个正的单价」，负价不会再扣出负金额。
    return TF_PRICE_FIELDS.some((field) => tfNum(price[field]) > 0);
}

/** 用量已经记下、但没有任何可用单价的模型 —— 这些模型的费用目前是 0 */
function collectUnpricedModels(s) {
    const out = [];
    const seen = new Set();
    const sources = [s?.['stats']?.models, s?.['session']?.models];
    // 历史也要扫：旧版只看 stats/session，历史里的未定价模型永远不会被提示
    if (Array.isArray(s?.history)) for (const rec of s.history) if (rec && rec.models) sources.push(rec.models);
    for (const models of sources) {
        for (const [key, m] of Object.entries(models || {})) {
            if (!m || seen.has(key)) continue;
            if (priceHasValue(getPriceFor(s, key))) continue;
            seen.add(key);
            out.push({
                name: key,
                tokens: tfNum(m.in) + tfNum(m.out) + tfNum(m.cached),
                req: tfNum(m.req),
            });
        }
    }
    return out;
}

/** 一键把缺价格的模型补进价格表（单价留 0 等用户填，填完历史费用自动重算） */
function addMissingPrices(s) {
    const names = [...new Set(collectUnpricedModels(s).map((m) => m.name))];
    let added = 0;
    for (const name of names) {
        const exists = s.models.some((m) => String(m.name).toLowerCase() === String(name).toLowerCase());
        if (exists) continue;
        s.models.push({ name, input: 0, output: 0, cached: 0, perRequest: 0, multiplier: 1, userEdited: true });
        added += 1;
    }
    recomputeAllCosts(s);
    saveSettingsDebounced();
    tfLog('info', 'price.addMissing', '补入 ' + added + ' 个模型到价格表，填好单价后历史费用会自动重算', { added, names });
    safeUpdateUI();
    return added;
}

/** 用当前价格表重算一桶模型的费用 */
function recomputeBucketCost(s, models) {
    let total = 0;
    for (const [key, m] of Object.entries(models || {})) {
        // v2.9.7：类型防护——导入的 stats.models 值可能是数字/字符串，
        // 旧版在严格模式下给原始值赋属性会抛 TypeError（半导入）
        if (!m || typeof m !== 'object') continue;
        // v2.9.9：就地归一存储值（不换对象），把导入/手改带来的脏数字修回真值，
        // 以后图表明细不会再出现 $NaN。归一在重算时顺带完成，不需要单独的迁移。
        m.in = tfNum(m.in);
        m.out = tfNum(m.out);
        m.cached = tfNum(m.cached);
        m.req = tfNum(m.req);
        const price = getPriceFor(s, key);
        // v2.9.7：保护放宽到「整条价格全 0」—— 一键补入的 0 价条目也算精确命中，
        // 旧版保护只认 matchedBy==='none'，于是补价立刻把已记录费用显示清零
        // （可恢复但很吓人）。四层桶与 sources 子桶同步保护。
        const usable = price && price.matchedBy !== 'none' && priceHasValue(price);
        if (!usable) {
            // 没有可用价格时保留原值：旧版会把它重算成 0，
            // 于是删一条价格就能让历史成本静默归零
            m.cost = tfNum(m.cost);
            total += m.cost;
            continue;
        }
        const cost = calcCost(s, key, m.in, m.out, m.cached, m.req);
        m.cost = cost.usd;
        // v2.9.7 渠道修复 1a：按渠道视图直接读 sources 子桶的 cost，
        // 旧版只回写模型桶 —— 补价后子桶留着旧价，渠道合计 ≠ 页头合计。
        if (m.sources && typeof m.sources === 'object') {
            for (const sub of Object.values(m.sources)) {
                if (!sub || typeof sub !== 'object') continue;
                sub.in = tfNum(sub.in);
                sub.out = tfNum(sub.out);
                sub.cached = tfNum(sub.cached);
                sub.req = tfNum(sub.req);
                sub.cost = calcCost(s, key, sub.in, sub.out, sub.cached, sub.req).usd;
            }
        }
        total += cost.usd;
    }
    return total;
}

/** 全量重算：累计 / 会话 / 今日 / 历史归档（历史里没存按模型用量的旧条目保持原值） */
function recomputeAllCosts(s) {
    for (const bucketName of ['stats', 'session']) {
        const bucket = s[bucketName];
        if (!bucket || !bucket.models) continue;
        bucket.totalCost = recomputeBucketCost(s, bucket.models);
    }
    if (s.dailyStats && s.dailyStats.models) {
        s.dailyStats.cost = recomputeBucketCost(s, s.dailyStats.models);
    }
    if (Array.isArray(s.history)) {
        for (const rec of s.history) {
            if (rec && rec.models) rec.cost = recomputeBucketCost(s, rec.models);
        }
    }
    return s;
}

function onPricesChanged() {
    const s = getSettings();
    recomputeAllCosts(s);
    saveSettingsDebounced();
    safeUpdateUI();
}

/* ============================================================
 *  v2.9.0 · 统一管理页（统计面板内「统计 / 管理」双页签）
 *  - 模型价格：卡片式编辑，先标记、点「保存并重算」才落账（可随时放弃）
 *  - 批量粘贴：行文本（名称, 输入, 输出, 缓存[, 按次, 倍率]）或 JSON 数组
 *  - 待定价清单：用过的但没单价的模型，开箱即填
 *  - 渠道子页：官方预填 + 自建渠道；口径 = 酒馆 API 类型或转口 origin
 *  UI 遵循 sillytavern-embedded-ui 规范：语义结构、响应式、≥44px 触控目标
 *  ============================================================ */

// 酒馆请求体 chat_completion_source 的取值（SillyTavern release 源码逐字核对）
const TF_SOURCE_OPTIONS = [
    { v: 'makersuite', label: 'Google（AI Studio）' },
    { v: 'vertexai', label: 'Google（Vertex AI）' },
    { v: 'openai', label: 'OpenAI 官方' },
    { v: 'claude', label: 'Anthropic 官方' },
    { v: 'deepseek', label: 'DeepSeek 官方' },
    { v: 'openrouter', label: 'OpenRouter' },
    { v: 'zai', label: '智谱（GLM）' },
    { v: 'moonshot', label: 'Moonshot（Kimi）' },
    { v: 'mistralai', label: 'Mistral' },
    { v: 'xai', label: 'xAI' },
    { v: 'groq', label: 'Groq' },
    // v2.9.1：官方协议 + 反向代理（公益站常见接法）—— 按反代地址的 origin 分辨
    { v: 'proxy', label: '反代地址（官方协议走中转）' },
];

// 系统预填的官方渠道（可改可删）
const TF_BUILTIN_CHANNELS = [
    { name: 'Google', sources: ['makersuite', 'vertexai'] },
    { name: 'DeepSeek', sources: ['deepseek'] },
    { name: 'OpenAI', sources: ['openai'] },
    { name: 'Anthropic', sources: ['claude'] },
    { name: 'OpenRouter', sources: ['openrouter'] },
];

let tfManageTab = 'stats';    // 'stats' | 'manage'
let tfManageSub = 'models';   // 'models' | 'channels'
let tfPriceDraft = null;      // 价格草稿（s.models 深拷贝）；null = 无未保存编辑
let tfRefreshPriceTableRows = null;   // v2.9.7：设置区价格表的重绘入口（导入后调用）
let tfManageQuery = '';
let tfManageOnlyUnpriced = false;
let tfBatchOpen = false;
let tfBatchText = '';
let tfBatchResult = null;     // { ok: [{name,...}], bad: ['原行'] }
let tfNewChannelOpen = false; // 自建渠道表单开合

function tfSourceOptions() {
    return TF_SOURCE_OPTIONS.filter((o) => o.label);
}

function tfIsBuiltinChannel(c) {
    return TF_BUILTIN_CHANNELS.some((b) => b.name === c.name);
}

/** 把渠道规则排成 map：口径 -> 渠道名。先定义的优先（renderGroupTable 用它） */
function tfChannelRules(s) {
    const map = {};
    for (const c of (s.channels || [])) {
        for (const src of (c.sources || [])) {
            if (src && map[src] === undefined) map[src] = c.name;
        }
    }
    return map;
}

function tfChannelOfSource(s, sourceKey) {
    const rules = tfChannelRules(s);
    if (sourceKey && rules[sourceKey] !== undefined) return rules[sourceKey];
    return null;   // 允许返回空串渠道名；null = 未归类
}

function tfPriceBadge(s, name) {
    const p = getPriceFor(s, name);
    const map = { exact: ['精确定价', 'ok'], alias: ['别名匹配', 'ok'], ambiguous: ['多个候选（建议设别名）', 'warn'],
                  fuzzy: ['模糊推断', 'warn'], none: ['未设单价', 'warn'] };
    const m = map[p && p.matchedBy] || ['未设单价', 'warn'];
    return { text: m[0], tone: m[1] };
}

/* ---------- 管理页：模型价格子页 ---------- */

function renderManagePage(container, s) {
    const page = document.createElement('div');
    page.className = 'tf-manage';
    const subbar = document.createElement('div');
    subbar.className = 'tf-subtabs';
    for (const sub of [['models', '模型价格'], ['catalog', '厂商目录'], ['channels', '渠道']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'tf-subtab-btn' + (tfManageSub === sub[0] ? ' active' : '');
        b.setAttribute('aria-pressed', String(tfManageSub === sub[0]));
        b.textContent = safeT(sub[1]);
        b.addEventListener('click', () => { if (tfManageSub !== sub[0]) { tfManageSub = sub[0]; safeUpdateUI(); } });
        subbar.appendChild(b);
    }
    page.appendChild(subbar);

    if (tfManageSub === 'channels') {
        renderChannelsSub(page, s);
    } else if (tfManageSub === 'catalog') {
        // 目录子页单独包一层 .tf-cat-root：搜索/筛选/导入预览只重绘这块，整页不闪
        const root = document.createElement('div');
        root.className = 'tf-cat-root';
        page.appendChild(root);
        renderCatalogSub(root, s);
    } else {
        renderModelsSub(page, s);
    }
    container.appendChild(page);
}

function tfEnsureDraft(s) {
    if (!tfPriceDraft) {
        tfPriceDraft = (s.models || []).map((m) => Object.assign({}, m));
    }
    return tfPriceDraft;
}

function renderModelsSub(container, s) {
    const draft = tfEnsureDraft(s);

    // 工具行：搜索 + 只看未定价 + 批量粘贴
    const toolbar = document.createElement('div');
    toolbar.className = 'tf-manage-toolbar';
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'text_pole tf-search';
    search.placeholder = safeT('搜索模型名…');
    search.setAttribute('aria-label', safeT('搜索模型名'));
    search.value = tfManageQuery;
    search.addEventListener('input', () => {
        tfManageQuery = search.value;
        tfRerenderModelList(container, s, draft);
    });
    toolbar.appendChild(search);

    const unpricedToggle = document.createElement('label');
    unpricedToggle.className = 'tf-check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = tfManageOnlyUnpriced;
    cb.addEventListener('change', () => { tfManageOnlyUnpriced = cb.checked; tfRerenderModelList(container, s, draft); });
    unpricedToggle.appendChild(cb);
    unpricedToggle.appendChild(document.createTextNode(' ' + safeT('只看未定价')));
    toolbar.appendChild(unpricedToggle);

    const batchBtn = document.createElement('button');
    batchBtn.textContent = safeT('批量粘贴');
    batchBtn.className = 'menu_button menu_button_icon';
    batchBtn.addEventListener('click', () => { tfBatchOpen = !tfBatchOpen; tfBatchResult = null; tfRerenderModelList(container, s, draft); });
    toolbar.appendChild(batchBtn);
    container.appendChild(toolbar);

    // 待定价清单（数据来自已保存的 s，不跟草稿走）
    const missing = collectUnpricedModels(s);
    if (missing.length) {
        const pend = document.createElement('div');
        pend.className = 'tf-pending';
        const pendHead = document.createElement('div');
        pendHead.className = 'tf-pending-head';
        pendHead.textContent = '⚠ ' + safeT('用过但没设单价') + '（' + missing.length + '）· ' + safeT('费用暂记 0');
        pend.appendChild(pendHead);
        const pendAdd = tfButton(safeT('全部补入下方列表'), () => {
            for (const m of missing) {
                const exists = draft.some((d) => String(d.name).toLowerCase() === m.name.toLowerCase());
                if (!exists) draft.push({ name: m.name, input: 0, output: 0, cached: 0, perRequest: 0, multiplier: 1, userEdited: true });
            }
            tfRerenderModelList(container, s, draft);
            safeUpdateUI();
        }, 'tf-diag-btn');
        pend.appendChild(pendAdd);
        for (const m of missing.slice(0, 8)) {
            const row = document.createElement('div');
            row.className = 'tf-pending-row';
            row.textContent = m.name + ' · ' + fmtTokens(m.tokens) + ' tok · ' + m.req + safeT('次');
            pend.appendChild(row);
        }
        container.appendChild(pend);
    }

    // 批量粘贴区
    if (tfBatchOpen) {
        const box = document.createElement('div');
        box.className = 'tf-batch';
        const ta = document.createElement('textarea');
        ta.className = 'text_pole tf-batch-ta';
        ta.rows = 6;
        ta.placeholder = safeT('一行一个模型：名称, 输入, 输出, 缓存[, 按次, 倍率]\n或粘贴 JSON 数组');
        ta.setAttribute('aria-label', safeT('批量粘贴模型价格'));
        ta.value = tfBatchText;
        ta.addEventListener('input', () => { tfBatchText = ta.value; });
        box.appendChild(ta);
        const row = document.createElement('div');
        row.className = 'tf-btn-row';
        const preview = tfButton(safeT('解析预览'), () => {
            tfBatchResult = tfParseBatch(textSplitLines(ta.value));
            tfRerenderModelList(container, s, draft);
        }, 'tf-diag-btn');
        row.appendChild(preview);
        box.appendChild(row);
        if (tfBatchResult) {
            const res = document.createElement('div');
            res.className = 'tf-batch-result';
            res.textContent = safeT('可导入 {n} 条，无法解析 {m} 行（显示原名，可改后重试）')
                .replace('{n}', String(tfBatchResult.ok.length)).replace('{m}', String(tfBatchResult.bad.length));
            box.appendChild(res);
            for (const bad of tfBatchResult.bad.slice(0, 3)) {
                const badRow = document.createElement('div');
                badRow.className = 'tf-batch-bad';
                badRow.textContent = '✕ ' + bad;
                box.appendChild(badRow);
            }
        }
        const applyRow = document.createElement('div');
        applyRow.className = 'tf-btn-row';
        applyRow.appendChild(tfButton(safeT('并入下方列表（覆盖同名单价）'), () => {
            if (!tfBatchResult || !tfBatchResult.ok.length) { tfNotify(safeT('请先解析预览')); return; }
            for (const r of tfBatchResult.ok) {
                const hit = draft.find((d) => String(d.name).toLowerCase() === r.name.toLowerCase());
                if (hit) { hit.input = r.input; hit.output = r.output; hit.cached = r.cached; hit.perRequest = r.perRequest; hit.multiplier = r.multiplier; }
                else draft.push(Object.assign({}, r));
            }
            tfBatchOpen = false; tfBatchText = ''; tfBatchResult = null;
            tfRerenderModelList(container, s, draft);
        }, 'tf-diag-btn'));
        box.appendChild(applyRow);
        container.appendChild(box);
    }

    // 模型列表
    const list = document.createElement('div');
    list.className = 'tf-model-list';
    list.id = 'tf_model_manage_list';
    container.appendChild(list);
    tfFillModelList(list, s, draft);

    // 底部保存条
    const footer = document.createElement('div');
    footer.className = 'tf-manage-footer';
    const hint = document.createElement('span');
    hint.className = 'tf-dirty-hint';
    hint.textContent = safeT('编辑未保存 —— 点「保存并重算」才落账');
    footer.appendChild(hint);
    footer.appendChild(tfButton(safeT('放弃编辑'), () => {
        tfPriceDraft = null;
        safeUpdateUI();
    }, 'tf-diag-btn'));
    footer.appendChild(tfButton(safeT('保存并重算'), () => {
        // v2.9.9：草稿里被删掉的内置预设要记进 removedPresets，否则保存后
        // getSettings 的「补旗舰」逻辑会把它加回来（设置区 ✕ 那条路径已在删除时记录）
        const prev = Array.isArray(s.models) ? s.models : [];
        const draft = Array.isArray(tfPriceDraft) ? tfPriceDraft : [];
        const canon = (arr) => new Set(arr.filter((m) => m && m.name).map((m) => tfCanonicalModel(m.name)));
        const prevSet = canon(prev);
        const draftSet = canon(draft);
        for (const p of PRESET_MODELS) {
            const key = String(p.name).toLowerCase();
            if (prevSet.has(tfCanonicalModel(p.name)) && !draftSet.has(tfCanonicalModel(p.name))) {
                if (!Array.isArray(s.removedPresets)) s.removedPresets = [];
                if (!s.removedPresets.includes(key)) s.removedPresets.push(key);
            }
        }
        s.models = tfPriceDraft;
        tfPriceDraft = null;
        tfManageOnlyUnpriced = false;
        // v2.9.9：草稿保存后，设置区那张价格表的行闭包还握着草稿之前的对象
        // （点保存等于把 s.models 换成了一批副本）—— 不重绘的话，那几行改价会写进
        // 孤儿对象、✕ 还会按旧索引删错行。这里必须重建一次行。
        try { if (typeof tfRefreshPriceTableRows === 'function') tfRefreshPriceTableRows(); } catch { /* 表格没渲染时跳过 */ }
        onPricesChanged();
        tfNotify(safeT('已保存，费用已按新价格重算'));
    }));
    container.appendChild(footer);
}

function textSplitLines(text) {
    return String(text || '').split(/\r?\n/);
}

function tfParseBatch(lines) {
    const ok = [];
    const bad = [];
    let jsonItems = null;
    const joined = lines.join('\n').trim();
    if (joined.startsWith('[')) {
        try {
            const parsed = JSON.parse(joined);
            if (Array.isArray(parsed)) jsonItems = parsed;
        } catch { jsonItems = null; }
        if (!jsonItems) { bad.push('(JSON 解析失败)'); }
    }
    if (jsonItems) {
        for (const it of jsonItems) {
            if (!it || typeof it !== 'object') { bad.push(String(it)); continue; }
            const name = String(it.name || it.model || '').trim();
            if (!name) { bad.push(JSON.stringify(it).slice(0, 60)); continue; }
            // OpenRouter pricing.prompt/completion 是 $/token，换算成 $/1M
            let input = tfNumOf(it.input ?? it.input_price ?? (it.pricing ? Number(it.pricing.prompt) * 1e6 : 0));
            let output = tfNumOf(it.output ?? it.output_price ?? (it.pricing ? Number(it.pricing.completion) * 1e6 : 0));
            let cached = tfNumOf(it.cached ?? it.cache_price ?? (it.pricing ? Number(it.pricing.input_cache_read || 0) * 1e6 : 0));
            if (Number.isNaN(input) || Number.isNaN(output) || Number.isNaN(cached)) { bad.push(name + '（价格字段不可解析）'); continue; }
            ok.push({ name, input, output, cached, perRequest: tfNumOf(it.perRequest || it.per_request || 0), multiplier: tfNumOf(it.multiplier || 1) || 1, userEdited: true });
        }
    } else if (!bad.length) {
        for (const raw of lines) {
            const line = String(raw).trim();
            if (!line) continue;
            // v2.9.7（审查第 4 条）：千分位检测必须在切列**之前** ——
            // 按「数字,数字3位」形态找原始行，切完列就再也拼不回了
            if (/\d,\d{3}(\.\d+)?/.test(line)) {
                bad.push(line + '（检测到千分位逗号 —— 请把 1,250.00 写成 1250.00 再粘）');
                continue;
            }
            const cells = line.split(/[,，\t;；]/).map((c) => c.trim());
            const name = cells[0];
            if (!name) { bad.push(line); continue; }
            if (cells.length > 7) { bad.push(line + '（列数超过 7 —— 名称+6 个价格数值已是上限）'); continue; }
            const nums = cells.slice(1).map(tfNumOf);
            if (nums.length < 3 || nums.slice(0, 3).some((n) => Number.isNaN(n))) { bad.push(line); continue; }
            ok.push({ name, input: nums[0], output: nums[1], cached: nums[2],
                      perRequest: nums[3] || 0, multiplier: tfNumOf(nums[4]) || 1, userEdited: true });
        }
    }
    return { ok, bad };
}

function tfNumOf(v) {
    if (v === undefined || v === null || v === '') return 0;
    const n = parseFloat(String(v).replace(/[$￥,]/g, ''));
    return Number.isFinite(n) ? n : NaN;
}

function tfRerenderModelList(container, s, draft) {
    const list = document.getElementById('tf_model_manage_list');
    if (list) tfFillModelList(list, s, draft);
}

function tfFillModelList(list, s, draft) {
    list.innerHTML = '';
    const q = tfManageQuery.trim().toLowerCase();
    const rows = [];
    for (const m of draft) {
        const badge = tfPriceBadge(s, m.name);
        if (q && String(m.name).toLowerCase().indexOf(q) === -1) continue;
        if (tfManageOnlyUnpriced && badge.tone !== 'warn') continue;
        rows.push({ m, badge });
    }
    // 未定价的自动排前面，便于先处理这些卡片
    rows.sort((a, b) => (a.badge.tone === 'warn' ? -1 : 1) - (b.badge.tone === 'warn' ? -1 : 1));
    if (!rows.length) {
        const empty = document.createElement('div');
        empty.className = 'tf-writing-hint';
        // v2.11.1：同一句空态原来同时服务「搜索没结果」和「价表真空」两种情况，
        // 用户不知道是自己搜错了还是真的没数据 —— 按场景分开写，并给出下一步
        empty.textContent = q
            ? safeT('没有匹配「{q}」的模型，清空搜索看全部').replace('{q}', q)
            : safeT('价格表是空的：点上方「＋添加模型」或「批量粘贴」开始');
        list.appendChild(empty);
        return;
    }

    for (const { m, badge } of rows) {
        const card = document.createElement('div');
        card.className = 'tf-model-card' + (badge.tone === 'warn' ? ' warn' : '');
        const head = document.createElement('div');
        head.className = 'tf-model-card-head';
        const nameInp = document.createElement('input');
        nameInp.className = 'text_pole tf-card-name';
        nameInp.setAttribute('aria-label', safeT('模型名'));
        nameInp.value = String(m.name ?? '');
        nameInp.addEventListener('input', () => { m.name = nameInp.value; m.userEdited = true; });
        head.appendChild(nameInp);
        const b = document.createElement('span');
        b.className = 'tf-card-badge' + (badge.tone === 'warn' ? ' warn' : '');
        b.textContent = badge.text;
        head.appendChild(b);
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'tf-del';
        del.textContent = '✕';
        del.title = safeT('删除这个模型');
        del.addEventListener('click', () => {
            const idx = draft.indexOf(m);
            if (idx >= 0) draft.splice(idx, 1);
            tfRerenderModelList(list.closest('.tf-manage'), s, draft);
        });
        head.appendChild(del);
        card.appendChild(head);

        const grid = document.createElement('div');
        grid.className = 'tf-card-grid';
        const fields = [['input', '输入 $/1M'], ['output', '输出 $/1M'], ['cached', '缓存 $/1M'], ['perRequest', '按次 $'], ['multiplier', '倍率 (x)']];
        for (const [f, label] of fields) {
            const cell = document.createElement('label');
            cell.className = 'tf-card-field';
            const span = document.createElement('span');
            span.className = 'tf-card-field-label';
            span.textContent = safeT(label);
            cell.appendChild(span);
            const inp = document.createElement('input');
            inp.type = 'number';
            inp.step = 'any';
            inp.className = 'text_pole tf-num-lg';
            inp.value = typeof m[f] === 'number' ? m[f] : (f === 'multiplier' ? 1 : 0);
            inp.addEventListener('input', () => {
                const v = parseFloat(inp.value);
                let next = Number.isFinite(v) ? v : (f === 'multiplier' ? 1 : 0);
                // v2.11.3：负数单价、0 或负的倍率以前会被原样存进价表 ——
                // 倍率 0 等于这个模型永远算 0 元，比报错更糟，所以这里夹一下。
                if (f === 'multiplier') { if (!(next > 0)) next = 1; }
                else if (!(next >= 0)) next = 0;
                m[f] = next;
                m.userEdited = true;
                // 输入框里是负号这类「半截输入」不马上改写，标红提示，失焦时再归位
                inp.classList.toggle('tf-bad', Number.isFinite(v) && v !== next);
                const note = list.closest('.tf-manage').querySelector('.tf-dirty-hint');
                if (note) note.classList.add('dirty');
            });
            inp.addEventListener('change', () => {
                if (!inp.classList.contains('tf-bad')) return;
                inp.value = String(m[f]);
                inp.classList.remove('tf-bad');
            });
            cell.appendChild(inp);
            grid.appendChild(cell);
        }
        card.appendChild(grid);

        const aliasLine = document.createElement('label');
        aliasLine.className = 'tf-card-field wide';
        const aliasSpan = document.createElement('span');
        aliasSpan.className = 'tf-card-field-label';
        aliasSpan.textContent = safeT('别名');
        aliasLine.appendChild(aliasSpan);
        const aliasInp = document.createElement('input');
        aliasInp.className = 'text_pole tf-alias-lg';
        aliasInp.value = m.aliases || '';
        aliasInp.placeholder = safeT('逗号分隔');
        aliasInp.addEventListener('change', () => { m.aliases = aliasInp.value; m.userEdited = true; });
        aliasLine.appendChild(aliasInp);
        card.appendChild(aliasLine);

        list.appendChild(card);
    }
}

/* ---------- 管理页：渠道子页 ---------- */

function renderChannelsSub(container, s) {
    if (!Array.isArray(s.channels)) s.channels = [];
    // v2.9.7：条目级守卫 —— 非对象/没有名字/口径不是数组的行直接丢弃，
    // 别让一条脏数据把整个渠道子页炸掉。
    s.channels = s.channels.filter((c) => c && typeof c === 'object'
        && typeof c.name === 'string' && c.name.trim() && Array.isArray(c.sources));
    // 官方预填缺失则补上（老设置升级时）
    for (const b of TF_BUILTIN_CHANNELS) {
        if (!s.channels.some((c) => c.name === b.name)) s.channels.push(Object.assign({ builtin: true }, b));
    }
    const intro = document.createElement('div');
    intro.className = 'tf-writing-hint';
    intro.textContent = safeT(
        '渠道 = 这笔消费从哪个口子走。官方渠道按酒馆选的 API 类型自动归；'
        + '转口选「自定义」填地址。改完立即影响分组（含历史）');
    container.appendChild(intro);

    // ---- v2.9.2 口径速配：把记账时见过的网站/口径列出来，没归组的置顶 ----
    // 用户口述诉求：「你需要给我一个添加网站的地方」「有时候可能需要多个网站」——
    // 地址支持本来就靠渠道口径行的「＋再加一口径」（多行=多站同归）；
    // 这里补的是「不用手抄域名」：见过的口径直接下拉归渠道。
    renderSeenSources(container, s);

    // ---- v2.9.5 归组补丁清单：单日/区间补丁汇总，逐条撤销 ----
    renderPatchList(container, s);

    const list = document.createElement('div');
    list.className = 'tf-channel-list';
    s.channels.forEach((c, i) => {
        const card = document.createElement('div');
        card.className = 'tf-channel-card';
        const head = document.createElement('div');
        head.className = 'tf-model-card-head';
        const nameEl = document.createElement('span');
        nameEl.className = 'tf-channel-name';
        nameEl.textContent = c.name;
        head.appendChild(nameEl);
        const tag = document.createElement('span');
        tag.className = 'tf-card-badge';
        tag.textContent = c.builtin ? safeT('系统预填') : safeT('自建');
        head.appendChild(tag);
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'tf-del';
        del.textContent = '✕';
        del.title = safeT('删除这个渠道');
        del.setAttribute('aria-label', safeT('删除这个渠道'));
        del.addEventListener('click', () => {
            let yes = false;
            try { yes = confirm(safeT('删除这个渠道？它的口径配置会一起移除')); } catch { yes = false; }
            if (!yes) return;
            s.channels.splice(i, 1);
            onPricesChanged();
        });
        head.appendChild(del);
        card.appendChild(head);
        const srcLine = document.createElement('div');
        srcLine.className = 'tf-channel-src';
        srcLine.textContent = (c.sources || []).map(tfSourceLabel).join(' · ') || safeT('（没配口径，不会拦到任何请求）');
        srcLine.title = safeT('点下方「编辑」修改');
        card.appendChild(srcLine);
        const btnRow = document.createElement('div');
        btnRow.className = 'tf-btn-row';
        const editBtn = tfButton(safeT('编辑'), () => {
            tfNewChannelOpen = { mode: 'edit', idx: i };
            safeUpdateUI();
        }, 'tf-diag-btn');
        btnRow.appendChild(editBtn);
        card.appendChild(btnRow);
        list.appendChild(card);
    });
    container.appendChild(list);

    const addBtn = tfButton(safeT('＋自建渠道'), () => {
        tfNewChannelOpen = { mode: 'new' };
        safeUpdateUI();
    }, 'tf-diag-btn');
    container.appendChild(addBtn);

    if (tfNewChannelOpen) {
        const form = document.createElement('div');
        form.className = 'tf-channel-form';
        const nameInp = document.createElement('input');
        nameInp.type = 'text';
        nameInp.className = 'text_pole tf-card-name';
        nameInp.setAttribute('aria-label', safeT('模型名'));
        nameInp.placeholder = safeT('渠道名，如：opencode 中转');
        const mode = tfNewChannelOpen.mode === 'edit' ? s.channels[tfNewChannelOpen.idx] : null;
        nameInp.value = mode ? mode.name : '';
        form.appendChild(nameInp);

        const sourcesBox = document.createElement('div');
        sourcesBox.className = 'tf-channel-sources';
        const cur = mode ? (mode.sources || []).slice() : [];
        const renderSourceRows = () => {
            sourcesBox.innerHTML = '';
            cur.forEach((src, k) => {
                const rowEl = document.createElement('div');
                rowEl.className = 'tf-channel-src-row';
                const sel = document.createElement('select');
                sel.className = 'text_pole tf-source-sel';
                for (const o of tfSourceOptions()) {
                    const opt = document.createElement('option');
                    opt.value = o.v;
                    opt.textContent = o.label;
                    sel.appendChild(opt);
                }
                // 口径两种带地址前缀：custom:（自定义源地址）/ proxy:（反代地址）
                const pre = src.startsWith('custom:') ? 'custom' : (src.startsWith('proxy:') ? 'proxy' : null);
                const addrVal = pre ? src.slice(pre.length + 1) : '';
                sel.value = pre || (tfSourceOptions().some((o) => o.v === src) ? src : 'makersuite');
                const urlInp = document.createElement('input');
                urlInp.type = 'text';
                urlInp.className = 'text_pole tf-origin-inp';
                urlInp.placeholder = safeT('转口地址，如 https://api.example.com');
                urlInp.value = addrVal;
                urlInp.style.display = pre ? '' : 'none';
                const syncSrc = () => {
                    cur[k] = sel.value === 'proxy'
                        ? 'proxy:' + String(urlInp.value).trim()
                        : (sel.value === 'custom' ? 'custom:' + String(urlInp.value).trim() : sel.value);
                };
                sel.addEventListener('change', () => {
                    const showAddr = sel.value === 'custom' || sel.value === 'proxy';
                    urlInp.style.display = showAddr ? '' : 'none';
                    if (sel.value === 'proxy') cur[k] = 'proxy:' + String(urlInp.value).trim();
                    else if (sel.value === 'custom') cur[k] = 'custom:' + String(urlInp.value).trim();
                    else cur[k] = sel.value;
                });
                urlInp.addEventListener('change', syncSrc);
                const delBtn = document.createElement('button');
                delBtn.type = 'button';
                delBtn.className = 'tf-del';
                delBtn.textContent = '✕';
                delBtn.addEventListener('click', () => { cur.splice(k, 1); renderSourceRows(); });
                rowEl.appendChild(sel);
                rowEl.appendChild(urlInp);
                rowEl.appendChild(delBtn);
                sourcesBox.appendChild(rowEl);
            });
        };
        if (!cur.length) cur.push('custom');   // 默认先加「按地址」，这是最常见的转口接法
        renderSourceRows();
        form.appendChild(sourcesBox);

        const addSrc = tfButton(safeT('＋再加一口径'), () => { cur.push('makersuite'); renderSourceRows(); }, 'tf-diag-btn');
        form.appendChild(addSrc);

        const btnRow = document.createElement('div');
        btnRow.className = 'tf-btn-row';
        btnRow.appendChild(tfButton(safeT('保存渠道'), () => {
            const name = nameInp.value.trim();
            if (!name) { tfNotify(safeT('渠道名不能为空')); return; }
            const sources = cur.map((x) => String(x).trim()).filter(Boolean);
            if (!sources.length) { tfNotify(safeT('至少配一个口径')); return; }
            if (tfNewChannelOpen.mode === 'edit') {
                const idx = tfNewChannelOpen.idx;
                // v2.11.3：改名撞车以前只在「新建」时挡，编辑时随你改重，
                // 结果两个同名渠道，按名字归组会合并、删一个另一个跟着变。
                if (s.channels.some((c, k) => k !== idx && c && c.name === name)) {
                    tfNotify(safeT('已有同名渠道'));
                    return;
                }
                // v2.11.3：编辑以前整条重建成 { name, sources }，把 builtin 标记丢了 ——
                // 官方预填渠道改一次口径就变成「自建」，下次升级也不会再被认作系统预填。
                const old = s.channels[idx] || {};
                s.channels[idx] = Object.assign({}, old.builtin === true ? { builtin: true } : {}, { name, sources });
            } else {
                if (s.channels.some((c) => c.name === name)) { tfNotify(safeT('已有同名渠道')); return; }
                s.channels.push({ name, sources });
            }
            tfNewChannelOpen = false;
            onPricesChanged();
        }));
        btnRow.appendChild(tfButton(safeT('取消'), () => { tfNewChannelOpen = false; safeUpdateUI(); }, 'tf-diag-btn'));
        form.appendChild(btnRow);
        container.appendChild(form);
    }
}

/* ============================================================
 *  v2.10.0 · 厂商模型目录（静态快照 + 手动导入）
 *
 *  设计约束（为什么长这样）：
 *   1. 插件不发网络请求 —— 目录只能是「随版本发布的快照」或「用户手动导入」，
 *      所以这里没有 fetch、没有定时器、没有任何自动更新。
 *   2. 目录里的价格是**参考价**，与用户价表是两份数据。两者不一致时只标「差异」，
 *      必须用户点「采用参考价」才写入价表 —— 绝不静默改钱。
 *   3. 查不到的字段显示「未收录」而不是 0 —— 猜一个数字比留空更糟。
 *   4. 未知模型（用量里出现、目录里没有）单独列，一键收录，不做模糊猜测。
 * ============================================================ */

const TF_CAP_LABEL = {
    text: '文本', vision: '视觉', audio: '音频', tools: '工具',
    reasoning: '推理', caching: '缓存', image_gen: '生图',
};

let tfCatalogQuery = '';
let tfCatalogVendor = 'all';
let tfCatalogImportOpen = false;
let tfCatalogImportText = '';
let tfCatalogImportResult = null;      // { ok, errors, data, counts }
let tfCatalogImportPrices = false;     // 导入时是否同时覆盖价表里已有模型的单价

/** 当前生效的目录对象（自定义优先，结构不对就回内置） */
function tfCatalogData(s) {
    const c = s && s.catalog;
    if (c && typeof c === 'object' && Array.isArray(c.vendors)) return tfCatalogSanitize(c);
    return TF_BUILTIN_CATALOG;
}

/**
 * v2.11.3：目录是「用户手动导入的 JSON」，不能假设 vendors[].models 一定存在。
 * 旧版下游直接 v.models.some / v.models.map，一条 {id:'x'} 就能把整个目录页炸掉
 * （而且报错发生在渲染里，用户只看到白屏）。统一在入口修形，下游不用各自判空。
 * 用一个副本返回：调用方偶尔会 push（收录未知模型），不能让它改到 s.catalog 本体。
 */
const tfCatalogSanitizeCache = new WeakMap();

function tfCatalogSanitize(data) {
    const cached = tfCatalogSanitizeCache.get(data);
    if (cached) return cached;
    const vendors = (Array.isArray(data.vendors) ? data.vendors : [])
        .filter((v) => v && typeof v === 'object' && typeof v.id === 'string' && v.id)
        .map((v) => Object.assign({}, v, {
            models: (Array.isArray(v.models) ? v.models : [])
                .filter((m) => m && typeof m === 'object' && typeof m.id === 'string' && m.id),
        }))
        .filter((v) => v.models.length);
    if (!vendors.length) return TF_BUILTIN_CATALOG;
    const out = Object.assign({}, data, { vendors });
    tfCatalogSanitizeCache.set(data, out);
    return out;
}

function tfCatalogIsBuiltin(s) {
    const c = s && s.catalog;
    return !(c && typeof c === 'object' && Array.isArray(c.vendors));
}

/** 目录时间戳：{ date: 'YYYY-MM-DD', days: 距今天数, stale: 超 90 天 } */
function tfCatalogStamp(s) {
    const data = tfCatalogData(s);
    let date = String(data.updatedAt || TF_CATALOG_UPDATED_AT || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) date = TF_CATALOG_UPDATED_AT;
    let days = null;
    try {
        const t = new Date(date + 'T00:00:00').getTime();
        if (Number.isFinite(t)) days = Math.max(0, Math.floor((Date.now() - t) / 86400000));
    } catch { days = null; }
    return { date, days, stale: days !== null && days > 90 };
}

/** 目录 id / 价表名归一到同一把尺子：点号与横线视为同一个分隔符 */
function tfNormModelId(name) {
    return tfCanonicalModel(name).replace(/\./g, '-');
}

/** 在价表里找这条目录模型对应的条目（精确 id / 别名，不做模糊） */
function tfCatalogPriceEntry(s, entry) {
    if (!entry) return null;
    const want = new Set([entry.id, ...(Array.isArray(entry.aliases) ? entry.aliases : [])]
        .filter(Boolean).map(tfNormModelId));
    const models = Array.isArray(s && s.models) ? s.models : [];
    for (const m of models) {
        if (!m || typeof m !== 'object') continue;
        const cands = [m.name, ...tfAliasList(m)].filter(Boolean).map(tfNormModelId);
        if (cands.some((c) => want.has(c))) return m;
    }
    return null;
}

/** 可用性判定：状态只由「目录状态 + 价表是否收录/有价」决定，可复现 */
function tfCatalogStatusOf(s, entry) {
    const pe = tfCatalogPriceEntry(s, entry);
    const priced = pe && (tfNum(pe.input) + tfNum(pe.output) + tfNum(pe.cached) + tfNum(pe.perRequest)) > 0;
    if (entry.status === 'deprecated') return { key: 'deprecated', label: '厂商已弃用', tone: 'muted' };
    if (!pe) return { key: 'notinprice', label: '价表未收录', tone: 'muted' };
    if (!priced) return { key: 'zero', label: '已收录·未定价', tone: 'warn' };
    if (entry.status === 'unverified') return { key: 'unverified', label: '可用·未核对', tone: 'ok' };
    if (entry.status === 'preview') return { key: 'preview', label: '可用·预览版', tone: 'ok' };
    return { key: 'ok', label: '可用', tone: 'ok' };
}

/** 目录参考价 vs 价表：返回有差异的字段名数组（无差异/无参考价 → 空数组） */
function tfCatalogPriceDiff(entry, pe) {
    if (!entry || !entry.prices || !pe) return [];
    const out = [];
    for (const f of ['input', 'output', 'cached']) {
        const a = entry.prices[f];
        if (typeof a !== 'number' || !Number.isFinite(a)) continue;
        if (Math.abs(tfNum(pe[f]) - a) > 1e-9) out.push(f);
    }
    return out;
}

/** 价表里有、目录里没有的模型（手动维护时最常见的缺口） */
function tfCatalogPriceTableOnly(s) {
    const data = tfCatalogData(s);
    const known = new Set();
    for (const v of data.vendors) {
        for (const m of v.models) {
            known.add(tfNormModelId(m.id));
            for (const a of (m.aliases || [])) known.add(tfNormModelId(a));
        }
    }
    const models = Array.isArray(s && s.models) ? s.models : [];
    return models
        .filter((m) => m && typeof m === 'object' && m.name)
        .filter((m) => !known.has(tfNormModelId(m.name)))
        .map((m) => ({ name: m.name, input: tfNum(m.input), output: tfNum(m.output) }));
}

/** 用量里出现过、目录里没有的模型 —— 「未知模型」的唯一来源 */
function tfCatalogUnknownModels(s) {
    const data = tfCatalogData(s);
    const known = new Set();
    for (const v of data.vendors) {
        for (const m of v.models) {
            known.add(tfNormModelId(m.id));
            for (const a of (m.aliases || [])) known.add(tfNormModelId(a));
        }
    }
    const buckets = (s && s.stats && s.stats.models && typeof s.stats.models === 'object') ? s.stats.models : {};
    const out = [];
    for (const [name, bucket] of Object.entries(buckets)) {
        if (!name || known.has(tfNormModelId(name))) continue;
        if (!bucket || typeof bucket !== 'object') continue;
        out.push({
            name,
            tokens: (tfNum(bucket.in) + tfNum(bucket.out) + tfNum(bucket.cached)),
            req: tfNum(bucket.req),
            priced: tfNum(bucket.cost) > 0,
        });
    }
    return out.sort((a, b) => b.tokens - a.tokens);
}

/* ---------- 目录页：渲染 ---------- */

function tfCatChip(text, tone) {
    const el = document.createElement('span');
    el.className = 'tf-chip-badge' + (tone ? ' is-' + tone : '');
    el.textContent = text;
    return el;
}

function renderCatalogSub(container, s) {
    const data = tfCatalogData(s);
    const stamp = tfCatalogStamp(s);

    // ---- 工具行：搜索 + 厂商筛选 ----
    const toolbar = document.createElement('div');
    toolbar.className = 'tf-manage-toolbar';
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'text_pole tf-search';
    search.placeholder = safeT('搜索厂商或模型…');
    search.setAttribute('aria-label', safeT('搜索厂商或模型'));
    search.value = tfCatalogQuery;
    search.addEventListener('input', () => { tfCatalogQuery = search.value; tfRerenderCatalog(container, s); });
    toolbar.appendChild(search);

    const sel = document.createElement('select');
    sel.className = 'text_pole tf-cat-vendor-sel';
    const optAll = document.createElement('option');
    optAll.value = 'all';
    optAll.textContent = safeT('全部厂商');
    sel.appendChild(optAll);
    for (const v of data.vendors) {
        const o = document.createElement('option');
        o.value = v.id;
        o.textContent = v.name;
        sel.appendChild(o);
    }
    sel.value = data.vendors.some((v) => v.id === tfCatalogVendor) ? tfCatalogVendor : 'all';
    tfCatalogVendor = sel.value;
    sel.addEventListener('change', () => { tfCatalogVendor = sel.value; tfRerenderCatalog(container, s); });
    toolbar.appendChild(sel);
    container.appendChild(toolbar);

    // ---- 数据来源 / 更新时间 / 币种 ----
    const meta = document.createElement('div');
    meta.className = 'tf-cat-meta';
    const srcLine = document.createElement('div');
    srcLine.className = 'tf-cat-meta-line';
    // 来源要如实区分三种：内置 / 导入 / 内置+本地编辑（编辑过就不再是「原样内置」）
    const srcText = tfCatalogIsBuiltin(s)
        ? safeT('数据来源：内置静态目录（人工检索厂商官方文档整理）')
        : (s.catalogSource === 'edited'
            ? safeT('数据来源：内置目录 + 你的编辑')
            : safeT('数据来源：你导入的目录'));
    srcLine.textContent = '📚 ' + srcText;
    meta.appendChild(srcLine);

    const timeLine = document.createElement('div');
    timeLine.className = 'tf-cat-meta-line' + (stamp.stale ? ' is-warn' : '');
    timeLine.textContent = '🕒 ' + safeT('目录更新于') + ' ' + stamp.date
        + (stamp.days !== null ? '（' + stamp.days + ' ' + safeT('天前') + '）' : '')
        // 用自定义目录时同时标出内置快照的日期：两个时间戳分开看，免得混淆
        + (tfCatalogIsBuiltin(s) ? '' : ' · ' + safeT('内置') + ' ' + TF_CATALOG_UPDATED_AT)
        + (stamp.stale ? ' · ' + safeT('建议刷新') : '');
    meta.appendChild(timeLine);

    const curLine = document.createElement('div');
    curLine.className = 'tf-cat-meta-line';
    curLine.textContent = '💱 ' + safeT('币种') + '：USD / 1M tokens'
        + ' · ' + safeT('显示按') + ' ' + s.displayCurrency + '（' + safeT('汇率') + ' ' + s.exchangeRate + '）';
    meta.appendChild(curLine);

    if (s.catalogImportedAt) {
        const impLine = document.createElement('div');
        impLine.className = 'tf-cat-meta-line';
        let when = '';
        try { when = new Date(s.catalogImportedAt).toLocaleString(); } catch { when = ''; }
        impLine.textContent = '📥 ' + safeT('上次导入') + '：' + when;
        meta.appendChild(impLine);
    }

    const btnRow = document.createElement('div');
    btnRow.className = 'tf-btn-row';
    btnRow.appendChild(tfButton(tfCatalogImportOpen ? safeT('收起导入') : safeT('导入目录'), () => {
        tfCatalogImportOpen = !tfCatalogImportOpen;
        tfCatalogImportResult = null;
        tfRerenderCatalog(container, s);
    }, 'tf-diag-btn'));
    btnRow.appendChild(tfButton(safeT('导出目录'), () => tfExportCatalog(s), 'tf-diag-btn'));
    btnRow.appendChild(tfButton(safeT('恢复内置'), () => tfRestoreBuiltinCatalog(), 'tf-diag-btn'));
    meta.appendChild(btnRow);
    container.appendChild(meta);

    if (tfCatalogImportOpen) renderCatalogImport(container, s);

    // ---- 概览 ----
    const summary = document.createElement('div');
    summary.className = 'tf-cat-summary';
    let totalModels = 0, priced = 0, unpriced = 0, deprecated = 0;
    for (const v of data.vendors) {
        for (const m of v.models) {
            totalModels++;
            const st = tfCatalogStatusOf(s, m);
            if (st.key === 'deprecated') { deprecated++; continue; }
            if (st.key === 'ok' || st.key === 'unverified' || st.key === 'preview') priced++;
            else unpriced++;
        }
    }
    summary.textContent = safeT('厂商') + ' ' + data.vendors.length
        + ' · ' + safeT('模型') + ' ' + totalModels
        + ' · ' + safeT('已定价') + ' ' + priced
        + ' · ' + safeT('未定价') + ' ' + unpriced
        + (deprecated ? ' · ' + safeT('厂商已弃用') + ' ' + deprecated : '');
    container.appendChild(summary);

    // ---- 厂商卡片 ----
    const q = tfCatalogQuery.trim().toLowerCase();
    let shown = 0;
    for (const v of data.vendors) {
        if (tfCatalogVendor !== 'all' && v.id !== tfCatalogVendor) continue;
        const models = v.models.filter((m) => {
            if (!q) return true;
            return (v.name + ' ' + m.id + ' ' + (m.label || '')).toLowerCase().includes(q);
        });
        if (!models.length) continue;
        shown += models.length;
        container.appendChild(tfCatalogVendorCard(v, models, s));
    }
    if (!shown) {
        const empty = document.createElement('div');
        empty.className = 'tf-dash-muted';
        empty.textContent = safeT('没有匹配的模型');
        container.appendChild(empty);
    }

    // ---- 价表里有、目录没收录 ----
    const onlyPrice = tfCatalogPriceTableOnly(s);
    if (onlyPrice.length) {
        const box = document.createElement('div');
        box.className = 'tf-cat-block';
        const head = document.createElement('div');
        head.className = 'tf-cat-block-head';
        head.textContent = '🧩 ' + safeT('价表里有、目录未收录') + '（' + onlyPrice.length + '）';
        box.appendChild(head);
        const hint = document.createElement('div');
        hint.className = 'tf-writing-hint';
        hint.textContent = safeT('这些模型能正常计费，只是厂商目录里没有它们的上下文/能力信息。');
        box.appendChild(hint);
        for (const m of onlyPrice.slice(0, 12)) {
            const row = document.createElement('div');
            row.className = 'tf-cat-row is-missing';
            const nm = document.createElement('div');
            nm.className = 'tf-cat-name';
            nm.textContent = m.name;
            row.appendChild(nm);
            const meta2 = document.createElement('div');
            meta2.className = 'tf-cat-sub';
            meta2.textContent = '$' + m.input + ' / $' + m.output + ' · ' + safeT('来自你的价表');
            row.appendChild(meta2);
            const act = document.createElement('div');
            act.className = 'tf-cat-act';
            act.appendChild(tfCatChip(safeT('价表未收录到目录'), 'muted'));
            row.appendChild(act);
            box.appendChild(row);
        }
        container.appendChild(box);
    }

    // ---- 未知模型（用量里出现、目录里没有） ----
    const unknown = tfCatalogUnknownModels(s);
    if (unknown.length) {
        const box = document.createElement('div');
        box.className = 'tf-cat-block is-unknown';
        const head = document.createElement('div');
        head.className = 'tf-cat-block-head';
        head.textContent = '❓ ' + safeT('未知模型（用量里出现、目录里没有）') + '（' + unknown.length + '）';
        box.appendChild(head);
        const hint = document.createElement('div');
        hint.className = 'tf-writing-hint';
        hint.textContent = safeT('不猜价格、不猜上下文：确认后可以收录进目录，或直接加进价表。');
        box.appendChild(hint);
        for (const u of unknown.slice(0, 20)) {
            const row = document.createElement('div');
            // 3 列布局（名称 / 用量 / 操作）：复用缺失块的窄列规则
            row.className = 'tf-cat-row is-missing';
            const nm = document.createElement('div');
            nm.className = 'tf-cat-name';
            nm.textContent = u.name;
            row.appendChild(nm);
            const sub = document.createElement('div');
            sub.className = 'tf-cat-sub';
            sub.textContent = fmtTokens(u.tokens) + ' tok · ' + u.req + ' ' + safeT('次');
            row.appendChild(sub);
            const act = document.createElement('div');
            act.className = 'tf-cat-act';
            act.appendChild(tfButton(safeT('收录进目录'), () => {
                tfAdoptIntoCatalog(s, u.name);
            }, 'tf-diag-btn'));
            act.appendChild(tfButton(safeT('加入价表'), () => {
                tfAdoptIntoPriceTable(s, u.name);
            }, 'tf-diag-btn'));
            row.appendChild(act);
            box.appendChild(row);
        }
        container.appendChild(box);
    }
}

function tfCatalogVendorCard(v, models, s) {
    const card = document.createElement('div');
    card.className = 'tf-cat-vendor';

    const head = document.createElement('div');
    head.className = 'tf-cat-vendor-head';
    const nm = document.createElement('div');
    nm.className = 'tf-cat-vendor-name';
    nm.textContent = v.name;
    head.appendChild(nm);

    const src = document.createElement('span');
    src.className = 'tf-chip-badge' + (v.sillyTavernSource ? ' is-ok' : ' is-muted');
    src.textContent = v.sillyTavernSource
        ? safeT('酒馆内置渠道') + '：' + v.sillyTavernSource
        : safeT('酒馆无内置渠道（走自定义/OpenRouter）');
    head.appendChild(src);

    const cnt = document.createElement('span');
    cnt.className = 'tf-cat-count';
    cnt.textContent = models.length + ' ' + safeT('模型');
    head.appendChild(cnt);
    card.appendChild(head);

    // 表头（窄屏隐藏，行内自己带标签）
    const header = document.createElement('div');
    header.className = 'tf-cat-row is-head';
    for (const [t, cls] of [[safeT('模型'), 'tf-cat-name'], [safeT('上下文'), 'tf-cat-ctx'],
        [safeT('能力'), 'tf-cat-caps'], [safeT('参考价') + ' (USD/1M)', 'tf-cat-price'],
        [safeT('可用性'), 'tf-cat-state'], ['', 'tf-cat-act']]) {
        const c = document.createElement('div');
        c.className = cls;
        c.textContent = t;
        header.appendChild(c);
    }
    card.appendChild(header);

    for (const m of models) {
        card.appendChild(tfCatalogModelRow(v, m, s));
    }
    return card;
}

function tfCatalogModelRow(v, m, s) {
    const row = document.createElement('div');
    row.className = 'tf-cat-row';
    const st = tfCatalogStatusOf(s, m);

    const name = document.createElement('div');
    name.className = 'tf-cat-name';
    const idLine = document.createElement('div');
    idLine.className = 'tf-cat-id';
    idLine.textContent = m.id;
    name.appendChild(idLine);
    if (m.label && m.label !== m.id) {
        const lab = document.createElement('div');
        lab.className = 'tf-cat-label';
        lab.textContent = m.label;
        name.appendChild(lab);
    }
    row.appendChild(name);

    const ctx = document.createElement('div');
    ctx.className = 'tf-cat-ctx';
    // 「未收录」而不是 0：查不到就是查不到，界面要如实说
    ctx.textContent = (typeof m.context === 'number' && m.context > 0)
        ? fmtTokens(m.context) + (m.maxOutput ? ' / ' + fmtTokens(m.maxOutput) : '')
        : safeT('未收录');
    if (!(typeof m.context === 'number' && m.context > 0)) ctx.classList.add('is-muted');
    row.appendChild(ctx);

    const caps = document.createElement('div');
    caps.className = 'tf-cat-caps';
    if (Array.isArray(m.capabilities) && m.capabilities.length) {
        for (const c of m.capabilities) {
            const b = document.createElement('span');
            b.className = 'tf-cap-tag';
            b.textContent = TF_CAP_LABEL[c] || c;
            caps.appendChild(b);
        }
    } else {
        caps.textContent = safeT('未收录');
        caps.classList.add('is-muted');
    }
    row.appendChild(caps);

    const price = document.createElement('div');
    price.className = 'tf-cat-price';
    const p = m.prices || {};
    const fmt = (x) => (typeof x === 'number' && Number.isFinite(x)) ? String(x) : '—';
    price.textContent = '$' + fmt(p.input) + ' / $' + fmt(p.output);
    if (typeof p.cached === 'number' && Number.isFinite(p.cached)) {
        const c2 = document.createElement('div');
        c2.className = 'tf-cat-price-sub';
        c2.textContent = safeT('缓存') + ' $' + fmt(p.cached);
        price.appendChild(c2);
    }
    row.appendChild(price);

    const state = document.createElement('div');
    state.className = 'tf-cat-state';
    state.appendChild(tfCatChip(st.label, st.tone));
    const pe = tfCatalogPriceEntry(s, m);
    const diff = tfCatalogPriceDiff(m, pe);
    if (diff.length) {
        const d = document.createElement('div');
        d.className = 'tf-cat-diff';
        d.textContent = '⚠ ' + safeT('与价表不同');
        state.appendChild(d);
    }
    row.appendChild(state);

    const act = document.createElement('div');
    act.className = 'tf-cat-act';
    // 有参考价 → 「采用参考价 / 加入价表」；没有参考价也留一个 0 价入口 ——
    // 否则收录进来的模型在目录页无路可走，只能绕去「模型价格」页面（多两步）
    const hasRef = ['input', 'output', 'cached'].some((f) => typeof p[f] === 'number' && Number.isFinite(p[f]));
    const label = hasRef ? (pe ? safeT('采用参考价') : safeT('加入价表')) : safeT('加入价表');
    act.appendChild(tfButton(label, () => tfApplyCatalogPrice(s, m), 'tf-diag-btn'));
    if (!hasRef) {
        const note = document.createElement('div');
        note.className = 'tf-cat-diff';
        note.textContent = safeT('无参考价（按 0 价占位）');
        act.appendChild(note);
    }
    row.appendChild(act);
    return row;
}

/* ---------- 目录页：动作 ---------- */

/** 采用参考价：显式写入价表（新建或覆盖），然后重算费用 */
function tfApplyCatalogPrice(s, entry) {
    const p = entry.prices || {};
    let target = tfCatalogPriceEntry(s, entry);
    if (!target) {
        target = { name: entry.id, input: 0, output: 0, cached: 0, perRequest: 0, multiplier: 1 };
        s.models.push(target);
    }
    let changed = 0;
    for (const f of ['input', 'output', 'cached', 'perRequest']) {
        const val = tfNum(p[f]);
        if (Math.abs(tfNum(target[f]) - val) > 1e-9) { target[f] = val; changed++; }
    }
    // 用户显式改过 → 打标记，后续内置价表升级不会覆盖它
    target.userEdited = true;
    if (!changed) { tfNotify(safeT('价表已经是这个价格')); return; }
    recomputeAllCosts(s);
    // 目录页改的是 s.models 本体，而「模型价格」子页可能开着一份旧草稿 ——
    // 草稿里没有这条模型，点一次「保存并重算」就会把它覆盖掉。这里作废草稿，
    // 下次进子页会用最新价表重建（v2.9.7 导入路径同样的处理）。
    tfPriceDraft = null;
    saveSettingsDebounced();
    safeUpdateUI();
    tfNotify(safeT('已写入价表并重算'));
    tfLog('info', 'catalog.price', '采用目录参考价：' + entry.id, { fields: changed });
}

/** 把用量里的未知模型收进目录（上下文/能力留空，不猜） */
function tfAdoptIntoCatalog(s, name) {
    const data = structuredClone(tfCatalogData(s));
    const vendor = { id: 'user', name: '自建 / 未归类', site: null, sillyTavernSource: null, models: [] };
    const exists = data.vendors.some((v) => v.models.some((m) => tfNormModelId(m.id) === tfNormModelId(name)));
    if (exists) { tfNotify(safeT('目录里已经有这个模型了')); return; }
    vendor.models.push({
        id: String(name),
        label: String(name),
        context: null,
        maxOutput: null,
        capabilities: [],
        status: 'unverified',
        prices: { input: null, output: null, cached: null, perRequest: null },
        source: '手动收录（来自用量）',
        checkedAt: _todayStr(),
    });
    const userVendor = data.vendors.find((v) => v.id === 'user');
    if (userVendor) userVendor.models.push(...vendor.models);
    else data.vendors.push(vendor);
    s.catalog = data;
    s.catalogSource = 'edited';
    s.catalogUpdatedAt = _todayStr();
    s.catalogImportedAt = Date.now();
    saveSettingsDebounced();
    safeUpdateUI();
    tfNotify(safeT('已收录进目录（上下文待你补充）'));
}

/** 把未知模型加进价表（0 价占位，等你填） */
function tfAdoptIntoPriceTable(s, name) {
    const exists = (Array.isArray(s.models) ? s.models : []).some((m) => m && tfNormModelId(m.name) === tfNormModelId(name));
    if (exists) { tfNotify(safeT('价表里已经有这个模型了')); return; }
    s.models.push({ name: String(name), input: 0, output: 0, cached: 0, perRequest: 0, multiplier: 1, userEdited: true });
    tfPriceDraft = null;
    saveSettingsDebounced();
    safeUpdateUI();
    tfNotify(safeT('已加入价表（单价为 0，去「模型价格」里填）'));
}

/** 恢复内置目录：丢弃导入/编辑结果 */
function tfRestoreBuiltinCatalog() {
    const ask = (typeof globalThis.confirm === 'function') ? globalThis.confirm : null;
    if (ask && !ask(safeT('恢复内置目录会丢弃你导入/编辑的目录（不影响价表与统计）。继续？'))) return;
    const s = getSettings();
    s.catalog = null;
    s.catalogSource = 'builtin';
    s.catalogUpdatedAt = null;
    s.catalogImportedAt = null;
    saveSettingsDebounced();
    safeUpdateUI();
    tfNotify(safeT('已恢复内置目录'));
    tfLog('info', 'catalog.restore', '恢复内置目录 ' + TF_CATALOG_UPDATED_AT);
}

/** 导出当前目录（内置或导入的都行），方便离线编辑后再导回来 */
function tfExportCatalog(s) {
    const data = tfCatalogData(s);
    const payload = {
        schema: TF_CATALOG_SCHEMA,
        updatedAt: _todayStr(),
        currency: TF_CATALOG_CURRENCY,
        notes: '由 SillyToken 导出；编辑后可在「厂商目录 → 导入目录」导回。',
        vendors: data.vendors,
    };
    tfDownload('sillytoken-catalog-' + _todayStr() + '.json', JSON.stringify(payload, null, 2));
}

/* ---------- 目录页：导入（手动更新通道） ---------- */

/**
 * 校验并归一一份目录 JSON。**不可信输入**：这里逐字段重建对象，
 * 不做 Object.assign（那会把 __proto__ 之类一起带进来）。
 * 返回 { ok, errors, data, counts }。
 */
function tfValidateCatalog(input) {
    let raw = input;
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch (e) { return { ok: false, errors: [safeT('JSON 解析失败') + '：' + (e?.message || e)] }; }
    }
    const errors = [];
    if (!raw || typeof raw !== 'object') return { ok: false, errors: [safeT('内容不是 JSON 对象')] };
    if (!Array.isArray(raw.vendors) || !raw.vendors.length) return { ok: false, errors: [safeT('缺少 vendors 数组（或为空）')] };

    // 币种：默认 USD；CNY 必须给 rate，否则按 6.71 折算并提示
    const cur = String(raw.currency || 'USD').toUpperCase();
    let rate = 1;
    if (cur === 'CNY' || cur === 'RMB') {
        rate = tfNum(raw.rate);
        if (!rate) { rate = 6.71; errors.push(safeT('CNY 目录未给 rate，已按 1 USD = 6.71 CNY 折算')); }
    } else if (cur !== 'USD') {
        // 不认识的币种不硬折算：按 USD 原样入库，但要把这件事说出来
        errors.push(safeT('未知币种，按 USD 处理') + '：' + cur);
    }

    const conv = (v) => {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
        return Math.round((v / rate) * 1e6) / 1e6;
    };

    const data = {
        schema: TF_CATALOG_SCHEMA,
        updatedAt: /^\d{4}-\d{2}-\d{2}$/.test(String(raw.updatedAt || '')) ? String(raw.updatedAt).slice(0, 10) : _todayStr(),
        currency: 'USD',
        notes: typeof raw.notes === 'string' ? raw.notes.replace(/[<>]/g, '').slice(0, 600) : '',
        vendors: [],
    };

    let modelCount = 0;
    for (const v of raw.vendors) {
        if (!v || typeof v !== 'object') continue;
        const vid = String(v.id || '').trim().slice(0, 40);
        if (!vid) continue;
        const vendor = {
            id: vid,
            name: String(v.name || vid).replace(/[<>]/g, '').slice(0, 60),
            site: typeof v.site === 'string' ? v.site.slice(0, 200) : null,
            sillyTavernSource: typeof v.sillyTavernSource === 'string' ? v.sillyTavernSource.slice(0, 40) : null,
            models: [],
        };
        for (const m of (Array.isArray(v.models) ? v.models : [])) {
            if (!m || typeof m !== 'object') continue;
            const mid = String(m.id || '').trim().slice(0, 120);
            if (!mid) continue;
            const caps = (Array.isArray(m.capabilities) ? m.capabilities : [])
                .filter((c) => TF_CATALOG_CAPABILITIES.includes(c));
            const pricesIn = (m.prices && typeof m.prices === 'object') ? m.prices : {};
            vendor.models.push({
                id: mid,
                label: String(m.label || mid).replace(/[<>]/g, '').slice(0, 80),
                context: (typeof m.context === 'number' && Number.isFinite(m.context) && m.context > 0) ? Math.round(m.context) : null,
                maxOutput: (typeof m.maxOutput === 'number' && Number.isFinite(m.maxOutput) && m.maxOutput > 0) ? Math.round(m.maxOutput) : null,
                capabilities: caps,
                status: Object.prototype.hasOwnProperty.call(TF_CATALOG_STATUS_NOTE, m.status) ? m.status : 'ga',
                prices: {
                    input: conv(pricesIn.input),
                    output: conv(pricesIn.output),
                    cached: conv(pricesIn.cached),
                    perRequest: conv(pricesIn.perRequest),
                },
                source: typeof m.source === 'string' ? m.source.slice(0, 200) : null,
                checkedAt: /^\d{4}-\d{2}-\d{2}$/.test(String(m.checkedAt || '')) ? String(m.checkedAt).slice(0, 10) : data.updatedAt,
                ...(Array.isArray(m.aliases) ? { aliases: m.aliases.map((x) => String(x).slice(0, 120)).filter(Boolean).slice(0, 12) } : {}),
            });
            modelCount++;
        }
        if (vendor.models.length) data.vendors.push(vendor);
    }

    if (!data.vendors.length) return { ok: false, errors: errors.concat([safeT('没有解析出任何厂商/模型')]) };

    // 与当前目录比对：新增 / 覆盖
    const cur0 = tfCatalogData(getSettings());
    const curIds = new Set();
    for (const v of cur0.vendors) for (const m of v.models) curIds.add(v.id + '/' + tfNormModelId(m.id));
    let added = 0, replaced = 0;
    const priceTargets = [];
    for (const v of data.vendors) {
        for (const m of v.models) {
            const key = v.id + '/' + tfNormModelId(m.id);
            if (curIds.has(key)) replaced++; else added++;
            if (['input', 'output', 'cached'].some((f) => typeof m.prices[f] === 'number')) {
                const pe = tfCatalogPriceEntry(getSettings(), m);
                if (pe) priceTargets.push({ m, pe });
            }
        }
    }
    return {
        ok: true,
        errors,
        data,
        counts: { vendors: data.vendors.length, models: modelCount, added, replaced, priceTargets: priceTargets.length },
    };
}

function renderCatalogImport(container, s) {
    const box = document.createElement('div');
    box.className = 'tf-cat-import';

    const hint = document.createElement('div');
    hint.className = 'tf-writing-hint';
    hint.textContent = safeT('粘贴一个目录 JSON（或选文件）。字段缺失会补默认值，非法条目逐条报错，旧目录保持不变。');
    box.appendChild(hint);

    const ta = document.createElement('textarea');
    ta.className = 'text_pole tf-batch-ta';
    ta.rows = 6;
    ta.placeholder = '{"schema":"sillytoken-catalog/v1","updatedAt":"2026-10-30","currency":"USD","vendors":[...]}';
    ta.value = tfCatalogImportText;
    ta.addEventListener('input', () => { tfCatalogImportText = ta.value; });
    box.appendChild(ta);

    const ioRow = document.createElement('div');
    ioRow.className = 'tf-btn-row';

    // 选文件（离线读本地 JSON，不发请求）
    const fileBtn = tfButton(safeT('选文件…'), () => {
        const fi = document.createElement('input');
        fi.type = 'file';
        fi.accept = '.json,application/json';
        fi.addEventListener('change', () => {
            const f = fi.files && fi.files[0];
            if (!f) return;
            const reader = new FileReader();
            reader.onload = () => {
                tfCatalogImportText = String(reader.result || '');
                ta.value = tfCatalogImportText;
                tfCatalogImportResult = tfValidateCatalog(tfCatalogImportText);
                tfRerenderCatalog(container, s);
            };
            reader.readAsText(f);
        });
        fi.click();
    }, 'tf-diag-btn');
    ioRow.appendChild(fileBtn);

    ioRow.appendChild(tfButton(safeT('解析预览'), () => {
        tfCatalogImportResult = tfValidateCatalog(ta.value);
        tfRerenderCatalog(container, s);
    }, 'tf-diag-btn'));
    box.appendChild(ioRow);

    if (tfCatalogImportResult) {
        const res = tfCatalogImportResult;
        const sum = document.createElement('div');
        sum.className = 'tf-batch-result';
        if (!res.ok) {
            sum.textContent = '✕ ' + safeT('不能导入');
        } else {
            sum.textContent = safeT('可导入') + '：' + res.counts.vendors + ' ' + safeT('厂商')
                + ' / ' + res.counts.models + ' ' + safeT('模型')
                + '（' + safeT('新增') + ' ' + res.counts.added + '，' + safeT('覆盖') + ' ' + res.counts.replaced + '）'
                + (res.counts.priceTargets ? ' · ' + safeT('可写入价表') + ' ' + res.counts.priceTargets : '');
        }
        box.appendChild(sum);
        for (const e of res.errors.slice(0, 6)) {
            const bad = document.createElement('div');
            bad.className = 'tf-batch-bad';
            bad.textContent = '⚠ ' + e;
            box.appendChild(bad);
        }
        if (res.ok) {
            const lab = document.createElement('label');
            lab.className = 'tf-check';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = tfCatalogImportPrices;
            cb.addEventListener('change', () => { tfCatalogImportPrices = cb.checked; });
            lab.appendChild(cb);
            lab.appendChild(document.createTextNode(' ' + safeT('同时覆盖价表里已存在模型的单价')));
            box.appendChild(lab);
            box.appendChild(tfButton(safeT('应用目录'), () => {
                if (!tfCatalogImportResult || !tfCatalogImportResult.ok) return;
                tfApplyCatalogImport(tfCatalogImportResult.data, tfCatalogImportPrices);
                tfCatalogImportOpen = false;
                tfCatalogImportResult = null;
                tfRerenderCatalog(container, getSettings());
            }, 'tf-diag-btn'));
        }
    }
    container.appendChild(box);
}

function tfApplyCatalogImport(data, updatePrices) {
    const s = getSettings();
    s.catalog = data;
    s.catalogSource = 'imported';
    s.catalogUpdatedAt = data.updatedAt;
    s.catalogImportedAt = Date.now();
    let changedPrices = 0;
    if (updatePrices) {
        for (const v of data.vendors) {
            for (const m of v.models) {
                const pe = tfCatalogPriceEntry(s, m);
                if (!pe) continue;
                let diff = false;
                for (const f of ['input', 'output', 'cached', 'perRequest']) {
                    const val = tfNum(m.prices && m.prices[f]);
                    if (Math.abs(tfNum(pe[f]) - val) > 1e-9) { pe[f] = val; diff = true; }
                }
                if (diff) { pe.userEdited = true; changedPrices++; }
            }
        }
    }
    if (changedPrices) recomputeAllCosts(s);
    if (changedPrices) tfPriceDraft = null;   // 同上：草稿里有旧价，会被「保存并重算」写回去
    saveSettingsDebounced();
    safeUpdateUI();
    tfLog('info', 'catalog.import', '导入目录', {
        updatedAt: data.updatedAt, models: data.vendors.reduce((a, v) => a + v.models.length, 0),
        pricesUpdated: changedPrices,
    });
    try {
        globalThis.Toast?.success?.(safeT('目录已导入') + (changedPrices ? '，' + changedPrices + ' ' + safeT('个模型的价格已更新') : ''), 'SillyToken');
    } catch { /* ignore */ }
}

/** 目录页内部重绘（搜索/筛选/导入预览都走这里，避免整页闪一下） */
function tfRerenderCatalog(container, s) {
    if (!container) { safeUpdateUI(); return; }
    const root = (container.classList && container.classList.contains('tf-cat-root'))
        ? container
        : container.querySelector('.tf-cat-root');
    if (root) {
        // 真正的滚动容器是 .tf-panel-body（面板外壳不动，内容自滚）——存它的 scrollTop
        const body = document.getElementById('token_flow_panel_body');
        const top = body ? body.scrollTop : 0;
        // 搜索框边打字边重绘会把焦点弄丢（打第二个字就跳出输入框）——重绘后接回去
        const active = document.activeElement;
        const wasSearch = !!(active && active.classList && active.classList.contains('tf-search'));
        const caret = wasSearch ? (active.selectionStart || 0) : 0;
        root.innerHTML = '';
        renderCatalogSub(root, s || getSettings());
        if (body) body.scrollTop = top;
        if (wasSearch) {
            const el = root.querySelector('.tf-search');
            if (el) {
                el.focus();
                try { el.setSelectionRange(caret, caret); } catch { /* 部分环境不支持 */ }
            }
        }
    } else {
        safeUpdateUI();
    }
}

function tfSourceLabel(src) {
    src = String(src);
    if (src.startsWith('custom:')) return safeT('转口') + ' ' + src.slice(7);
    if (src.startsWith('proxy:')) return safeT('反代') + ' ' + src.slice(6);
    const o = tfSourceOptions().find((x) => x.v === src);
    return o ? o.label : String(src);
}

function tfNotify(msg) {
    try { globalThis.Toast?.info?.(msg, 'SillyToken'); } catch { /* 没有宿主 Toast 就算了 */ }
    // v2.11.1：宿主 Toast 是否带 live 语义不受我们控制，这里补一条常驻区域
    try {
        const live = document.getElementById('token_flow_live');
        if (live) live.textContent = String(msg || '');
    } catch { /* ignore */ }
}


/**
 * 只取「今天」的累计。
 * dailyStats 只在有请求进来时才会滚到新的一天，所以隔夜之后它里面还是
 * 昨天的数字。直接拿它当「今日」用，会把昨天再算一遍 —— 月预算、周额度、
 * 面板上的今日费用都受影响。
 */
function tfTodayStats(s) {
    const today = _todayStr();
    const d = s && s.dailyStats;
    if (!d || d.date !== today) return { cost: 0, tokens: 0, req: 0, models: {}, stale: !!d };
    return d;
}

/* ---------- 面板渲染 ---------- */

function tfButton(text, onClick, extraClass) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'menu_button' + (extraClass ? ' ' + extraClass : '');
    btn.textContent = text;
    btn.addEventListener('click', onClick);
    return btn;
}

function renderPriceWarnings(container, s) {
    const missing = collectUnpricedModels(s);
    if (!missing.length) return;

    const names = [...new Set(missing.map((m) => m.name))];
    const box = document.createElement('div');
    box.className = 'tf-price-warn';

    const text = document.createElement('span');
    text.textContent = '⚠ ' + safeT('这些模型没设单价，费用暂记 0') + '：'
        + names.slice(0, 3).join('、') + (names.length > 3 ? ' ' + safeT('等') : '')
        + '（' + names.length + '）';
    box.appendChild(text);
    box.appendChild(tfButton(safeT('一键补入价格表'), () => addMissingPrices(s), 'tf-diag-btn'));
    container.appendChild(box);
}

function tfDownload(filename, text, mime = 'application/json') {
    try {
        const blob = new Blob([text], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 500);
        globalThis.Toast?.system?.(safeT('已导出'));
    } catch (error) {
        tfLog('error', 'log.download', '导出日志失败: ' + (error?.message || error));
    }
}

/* ---------- v2.11.0：记录页（调用日志 / 运行日志） ---------- */

function tfCallStamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes());
}

function tfCallRow(r, s) {
    const row = document.createElement('div');
    row.className = 'tf-call-row' + (r.status !== 'ok' ? ' tf-call-row-bad' : '');

    const top = document.createElement('div');
    top.className = 'tf-call-top';
    const time = document.createElement('span');
    time.className = 'tf-call-time';
    const full = tfCallLogTime(r.startedAt);
    time.textContent = full ? full.slice(11) : '—';
    time.title = full;
    const model = document.createElement('span');
    model.className = 'tf-call-model';
    model.textContent = r.modelRaw || r.modelKey || '—';
    model.title = r.modelRaw || '';
    const cost = document.createElement('span');
    cost.className = 'tf-call-cost';
    cost.textContent = fmtMoney(s, Number(r.costUsd) || 0);
    top.appendChild(time);
    top.appendChild(model);
    top.appendChild(cost);
    row.appendChild(top);

    const meta = document.createElement('div');
    meta.className = 'tf-call-meta';
    const bits = [r.stream ? safeT('流') : safeT('非流'), tfCallLogDuration(r.durationMs)];
    if (r.ttftMs != null) bits.push(safeT('首字') + ' ' + tfCallLogDuration(r.ttftMs));
    bits.push(fmtTokens(r.in || 0) + ' / ' + fmtTokens(r.out || 0));
    if (r.channel) bits.push(r.channel);
    if (r.estimated) bits.push(safeT('估算'));
    if (r.status === 'aborted') bits.push(safeT('已中止'));
    else if (r.status !== 'ok') bits.push(safeT('失败') + (r.httpStatus ? ' ' + r.httpStatus : ''));
    meta.textContent = bits.join(' · ');
    row.appendChild(meta);

    if (r.errorSummary) {
        const err = document.createElement('div');
        err.className = 'tf-call-err';
        err.textContent = r.errorSummary;
        row.appendChild(err);
    }
    return row;
}

function renderCallLogList(container, s) {
    const cfg = tfCallLogConfig(s);
    const filtered = tfCallLogFiltered();
    const total = tfCallLogHot.length;
    const cost = filtered.reduce((n, r) => n + (Number(r.costUsd) || 0), 0);

    const head = document.createElement('div');
    head.className = 'tf-call-head';

    const title = document.createElement('div');
    title.className = 'tf-call-title';
    title.textContent = safeT('调用记录') + ' · ' + total + ' ' + safeT('条')
        + (filtered.length !== total ? '（' + safeT('筛选后') + ' ' + filtered.length + '）' : '');
    head.appendChild(title);

    const chips = document.createElement('div');
    chips.className = 'tf-range-group';
    for (const f of [['all', '全部'], ['ok', '成功'], ['error', '异常'], ['estimated', '估算']]) {
        chips.appendChild(tfChip(safeT(f[1]), tfCallLogFilter === f[0], () => {
            if (tfCallLogFilter === f[0]) return;
            tfCallLogFilter = f[0];
            tfCallLogPage = 1;
            safeUpdateUI();
        }));
    }
    head.appendChild(chips);

    const meta = document.createElement('div');
    meta.className = 'tf-writing-hint';
    meta.textContent = safeT('合计') + ' ' + fmtMoney(s, cost)
        + ' · ' + safeT('保留') + ' ' + cfg.retentionDays + ' ' + safeT('天')
        + (tfCallLogStoreOk === false ? ' · ' + safeT('本机存储不可用，本次记录只保留在内存') : '');
    head.appendChild(meta);
    container.appendChild(head);

    const actions = document.createElement('div');
    actions.className = 'tf-btn-row';
    actions.appendChild(tfButton(safeT('导出 CSV'), () => {
        if (!filtered.length) { tfNotify(safeT('还没有可导出的记录')); return; }
        tfDownload('sillytoken-calllog_' + tfCallStamp() + '.csv', tfCallLogBuildCsv(filtered), 'text/csv;charset=utf-8');
    }, 'tf-diag-btn'));
    actions.appendChild(tfButton(safeT('导出 NDJSON'), () => {
        if (!filtered.length) { tfNotify(safeT('还没有可导出的记录')); return; }
        tfDownload('sillytoken-calllog_' + tfCallStamp() + '.ndjson', tfCallLogBuildNdjson(filtered), 'application/x-ndjson');
    }, 'tf-diag-btn'));
    actions.appendChild(tfButton(safeT('清空记录'), () => {
        if (!total) { tfNotify(safeT('还没有调用记录')); return; }
        let yes = false;
        try { yes = confirm(safeT('删除全部调用记录？此操作不可撤销')); } catch { yes = false; }
        if (!yes) return;
        tfClearCallLog().then(() => {
            tfCallLogPage = 1;
            tfNotify(safeT('已清空调用记录'));
            safeUpdateUI();
        });
    }, 'tf-diag-btn'));
    container.appendChild(actions);

    const list = document.createElement('div');
    list.className = 'tf-call-list';
    if (!filtered.length) {
        const empty = document.createElement('div');
        empty.className = 'tf-log-empty';
        empty.textContent = total
            ? safeT('当前筛选下没有记录')
            : safeT('还没有调用记录 · 发出一次生成后这里会出现（统计关闭时不记录）');
        list.appendChild(empty);
    } else {
        const rows = filtered.slice(0, tfCallLogPage * TF_CALL_LOG_PAGE);
        for (const r of rows) list.appendChild(tfCallRow(r, s));
        container.appendChild(list);
        if (filtered.length > rows.length) {
            const more = tfButton(safeT('加载更多') + '（' + rows.length + ' / ' + filtered.length + '）', () => {
                tfCallLogPage += 1;
                safeUpdateUI();
            }, 'tf-diag-btn');
            more.className += ' tf-call-more';
            container.appendChild(more);
        }
        return;
    }
    container.appendChild(list);
}

function renderLogPage(container, s) {
    const page = document.createElement('div');
    page.className = 'tf-manage';

    const subbar = document.createElement('div');
    subbar.className = 'tf-subtabs';
    for (const sub of [['calls', '调用记录'], ['runtime', '运行日志']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'tf-subtab-btn' + (tfCallLogSub === sub[0] ? ' active' : '');
        b.setAttribute('aria-pressed', String(tfCallLogSub === sub[0]));
        b.textContent = safeT(sub[1]);
        b.addEventListener('click', () => { if (tfCallLogSub !== sub[0]) { tfCallLogSub = sub[0]; safeUpdateUI(); } });
        subbar.appendChild(b);
    }
    page.appendChild(subbar);

    if (tfCallLogSub === 'runtime') renderLogPanel(page, s);
    else renderCallLogList(page, s);

    container.appendChild(page);
}

function renderLogPanel(container, s) {
    const block = document.createElement('div');
    block.className = 'tf-log-block';

    const title = document.createElement('div');
    title.className = 'tf-model-title';
    title.textContent = '🧾 ' + safeT('运行日志') + ' · ' + tfLogs.length;
    block.appendChild(title);

    const actions = document.createElement('div');
    actions.className = 'tf-btn-row';
    actions.appendChild(tfButton(safeT('复制日志'), () => tfCopy(tfLogsToText(), safeT('已复制')), 'tf-diag-btn'));
    actions.appendChild(tfButton(safeT('复制诊断'), () => tfCopy(tfJson(tfDiagnostics()), safeT('已复制')), 'tf-diag-btn'));
    actions.appendChild(tfButton(safeT('导出'), () => tfDownload('sillytoken-logs.json',
        JSON.stringify({ diagnostics: tfDiagnostics(), logs: tfLogs.slice(-200) }, null, 2)), 'tf-diag-btn'));
    actions.appendChild(tfButton(safeT('清空'), () => { tfClearLogs(); safeUpdateUI(); }, 'tf-diag-btn'));
    block.appendChild(actions);

    const list = document.createElement('div');
    list.className = 'tf-log-list';
    const recent = tfLogs.slice(-TF_LOG_VIEW).reverse();
    if (!recent.length) {
        const empty = document.createElement('div');
        empty.className = 'tf-log-empty';
        empty.textContent = safeT('暂无日志');
        list.appendChild(empty);
    }
    for (const entry of recent) {
        const row = document.createElement('div');
        row.className = 'tf-log-row tf-log-' + entry.level;

        const time = document.createElement('span');
        time.className = 'tf-log-time';
        time.textContent = entry.at;

        const body = document.createElement('span');
        body.className = 'tf-log-body';
        body.textContent = entry.stage + ' · ' + entry.message + (entry.details ? ' ' + tfJson(entry.details) : '');

        row.appendChild(time);
        row.appendChild(body);
        list.appendChild(row);
    }
    block.appendChild(list);
    container.appendChild(block);
}

// 给排障用的全局入口（世界书脚本 __wbmCacheInspectorDiagnostics 的对应物）
try {
    globalThis.__sillyTokenDiagnostics = tfDiagnostics;
    globalThis.__sillyTokenLogs = () => tfLogs.slice();
    // v2.11.0：调用日志的自查入口（手机上没有 DevTools，只能靠这个把现场取出来）
    globalThis.__sillyTokenCallLog = {
        list: () => tfCallLogHot.slice(),
        count: () => tfCallLogHot.length,
        push: (rec) => tfPushCallRecord(rec),
        clear: () => tfClearCallLog(),
        csv: () => tfCallLogBuildCsv(tfCallLogFiltered()),
        make: (capture, opts) => tfMakeCallRecord(capture, opts),
    };
} catch { /* ignore */ }

/* ============================================================
 *  v2.4.0 · 范围化用量统计面板
 *  对齐 DeepSeek 开放平台 / New API 的视图：
 *    · 时间范围：预设（今天 / 近 7 天 / 本周 / 近 30 天 / 本月 / 全部）
 *      + 自定义起止日期（点范围条展开，原生 date 输入，平板上直接弹系统日历）
 *    · 日柱图按「连续日期」铺满，缺日补 0
 *    · 点选某天 → 下方固定显示当天按模型明细（平板上没有 hover）
 *    · 模型明细：费用 / 占比 / token / 输入 / 输出 / 缓存 / 命中率 / 请求数
 *    · 分组维度：按模型 / 按厂商
 *
 *  v2.4.0 起「范围」是唯一事实来源：图表与明细表共用同一个范围。
 * ============================================================ */

const TF_CHART_MAX_DAYS = 60;       // 柱子最多画这么多天，超出的部分只在合计里体现
const TF_CHART_LABELS = 6;          // 横轴最多显示几个日期刻度
const TF_TABLE_ROWS = 30;

const TF_PRESETS = [
    { id: 'today', label: '今天' },
    { id: '7d', label: '近 7 天' },
    { id: 'week', label: '本周' },
    { id: '30d', label: '近 30 天' },
    { id: 'month', label: '本月' },
    { id: 'all', label: '全部' },
];

let tfRange = { mode: 'preset', id: '7d', from: '', to: '' };
let tfRangeLoaded = false;
let tfPickerOpen = false;
let tfGroupMode = 'model';
let tfSelectedDay = null;
const tfUnpricedWarned = new Set();

/* ============================================================
 *  模型名归一化 + 别名（自动推断，可手动覆盖）
 *  归一化只做「去掉装饰」，不做有损猜测：
 *    deepseek/deepseek-v4-flash:free  ->  deepseek-v4-flash
 *    claude-3-5-sonnet-20260101       ->  claude-3-5-sonnet
 *  真正容易搞错的（deepseek-flash 到底是不是 deepseek-v4-flash）
 *  交给「显著词匹配 + 别名表」，并且命中方式会在界面上标出来。
 * ============================================================ */

const TF_VERSION_TOKEN = /^(v?\d+([.\-]\d+)*|\d+[bkm]|preview|latest|beta|rc|stable|exp|free|nitro)$/;

function tfCanonicalModel(name) {
    let n = String(name || '').toLowerCase().trim();
    n = n.replace(/^\[[^\]]{1,10}\]\s*[-_]?/, '');                        // [NV] 这类中转标记
    n = n.replace(/^[\u4e00-\u9fff]{1,10}[-_]/, '');                       // 假流式- / 官转- 这类中文前缀
    n = n.replace(/^[a-z0-9_.-]+\//, '');                                  // vendor/ 前缀
    n = n.replace(/[_\s]+/g, '-');
    n = n.replace(/-(20\d{6}|20\d{2}-\d{2}-\d{2})$/, '');                  // 日期尾巴
    // search = 带联网检索的同款模型，token 单价不变（检索另计费），当装饰剥掉
    n = n.replace(/[-:](preview|latest|beta|rc|stable|exp|free|nitro|search)\d*$/g, '');
    n = n.replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
    return n;
}

/** 去掉版本/修饰词后剩下的「显著词」：gemini-3.5-flash -> [gemini, flash] */
function tfSignificantTokens(canonical) {
    return String(canonical || '').split('-').filter((t) => t && !TF_VERSION_TOKEN.test(t));
}

/** 只取版本/修饰词：gemini-3.5-flash -> [3.5]；deepseek-flash -> []（没有版本信息） */
function tfVersionTokens(canonical) {
    // 26b / 120b / 4b 这类是参数量标签，不是代际：不参与"跨版本"比较
    return String(canonical || '').split('-')
        .filter((t) => t && TF_VERSION_TOKEN.test(t) && !/^\d+[bkm]$/.test(t));
}

function tfAliasList(entry) {
    const raw = entry && entry.aliases;
    if (!raw) return [];
    const list = Array.isArray(raw) ? raw : String(raw).split(/[,，;；\s]+/);
    return list.map(tfCanonicalModel).filter(Boolean);
}

function tfProviderOf(model, price) {
    const n = String((price && price.matchedName) || model || '').toLowerCase();
    if (n.includes('deepseek')) return 'DeepSeek';
    if (n.includes('claude') || n.includes('anthropic')) return 'Anthropic';
    if (n.includes('gemini') || n.includes('google') || n.includes('palm')) return 'Google';
    if (n.includes('kimi') || n.includes('moonshot')) return 'Moonshot';
    if (n.includes('qwen') || n.includes('tongyi')) return 'Qwen';
    if (n.includes('glm') || n.includes('zhipu')) return 'Zhipu';
    if (/^(gpt|o[1-9]|chatgpt)/.test(n)) return 'OpenAI';
    return '其他';
}

/* ============================================================
 *  价格缺失提醒：检测到就用 Toast 弹一次
 * ============================================================ */

function tfNotifyUnpricedModel(model, s) {
    const key = String(model || '').trim();
    if (!key || tfUnpricedWarned.has(key)) return;
    tfUnpricedWarned.add(key);

    let names = [key];
    try { names = [...new Set(collectUnpricedModels(s).map((m) => m.name))]; } catch { /* ignore */ }

    tfLog('warn', 'price.missing', '检测到未设单价的模型：' + key, {
        model: key, unpricedTotal: names.length, models: names.slice(0, 10),
    });

    // 模型名来自 API 响应，塞进 Toast 前把尖括号去掉（各宿主对 toast 文本的转义策略不一样）
    const safeName = String(key).replace(/[<>&]/g, '');
    try {
        globalThis.Toast?.warning?.(
            safeT('检测到未设单价的模型') + '：' + safeName + '（' + safeT('费用暂记 0，打开悬浮球可一键补入价格表') + '）',
            'SillyToken',
            { timeOut: 10000, extendedTimeOut: 15000, closeButton: true },
        );
    } catch { /* 宿主没有 Toast 就只写日志 */ }
}

/* ============================================================
 *  日期工具（全部按本地时区，和 _todayStr 保持一致）
 * ============================================================ */

function tfTodayDate() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
}

function tfParseDay(str) {
    const parts = String(str || '').split('-').map((x) => parseInt(x, 10));
    if (parts.length < 3 || !parts[0] || !parts[1] || !parts[2]) return tfTodayDate();
    return new Date(parts[0], parts[1] - 1, parts[2]);
}

function tfDayOf(date) {
    return _todayStr(date);
}

function tfAddDays(date, n) {
    const d = new Date(date);
    d.setDate(d.getDate() + n);
    return d;
}

/** 把当前范围解析成 [from, to] 两个本地零点日期 */
function tfRangeBounds(s, range) {
    const today = tfTodayDate();

    if (range && range.mode === 'custom' && range.from) {
        const from = tfParseDay(range.from);
        const to = range.to ? tfParseDay(range.to) : today;
        return from.getTime() <= to.getTime() ? { from, to } : { from: to, to: from };
    }

    switch (range && range.id) {
        case 'today':
            return { from: today, to: today };
        case 'week': {
            const offset = (today.getDay() + 6) % 7;   // 周一为一周之始
            return { from: tfAddDays(today, -offset), to: today };
        }
        case '30d':
            return { from: tfAddDays(today, -29), to: today };
        case 'month':
            return { from: new Date(today.getFullYear(), today.getMonth(), 1), to: today };
        case 'all': {
            const dates = (Array.isArray(s && s.history) ? s.history : [])
                .map((h) => (h && h.date) || '')
                .filter(Boolean)
                .sort();
            return { from: dates.length ? tfParseDay(dates[0]) : today, to: today };
        }
        case '7d':
        default:
            return { from: tfAddDays(today, -6), to: today };
    }
}

/**
 * 图表用的连续日期轴。
 * 只有「画柱子」被限制在 TF_CHART_MAX_DAYS 天内，
 * 合计与明细表仍然覆盖完整范围（clamped=true 时界面会说明）。
 */
function tfChartAxis(bounds) {
    const span = Math.round((bounds.to.getTime() - bounds.from.getTime()) / 86400000) + 1;
    const clamped = span > TF_CHART_MAX_DAYS;
    const start = clamped ? tfAddDays(bounds.to, -(TF_CHART_MAX_DAYS - 1)) : bounds.from;
    const count = clamped ? TF_CHART_MAX_DAYS : Math.max(1, span);
    const axis = [];
    for (let i = 0; i < count; i++) axis.push(tfDayOf(tfAddDays(start, i)));
    return { axis, clamped };
}

/* ============================================================
 *  范围聚合
 * ============================================================ */

function tfNewBucket() {
    return { in: 0, out: 0, cached: 0, req: 0, cost: 0, est: 0, unpriced: 0, rawNames: {} };
}

function tfAccumulate(bucket, src, rawName) {
    // v2.9.9：归一后再累加 —— 脏桶值（字符串/NaN）不会再污染合计与图表
    bucket.in += tfNum(src.in);
    bucket.out += tfNum(src.out);
    bucket.cached += tfNum(src.cached);
    bucket.req += tfNum(src.req);
    bucket.cost += tfNum(src.cost);
    bucket.est += tfNum(src.est);
    bucket.unpriced += tfNum(src.unpriced);
    if (rawName) bucket.rawNames[rawName] = tfNum(bucket.rawNames[rawName]) + tfNum(src.req);
    return bucket;
}

/**
 * v2.10.1：日明细用的「桶视图」。
 *
 * 为什么要有这一层：`days[].models` 以前是把 history 里的原始桶直接透传给渲染层，
 * 于是脏值（字符串 / NaN / 根本不是对象）会一路直达 DOM；显示调用次数后，
 * 这些桶会印出 `undefined 次`、`abc 次`。这里一次性归一，并顺手回答两个问题：
 *   1. req 到底记到没有（reqKnown）—— 旧版本归档的桶可能压根没有 req 字段，
 *      经 tfNum 后变成 0，若直接显示「0 次」等于断言"这天没调用过"，是假账。
 *   2. 父桶 req 为 0 但 sources 子桶有值时兜底求和（外部/半合并备份才可能出现）。
 *
 * 判据可证明：recordUsage 只在「拿到真实 usage」与「本地估算兜底」两处被调用，
 * 且 requests 恒为 1，因此本插件任何版本都写不出「有 token 而 req=0」的桶。
 */
function tfDayBucketView(entry) {
    const src = (entry && typeof entry === 'object') ? entry : {};
    const inTok = tfNum(src.in);
    const outTok = tfNum(src.out);
    const cachedTok = tfNum(src.cached);
    const total = inTok + outTok + cachedTok;

    let req = tfNum(src.req);
    let reqFromSources = false;
    if (req === 0 && src.sources && typeof src.sources === 'object') {
        let summed = 0;
        for (const key of Object.keys(src.sources)) {
            const sub = src.sources[key];
            if (sub && typeof sub === 'object') summed += tfNum(sub.req);
        }
        if (summed > 0) { req = summed; reqFromSources = true; }
    }

    return {
        in: inTok,
        out: outTok,
        cached: cachedTok,
        cost: tfNum(src.cost),
        est: tfNum(src.est),
        unpriced: tfNum(src.unpriced),
        req,
        // 有 token 却记不到次数 = 旧数据缺字段，界面显示「—」而不是「0 次」
        reqKnown: req > 0 || total === 0,
        reqFromSources,
        sources: (src.sources && typeof src.sources === 'object') ? src.sources : null,
    };
}

/**
 * 聚合当前范围。
 *   今天     —— 用实时 dailyStats（它是滚动的）
 *   其余日子 —— 逐日累加 history 里的按模型用量
 *   全部     —— 直接用 stats.models（全量最准），图表仍用 history
 * 没有「按模型用量」的老历史条目会被计入总计但无法归到具体模型，
 * 计进 legacyDays 并在界面上说明。
 */
function tfAggregateRange(s, range) {
    const bounds = tfRangeBounds(s, range);
    const chart = tfChartAxis(bounds);
    const fromKey = tfDayOf(bounds.from);
    const toKey = tfDayOf(bounds.to);
    const dayMap = new Map();
    const byModel = new Map();
    const byProvider = new Map();
    // v2.9.0 渠道聚合：source 有分桶的记录按口径归类；
    // 没来源的老记录先看「天级补丁」（数据层见 s.dayPatches），没有补丁归「未知」
    const byChannel = new Map();
    // v2.9.4：一天可以有多条补丁（gemini→甲、doubao→乙、再加一条无前缀兜底）。
    // v2.9.5：补丁支持区间形态 {from, to, pattern, channel}（to 空 = 从起日起到最新），
    // 与单日形态 {date, ...} 混用；匹配顺序统一见 accChannels。
    const DAY_ALL = '0000-00-00';
    const DAY_MAX = '9999-99-99';
    const patchListAll = [];
    for (const p of (s.dayPatches || [])) {
        if (p && p.channel && (p.date || p.from || p.to !== undefined)) {
            if (p.date) patchListAll.push(p);
            else patchListAll.push({
                from: p.from ? String(p.from) : DAY_ALL,
                to: p.to ? String(p.to) : DAY_MAX,
                pattern: p.pattern || '',
                channel: p.channel,
                range: true,
            });
        }
    }
    const patchesForDay = (dayDate) => {
        if (!dayDate) return [];
        const out = [];
        for (const p of patchListAll) {
            if (p.date ? String(p.date) === String(dayDate) : (String(dayDate) >= p.from && String(dayDate) <= p.to)) out.push(p);
        }
        return out;
    };
    const summary = { ...tfNewBucket(), legacyDays: 0, legacyTokens: 0, legacyCost: 0 };

    const addModel = (name, entry) => {
        const price = getPriceFor(s, name);
        const groupKey = (price && price.matchedBy !== 'none')
            ? tfCanonicalModel(price.matchedName)
            : tfCanonicalModel(name);
        if (!byModel.has(groupKey)) {
            byModel.set(groupKey, {
                key: groupKey,
                display: (price && price.matchedName) || name,
                price,
                ...tfNewBucket(),
            });
        }
        const bucket = byModel.get(groupKey);
        bucket.price = price;
        tfAccumulate(bucket, entry, name);
        tfAccumulate(summary, entry, name);

        const provider = tfProviderOf(name, price);
        if (!byProvider.has(provider)) byProvider.set(provider, { key: provider, ...tfNewBucket() });
        tfAccumulate(byProvider.get(provider), entry, name);
    };

    const pushChannel = (name, src) => {
        let b = byChannel.get(name);
        if (!b) { b = { key: name, display: name, ...tfNewBucket() }; byChannel.set(name, b); }
        tfAccumulate(b, src, null);
    };

    /** 一天的某个模型桶 → 渠道。有 sources 的按口径归；老记录按补丁/未知归 */
    const accChannels = (name, entry, dayDate) => {
        if (!entry) return;
        const keys = (entry.sources && typeof entry.sources === 'object') ? Object.keys(entry.sources) : null;
        if (keys && keys.length) {
            // v2.9.7 渠道修复 1b：模型桶里可能同时有「带来源 + 不带来源」两种request
            // （估算兜底走不到网络层、宿主路径偶尔没补到标记）。旧版只把带来源的
            // 子桶归进渠道，剩下的整块静默消失，渠道合计 < 页头合计。
            let rest = null;
            const sum = { in: 0, out: 0, cached: 0, req: 0, cost: 0, est: 0, unpriced: 0 };
            for (const k of keys) {
                const sub = entry.sources[k];
                if (!sub || typeof sub !== 'object') continue;
                for (const f of Object.keys(sum)) sum[f] += tfNum(sub[f]);
                // v2.9.9：口径满 20 后溢出的都并进 other —— 给个能看懂的标签，
                // 否则它们会混在「未归类」里，看不出是「超出上限被合并」的
                const label = tfChannelOfSource(s, k) || (k === 'other' ? safeT('其他口径（超出上限）') : safeT('未归类'));
                pushChannel(label, sub);
            }
            for (const f of Object.keys(sum)) {
                const rem = tfNum(entry[f]) - sum[f];
                if (rem > 0) { rest = rest || { in: 0, out: 0, cached: 0, req: 0, cost: 0, est: 0, unpriced: 0 }; rest[f] = rem; }
            }
            if (rest) pushChannel(safeT('未知（旧记录）'), rest);
            return;
        }
        // v2.9.3 修复过的分支（v2.9.4 升级为多条补丁，v2.9.5 支持区间）：
        // 无补丁 → 「未知」；多条补丁按「前缀条优先、无前缀兜底、先定义先匹配」。
        // 前缀按归一化名字比对（剥 假流式-/FB[NV]/vendor/-preview 等装饰），原始名前缀兜底。
        const list = patchesForDay(dayDate);
        if (!list || !list.length) {
            pushChannel(safeT('未知（旧记录）'), entry);
            return;
        }
        const canon = tfCanonicalModel(String(name || ''));
        const rawLow = String(name || '').toLowerCase();
        const ordered = list.filter((p) => p.pattern).concat(list.filter((p) => !p.pattern));
        for (const patch of ordered) {
            const pat = String(patch.pattern || '').trim().toLowerCase();
            if (!pat) { pushChannel(patch.channel, entry); return; }   // 兜底：剩下的全归它
            // v2.9.7（审查第 3 条）：前缀本身可能就是个装饰（[NV]/假流式-），
            // 归一化后空串 —— startsWith('') 恒真，会把当天所有模型抢进这一条。
            // 修复：只有非空归一化才有 startsWith 权利；空串时退回原始名前缀比对。
            const patCanon = tfCanonicalModel(pat);
            if ((patCanon && canon.startsWith(patCanon)) || rawLow.startsWith(pat)) { pushChannel(patch.channel, entry); return; }
        }
        pushChannel(safeT('未知（旧记录）'), entry);
    };

    if (range && range.mode === 'preset' && range.id === 'all') {
        // 合计 / 按模型 / 按厂商 维持 lifetime 原样（包含超过保留天数的部分）
        for (const [name, entry] of Object.entries(s.stats.models || {})) addModel(name, entry);
        for (const rec of (s.history || [])) {
            if (rec && rec.date) dayMap.set(rec.date, rec);
        }
        // v2.9.4：「全部」的渠道聚合改走「逐日」路径 —— 有日期，天级补丁才能生效
        // （旧实现在 lifetime 桶上归渠道，没有日期上下文，补丁全部失效，
        //   用户把「按天归组」补满也看不到 —— 真机反馈）。
        const live = tfTodayStats(s);
        if (live && live.date) {
            dayMap.set(live.date, { date: live.date, cost: live.cost || 0, tokens: live.tokens || 0, req: live.req || 0, models: live.models || {} });
        }
        for (const rec of dayMap.values()) {
            const models = rec && rec.models && Object.keys(rec.models).length ? rec.models : null;
            if (models) {
                for (const [name, entry] of Object.entries(models)) accChannels(name, entry, rec.date);
            } else {
                // v2.11.3：「全部」以前只从 s.stats.models 累加，只有日总额的老记录
                // （没有 models 桶）一分钱都进不了合计 —— 于是「全部」比「近 30 天」还小，
                // 用户会以为历史被清掉了。这里把它们的标量补齐，和区间分支同一个口径。
                summary.legacyDays += 1;
                summary.legacyCost += tfNum(rec.cost);
                summary.legacyTokens += tfNum(rec.tokens);
                summary.cost += tfNum(rec.cost);
                summary.req += tfNum(rec.req);
            }
        }
    } else {
        const inRange = (date) => date >= fromKey && date <= toKey;
        for (const rec of (s.history || [])) {
            if (!rec || !rec.date || !inRange(rec.date)) continue;
            dayMap.set(rec.date, rec);
        }
        // 今天以实时 dailyStats 为准（history 里那条是归档快照）
        const live = tfTodayStats(s);
        if (live && live.date && inRange(live.date)) {
            dayMap.set(live.date, {
                date: live.date,
                cost: live.cost || 0,
                tokens: live.tokens || 0,
                req: live.req || 0,
                models: live.models || {},
            });
        }
        for (const rec of dayMap.values()) {
            const models = rec.models && Object.keys(rec.models).length ? rec.models : null;
            if (models) {
                for (const [name, entry] of Object.entries(models)) {
                    addModel(name, entry);
                    accChannels(name, entry, rec.date);
                }
            } else {
                // 老条目只有总量、没有按模型明细：单独计数。
                // 不能塞进「输入」里 —— 那会把输入抬高、把命中率压低。
                summary.legacyDays += 1;
                // v2.9.9：归一再累加（老条目没经过模型桶归一）
                summary.legacyCost += tfNum(rec.cost);
                summary.legacyTokens += tfNum(rec.tokens);
                summary.cost += tfNum(rec.cost);
                summary.req += tfNum(rec.req);
            }
        }
    }

    const days = chart.axis.map((date) => {
        const rec = dayMap.get(date);
        // v2.10.1：按模型桶在这里归一（见 tfDayBucketView），渲染层不再接触原始脏值
        const rawModels = (rec && rec.models && typeof rec.models === 'object') ? rec.models : {};
        const models = {};
        for (const name of Object.keys(rawModels)) models[name] = tfDayBucketView(rawModels[name]);
        const tokens = rec ? tfNum(rec.tokens) : 0;
        const req = rec ? tfNum(rec.req) : 0;
        return {
            date,
            cost: rec ? tfNum(rec.cost) : 0,
            tokens,
            req,
            // 同样的问题也存在于「日级次数」：旧导入可能没有 req（或写成字符串）
            reqKnown: req > 0 || tokens === 0,
            models,
            hasRecord: !!rec,
            hasModels: Object.keys(models).length > 0,
        };
    });

    return {
        rangeId: (range && range.mode === 'custom') ? 'custom' : ((range && range.id) || '7d'),
        axis: chart.axis,
        clamped: chart.clamped,
        from: fromKey,
        to: toKey,
        days,
        summary,
        models: [...byModel.values()],
        providers: [...byProvider.values()],
        channels: [...byChannel.values()],
    };
}

function tfGroupList(stats) {
    if (tfGroupMode === 'provider') return stats.providers;
    if (tfGroupMode === 'channel') return stats.channels;
    return stats.models;
}

function tfHitRate(bucket) {
    const total = (bucket.cached || 0) + (bucket.in || 0);
    return total > 0 ? (bucket.cached || 0) / total : null;
}

function tfTotalTokens(bucket) {
    return (bucket.in || 0) + (bucket.out || 0) + (bucket.cached || 0);
}

/* ============================================================
 *  渲染
 * ============================================================ */

// 「相当于《X》N 本」用的书固定下来：旧版每次重绘都 Math.random()，
// 于是点一下柱子、切一下范围，这句话就换一本书。
let tfStoryBook = null;
function tfPickStoryBook(list) {
    if (!tfStoryBook && Array.isArray(list) && list.length) {
        tfStoryBook = list[Math.floor(Math.random() * list.length)];
    }
    return tfStoryBook || { name: '—', chars: 1 };
}

function tfChip(label, active, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tf-range-chip' + (active ? ' active' : '');
    // v2.11.1：选中态不能只靠颜色 —— 补上 aria-pressed，屏幕阅读器才知道哪个生效
    btn.setAttribute('aria-pressed', String(!!active));
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
}

function tfSaveRange(s) {
    s.statsRange = { mode: tfRange.mode, id: tfRange.id, from: tfRange.from, to: tfRange.to };
    saveSettingsDebounced();
}

function tfApplyCustom(s, from, to) {
    const bounds = tfRangeBounds(s, tfRange);
    tfRange = {
        mode: 'custom',
        id: 'custom',
        from: from || tfDayOf(bounds.from),
        to: to || tfDayOf(bounds.to),
    };
    tfSelectedDay = null;
    tfSaveRange(s);
    safeUpdateUI();
}

function tfRenderRangePicker(container, s) {
    const bounds = tfRangeBounds(s, tfRange);

    // 第一排：预设 + 分组维度
    const row = document.createElement('div');
    row.className = 'tf-range-row';

    const presets = document.createElement('div');
    presets.className = 'tf-range-group';
    for (const preset of TF_PRESETS) {
        const active = tfRange.mode === 'preset' && tfRange.id === preset.id;
        presets.appendChild(tfChip(safeT(preset.label), active, () => {
            tfRange = { mode: 'preset', id: preset.id, from: '', to: '' };
            tfPickerOpen = false;
            tfSelectedDay = null;
            tfSaveRange(s);
            safeUpdateUI();
        }));
    }
    row.appendChild(presets);

    const groups = document.createElement('div');
    groups.className = 'tf-range-group';
    groups.appendChild(tfChip(safeT('按模型'), tfGroupMode === 'model', () => { tfGroupMode = 'model'; safeUpdateUI(); }));
    groups.appendChild(tfChip(safeT('按厂商'), tfGroupMode === 'provider', () => { tfGroupMode = 'provider'; safeUpdateUI(); }));
    groups.appendChild(tfChip(safeT('按渠道'), tfGroupMode === 'channel', () => { tfGroupMode = 'channel'; safeUpdateUI(); }));
    row.appendChild(groups);
    container.appendChild(row);

    // 第二排：范围条（点开选起止日期）
    const bar = document.createElement('button');
    bar.type = 'button';
    bar.className = 'tf-range-bar'
        + (tfPickerOpen ? ' open' : '')
        + (tfRange.mode === 'custom' ? ' is-custom' : '');
    bar.title = safeT('点这里选起止日期');

    const barIcon = document.createElement('span');
    barIcon.className = 'tf-range-bar-icon';
    barIcon.textContent = '📅';

    const barText = document.createElement('span');
    barText.className = 'tf-range-bar-text';
    barText.textContent = tfDayOf(bounds.from) + ' 00:00 ~ ' + tfDayOf(bounds.to) + ' 23:00';

    bar.appendChild(barIcon);
    bar.appendChild(barText);
    if (tfRange.mode === 'custom') {
        const tag = document.createElement('span');
        tag.className = 'tf-range-bar-tag';
        tag.textContent = safeT('自定义');
        bar.appendChild(tag);
    }
    const caret = document.createElement('span');
    caret.className = 'tf-range-bar-caret';
    caret.textContent = tfPickerOpen ? '▲' : '▼';
    bar.appendChild(caret);

    bar.addEventListener('click', () => {
        tfPickerOpen = !tfPickerOpen;
        safeUpdateUI();
    });
    container.appendChild(bar);

    if (tfPickerOpen) container.appendChild(tfBuildRangeEditor(s, bounds));
}

function tfBuildRangeEditor(s, bounds) {
    const box = document.createElement('div');
    box.className = 'tf-range-editor';

    // 起始 / 结束：用原生 date 输入，平板上点一下就是系统日历，触控友好且不会写错
    const fields = document.createElement('div');
    fields.className = 'tf-range-fields';

    const makeField = (label, value, onPick) => {
        const wrap = document.createElement('label');
        wrap.className = 'tf-range-field';
        const cap = document.createElement('span');
        cap.className = 'tf-range-field-cap';
        cap.textContent = label;
        const input = document.createElement('input');
        input.type = 'date';
        input.className = 'tf-range-date';
        input.value = value;
        input.addEventListener('change', () => onPick(input.value));
        wrap.appendChild(cap);
        wrap.appendChild(input);
        return wrap;
    };

    fields.appendChild(makeField(safeT('起始时间'), tfDayOf(bounds.from), (v) => tfApplyCustom(s, v, null)));

    const sep = document.createElement('span');
    sep.className = 'tf-range-sep';
    sep.textContent = '~';
    fields.appendChild(sep);

    fields.appendChild(makeField(safeT('结束时间'), tfDayOf(bounds.to), (v) => tfApplyCustom(s, null, v)));
    box.appendChild(fields);

    // 快捷：和上面那排预设一致，点了立刻生效
    const quick = document.createElement('div');
    quick.className = 'tf-range-quick';
    const todayKey = tfDayOf(tfTodayDate());
    for (const preset of TF_PRESETS) {
        if (preset.id === 'all') continue;
        const picked = tfRangeBounds(s, { mode: 'preset', id: preset.id });
        const active = tfRange.mode === 'custom'
            && tfDayOf(picked.from) === tfDayOf(bounds.from)
            && tfDayOf(picked.to) === tfDayOf(bounds.to);
        quick.appendChild(tfChip(safeT(preset.label), active, () => {
            tfRange = { mode: 'custom', id: preset.id, from: tfDayOf(picked.from), to: tfDayOf(picked.to) };
            tfSelectedDay = null;
            tfSaveRange(s);
            safeUpdateUI();
        }));
    }
    box.appendChild(quick);

    const actions = document.createElement('div');
    actions.className = 'tf-range-actions';
    actions.appendChild(tfButton(safeT('今天'), () => tfApplyCustom(s, todayKey, todayKey), 'tf-diag-btn'));
    actions.appendChild(tfButton(safeT('清除'), () => {
        tfRange = { mode: 'preset', id: '7d', from: '', to: '' };
        tfPickerOpen = false;
        tfSelectedDay = null;
        tfSaveRange(s);
        safeUpdateUI();
    }, 'tf-diag-btn'));
    box.appendChild(actions);

    return box;
}

function tfRenderSummary(container, s, stats) {
    const box = document.createElement('div');
    box.className = 'tf-summary';

    const head = document.createElement('div');
    head.className = 'tf-summary-head';
    const money = document.createElement('div');
    money.className = 'tf-summary-money';
    money.textContent = fmtMoney(s, stats.summary.cost || 0);
    const meta = document.createElement('div');
    meta.className = 'tf-summary-meta';
    meta.textContent = tfGroupList(stats).length + ' ' + safeT('个分组') + ' · ' + (stats.summary.req || 0) + ' ' + safeT('次请求');
    head.appendChild(money);
    head.appendChild(meta);
    box.appendChild(head);

    const cells = document.createElement('div');
    cells.className = 'tf-summary-cells';
    const cell = (label, value) => {
        const d = document.createElement('div');
        d.className = 'tf-summary-cell';
        const v = document.createElement('div');
        v.className = 'tf-writing-val';
        v.textContent = value;
        const l = document.createElement('div');
        l.className = 'tf-writing-label';
        l.textContent = label;
        d.appendChild(v);
        d.appendChild(l);
        return d;
    };
    cells.appendChild(cell(safeT('总 Token'), fmtTokens(tfTotalTokens(stats.summary))));
    cells.appendChild(cell(safeT('输入'), fmtTokens(stats.summary.in || 0)));
    cells.appendChild(cell(safeT('输出'), fmtTokens(stats.summary.out || 0)));
    cells.appendChild(cell(safeT('缓存命中'), fmtTokens(stats.summary.cached || 0)));
    const rate = tfHitRate(stats.summary);
    cells.appendChild(cell(safeT('命中率'), rate === null ? '—' : (rate * 100).toFixed(1) + '%'));
    box.appendChild(cells);

    if (stats.summary.est > 0) {
        const est = document.createElement('div');
        est.className = 'tf-writing-hint';
        est.textContent = '⚠ ' + safeT('其中 {n} 次为本地估算').replace('{n}', String(stats.summary.est));
        box.appendChild(est);
    }
    if (stats.summary.legacyDays > 0) {
        const legacy = document.createElement('div');
        legacy.className = 'tf-writing-hint';
        legacy.textContent = safeT('有 {n} 天的旧记录没有按模型明细，只计入总计').replace('{n}', String(stats.summary.legacyDays))
            + (stats.summary.legacyTokens ? '（' + fmtTokens(stats.summary.legacyTokens) + ' token）' : '');
        box.appendChild(legacy);
    }

    container.appendChild(box);
}

function tfRenderChart(container, s, stats) {
    const block = document.createElement('div');
    block.className = 'tf-chart';

    const title = document.createElement('div');
    title.className = 'tf-model-title';
    // 范围很长时柱子只画得下 TF_CHART_MAX_DAYS 天，必须说明，
    // 否则用户会以为图表和上面的合计对不上是算错了
    const clampedNote = stats.clamped
        ? ' · ' + safeT('图表最多显示 {n} 天').replace('{n}', String(TF_CHART_MAX_DAYS))
        : '';
    title.textContent = '📈 ' + safeT('每日消费') + clampedNote + ' · ' + safeT('点柱子看当天明细');
    block.appendChild(title);

    const maxCost = Math.max(0, ...stats.days.map((d) => d.cost || 0));
    const bars = document.createElement('div');
    bars.className = 'tf-chart-bars';

    const labelEvery = Math.max(1, Math.ceil(stats.days.length / TF_CHART_LABELS));
    stats.days.forEach((day, index) => {
        const col = document.createElement('button');
        col.type = 'button';
        col.className = 'tf-chart-col' + (tfSelectedDay === day.date ? ' selected' : '');
        // v2.10.1：tooltip 与无障碍标签也带上次数（桌面/平板带指针时这是唯一入口）
        const colReqText = (day.reqKnown === false) ? '—' : (tfNum(day.req) + ' ' + safeT('次'));
        col.title = day.date + ' · ' + fmtMoney(s, day.cost || 0) + ' · ' + fmtTokens(day.tokens || 0) + ' · ' + colReqText;
        col.setAttribute('aria-label', day.date + ' ' + safeT('当天明细') + '：' + colReqText);

        const bar = document.createElement('div');
        bar.className = 'tf-chart-bar' + ((day.cost || 0) > 0 ? '' : ' empty');
        const pct = maxCost > 0 ? ((day.cost || 0) / maxCost) * 100 : 0;
        bar.style.height = ((day.cost || 0) > 0 ? Math.max(4, pct) : 2) + '%';
        col.appendChild(bar);

        const label = document.createElement('span');
        label.className = 'tf-chart-label';
        label.textContent = (index % labelEvery === 0 || index === stats.days.length - 1)
            ? day.date.slice(5).replace('-', '/')
            : '';
        col.appendChild(label);

        col.addEventListener('click', () => {
            tfSelectedDay = tfSelectedDay === day.date ? null : day.date;
            safeUpdateUI();
        });
        bars.appendChild(col);
    });
    block.appendChild(bars);

    container.appendChild(block);
}

let tfPatchDraftOpen = false;
// v2.11.3：表单输入暂存在这里。旧版把值只放在 DOM 上，任何一次 safeUpdateUI
// （自动刷新、别处点了按钮）都会重建表单、把用户正在打的字清空。
let tfPatchDraft = null;
let tfPatchListOpen = false;   // v2.9.8：渠道子页补丁清单默认收起

/** 汇总四层记账里见过的所有口径（key → 请求次数/token），供「口径速配」展示 */function tfCollectSeenSourceKeys(s) {
    const seen = new Map();
    const sources = [s?.stats?.models, s?.session?.models, s?.dailyStats?.models];
    if (Array.isArray(s?.history)) for (const rec of s.history) if (rec && rec.models) sources.push(rec.models);
    for (const models of sources) {
        for (const m of Object.values(models || {})) {
            if (!m || typeof m.sources !== 'object' || !m.sources) continue;
            for (const [sk, sv] of Object.entries(m.sources)) {
                if (!sk || typeof sv !== 'object' || !sv) continue;
                const agg = seen.get(sk) || { req: 0, tokens: 0 };
                agg.req += tfNum(sv.req);
                agg.tokens += tfNum(sv.in) + tfNum(sv.out) + tfNum(sv.cached);
                seen.set(sk, agg);
            }
        }
    }
    // 带地址的口径（网站/反代）排前面，纯类型靠后；各按请求次数排序
    return [...seen.entries()]
        .map(([key, agg]) => ({ key, req: agg.req, tokens: agg.tokens }))
        .sort((a, b) => {
            const wa = (a.key.startsWith('custom:') || a.key.startsWith('proxy:')) ? 0 : 1;
            const wb = (b.key.startsWith('custom:') || b.key.startsWith('proxy:')) ? 0 : 1;
            return wa - wb || b.req - a.req;
        });
}

/** v2.9.5 归组补丁清单：单日/区间补丁汇总展示，逐条撤销 */
function renderPatchList(container, s) {
    const list = (s.dayPatches || []).filter((p) => p && p.channel && (p.date || p.from || (p.to !== undefined && p.to !== null)));
    if (!list.length) return;
    const box = document.createElement('div');
    box.className = 'tf-seen';
    // v2.9.8：补丁多了之后一长串太占地方 —— 默认收起，点标题展开/收起
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'tf-pending-head tf-collapse-head';
    head.textContent = (tfPatchListOpen ? '▾ ' : '▸ ') + safeT('已有的归组补丁（单日/区间）') + '（' + list.length + '）';
    head.addEventListener('click', () => { tfPatchListOpen = !tfPatchListOpen; safeUpdateUI(); });
    box.appendChild(head);
    if (!tfPatchListOpen) { container.appendChild(box); return; }
    for (const p of list) {
        const row = document.createElement('div');
        row.className = 'tf-seen-row';
        const label = document.createElement('span');
        label.className = 'tf-seen-key';
        const kind = p.pattern ? safeT('（仅 ') + p.pattern + safeT(' 开头）') : safeT('（整天）');
        label.textContent = p.date
            ? safeT('单日') + ' [' + p.date + '] ' + p.channel + kind
            : safeT('区间') + ' [' + (p.from || '') + ' ~ ' + (p.to || safeT('以后')) + '] ' + p.channel + kind;
        row.appendChild(label);
        const undo = document.createElement('button');
        undo.type = 'button';
        undo.className = 'tf-del';
        undo.textContent = '✕';
        undo.title = safeT('撤销这一条归组');
        undo.addEventListener('click', () => {
            const idx = s.dayPatches.indexOf(p);
            if (idx >= 0) s.dayPatches.splice(idx, 1);
            saveSettingsDebounced();
            safeUpdateUI();
        });
        row.appendChild(undo);
        box.appendChild(row);
    }
    container.appendChild(box);
}

/** v2.9.2 口径速配区：见过的口径 + 下拉归渠道，没归组的排前面 */
function renderSeenSources(container, s) {
    const seen = tfCollectSeenSourceKeys(s);
    if (!seen.length) {
        const hint = document.createElement('div');
        hint.className = 'tf-writing-hint';
        hint.textContent = safeT('还没有记录到任何口径 —— 跑一次真请求后，这里会列出你用过的网站');
        container.appendChild(hint);
        return;
    }
    const rules = tfChannelRules(s);
    const assigned = new Set(Object.keys(rules));
    const unassigned = seen.filter((x) => !assigned.has(x.key));
    const assignedList = seen.filter((x) => assigned.has(x.key));

    const box = document.createElement('div');
    box.className = 'tf-seen';
    const head = document.createElement('div');
    head.className = 'tf-pending-head';
    head.textContent = safeT('见过的口径 —— 下拉归入渠道');
    box.appendChild(head);

    const makeRow = (item, isUnassigned) => {
        const row = document.createElement('div');
        row.className = 'tf-seen-row';
        const label = document.createElement('span');
        label.className = 'tf-seen-key';
        label.textContent = tfSourceLabel(item.key);
        row.appendChild(label);
        const meta = document.createElement('span');
        meta.className = 'tf-seen-meta';
        meta.textContent = item.req + safeT('次') + ' · ' + fmtTokens(item.tokens);
        row.appendChild(meta);

        if (!isUnassigned) {
            const on = document.createElement('span');
            on.className = 'tf-card-badge';
            on.textContent = '→ ' + rules[item.key];
            row.appendChild(on);
            box.appendChild(row);
            return;
        }

        const sel = document.createElement('select');
        sel.className = 'text_pole tf-source-sel';
        const optNew = document.createElement('option');
        optNew.value = '__new__';
        optNew.textContent = '＋ ' + safeT('新渠道…');
        sel.appendChild(optNew);
        for (const c of (s.channels || [])) {
            const o = document.createElement('option');
            o.value = c.name;
            o.textContent = c.name;
            sel.appendChild(o);
        }
        row.appendChild(sel);

        const nameInp = document.createElement('input');
        nameInp.type = 'text';
        nameInp.className = 'text_pole tf-origin-inp';
        nameInp.placeholder = safeT('新渠道名，如：API易自费');
        nameInp.style.display = 'none';
        row.appendChild(nameInp);
        sel.addEventListener('change', () => { nameInp.style.display = sel.value === '__new__' ? '' : 'none'; });

        const save = tfButton(safeT('归入'), () => {
            const key = item.key;
            if (sel.value === '__new__') {
                const name = nameInp.value.trim();
                if (!name) { tfNotify(safeT('渠道名不能为空')); return; }
                if ((s.channels || []).some((c) => c.name === name)) { tfNotify(safeT('已有同名渠道')); return; }
                s.channels.push({ name, sources: [key] });
            } else {
                const c = (s.channels || []).find((x) => x.name === sel.value);
                if (!c) return;
                if (!Array.isArray(c.sources)) c.sources = [];
                if (!c.sources.includes(key)) c.sources.push(key);
            }
            saveSettingsDebounced();
            safeUpdateUI();
        }, 'tf-diag-btn');
        row.appendChild(save);
        box.appendChild(row);
    };

    for (const item of unassigned) makeRow(item, true);
    if (unassigned.length && assignedList.length) {
        const sep = document.createElement('div');
        sep.className = 'tf-writing-hint';
        sep.textContent = safeT('—— 已归组的 ——');
        box.appendChild(sep);
    }
    for (const item of assignedList) makeRow(item, false);

    container.appendChild(box);
}


/** v2.9.0 天级补丁栏：把某天（不真实的来源数据）整体归入某个渠道 */
function renderDayPatchBar(box, s, date) {
    if (!Array.isArray(s.dayPatches)) s.dayPatches = [];
    // v2.9.4：一天可能有多条补丁（不同前缀各归各），全部逐条显示，
    // 每条自带撤销——旧版只 find 第一条，其余的存了也看不见。
    // v2.9.5：命中这一天的补丁 = 单日补丁(date 等于当天) + 覆盖到当天的区间补丁
    const list = (s.dayPatches || []).filter((p) => {
        if (!p || !p.channel) return false;
        if (p.date) return String(p.date) === String(date);
        const from = p.from ? String(p.from) : '0000-00-00';
        const to = p.to ? String(p.to) : '9999-99-99';
        return String(date) >= from && String(date) <= to;
    });
    const bar = document.createElement('div');
    bar.className = 'tf-day-patch-bar';
    if (!list.length) {
        const tag = document.createElement('span');
        tag.className = 'tf-day-patch-tag';
        tag.textContent = safeT('这天是老记录？可整体归入某个渠道');
        bar.appendChild(tag);
    }
    for (const p of list) {
        const tag = document.createElement('span');
        tag.className = 'tf-day-patch-tag set';
        const kind = (p.pattern ? safeT('（仅 ') + p.pattern + safeT(' 开头）') : safeT('（整天）'));
        tag.textContent = p.date
            ? safeT('已按天归组') + '：' + p.channel + kind
            : safeT('已按区间归组') + '：' + p.channel + kind
                + ' · ' + safeT('区间') + ' ' + (p.from || '') + ' ~ ' + (p.to || safeT('以后'));
        bar.appendChild(tag);
        const undo = document.createElement('button');
        undo.type = 'button';
        undo.className = 'tf-del';
        undo.textContent = '✕';
        undo.title = safeT('撤销这一条归组');
        undo.addEventListener('click', () => {
            const idx = s.dayPatches.indexOf(p);
            if (idx >= 0) s.dayPatches.splice(idx, 1);
            saveSettingsDebounced();
            safeUpdateUI();
        });
        bar.appendChild(undo);
    }
    bar.appendChild(tfButton(safeT('归入渠道'), () => {
        tfPatchDraftOpen = !tfPatchDraftOpen;
        tfPatchDraft = null;   // 每次打开都按当天重新起步
        safeUpdateUI();
    }, 'tf-diag-btn'));
    box.appendChild(bar);

    if (tfPatchDraftOpen) {
        const dateKey = String(date);
        if (!tfPatchDraft || tfPatchDraft.date !== dateKey) {
            tfPatchDraft = {
                date: dateKey,
                channel: list.length ? (list[0].channel || '') : '',
                pattern: list.length ? (list[0].pattern || '') : '',
                range: false,
                to: '',
            };
        }
        const draft = tfPatchDraft;
        const form = document.createElement('div');
        form.className = 'tf-day-patch-form';
        const names = (s.channels || []).map((c) => c.name).filter(Boolean);
        if (!names.length) {
            const hint = document.createElement('div');
            hint.className = 'tf-writing-hint';
            hint.textContent = safeT('还没有渠道 —— 先到「管理 → 渠道」建一个（系统预填的官方渠道已自动就位）');
            form.appendChild(hint);
        }
        const sel = document.createElement('select');
        sel.className = 'text_pole tf-source-sel';
        for (const n of names) {
            const o = document.createElement('option');
            o.value = n;
            o.textContent = n;
            sel.appendChild(o);
        }
        if (draft.channel) sel.value = draft.channel;
        sel.addEventListener('change', () => { draft.channel = sel.value; });
        // v2.9.4：注意新语义 —— 这天的「哪条渠道」只是表单默认值；
        // 保存的是一条新补丁（同天同前缀 = 覆盖那一条，其它条保留），
        // 多条前缀可以共存（gemini→甲、doubao→乙、无前缀=剩余归丙）。
        form.appendChild(sel);

        const patInp = document.createElement('input');
        patInp.className = 'text_pole tf-origin-inp';
        patInp.placeholder = safeT('可选：只归指定开头的模型（按归一化匹配，假流式- 这类装饰不影响），如 gemini');
        patInp.value = draft.pattern;
        patInp.addEventListener('input', () => { draft.pattern = patInp.value; });
        form.appendChild(patInp);

        // v2.9.5 区间：勾上后填结束日（留空 = 从当天起一直往后），免得一天一天打补丁
        const rangeLine = document.createElement('label');
        rangeLine.className = 'tf-check';
        const rangeCb = document.createElement('input');
        rangeCb.type = 'checkbox';
        rangeCb.checked = !!draft.range;
        rangeCb.addEventListener('change', () => {
            draft.range = rangeCb.checked;
            endInp.style.display = rangeCb.checked ? '' : 'none';
        });
        rangeLine.appendChild(rangeCb);
        rangeLine.appendChild(document.createTextNode(' ' + safeT('做成区间（覆盖一段日子）')));
        form.appendChild(rangeLine);

        const endInp = document.createElement('input');
        endInp.type = 'date';
        endInp.className = 'text_pole tf-origin-inp';
        endInp.placeholder = safeT('结束日（留空 = 从这天起一直往后）');
        endInp.style.display = draft.range ? '' : 'none';
        endInp.value = draft.to;
        endInp.addEventListener('input', () => { draft.to = endInp.value; });
        form.appendChild(endInp);

        const note = document.createElement('div');
        note.className = 'tf-writing-hint';
        note.textContent = safeT('只影响没有来源信息的老记录；新版记录的真实口径不受影响，随时可撤销。区间补丁对区间里的每一天都生效');
        form.appendChild(note);

        const row = document.createElement('div');
        row.className = 'tf-btn-row';
        row.appendChild(tfButton(safeT('保存归组'), () => {
            // v2.11.3：读 draft 而不是读 DOM —— 重绘过一次的输入框已经不是用户那只了
            const channel = draft.channel;
            if (!channel) { tfNotify(safeT('还没有可用渠道')); return; }
            const pattern = String(draft.pattern || '').trim().toLowerCase();
            if (draft.range) {
                const from = date;
                const to = String(draft.to || '').trim();
                // 同区间 + 同前缀 = 覆盖更新
                const idx = s.dayPatches.findIndex((p) => p && !p.date && String(p.from || '') === from
                    && String(p.to || '') === to && (p.pattern || '') === pattern);
                if (idx >= 0) s.dayPatches[idx] = { from, to, pattern, channel };
                else s.dayPatches.push({ from, to, pattern, channel });
            } else {
                // 同一天 + 同前缀 = 覆盖更新，避免重复补丁叠罗汉
                const idx = s.dayPatches.findIndex((p) => p && p.date === date && (p.pattern || '') === pattern);
                if (idx >= 0) s.dayPatches[idx] = { date, pattern, channel };
                else s.dayPatches.push({ date, pattern, channel });
            }
            tfPatchDraftOpen = false;
            tfPatchDraft = null;
            saveSettingsDebounced();
            safeUpdateUI();
        }));
        row.appendChild(tfButton(safeT('取消'), () => {
            tfPatchDraftOpen = false;
            tfPatchDraft = null;
            safeUpdateUI();
        }, 'tf-diag-btn'));
        form.appendChild(row);
        box.appendChild(form);
    }
}

function tfRenderDayDetail(container, s, stats) {
    if (!tfSelectedDay) return;
    const day = stats.days.find((d) => d.date === tfSelectedDay);
    if (!day) return;

    const box = document.createElement('div');
    box.className = 'tf-day-detail';

    const head = document.createElement('div');
    head.className = 'tf-day-detail-head';
    const left = document.createElement('span');
    left.textContent = day.date;
    const right = document.createElement('span');
    // v2.10.1：次数可能是「没记到」而不是「0 次」，两种情况必须分开显示
    const dayReqText = (day.reqKnown === false) ? '—' : (tfNum(day.req) + ' ' + safeT('次'));
    right.textContent = fmtMoney(s, day.cost || 0) + ' · ' + fmtTokens(day.tokens || 0) + ' · ' + dayReqText;
    head.appendChild(left);
    head.appendChild(right);
    box.appendChild(head);

    // ---- v2.9.0 天级补丁：老数据（没有来源信息）按天手动归渠道 ----
    // 用户口径：升级前基本一个口子连跑数日 → 选天选厂商一次归组，不用逐条翻。
    // 补丁只影响「没有来源数据」的记录；新版收集到的真实口径不受影响。
    renderDayPatchBar(box, s, day.date);

    const entries = Object.entries(day.models || {});
    if (!entries.length) {
        const empty = document.createElement('div');
        empty.className = 'tf-writing-hint';
        // v2.10.1：以前三种情况共用一句话，导致「今天还没发请求」和「旧数据只有日总额」
        // 都被说成「没有按模型明细」，用户以为是渲染坏了
        empty.textContent = !day.hasRecord
            ? safeT('这天没有任何记录')
            : (!day.hasModels ? safeT('这天只有日总额，没有按模型明细（旧记录）') : safeT('这天没有按模型明细'));
        box.appendChild(empty);
    }
    entries.sort((a, b) => (b[1].cost || 0) - (a[1].cost || 0));
    for (const [name, entry] of entries) {
        const item = document.createElement('div');
        item.className = 'tf-day-detail-item';

        const line = document.createElement('div');
        line.className = 'tf-day-detail-row';
        const n = document.createElement('span');
        n.className = 'tf-day-detail-name';
        n.textContent = name;
        const v = document.createElement('span');
        v.className = 'tf-day-detail-val';
        v.textContent = fmtMoney(s, entry.cost || 0) + ' · ' + fmtTokens(tfTotalTokens(entry));
        line.appendChild(n);
        line.appendChild(v);
        item.appendChild(line);

        // 第二行：和下面明细表同一个口径，省得两处对不上
        const breakdown = document.createElement('div');
        breakdown.className = 'tf-day-detail-breakdown';
        // v2.10.1：补上这个模型当天的调用次数 —— 数据一直都在桶里，只是从来没画过。
        // 放在第二行而不是第一行：第一行的模型名靠 ellipsis 截断、右侧数值是 flex:0 0 auto，
        // 次数塞进第一行会把长模型名压得更短；第二行本来就 word-break，140% 缩放下会自然换行。
        const reqText = (entry.reqKnown === false)
            ? '—'
            : (tfNum(entry.req) + ' ' + safeT('次'));
        breakdown.textContent = safeT('输入') + ' ' + fmtTokens(entry.in || 0)
            + ' · ' + safeT('输出') + ' ' + fmtTokens(entry.out || 0)
            + ' · ' + safeT('缓存命中') + ' ' + fmtTokens(entry.cached || 0)
            + ' · ' + reqText
            + (entry.reqFromSources ? ' ' + safeT('（按来源合计）') : '');
        item.appendChild(breakdown);

        box.appendChild(item);
    }

    container.appendChild(box);
}

function tfRenderGroupTable(container, s, stats) {
    const list = tfGroupList(stats).slice().sort((a, b) => (b.cost || 0) - (a.cost || 0));
    if (!list.length) return;

    const sumCost = list.reduce((n, m) => n + (m.cost || 0), 0) || 1;
    const tbl = document.createElement('div');
    tbl.className = 'tf-model-table';

    const title = document.createElement('div');
    title.className = 'tf-model-title';
    const modeLabel = tfGroupMode === 'provider' ? safeT('按厂商')
        : (tfGroupMode === 'channel' ? safeT('按渠道') : safeT('按模型'));
    title.textContent = safeT('明细') + ' · ' + modeLabel + ' · ' + safeT('按费用排序');
    tbl.appendChild(title);

    const palette = ['#5eead4', '#93c5fd', '#c4b5fd', '#fda4af', '#fcd34d', '#86efac', '#f9a8d4', '#a5b4fc'];
    list.slice(0, TF_TABLE_ROWS).forEach((entry, index) => {
        const share = (entry.cost || 0) / sumCost;
        const row = document.createElement('div');
        row.className = 'tf-model-row';

        const left = document.createElement('div');
        const topLine = document.createElement('div');
        topLine.className = 'tf-model-top';

        const rank = document.createElement('span');
        rank.className = 'tf-model-rank';
        rank.textContent = index + 1;
        rank.style.background = palette[index % palette.length];
        topLine.appendChild(rank);

        const nameEl = document.createElement('span');
        nameEl.className = 'tf-model-name';
        nameEl.textContent = entry.display || entry.key;
        topLine.appendChild(nameEl);

        const price = entry.price || {};
        if (price.matchedBy === 'none') {
            const badge = document.createElement('span');
            badge.className = 'tf-mult-badge tf-badge-warn';
            badge.textContent = safeT('未设单价');
            badge.title = safeT('这个模型在价格表里找不到，费用暂时是 0');
            topLine.appendChild(badge);
        } else if (price.matchedBy === 'alias' || price.matchedBy === 'ambiguous') {
            const badge = document.createElement('span');
            badge.className = 'tf-mult-badge';
            badge.textContent = (price.matchedBy === 'ambiguous' ? '≈ ' : '= ') + price.matchedName;
            badge.title = price.matchedBy === 'ambiguous'
                ? safeT('同族有多个候选，自动推断可能不准，建议手动指定别名')
                : safeT('按别名自动推断到这一档价格');
            topLine.appendChild(badge);
        } else if (price.matchedBy === 'fuzzy') {
            const badge = document.createElement('span');
            badge.className = 'tf-mult-badge';
            badge.textContent = '≈ ' + price.matchedName;
            badge.title = safeT('模糊匹配到这一档价格');
            topLine.appendChild(badge);
        } else if (typeof price.multiplier === 'number' && price.multiplier !== 1) {
            const badge = document.createElement('span');
            badge.className = 'tf-mult-badge';
            badge.textContent = '× ' + price.multiplier;
            topLine.appendChild(badge);
        }

        const meta = document.createElement('span');
        meta.className = 'tf-model-meta';
        meta.textContent = fmtTokens(tfTotalTokens(entry)) + ' · ' + (entry.req || 0) + ' ' + safeT('次');
        topLine.appendChild(meta);

        const bar = document.createElement('div');
        bar.className = 'tf-model-bar';
        const fill = document.createElement('div');
        fill.className = 'tf-model-bar-fill';
        fill.style.width = Math.round(share * 100) + '%';
        fill.style.background = palette[index % palette.length];
        const pct = document.createElement('span');
        pct.className = 'tf-model-bar-pct';
        pct.textContent = (share * 100).toFixed(share * 100 < 10 ? 1 : 0) + '%';
        bar.appendChild(fill);
        bar.appendChild(pct);

        const breakdown = document.createElement('div');
        breakdown.className = 'tf-model-breakdown';
        const rate = tfHitRate(entry);
        breakdown.textContent = safeT('输入') + ' ' + fmtTokens(entry.in || 0)
            + ' · ' + safeT('输出') + ' ' + fmtTokens(entry.out || 0)
            + ' · ' + safeT('缓存') + ' ' + fmtTokens(entry.cached || 0)
            + ' · ' + safeT('命中率') + ' ' + (rate === null ? '—' : (rate * 100).toFixed(1) + '%');
        if (entry.est > 0) breakdown.textContent += ' · ' + safeT('含估算') + ' ' + entry.est;

        const rawNames = Object.keys(entry.rawNames || {});
        if (rawNames.length > 1 || (rawNames.length === 1 && rawNames[0] !== entry.display)) {
            const raw = document.createElement('div');
            raw.className = 'tf-writing-hint';
            raw.textContent = safeT('来源模型名') + '：' + rawNames.join('、');
            left.appendChild(raw);
        }

        left.insertBefore(topLine, left.firstChild);
        left.appendChild(bar);
        left.appendChild(breakdown);

        const right = document.createElement('div');
        right.className = 'tf-model-cost';
        right.textContent = fmtMoney(s, entry.cost || 0);

        row.appendChild(left);
        row.appendChild(right);
        tbl.appendChild(row);
    });

    container.appendChild(tbl);
}

function renderStatsPanel(container, s) {
    if (!tfRangeLoaded) {
        tfRangeLoaded = true;
        const saved = s && s.statsRange;
        if (saved && typeof saved === 'object' && saved.mode) {
            tfRange = { mode: saved.mode, id: saved.id || '7d', from: saved.from || '', to: saved.to || '' };
        }
    }

    let stats = null;
    try {
        stats = tfAggregateRange(s, tfRange);
    } catch (error) {
        // 不能直接 return 留一块空白：给一条看得见的提示，细节在运行日志里
        tfLog('error', 'stats.aggregate', '统计聚合失败: ' + (error?.message || error));
        const box = document.createElement('div');
        box.className = 'tf-price-warn';
        box.textContent = safeT('统计渲染失败，详情见下方运行日志') + '：' + (error?.message || error);
        container.appendChild(box);
        return;
    }

    tfRenderRangePicker(container, s);
    tfRenderSummary(container, s, stats);
    tfRenderChart(container, s, stats);
    tfRenderDayDetail(container, s, stats);
    tfRenderGroupTable(container, s, stats);
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initialize, { once: true });
} else {
    initialize();
}