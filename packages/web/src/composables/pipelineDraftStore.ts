import type { PipelineDetail } from '../lib/api'

export const PIPELINE_DRAFT_VERSION = 1

export type StoredPipelineDraft = {
  version: typeof PIPELINE_DRAFT_VERSION
  projectId: string
  name: string
  yaml: string
  baseRevision: string | null
  updatedAt: string
  isNew: boolean
}

export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function namespace(projectId?: string): string {
  return projectId === undefined || projectId === '' ? '__active__' : projectId
}

/** 项目 + 路由文件身份共同隔离草稿；名称字段改名不会串到另一份文件。 */
export function pipelineDraftKey(projectId: string | undefined, name: string): string {
  return `caesarflow.studio.v${PIPELINE_DRAFT_VERSION}.${encodeURIComponent(namespace(projectId))}.${encodeURIComponent(name)}`
}

function isDraft(value: unknown, projectId: string | undefined, name: string): value is StoredPipelineDraft {
  if (typeof value !== 'object' || value === null) return false
  const draft = value as Partial<StoredPipelineDraft>
  return draft.version === PIPELINE_DRAFT_VERSION
    && draft.projectId === namespace(projectId)
    && draft.name === name
    && typeof draft.yaml === 'string'
    && (typeof draft.baseRevision === 'string' || draft.baseRevision === null)
    && typeof draft.updatedAt === 'string'
    && typeof draft.isNew === 'boolean'
}

export function loadStoredDraft(
  storage: DraftStorage,
  projectId: string | undefined,
  name: string,
): StoredPipelineDraft | null {
  try {
    const raw = storage.getItem(pipelineDraftKey(projectId, name))
    if (raw === null) return null
    const parsed: unknown = JSON.parse(raw)
    return isDraft(parsed, projectId, name) ? parsed : null
  } catch {
    return null
  }
}

export function storeDraft(
  storage: DraftStorage,
  projectId: string | undefined,
  name: string,
  yaml: string,
  baseRevision: string | null,
  isNew: boolean,
  now = () => new Date().toISOString(),
): StoredPipelineDraft | null {
  const draft: StoredPipelineDraft = {
    version: PIPELINE_DRAFT_VERSION,
    projectId: namespace(projectId),
    name,
    yaml,
    baseRevision,
    updatedAt: now(),
    isNew,
  }
  try {
    storage.setItem(pipelineDraftKey(projectId, name), JSON.stringify(draft))
    return draft
  } catch {
    return null
  }
}

export function removeStoredDraft(storage: DraftStorage, projectId: string | undefined, name: string): void {
  try {
    storage.removeItem(pipelineDraftKey(projectId, name))
  } catch {
    // 隐私模式/配额异常不应阻断服务端保存。
  }
}

/** 与当前落盘版本完全一致的草稿没有恢复价值，启动时可安全清理。 */
export function draftDiffersFromServer(draft: StoredPipelineDraft, detail: PipelineDetail): boolean {
  return draft.isNew || draft.yaml !== detail.yaml || draft.baseRevision !== (detail.revision ?? null)
}
