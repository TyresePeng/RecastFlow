<template>
  <section class="cf-page">
    <header class="cf-page-head"><div><h1>网页托管运行已停用</h1><p>已有运行记录仍可在终端查看。项目模式在项目根运行 <code>recastflow runs list</code>；全局模式用 <code>--cwd</code> 指定项目根，并用 <code>--state-dir</code> 指向对应的运行数据目录。<a href="https://github.com/TyresePeng/RecastFlow/blob/main/docs/reference.md#托管运行">查看完整命令</a>。</p></div></header>
    <div class="cf-actions">
      <RouterLink class="cf-button cf-button--primary" to="/sessions">查看会话</RouterLink>
      <RouterLink class="cf-button" :to="{ path: '/pipelines', query: $route.query }">打开流水线</RouterLink>
    </div>
  </section>
</template>
