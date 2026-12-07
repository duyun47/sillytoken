// 测试总入口：先同步插件，再依次跑每个套件。
// 每个套件是独立进程（各自 process.exit），所以这里用 spawn 收集退出码；
// 任何一个非 0 就整体失败，其余套件照样跑完 —— 一次看全所有失败，不用来回修。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { syncExtension } from './sync.mjs';

const HERE = import.meta.dirname;

const SUITES = [
    ['tests.mjs', '基础渲染 / 缩放 / 目录 / 导入校验'],
    ['tests2.mjs', '窄屏 / 搜索焦点 / 目录交互'],
    ['tests3-dayreq.mjs', '日明细调用次数'],
    ['tests4-calllog-unit.mjs', '调用日志数据层（纯函数）'],
    ['tests5-calllog-ui.mjs', '调用日志界面'],
    ['tests6-a11y.mjs', '无障碍 / 交互修复'],
    ['tests7-fixes.mjs', '审查修复回归（价表 / 全部视图 / 渠道 / IDB）'],
    ['checks.mjs', '静态检查（CSS / 目录 / i18n / 价表）'],
    ['csscheck.mjs', 'CSS 解析'],
];

console.log('== 同步插件到仿真台 ==');
const dest = syncExtension();
console.log('   ' + path.relative(path.resolve(HERE, '..'), dest));

const results = [];
for (const [file, label] of SUITES) {
    const full = path.join(HERE, file);
    if (!fs.existsSync(full)) { results.push({ file, label, code: -1 }); continue; }
    console.log('\n== ' + file + ' · ' + label + ' ==');
    const r = spawnSync(process.execPath, [full], { stdio: 'inherit', cwd: HERE });
    results.push({ file, label, code: r.status == null ? -1 : r.status });
}

console.log('\n================ 汇总 ================');
let failed = 0;
for (const r of results) {
    const ok = r.code === 0;
    if (!ok) failed += 1;
    console.log((ok ? '  ✓ ' : '  ✗ ') + r.file.padEnd(26) + r.label);
}
console.log(failed ? '\n有 ' + failed + ' 个套件失败' : '\n全部套件通过');
process.exit(failed ? 1 : 0);
