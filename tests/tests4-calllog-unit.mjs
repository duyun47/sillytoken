// SillyToken v2.11.0 单元测试：调用日志数据层（纯函数，不需要 DOM）
import {
    tfCallLogRedact,
    tfCallLogModelName,
    tfCallLogDuration,
    tfCallLogRate,
    tfCallLogCsvCell,
    tfCallLogBuildCsv,
    tfCallLogBuildNdjson,
    tfCallLogTime,
    tfCallLogLoadRecent,
    tfCallLogAppend,
    tfCallLogPrune,
} from '../calllog.js';

let pass = 0, fail = 0;
const failures = [];
const ok = (name, cond, extra = '') => {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; failures.push(name + (extra ? ' — ' + extra : '')); console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
};

console.log('\n== 1. 脱敏 ==');
ok('Bearer token 被打码', !tfCallLogRedact('Authorization: Bearer abc123def456').includes('abc123def456'));
ok('sk- 形态被打码', !tfCallLogRedact('bad key sk-abcdef123456 rejected').includes('abcdef123456'));
ok('URL query 里的 key 被打码', !tfCallLogRedact('GET https://x.com/v1?key=SECRET999&model=a').includes('SECRET999'));
ok('32 位以上疑似 key 被打码', !tfCallLogRedact('x'.repeat(40)).includes('x'.repeat(40)));
ok('控制字符被清掉', !/[\u0000-\u001f]/.test(tfCallLogRedact('a\u0001b\u001fc')));
ok('超长被截断并标注长度', tfCallLogRedact('word '.repeat(50), 20).includes('…(250)'));
ok('正常文本不被误伤', tfCallLogRedact('HTTP 429 请求过于频繁') === 'HTTP 429 请求过于频繁');
ok('模型名截断', tfCallLogModelName('m'.repeat(80), 10).endsWith('…'));

console.log('\n== 2. 格式化 ==');
ok('12400ms -> 12.4s', tfCallLogDuration(12400) === '12.4s');
ok('900ms -> 900ms', tfCallLogDuration(900) === '900ms');
ok('90500ms -> 1m30s', tfCallLogDuration(90500) === '1m30s');
ok('未知耗时 -> —', tfCallLogDuration(NaN) === '—' && tfCallLogDuration(0) === '0ms');
ok('吞吐计算', Math.abs(tfCallLogRate(500, 10000) - 50) < 1e-9);
ok('无耗时不算吞吐', tfCallLogRate(500, 0) === null);
ok('时间格式化', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(tfCallLogTime(1793000000000)));

console.log('\n== 3. CSV / NDJSON ==');
ok('逗号加引号', tfCallLogCsvCell('a,b') === '"a,b"');
ok('双引号转义', tfCallLogCsvCell('a"b') === '"a""b"');
ok('公式注入防护', tfCallLogCsvCell('=1+1') === "'=1+1");
ok('空值安全', tfCallLogCsvCell(null) === '');
const rec = {
    id: 'tf_1', startedAt: 1793000000000, endedAt: 1793000012000, durationMs: 12000, ttftMs: 900,
    modelRaw: '[NV]deepseek-v4-flash', modelKey: 'deepseek-v4-flash', sourceKey: 'custom:https://x',
    channel: '甲站', stream: true, in: 1000, out: 500, cached: 0, estimated: false, requests: 1,
    costUsd: 0.0123, status: 'ok', httpStatus: 200, errorCode: null, errorSummary: '',
    digest: '24|1k|ab', promptMsgs: 12, promptChars: 3400, responseChars: 900, layer: 'fetch',
    claim: 'direct', appVersion: '2.11.0',
};
const csv = tfCallLogBuildCsv([rec]);
ok('CSV 带 UTF-8 BOM', csv.charCodeAt(0) === 0xFEFF);
ok('CSV 表头 + 1 行', csv.trim().split('\r\n').length === 2);
ok('CSV 含渠道名', csv.includes('甲站'));
ok('CSV 不泄漏正文', !csv.includes('secret'));
ok('NDJSON 一行一条', tfCallLogBuildNdjson([rec, rec]).trim().split('\n').length === 2);

console.log('\n== 4. 无 IndexedDB 时优雅降级 ==');
const recent = await tfCallLogLoadRecent(10);
ok('读不到就返回空数组', Array.isArray(recent) && recent.length === 0);
ok('写入返回 false 而不是抛错', (await tfCallLogAppend([rec])) === false);
ok('清理返回 0', (await tfCallLogPrune(90, 100)) === 0);

console.log('\n================ 结果 ================');
console.log('通过 ' + pass + ' · 失败 ' + fail);
if (fail) console.log('失败项：\n - ' + failures.join('\n - '));
process.exit(fail ? 1 : 0);
