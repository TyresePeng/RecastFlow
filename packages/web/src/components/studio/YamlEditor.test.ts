import { mount, type VueWrapper } from '@vue/test-utils'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { EditorView } from 'codemirror'
import YamlEditor from './YamlEditor.vue'

beforeAll(() => {
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
  Range.prototype.getClientRects = () => ({
    length: 0,
    item: () => null,
    [Symbol.iterator]: [][Symbol.iterator],
  }) as DOMRectList
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

function viewOf(wrapper: VueWrapper): EditorView {
  const element = wrapper.find('.cm-editor').element as HTMLElement
  const view = EditorView.findFromDOM(element)
  if (view === undefined || view === null) throw new Error('CodeMirror view not found')
  return view
}

describe('YamlEditor', () => {
  it('渲染 YAML 高亮与行号，本地输入发出变化且不重置选区', async () => {
    const wrapper = mount(YamlEditor, {
      props: { value: 'name: demo\ntargets: []\n', error: null, errorLocation: null },
    })
    const view = viewOf(wrapper)
    expect(wrapper.find('.cm-gutters').exists()).toBe(true)
    expect(wrapper.find('.cm-line').html()).toContain('<span')
    expect(view.state.doc.toString()).toBe('name: demo\ntargets: []\n')

    view.dispatch({ selection: { anchor: 4 } })
    view.dispatch({ changes: { from: 4, insert: 'X' }, selection: { anchor: 5 } })
    await wrapper.vm.$nextTick()
    const changed = view.state.doc.toString()
    expect(changed).toBe('nameX: demo\ntargets: []\n')
    expect(wrapper.emitted('change')?.at(-1)).toEqual([changed])
    expect(view.state.selection.main.anchor).toBe(5)

    // 父组件回传同一个草稿值时不得重建文档或移动光标。
    await wrapper.setProps({ value: changed })
    expect(view.state.doc.toString()).toBe(changed)
    expect(view.state.selection.main.anchor).toBe(5)
    expect(wrapper.emitted('change')).toHaveLength(1)

    await wrapper.setProps({ value: 'name: other\n' })
    expect(view.state.doc.toString()).toBe('name: other\n')
    expect(view.state.selection.main.anchor).toBe(5)
    expect(wrapper.emitted('change')).toHaveLength(1)
    wrapper.unmount()
  })

  it('打开搜索面板，显示诊断并定位到错误行列', async () => {
    const wrapper = mount(YamlEditor, {
      props: {
        value: 'name: demo\ntargets: []\n',
        error: 'invalid targets',
        errorLocation: { line: 2, column: 3 },
      },
    })
    const view = viewOf(wrapper)
    await wrapper.find('[data-testid="yaml-search"]').trigger('click')
    expect(wrapper.find('.cm-search').exists()).toBe(true)

    await wrapper.find('[data-testid="yaml-error-location"]').trigger('click')
    const line = view.state.doc.line(2)
    expect(view.state.selection.main.anchor).toBe(line.from + 2)
    expect(view.state.doc.lineAt(view.state.selection.main.anchor).number).toBe(2)
    wrapper.unmount()
  })
})
