/**
 * ESLint flat config（eslint ^9）：TS 包 + web（vue 插件）全仓覆盖。
 *
 * - typescript-eslint recommended：无类型感知规则（类型检查交给
 *   tsc/vue-tsc——lint 带类型信息过慢，不值得 CI 代价）。
 * - eslint-plugin-vue flat/essential：vue3 错误预防集；.vue 的 script 块
 *   仍用 TS parser（vue-eslint-parser 外层 + parserOptions.parser 内层）。
 * - vue/multi-word-component-names 关闭：根组件 App 是 Vue 官方惯例命名，
 *   其余视图组件（PipelineList/Canvas/Sessions）本就是多词。
 * - 忽略构建产物与依赖目录：dist（tsc/vite 输出）、node_modules、
 *   coverage、playwright-report（Plan 4 Task 6 的产物目录）。
 */
import pluginVue from 'eslint-plugin-vue'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', 'playwright-report/**'],
  },
  ...tseslint.configs.recommended,
  ...pluginVue.configs['flat/essential'],
  {
    files: ['**/*.vue'],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
        extraFileExtensions: ['.vue'],
        sourceType: 'module',
      },
    },
  },
  {
    rules: {
      'vue/multi-word-component-names': 'off',
      // 下划线前缀 = 刻意不用（如 session.ts 的 _exhaustive never 守卫）；
      // recommended 缺省只豁免 args，不豁免变量——补齐对称豁免。
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
)
