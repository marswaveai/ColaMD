// 正文右键菜单的描述格式：渲染进程按光标所在的块决定有哪些项，主进程按这份描述弹出系统原生菜单。
//
// 菜单内容只定义一份，Mac 和 Windows 都用原生菜单显示，外观跟随系统（design.md「右键菜单」）。
// 文案放在这里，中英文同步；菜单项不带图标。

export interface EditorMenuItem {
  /** 分隔线 */
  separator?: true
  /** 点了之后送回渲染进程的命令 */
  id?: string
  /** 文案键，见 EDITOR_MENU_LABELS */
  label?: EditorMenuLabel
  /** 带数字的文案，例如「删除 2 行」 */
  count?: number
  enabled?: boolean
  checked?: boolean
  submenu?: EditorMenuItem[]
}

type Text = { zh: string; en: string; zhCount?: (count: number) => string }

export const EDITOR_MENU_LABELS = {
  cut: { zh: '剪切', en: 'Cut' },
  copy: { zh: '复制', en: 'Copy' },
  paste: { zh: '粘贴', en: 'Paste' },
  pasteAsPlainText: { zh: '粘贴为纯文本', en: 'Paste as Plain Text' },

  bold: { zh: '加粗', en: 'Bold' },
  italic: { zh: '斜体', en: 'Italic' },
  strikethrough: { zh: '删除线', en: 'Strikethrough' },
  inlineCode: { zh: '行内代码', en: 'Inline Code' },
  link: { zh: '链接', en: 'Link' },

  convert: { zh: '转换为', en: 'Turn Into' },
  paragraph: { zh: '正文', en: 'Text' },
  h1: { zh: '标题 1', en: 'Heading 1' },
  h2: { zh: '标题 2', en: 'Heading 2' },
  h3: { zh: '标题 3', en: 'Heading 3' },
  h4: { zh: '标题 4', en: 'Heading 4' },
  h5: { zh: '标题 5', en: 'Heading 5' },
  h6: { zh: '标题 6', en: 'Heading 6' },
  quote: { zh: '引用', en: 'Quote' },
  bulletList: { zh: '无序列表', en: 'Bulleted List' },
  orderedList: { zh: '有序列表', en: 'Numbered List' },
  taskList: { zh: '任务列表', en: 'Task List' },
  codeBlock: { zh: '代码块', en: 'Code Block' },

  insert: { zh: '插入', en: 'Insert' },
  table: { zh: '表格', en: 'Table' },
  mathBlock: { zh: '公式块', en: 'Math Block' },
  mermaid: { zh: '图表（Mermaid）', en: 'Diagram (Mermaid)' },
  hr: { zh: '分隔线', en: 'Divider' },
  footnote: { zh: '脚注', en: 'Footnote' },
  image: { zh: '图片…', en: 'Image…' },

  rowAbove: { zh: '在上方插入行', en: 'Insert Row Above' },
  rowBelow: { zh: '在下方插入行', en: 'Insert Row Below' },
  columnLeft: { zh: '在左侧插入列', en: 'Insert Column Left' },
  columnRight: { zh: '在右侧插入列', en: 'Insert Column Right' },
  align: { zh: '对齐', en: 'Align' },
  alignLeft: { zh: '左对齐', en: 'Left' },
  alignCenter: { zh: '居中', en: 'Center' },
  alignRight: { zh: '右对齐', en: 'Right' },
  move: { zh: '移动', en: 'Move' },
  moveRowUp: { zh: '上移行', en: 'Move Row Up' },
  moveRowDown: { zh: '下移行', en: 'Move Row Down' },
  moveColumnLeft: { zh: '左移列', en: 'Move Column Left' },
  moveColumnRight: { zh: '右移列', en: 'Move Column Right' },
  copyTable: { zh: '复制表格', en: 'Copy Table' },
  formatSource: { zh: '格式化表格源码', en: 'Format Table Source' },
  deleteRows: { zh: '删除行', en: 'Delete Row', zhCount: n => `删除 ${n} 行` },
  deleteColumns: { zh: '删除列', en: 'Delete Column', zhCount: n => `删除 ${n} 列` },
  deleteTable: { zh: '删除表格', en: 'Delete Table' },

  openLink: { zh: '打开链接', en: 'Open Link' },
  copyLinkAddress: { zh: '复制链接地址', en: 'Copy Link Address' },
  editLink: { zh: '编辑链接', en: 'Edit Link' },
  unlink: { zh: '取消链接', en: 'Remove Link' },

  // 文案由主进程换成和文件列表一致的「在 Finder / 资源管理器中显示」（revealLabel）
  revealImage: { zh: '在 Finder 中显示', en: 'Reveal in Finder' },
  copyImage: { zh: '复制图片', en: 'Copy Image' },
  copyImageAddress: { zh: '复制图片地址', en: 'Copy Image Address' },

  copyCode: { zh: '复制代码', en: 'Copy Code' },
  autoIndent: { zh: '自动缩进', en: 'Auto Indent' },
  copyLatex: { zh: '复制 LaTeX', en: 'Copy LaTeX' },
  copyDiagramSource: { zh: '复制图表源码', en: 'Copy Diagram Source' },
} satisfies Record<string, Text>

