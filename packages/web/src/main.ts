import { createApp } from 'vue'
import App from './App.vue'
import { router } from './router'
import { initTheme } from './composables/useTheme'
// 设计 token 必须最先于任何组件样式注入（scoped 样式引用 --cf-* 变量，
// CSS 变量在 :root 上运行时解析，顺序无硬依赖——但 body 基线样式放这里
// 保证挂载前生效，避免首帧闪 UA 默认背景）
import './styles/tokens.css'

// 主题解析先于 mount：首帧即正确明暗，避免挂载后闪切
initTheme()

createApp(App).use(router).mount('#app')
