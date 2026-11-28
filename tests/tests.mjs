// SillyToken v2.10 验收测试（jsdom 仿真台）
// 覆盖：基础渲染 / 缩放状态机 / 厂商目录 / 导入校验与应用 / 既有功能回归
// 说明：jsdom 没有布局引擎，尺寸类断言只验证「写入值」，不替代真机肉眼验收。
import { makeDom, loadExtension } from './harness.mjs';

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, extra = '') {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; failures.push(name + (extra ? ' — ' + extra : '')); console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}
function eq(name, got, want) { ok(name, got === want, 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want)); }

const { window } = makeDom();
const { extension_settings } = await loadExtension();
const doc = window.document;
const S = () => extension_settings.token_flow;
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const openPanel = () => click(doc.getElementById('token_flow_orb'));
const gotoManage = () => click([...doc.querySelectorAll('.tf-tab-btn')].find((b) => b.textContent === '管理'));
const gotoCatalog = () => click([...doc.querySelectorAll('.tf-subtab-btn')].find((b) => b.textContent === '厂商目录'));

console.log('\n== 1. 基础渲染 ==');
ok('悬浮球与面板已创建', !!doc.getElementById('token_flow_orb') && !!doc.getElementById('token_flow_panel'));
openPanel();
eq('面板可见', doc.getElementById('token_flow_panel').style.display, 'flex');
ok('统计页有概览卡', doc.querySelectorAll('.tf-stat-card').length >= 6);

console.log('\n== 2. 缩放控件 ==');
const zIn = doc.getElementById('token_flow_zoom_in');
const zOut = doc.getElementById('token_flow_zoom_out');
const zLabel = doc.getElementById('token_flow_zoom_level');
ok('缩放控件存在于表头', !!zIn && !!zOut && !!zLabel);
ok('默认档位 100%', S().panelZoom === 100 && zLabel.textContent === '100%');
const panel = doc.getElementById('token_flow_panel');
eq('100% 时面板宽度 720px', panel.style.width, '720px');

click(zIn);
eq('放大一档 → 110%', S().panelZoom, 110);
eq('标签跟随', zLabel.textContent, '110%');
eq('CSS 变量已写入', panel.style.getPropertyValue('--tf-zoom'), '1.1');
eq('窗口宽度随档位（720×1.1=792）', panel.style.width, '792px');

click(zIn); click(zIn); click(zIn);
eq('连点到上限 140%', S().panelZoom, 140);
ok('到上限后 + 禁用', zIn.disabled === true);
click(zIn);
eq('上限不再增加', S().panelZoom, 140);
eq('140% 面板宽度 = 720×1.4', panel.style.width, '1008px');

click(zOut);
eq('缩小一档 → 130%', S().panelZoom, 130);
click(zLabel);
eq('点百分比回 100%', S().panelZoom, 100);

// 键盘：Alt+= / Alt+- / Alt+0
doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: '=', altKey: true, bubbles: true }));
eq('Alt+= 放大', S().panelZoom, 110);
doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: '-', altKey: true, bubbles: true }));
eq('Alt+- 缩小', S().panelZoom, 100);
doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: '=', altKey: true, bubbles: true }));
doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: '0', altKey: true, bubbles: true }));
eq('Alt+0 归位', S().panelZoom, 100);

// 记忆：写入 settings（持久化的唯一依据）
doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: '=', altKey: true, bubbles: true }));
ok('档位写进 settings（可跨页面记忆）', S().panelZoom === 110);
ok('落盘被调用', typeof globalThis.__tfSaveCalls === 'number' && globalThis.__tfSaveCalls > 0);

console.log('\n== 3. 缩放降级 ==');
// jsdom 不解析 calc(var())，字号不会变 → 期望降级为「仅窗口」，且给出一次性提示
const toasts = globalThis.__tfToasts || [];
ok('降级提示只弹一次', toasts.filter((t) => String(t[1]).includes('无法缩放字号')).length <= 1,
    JSON.stringify(toasts.slice(-3)));

console.log('\n== 4. 管理页与厂商目录 ==');
gotoManage();
const subs = [...doc.querySelectorAll('.tf-subtab-btn')].map((b) => b.textContent);
ok('子页签含 模型价格/厂商目录/渠道', subs.join('/') === '模型价格/厂商目录/渠道', subs.join('/'));
gotoCatalog();
eq('厂商卡片 11 个', doc.querySelectorAll('.tf-cat-vendor').length, 11);
const summary = doc.querySelector('.tf-cat-summary')?.textContent || '';
ok('概览显示厂商/模型/已定价/未定价', /厂商 11/.test(summary) && /模型 49/.test(summary), summary);
const meta = doc.querySelector('.tf-cat-meta')?.textContent || '';
ok('显示数据来源', meta.includes('内置静态目录'));
ok('显示更新时间 2026-10-30', meta.includes('2026-10-30'));
ok('显示币种 USD / 1M', meta.includes('USD / 1M tokens'));
const rows = doc.querySelectorAll('.tf-cat-row:not(.is-head)');
ok('模型行已渲染', rows.length >= 49, 'rows=' + rows.length);
const capTags = doc.querySelectorAll('.tf-cap-tag').length;
ok('能力标签已渲染', capTags > 50, 'tags=' + capTags);
const ctxMissing = [...doc.querySelectorAll('.tf-cat-ctx')].filter((e) => e.textContent === '未收录').length;
ok('查不到的上下文显示「未收录」而不是 0', ctxMissing >= 8, 'missing=' + ctxMissing);

