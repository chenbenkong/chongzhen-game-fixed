import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CloudApiError, fetchMe, registerCloud, loginCloud, logoutCloud,
  listCloudSaves, getCloudSave, putCloudSave, deleteCloudSave,
  fetchLeaderboard, submitRun, syncSaveSlotToCloud, getCloudUser
} from '../../src/services/cloud'

function mockFetch(status: number, body: unknown) {
  const fn = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

describe('cloud service', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('login stores current user and sends credentials', async () => {
    const fetchFn = mockFetch(200, { user: { id: 1, email: 'a@b.com', displayName: '甲', createdAt: '' } })
    const user = await loginCloud('a@b.com', 'password1')
    expect(user.displayName).toBe('甲')
    expect(getCloudUser()?.email).toBe('a@b.com')
    expect(fetchFn).toHaveBeenCalledWith('/api/auth/login', expect.objectContaining({
      method: 'POST',
      credentials: 'same-origin'
    }))
  })

  it('surfaces server error message and status', async () => {
    mockFetch(200, { user: null })
    await fetchMe()
    mockFetch(409, { error: '该邮箱已注册' })
    await expect(registerCloud('a@b.com', 'password1')).rejects.toMatchObject({
      message: '该邮箱已注册', status: 409
    })
    expect(getCloudUser()).toBeNull()
  })

  it('fetchMe returns null on static deployment 404', async () => {
    mockFetch(404, null)
    await expect(fetchMe()).resolves.toBeNull()
  })

  it('logout clears current user', async () => {
    mockFetch(200, { user: { id: 1, email: 'a@b.com', displayName: '甲', createdAt: '' } })
    await loginCloud('a@b.com', 'password1')
    mockFetch(200, { ok: true })
    await logoutCloud()
    expect(getCloudUser()).toBeNull()
  })

  it('leaderboard fetch and run submission', async () => {
    mockFetch(200, { leaderboard: [{ player_name: '甲', merit_score: 99 }] })
    const rows = await fetchLeaderboard(10)
    expect(rows[0].merit_score).toBe(99)

    mockFetch(200, { user: { id: 2, email: 'b@c.com', displayName: '乙', createdAt: '' } })
    await loginCloud('b@c.com', 'password1')
    mockFetch(200, { ok: true, accepted: true })
    await expect(submitRun({
      runKey: 'k1', meritScore: 10, endingType: 'good', playerName: '乙', finalRank: '知县', year: 1630, difficulty: 'normal'
    })).resolves.toBe(true)
  })

  it('syncSaveSlotToCloud is a no-op when logged out', async () => {
    mockFetch(200, { user: null })
    await fetchMe()
    const fetchFn = mockFetch(200, {})
    await expect(syncSaveSlotToCloud('auto', { character: {}, gameState: {} })).resolves.toBe(false)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('syncSaveSlotToCloud pushes when logged in', async () => {
    mockFetch(200, { user: { id: 1, email: 'a@b.com', displayName: '甲', createdAt: '' } })
    await fetchMe()
    const fetchFn = mockFetch(200, { ok: true })
    await expect(syncSaveSlotToCloud(2, { character: {}, gameState: {} })).resolves.toBe(true)
    expect(fetchFn).toHaveBeenCalledWith('/api/saves/2', expect.objectContaining({ method: 'PUT' }))
  })

  it('save CRUD endpoints', async () => {
    mockFetch(200, { user: { id: 1, email: 'a@b.com', displayName: '甲', createdAt: '' } })
    await loginCloud('a@b.com', 'password1')
    mockFetch(200, { saves: [] })
    await expect(listCloudSaves()).resolves.toEqual([])
    mockFetch(200, { slot: '1', data: { character: {}, gameState: {} } })
    await expect(getCloudSave('1')).resolves.toMatchObject({ slot: '1' })
    mockFetch(200, { ok: true })
    await expect(putCloudSave('1', { character: {}, gameState: {} })).resolves.toBeUndefined()
    mockFetch(200, { ok: true })
    await expect(deleteCloudSave('1')).resolves.toBeUndefined()
  })

  it('network failure becomes CloudApiError with status 0', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    await expect(fetchLeaderboard()).rejects.toBeInstanceOf(CloudApiError)
  })
})
