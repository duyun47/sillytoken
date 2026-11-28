import fs from 'node:fs';
import path from 'node:path';
import * as csstree from 'css-tree';
const css = fs.readFileSync(path.resolve(import.meta.dirname, '../style.css'), 'utf8');
const errors = [];
const ast = csstree.parse(css, {
    onParseError(e) { errors.push(e.message + ' @' + e.line + ':' + e.column); },
    positions: true,
});
let rules = 0, decls = 0;
csstree.walk(ast, (node) => {
    if (node.type === 'Rule') rules++;
    if (node.type === 'Declaration') {
        decls++;
        // 自定义属性与 color-mix() 的值本来就是未知语法，css-tree 会标成 Raw —— 不算错
        if (node.value.type === 'Raw' && !String(node.property).startsWith('--')) {
            errors.push('未知值: ' + node.property + ' = ' + csstree.generate(node.value));
        }
    }
});
console.log('规则', rules, '声明', decls, '解析错误', errors.length);
for (const e of errors.slice(0, 10)) console.log('  ✗', e);
process.exit(errors.length ? 1 : 0);
