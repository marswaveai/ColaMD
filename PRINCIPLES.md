# ColaMD Principles

产品与工程判断标准，对所有维护者、贡献者与 Agent 生效。与原则冲突的方案会被拒绝，理由记入 [docs/feature-requests.md](docs/feature-requests.md)。

相关文档：[AGENTS.md](AGENTS.md) · [design.md](design.md) · [docs/feature-requests.md](docs/feature-requests.md)

## 1. 稳定性优先

- 修复优先于新功能，数据丢失类问题（撤销串文档、自动保存盖掉外部改动）优先级最高。
- 修复版不必等周节奏，可以尽快发；功能按周批次攒着发。

## 2. 用户数据不可丢

- 程序化内容替换（打开、新建、外部热更新、冲突后加载磁盘版本）不得进入撤销栈。
- 自动保存不得覆盖外部写入：检测到外部改动且本地有未保存内容时，先让用户选择。
- 任何会丢弃未保存内容的操作，必须先把待丢弃内容写入 `~/.colamd/recovered` 并告知路径；写入失败就不许丢弃。
- 切换文件必须重置编辑器状态，不残留上一篇的选区、搜索、滚动位置与撤销历史。

## 3. 先测量，再优化

性能问题先量化再动手，没有测量的优化只是猜测。

## 4. 不猜，也不夸大

- 功能描述与实际行为一致，做不到的明说做不到。
- 修复声明必须经过真机验证；改动没进 Release 就不算对用户生效。

## 5. 如非必要，勿增实体

界面只有标题栏、编辑器、文件列表。新增任何控件、依赖或子系统前，先回答：解决了什么明确问题？能否用已有控件完成？是否增加长期视觉噪音？默认答案是否。被拒方案见 [docs/feature-requests.md](docs/feature-requests.md) 的 Declined 区。

## 6. 决策留痕与规范先行

- 接受或拒绝的需求都记入 [docs/feature-requests.md](docs/feature-requests.md) 并写清理由，防止重复讨论。
- 新需求与 [design.md](design.md) 冲突时，先改规范再动代码；规范与实现不一致时以规范为准。
- 改 CI、依赖或打包配置时，结论与动作必须一起落地并在本地验证。

## 7. 机器查不出来的核对清单

静态不变量、四份类型检查、主题色契约与无头回归由 `npm run check:ci` 强制执行。以下几条只能靠真机或人工把关：

### 改动落地前

1. 提交前核对实际改动文件清单，不沿用旧命令里的固定列表；脚本批量重写文件后必须整份 `git diff` 核对，防静默夹带删除。
2. 涉及 UI 或交互的改动必须在真机真窗口里点一遍，深浅主题各过一遍。浏览器复现页验不出 Electron 运行时行为。
3. 排查控件不工作，先确认初始化、元素引用、事件绑定与 `disabled`，再怀疑运行时。
4. 用 `elementsFromPoint` 查层叠关系时，注意 `pointer-events: none` 的元素不参与命中测试，测前需临时改为 `auto`。
5. hover 才出现的控件验三件事：出现条件、从触发点移到控件的路径不闪断、指针在控件上可见可点（子元素需显式 `pointer-events: auto`）。
6. 多标签状态下验证任何写入时，除目标文件外，同时核对其他已打开文件的内容与 `mtime` 未变。
7. 改动导出、编辑器核心、滚动或列表交互后，先 `npm run build` 再跑 `package.json` 对应 `verify:*` 脚本。

### 发版

1. 用 `git log <上一个 tag>..main --oneline` 确认本版攒下的全部提交，不靠记忆。
2. 对齐四处：`package.json` 版本号、`resources/demo/changelog.md`（同时是 CI 自动提取的 Release Notes）、对应演示文件（⌘⇧D）、中英文 README 路线图。
3. 推送 tag 等三平台全绿，核对 Release 资产齐全：macOS 双架构 dmg/zip、Windows exe/免安装 zip（x64 与 arm64）、Linux AppImage/deb、blockmap 与 `latest*.yml`。
4. 核对上传完整性用 `latest*.yml` 里的 size 比对 Release 资产 size；公证看 macOS 日志里的两条 `notarization successful`，不必每次下载整包。
5. 发版后真机安装确认能启动且本版修复可见，补 `docs/social/` 对外文案。
6. 不重打 tag 掩盖问题；取消或重跑的构建收尾时说明原因。
7. 判断命令成败禁止直接走 `cmd | tail`（返回的是 `tail` 的退出码），必须 `set -o pipefail` 或显式检查退出码。

## 8. 对外表述

- 定位讲用户价值（免费、优雅、简单、文件永远是最新的），不以「AI Agent 原生」自我定义；Agent 只作实时同步的举例。
- 文案不用破折号（由 `check:invariants` 在 changelog 与 social 中强制检查）。
- 官网在 `gh-pages` 分支的 `index.html`（手写双语 `data-en` / `data-zh`），首页功能卡片固定 9 张，主题区排在功能卡片之前；完整功能列表只写 README。
- 每个大版本在 `resources/demo/changelog.md` 追加更新，演示目录是「可玩的 changelog」。
