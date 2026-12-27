import type {
  Browser,
  BrowserAccessView,
  BrowserTagSummary,
} from '@mb-browser/shared'
import type { BrowserGroupSummary } from '@mb-browser/shared'
import { capabilitiesForAccessRole } from './browser-access.js'

/** 无 actor 上下文时的兜底视图（仅用于不应对外返回的内部路径）。 */
const NO_ACCESS: BrowserAccessView = {
  ownerUserId: null,
  ownerUsername: null,
  isPool: false,
  accessRole: 'none',
  capabilities: capabilitiesForAccessRole('none'),
}

export function rowToBrowser(
  row: Record<string, unknown>,
  tags: BrowserTagSummary[] = [],
  group: BrowserGroupSummary | null = null,
  access: BrowserAccessView = NO_ACCESS,
): Browser {
  const groupId = (row.group_id as string | null) ?? group?.id ?? null
  const groupName = group?.name ?? (row.group_name as string | null) ?? null

  return {
    id: row.id as string,
    name: row.name as string,
    userAgent: (row.user_agent as string | null) ?? null,
    fingerprintSeed: (row.fingerprint_seed as string | null) ?? null,
    storagePrefix: row.storage_prefix as string,
    notes: (row.notes as string | null) ?? null,
    groupId,
    groupName,
    tags,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    ownerUserId: access.ownerUserId,
    ownerUsername: access.ownerUsername,
    isPool: access.isPool,
    accessRole: access.accessRole,
    capabilities: access.capabilities,
  }
}

/** 把 access descriptor 转成响应字段；owner 用户名以 descriptor 为准。 */
export function accessToView(access: {
  ownerUserId: string | null
  ownerUsername: string | null
  role: BrowserAccessView['accessRole']
  capabilities: BrowserAccessView['capabilities']
}): BrowserAccessView {
  return {
    ownerUserId: access.ownerUserId,
    ownerUsername: access.ownerUsername,
    isPool: access.ownerUserId === null,
    accessRole: access.role,
    capabilities: access.capabilities,
  }
}
