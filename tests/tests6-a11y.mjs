// SillyToken v2.11.1 验收：无障碍与交互修复
// 覆盖：弹层焦点管理 / 图标按钮名称 / 选中态语义 / 破坏性操作确认 / 减少动效守卫 / 播报区
import { makeDom, loadExtension } from './harness.mjs';

let pass = 0, fail = 0;
const failures = [];
const ok = (name, cond, extra = '') => {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; failures.push(name + (extra ? ' — ' + extra : '')); console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
};

const { window } = makeDom({ width: 390, height: 844 });
const { extension_settings } = await loadExtension();
const doc = window.document;
const click = (el) => { if (!el) return false; el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); return true; };
const key = (k) => doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true }));
const tabs = () => [...doc.querySelectorAll('.tf-tab-btn')];
const orb = doc.getElementById('token_flow_orb');
const panel = doc.getElementById('token_flow_panel');

console.log('\n== 1. 弹层焦点管理 ==');
click(orb);
ok('面板打开', panel.style.display === 'flex');
ok('焦点进入面板（关闭按钮）', doc.activeElement && doc.activeElement.id === 'token_flow_panel_close', doc.activeElement && (doc.activeElement.id || doc.activeElement.tagName));
ok('背景被设为 inert', doc.body.inert === true);
ok('对话框有可访问名称', panel.getAttribute('aria-labelledby') === 'token_flow_panel_title' && !!doc.getElementById('token_flow_panel_title'));
key('Escape');
ok('Escape 关闭面板', panel.style.display === 'none');
ok('焦点回到触发元素（悬浮球）', doc.activeElement === orb, doc.activeElement && (doc.activeElement.id || doc.activeElement.tagName));
ok('关闭后解除 inert', doc.body.inert === false);

console.log('\n== 2. 图标按钮都有名称 ==');
click(orb);
const actionBtns = [...doc.querySelectorAll('.tf-panel-actions .menu_button')];
ok('表头动作按钮数量 ≥ 6', actionBtns.length >= 6, String(actionBtns.length));
ok('每个动作按钮都有 aria-label', actionBtns.every((b) => (b.getAttribute('aria-label') || '').length > 0),
    actionBtns.map((b) => b.id + ':' + (b.getAttribute('aria-label') || '∅')).join(' '));
ok('主题按钮有 aria-label', (doc.querySelector('.tf-theme-switch-btn') || {}).getAttribute
    && doc.querySelector('.tf-theme-switch-btn').getAttribute('aria-label').length > 0);

console.log('\n== 2b. HTML 模板结构 ==');
// 折行/拼接写坏的属性不会让 jsdom 报错，只会静默丢掉 —— 这里逐条钉死真实属性值
const more = doc.getElementById('token_flow_more_btn');
ok('「更多」按钮带 aria-expanded 且值合法', !!more && more.getAttribute('aria-expanded') === 'false',
    more && JSON.stringify(more.getAttribute('aria-expanded')));
const autoBtn0 = doc.getElementById('token_flow_auto_refresh');
ok('「自动刷新」有 aria-pressed', !!autoBtn0 && autoBtn0.getAttribute('aria-pressed') === 'false');
ok('图标按钮的 class 没被拼坏',
    actionBtns.every((b) => !String(b.className).includes('class=')),
    actionBtns.map((b) => b.className).join(' | '));
ok('图标按钮都有且只有一个 <i> 图标', actionBtns.every((b) => b.querySelectorAll('i').length === 1));
ok('装饰图标对读屏隐藏',
    actionBtns.every((b) => { const i = b.querySelector('i'); return !i || i.getAttribute('aria-hidden') === 'true'; }));
ok('悬浮球图标是内联 SVG', !!doc.querySelector('#token_flow_orb .tf-orb-icon svg path'));
ok('页面里没有残留的空属性引号', !doc.getElementById('token_flow_panel').outerHTML.includes('""'));

