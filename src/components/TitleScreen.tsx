import { memo, useMemo, type KeyboardEvent } from 'react'
import { BGMFixedButton } from './BGM'
import CareerArchiveStrip from './CareerArchiveStrip'
import { SaveData } from '../types/save'
import { getAutosaveArchive } from '../data/titleArchive'
import {
  DIFFICULTY_CONFIGS,
  DifficultyLevel,
  type DifficultyConfig
} from '../types/difficulty'
import { APP_VERSION_LABEL } from '../utils/version'
import './TitleScreen.css'

const DIFFICULTY_ORDER: DifficultyLevel[] = ['easy', 'normal', 'hard']

export interface TitleScreenProps {
  onStart: () => void
  onContinueAutosave: () => void
  onOpenLoad: () => void
  onOpenAchievements: () => void
  onOpenCodex: () => void
  onOpenTutorial: () => void
  /** 当前难度（由 App 统一持有，存档时一并写入） */
  difficulty: DifficultyLevel
  onDifficultyChange: (difficulty: DifficultyLevel) => void
  loadSaveData?: SaveData
  /** 云端账号显示名；未登录为 null。为空时不显示云端入口 */
  cloudUser?: { displayName: string } | null
  onOpenAccount?: () => void
  onOpenLeaderboard?: () => void
  /** 本地存档变动计数：云端导入后递增，驱动自动存档摘要刷新 */
  archiveVersion?: number
}

function TitleScreenImpl({
  onStart,
  onContinueAutosave,
  onOpenLoad,
  onOpenAchievements,
  onOpenCodex,
  onOpenTutorial,
  difficulty,
  onDifficultyChange,
  cloudUser,
  onOpenAccount,
  onOpenLeaderboard,
  archiveVersion
}: TitleScreenProps) {
  // 自动存档摘要只解析一次；继续按钮与「生涯档案」条共用同一份。
  // archiveVersion 变化（云端导入存档）时重新读取。
  const autosaveArchive = useMemo(() => getAutosaveArchive(), [archiveVersion])
  const autosavePreview = autosaveArchive?.preview ?? null

  const currentDifficulty: DifficultyConfig = DIFFICULTY_CONFIGS[difficulty]

  // role="radiogroup" 的 WAI-ARIA 键盘契约：方向键切换并移动焦点。
  // 此前只有 onClick —— 键盘玩家按遍方向键/Home/End 都无效，永远只能玩「普通」。
  const handleDifficultyKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | undefined
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      next = (index + 1) % DIFFICULTY_ORDER.length
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      next = (index - 1 + DIFFICULTY_ORDER.length) % DIFFICULTY_ORDER.length
    } else if (e.key === 'Home') {
      next = 0
    } else if (e.key === 'End') {
      next = DIFFICULTY_ORDER.length - 1
    }
    if (next === undefined) return

    e.preventDefault()
    onDifficultyChange(DIFFICULTY_ORDER[next])
    const options = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
      '.title-difficulty__option'
    )
    options?.[next]?.focus()
  }

  return (
    <div className="title-screen paper-bg">
      <BGMFixedButton />

      {/* 6 层背景 */}
      <div className="title-bg-layer title-bg-gradient" aria-hidden="true"></div>
      <div className="title-bg-layer title-bg-texture" aria-hidden="true"></div>
      <div className="title-bg-layer title-bg-ink" aria-hidden="true"></div>
      <div className="title-bg-layer title-bg-image" aria-hidden="true"></div>
      <div className="title-bg-layer title-bg-mountains" aria-hidden="true"></div>
      <div className="title-bg-layer title-bg-vignette" aria-hidden="true"></div>
      <div className="title-ambient-glow" aria-hidden="true"></div>
      <div className="title-ink-stroke-top" aria-hidden="true"></div>
      <div className="title-ink-stroke-bot" aria-hidden="true"></div>

      <div className="title-frame">
        <div className="title-seal" aria-hidden="true">
          敕
        </div>
        <h1 className="title-main">崇祯·宦海浮沉</h1>
        <p className="title-sub">明末官场沉浮模拟器</p>
        <p className="title-tagline">
          天启七年，天启帝驾崩，信王朱由检即位，改元崇祯。
          <br />
          新帝登基，朝局将变——而你，不过是一个刚刚踏入仕途的年轻人。
          <br />
          在这乱世之中，你将如何抉择？
        </p>
        <p className="title-quote">
          &ldquo;你不是在一个稳定王朝里做官，
          <br />
          你是在一艘正在漏水的船上，努力决定自己要不要继续往上爬。&rdquo;
        </p>

        <CareerArchiveStrip archive={autosaveArchive} />

        {/* 难度选择（写入存档，读档时恢复） */}
        <div className="title-difficulty">
          <span className="title-difficulty__label" id="difficulty-label">
            难 度
          </span>
          <div className="title-difficulty__options" role="radiogroup" aria-labelledby="difficulty-label">
            {DIFFICULTY_ORDER.map((id, index) => {
              const cfg = DIFFICULTY_CONFIGS[id]
              const active = difficulty === id
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  tabIndex={active ? 0 : -1}
                  className={`title-difficulty__option${active ? ' is-active' : ''}`}
                  onClick={() => onDifficultyChange(id)}
                  onKeyDown={(e) => handleDifficultyKeyDown(e, index)}
                  title={cfg.description}
                >
                  {cfg.name.replace('模式', '')}
                </button>
              )
            })}
          </div>
          <p className="title-difficulty__desc" aria-live="polite">
            {currentDifficulty.description}
          </p>
        </div>

        <div className="title-buttons">
          <button type="button" className="title-btn" onClick={onStart}>
            开 始 仕 途
          </button>

          <button type="button" className="title-btn" onClick={onOpenLoad}>
            读 取 存 档
          </button>

          {autosavePreview && (
            <button
              type="button"
              className="title-btn title-btn--autosave"
              onClick={onContinueAutosave}
              title={`自动存档 · ${autosavePreview.playerName} · ${autosavePreview.year}年${autosavePreview.month}月`}
            >
              继 续 游 戏
            </button>
          )}
        </div>
      </div>

      {/* 成就 + 图鉴 + 帮助 */}
      <nav className="title-corner-buttons" aria-label="附加功能">
        {onOpenAccount && (
          <button
            type="button"
            className="title-follow-btn"
            onClick={onOpenAccount}
            title={cloudUser ? `已登录：${cloudUser.displayName}` : '登录或注册云端账号'}
          >
            {cloudUser ? '云 端' : '登 录'}
          </button>
        )}
        {onOpenLeaderboard && (
          <button type="button" className="title-follow-btn" onClick={onOpenLeaderboard}>
            排 行
          </button>
        )}
        <button type="button" className="title-follow-btn" onClick={onOpenAchievements}>
          成 就
        </button>
        <button type="button" className="title-follow-btn" onClick={onOpenCodex}>
          局 鉴
        </button>
        <button type="button" className="title-follow-btn" onClick={onOpenTutorial}>
          帮 助
        </button>
      </nav>

      <p className="title-version-topleft">{APP_VERSION_LABEL}</p>
    </div>
  )
}

export const TitleScreen = memo(TitleScreenImpl)
export default TitleScreen
