<script setup lang="ts">
import AppModal from './ui/AppModal.vue'

defineProps<{ open: boolean }>()
const emit = defineEmits<{ close: []; refresh: [] }>()
</script>

<template>
  <AppModal :open="open" title="从会话生成 Skill" description="把一次验证有效的做法整理成可复用的技能。" @close="emit('close')">
    <ol class="context-steps">
      <li>
        <strong>在项目里安装命令</strong>
        <p>如果尚未安装，在项目根目录的终端运行：</p>
        <p><code class="context-command">recastflow context-to-skill install</code></p>
        <p>安装 Claude Code 的项目命令和 OpenCode 的项目技能。</p>
      </li>
      <li>
        <strong>回到原来的对话</strong>
        <p>Claude Code：运行 <code>/context-to-skill</code>，可在后面加主题。</p>
        <p>OpenCode：发一条普通消息，例如「用 <code>@context-to-skill</code> 整理刚才的发布流程」。</p>
        <p>如果宿主还没加载新配置，重新打开 CLI 并恢复原会话。</p>
      </li>
      <li>
        <strong>确认草稿，再查看成果</strong>
        <p>确认后，CLI 会把草稿保存到项目的 <code>skills/&lt;名称&gt;/SKILL.md</code>。在工作台已识别的项目里保存后，回来刷新技能列表，按名称找到它并点「查看」。</p>
      </li>
      <li>
        <strong>部署后在新会话复用</strong>
        <p>在技能所在行点「部署」，选择要用的 CLI 并确认。新开对应的 CLI 会话：Claude Code 输入 <code>/&lt;名称&gt;</code>；OpenCode 在普通消息中提及 <code>@&lt;名称&gt;</code>。</p>
      </li>
    </ol>
    <template #footer>
      <button type="button" class="cf-button" @click="emit('close')">关闭指南</button>
      <button type="button" class="cf-button cf-button--primary" @click="emit('refresh')">刷新技能列表</button>
    </template>
  </AppModal>
</template>

<style scoped>
.context-steps { display: grid; gap: 14px; margin: 0; padding-inline-start: 22px; }
.context-steps p { margin: 4px 0 0; color: var(--cf-text-secondary); overflow-wrap: anywhere; }
.context-command { display: inline-block; max-width: 100%; box-sizing: border-box; padding: 5px 8px; border-radius: var(--cf-radius-sm); background: var(--cf-surface-muted); color: var(--cf-text); }
</style>
