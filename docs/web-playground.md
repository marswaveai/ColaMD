# 网页体验版（`/try/`）

纯静态网页版 ColaMD：直接复用 `src/renderer` 的 CodeMirror 6 编辑器内核与 12 套主题，去掉桌面外壳，入口在 `src/web/`。

## 产品边界

刻意不做本地文件读写、热同步、标签页、文件列表、大纲、查找、导出、图表、公式、字体设置，只在页面底部固定一行说明并引导下载桌面版。

- 永不分叉：编辑器与主题改动都在 `src/renderer/`，不在 `src/web/` 复制内核。
- 零桌面依赖：`src/web/` 不得引用 `window.electronAPI`（由 `scripts/check-invariants.mjs` 强制检查）。
- 工具栏颜色同样走主题 CSS 变量，切主题整页同步变色。

## 首页内嵌与通信协议

- 独立页 `/try/`；首页 hero 内嵌 `/try/?embed=1`（iframe 隔离样式，全屏切换只拉满 iframe 不重载页面、不丢已写文字）。
- 首页只认 `#colamd-try` 与四条 `postMessage`，不直接读 iframe 内 DOM：
  - `colamd-try:ready`（框通知首页：已加载，索取当前语言）
  - `colamd-try:ask-fullscreen`（框通知首页：请求切换全屏）
  - `colamd-try:set-fullscreen`（首页通知框：应用全屏结果）
  - `colamd-try:set-lang`（首页通知框：切换样张语言）

## 构建与上线

```bash
npm run build:web    # 输出到 dist-web/（vite.web.config.ts 已设 base: './'）
npm run preview:web  # 本地预览
```

上线时将 `dist-web/` 发布到 `gh-pages` 分支的 `try/` 目录，并确保首页 `index.html` 内的 iframe 桥接一致。窄屏（≤860px）注意首页 `.editor-window::before` 旋转装饰框的 `inset` 溢出不能超过 1px，否则会出现横向滚动条。
