/**
 * SPA 路由表（工作台版）：概览 → 列表 → 编排器 → 运行 → 技能库。
 * 组件懒加载——画布页依赖 Vue Flow 体积较大，首屏（概览）不应为其付费。
 * history 模式依赖 server 的 SPA fallback（非 /api GET 回退 index.html）。
 *
 * - `/sessions/:id` 会话详情深链：与列表同为 Sessions.vue，路由参数驱动
 *   选中会话——列表页点行 push 详情路由，详情可被直接粘贴/收藏。
 * - `/` 从旧"流水线列表"升为概览（工作台入口），列表迁至 /pipelines。
 */
import { createRouter, createWebHistory } from 'vue-router'

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: '/',
      redirect: to => ({ path: '/sessions', query: to.query }),
    },
    {
      path: '/overview',
      name: 'overview',
      component: () => import('../views/Overview.vue'),
    },
    {
      path: '/pipelines',
      name: 'pipeline-list',
      component: () => import('../views/PipelineCatalog.vue'),
    },
    {
      path: '/pipelines/library/templates',
      name: 'pipeline-templates',
      component: () => import('../views/PipelineTemplates.vue'),
    },
    {
      path: '/pipelines/library/templates/:template',
      name: 'pipeline-template',
      component: () => import('../views/PipelineTemplates.vue'),
    },
    {
      path: '/pipelines/:name',
      name: 'canvas',
      component: () => import('../views/PipelineCatalog.vue'),
    },
    {
      path: '/sessions',
      name: 'sessions',
      component: () => import('../views/Sessions.vue'),
    },
    {
      path: '/sessions/:id',
      name: 'session-detail',
      component: () => import('../views/Sessions.vue'),
    },
    {
      path: '/usage',
      name: 'usage',
      component: () => import('../views/Usage.vue'),
    },
    {
      path: '/runs/:rest(.*)*',
      component: () => import('../views/RetiredRuns.vue'),
    },
    {
      path: '/skills',
      name: 'skills',
      component: () => import('../views/Skills.vue'),
    },
  ],
})

router.beforeEach(to => {
  if (to.name !== 'sessions' || to.query.tab !== 'tokens') return true
  const { tab: _tab, project, ...query } = to.query
  return { path: '/usage', query: { ...query, projectId: query.projectId ?? project }, replace: true }
})
