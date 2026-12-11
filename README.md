# B 站学习计时

记录 B 站课程的学习耗时，并将 Firefox 前台网页的停留时段同步给本机番茄钟 [`focus-tracker`](#接入-focus-tracker)。两项功能可独立使用。

| 功能 | 记录内容 | 查看位置 |
| --- | --- | --- |
| B 站课程计时 | 手动计时、去重后的视频原速时长、课程进度和完课估算 | B 站视频页的扩展面板 |
| 网页停留统计 | 前台选中网页的停留时段 | `focus-tracker` CLI 和本地 API |

## 快速开始

### Firefox 日常浏览记录

1. 安装或启用 Firefox 的 Tampermonkey。
2. 打开 [Firefox 网页停留脚本](https://raw.githubusercontent.com/panxixii/bilibili-study-timer/main/firefox-focus.user.js)，在 Tampermonkey 中确认安装。已打开的普通网页刷新一次即可开始记录。
3. 启动已接入浏览统计模块的 `focus-tracker`，然后运行 `focus-tracker pages --browser` 查看结果。

脚本随 Firefox 启动。切换页面或离开当前页面时会提交停留时段，持续阅读同一页时每 30 秒提交一次。浏览器采集达到 3 分钟无页面输入时暂停，恢复页面交互后继续。脚本经 Tampermonkey 管理，Firefox 重启后仍可使用。

### B 站课程面板

- **Firefox 128 或更新版本（桌面）** 在 `about:debugging#/runtime/this-firefox` 点击「临时载入附加组件」，选择仓库根目录的 `manifest.json`。临时载入适合开发验证，退出 Firefox 后需要重新载入。长期安装 WebExtension 需要 Mozilla 签名的 XPI。
- **Chrome 或 Edge 121 或更新版本** 在扩展管理页开启「开发者模式」，点击「加载已解压的扩展程序」，选择仓库根目录。

扩展也能自动上报网页停留时段。Firefox 同时启用两种采集器时，服务端会合并同一网址的重叠时段。安装或更新扩展后，刷新 B 站视频页。计时按钮和面板位于左下角。

## 课程计时口径

点击播放按钮开始记录学习耗时，点击暂停按钮结束本段。视频暂停时，学习计时继续，因此笔记、做题和回顾也可计入。开始另一门课的计时时，扩展会自动暂停上一门。

- **实际耗时**为手动计时期间累计的时长。
- **原速累计**为已观看片段按原速计算的并集。2 倍速看完 10 分钟的新内容，原速累计增加 20 分钟。重复播放和拖动跳过的区间分别去重和跳过。
- **单位耗时**等于实际耗时除以原速累计。单位耗时为 1.5 时，剩余 2 小时的课程预计需要投入 3 小时。
- **课程进度**按当前分集之前的完整时长与当前播放位置之和计算。合集目录展示最近一次记录的位置。

## 接入 `focus-tracker`

本仓库的补丁针对 Ubuntu 上的 `focus-tracker` 2.0。从仓库根目录安装 Python 模块并应用补丁：

```sh
install -m 0644 focus_tracker_browser.py "${XDG_DATA_HOME:-$HOME/.local/share}/focus-tracker/"
patch --forward -d "$HOME/.local/bin" -p1 < focus-tracker.patch
```

重新启动 `focus-tracker` 后，浏览器默认连接 `127.0.0.1:27150`。若修改了服务端口，同步修改所用采集器的 `endpoint`。

```sh
focus-tracker pages --browser
focus-tracker pages --browser -d -1 --min 0 --json
focus-tracker api GET '/api/browser-pages?day=0'
focus-tracker api GET '/api/browser-pages?from=1796947200&to=1796948700'
focus-tracker api GET '/api/browser-pages?timer_id=123'
```

| API | 用途 |
| --- | --- |
| `POST /api/browser-activity` | 批量接收停留时段。仅通过回环地址访问，采集请求须带 `X-Focus-Tracker-Collector: 1`。服务端按时段 ID 去重。 |
| `GET /api/browser-pages` | 按日期、时间范围或历史番茄 ID 汇总页面时长。沿用 `focus-tracker` 的 Bearer 鉴权。 |

查询的 `from` 和 `to` 使用 Unix 秒。历史番茄 ID 可从 `GET /api/timers` 获取，查询按该番茄的起止时间裁剪停留时段。正在进行的番茄可从 `GET /api/state` 读取 `pomodoro.started`，再按时间范围查询。

## 数据与权限

采集器只记录前台选中的普通 HTTP(S) 网页。浏览器内部页面、私密窗口和番茄钟服务页跳过。上报内容包括页面标题、经清理的网址和停留时段。网址的查询参数、片段和登录信息会在上报前去掉，页面标题仍可能包含搜索词或文档名。

B 站学习进度保存在浏览器的扩展存储中。浏览时段写入本机 `focus-tracker` 的 SQLite 数据库。番茄钟未启动时，采集器会暂存近期时段并在后续浏览时重试。仓库代码无需构建，网页停留统计不使用第三方服务。

## 开发

```sh
for script in background.js activity.js content.js page-context.js firefox-focus.user.js; do
  node --check "$script" || exit 1
done
python3 -m json.tool manifest.json >/dev/null
git diff --check
```

修改采集逻辑时，可在两个普通网页之间切换并核对各自的停留时长，再用历史番茄 ID 验证时间范围裁剪。修改 B 站逻辑时，请验证计时启停、拖动、分集切换和刷新后恢复。
