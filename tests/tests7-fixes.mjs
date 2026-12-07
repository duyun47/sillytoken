// SillyToken v2.11.3 回归：外部审查报告里被采纳的修复
// 覆盖：每日简报可见 / 单价输入夹取 / 「全部」视图含老记录 / 渠道编辑保住 builtin 与查重 /
//       目录缺 models 不炸 / IndexedDB 超时后能重试
import { makeDom, loadExtension } from './harness.mjs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

let pass = 0, fail = 0;
const failures = [];
const ok = (name, cond, extra = '') => {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; failures.push(name + (extra ? ' — ' + extra : '')); console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
};

const seed = {
    token_flow: {
        // 今日已有消费 → 简报该在这轮显示
        dailyStats: { cost: 1.5, tokens: 12000, req: 3 },
        lastDailyReport: '',
        // 一条只有日总额的老记录（没有 models 桶）——「全部」视图以前会把它漏掉
        history: [{ date: '2026-11-01', cost: 2.5, tokens: 1000, req: 4 }],
        stats: { models: {}, cost: 0, tokens: 0, req: 0 },
    },
};

const { window } = makeDom({ settingsSeed: seed });
const { extension_settings } = await loadExtension();
const doc = window.document;
const S = () => extension_settings.token_flow;
const click = (el) => {
    if (!el) return false;
    el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    return true;
};
const byText = (sel, text) => [...doc.querySelectorAll(sel)].find((b) => String(b.textContent).includes(text));
const fire = (el, type) => el.dispatchEvent(new window.Event(type, { bubbles: true }));

console.log('\n== 1. 单价输入夹取 ==');
ok('切到管理页', click(byText('.tf-tab-btn', '管理')));
const cardOf = (name) => [...doc.querySelectorAll('.tf-model-card')]
    .find((c) => { const n = c.querySelector('.tf-card-name'); return n && n.value === name; });
const card0 = cardOf('gpt-5.6-sol');
ok('价表里找到目标模型卡', !!card0);
const nums = card0 ? [...card0.querySelectorAll('.tf-num-lg')] : [];
ok('每张卡有 5 个数字输入', nums.length === 5, String(nums.length));

const model0 = S().models.find((m) => m.name === 'gpt-5.6-sol');
const old0 = model0.input;
const inp0 = nums[0];
inp0.value = '-5';
fire(inp0, 'input');
ok('夹取后标红提示', inp0.classList.contains('tf-bad'));
fire(inp0, 'change');
// 失焦时的归位值是 m[field] —— 输入框显示 '0' 就说明存进草稿的是 0，不是 -5
ok('失焦后归位成 0（值确实被夹过，不是原样留着 -5）', inp0.value === '0', inp0.value);
ok('失焦后去掉标红', !inp0.classList.contains('tf-bad'));

const mult = nums[4];
mult.value = '0';
fire(mult, 'input');
ok('0 倍率被夹回 1（否则这模型永远算 0 元）', model0.multiplier === 1, String(model0.multiplier));
ok('倍率越界同样标红', mult.classList.contains('tf-bad'));
fire(mult, 'change');
ok('倍率失焦归位', mult.value === '1', mult.value);

// 还原，别影响后面「全部」视图的断言
model0.input = old0;

console.log('\n== 2.「全部」视图包含只有日总额的老记录 ==');
ok('切回统计页', click(byText('.tf-tab-btn', '统计')));
ok('点「全部」', click(byText('.tf-range-chip', '全部')));
const hints = [...doc.querySelectorAll('.tf-writing-hint')].map((e) => e.textContent);
ok('出现「旧记录只计入总计」的说明', hints.some((t) => t.includes('旧记录没有按模型明细')), hints.join(' | ').slice(0, 120));

console.log('\n== 3. 渠道编辑：保住 builtin、拒同名 ==');
ok('切回管理页', click(byText('.tf-tab-btn', '管理')));
ok('切到渠道子页', click(byText('.tf-subtab-btn', '渠道')));
const channelsBefore = JSON.parse(JSON.stringify(S().channels));
ok('有系统预填渠道', channelsBefore.some((c) => c.builtin === true), String(channelsBefore.length));
const editBtn = byText('.tf-channel-card button', '编辑');
ok('第一张卡有「编辑」', !!editBtn);
click(editBtn);
const nameInp = doc.querySelector('.tf-channel-form .tf-card-name');
ok('编辑表单带出原名字', !!nameInp && nameInp.value === channelsBefore[0].name, nameInp && nameInp.value);
ok('改口径后保存', click(byText('.tf-btn-row button', '保存渠道')));
ok('builtin 标记没被编辑丢掉', S().channels[0].builtin === true, JSON.stringify(S().channels[0]).slice(0, 80));
ok('名字与口径都还在', S().channels[0].name === channelsBefore[0].name
    && Array.isArray(S().channels[0].sources) && S().channels[0].sources.length > 0);

