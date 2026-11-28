// 静态检查：不依赖 DOM 的结构性验收
// 1. style.css：字号必须全部走缩放变量；面板声明了 --tf-zoom；触控目标规则存在
// 2. catalog.js：schema / 字段类型 / 能力白名单 / 状态枚举 / 唯一性
// 3. i18n：三语键对齐（允许 en 多出的历史键）
// 4. 价表覆盖：内置 PRESET_MODELS 是否都能在目录里找到（找不到要如实报出来）
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const EXT = path.resolve(import.meta.dirname, '..');
let fail = 0;
const bad = [];
function check(name, cond, extra = '') {
    if (cond) console.log('  ✓ ' + name);
    else { fail++; bad.push(name + (extra ? ' — ' + extra : '')); console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

console.log('\n== style.css ==');
const css = fs.readFileSync(path.join(EXT, 'style.css'), 'utf8');
const rawFontSizes = [...css.matchAll(/font-size:\s*\d+(?:\.\d+)?px/g)].map((m) => m[0]);
check('所有 px 字号都乘了 --tf-zoom', rawFontSizes.length === 0, rawFontSizes.slice(0, 5).join(' | '));
check('面板声明 --tf-zoom 默认值', /\.tf-panel\s*\{[^}]*--tf-zoom:\s*1/s.test(css));
check('存在粗指针 44px 规则', /@media \(pointer: coarse\)/.test(css) && /min-height:\s*44px/.test(css));
check('窄屏折叠规则存在', /\.tf-more-btn\s*\{\s*display:\s*none/.test(css) && /\.tf-panel-actions:not\(\.is-open\)/.test(css));
check('目录行窄屏改为单列（v2.11.1 阈值 900：6 列需 696px，面板可用只有 660px）',
    /@media \(max-width: 900px\)[\s\S]{0,400}\.tf-cat-row/.test(css));
check('存在减少动效守卫', /@media \(prefers-reduced-motion: reduce\)/.test(css));
check('主题边界对比度已抬到 0.34', /--tf-border:\s*rgba\(255, 255, 255, 0\.34\)/.test(css));
check('金额使用等宽数字', (css.match(/font-variant-numeric:\s*tabular-nums/g) || []).length >= 8);
check('收起时仍保留关闭按钮', /\.tf-panel-actions:not\(\.is-open\)/.test(css));

console.log('\n== manifest.json ==');
const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
check('版本为 2.11.2', manifest.version === '2.11.2', manifest.version);
check('入口仍是 bootstrap.js', manifest.js === 'bootstrap.js');
check('三种语言都登记', ['zh-cn', 'zh-tw', 'en'].every((k) => manifest.i18n && manifest.i18n[k]));

console.log('\n== catalog.js ==');
const mod = await import(pathToFileURL(path.join(EXT, 'catalog.js')).href);
const cat = mod.TF_BUILTIN_CATALOG;
const allowedCaps = new Set(mod.TF_CATALOG_CAPABILITIES);
const allowedStatus = new Set(Object.keys(mod.TF_CATALOG_STATUS_NOTE));
check('schema 正确', cat.schema === mod.TF_CATALOG_SCHEMA, cat.schema);
check('updatedAt 为 ISO 日期', /^\d{4}-\d{2}-\d{2}$/.test(cat.updatedAt), cat.updatedAt);
check('币种 USD', cat.currency === 'USD');
const vendorIds = new Set(), modelIds = new Set();
let modelCount = 0, badCaps = [], badStatus = [], badNums = [];
for (const v of cat.vendors) {
    if (vendorIds.has(v.id)) bad.push('重复厂商 ' + v.id);
    vendorIds.add(v.id);
    for (const m of v.models) {
        modelCount++;
        const key = v.id + '/' + m.id;
        if (modelIds.has(key)) bad.push('重复模型 ' + key);
        modelIds.add(key);
        for (const c of m.capabilities) if (!allowedCaps.has(c)) badCaps.push(m.id + ':' + c);
        if (!allowedStatus.has(m.status)) badStatus.push(m.id + ':' + m.status);
        for (const f of ['context', 'maxOutput']) {
            if (m[f] !== null && !(typeof m[f] === 'number' && m[f] > 0)) badNums.push(m.id + '.' + f + '=' + m[f]);
        }
        for (const f of ['input', 'output', 'cached', 'perRequest']) {
            const pv = m.prices[f];
            if (pv !== null && !(typeof pv === 'number' && pv >= 0)) badNums.push(m.id + '.prices.' + f + '=' + pv);
        }
        if (!m.source) bad.push('缺 source: ' + m.id);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(m.checkedAt)) bad.push('checkedAt 非法: ' + m.id);
    }
}
check('厂商数 11', cat.vendors.length === 11, String(cat.vendors.length));
check('模型数 49', modelCount === 49, String(modelCount));
check('能力取值都在白名单内', badCaps.length === 0, badCaps.slice(0, 5).join(','));
check('状态取值都在枚举内', badStatus.length === 0, badStatus.slice(0, 5).join(','));
check('数值字段类型正确', badNums.length === 0, badNums.slice(0, 5).join(','));
check('id 唯一且字段完整', bad.length === 0, bad.slice(0, 5).join(','));

console.log('\n== i18n 键对齐 ==');
const zh = JSON.parse(fs.readFileSync(path.join(EXT, 'i18n/zh-cn.json'), 'utf8'));
const en = JSON.parse(fs.readFileSync(path.join(EXT, 'i18n/en.json'), 'utf8'));
const tw = JSON.parse(fs.readFileSync(path.join(EXT, 'i18n/zh-tw.json'), 'utf8'));
const missingEn = Object.keys(zh).filter((k) => !(k in en));
const missingTw = Object.keys(zh).filter((k) => !(k in tw));
check('zh-cn 的键 en 都有', missingEn.length === 0, missingEn.slice(0, 5).join(','));
check('zh-cn 的键 zh-tw 都有', missingTw.length === 0, missingTw.slice(0, 5).join(','));
const src = fs.readFileSync(path.join(EXT, 'index.js'), 'utf8');
const used = new Set([...src.matchAll(/safeT\('([^']+)'\)/g)].map((m) => m[1]));
const missingI18n = [...used].filter((k) => !(k in zh));
check('代码里用到的 safeT 键都有词条', missingI18n.length === 0, missingI18n.slice(0, 5).join(','));

console.log('\n== JS 类名 ↔ CSS 规则 ==');
// JS 里用到的 .tf-* 类名必须在样式表里有规则，否则就是「结构有了、样式没跟上」
const usedClasses = new Set();
for (const m of src.matchAll(/className\s*=\s*'([^']+)'/g)) {
    for (const c of m[1].split(/\s+/)) if (c.startsWith('tf-')) usedClasses.add(c);
}
for (const m of src.matchAll(/classList\.(?:add|toggle)\('([^']+)'/g)) {
    if (m[1].startsWith('tf-')) usedClasses.add(m[1]);
}
// 形如 'tf-log-' 的是字符串拼接的前缀，不是真实类名
const missingCss = [...usedClasses].filter((c) => !c.endsWith('-')).filter((c) => !new RegExp('\\.' + c.replace(/[-]/g, '\\-') + '(?![\\w-])').test(css));
check('JS 用到的 tf-* 类都有 CSS 规则', missingCss.length === 0, missingCss.join(','));

console.log('\n== 价表 ↔ 目录覆盖 ==');
const presetBlock = src.slice(src.indexOf('const PRESET_MODELS'), src.indexOf('];', src.indexOf('const PRESET_MODELS')));
const presets = [...presetBlock.matchAll(/name:\s*'([^']+)'/g)].map((m) => m[1]);
const norm = (x) => x.toLowerCase().replace(/\./g, '-');
const catIds = new Set();
for (const v of cat.vendors) for (const m of v.models) {
    catIds.add(norm(m.id));
    for (const a of (m.aliases || [])) catIds.add(norm(a));
}
const uncovered = presets.filter((p) => !catIds.has(norm(p)));
check('内置价表 17 个型号都在目录里', presets.length === 17 && uncovered.length === 0,
    presets.length + ' presets, 缺: ' + uncovered.join(','));

console.log('\n================ 结果 ================');
console.log('通过 ' + (fail ? '有失败' : '全部') + ' · 失败 ' + fail);
if (fail) { console.log('失败项：'); for (const b of bad) console.log('  - ' + b); }
process.exit(fail ? 1 : 0);
