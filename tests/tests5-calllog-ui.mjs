// SillyToken v2.11.0 界面测试：记录页（调用日志）
// 覆盖：第三页签存在 / 子页签 / 空态 / 记录卡片字段 / 估算与失败标记 / 筛选 / CSV / 清空
// 说明：jsdom 没有 IndexedDB → 走纯内存降级分支（真机才会走 IndexedDB，需真机确认）
import { makeDom, loadExtension } from './harness.mjs';

let pass = 0, fail = 0;
const failures = [];
const ok = (name, cond, extra = '') => {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; failures.push(name + (extra ? ' — ' + extra : '')); console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
};

const { window } = makeDom({ width: 390, height: 844 });
await loadExtension();
const doc = window.document;
const click = (el) => { if (!el) return false; el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); return true; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tabs = () => [...doc.querySelectorAll('.tf-tab-btn')];
// 注意：悬浮面板挂在 <html> 下的一个 DIV 里（不在 body 内），文本断言要走面板本身
const pageText = () => (doc.getElementById('token_flow_panel') || {}).textContent || '';
const goto = (label) => click(tabs().find((b) => b.textContent === label));
const chip = (label) => [...doc.querySelectorAll('.tf-range-chip')].find((b) => b.textContent === label);

click(doc.getElementById('token_flow_orb'));

console.log('\n== 1. 第三页签与子页签 ==');
ok('页签变成 3 个', tabs().length === 3, String(tabs().length));
ok('有「记录」页签', tabs().some((b) => b.textContent === '记录'));
ok('点开记录页', goto('记录'));
ok('子页签是 调用记录 / 运行日志',
    [...doc.querySelectorAll('.tf-subtab-btn')].map((b) => b.textContent).join('|') === '调用记录|运行日志');
ok('空态提示', pageText().includes('还没有调用记录'));

console.log('\n== 2. 记录渲染（含隐私） ==');
const api = globalThis.__sillyTokenCallLog;
ok('诊断入口可用', !!(api && typeof api.push === 'function' && typeof api.make === 'function'));

const now = Date.now();
const good = api.make({
    id: 'tf_t1', at: now - 12000, endedAt: now,
    model: '[NV]deepseek-v4-flash', source: 'custom:https://api.example.com/v1',
    stream: true, messages: [{ text: 'TOPSECRET PROMPT' }], digest: '24|1x9k|3f2a',
    promptChars: 3400, ttftMs: 900, layer: 'fetch', claimable: false, httpStatus: 200,
}, { status: 'ok', usage: { in: 1000, out: 500, cached: 0 }, costUsd: 0.0123, meta: { httpStatus: 200 } });
const bad = api.make({
    id: 'tf_t2', at: now - 3000, endedAt: now - 1000,
    model: 'gpt-x', stream: false, messages: [], layer: 'xhr', claimable: false,
}, { status: 'error', reason: 'HTTP 429 rate limited sk-abcdef123456', meta: { httpStatus: 429, status: 'error' } });

ok('记录里没有 prompt 正文', !JSON.stringify(good).includes('TOPSECRET'));
ok('模型原始名保留 [NV] 前缀', good.modelRaw === '[NV]deepseek-v4-flash', good.modelRaw);
ok('归一化名', good.modelKey === 'deepseek-v4-flash', good.modelKey);
ok('耗时算出 12 秒', good.durationMs === 12000, String(good.durationMs));
ok('首字耗时记到', good.ttftMs === 900);
ok('错误摘要已脱敏', !bad.errorSummary.includes('abcdef123456'), bad.errorSummary);
ok('错误状态与状态码', bad.status === 'error' && bad.httpStatus === 429);

api.push(good);
api.push(bad);
// push 自带 1.5s 重绘节流，测试里靠切页签强制刷新
goto('统计'); goto('记录');
ok('卡片渲染出 2 条', doc.querySelectorAll('.tf-call-row').length === 2, String(doc.querySelectorAll('.tf-call-row').length));
const rowsText = [...doc.querySelectorAll('.tf-call-row')].map((el) => el.textContent).join('\n');
ok('卡片显示模型名', rowsText.includes('deepseek-v4-flash'), rowsText.slice(0, 120));
ok('卡片显示耗时', rowsText.includes('12.0s'));
ok('卡片显示首字', rowsText.includes('首字') && rowsText.includes('900ms'));
ok('失败卡片带错误摘要', rowsText.includes('rate limited'));
ok('失败卡片不显示明文 key', !rowsText.includes('abcdef123456'));
ok('页面不泄漏正文', !pageText().includes('TOPSECRET'));

console.log('\n== 3. 筛选 ==');
ok('点「异常」', click(chip('异常')));
const errRows = [...doc.querySelectorAll('.tf-call-row')];
ok('只剩 1 条', errRows.length === 1, String(errRows.length));
ok('只剩失败那条', errRows[0].textContent.includes('gpt-x'));
ok('点「估算」', click(chip('估算')));
ok('没有估算记录时显示空态', pageText().includes('当前筛选下没有记录'));
ok('切回「全部」', click(chip('全部')) && doc.querySelectorAll('.tf-call-row').length === 2);

console.log('\n== 4. 导出与清空 ==');
const csv = api.csv();
ok('CSV 有表头', csv.includes('开始时间') && csv.includes('错误摘要'));
ok('CSV 有两行数据', csv.trim().split('\r\n').length === 3, String(csv.trim().split('\r\n').length));
ok('CSV 不含正文', !csv.includes('TOPSECRET'));

ok('点清空记录', click([...doc.querySelectorAll('.menu_button')].find((b) => b.textContent === '清空记录')));
await sleep(80);
ok('清空后条数为 0', api.count() === 0, String(api.count()));
ok('清空后回到空态', pageText().includes('还没有调用记录'));

console.log('\n== 5. 运行日志子页签仍在 ==');
ok('切到运行日志', click([...doc.querySelectorAll('.tf-subtab-btn')].find((b) => b.textContent === '运行日志')));
ok('运行日志区块渲染', !!doc.querySelector('.tf-log-block'));
ok('统计页仍可切回', goto('统计') && !!doc.querySelector('.tf-chart'));

console.log('\n================ 结果 ================');
console.log('通过 ' + pass + ' · 失败 ' + fail);
if (fail) console.log('失败项：\n - ' + failures.join('\n - '));
process.exit(fail ? 1 : 0);