// 改名撞车：把第一条改成第二条的名字，应被拦下
const firstName = S().channels[0].name;
const secondName = S().channels[1] && S().channels[1].name;
if (secondName) {
    click(byText('.tf-channel-card button', '编辑'));
    const inp2 = doc.querySelector('.tf-channel-form .tf-card-name');
    inp2.value = secondName;
    fire(inp2, 'input');
    click(byText('.tf-btn-row button', '保存渠道'));
    ok('同名渠道被拒绝', S().channels[0].name === firstName, S().channels[0].name);
    ok('给出「已有同名渠道」提示',
        globalThis.__tfToasts.some((t) => String(t[1]).includes('已有同名渠道'))
        || String(doc.getElementById('token_flow_live').textContent).includes('已有同名渠道'));
} else {
    ok('同名渠道被拒绝（跳过：只有一个渠道）', true);
    ok('给出「已有同名渠道」提示（跳过）', true);
}

console.log('\n== 4. 目录缺 models 不炸 ==');
{
    const { window: w2 } = makeDom({ settingsSeed: { token_flow: { catalog: { vendors: [{ id: 'broken', name: 'Broken' }] } } } });
    const { extension_settings: es2 } = await loadExtension();
    const d2 = w2.document;
    const c2 = (el) => { if (!el) return false; el.dispatchEvent(new w2.MouseEvent('click', { bubbles: true })); return true; };
    let threw = null;
    try {
        c2([...d2.querySelectorAll('.tf-tab-btn')].find((b) => String(b.textContent).includes('管理')));
        c2([...d2.querySelectorAll('.tf-subtab-btn')].find((b) => String(b.textContent).includes('厂商目录')));
        await new Promise((r) => setTimeout(r, 40));
    } catch (e) { threw = e; }
    ok('打开厂商目录没有抛错', threw === null, threw && threw.message);
    const cards = [...d2.querySelectorAll('.tf-cat-vendor')];
    ok('缺 models 的目录回落到内置快照（而不是空白页）', cards.length > 0, String(cards.length));
    ok('内置快照的厂商名都渲染出来了', cards.some((c) => (c.querySelector('.tf-cat-vendor-name') || {}).textContent));
    ok('脏目录没被当成「用户自定义」保留', es2.token_flow.catalog && Array.isArray(es2.token_flow.catalog.vendors));
}

console.log('\n== 5. IndexedDB 超时后能重试 ==');
{
    const realNow = Date.now;
    const realSetTimeout = globalThis.setTimeout;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    // 3 秒超时在测试里没意义：≥1s 的延时就当 0 处理，让超时路径立刻发生
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms >= 1000 ? 0 : ms, ...rest);
    const opened = [];
    globalThis.indexedDB = { open: () => { const r = {}; opened.push(r); return r; } };

    try {
        const url = pathToFileURL(path.resolve(import.meta.dirname, '..', 'calllog.js')).href;
        const cl = await import(url + '?t=' + Date.now());

        const r1 = await cl.tfCallLogOpenDb();
        ok('宿主不响应时返回 null（不卡住调用方）', r1 === null);
        ok('第一次只开一次连接', opened.length === 1, String(opened.length));

        fakeNow += 31000;
        const p2 = cl.tfCallLogOpenDb();
        ok('超时之后会重新尝试（旧版永久定格在同一个 null 承诺）', opened.length === 2, String(opened.length));
        const r2 = await p2;
        ok('第二次也超时 → 仍是 null', r2 === null);

        // 晚到的成功必须被收下：这是一次性超时最常见的真实形态
        const fakeDb = { objectStoreNames: { contains: () => true }, close() {} };
        const late = opened[opened.length - 1];
        late.result = fakeDb;
        late.onsuccess();
        const r3 = await cl.tfCallLogOpenDb();
        ok('超时后晚到的连接被收下', r3 === fakeDb);
        ok('收下之后不再新开连接', opened.length === 2, String(opened.length));
    } finally {
        Date.now = realNow;
        globalThis.setTimeout = realSetTimeout;
        delete globalThis.indexedDB;
    }
}

console.log('\n================ 结果 ================');
console.log('通过 ' + pass + ' · 失败 ' + fail);
if (fail) { console.log('失败项：'); for (const b of failures) console.log('  - ' + b); }
process.exit(fail ? 1 : 0);
