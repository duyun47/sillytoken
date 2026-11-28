// 把仓库里的插件文件同步进仿真台（mock 的桩文件不动）。
// 为什么需要这一步：扩展在酒馆里的真实位置是
//   public/scripts/extensions/third-party/<扩展名>/
// 而它的 import 里写死了 `../../../../script.js` 这种相对路径。
// 仿真台必须复刻这个目录深度，模块才能解析成功。
//
// 同步范围是白名单，不是整个目录 —— 否则 tests/ 会被拷进自己里面，无限递归。
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const DEST = path.join(import.meta.dirname, 'mock/public/scripts/extensions/third-party/sillytoken');

const FILES = ['index.js', 'calllog.js', 'catalog.js', 'bootstrap.js', 'style.css', 'manifest.json'];
const DIRS = ['i18n'];

export function syncExtension() {
    fs.rmSync(DEST, { recursive: true, force: true });
    fs.mkdirSync(DEST, { recursive: true });
    for (const f of FILES) {
        const src = path.join(REPO, f);
        if (!fs.existsSync(src)) throw new Error('缺少文件: ' + f);
        fs.copyFileSync(src, path.join(DEST, f));
    }
    for (const d of DIRS) {
        fs.cpSync(path.join(REPO, d), path.join(DEST, d), { recursive: true });
    }
    return DEST;
}

export { DEST as EXT_DEST, REPO as REPO_ROOT };

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
    const dest = syncExtension();
    console.log('synced ->', path.relative(REPO, dest));
}
