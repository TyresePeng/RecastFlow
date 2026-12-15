import { describe, expect, it } from 'vitest'
import { findInputPlaceholders, hasMalformedInputPlaceholder } from '../src/placeholders.js'

// 占位符文本扫描的规则级单测：名字提取、无关写法的忽略、写坏与名字不合法的识别
describe('findInputPlaceholders', () => {
  it('returns names in order and keeps duplicates', () => {
    expect(findInputPlaceholders('git checkout ${input.branch} && echo ${input.branch} ${input.services}'))
      .toEqual(['branch', 'branch', 'services'])
  })

  it('ignores other dollar-brace syntax and plain text', () => {
    expect(findInputPlaceholders('echo ${HOME} $INPUT input.x')).toEqual([])
  })
})

describe('hasMalformedInputPlaceholder', () => {
  it('flags unclosed, empty and invalid names', () => {
    for (const text of ['${input.branch', '${input.}', '${input.a.b}', '${input.Branch', '${input.Branch}']) {
      expect(hasMalformedInputPlaceholder(text), text).toBe(true)
    }
  })

  it('accepts well-formed placeholders and unrelated text', () => {
    for (const text of ['${input.branch}', 'echo ${HOME}', '']) {
      expect(hasMalformedInputPlaceholder(text), text).toBe(false)
    }
  })
})
