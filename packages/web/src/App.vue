<script setup lang="ts">
/**
 * App 壳（工作台版）：左侧主导航（logo + 页面链接 + 主题切换 + 连接状态
 * 与项目切换器沉底）+ 右侧内容区。
 *
 * - 连接状态：getHealth 轮询（15s）→ online/offline 指示灯，与各视图
 *   SSE 徽标互补（server 未起时全局可见）。
 * - 窄屏折叠：≤880px 侧栏收窄为图标栏（标签隐藏），hover/焦点恢复标题
 *   提示；导航链接原生可聚焦，:focus-visible 全链路可见。
 * - router-view :key 双分量机制（强制 remount = 干净加载链开场）：
 *   route.fullPath：/pipelines/:name 这类"同组件不同参数"的导航默认
 *   复用组件实例（只走 beforeRouteUpdate），而 Canvas/Sessions 的图状态、
 *   校验防抖与 composable 均按"挂载时锁定 pipeline"编写——参数切换时残留
 *   旧 pipeline 数据会反向覆盖新 pipeline（cross-pipeline stale-graph
 *   overwrite 类）。fullPath 进 key 强制 remount。
 *   projectEpoch：项目切换计数器。切换器 activate 成功后 emit switched
 *   → epoch++ → key 变化 → 当前视图整棵 remount → 所有"挂载时锁定"的
 *   加载链自然全量重载。切换器自身在 router-view 之外，不随 epoch remount。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import ProjectSwitcher from './components/ProjectSwitcher.vue'
import AppToast from './components/ui/AppToast.vue'
import { getHealth, setPipelineProjectContext } from './lib/api'
import { setTheme, themeChoice, type ThemeChoice } from './composables/useTheme'

const route = useRoute()
const router = useRouter()
/** 项目切换次数：每次 activate 成功 +1，与 fullPath 一起拼进 router-view 的 key。 */
const projectEpoch = ref(0)

async function onProjectSwitched(id: string): Promise<void> {
  setPipelineProjectContext(id)
  if (route.name === 'session-detail' || (route.name === 'sessions' && route.query.project)) {
    const query = { ...route.query }
    delete query.project
    delete query.projectId
    await router.replace({ name: 'sessions', query })
  }
  projectEpoch.value++
}

// —— 连接状态探针：15s 轮询 /api/health；失败即离线（下轮自动恢复） ——
type HealthState = 'checking' | 'online' | 'offline'
const health = ref<HealthState>('checking')
const globalScope = ref(false)
const viewKey = computed(() => `${route.path.startsWith('/sessions') ? '/sessions' : ['/pipelines', '/skills', '/usage'].includes(route.path) ? route.path : route.fullPath}|${projectEpoch.value}`)
const activePage = computed(() => `/${route.path.split('/')[1] ?? ''}`)
function navLocation(path: string) {
  const id = activePage.value === '/sessions' ? route.query.project : route.query.projectId
  if (typeof id !== 'string' || !id) return path
  if (path === '/sessions') return { path, query: { project: id } }
  if (path === '/usage' || path === '/pipelines') return { path, query: { projectId: id } }
  return path
}

let healthTimer: ReturnType<typeof setInterval> | null = null

async function probe(): Promise<void> {
  try {
    globalScope.value = (await getHealth())?.scope === 'global'
    health.value = 'online'
  } catch {
    health.value = 'offline'
  }
}

onMounted(() => {
  void probe()
  healthTimer = setInterval(() => void probe(), 15_000)
})
onBeforeUnmount(() => {
  if (healthTimer !== null) clearInterval(healthTimer)
})

// —— 主题三态循环切换：system → light → dark → system ——
const theme = themeChoice()
const THEME_ORDER: ThemeChoice[] = ['system', 'light', 'dark']
const THEME_META: Record<ThemeChoice, { label: string; icon: string; title: string }> = {
  system: { label: '跟随系统', icon: '◐', title: '主题：跟随系统（点击切换为浅色）' },
  light: { label: '浅色', icon: '☀', title: '主题：浅色（点击切换为深色）' },
  dark: { label: '深色', icon: '☾', title: '主题：深色（点击切换为跟随系统）' },
}
const themeMeta = computed(() => THEME_META[theme.value])

function cycleTheme(): void {
  const next = THEME_ORDER[(THEME_ORDER.indexOf(theme.value) + 1) % THEME_ORDER.length]
  setTheme(next)
}

