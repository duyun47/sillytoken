// 边界与安全测试：窄屏钳制、导入安全（__proto__ / 白名单 / 币种折算）
import { makeDom, loadExtension } from './harness.mjs';

let pass = 0, fail = 0; const failures = [];
function ok(name, cond, extra = '') {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; failures.push(name + (extra ? ' — ' + extra : '')); console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}
function eq(name, got, want) { ok(name, got === want, 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want)); }

// ---------------- A. 窄屏（360px）缩放钳制 ----------------
console.log('\n== A. 窄屏（360px）缩放钳制 ==');
{
    const { window, setViewport } = makeDom({ width: 360, height: 640, settingsSeed: { token_flow: { panelZoom: 140 } } });
    const { extension_settings } = await loadExtension();
    const doc = window.document;
    const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    click(doc.getElementById('token_flow_orb'));
    const S = extension_settings.token_flow;
    const label = doc.getElementById('token_flow_zoom_level');
    const panel = doc.getElementById('token_flow_panel');
    eq('窄屏生效档位钳到 120%', label.textContent, '120%');
    eq('偏好值不被改写', S.panelZoom, 140);
    ok('+ 按钮禁用', doc.getElementById('token_flow_zoom_in').disabled === true);
    eq('宽度按视口钳制 360-16=344', panel.style.width, '344px');
    ok('提示「屏幕上限」', (label.title || '').includes('屏幕上限'), label.title);

    setViewport(1280, 800);
    window.dispatchEvent(new window.Event('resize'));
    eq('回到宽屏恢复 140%', label.textContent, '140%');
    eq('宽屏宽度 720×1.4=1008', panel.style.width, '1008px');
    click(doc.getElementById('token_flow_zoom_out'));
    eq('同一个偏好字段', S.panelZoom, 130);
}

// ---------------- B. 导入安全与币种 ----------------
console.log('\n== B. 导入安全与币种 ==');
{
    const { window } = makeDom({});
    const { extension_settings } = await loadExtension();
    const doc = window.document;
    const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    click(doc.getElementById('token_flow_orb'));
    click([...doc.querySelectorAll('.tf-tab-btn')].find((b) => b.textContent === '管理'));
    click([...doc.querySelectorAll('.tf-subtab-btn')].find((b) => b.textContent === '厂商目录'));
    click([...doc.querySelectorAll('.tf-cat-meta .menu_button')].find((b) => b.textContent === '导入目录'));

    // 手写 JSON：带 __proto__ 与未知顶层字段，验证「逐字段重建」防线
    const raw = `{
      "updatedAt": "2026-12-01",
      "currency": "CNY",
      "rate": 6.71,
      "__proto__": { "polluted": "yes" },
      "evil": "x",
      "vendors": [{
        "id": "x", "name": "X",
        "models": [{
          "id": "x-1", "context": 128000,
          "capabilities": ["text", "nonsense"],
          "status": "weird-status",
          "prices": { "input": 6.71, "output": 13.42, "cached": 0.671 }
        }]
      }]
    }`;

    const ta = doc.querySelector('.tf-cat-import textarea');
    ta.value = raw;
    ta.dispatchEvent(new window.Event('input', { bubbles: true }));
    click([...doc.querySelectorAll('.tf-cat-import .menu_button')].find((b) => b.textContent === '解析预览'));
    click([...doc.querySelectorAll('.tf-cat-import .menu_button')].find((b) => b.textContent === '应用目录'));

    const S = extension_settings.token_flow;
    const m = S.catalog.vendors[0].models[0];
    eq('CNY 6.71 → USD 1.00', m.prices.input, 1);
    eq('CNY 13.42 → USD 2.00', m.prices.output, 2);
    eq('白名单外的能力被丢弃', m.capabilities.length, 1);
    eq('非法状态回落 ga', m.status, 'ga');
    ok('没有原型污染', ({}).polluted === undefined && S.catalog.polluted === undefined);
    ok('未知顶层字段未写入', S.catalog.evil === undefined);
}

