# SillyToken · SillyTavern 用量统计

统计 SillyTavern（酒馆）的 **Token 用量、请求次数与费用**。

和常见的用量统计不同，它能抓到**装在酒馆助手上的插件 / 前端界面**发出的请求 —— 那些脚本跑在
iframe 里，用的是它们自己的 `window.fetch` / `XMLHttpRequest`，普通的 fetch 钩子看不见。

---

## ⚠️ 来源声明（必读）

本项目是 **[Operit / TokenFlow](https://github.com/ddsadasfdxc/TokenFlow) 的修改版（fork）**，不是原创作品。

| | |
| --- | --- |
| 原项目 | [ddsadasfdxc/TokenFlow](https://github.com/ddsadasfdxc/TokenFlow) |
| 原作者 | **Operit** |
| 原许可 | **AGPL-3.0** |
| 本修改版许可 | **AGPL-3.0**（继承原许可，完整全文见 [`LICENSE`](LICENSE)） |
| 修改时间 | 2026-09 |

按 AGPL-3.0 第 5 条的要求，此处**明确声明本作品经过修改**，改动内容见下一节。
如需再分发，请一并保留本声明与 `LICENSE` 文件。

> 本修改版为个人自用而做，同时公开发布。原项目的版权归原作者所有。

## 与原版的差异 / 更新日志

这个 fork 主要做了三件事：**重写请求捕获层**（能抓到酒馆助手插件 iframe 里发出的请求）、**修掉统计聚合崩溃**、**重做统计面板与费用追溯**。

每个版本改了什么、为什么改、怎么验证，全部在 → **[CHANGELOG.md](CHANGELOG.md)**

当前版本号见 [`manifest.json`](manifest.json)。

---

## 安装

1. 酒馆 → **扩展** → **安装扩展** → 粘贴本仓库地址
2. 或者手动：把整个文件夹放到 `public/scripts/extensions/third-party/SillyToken/`
3. 重启酒馆

> ⚠️ **如果你以前装过 TokenFlow，请先删掉它。** 两份捕获层同时存在会让每次请求被记两次。

## 使用

- 右下角**悬浮球**：点击展开统计面板
- 面板顶部切换时间范围与分组维度
- **点柱子**看当天按模型明细，再点一次取消
- 设置面板里可以编辑模型价格、别名、汇率、保留天数（默认 365 天）
- 面板**表头右上角 `− 100% +`**：缩放面板（80%–140%，会记住上次档位）
- 面板 → **管理 → 厂商目录**：看各厂商模型与上下文/能力/参考价，可导入目录 JSON

## 关于币种

价格表是 **USD 基准**，面板里通过「显示币种 + 汇率」换算成你想看的货币。
DeepSeek 官方报价是 CNY，想让面板和官方平台对得上，把汇率设成当前汇率即可。

## 排障

控制台里有全局入口：

```js
__sillyTokenDiagnostics()   // 每个窗口各层是否装在最外层、抓取计数、未定价模型
__sillyTokenLogs()          // 最近的运行日志
```

面板底部的「复制诊断」会把同样内容复制到剪贴板。

## 许可

**AGPL-3.0**，继承自原项目 [TokenFlow](https://github.com/ddsadasfdxc/TokenFlow)。
完整全文见 [`LICENSE`](LICENSE)。