/**
 * 安全子集 markdown 渲染（技能库预览用）：先对原始输入整体 HTML 转义，
 * 再按行结构变换产出标签——产物中唯一的 HTML 由本模块生成，`<script>` /
 * 事件属性等原文永远以实体形式存活（XSS-safe by construction，无需
 * DOMPurify）。刻意不支持原始 HTML 透传。
 *
 * 支持语法（技能文档的实际使用面）：标题 #~######、fenced code（```)、
 * 行内 code / 粗体 / 斜体、http(s) 链接（href 白名单，其余协议按普通文
 * 本渲染）、无序/有序列表、引用、分隔线、段落（单换行 = <br>）。
 * 未闭合的 fenced code 在文末照样落 <pre>，不吞掉后续内容。
 */

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char)
}

/** 行内变换：code span 用占位符保护（内部不做粗斜体/链接替换），链接
 * href 仅放行 http(s)。输入是已转义文本。 */
function renderInline(text: string): string {
  let out = escapeHtml(text)
  const codes: string[] = []
  out = out.replace(/`([^`]+)`/g, (_match, code: string) => {
    codes.push(code)
    return `\u0000${codes.length - 1}\u0000`
  })
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
  )
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
  out = out.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => `<code>${codes[Number(index)] ?? ''}</code>`)
  return out
}

export function renderMarkdown(src: string): string {
  const lines = src.replace(/\r\n/g, '\n').split('\n')
  const html: string[] = []
  let inCode = false
  let codeLines: string[] = []
  let para: string[] = []
  let listTag: 'ul' | 'ol' | null = null

  const flushPara = (): void => {
    if (para.length === 0) return
    html.push(`<p>${para.map(renderInline).join('<br>')}</p>`)
    para = []
  }
  const closeList = (): void => {
    if (listTag === null) return
    html.push(`</${listTag}>`)
    listTag = null
  }

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      flushPara()
      closeList()
      if (inCode) {
        html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
        codeLines = []
        inCode = false
      } else {
        inCode = true
      }
      continue
    }
    if (inCode) {
      codeLines.push(line)
      continue
    }
    const trimmed = line.trim()
    if (trimmed === '') {
      flushPara()
      closeList()
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed)
    if (heading !== null) {
      flushPara()
      closeList()
      const level = heading[1].length
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`)
      continue
    }
    if (/^(---+|\*\*\*+|___+)$/.test(trimmed)) {
      flushPara()
      closeList()
      html.push('<hr>')
      continue
    }
    const quote = /^>\s?(.*)$/.exec(trimmed)
    if (quote !== null) {
      flushPara()
      closeList()
      html.push(`<blockquote>${renderInline(quote[1])}</blockquote>`)
      continue
    }
    const ul = /^[-*]\s+(.*)$/.exec(trimmed)
    if (ul !== null) {
      flushPara()
      if (listTag !== 'ul') {
        closeList()
        html.push('<ul>')
        listTag = 'ul'
      }
      html.push(`<li>${renderInline(ul[1])}</li>`)
      continue
    }
    const ol = /^\d+[.)]\s+(.*)$/.exec(trimmed)
    if (ol !== null) {
      flushPara()
      if (listTag !== 'ol') {
        closeList()
        html.push('<ol>')
        listTag = 'ol'
      }
      html.push(`<li>${renderInline(ol[1])}</li>`)
      continue
    }
    closeList()
    para.push(line)
  }
  flushPara()
  closeList()
  if (inCode) html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
  return html.join('\n')
}
