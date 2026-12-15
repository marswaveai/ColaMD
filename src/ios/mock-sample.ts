// Only for the page without a host (browser / headless self-test). The app's real
// first-run sample is written to Documents/ by the Swift side.
export const MOCK_SAMPLE = `# 欢迎使用 ColaMD

> 这是 iOS 版的编辑画布自测样张：直接改字试试。

## 一段正文

这里有**加粗**、*斜体*、\`行内代码\`，还有一个[链接](https://colamd.com/)。

## 任务

- [x] 已经写完的事
- [ ] 还没写完的事

## 代码

\`\`\`js
const editor = createEditor('editor')
\`\`\`

## 表格

| 主题 | 底色 |
| --- | --- |
| 雅致 | 暖灰 |
| 德古拉 | 深紫 |

## 公式

$$
E = mc^2
$$
`
