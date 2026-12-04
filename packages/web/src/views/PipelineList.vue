<script setup lang="ts">
/**
 * Pipeline 列表屏（/pipelines）：pipelines/*.cf.yaml 的列表 + 全套管理。
 *
 * - 加载：onMounted 拉模板目录（失败降级为仅 Blank 选项）+ 列表；骨架屏
 *   过渡；ApiError → 错误条（status 0 = 网络不可达，其余展示状态与消息）。
 * - 新建：name 输入 + 模板下拉（空白 / 内置 pipeline 模板）→ POST → 刷新；
 *   409 → 行内 '名称已存在'，其余状态透出服务端 message。
 * - 搜索/过滤/排序/视图：关键字（名称/描述/文件名）、target、有效性、
 *   名称/节点数排序、列表/表格切换和分页均在客户端进行。
 * - YAML 导入：文件选择 → 客户端改写 DSL name（文件名主干 slug 化，保证
 *   body.name 与 yaml.name 一致）→ POST → 刷新；语法错误/409 行内提示。
 * - YAML 导出：读源 yaml → Blob 下载 <file>.cf.yaml。
 * - 复制：弹窗预填去重名称 → 改写 YAML name → 创建并打开副本。
 * - 删除：弹窗确认 → DELETE → 刷新；404 视为已被他端删除。
 * - 卡片点击 → 编排器路由 /pipelines/:name；卡片内操作 @click.stop 不冒泡。
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { ID_PATTERN } from '@tyrese_guo_peng/recastflow-core'
import { useRoute, useRouter } from 'vue-router'
import { parse, stringify } from 'yaml'
import {
  ApiError,
  createPipeline,
  deletePipeline,
  getPipeline,
  getTemplates,
  listPipelines,
  type PipelineSummary,
  type Templates,
} from '../lib/api'
import { slugifyNewId } from '../lib/graph'
import { useToast } from '../composables/useToast'
import AppModal from '../components/ui/AppModal.vue'
import AppButton from '../components/ui/AppButton.vue'
import PipelineActions from '../components/PipelineActions.vue'

const router = useRouter()
const route = useRoute()
const { toast } = useToast()

// —— 列表加载 ——
const items = ref<PipelineSummary[]>([])
const loading = ref(true)
const loadError = ref<string | null>(null)

/** 重新拉取列表：ApiError 归一进 loadError（status 0 = 网络不可达）。 */
async function refresh(): Promise<void> {
  loadError.value = null
  try {
    items.value = await listPipelines()
  } catch (e) {
    // 全局观察模式还没有任何项目（尚未用 CLI 产生首个会话）时，项目级
    // 列表端点 404 'project not found' 是"尚未开始"而非故障——归一为空
    // 列表走空态引导，不弹错误条
    if (e instanceof ApiError && e.status === 404 && e.message === 'project not found') {
      items.value = []
      return
    }
    loadError.value = e instanceof ApiError
      ? e.status === 0
        ? '网络错误：无法连接 recastflow server'
        : `加载 pipelines 失败 (${e.status})：${e.message}`
      : e instanceof Error
        ? e.message
        : '未知错误'
  }
}

// —— 搜索 / 过滤 / 排序 / 视图切换（纯客户端内存态） ——
const filterKeyword = ref<string>('')
const filterTarget = ref<string>('')
const filterValid = ref<'' | 'valid' | 'invalid'>('')
const sortBy = ref<'file' | 'name' | 'nodes'>('file')
const sortDesc = ref<boolean>(false)
const viewMode = ref<'list' | 'table'>('list')

/** target 下拉选项：全部列表 targets 并集（保持首现序）。 */
const targetOptions = computed<string[]>(() => [
  ...new Set(items.value.flatMap(item => item.targets ?? [])),
])

/**
 * 可见列表：关键字（name/description/文件主干子串，大小写不敏感）→ target
 * → 有效性 → 排序。invalid 条目没有 nodes/targets，排序键取 0 沉底。
 */