console.log('\n== 3. 选中态语义 ==');
ok('三个页签都有 aria-pressed', tabs().length === 3 && tabs().every((b) => b.hasAttribute('aria-pressed')));
ok('当前页签 aria-pressed=true', tabs().filter((b) => b.getAttribute('aria-pressed') === 'true').length === 1);
ok('范围 chip 有 aria-pressed', [...doc.querySelectorAll('.tf-range-chip')].every((b) => b.hasAttribute('aria-pressed')));
click([...doc.querySelectorAll('.tf-range-chip')].find((b) => b.textContent === '近 30 天'));
const presetLabels = ['今天', '近 7 天', '本周', '近 30 天', '本月', '全部'];
const pressedPresets = [...doc.querySelectorAll('.tf-range-chip')]
    .filter((b) => presetLabels.includes(b.textContent) && b.getAttribute('aria-pressed') === 'true');
ok('时间范围只选中一个', pressedPresets.length === 1, pressedPresets.map((b) => b.textContent).join(','));
click(tabs().find((b) => b.textContent === '记录'));
ok('记录页子页签有 aria-pressed', [...doc.querySelectorAll('.tf-subtab-btn')].every((b) => b.hasAttribute('aria-pressed')));

console.log('\n== 4. 破坏性操作要确认 ==');
let asked = 0;
const spy = (answer) => () => { asked += 1; return answer; };
window.confirm = spy(false); globalThis.confirm = window.confirm;
const before = JSON.stringify(extension_settings.token_flow.session || {});
click(tabs().find((b) => b.textContent === '统计'));
click(doc.getElementById('token_flow_reset_session'));
ok('点「重置会话」会弹确认', asked === 1, String(asked));
ok('拒绝确认后会话数据不变', JSON.stringify(extension_settings.token_flow.session || {}) === before);
// 先塞一点会话数据，才看得出「真的重置了」
extension_settings.token_flow.session = { models: {}, totalCost: 9.9, totalTokens: 1234, totalRequests: 7 };
window.confirm = spy(true); globalThis.confirm = window.confirm;
click(doc.getElementById('token_flow_reset_session'));
const sess = extension_settings.token_flow.session || {};
ok('同意后才执行', asked === 2 && Number(sess.totalCost || 0) === 0 && Number(sess.totalRequests || 0) === 0,
    'asked=' + asked + ' cost=' + sess.totalCost);

console.log('\n== 5. 播报区 ==');
ok('存在 role=status 常驻区域', !!doc.getElementById('token_flow_live')
    && doc.getElementById('token_flow_live').getAttribute('role') === 'status'
    && doc.getElementById('token_flow_live').getAttribute('aria-live') === 'polite');
click(tabs().find((b) => b.textContent === '记录'));
click([...doc.querySelectorAll('.menu_button')].find((b) => b.textContent === '导出 CSV'));
ok('空导出会提示并写入播报区', doc.getElementById('token_flow_live').textContent.includes('还没有可导出的记录'),
    doc.getElementById('token_flow_live').textContent);

console.log('\n== 6. 样式约定 ==');
const css = (await import('node:fs')).readFileSync(new URL('../style.css', import.meta.url), 'utf8');
ok('存在 prefers-reduced-motion 守卫', /@media \(prefers-reduced-motion: reduce\)/.test(css));
ok('界面边框令牌已抬到 0.34', /--tf-border:\s*rgba\(255, 255, 255, 0\.34\)/.test(css));
ok('金额等宽数字 ≥ 8 处', (css.match(/font-variant-numeric:\s*tabular-nums/g) || []).length >= 8);
ok('iOS 输入字号有 16px 下限', (css.match(/max\(16px,/g) || []).length >= 2);
ok('滚动容器有 overscroll 收敛', (css.match(/overscroll-behavior:\s*contain/g) || []).length >= 2);

console.log('\n================ 结果 ================');
console.log('通过 ' + pass + ' · 失败 ' + fail);
if (fail) console.log('失败项：\n - ' + failures.join('\n - '));
process.exit(fail ? 1 : 0);
