import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useModal } from '../hooks/useModal'
import { fetchLeaderboard, CloudApiError, type CloudLeaderboardRow } from '../services/cloud'
import './CloudModals.css'

interface LeaderboardModalProps {
  isOpen: boolean
  onClose: () => void
}

const ENDING_LABEL: Record<string, string> = {
  legendary: '传奇',
  good: '善终',
  normal: '寻常',
  bad: '凄凉',
  dark: '暗黑',
  tragic: '悲剧'
}

const DIFFICULTY_LABEL: Record<string, string> = {
  easy: '简单',
  normal: '普通',
  hard: '困难'
}

function LeaderboardModalBody({ isOpen, onClose }: LeaderboardModalProps) {
  const [rows, setRows] = useState<CloudLeaderboardRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const { getModalProps, dialogRef, titleId, handleOverlayClick } = useModal({
    open: isOpen,
    onClose
  })

  const load = useCallback(async () => {
    setLoading(true); setError('')
    try {
      setRows(await fetchLeaderboard(50))
    } catch (e) {
      setError(e instanceof CloudApiError ? e.message : '排行榜暂时无法读取')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (isOpen) void load()
  }, [isOpen, load])

  if (!isOpen) return null

  const node = (
    <div className="cloud-overlay" onClick={handleOverlayClick}>
      <div className="cloud-modal" ref={dialogRef} {...getModalProps()}>
        <div className="cloud-header">
          <h2 id={titleId}>政绩排行榜</h2>
          <button className="cloud-close" onClick={onClose} aria-label="关闭">×</button>
        </div>
        <div className="cloud-body">
          <p className="cloud-muted">登录玩家在结局时的政绩分自动上榜（同账号同一局只记一次）。</p>
          {error && <div className="cloud-error" role="alert">{error}</div>}
          {loading && <div className="cloud-muted">正在读取…</div>}
          {!loading && !error && rows.length === 0 && (
            <div className="cloud-muted">还没有人上榜，来当第一个吧。</div>
          )}
          {!loading && rows.length > 0 && (
            <table className="cloud-board">
              <thead>
                <tr>
                  <th>#</th>
                  <th>玩家</th>
                  <th>政绩</th>
                  <th>结局</th>
                  <th>官阶</th>
                  <th>年份</th>
                  <th>难度</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    <td>{i + 1}</td>
                    <td>{r.player_name || '无名氏'}</td>
                    <td className="num">{r.merit_score}</td>
                    <td>{ENDING_LABEL[r.ending_type] || r.ending_type}</td>
                    <td>{r.final_rank || '—'}</td>
                    <td>{r.year || '—'}</td>
                    <td>{DIFFICULTY_LABEL[r.difficulty] || r.difficulty}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="cloud-actions">
            <button type="button" className="cloud-btn" onClick={() => void load()}>刷新</button>
          </div>
        </div>
      </div>
    </div>
  )
  return createPortal(node, document.body)
}

export default function LeaderboardModal(props: LeaderboardModalProps) {
  return <LeaderboardModalBody {...props} />
}