const visibleItems = computed<PipelineSummary[]>(() => {
  const keyword = filterKeyword.value.trim().toLowerCase()
  const filtered = items.value.filter(item => {
    if (
      keyword !== '' &&
      !item.name.toLowerCase().includes(keyword) &&
      !(item.description ?? '').toLowerCase().includes(keyword) &&
      !fileKey(item).toLowerCase().includes(keyword)
    ) return false
    if (filterTarget.value !== '' && !(item.targets ?? []).some(t => t === filterTarget.value)) return false
    if (filterValid.value === 'valid' && !item.valid) return false
    if (filterValid.value === 'invalid' && item.valid) return false
    return true
  })
  const factor = sortDesc.value ? -1 : 1
  return [...filtered].sort((a, b) => {
    if (sortBy.value === 'nodes') return factor * ((a.nodes ?? 0) - (b.nodes ?? 0))
    if (sortBy.value === 'name') return factor * a.name.localeCompare(b.name)
    // 'file'：保持 server 文件名序（缺省不重排，与旧契约一致）
    return 0
  })
})

const page = ref(1)
const pageSize = 10
const totalPages = computed(() => Math.max(1, Math.ceil(visibleItems.value.length / pageSize)))
const pageOffset = computed(() => (page.value - 1) * pageSize)
const pageItems = computed(() => visibleItems.value.slice(pageOffset.value, pageOffset.value + pageSize))
watch([filterKeyword, filterTarget, filterValid, sortBy, sortDesc], () => { page.value = 1 })
watch(totalPages, count => { page.value = Math.min(page.value, count) })

function toggleSort(key: 'name' | 'nodes'): void {
  if (sortBy.value === key) {
    if (sortDesc.value) {
      // 二次循环：name/nodes 降序 → 回到文件序（完整三态循环）
      sortBy.value = 'file'
      sortDesc.value = false
    } else {
      sortDesc.value = true
    }
    return
  }
  sortBy.value = key
  sortDesc.value = false
}

// —— 新建 ——
const templates = ref<Templates | null>(null)
const newName = ref('')
const newTemplate = ref('')
const templateChoices = computed(() => [
  { name: '', label: '空白流水线', description: '从空白开始，自由编排步骤。' },
  { name: 'review-and-test', label: '修改后验证', description: '审查改动 → 运行测试。你只需填写项目的测试命令。' },
  { name: 'starter-example', label: '入门示例', description: '梳理需求 → 拟定计划。适合第一次使用。' },
  ...(templates.value?.pipelines ?? []).map(t => ({ ...t, label: t.name, description: t.description ?? '从内置流程开始。' })),
])
const createError = ref<string | null>(null)
const createOpen = ref(route.query.new === '1')
const creating = ref(false)
const createTrigger = ref<HTMLButtonElement | null>(null)
watch(() => route.query.new, value => { if (value === '1') createOpen.value = true })
watch(createOpen, async open => {
  if (open) return
  if (route.path === '/pipelines' && route.query.new === '1') {
    const query = { ...route.query }
    delete query.new
    await router.replace({ path: route.path, query })
  }
  await nextTick()
  createTrigger.value?.focus()
})

function closeCreate(): void {
  if (!creating.value) createOpen.value = false
}

function clearFilters(): void {
  filterKeyword.value = ''
  filterTarget.value = ''
  filterValid.value = ''
}

/** 提交新建：409 → 友好文案；其余错误透出服务端 message。成功后清表单并刷新。 */
async function onCreate(): Promise<void> {
  const name = newName.value.trim()
  if (name === '' || creating.value) return
  creating.value = true
  createError.value = null
  try {
    if (newTemplate.value === 'review-and-test') {
      const initialYaml = stringify({ apiVersion: 'caesarflow/v1', name, targets: ['claude-code'], nodes: [
        { id: 'review-changes', type: 'agent', template: 'reviewer' },
        { id: 'run-tests', type: 'command', command: '' },
      ], edges: [['review-changes', 'run-tests']] })
      await router.push({ path: `/pipelines/${encodeURIComponent(name)}`, query: { initialYaml, initialStep: 'run-tests' } })
      newName.value = ''
      newTemplate.value = ''
      createOpen.value = false
      return
    }
    const starter = newTemplate.value === 'starter-example'
    await createPipeline(starter ? { name, yaml: stringify({ name, targets: ['claude-code'], nodes: [
      { id: 'specify', type: 'agent', template: 'spec-writer' }, { id: 'plan', type: 'agent', template: 'planner' },
    ], edges: [['specify', 'plan']], apiVersion: 'caesarflow/v1' }) } : newTemplate.value === '' ? { name } : { name, template: newTemplate.value })
    newName.value = ''
    newTemplate.value = ''
    createOpen.value = false
    if (starter) await router.push(`/pipelines/${encodeURIComponent(name)}`)
    else await refresh()
  } catch (e) {
    createError.value = e instanceof ApiError
      ? e.status === 409
        ? '名称已存在'
        : e.message
      : e instanceof Error
        ? e.message
        : '未知错误'
  } finally {
    creating.value = false
  }
}