// ---------------- C. 未知模型流程 ----------------
console.log('\n== C. 未知模型（用量里有、目录没有）==');
{
    const seed = {
        token_flow: {
            stats: {
                models: {
                    'mystery-x': { in: 1000, out: 500, cached: 0, req: 3, cost: 0, est: 0, unpriced: 3, sources: {} },
                    'gpt-5.6-sol': { in: 2000, out: 800, cached: 0, req: 2, cost: 0.05, est: 0, unpriced: 0, sources: {} },
                },
                totalCost: 0.05, totalTokens: 4300, totalRequests: 5,
            },
        },
    };
    const { window } = makeDom({ settingsSeed: seed });
    const { extension_settings } = await loadExtension();
    const doc = window.document;
    const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    click(doc.getElementById('token_flow_orb'));
    click([...doc.querySelectorAll('.tf-tab-btn')].find((b) => b.textContent === '管理'));
    click([...doc.querySelectorAll('.tf-subtab-btn')].find((b) => b.textContent === '厂商目录'));

    const head = [...doc.querySelectorAll('.tf-cat-block-head')].map((h) => h.textContent).join(' | ');
    ok('出现「未知模型」区块', head.includes('未知模型'), head);
    const block = [...doc.querySelectorAll('.tf-cat-block')].find((b) => (b.textContent || '').includes('mystery-x'));
    ok('未知模型被列出', !!block);
    const btn = [...block.querySelectorAll('.menu_button')].find((b) => b.textContent === '收录进目录');
    click(btn);
    const S = extension_settings.token_flow;
    const adopted = S.catalog && S.catalog.vendors.some((v) => v.models.some((m) => m.id === 'mystery-x'));
    ok('一键收录进目录', adopted === true);
    const entry = S.catalog.vendors.flatMap((v) => v.models).find((m) => m.id === 'mystery-x');
    ok('收录时上下文留空（不猜）', entry.context === null && entry.capabilities.length === 0);
    eq('目录来源标记 edited', S.catalogSource, 'edited');

    // 收录后它会从「未知模型」块移到厂商目录行里 —— 那一行也应有「加入价表」入口
    const row = [...doc.querySelectorAll('.tf-cat-row')].find((r) => (r.textContent || '').includes('mystery-x'));
    ok('收录后出现在目录行里', !!row);
    const addBtn = row ? [...row.querySelectorAll('.menu_button')].find((b) => b.textContent === '加入价表') : null;
    ok('目录行提供「加入价表」入口', !!addBtn);
    click(addBtn);
    const inPrice = (extension_settings.token_flow.models || []).some((m) => m.name === 'mystery-x');
    ok('一键加入价表', inPrice);
}

// ---------------- D. 目录搜索（过滤 + 焦点保持） ----------------
console.log('\n== D. 目录搜索 ==');
{
    const { window } = makeDom({});
    await loadExtension();
    const doc = window.document;
    const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    click(doc.getElementById('token_flow_orb'));
    click([...doc.querySelectorAll('.tf-tab-btn')].find((b) => b.textContent === '管理'));
    click([...doc.querySelectorAll('.tf-subtab-btn')].find((b) => b.textContent === '厂商目录'));
    const before = doc.querySelectorAll('.tf-cat-vendor').length;
    const search = doc.querySelector('.tf-cat-root .tf-search');
    search.focus();
    search.value = 'gemini';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    const after = doc.querySelectorAll('.tf-cat-vendor').length;
    ok('搜索后厂商卡减少', after < before && after >= 1, before + ' → ' + after);
    const rows = [...doc.querySelectorAll('.tf-cat-id')].map((e) => e.textContent);
    ok('只剩 gemini 系模型', rows.length > 0 && rows.every((r) => r.includes('gemini')), rows.join(','));
    const live = doc.querySelector('.tf-cat-root .tf-search');
    ok('重绘后焦点仍在搜索框', doc.activeElement === live);
    eq('光标位置保持', live.selectionStart, 6);
}

console.log('\n================ 结果 ================');
console.log(`通过 ${pass} · 失败 ${fail}`);
if (fail) { console.log('失败项：'); for (const f of failures) console.log('  - ' + f); }
process.exit(fail ? 1 : 0);
