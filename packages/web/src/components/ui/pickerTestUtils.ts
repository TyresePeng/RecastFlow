import { DOMWrapper, flushPromises } from '@vue/test-utils'

type PickerTrigger = Pick<DOMWrapper<Element>, 'attributes' | 'trigger'>

// jsdom does not implement browser layout or scrolling.
HTMLElement.prototype.scrollIntoView ??= () => {}

export async function openPicker(trigger: PickerTrigger): Promise<void> {
  if (trigger.attributes('aria-expanded') !== 'true') await trigger.trigger('keydown', { key: 'ArrowDown' })
  await flushPromises()
}

export function pickerOptions(trigger: PickerTrigger): HTMLElement[] {
  const id = trigger.attributes('aria-controls')
  if (!id) return []
  const listbox = document.getElementById(id)
  return Array.from(listbox?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])
}

export async function chooseOption(trigger: PickerTrigger, label: string): Promise<void> {
  await openPicker(trigger)
  const option = pickerOptions(trigger).find(item => item.textContent?.trim() === label)
  if (!option) throw new Error(`Option “${label}” is missing from ${trigger.attributes('aria-label')}`)
  await new DOMWrapper(option).trigger('click')
  await flushPromises()
}
