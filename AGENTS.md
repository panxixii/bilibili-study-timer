# 项目工作说明

这是一个 Chrome / Edge / Firefox Manifest V3 扩展。扩展入口和匹配的 B 站页面由 `manifest.json` 定义。Chrome / Edge 通过 `background.service_worker` 加载后台脚本，Firefox 通过 `background.scripts` 加载同一脚本。仓库根目录无需依赖安装或构建。

## 代码入口

- `content.js` 识别视频与合集，采样并合并已观看片段，保存学习记录，渲染计时和进度面板。
- `page-context.js` 在页面主环境读取 B 站的 `window.__INITIAL_STATE__`，通过 DOM 事件向内容脚本传递视频和分集信息。
- `background.js` 处理计时开始和暂停请求，将跨标签页的存储更新串行化，并保证同一时刻最多一门课在计时。
- `activity.js` 记录前台标签页停留时段，通过限量缓存和重试上报给本机 `focus-tracker`。
- `firefox-focus.user.js` 供 Tampermonkey 长期采集 Firefox 前台网页，使用相同的本机 API。
- `focus_tracker_browser.py` 提供 SQLite 写入和时段汇总。`focus-tracker.patch` 接入本机 `focus-tracker` 2.0 的 HTTP 和 CLI 入口。

## 验证

在仓库根目录运行：

```sh
node --check background.js
node --check content.js
node --check page-context.js
node --check activity.js
node --check firefox-focus.user.js
python3 -m json.tool manifest.json >/dev/null
```

浏览器验证步骤见 `README.md`。修改脚本后，在扩展管理页重新加载扩展，再刷新 B 站视频页。涉及计时或观看记录的改动，检查跨课程切换、重复观看、拖动进度条和刷新后的记录恢复。
