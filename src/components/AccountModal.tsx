import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useModal } from '../hooks/useModal'
import {
  loginCloud, registerCloud, logoutCloud, listCloudSaves, getCloudSave,
  putCloudSave, deleteCloudSave, fetchMe, CloudApiError,
  type CloudUser, type CloudSaveSlot
} from '../services/cloud'
import {
  buildSaveBundle, parseSaveBundle, applySaveBundle,
  SAVE_BUNDLE_FORMAT, SAVE_BUNDLE_VERSION, SAVE_SCHEMA_VERSION,
  type SaveData
} from '../types/save'
import './CloudModals.css'

interface AccountModalProps {
  isOpen: boolean
  onClose: () => void
  onUserChange?: (user: CloudUser | null) => void
  onSavesChanged?: () => void
}

function errorText(e: unknown): string {
  if (e instanceof CloudApiError) return e.message
  return '操作失败，请稍后再试'
}

function slotLabel(slot: string): string {
  if (slot === 'auto') return '自动存档'
  return `手动槽位 ${slot}`
}

function formatTime(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 把服务端返回的一份存档包成 bundle 再走 parseSaveBundle/applySaveBundle：
 *  复用本地迁移与校验逻辑，避免云端脏数据绕过 schema 检查。 */
function importCloudSave(slot: string, data: unknown): { ok: boolean; error?: string } {
  const bundleObj = {
    format: SAVE_BUNDLE_FORMAT,
    version: SAVE_BUNDLE_VERSION,
    schemaVersion: SAVE_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    autosave: slot === 'auto' ? data : null,
    slots: slot === 'auto' ? [] : [{ slotId: Number(slot), data }]
  }
  const parsed = parseSaveBundle(JSON.stringify(bundleObj))
  if (!parsed.ok) return { ok: false, error: parsed.error }
  const applied = applySaveBundle(parsed.bundle)
  if (!applied.ok) return { ok: false, error: '本地存储写入失败：' + applied.failures.join('、') }
  return { ok: true }
}

function AccountModalBody({ isOpen, onClose, onUserChange, onSavesChanged }: AccountModalProps) {
  const [user, setUser] = useState<CloudUser | null>(null)
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [ok, setOk] = useState('')
  const [saves, setSaves] = useState<CloudSaveSlot[]>([])
  const [loadingSaves, setLoadingSaves] = useState(false)

  const { getModalProps, dialogRef, titleId, handleOverlayClick } = useModal({
    open: isOpen,
    onClose
  })

  const refreshSaves = useCallback(async () => {
    setLoadingSaves(true)
    try {
      setSaves(await listCloudSaves())
    } catch (e) {
      if (e instanceof CloudApiError && e.status === 401) {
        setUser(null)
        onUserChange?.(null)
      } else {
        setError(errorText(e))
      }
    } finally {
      setLoadingSaves(false)
    }
  }, [onUserChange])

  useEffect(() => {
    if (!isOpen) return
    setError(''); setOk('')
    let cancelled = false
    fetchMe().then(u => {
      if (cancelled) return
      setUser(u)
      onUserChange?.(u)
      if (u) void refreshSaves()
    })
    return () => { cancelled = true }
  }, [isOpen, onUserChange, refreshSaves])

  if (!isOpen) return null

  const handleAuth = async () => {
    setError(''); setOk('')
    if (!email.trim()) { setError('请输入邮箱'); return }
    if (password.length < 8) { setError('密码至少需要 8 位'); return }
    setBusy(true)
    try {
      const u = mode === 'login'
        ? await loginCloud(email.trim(), password)
        : await registerCloud(email.trim(), password, displayName.trim())
      setUser(u)
      onUserChange?.(u)
      setPassword('')
      setOk(mode === 'login' ? '登录成功' : '注册成功，已自动登录')
      await refreshSaves()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const handleLogout = async () => {
    setBusy(true); setError(''); setOk('')
    try {
      await logoutCloud()
      setUser(null)
      onUserChange?.(null)
      setSaves([])
      setOk('已退出登录')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const handleUploadAll = async () => {
    setBusy(true); setError(''); setOk('')
    try {
      const bundle = buildSaveBundle()
      const items: Array<{ slot: string; data: SaveData }> = []
      if (bundle.autosave) items.push({ slot: 'auto', data: bundle.autosave })
      for (const s of bundle.slots) items.push({ slot: String(s.slotId), data: s.data })
      if (items.length === 0) { setError('本地没有可上传的存档'); return }
      for (const item of items) await putCloudSave(item.slot, item.data)
      setOk(`已上传 ${items.length} 份存档到云端`)
      await refreshSaves()
      onSavesChanged?.()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const handleDownload = async (slot: string) => {
    setBusy(true); setError(''); setOk('')
    try {
      const res = await getCloudSave(slot)
      const result = importCloudSave(slot, res.data)
      if (!result.ok) { setError(result.error || '导入失败'); return }
      setOk(`已将云端${slotLabel(slot)}导入到本机，回到标题即可读取`)
      onSavesChanged?.()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const handleDeleteCloud = async (slot: string) => {
    setBusy(true); setError(''); setOk('')
    try {
      await deleteCloudSave(slot)
      setOk(`已删除云端${slotLabel(slot)}`)
      await refreshSaves()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const node = (
    <div className="cloud-overlay" onClick={handleOverlayClick}>
      <div className="cloud-modal" ref={dialogRef} {...getModalProps()}>
        <div className="cloud-header">
          <h2 id={titleId}>云端存档</h2>
          <button className="cloud-close" onClick={onClose} aria-label="关闭">×</button>
        </div>
        <div className="cloud-body">
          {!user ? (
            <>
              <div className="cloud-tabs">
                <button
                  type="button"
                  className={`cloud-tab ${mode === 'login' ? 'active' : ''}`}
                  onClick={() => { setMode('login'); setError(''); setOk('') }}
                >登录</button>
                <button
                  type="button"
                  className={`cloud-tab ${mode === 'register' ? 'active' : ''}`}
                  onClick={() => { setMode('register'); setError(''); setOk('') }}
                >注册</button>
              </div>
              <p className="cloud-muted">登录后，每一局的手动存档与自动存档都会自动同步到云端，并在结局时把政绩分提交到排行榜。</p>
              <label className="cloud-field">
                邮箱
                <input type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} />
              </label>
              {mode === 'register' && (
                <label className="cloud-field">
                  显示名（排行榜展示，可留空）
                  <input type="text" maxLength={30} value={displayName} onChange={e => setDisplayName(e.target.value)} />
                </label>
              )}
              <label className="cloud-field">
                密码（至少 8 位）
                <input
                  type="password"
                  autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') void handleAuth() }}
                />
              </label>
              {error && <div className="cloud-error" role="alert">{error}</div>}
              {ok && <div className="cloud-ok" role="status">{ok}</div>}
              <div className="cloud-actions">
                <button type="button" className="cloud-btn cloud-btn--primary" disabled={busy} onClick={() => void handleAuth()}>
                  {busy ? '请稍候…' : (mode === 'login' ? '登录' : '注册并登录')}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="cloud-muted">
                当前账号：<strong>{user.displayName}</strong>（{user.email}）
              </div>
              {error && <div className="cloud-error" role="alert">{error}</div>}
              {ok && <div className="cloud-ok" role="status">{ok}</div>}
              <div className="cloud-actions">
                <button type="button" className="cloud-btn cloud-btn--primary" disabled={busy} onClick={() => void handleUploadAll()}>
                  上传本地全部存档
                </button>
                <button type="button" className="cloud-btn" disabled={busy} onClick={() => void refreshSaves()}>
                  刷新云端列表
                </button>
                <button type="button" className="cloud-btn" disabled={busy} onClick={() => void handleLogout()}>
                  退出登录
                </button>
              </div>
              <div className="cloud-muted">云端的存档：</div>
              <div className="cloud-saves">
                {loadingSaves && <div className="cloud-muted">正在读取…</div>}
                {!loadingSaves && saves.length === 0 && <div className="cloud-muted">云端还没有存档。玩一局并保存后会自动上传，也可以点上面的「上传本地全部存档」。</div>}
                {saves.map(s => (
                  <div className="cloud-save-row" key={s.slot}>
                    <div className="cloud-save-info">
                      <strong>{slotLabel(s.slot)}</strong>
                      <div>
                        {s.preview
                          ? `${s.preview.playerName} · ${s.preview.year}年${s.preview.month}月 · ${s.preview.rank || '无品级'} · ${s.preview.degree}`
                          : '（无摘要）'}
                      </div>
                      <div className="cloud-muted">更新于 {formatTime(s.updatedAt)}</div>
                    </div>
                    <div className="cloud-actions">
                      <button type="button" className="cloud-btn" disabled={busy} onClick={() => void handleDownload(s.slot)}>
                        导入本机
                      </button>
                      <button type="button" className="cloud-btn cloud-btn--danger" disabled={busy} onClick={() => void handleDeleteCloud(s.slot)}>
                        删除
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
  return createPortal(node, document.body)
}

export default function AccountModal(props: AccountModalProps) {
  return <AccountModalBody {...props} />
}
