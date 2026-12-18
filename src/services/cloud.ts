// 云端服务客户端：只在有 API 的部署里生效；纯静态站点（GitHub Pages）上静默降级。
// 会话用 HttpOnly Cookie，浏览器自动携带；前端不需要也不保存 token。

export interface CloudUser {
  id: number
  email: string
  displayName: string
  createdAt: string
}

export interface CloudSavePreview {
  playerName: string
  year: number
  month: number
  rank: string
  degree: string
  savedAt: string
  playTime: number
  title: string
}

export interface CloudSaveSlot {
  slot: 'auto' | '1' | '2' | '3'
  updatedAt: string
  preview: CloudSavePreview | null
}

export interface CloudLeaderboardRow {
  player_name: string
  merit_score: number
  ending_type: string
  final_rank: string
  year: number
  difficulty: string
  created_at: string
  display_name: string
}

export class CloudApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'CloudApiError'
    this.status = status
  }
}

let currentUser: CloudUser | null = null
const userListeners = new Set<(user: CloudUser | null) => void>()

export function getCloudUser(): CloudUser | null {
  return currentUser
}

export function subscribeCloudUser(listener: (user: CloudUser | null) => void): () => void {
  userListeners.add(listener)
  return () => userListeners.delete(listener)
}

function setCloudUser(user: CloudUser | null) {
  currentUser = user
  for (const listener of userListeners) listener(user)
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      ...init,
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers || {})
      }
    })
  } catch (e) {
    throw new CloudApiError('网络不可用，请稍后再试', 0)
  }
  let payload: unknown = null
  try {
    payload = await res.json()
  } catch {
    payload = null
  }
  if (!res.ok) {
    const message = (payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string')
      ? (payload as { error: string }).error
      : `请求失败 (${res.status})`
    throw new CloudApiError(message, res.status)
  }
  return payload as T
}

/** 是否可能提供云端 API（用于标题屏决定要不要显示入口）。 */
export async function probeCloudApi(): Promise<boolean> {
  try {
    const res = await fetch('/api/health', { credentials: 'same-origin' })
    return res.ok
  } catch {
    return false
  }
}

export async function fetchMe(): Promise<CloudUser | null> {
  try {
    const data = await request<{ user: CloudUser | null }>('/api/auth/me')
    setCloudUser(data.user)
    return data.user
  } catch (e) {
    // 404 = 纯静态部署，没有云端；不打扰玩家。
    if (e instanceof CloudApiError && e.status === 0) return currentUser
    setCloudUser(null)
    return null
  }
}

export async function registerCloud(email: string, password: string, displayName?: string): Promise<CloudUser> {
  const data = await request<{ user: CloudUser }>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ email, password, displayName })
  })
  setCloudUser(data.user)
  return data.user
}

export async function loginCloud(email: string, password: string): Promise<CloudUser> {
  const data = await request<{ user: CloudUser }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password })
  })
  setCloudUser(data.user)
  return data.user
}

export async function logoutCloud(): Promise<void> {
  try {
    await request('/api/auth/logout', { method: 'POST' })
  } finally {
    setCloudUser(null)
  }
}

export async function listCloudSaves(): Promise<CloudSaveSlot[]> {
  const data = await request<{ saves: CloudSaveSlot[] }>('/api/saves')
  return data.saves
}

export async function getCloudSave(slot: string): Promise<{ slot: string; updatedAt: string; data: unknown }> {
  return request('/api/saves/' + encodeURIComponent(slot))
}

export async function putCloudSave(slot: string, data: unknown): Promise<void> {
  await request('/api/saves/' + encodeURIComponent(slot), {
    method: 'PUT',
    body: JSON.stringify({ data })
  })
}

export async function deleteCloudSave(slot: string): Promise<void> {
  await request('/api/saves/' + encodeURIComponent(slot), { method: 'DELETE' })
}

export async function fetchLeaderboard(limit = 50): Promise<CloudLeaderboardRow[]> {
  const data = await request<{ leaderboard: CloudLeaderboardRow[] }>('/api/runs/leaderboard?limit=' + limit)
  return data.leaderboard
}

/**
 * 自动/手动存档写盘后顺手推到云端。未登录、纯静态部署或网络失败时吞掉错误 ——
 * 云端只是本地存储的备份，绝不能让同步失败打断游戏。
 */
export async function syncSaveSlotToCloud(slot: 'auto' | number, data: unknown): Promise<boolean> {
  if (!currentUser) return false
  try {
    await putCloudSave(String(slot), data)
    return true
  } catch {
    return false
  }
}

export interface RunSubmission {
  runKey: string
  meritScore: number
  endingType: string
  playerName: string
  finalRank: string
  year: number
  difficulty: string
}

export async function submitRun(run: RunSubmission): Promise<boolean> {
  if (!currentUser) return false
  try {
    const res = await request<{ ok: boolean; accepted: boolean }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify(run)
    })
    return Boolean(res.ok)
  } catch {
    return false
  }
}
