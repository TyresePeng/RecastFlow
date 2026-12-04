/**
 * renderMarkdown 安全子集渲染器测试：结构变换（标题/fence/列表/引用/分
 * 隔线/段落）、行内变换（code 占位保护/粗斜体/http(s) 链接白名单）、以及
 * XSS 面为零（原文 HTML 一律实体化，链接只放行 http/https）。
 */
import { describe, expect, it } from 'vitest'
import { renderMarkdown } from './markdown'

describe('renderMarkdown', () => {
  it('renders headings, paragraphs and hard line breaks', () => {
    const html = renderMarkdown('# Title\n\npara one\nwrapped line\n\n## Sub')
    expect(html).toContain('<h1>Title</h1>')
    expect(html).toContain('<h2>Sub</h2>')
    expect(html).toContain('<p>para one<br>wrapped line</p>')
  })

  it('renders fenced code blocks (escaped inside) and tolerates unclosed fences', () => {
    const html = renderMarkdown('before\n```bash\nrun <cmd> && echo "hi"\n')
    expect(html).toContain('<pre><code>run &lt;cmd&gt; &amp;&amp; echo &quot;hi&quot;')
    expect(html).toContain('</code></pre>')
    expect(html).toContain('<p>before</p>')
  })

  it('renders inline code protected from bold/italic/link transforms', () => {
    const html = renderMarkdown('mix `**not bold**` with **bold** and *em*')
    expect(html).toContain('<code>**not bold**</code>')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('<em>em</em>')
  })

  it('renders lists (ul/ol) with interruption and nesting-free continuity', () => {
    const html = renderMarkdown('- a\n- b\n1. one\n2. two\nplain tail')
    expect(html).toContain('<ul>\n<li>a</li>\n<li>b</li>\n</ul>')
    expect(html).toContain('<ol>\n<li>one</li>\n<li>two</li>\n</ol>')
    expect(html).toContain('<p>plain tail</p>')
  })

  it('renders blockquotes, hr and http(s)-only links', () => {
    const html = renderMarkdown('> quoted\n\n---\n\n[docs](https://example.com) [bad](javascript:alert(1))')
    expect(html).toContain('<blockquote>quoted</blockquote>')
    expect(html).toContain('<hr>')
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">docs</a>')
    // 非.http(s) 协议不产出 <a>
    expect(html).not.toContain('<a href="javascript:')
    expect(html).toContain('[bad](javascript:alert(1))')
  })

  it('never passes raw HTML through (XSS-safe by construction)', () => {
    const html = renderMarkdown('<script>alert(1)</script>\n\n<img src=x onerror=alert(2)>\n\n`<b>in code</b>`')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<b>in code</b>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;b&gt;in code&lt;/b&gt;')
  })
})