// —— YAML 导入 / 导出 ——

const importError = ref<string | null>(null)
const importInput = ref<HTMLInputElement | null>(null)

function pickImportFile(): void {
  importError.value = null
  importInput.value?.click()
}

/** 读文件文本：优先 Blob.text()，缺 Blob.text 的环境（旧 jsdom）走
 * FileReader 兜底——两形态行为一致。 */
function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('读取失败'))
    reader.readAsText(file)
  })
}

/** 文件名主干 → 合法 DSL name（小写 + 连字符折叠），与 capture 建议名同一纪律。 */
function slugNameFromFile(fileName: string): string {
  const base = fileName.replace(/\.cf\.ya?ml$/i, '').replace(/\.ya?ml$/i, '')
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug === '' ? 'imported-pipeline' : slug.slice(0, 64)
}

/** 导入选中文件：文本 → 客户端改写 DSL name（文件名主干，保证 body.name 一致）
 * → POST → 刷新。解析失败/409/其余错误行内提示，不影响列表。 */
async function onImportFile(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = '' // 清空允许重复导入同一文件
  if (file === undefined) return
  importError.value = null
  let text = ''
  try {
    text = await readFileText(file)
  } catch {
    importError.value = `读取文件失败：${file.name}`
    return
  }
  let doc: Record<string, unknown>
  try {
    const parsed: unknown = parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      importError.value = `${file.name} 不是合法的 YAML 对象`
      return
    }
    doc = parsed as Record<string, unknown>
  } catch (err) {
    importError.value = err instanceof Error ? `YAML 解析失败：${err.message}` : 'YAML 解析失败'
    return
  }
  const name = slugNameFromFile(file.name)
  doc.name = name
  try {
    await createPipeline({ name, yaml: stringify(doc) })
    toast(`已导入 ${name}`, 'success')
    await refresh()
  } catch (err) {
    importError.value = err instanceof ApiError
      ? err.status === 409
        ? `导入失败：名称 ${name} 已存在——请先重命名文件后再导入`
        : `导入失败 (${err.status})：${err.message}`
      : err instanceof Error
        ? err.message
        : '未知错误'
  }
}