export type EditorMenuLabel = keyof typeof EDITOR_MENU_LABELS

const ENGLISH_COUNT: Partial<Record<EditorMenuLabel, (n: number) => string>> = {
  deleteRows: n => `Delete ${n} Rows`,
  deleteColumns: n => `Delete ${n} Columns`,
}

export function editorMenuLabel(key: EditorMenuLabel, zh: boolean, count?: number): string {
  const text: Text = EDITOR_MENU_LABELS[key]
  if (count !== undefined && count > 1) {
    if (zh && text.zhCount) return text.zhCount(count)
    const english = ENGLISH_COUNT[key]
    if (!zh && english) return english(count)
  }
  return zh ? text.zh : text.en
}

/**
 * 菜单项右侧显示的快捷键，按文案键查。只显示、不注册：快捷键由编辑器和菜单栏自己处理。
 * 放在这里而不是让渲染进程传，主进程就不必相信页面送来的快捷键字符串。
 */
export const EDITOR_MENU_ACCELERATORS: Partial<Record<EditorMenuLabel, string>> = {
  cut: 'CmdOrCtrl+X', copy: 'CmdOrCtrl+C', paste: 'CmdOrCtrl+V', pasteAsPlainText: 'Shift+CmdOrCtrl+V',
  bold: 'CmdOrCtrl+B', italic: 'CmdOrCtrl+I', strikethrough: 'CmdOrCtrl+Shift+X', inlineCode: 'CmdOrCtrl+E', link: 'CmdOrCtrl+K',
  h1: 'CmdOrCtrl+1', h2: 'CmdOrCtrl+2', h3: 'CmdOrCtrl+3', h4: 'CmdOrCtrl+4', h5: 'CmdOrCtrl+5', h6: 'CmdOrCtrl+6',
  bulletList: 'CmdOrCtrl+Shift+8', orderedList: 'CmdOrCtrl+Shift+7',
  rowAbove: 'CmdOrCtrl+Shift+Enter', rowBelow: 'CmdOrCtrl+Enter', moveRowUp: 'Alt+Up', moveRowDown: 'Alt+Down',
}

/**
 * 菜单能送回的全部命令，按分组列全。主进程按这份清单收，不在清单里的 ID 一律不认；
 * 渲染进程执行时也查同一份。
 */
export const EDITOR_COMMANDS = {
  edit: ['cut', 'copy', 'paste', 'pasteAsPlainText'],
  convert: ['paragraph', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'quote', 'bulletList', 'orderedList', 'taskList', 'codeBlock'],
  insert: ['table', 'codeBlock', 'mathBlock', 'mermaid', 'hr', 'footnote', 'image'],
  format: ['bold', 'italic', 'strikethrough', 'inlineCode', 'link'],
  table: [
    'rowAbove', 'rowBelow', 'columnLeft', 'columnRight', 'alignLeft', 'alignCenter', 'alignRight',
    'moveRowUp', 'moveRowDown', 'moveColumnLeft', 'moveColumnRight', 'deleteRows', 'deleteColumns', 'deleteTable', 'formatSource', 'copy',
  ],
  link: ['open', 'copy', 'edit', 'unlink'],
  image: ['reveal', 'copy', 'copyAddress'],
  block: ['copy', 'indent'],
} as const

export type EditorCommandGroup = keyof typeof EDITOR_COMMANDS

export function isEditorCommandId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const [group, name, extra] = value.split(':')
  if (extra !== undefined || !Object.prototype.hasOwnProperty.call(EDITOR_COMMANDS, group)) return false
  return (EDITOR_COMMANDS[group as EditorCommandGroup] as readonly string[]).includes(name)
}

/**
 * 右键落在图片上时，菜单带上这张图。图片项要碰文件系统和剪贴板，由主进程按这里记下的图执行；
 * 执行前渲染进程先确认这次菜单还有效（文档、选区、编辑面都没变）。源码模式没有画出来的图，point 为空。
 */
export interface EditorMenuImage { src: string; point?: { x: number; y: number } }

/** 主进程收到的是渲染进程的数据，按白名单收下，不信任其余字段。 */
export function isEditorMenuLabel(value: unknown): value is EditorMenuLabel {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(EDITOR_MENU_LABELS, value)
}
