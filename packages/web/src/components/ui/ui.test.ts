/**
 * 基础 UI 组件冒烟测试：StatusBadge 五态映射、EmptyState 插槽、AppButton
 * 变体/禁用、AppTabs 选择、AppModal Esc/遮罩关闭与焦点、AppToast 单例
 * 状态投递。不追求样式断言（jsdom 无布局），只钉行为契约。
 */
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import AppButton from './AppButton.vue'
import AppModal from './AppModal.vue'
import AppTabs from './AppTabs.vue'
import AppToast from './AppToast.vue'
import EmptyState from './EmptyState.vue'
import StatusBadge from './StatusBadge.vue'
import { pushToast, useToast } from '../../composables/useToast'

describe('StatusBadge', () => {
  it('maps the five statuses to default Chinese labels', () => {
    const labels: Record<string, string> = {
      done: '完成',
      failed: '失败',
      running: '运行中',
      blocked: '阻塞',
      unknown: '未知',
    }
    for (const [status, label] of Object.entries(labels)) {
      const wrapper = mount(StatusBadge, { props: { status: status as 'done' } })
      expect(wrapper.text()).toBe(label)
      expect(wrapper.attributes('data-status')).toBe(status)
      wrapper.unmount()
    }
  })

  it('supports a custom label override', () => {
    const wrapper = mount(StatusBadge, { props: { status: 'done', label: 'research' } })
    expect(wrapper.text()).toBe('research')
  })
})

describe('EmptyState', () => {
  it('renders title, hint and action slot', () => {
    const wrapper = mount(EmptyState, {
      props: { title: '暂无流程', hint: '先创建一个流程' },
      slots: { default: () => h('button', { type: 'button' }, '新建') },
    })
    expect(wrapper.text()).toContain('暂无流程')
    expect(wrapper.text()).toContain('先创建一个流程')
    expect(wrapper.find('button').exists()).toBe(true)
  })

  it('omits the hint paragraph when empty', () => {
    const wrapper = mount(EmptyState, { props: { title: '空' } })
    expect(wrapper.findAll('p')).toHaveLength(1)
  })
})

describe('AppButton', () => {
  it('renders variant/size classes and forwards disabled', async () => {
    const wrapper = mount(AppButton, { props: { variant: 'danger', size: 'sm', disabled: true } })
    const button = wrapper.find('button')
    expect(button.classes()).toContain('danger')
    expect(button.classes()).toContain('sm')
    expect(button.attributes('disabled')).toBeDefined()
    await button.trigger('click')
    expect(wrapper.emitted('click')).toBeUndefined()
  })
})

describe('AppTabs', () => {
  const tabs = [
    { id: 'canvas', label: '画布' },
    { id: 'yaml', label: 'YAML' },
  ]

  it('emits update:modelValue on tab click', async () => {
    const wrapper = mount(AppTabs, { props: { tabs, modelValue: 'canvas' } })
    await wrapper.find('[data-testid="tab-yaml"]').trigger('click')
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['yaml'])
  })

  it('marks the active tab via aria-selected', () => {
    const wrapper = mount(AppTabs, { props: { tabs, modelValue: 'yaml' } })
    expect(wrapper.find('[data-testid="tab-yaml"]').attributes('aria-selected')).toBe('true')
    expect(wrapper.find('[data-testid="tab-canvas"]').attributes('aria-selected')).toBe('false')
  })
})

describe('AppModal', () => {
  const Harness = defineComponent({
    props: { open: { type: Boolean, default: false } },
    emits: ['close'],
    setup(props, { emit }) {
      return () =>
        h(AppModal, { open: props.open, title: '确认', onClose: () => emit('close') }, {
          default: () => h('p', '正文'),
          footer: () => h('button', { type: 'button', class: 'ok' }, '确定'),
        })
    },
  })

  it('teleports the dialog with title and footer slot', async () => {
    const wrapper = mount(Harness, { props: { open: true }, attachTo: document.body })
    await flushPromises()
    const overlay = document.querySelector('[data-testid="app-modal-overlay"]')
    expect(overlay).not.toBeNull()
    expect(overlay?.querySelector('.ok')).not.toBeNull()
    wrapper.unmount()
  })

  it('emits close on Escape and hides when closed', async () => {
    const wrapper = mount(Harness, { props: { open: true }, attachTo: document.body })
    await flushPromises()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(wrapper.emitted('close')).toHaveLength(1)
    await wrapper.setProps({ open: false })
    await flushPromises()
    expect(document.querySelector('[data-testid="app-modal-overlay"]')).toBeNull()
    wrapper.unmount()
  })

  it('does not emit close on Escape when dismissible is false', async () => {
    const NonDismissible = defineComponent({
      setup() {
        const open = ref(true)
        return () =>
          h(AppModal, { open: open.value, title: '确认', dismissible: false, onClose: () => { open.value = false } })
      },
    })
    const wrapper = mount(NonDismissible, { attachTo: document.body })
    await flushPromises()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(document.querySelector('[data-testid="app-modal-overlay"]')).not.toBeNull()
    wrapper.unmount()
  })
})

describe('AppToast + useToast', () => {
  beforeEach(() => {
    // 清空模块级单例，避免跨用例串扰
    const { toasts } = useToast()
    toasts.value.splice(0)
  })

  afterEach(() => {
    const { toasts } = useToast()
    toasts.value.splice(0)
  })

  it('renders pushed toasts and removes them on dismiss', async () => {
    const id = pushToast('error', '保存失败')
    const wrapper = mount(AppToast, { attachTo: document.body })
    await flushPromises()
    const nodes = document.querySelectorAll('[data-testid="app-toast"]')
    expect(nodes).toHaveLength(1)
    expect(nodes[0]?.textContent).toContain('保存失败')
    const { dismiss } = useToast()
    dismiss(id)
    await flushPromises()
    expect(document.querySelectorAll('[data-testid="app-toast"]')).toHaveLength(0)
    wrapper.unmount()
  })

  it('caps the toast list at 5 entries', () => {
    for (let i = 0; i < 7; i++) pushToast('info', `msg-${i}`)
    const { toasts } = useToast()
    expect(toasts.value).toHaveLength(5)
    expect(toasts.value[0]?.message).toBe('msg-2')
  })
})