/** 导出单个 pipeline：读源 yaml → Blob 下载 <file>.cf.yaml。 */
async function exportYaml(item: PipelineSummary): Promise<void> {
  const key = fileKey(item)
  try {
    const detail = await getPipeline(key)
    const blob = new Blob([detail.yaml], { type: 'text/yaml' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${key}.cf.yaml`
    a.click()
    URL.revokeObjectURL(url)
    toast(`已导出 ${key}.cf.yaml`, 'success')
  } catch (e) {
    toast(e instanceof ApiError ? `导出失败 (${e.status})：${e.message}` : '导出失败', 'error')
  }
}

const action = ref<{ kind: 'copy' | 'delete'; item: PipelineSummary } | null>(null)
const copyName = ref('')
const copyInput = ref<HTMLInputElement | null>(null)
const deleteCancel = ref<HTMLButtonElement | null>(null)
const actionError = ref('')
const actionPending = ref(false)

/**
 * 卡片操作的统一 key：文件名主干（file 去掉 .cf.yaml 后缀）。
 * server 的 GET/PUT/POST/DELETE 全部按文件名解析，DSL name 只是展示
 * 字段——手改文件名（如仓库自带的 example.cf.yaml，DSL name 为
 * feature-dev）时两者分叉，一切 key 必须以文件名为准，否则跳转 404、
 * 删除/复制错位。
 */
function fileKey(item: PipelineSummary): string {
  return item.file.replace(/\.cf\.yaml$/, '')
}

function cancelActions(): void {
  if (!actionPending.value) action.value = null
}

async function startAction(kind: 'copy' | 'delete', item: PipelineSummary): Promise<void> {
  if (action.value !== null) return
  actionError.value = ''
  if (kind === 'copy') copyName.value = slugifyNewId(items.value.map(fileKey), fileKey(item))
  action.value = { kind, item }
  await nextTick()
  await nextTick()
  if (kind === 'copy') {
    copyInput.value?.focus()
    copyInput.value?.select()
  } else deleteCancel.value?.focus()
}

async function confirmCopy(): Promise<void> {
  if (action.value?.kind !== 'copy' || actionPending.value) return
  const src = fileKey(action.value.item)
  const target = copyName.value.trim()
  if (!ID_PATTERN.test(target)) return
  actionError.value = ''
  actionPending.value = true
  try {
    const detail = await getPipeline(src)
    const obj: unknown = parse(detail.yaml)
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
      actionError.value = '源流水线的 YAML 内容无效。'
      return
    }
    const doc = obj as Record<string, unknown>
    doc.name = target
    await createPipeline({ name: target, yaml: stringify(doc) })
    action.value = null
    toast(`已复制为 ${target}`, 'success')
    await router.push(`/pipelines/${encodeURIComponent(target)}`)
  } catch (e) {
    actionError.value = e instanceof ApiError && e.status === 409
      ? '名称已存在，请换一个名称。'
      : e instanceof Error ? `复制失败：${e.message}` : '复制失败，请重试。'
  } finally {
    actionPending.value = false
  }
}

async function confirmDelete(): Promise<void> {
  if (action.value?.kind !== 'delete' || actionPending.value) return
  const { item } = action.value
  actionError.value = ''
  actionPending.value = true
  try {
    try { await deletePipeline(fileKey(item)) } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e
    }
    action.value = null
    toast(`已删除 ${item.name}`, 'success')
    await refresh()
    await nextTick()
    if (document.activeElement === document.body) createTrigger.value?.focus()
  } catch (e) {
    actionError.value = e instanceof Error ? `删除失败：${e.message}` : '删除失败，请重试。'
  } finally {
    actionPending.value = false
  }
}

/**
 * 卡片点击 → 画布路由（卡片内操作按钮已 @click.stop 拦截冒泡）。
 * 以文件名主干作为路由 key（理由见 fileKey 的 JSDoc）。
 */
function open(item: PipelineSummary): void {
  void router.push(`/pipelines/${encodeURIComponent(fileKey(item))}`)
}

onMounted(async () => {
  try {
    templates.value = await getTemplates()
  } catch {
    // 模板目录拉取失败不阻断列表——下拉仅剩 Blank 选项
  }
  await refresh()
  loading.value = false
})
</script>

<template>
  <section class="pipeline-list cf-page">
    <header class="cf-page-head">
      <div><p class="cf-eyebrow">流程资产</p><h1>流水线</h1><p>从模板开始，或导入已有的 YAML 流程。</p></div>
      <div class="cf-actions">
        <button data-testid="import-button" type="button" class="cf-button" @click="pickImportFile">导入 YAML</button>
        <button ref="createTrigger" data-testid="create-open" type="button" class="cf-button cf-button--primary" @click="createOpen = true">＋ 新建流水线</button>
      </div>
    </header>
    <AppModal :open="createOpen" title="新建流水线" description="为流程命名，再选择一个起点。" wide :dismissible="!creating" @close="closeCreate">
      <form id="create-pipeline-form" class="create-form" @submit.prevent="onCreate">
        <label for="new-pipeline-name">流水线名称</label>
        <input
          id="new-pipeline-name"
          v-model="newName"
          data-testid="create-name"
          class="name-input"
          type="text"
          placeholder="例如 feature-dev"
          required
        />
        <fieldset class="template-fieldset" :disabled="creating">
          <legend>起始模板</legend>
          <div class="template-grid">
            <label v-for="choice in templateChoices" :key="choice.name" class="template-option">
              <input v-model="newTemplate" type="radio" name="pipeline-template" :value="choice.name" :aria-label="choice.label" />
              <span><strong>{{ choice.label }}</strong><small>{{ choice.description }}</small></span>
            </label>
          </div>
        </fieldset>
        <p v-if="createError !== null" data-testid="create-error" class="error" role="alert">{{ createError }}</p>
      </form>
      <template #footer>
        <button class="cf-button" type="button" :disabled="creating" @click="closeCreate">取消</button>
        <button class="cf-button cf-button--primary" data-testid="create-submit" type="submit" form="create-pipeline-form" :disabled="creating || !newName.trim()">{{ creating ? '创建中…' : '创建流水线' }}</button>
      </template>
    </AppModal>
    <AppModal :open="action !== null" :title="action?.kind === 'copy' ? '复制流水线' : '删除流水线'"
      :dismissible="!actionPending" @close="cancelActions">
      <template v-if="action?.kind === 'copy'">
        <form id="copy-pipeline-form" class="action-form" @submit.prevent="confirmCopy">
          <p>从 <strong>{{ action.item.name }}</strong> 创建副本，原流水线不受影响。</p>
          <label for="copy-pipeline-name">新流水线名称</label>
          <input id="copy-pipeline-name" ref="copyInput" v-model="copyName" data-testid="copy-name"
            class="cf-input" type="text" autocomplete="off" required :disabled="actionPending" aria-describedby="copy-name-help" />
          <small id="copy-name-help">以小写字母开头，可使用小写字母、数字和连字符。</small>
        </form>
      </template>
      <div v-else-if="action?.kind === 'delete'" class="action-form">
        <p>确定删除 <strong>{{ action.item.name }}</strong>？</p>
        <small>将删除 <code>{{ action.item.file }}</code>，此操作无法撤销。</small>
      </div>
      <p v-if="actionError" class="error-bar" role="alert">{{ actionError }}</p>
      <template #footer>
        <template v-if="action?.kind === 'copy'">
          <AppButton data-testid="copy-cancel" :disabled="actionPending" @click="cancelActions">取消</AppButton>
          <AppButton data-testid="copy-confirm" type="submit" form="copy-pipeline-form" variant="primary"
            :disabled="actionPending || !ID_PATTERN.test(copyName.trim())">{{ actionPending ? '正在复制…' : '复制并打开' }}</AppButton>
        </template>
        <template v-else>
          <button ref="deleteCancel" data-testid="delete-cancel" class="cf-button" type="button" :disabled="actionPending" @click="cancelActions">取消</button>
          <AppButton data-testid="delete-confirm" variant="danger" :disabled="actionPending" @click="confirmDelete">{{ actionPending ? '正在删除…' : '确认删除' }}</AppButton>
        </template>
      </template>
    </AppModal>

    <div v-if="loadError !== null" data-testid="load-error" class="error-bar">{{ loadError }}</div>

    <!-- 搜索/过滤/排序/视图/导入 工具行 -->
    <div class="toolbar" data-testid="pipeline-toolbar">
      <input
        v-model="filterKeyword"
        data-testid="pipeline-search"
        type="search"
        placeholder="搜索名称 / 描述 / 文件"
        aria-label="搜索 pipeline"
      />
      <select v-model="filterTarget" data-testid="pipeline-filter-target" aria-label="按 target 过滤">
        <option value="">全部部署目标</option>
        <option v-for="t in targetOptions" :key="t" :value="t">{{ t }}</option>
      </select>
      <select v-model="filterValid" data-testid="pipeline-filter-valid" aria-label="按有效性过滤">
        <option value="">全部状态</option>
        <option value="valid">有效</option>
        <option value="invalid">无效</option>
      </select>
      <button
        data-testid="pipeline-sort-name"
        type="button"
        class="sort-btn"
        :class="{ active: sortBy === 'name' }"
        @click="toggleSort('name')"
      >名称{{ sortBy === 'name' ? (sortDesc ? ' ↓' : ' ↑') : '' }}</button>
      <button
        data-testid="pipeline-sort-nodes"
        type="button"
        class="sort-btn"
        :class="{ active: sortBy === 'nodes' }"
        @click="toggleSort('nodes')"
      >节点数{{ sortBy === 'nodes' ? (sortDesc ? ' ↓' : ' ↑') : '' }}</button>
      <span class="view-toggle" role="group" aria-label="视图切换">
        <button
          data-testid="pipeline-view-cards"
          type="button"
          :class="{ active: viewMode === 'list' }"
          :aria-pressed="viewMode === 'list'"
          @click="viewMode = 'list'"
        >列表</button>
        <button
          data-testid="pipeline-view-table"
          type="button"
          :class="{ active: viewMode === 'table' }"
          :aria-pressed="viewMode === 'table'"
          @click="viewMode = 'table'"
        >表格</button>
      </span>
      <input
        ref="importInput"
        data-testid="import-input"
        type="file"
        accept=".yaml,.yml"
        aria-label="导入 YAML 文件"
        @change="onImportFile"
      />
    </div>
    <div v-if="!loading" class="cf-list-meta">
      <span>{{ visibleItems.length === items.length ? `共 ${items.length} 条流水线` : `匹配 ${visibleItems.length} / ${items.length} 条流水线` }}</span>
      <button v-if="filterKeyword || filterTarget || filterValid" type="button" class="cf-button" @click="clearFilters">清除筛选</button>
    </div>
    <p v-if="importError !== null" data-testid="import-error" class="error">{{ importError }}</p>

    <div v-if="loading" data-testid="loading-skeleton" class="skeleton" aria-label="加载中">
      <div v-for="i in 3" :key="i" class="skeleton-card"></div>
    </div>

    <!-- 紧凑表格视图 -->
    <div v-else-if="viewMode === 'table'" class="table-scroll" role="region" aria-label="流水线表格" tabindex="0">
    <table class="compact" data-testid="pipeline-table">
      <thead>
        <tr>
          <th scope="col">流水线</th>
          <th scope="col" class="num">节点数</th>
          <th scope="col">目标 CLI</th>
          <th scope="col">状态</th>
          <th scope="col" class="row-actions">操作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="item in pageItems" :key="item.file" data-testid="pipeline-row" @click="open(item)">
          <td class="row-name">
            <a class="cf-back" :href="`/pipelines/${encodeURIComponent(fileKey(item))}`" @click.stop.prevent="open(item)">{{ item.name }}</a>
            <span v-if="item.description !== undefined" class="row-desc">{{ item.description }}</span>
            <code class="row-file">{{ item.file }}</code>
          </td>
          <td class="num">{{ item.nodes ?? '—' }}</td>
          <td>
            <div v-if="item.targets?.length" class="row-targets">
              <span v-for="t in item.targets" :key="t" class="target-tag" data-testid="target-tag">{{ t }}</span>
            </div>
            <span v-else class="row-desc">—</span>
          </td>
          <td>
            <span class="valid-badge" :class="item.valid ? 'ok' : 'bad'">{{ item.valid ? '有效' : '无效' }}</span>
          </td>
          <td class="row-actions" @click.stop>
            <PipelineActions :valid="item.valid" @copy="startAction('copy', item)"
              @delete="startAction('delete', item)" @export="exportYaml(item)" />
          </td>
        </tr>
      </tbody>
    </table>
    </div>

    <!-- 流水线列表 -->
    <ul v-else class="cards">
      <li
        v-for="item in pageItems"
        :key="item.file"
        data-testid="pipeline-card"
        class="card"
        @click="open(item)"
      >
        <div class="card-info">
          <div class="card-head">
            <a class="card-name cf-back" :href="`/pipelines/${encodeURIComponent(fileKey(item))}`" @click.stop.prevent="open(item)">{{ item.name }}</a>
            <span class="valid-badge" :class="item.valid ? 'ok' : 'bad'">{{ item.valid ? '✅ 有效' : '❌ 无效' }}</span>
          </div>
          <p v-if="item.description !== undefined" class="card-desc">{{ item.description }}</p>
          <div class="card-meta">
            <span class="card-file">{{ item.file }}</span>
            <span v-if="item.nodes !== undefined" class="node-count" data-testid="node-count">{{ item.nodes }} 个节点</span>
            <span v-for="t in item.targets ?? []" :key="t" class="target-tag" data-testid="target-tag">{{ t }}</span>
          </div>
        </div>
        <PipelineActions :valid="item.valid" @copy="startAction('copy', item)"
          @delete="startAction('delete', item)" @export="exportYaml(item)" />
      </li>
    </ul>

    <nav v-if="!loading && totalPages > 1" class="pipeline-pager" aria-label="流水线分页">
      <span>第 {{ pageOffset + 1 }}–{{ pageOffset + pageItems.length }} 条，共 {{ visibleItems.length }} 条</span>
      <div class="page-controls">
        <AppButton size="sm" :disabled="page === 1" @click="page--">上一页</AppButton>
        <span aria-live="polite">{{ page }} / {{ totalPages }}</span>
        <AppButton size="sm" data-testid="pipeline-page-next" :disabled="page === totalPages" @click="page++">下一页</AppButton>
      </div>
    </nav>

    <p v-if="!loading && loadError === null && items.length === 0" data-testid="empty-state" class="empty">
      暂无流水线。点击「新建流水线」，或导入现有 YAML。
    </p>
    <p
      v-else-if="!loading && items.length > 0 && visibleItems.length === 0"
      data-testid="no-match-state"
      class="empty"
    >
      没有匹配的流程——调整搜索或过滤条件
    </p>
  </section>
</template>

<style scoped>
.list-header {
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-3);
}
.create-form {
  display: flex;
  gap: var(--cf-space-2);
  align-items: center;
  flex-wrap: wrap;
}
.name-input {
  flex: 1;
  min-width: 200px;
  padding: 6px 10px;
}
.error {
  color: var(--cf-danger);
  margin: var(--cf-space-1) 0 0;
  font-size: 13px;
}
.error-bar {
  background: var(--cf-danger-bg);
  border: 1px solid var(--cf-danger);
  color: var(--cf-danger);
  padding: 10px 12px;
  border-radius: var(--cf-radius-sm);
  margin: var(--cf-space-3) 0;
}
.skeleton {
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-3);
  margin-top: var(--cf-space-4);
}
.skeleton-card {
  height: 84px;
  border-radius: var(--cf-radius);
  background: linear-gradient(90deg, var(--cf-skeleton) 25%, var(--cf-skeleton-hi) 50%, var(--cf-skeleton) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.2s infinite;
}
@keyframes shimmer {
  from {
    background-position: 200% 0;
  }
  to {
    background-position: -200% 0;
  }
}
.cards {
  list-style: none;
  margin: 0;
  padding: 0;
  background: var(--cf-surface);
  border: 1px solid var(--cf-border);
  border-radius: var(--cf-radius);
  box-shadow: var(--cf-shadow-sm);
}
.cards:empty { display: none; }
.card {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px 20px;
  padding: 13px 16px;
  cursor: pointer;
}
.card + .card { border-top: 1px solid var(--cf-border-soft); }
.card:hover { background: var(--cf-surface-muted); }
.card:first-child { border-radius: var(--cf-radius) var(--cf-radius) 0 0; }
.card:last-child { border-end-start-radius: var(--cf-radius); border-end-end-radius: var(--cf-radius); }
.card-info { display: grid; min-width: 0; gap: 4px; }
.card-info .card-file, .card-info .card-desc { overflow-wrap: anywhere; }
.card-head {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
}
.card-name {
  font-size: 16px;
  font-weight: 600;
}
.valid-badge {
  padding: 0 6px;
  border-radius: var(--cf-radius-pill);
  font-size: 12px;
  line-height: 20px;
}
.valid-badge.ok {
  background: var(--cf-success-bg);
  color: var(--cf-success);
}
.valid-badge.bad {
  background: var(--cf-danger-bg);
  color: var(--cf-danger);
}
.card-file {
  color: var(--cf-text-tertiary);
  font-size: 13px;
  font-family: var(--cf-font-mono);
}
.card-meta {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
}
.node-count {
  color: var(--cf-text-tertiary);
  font-size: 12px;
}
.target-tag {
  background: var(--cf-accent-bg);
  color: var(--cf-accent);
  border-radius: var(--cf-radius-pill);
  padding: 1px 8px;
  font-size: 11px;
}
.pipeline-pager, .page-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.pipeline-pager { justify-content: space-between; color: var(--cf-text-secondary); font-size: 13px; }
.page-controls { font-variant-numeric: tabular-nums; }
.card-head .valid-badge { white-space: nowrap; }
.card-head .card-name { min-width: 0; overflow-wrap: anywhere; }
.action-form { display: grid; gap: 8px; overflow-wrap: anywhere; }
.action-form p { margin: 0; }
.action-form label { margin-top: 6px; font-weight: 600; }
.action-form small { color: var(--cf-text-secondary); }
.empty {
  color: var(--cf-text-tertiary);
  margin-top: var(--cf-space-4);
}
/* —— 工具行：搜索/过滤/排序/视图/导入 —— */
.toolbar {
  display: flex;
  gap: var(--cf-space-2);
  align-items: center;
  flex-wrap: wrap;
  margin-top: var(--cf-space-3);
}
.toolbar input[type='search'] {
  flex: 1;
  min-width: 180px;
  padding: var(--cf-space-1) var(--cf-space-2);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  font-size: 13px;
  font-family: inherit;
}
.toolbar select {
  padding: var(--cf-space-1) var(--cf-space-2);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  font-size: 13px;
  font-family: inherit;
}
.toolbar button {
  padding: var(--cf-space-1) var(--cf-space-2);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  background: var(--cf-surface);
  color: var(--cf-text-secondary);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.toolbar button:hover {
  border-color: var(--cf-border-hover);
  color: var(--cf-text);
}
.toolbar button.active {
  border-color: var(--cf-accent);
  background: var(--cf-accent-bg);
  color: var(--cf-accent);
  font-weight: 600;
}
.toolbar input[type='file'] {
  display: none;
}
.view-toggle {
  display: inline-flex;
}
.view-toggle button:first-child {
  border-radius: var(--cf-radius-sm) 0 0 var(--cf-radius-sm);
}
.view-toggle button:last-child {
  border-radius: 0 var(--cf-radius-sm) var(--cf-radius-sm) 0;
  margin-left: -1px;
}
/* —— 紧凑表格 —— */
.compact {
  width: 100%;
  min-width: 640px;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 13px;
}
.compact th,
.compact td {
  border-bottom: 1px solid var(--cf-border-soft);
  padding: 12px clamp(10px, 1.5vw, 20px);
  text-align: left;
  vertical-align: middle;
}
.compact th {
  background: var(--cf-surface-muted);
  color: var(--cf-text-secondary);
  font-weight: 600;
  font-size: 12px;
  white-space: nowrap;
}
.compact tbody tr:last-child td { border-bottom: 0; }
.compact tbody tr {
  cursor: pointer;
}
.compact tbody tr:hover, .compact tbody tr:focus-within {
  background: var(--cf-surface-muted);
}
.compact .num {
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.row-name {
  width: 45%;
  min-width: 130px;
  overflow-wrap: anywhere;
}
.row-name > a { font-size: 14px; font-weight: 650; color: var(--cf-text); }
.row-name > a:hover { color: var(--cf-accent); }
.row-desc {
  display: block;
  font-weight: 400;
  font-size: 12px;
  color: var(--cf-text-tertiary);
}
.row-file {
  display: block;
  margin-top: 3px;
  color: var(--cf-text-tertiary);
  font-family: var(--cf-font-mono);
  font-size: 12px;
}
.row-targets { display: flex; flex-wrap: wrap; gap: 4px; }
.row-targets .target-tag, .compact .valid-badge { white-space: nowrap; }
.compact .valid-badge { display: inline-flex; align-items: center; gap: 5px; }
.compact .valid-badge::before { content: ''; width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
.compact .row-actions {
  text-align: end;
  white-space: nowrap;
}
.row-actions > .pipeline-actions { flex-wrap: nowrap; }
.card-desc {
  margin: 0;
  font-size: 13px;
  color: var(--cf-text-secondary);
}
</style>

<style scoped>
.pipeline-list.cf-page { padding: var(--cf-gutter); display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
.pipeline-list .toolbar { padding: 12px; margin: 0; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); background: var(--cf-surface); }
@media (max-width: 600px) {
  .card { grid-template-columns: minmax(0, 1fr); gap: 8px; padding: 12px; }
  .card > .pipeline-actions { justify-self: end; }
  .pipeline-pager { justify-content: center; }
}
.create-form { display: grid; gap: 10px; }
.create-form > label, .template-fieldset legend { font-weight: 650; color: var(--cf-text); }
.create-form .name-input { width: 100%; min-width: 0; min-height: 42px; box-sizing: border-box; }
.template-fieldset { border: 0; margin: 8px 0 0; padding: 0; min-inline-size: 0; }
.template-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr)); gap: 8px; margin-top: 8px; }
.template-option { display: flex; align-items: flex-start; gap: 10px; padding: 12px; border: 1px solid var(--cf-border); border-radius: 10px; background: var(--cf-surface-muted); cursor: pointer; }
.template-option:hover { border-color: var(--cf-border-strong); }
.template-option:has(input:checked) { border-color: var(--cf-accent); background: var(--cf-accent-bg); }
.template-option input { margin: 2px 0 0; accent-color: var(--cf-accent); }
.template-option span { min-width: 0; overflow-wrap: anywhere; }
.template-option small { display: block; margin-top: 3px; color: var(--cf-text-secondary); }
.table-scroll { min-width: 0; overflow: auto; background: var(--cf-surface); border: 1px solid var(--cf-border); border-radius: var(--cf-radius); }
</style>
