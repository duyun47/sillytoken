// SillyToken 仿真台：用 jsdom 把扩展装进一个假酒馆页面里跑起来。
// 目的：本机没有浏览器/真机，至少把「能加载、能渲染、交互状态正确」这一层卡住。
// 明确边界：jsdom 没有真实布局引擎（getBoundingClientRect 恒为 0），
// 所以定位/尺寸只能验证「代码路径与写入值」，不能替代真机肉眼验收。
import { JSDOM } from 'jsdom';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, 'mock/public/scripts');

export function makeDom({ width = 1280, height = 800, settingsSeed = null } = {}) {
    const dom = new JSDOM(`<!doctype html><html><head></head><body>
        <div id="extensions_settings2"></div>
        <div id="send_form"></div>
    </body></html>`, {
        url: 'http://localhost:8000/',
        pretendToBeVisual: true,
    });
    const { window } = dom;

    // 视口尺寸：jsdom 默认 1024x768 且不可改写 → 用 defineProperty 覆盖读写
    let vw = width, vh = height;
    Object.defineProperty(window, 'innerWidth', { get: () => vw, configurable: true });
    Object.defineProperty(window, 'innerHeight', { get: () => vh, configurable: true });
    // visualViewport 也要跟着视口变化（扩展优先读它）——用 getter 而不是快照
    window.visualViewport = {
        get width() { return vw; },
        get height() { return vh; },
        addEventListener() {}, removeEventListener() {},
    };

    // 一个可用的假布局：按内联 width/height 返回矩形（让定位代码有值可算）
    const origRect = window.Element.prototype.getBoundingClientRect;
    window.Element.prototype.getBoundingClientRect = function () {
        const r = origRect.call(this);
        const style = this.style || {};
        const px = (v) => (v && v.endsWith('px') ? parseFloat(v) : 0);
        const w = px(style.width) || (this.id === 'token_flow_panel' ? 720 : 56);
        const h = px(style.height) || px(style.maxHeight) || (this.id === 'token_flow_panel' ? 600 : 56);
        const left = px(style.left), top = px(style.top);
        return {
            x: left, y: top, left, top, width: w, height: h,
            right: left + w, bottom: top + h,
            toJSON() { return this; },
        };
    };

    // rAF：同步执行，避免测试里等待帧
    window.requestAnimationFrame = (cb) => { try { cb(16); } catch (e) { /* ignore */ } return 1; };
    window.cancelAnimationFrame = () => {};

    // 兼容：宿主里 toast/confirm 可能不存在
    window.confirm = () => true;
    window.alert = () => {};
    globalThis.__tfToasts = [];
    window.Toast = {
        system: (m) => globalThis.__tfToasts.push(['system', m]),
        // info 是 tfNotify 用的通道（v2.11.1 起）；少这个，播报区以外的通知在仿真台里全是静默
        info: (m) => globalThis.__tfToasts.push(['info', m]),
        warning: (m) => globalThis.__tfToasts.push(['warning', m]),
        error: (m) => globalThis.__tfToasts.push(['error', m]),
        success: (m) => globalThis.__tfToasts.push(['success', m]),
    };

    const ctx = {
        chat: [
            { is_user: true, mes: '你好，今天写点什么？' },
            { is_user: false, mes: '<thinking>x</thinking>我们写一个雨夜的故事。' },
        ],
        characters: [{ name: 'Test' }],
        name1: 'User', name2: 'Char',
        eventSource: null,
        extensionSettings: {},
    };
    window.SillyTavern = { getContext: () => ctx };

    // 把 window 上的全局挂到 globalThis，模块里直接用 document/window
    globalThis.window = window;
    globalThis.document = window.document;
    // Node 22 的 globalThis.navigator 是只读 getter：用 defineProperty 覆盖
    Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true });
    globalThis.requestAnimationFrame = window.requestAnimationFrame;
    globalThis.cancelAnimationFrame = window.cancelAnimationFrame;
    globalThis.SillyTavern = window.SillyTavern;
    globalThis.Blob = window.Blob;
    globalThis.URL = window.URL;
    globalThis.confirm = window.confirm;
    globalThis.alert = window.alert;
    globalThis.Toast = window.Toast;
    globalThis.MutationObserver = window.MutationObserver;
    globalThis.Element = window.Element;
    globalThis.Node = window.Node;
    globalThis.HTMLElement = window.HTMLElement;
    globalThis.FileReader = window.FileReader;
    globalThis.CSS = window.CSS;

    if (settingsSeed) {
        const mod = dom.window;
        // 预置 settings 到 extension_settings 由 loadExtension 处理
        globalThis.__tfSeed = settingsSeed;
    }
    return { dom, window, setViewport: (w, h) => { vw = w; vh = h; } };
}

/** 载入扩展模块（每次调用前需先 makeDom） */
export async function loadExtension() {
    const { extension_settings } = await import(pathToFileURL(path.join(ROOT, 'extensions.js')).href);
    if (globalThis.__tfSeed) {
        for (const [k, v] of Object.entries(globalThis.__tfSeed)) extension_settings[k] = structuredClone(v);
    }
    globalThis.__tfExtensionSettings = extension_settings;
    // 每个用例都要能重新初始化：扩展用全局标记防重复挂载，这里按用例清掉
    globalThis.__sillyTokenLoaded = false;
    globalThis.__tfToasts = [];
    const url = pathToFileURL(path.join(ROOT, 'extensions/third-party/sillytoken/index.js')).href;
    // 每次载入用 query 破缓存（Node 的 ESM 缓存按 URL 计）
    const mod = await import(url + '?t=' + Date.now());
    await new Promise((r) => setTimeout(r, 60));
    return { mod, extension_settings };
}
