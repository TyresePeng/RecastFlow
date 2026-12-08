<script setup lang="ts">
/**
 * 项目切换器（多项目激活制，Plan 5 Task 2；Plan 6 打开即重拉）：
 *
 * - 发现：挂载时 GET /api/projects；长度 ≤ 1 不渲染——单项目模式零视觉
 *   干扰（server 无多根时只返回主根本身）。列表拉取失败同样静默隐藏：
 *   切换器是增强功能，不能为它给每个页面加一条错误条。
 * - 打开即重拉（Plan 6）：每次打开切换器时
 *   重新 fetch /api/projects——server 该接口已做磁盘重扫，observe 新装的
 *   项目无需刷新页面即可出现在选项里。重拉失败静默保留旧列表（切换
 *   不受影响），与发现失败的降级姿态一致。
 * - 切换：选择变更 → POST activate → 成功 emit('switched', id) → App
 *   epoch++ 驱动 router-view remount（各视图"挂载时锁定 pipeline"的加载
 *   链随之全量重载）。失败显示一行错误并把选择器回退到 server 实际激活根。
 * - 初始选中恒为列表第一项：server 保证主根恒在首位（激活根即主根）。
 *   v1.1 不持久化选择（激活状态本就是 server 全局的），页面刷新回到主根
 *   是已知可接受行为（README 记录）。
 * - valid:false 的根既无 pipelines/ 也无 .caesarflow/ 标记，选项加后缀
 *   标记——切过去看不到任何 pipeline，提前在标签里说明原因。
 */
import { computed, nextTick, onMounted, ref } from 'vue'
import { ApiError, activateProject, listProjects, type ProjectSummary } from '../lib/api'
import AppCombobox from './ui/AppCombobox.vue'

const emit = defineEmits<{ switched: [id: string] }>()

const projects = ref<ProjectSummary[]>([])
const picker = ref<InstanceType<typeof AppCombobox>>()
/** server 当前激活根（UI 回显的事实源；失败回退也回到这里）。 */
const selectedId = ref('')
const error = ref<string | null>(null)
const switching = ref(false)
/** 列表重拉在途标志：连续打开可能触发多次 refresh，各请求独立
 * 返回、完成顺序无保证，乱序响应可能以旧列表覆盖新列表。同一时刻只允许
 * 一个重拉在途，后续触发直接跳过；在途结束后下一次点开仍会正常重拉，
 * observe 新装的项目不会因此漏进列表。 */
const refreshing = ref(false)

/** 错误归一：status 0（网络不可达）→ 固定中文文案，与其余视图的加载错误
 * 条一致；其余 Error（ApiError 是其子类）直接取 message——server/API 层
 * 消息保留原文；非 Error 值（throw 的裸字符串等）兜底固定中文文案，绝不
 * 展示原始载荷。 */
function describeError(e: unknown): string {
  if (e instanceof ApiError && e.status === 0) return '网络错误：无法连接 recastflow server'
  if (e instanceof Error) return e.message
  return '切换项目失败'
}

/**
 * 拉取项目列表并合并进本地状态（挂载发现与"打开即重拉"共用一条路径）：
 * 空列表不覆盖旧状态（server 异常间隙下旧列表仍可用）；已选中项仍在
 * 新列表中时保持不变，消失才回退到第一项（主根）。任何失败静默吞掉：
 * 列表是增强信息，重拉失败不得影响已渲染的选择器与切换动作。
 */
async function refresh(): Promise<void> {
  if (refreshing.value) return
  refreshing.value = true
  try {
    const latest = await listProjects()
    if (latest.length === 0) return
    projects.value = latest
    if (!latest.some((p) => p.id === selectedId.value)) {
      selectedId.value = latest[0]?.id ?? ''
    }
  } catch {
    // 发现/重拉失败 → 静默降级，见文件头约定
  } finally {
    refreshing.value = false
  }
}

onMounted(() => {
  void refresh()
})

const options = computed(() => projects.value.map(p => ({
  value: p.id, label: p.valid ? p.id : `${p.id}（无 pipelines）`,
})))

function onOpen(open: boolean): void {
  if (open) void refresh()
}

async function onChange(next: string): Promise<void> {
  if (switching.value || next === selectedId.value) return
  const previous = selectedId.value
  selectedId.value = next
  error.value = null
  switching.value = true
  try {
    await activateProject(next)
    emit('switched', next)
  } catch (e) {
    selectedId.value = previous
    error.value = describeError(e)
  } finally {
    switching.value = false
    await nextTick()
    if (document.activeElement === document.body) picker.value?.focusTrigger()
  }
}
</script>

<template>
  <AppCombobox
    v-if="projects.length > 1"
    ref="picker"
    data-testid="project-switcher"
    :model-value="selectedId"
    :options="options"
    label="项目"
    :disabled="switching"
    @update:open="onOpen"
    @update:model-value="onChange"
  />
  <p v-if="error !== null" data-testid="project-error" class="error">{{ error }}</p>
</template>

<style scoped>
.error {
  color: var(--cf-danger);
  font-size: 12px;
  margin: 0;
}
</style>