const NAV = [
  { to: '/sessions', label: '会话', icon: 'M3 12h4l3-7 4 14 3-7h4' },
  { to: '/skills', label: '技能', icon: 'M5 5h14v14H5z M9 5v14 M12 9h4 M12 13h4' },
  { to: '/usage', label: '用量', icon: 'M4 19h16 M7 16v-5 M12 16V5 M17 16V8' },
  { to: '/pipelines', label: '流水线', icon: 'M5 6h5v5H5z M14 14h5v5h-5z M10 8.5h6.5V14 M7.5 11v5.5H14', secondary: true },
  { to: '/overview', label: '概览', icon: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z', secondary: true },
] as const
</script>

<template>
  <div class="app-shell">
    <a class="cf-skip" href="#workspace-content">跳到主内容</a>
    <aside class="sidebar" data-testid="app-sidebar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">rf</span>
        <span data-testid="nav-logo" class="logo">RecastFlow</span>
      </div>
      <nav class="nav" aria-label="主导航">
        <RouterLink
          v-for="item in NAV"
          :key="item.to"
          :to="navLocation(item.to)"
          class="nav-item"
          :class="{ 'is-active': activePage === item.to, 'nav-secondary': 'secondary' in item }"
          :aria-current="activePage === item.to ? 'location' : undefined"
          :title="item.label"
          :aria-label="item.label"
        >
          <svg class="nav-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path :d="item.icon" /></svg>
          <span class="nav-label">{{ item.label }}</span>
        </RouterLink>
      </nav>
      <div class="sidebar-foot" aria-hidden="true">本地开发工作台</div>
    </aside>
    <div class="workspace">
      <header class="workspace-bar">
        <span class="workspace-label">{{ globalScope ? '本地工作台' : '项目工作区' }}</span>
        <ProjectSwitcher v-if="!globalScope" @switched="onProjectSwitched" />
        <div class="workspace-spacer"></div>
        <button
          type="button"
          class="theme-toggle"
          data-testid="theme-toggle"
          :title="themeMeta.title"
          :aria-label="themeMeta.title"
          @click="cycleTheme"
        >
          <span aria-hidden="true">{{ themeMeta.icon }}</span>
          <span class="nav-label">{{ themeMeta.label }}</span>
        </button>
        <div class="status-row" data-testid="connection-status" :data-state="health">
          <span class="dot" aria-hidden="true"></span>
          <span class="nav-label status-text">
            {{ health === 'online' ? '已连接' : health === 'offline' ? '未连接' : '连接中…' }}
          </span>
        </div>
      </header>
      <main id="workspace-content" class="app-main" tabindex="-1"><router-view :key="viewKey" /></main>
    </div>
  </div>
  <AppToast />
</template>

<style scoped>
.app-shell {
  height: 100vh;
  height: 100dvh;
  display: flex;
}
.sidebar {
  width: var(--cf-sidebar-w);
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-3);
  border-right: 1px solid var(--cf-border);
  background: var(--cf-shell);
  box-sizing: border-box;
}
.brand {
  padding-inline: 16px;
  height: var(--cf-bar-height);
  flex: none;
  box-sizing: border-box;
  border-bottom: 1px solid var(--cf-border);
  display: flex;
  align-items: center;
  gap: 10px;
}
.brand-mark { display: grid; place-items: center; flex: none; width: 30px; height: 30px; border: 1px solid var(--cf-accent); border-radius: 8px; background: var(--cf-accent-bg); color: var(--cf-accent); font: 700 14px var(--cf-font-mono); }
.logo {
  font-weight: 700;
  font-size: 16px;
  color: var(--cf-text);
}
.nav {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-inline: 8px;
}
.nav-item {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
  height: 38px;
  padding: 0 var(--cf-space-2);
  border-radius: var(--cf-radius-sm);
  font-size: var(--cf-font-size-md);
  text-decoration: none;
  color: var(--cf-text-secondary);
  white-space: nowrap;
}
.nav-item:hover {
  background: var(--cf-surface);
  color: var(--cf-text);
}
.nav-secondary { color: var(--cf-text-tertiary); }
.nav-secondary:not(.nav-secondary + .nav-secondary) { margin-top: var(--cf-space-3); }
/* "/" 是一切路径的前缀：概览链接用 exact-active，其余链接 inclusive active
 * （/pipelines 与 /pipelines/:name 同亮，/sessions 同理覆盖深链） */
.nav-item.is-active {
  background: var(--cf-accent-bg);
  box-shadow: inset 2px 0 var(--cf-accent);
  color: var(--cf-accent);
  font-weight: 600;
}
.nav-item:focus-visible,
.theme-toggle:focus-visible {
  outline: 2px solid var(--cf-accent);
  outline-offset: -2px;
}
.nav-icon {
  width: 20px;
  text-align: center;
  flex-shrink: 0;
}
.sidebar-foot {
  margin-top: auto;
  padding: 8px;
  font-size: 12px;
  color: var(--cf-text-tertiary);
}
.workspace { min-width: 0; flex: 1; display: flex; flex-direction: column; }
.workspace-bar { min-height: var(--cf-bar-height); padding: 8px var(--cf-gutter); display: flex; align-items: center; flex-wrap: wrap; gap: 8px; background: var(--cf-shell); border-bottom: 1px solid var(--cf-border); box-sizing: border-box; }
.workspace-label { font-size: 13px; font-weight: 650; color: var(--cf-text-secondary); }
.workspace-spacer { flex: 1; }
.workspace .app-main { flex: 1; min-height: 0; overflow: auto; }
@media (max-width: 880px) { .sidebar-foot { display: none; } }
.theme-toggle {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
  height: var(--cf-control-h);
  padding: 0 var(--cf-space-2);
  border: none;
  border-radius: var(--cf-radius-sm);
  background: transparent;
  color: var(--cf-text-secondary);
  font-size: var(--cf-font-size-md);
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.theme-toggle:hover {
  background: var(--cf-surface);
  color: var(--cf-text);
}
.status-row {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
  padding: 0 var(--cf-space-2);
  font-size: var(--cf-font-size-sm);
  color: var(--cf-text-secondary);
  white-space: nowrap;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--cf-neutral-soft);
  flex-shrink: 0;
}
.status-row[data-state='online'] .dot {
  background: var(--cf-success);
}
.status-row[data-state='offline'] .dot {
  background: var(--cf-failed);
}
/* —— 窄屏折叠：≤880px 侧栏收窄为图标栏（标签隐藏，title 提示兜底） —— */
@media (max-width: 880px) {
  .sidebar {
    width: 52px;
  }
  .nav { padding-inline: 5px; }
  .nav-label {
    display: none;
  }
  .brand .logo { display: none; }
  .workspace-bar .status-text { display: inline; }
  .brand {
    padding: 0;
    justify-content: center;
  }
  .nav-item,
  .theme-toggle,
  .status-row {
    justify-content: center;
    padding: 0;
  }
}
</style>
