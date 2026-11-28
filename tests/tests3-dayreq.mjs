// SillyToken v2.10.1 验收测试：日明细「每个模型调用次数」
// 覆盖：今天 live / 旧天正常桶 / 无 models 的老记录 / 缺 req 的旧桶 / 字符串脏值 /
//       日级脏值 / 非对象桶 / 空白天 / tooltip 与 aria-label / 全部范围 / 按渠道回归
// 边界：jsdom 没有布局引擎，换行与缩放手感不在这里验，需真机。
import { makeDom, loadExtension } from './harness.mjs';

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, extra = '') {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; failures.push(name + (extra ? ' — ' + extra : '')); console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

const pad = (n) => String(n).padStart(2, '0');
const dayStr = (offset) => {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const D0 = dayStr(0), D1 = dayStr(-1), D2 = dayStr(-2), D3 = dayStr(-3);
const D4 = dayStr(-4), D5 = dayStr(-5), D6 = dayStr(-6);

const seed = {
    token_flow: {
        statsRange: { mode: 'preset', id: '7d', from: '', to: '' },
        // 今天走实时 dailyStats（7 次 = 4 + 3）
        dailyStats: {
            date: D0, cost: 0.5, tokens: 5000, req: 7,
            models: {
                'gemini-3.8-flash': { in: 2000, out: 1000, cached: 500, req: 4, cost: 0.4, est: 0, unpriced: 0 },
                'deepseek-v4-flash': { in: 1000, out: 500, cached: 0, req: 3, cost: 0.1, est: 0, unpriced: 0 },
            },
        },
        history: [
            {   // 正常旧天：3 + 2 = 5 次
                date: D1, cost: 0.3, tokens: 3000, req: 5,
                models: {
                    'gemini-3.8-flash': { in: 1500, out: 500, cached: 0, req: 3, cost: 0.2, est: 0, unpriced: 0 },
                    'deepseek-v4-flash': { in: 500, out: 500, cached: 0, req: 2, cost: 0.1, est: 0, unpriced: 0 },
                },
            },
            // 升级前的老记录：只有日总额，没有 models
            { date: D2, cost: 0.2, tokens: 2000, req: 5 },
            // 有 models 但桶里没有 req（早期导出/外部合并）
            {
                date: D3, cost: 0.1, tokens: 1000, req: 2,
                models: { 'kimi-k3': { in: 600, out: 400, cached: 0, cost: 0.1, est: 0, unpriced: 0 } },
            },
            // 字符串脏值：日级 req="abc"，桶级 req="5"
            {
                date: D4, cost: 0.1, tokens: 1200, req: 'abc',
                models: { 'gemini-3.8-flash': { in: '1000', out: '200', cached: 0, req: '5', cost: 0.1 } },
            },
            // 非对象桶（手改 settings）
            { date: D6, cost: 0.05, tokens: 90, req: 1, models: { 'weird-model': 5 } },
        ],
    },
};

const { window } = makeDom({ width: 390, height: 844, settingsSeed: seed });
const { extension_settings } = await loadExtension();
const doc = window.document;
const click = (el) => { if (!el) return false; el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); return true; };
const S = () => extension_settings.token_flow;

click(doc.getElementById('token_flow_orb'));

const colOf = (date) => [...doc.querySelectorAll('.tf-chart-col')].find((c) => (c.title || '').startsWith(date));
const pickDay = (date) => {
    const col = colOf(date);
    if (!col) return false;
    click(col);
    return true;
};
const detailText = () => (doc.querySelector('.tf-day-detail') || {}).textContent || '';
const headText = () => (doc.querySelector('.tf-day-detail-head') || {}).textContent || '';
const rowTexts = () => [...doc.querySelectorAll('.tf-day-detail-breakdown')].map((el) => el.textContent);
const clearSelection = () => { if (S().statsRange) { /* 选中态由点击切换 */ } };

console.log('\n== 1. 今天（实时 dailyStats） ==');
ok('统计页渲染出日柱', doc.querySelectorAll('.tf-chart-col').length > 0);
ok('点今天', pickDay(D0));
ok('今天日头有次数 7', headText().includes('7 次'), headText());
ok('今天每个模型行有次数', rowTexts().some((t) => t.includes('4 次')) && rowTexts().some((t) => t.includes('3 次')), JSON.stringify(rowTexts()));
ok('今天各行次数之和 = 日头', rowTexts().join(' ').includes('4 次') && headText().includes('7 次'));

console.log('\n== 2. 旧天正常桶 ==');
ok('点昨天', pickDay(D1));
ok('昨天日头 5 次', headText().includes('5 次'), headText());
ok('昨天模型行 3 次 / 2 次', rowTexts().includes('输入 1.5K · 输出 500 · 缓存命中 0 · 3 次') || rowTexts().some((t) => t.endsWith('3 次')), JSON.stringify(rowTexts()));
ok('没有 undefined 次数', !detailText().includes('undefined'));

console.log('\n== 3. 老记录只有日总额 ==');
ok('点前天', pickDay(D2));
ok('日头仍显示 5 次', headText().includes('5 次'), headText());
ok('空态说明是「只有日总额」', detailText().includes('只有日总额'), detailText());

console.log('\n== 4. 桶里缺 req：显示 — 而不是 0 次 ==');
ok('点 D3', pickDay(D3));
ok('明细行显示 —', rowTexts().some((t) => t.includes('—')), JSON.stringify(rowTexts()));
ok('不写 0 次', !rowTexts().some((t) => t.includes('0 次')), JSON.stringify(rowTexts()));

console.log('\n== 5. 字符串脏值 ==');
ok('点 D4', pickDay(D4));
ok('桶级 req="5" 归一成 5 次', rowTexts().some((t) => t.includes('5 次')), JSON.stringify(rowTexts()));
ok('日级 req="abc" 显示 —', headText().includes('—'), headText());
ok('不出现 abc 次', !headText().includes('abc') && !detailText().includes('abc 次'));

console.log('\n== 6. 非对象桶 ==');
ok('点 D6', pickDay(D6));
ok('不出现 undefined', !detailText().includes('undefined'), detailText());
ok('空壳桶显示 0 次（真 0）', rowTexts().some((t) => t.includes('0 次')), JSON.stringify(rowTexts()));

console.log('\n== 7. 完全没记录的空白日 ==');
ok('点 D5', pickDay(D5));
ok('空态是「没有任何记录」', detailText().includes('没有任何记录'), detailText());
ok('日头 0 次', headText().includes('0 次'), headText());

console.log('\n== 8. 柱图 tooltip 与无障碍 ==');
const c1 = colOf(D1);
ok('tooltip 带次数', !!c1 && c1.title.includes('次'), c1 && c1.title);
ok('aria-label 存在且带次数', !!c1 && (c1.getAttribute('aria-label') || '').includes('次'), c1 && c1.getAttribute('aria-label'));

console.log('\n== 9. 全部范围回归 ==');
const allChip = [...doc.querySelectorAll('.tf-range-chip')].find((b) => b.textContent === '全部');
ok('切到「全部」', click(allChip));
ok('「全部」下点昨天仍有次数', pickDay(D1) && rowTexts().some((t) => t.includes('3 次')), JSON.stringify(rowTexts()));

console.log('\n== 10. 按渠道分组回归 ==');
const chChip = [...doc.querySelectorAll('.tf-range-chip')].find((b) => b.textContent === '按渠道');
ok('切到「按渠道」', click(chChip));
ok('组表仍渲染且带次数', [...doc.querySelectorAll('.tf-model-meta')].some((el) => el.textContent.includes('次')));
ok('组表不出现 undefined', !doc.body.textContent.includes('undefined 次'));

console.log('\n== 11. 数据没被改动 ==');
ok('history 仍保留原长度', S().history.length === 5, String(S().history.length));
ok('没有偷偷回填旧桶的 req', !S().history.find((h) => h.date === D3).models['kimi-k3'].req);

console.log('\n================ 结果 ================');
console.log('通过 ' + pass + ' · 失败 ' + fail);
if (fail) { console.log('失败项：\n - ' + failures.join('\n - ')); }
// 捕获层有 500ms 看门狗 setInterval，不主动退出 node 会一直挂着
process.exit(fail ? 1 : 0);
