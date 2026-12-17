# 编辑器架构：源码是唯一真相

## 核心纪律

编辑器里存的是文件的字节（CodeMirror 6 `state.doc`），渲染只是叠在字节上的一层装饰。

- 装饰层不许修改 `state.doc`：任何看起来要改文本才能渲染的需求，都必须重新表达为不改文本的装饰。
- 保存就是把 `state.doc` 原样写回文件，不做 AST 序列化、不做标点风格探测。
- 判据 `save(open(x)) === x` 由 `npm run verify:markdown` 强制断言，所有改动不许新增未登记的字节漂移。

```
CodeMirror 6 EditorView (state.doc = 文件字节)
  ├── 装饰层 (Decoration)   只负责画，不改文本
  ├── 输入规则 (InputRule)  把输入翻译为已知区间的文本替换
  └── 命令层 (Command)      纯文本操作，可逆、可撤销
```

对外接口收口在 `src/renderer/editor/editor.ts`，外壳（标签、面板、大纲、导出、主题、IPC）只依赖导出函数，不耦合 CM6 内部实现。表格编辑、段落留白、行内公式、源码模式切换的具体实现直接读源码和对应的 `verify:*` 脚本。

段落排版按容器内的子块增量更新。表格外框与引用块间留白沿用所属列表的层级和标记宽度，代码块按正文字号换算缩进。紧凑列表不加段距，引用中只含标记的分隔行按空行处理。导航跨过分隔时一并跳过下一行隐藏的引用标记和缩进。

## 源码显隐与写回边界

- 普通行内标记（`**`、`#`、`[]()`）与表格格线不露源码（`live-preview.ts` 中 `isActiveLine` 恒为 `false`）；改标记走源码模式（`⌘/`）。
- 行内公式例外：光标或完整选区严格进入公式节点内部时临时露源码，离开后重渲染。
- 表格采用源码文字装饰就地单元格编辑，不整块退回源码；块级替换（Mermaid、HTML 块、块公式）仍按 `isBlockActive` 在光标进入时退回源码，离开再渲染。图片只有单行源码，点击不退回源码。
- 露出的标记带 `cm-md-marker` 类，供复制与导出识别并剔除。
- 有序列表序号是唯一会写回文件的排版规则（`list-renumber.ts`）：只在增删项、调层级、改起始编号时同事务重排并写回（一步可撤销）；打普通文字与程序化载入一律不碰序号，确保屏幕数字与文件字节一致。

## 已知的静默失效坑（CodeMirror 6）

以下都不抛明显可见 UI 错误，或直接静默画错，改动装饰层前必看：

1. 装饰不许跨行替换：`EditorView.decorations.compute()` 命中跨行替换会抛 `RangeError` 并中断整层装饰更新。跨行替换（块公式、属性区、段落分隔）必须用 `StateField` + `provide: (f) => EditorView.decorations.from(f)`。
2. 整块替换不要叠同起点的空替换：Mermaid 已替换整个围栏时，不要再对开头 `CodeMark` 加同起点空替换，否则退出编辑的增量更新可能只剩空 `span`。回归：`npm run verify:features -- --mermaid-only`。
3. 不许在插件 `update()` 里派发事务：CM6 会报错并让该插件永久停更，需推迟到异步（如 `setTimeout`）执行。
4. 语法树按视口惰性解析：`syntaxTree(state)` 只覆盖已解析段，滚动到未解析区会露出原始源码。视口移动时要推进 `forceParsing` 并刷新装饰；单次预算可能不够，需循环补齐到视口末尾（带上限）。回归：`npm run verify:scroll-render`。
5. 视口只建一屏 DOM：屏外行是 `.cm-gap` 占位。导出、放映、富文本复制等消费整篇 DOM 的路径必须先走全量渲染（`ViewState.printing`）；判断是否渲染完成看有没有 `.cm-gap`，不要看 `view.visibleRanges`。
6. CM6 自带复制处理器排在插件之后：它会 `clearData()` 清掉插件里写入的 `text/html`。自定义富文本复制必须挂在祖先元素 `#editor` 的冒泡阶段。
7. 不要直接导入默认 `markdownLanguage`：它自带 Emoji 扩展会把 `00:00:17` 这类时间戳染成字符串色，基准语法在 `state.ts` 自建 CommonMark + GFM（已由 `scripts/check-invariants.mjs` 强制检查）。
8. 点击替换块回源码的判据是空光标而非选区，且每个 widget 的 `eq()` 必须把源码区间算进去：漏算时上方插行会复用旧区间 widget，导致点击光标错位。