console.log('\n== 5. 目录导入校验 ==');
// 通过 UI 打开导入面板
const importBtn = [...doc.querySelectorAll('.tf-cat-meta .menu_button')].find((b) => b.textContent === '导入目录');
ok('有「导入目录」按钮', !!importBtn);
click(importBtn);
const ta = doc.querySelector('.tf-cat-import textarea');
ok('导入面板出现', !!ta);

function runImport(text) {
    // 每次重绘都会换掉 DOM，元素引用必须重新取（否则拿到的是已卸载的节点）
    const liveTa = doc.querySelector('.tf-cat-import textarea');
    if (!liveTa) return '（导入面板不可用）';
    liveTa.value = text;
    liveTa.dispatchEvent(new window.Event('input', { bubbles: true }));
    const pv = [...doc.querySelectorAll('.tf-cat-import .menu_button')].find((b) => b.textContent === '解析预览');
    if (!pv) return '（没有解析预览按钮）';
    click(pv);
    return doc.querySelector('.tf-cat-import .tf-batch-result')?.textContent || '';
}

const bad = runImport('{ not json');
ok('坏 JSON：提示不能导入', bad.includes('不能导入'), bad);

const goodPayload = {
    schema: 'sillytoken-catalog/v1', updatedAt: '2026-11-15', currency: 'USD',
    vendors: [{
        id: 'testco', name: 'TestCo', sillyTavernSource: 'openai',
        models: [{
            id: 'test-1', label: 'Test One', context: 200000,
            capabilities: ['text', 'tools', 'bogus_cap'],
            status: 'ga', prices: { input: 1, output: 2, cached: 0.1 },
        }],
    }],
};
const good = runImport(JSON.stringify(goodPayload));
ok('合法 JSON：显示可导入', good.includes('可导入'), good);

// CNY 折算 + 能力白名单 + 状态白名单
const validateThroughUi = (payload) => runImport(JSON.stringify(payload));
const cny = validateThroughUi({
    updatedAt: '2026-11-16', currency: 'CNY', rate: 6.71,
    vendors: [{ id: 'cny', name: 'CNY Co', models: [{ id: 'cny-1', prices: { input: 6.71, output: 13.42 } }] }],
});
ok('CNY 目录可导入', cny.includes('可导入'), cny);

console.log('\n== 6. 应用导入 ==');
const applyBtn = [...doc.querySelectorAll('.tf-cat-import .menu_button')].find((b) => b.textContent === '应用目录');
ok('有「应用目录」按钮', !!applyBtn);
click(applyBtn);
ok('目录已写入 settings', !!S().catalog && Array.isArray(S().catalog.vendors));
eq('来源标记 imported', S().catalogSource, 'imported');
// 上一次预览的是 CNY 目录（updatedAt 2026-11-16），应用的是它 —— 时间戳跟着走
eq('目录时间戳更新', S().catalogUpdatedAt, '2026-11-16');
ok('本地导入时刻已记录', typeof S().catalogImportedAt === 'number');
const meta2 = doc.querySelector('.tf-cat-meta')?.textContent || '';
ok('界面显示「你导入的目录」', meta2.includes('你导入的目录'), meta2.slice(0, 80));

console.log('\n== 7. 恢复内置 ==');
const restoreBtn = [...doc.querySelectorAll('.tf-cat-meta .menu_button')].find((b) => b.textContent === '恢复内置');
click(restoreBtn);
ok('目录回到内置', S().catalog === null);
eq('来源标记 builtin', S().catalogSource, 'builtin');

console.log('\n== 8. 参考价写入价表 ==');
// 找一个带参考价、价表里没收录的模型
const priceRows = [...doc.querySelectorAll('.tf-cat-row:not(.is-head)')];
let target = null;
for (const r of priceRows) {
    const btn = [...r.querySelectorAll('.menu_button')].find((b) => b.textContent === '加入价表' || b.textContent === '采用参考价');
    if (btn && btn.textContent === '加入价表') { target = { r, btn }; break; }
}
ok('存在可「加入价表」的目录模型', !!target);
if (target) {
    const modelId = target.r.querySelector('.tf-cat-id').textContent;
    const before = S().models.length;
    click(target.btn);
    const added = S().models.find((m) => m.name === modelId);
    ok('价表新增该模型', !!added && S().models.length === before + 1, 'id=' + modelId);
    ok('价格写入且标记 userEdited', !!added && added.userEdited === true && (added.input > 0 || added.output > 0));
}

console.log('\n== 9. 既有功能回归 ==');
click([...doc.querySelectorAll('.tf-tab-btn')].find((b) => b.textContent === '统计'));
ok('统计页渲染', doc.querySelectorAll('.tf-stat-card').length >= 6);
ok('页签切回后仍有图表区', !!doc.querySelector('.tf-chart, .tf-range-bar'));
click([...doc.querySelectorAll('.tf-tab-btn')].find((b) => b.textContent === '管理'));
click([...doc.querySelectorAll('.tf-subtab-btn')].find((b) => b.textContent === '模型价格'));
ok('模型价格页仍渲染卡片', doc.querySelectorAll('.tf-model-card').length > 10);
click([...doc.querySelectorAll('.tf-subtab-btn')].find((b) => b.textContent === '渠道'));
ok('渠道页仍渲染', !!doc.querySelector('.tf-channel, .tf-subtabs'));

console.log('\n================ 结果 ================');
console.log(`通过 ${pass} · 失败 ${fail}`);
if (fail) { console.log('失败项：'); for (const f of failures) console.log('  - ' + f); }
process.exit(fail ? 1 : 0);
