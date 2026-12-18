import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { Character, GameStateValues, OriginType, DegreeType, Attributes, LifeRecord, LifeSummary, PlayerFaction, HiddenAttributes, HIDDEN_DEFAULTS, normalizeHidden, CareerGoalId } from '../types/game'
import { GameEvent, EventChoice, AppliedChoiceEffects } from '../types/event'
import { SaveData, PlayerStats, createEmptyPlayerStats, normalizePlayerStats, saveSaveSlot, loadSaveSlot, saveAutosaveDetailed, loadAutosave, deleteAutosave, normalizeLegacyGameState, autosaveFingerprint } from '../types/save'
import { syncSaveSlotToCloud } from '../services/cloud'
import { checkAndUnlockAchievements, loadAchievements, Achievement, AchievementContext } from '../types/achievement'
import { DifficultyLevel, getDifficultyConfig } from '../types/difficulty'
import { getGameEvents, eventDataCovers, whenEventDataReady, subscribeEventData, startEventDataLoad } from '../data/events/store'
import { origins } from '../data/origins'
import { branchRepeatableEventTypes } from '../data/branchPools'
import { boundaryEventManager } from '../services/BoundaryEventManager'
import '../data/boundaryEvents'
import { isZeroWarningRegistryId, zeroWarningKeyOf, zeroWarnFlag, refreshZeroWarningCountdown } from '../data/zeroWarningEvents'
import { capDamage } from '../utils/damageCap'
import {
  CORRUPTION_WARNING_FLAG,
  FUGITIVE_FLAG,
  isCorruptionWarningRegistryId,
  isCorruptExposed
} from '../data/demotionWarningEvents'
import { buildDemotionEndingEvent } from '../data/events/ending/endingsDemotion'
// 甲申终局分支：历史抉择用 special.endingId 当场指定收进哪一格结局。
// 直接取 endings_all（boundaryEvents 已把它带进引擎包，零新增体积），不走 events/ending/index
// ——那个索引是图鉴/作弊面板的展示合并表，会把 debauchery 等无关格子也拖进来。
import { allEndingEvents } from '../data/events/ending/endings_all'
import { triggerEndingAchievements, generateBiography, pickKeyLifeRecords } from '../utils/endingSystem'
import { ATTR_MAP, STATE_MAP, ATTR_BOUNDS } from '../utils/constants'
import { checkEventConditions, lastChanceThisMonth, pickEvent } from '../utils/eventConditions'
import { hasOpenChoice } from '../utils/choiceRequirements'
import { applyLegacyPerk, type LegacyPerkId } from '../data/legacy'

// 身份类型
type IdentityType = 'official' | 'civilian' | 'rebel' | 'exiled' | 'retired'

// 官职体系 - 按明朝官制，每级差100分
// 主角从正七品知县开始，初始分530分
export const RANKS = [
  { level: 1, name: '从九品·司狱', minScore: 0, type: 'official' as IdentityType },
  { level: 2, name: '正九品·主簿', minScore: 50, type: 'official' as IdentityType },
  { level: 3, name: '从八品·县丞', minScore: 100, type: 'official' as IdentityType },
  { level: 4, name: '正八品·照磨', minScore: 150, type: 'official' as IdentityType },
  { level: 5, name: '从七品·判官', minScore: 200, type: 'official' as IdentityType },
  { level: 6, name: '正七品·知县', minScore: 250, type: 'official' as IdentityType },
  { level: 7, name: '从六品·通判', minScore: 320, type: 'official' as IdentityType },
  { level: 8, name: '正六品·同知', minScore: 390, type: 'official' as IdentityType },
  { level: 9, name: '从五品·知州', minScore: 460, type: 'official' as IdentityType },
  { level: 10, name: '正五品·郎中', minScore: 530, type: 'official' as IdentityType },
  { level: 11, name: '从四品·少卿', minScore: 600, type: 'official' as IdentityType },
  { level: 12, name: '正四品·知府', minScore: 670, type: 'official' as IdentityType },
  { level: 13, name: '从三品·侍郎', minScore: 740, type: 'official' as IdentityType },
  { level: 14, name: '正三品·大理寺卿', minScore: 810, type: 'official' as IdentityType },
  { level: 15, name: '从二品·布政使', minScore: 880, type: 'official' as IdentityType },
  { level: 16, name: '正二品·尚书', minScore: 950, type: 'official' as IdentityType },
  { level: 17, name: '从一品·少师', minScore: 1020, type: 'official' as IdentityType },
  { level: 18, name: '正一品·太师', minScore: 1100, type: 'official' as IdentityType }
]

/**
 * 岁俸：每年正月按当前官职等级发一次俸银（两）。
 *
 * 为什么引擎里原本一分收入都没有，以及为什么这次只加这么少。
 * 整局模拟器（`tests/unit/helpers/simulate.ts`，16 局守成玩法）实测到
 * `财帛` 声明净增量为 **−0.77/月**，于是 8/16 局最后都归零死于「倾家荡产」——
 * 换句话说**破产不是玩家选错了，是这个经济系统里根本没有进项**：
 * `npm run audit:economy` 数出来数据里有 **369 个选项在扣财帛、240 个在给**，
 * 而"俸禄"这条所有明清题材都有的进钱管道在引擎里一条都没有。
 *
 * 但把俸银开到位会让破产结局整族消失（`财帛` 上限 100，一旦月薪盖过出血点，
 * 归零就只能靠特定豪赌才会发生）。所以这里刻意只补**大约一半**的缺口：
 * 一年一发、每品级 1 两 —— 七品知县 6 两/年（≈0.5/月），
 * 刚好让"省着花"能活下去、"随便花"照样破产，钱仍然是压力源而不是背景噪声。
 *
 * 发在正月而不是按月发，是因为推进月份时一次调用可能连跳 12 个月（空月合并），
 * 按月发会让"连跳"与"逐月点"两种手感在数值上不等价；跨年检查在循环里数得清楚。
 *
 * 非官员身份（`rank` 不在 `RANKS` 里，例如已还乡、经商）拿 0 —— 没有俸禄可言。
 */
export function annualStipend(rankName: string): number {
  return RANKS.find(r => r.name === rankName)?.level ?? 0
}

/**
 * 弃官南还之后的一岁进项：不再按原职领俸，改领一笔与官职无关的祖产·幕馆钱。
 *
 * 第二十八轮为什么要动这一行。第二十五轮让 潜逃 的人不再进考功名册（`checkDemotion` 直接 return），
 * 印信留在案上的人从此不被朝廷开除 —— 顺手也把他原来的**工资**留住了：岁俸只看 `rank`，
 * 于是"连夜束装、隐姓埋名"的人每年正月照领原职俸银，史馆里写着「新岁任职正三品·大理寺卿」。
 * 这是同一处漏网：第廿五轮关掉了那台**办他**的机器，却没关掉那台**给他发钱**的机器。
 *
 * 同一轮顺手量了《亡命江湖》的"逃成活却饿死在路上"（⑲）：40 局里 16 局死于倾家荡产，
 * 它们在年窗内共 26 个月，这一格的门只开过 2 个月，其余全被 道德>30 挡着 ——
 * 抢走他的不是钱。所以"给等待期补一条进项"根本不该当修法用；这一行的理由是**身份自洽**，不是救结案。
 * 那 2 个月另查过：按当月入参逐格判一遍，赢的是这一格自己而不是 p1《倾家荡产》，
 * 优先级撞格的解释不成立，差在跑局模拟器的月度时序（见 `tests/unit/engine.boundary.test.ts` 的第二十八轮）。
 * 同种子 40 局实测（逐局读数钉在 `tests/unit/simulation.fugitiveIncome.test.ts`；
 * **一个进程只跑一档** —— 四档连跑在同一份文件里时，第二档之后读到的是上一批局留下的引擎状态，
 * 同是"八两"档连跑读 破产 17 / 活到窗口 25，独占进程读 16 / 26）：
 *
 *   现状（领原职俸）      结案 8 · 门开 11 月 · 倾家荡产 17 · 活到 1635 22 局 · vanish 控制组 4
 *   一刀切断              结案 3 · 门开 6 月  · 倾家荡产 15 · 活到 1635 17 局 · vanish 控制组 4
 *   六两/岁               结案 9 · 门开 11 月 · 倾家荡产 17 · 活到 1635 22 局 · vanish 控制组 4
 *   八两/岁（本行）       结案 10 · 门开 14 月 · 倾家荡产 16 · 活到 1635 26 局 · vanish 控制组 4
 *   十四两/岁             结案 10 · 破产 10，但 vanish 控制组从 4 变 5 —— 撞坏第廿四轮的棘轮，不取
 *
 * 取 八两 不取别的：切断档把结案从 8 局打到 3 局，那是把第廿五轮刚修好的那一格又做死大半，
 * 负结果不能 ship（第廿六轮已经上过一回"照着坏读数回滚"的当）；十四两档破产最少，
 * 却动到了控制组 `vanish` 的第廿四轮读数。八两这一档两头都干净：结案 8 → 10、门开 11 → 14 月、
 * 破产 17 → 16、活到年窗 22 → 26 局，控制组一个字没动。八两 这个数落在上面那条注释的刻度上
 * （七品知县 6 两/岁）：一个弃官的人靠祖产过活，比在任时略薄、但饿不死 ——
 * 钱仍然是压力源，不是背景噪声。
 */
export const FUGITIVE_ANNUAL_INCOME = 8

/** 正月该发多少：见 `annualStipend` 与 `FUGITIVE_ANNUAL_INCOME` 上面那两段。 */
export function annualIncomeFor(rankName: string, isFugitive: boolean): number {
  return isFugitive ? FUGITIVE_ANNUAL_INCOME : annualStipend(rankName)
}

// 开局年份：天启八年，主角入仕。游戏时钟只往前走，所以任何把条件写在
// 「currentYear < GAME_START_YEAR」区间里的事件在**任何存档里都永不触发**。
// 以前这个字面量在引擎里散着写了 5 遍（三处初始化 + 一处生平小结 + 一处守卫），
// 改一局开局年份要同时改五个地方，现在只有这里一处。
export const GAME_START_YEAR = 1628

/**
 * 「重走人生」的回到事件快照。
 *
 * 结局屏的重走不再整局重开，而是把局面还原到**触发结局的那张事件卡摆上桌、
 * 玩家还没做选择**的一刻，让同一张卡再选一次。快照只保留重选必需的局内状态，
 * 不包含结局屏自身。
 */
interface EndingRetryCheckpoint {
  event: GameEvent
  character: Character
  gameState: GameStateValues
  eventHistory: string[]
  pendingEvents: GameEvent[]
  lastTurnById: Map<string, number>
  currentStoryline?: string
  meritBonus: number
  previousMeritScore: number
  meritScore: number
  playerStats: PlayerStats
  lifeRecords: LifeRecord[]
  identityType: IdentityType
}

// 升官缓冲分：每升一级额外加20分，防止刚升官就贬官
const PROMOTION_SCORE_BONUS = 20

/**
 * 游玩时长的心跳周期（毫秒）。
 * 取 30 秒是个折中：足够粗，不会因为频繁 setState 引起无谓重渲染；
 * 又足够细，切屏/存档时被"舍去"的误差最多 30 秒。
 * 真正写存档时用 getTotalPlayTime() 补齐不足一个周期的部分，所以误差不会累积。
 */
const PLAY_TIME_TICK_MS = 30_000

/**
 * crisis 类临界事件（如「重病缠身」）的触发概率门。
 *
 * 这些事件的条件本身就很苛刻（例如体质 < 20），所以 0.3 并不等于"每三回合必出一次"：
 * 它只在玩家已经处于危险状态时才会被抽到，大致相当于身体状况差时每几个月发作一次。
 * 挂载路径与 checkBoundary 共用这一个常量，避免两处概率漂移。
 */
const CRISIS_EVENT_PROBABILITY = 0.3

/**
 * 可重复事件的冷却期（月），避免同一事件反复出现。
 *
 * 支线池和 crisis 类临界事件**共用这一张表**：后者以前完全不设冷却，
 * 而它的判定条件是状态而不是历史（`0 < 体质 < 20`），于是只要玩家一直病着，
 * 「重病缠身」就能连着几个月发到同一张方子上——太医前一个月刚说"需静养数月"。
 * 具体成因与实测见 `tests/unit/engine.cooldown.test.ts`。
 */
const EVENT_COOLDOWN_MONTHS: Record<string, number> = {
  random: 8,
  gray: 6,
  character: 6,
  national: 6,
  faction: 6,
  emotion: 12
}

/**
 * 事件 `id` 在 `turn` 这一月是否仍处于冷却中。表里没登记这个 type = 不吃冷却。
 *
 * `lastTurn > turn` 只可能是撤销／重放留下的「未来记录」，
 * 这种记录不该挡住事件——否则一次撤销就把那条支线永久锁死了。
 */
function isCoolingDown(
  id: string,
  type: string,
  turn: number,
  lastTurnById: Map<string, number>
): boolean {
  const minGap = EVENT_COOLDOWN_MONTHS[type] || 0
  if (minGap <= 0) return false
  const lastTurn = lastTurnById.get(id)
  if (lastTurn === undefined || lastTurn > turn) return false
  return turn - lastTurn < minGap
}

/**
 * crisis 类临界事件能否在这一月登场。挂载路径与 `checkBoundary` 共用，避免两处判定漂移。
 *
 * 三层，顺序有意义：
 * 1. **警告必到**，不吃概率门也不吃冷却：八条归零警告（`归零警告·X`）与第二十四轮补上的
 *    「革职预警·贪墨」都走这一条。它们是"判死／革职前的最后一次通知"，漏发一次，
 *    那一层就停在「已归零／已暴露但没警告」的状态上，而八条死线与那条 severity 3
 *    都要求先见过警告才收尾 —— 于是既不判死也不给救，整局悬空。
 *    不吃冷却是安全的：这批 check 自己带 `!flags.includes(警告)`，票在时不会重复；
 *    票被消费（贪墨革职）或存档缺票时，则允许它再次开口。
 * 2. 冷却：crisis 的条件判的是**状态**（`0 < 体质 < 20`）而不是历史，只要玩家一直病着
 *    就恒真。第十四轮之前这条路径完全不设冷却，于是同一个「重病缠身」能在三个月里
 *    发作两遍（`engine.cooldown.test.ts` 的 seed=8 实测）。
 * 3. 概率门 `CRISIS_EVENT_PROBABILITY`，与改造前一致，仍消耗一次 `Math.random()`。
 *
 * 导出与 `annualStipend` 同一理由：这一层的载体（"同一场病隔 8 个月再发"）在整局取样里
 * 已经抓不到了 —— 第十四轮的体质回升通道把 `0 < 体质 < 20` 这个窗口压得很短，
 * 180 局（random / steady / warden 各 60）里一次也没有重发过。没有确定性入口，
 * 这条冷却就只能靠运气被检验，等于没检验。见 `engine.boundary.test.ts` 的 K-14c。
 */
export function crisisEventMayShow(
  ruleId: string,
  event: GameEvent,
  turn: number,
  lastTurnById: Map<string, number>,
  seenIds: Set<string> = new Set()
): boolean {
  // 警告卡不是“一生只播一次”的内容：它读的是**当前状态**，票不在时才开口。
  // 「革职预警·贪墨」的票会在革职后消费；消费之后再次暴露，必须能再收到一次
  // 通知，否则玩家会在没有第二张卡的情况下被同一条判据直接收走。
  // 归零警告同一道理：票被清掉/存档缺票时，允许它重新出现。
  // 普通危机卡仍按 eventHistory 封口，避免同一张「重病缠身」反复演。
  const isWarning = isZeroWarningRegistryId(ruleId) || isCorruptionWarningRegistryId(ruleId)
  if (!isWarning && seenIds.has(event.id)) return false
  if (isWarning) return true
  if (isCoolingDown(event.id, event.type, turn, lastTurnById)) return false
  return Math.random() < CRISIS_EVENT_PROBABILITY
}

/**
 * 把政绩分换算成 RANKS 里的「升序下标」（0 = 从九品司狱，越大官越高）。
 * 注意 RANKS 是按 minScore 升序排列的，所以必须取「最后一个满足 score >= minScore」
 * 的下标。早先此处误写成 `RANKS.findIndex(r => score >= r.minScore)`，由于
 * RANKS[0].minScore === 0，该表达式恒等于 0，导致 checkDemotion 里
 * `newRankIndex < previousRankIndex` 永远为假 —— 整条「贬官」机制形同虚设。
 */
function rankIndexForScore(score: number): number {
  let index = 0
  for (let i = 0; i < RANKS.length; i++) {
    if (score >= RANKS[i].minScore) index = i
  }
  return index
}

// 计算政绩分 - 基于基础分加上属性变化的影响
// 主角从正七品知县开始，基础分280分（250基准 + 30缓冲）
const BASE_MERIT_SCORE = 280

// 重要事件类型，会有额外政绩分加成
const IMPORTANT_EVENT_TYPES = ['historical', 'ending']

export interface UseGameEngineProps {
  origin: OriginType
  degree: DegreeType
  bonusAttributes: Attributes
  playerName?: string
  playerCourtesyName?: string
  playerHometown?: string
  playerCustomAge?: number | null
  loadSaveData?: SaveData
  difficulty: DifficultyLevel
  /** P1 家训：新局开局带一条传承加成；读档时忽略。 */
  legacyPerkId?: LegacyPerkId | null
  /** P0.2 志业：新局开局选定；读档时以存档内 character.careerGoal 为准。 */
  careerGoalId?: CareerGoalId | null
  onReturnToMenu?: () => void
}

// 出身特性修正：属性效果
function applyOriginModifier(origin: OriginType, attrKey: string, value: number): number {
  if (origin === '寒门') {
    if (attrKey === '文韬' && value > 0) return Math.round(value * 1.15)
  }
  if (origin === '缙绅') {
    if (attrKey === '财帛' && value > 0) return Math.round(value * 1.1)
    if (attrKey === '理政' && value > 0) return Math.round(value * 1.1)
  }
  if (origin === '没落世家') {
    if (attrKey === '武略' && value > 0) return Math.round(value * 1.2)
    if (attrKey === '文韬' && value > 0) return Math.round(value * 0.8)
  }
  if (origin === '诗文清望') {
    if (attrKey === '文韬' && value > 0) return Math.round(value * 1.25)
    if (attrKey === '武略' && value > 0) return Math.round(value * 0.7)
  }
  if (origin === '胥吏') {
    if (attrKey === '理政' && value > 0) return Math.round(value * 1.15)
    if (attrKey === '文韬' && value > 0) return Math.round(value * 0.9)
  }
  if (origin === '海商') {
    if (attrKey === '财帛' && value > 0) return Math.round(value * 1.2)
  }
  if (origin === '罪臣之后') {
    if (attrKey === '文韬' && value > 0) return Math.round(value * 1.1)
  }
  if (origin === '军户') {
    if (attrKey === '武略' && value > 0) return Math.round(value * 1.15)
    if (attrKey === '体质' && value > 0) return Math.round(value * 1.1)
  }
  return value
}

// 出身特性修正：五方态度效果
function applyOriginStateModifier(origin: OriginType, stateKey: string, value: number): number {
  if (origin === '寒门') {
    if (stateKey === '清议') return Math.round(value * 1.5)
    if (stateKey === '士绅' && value > 0) return Math.round(value * 0.7)
  }
  if (origin === '缙绅') {
    if (stateKey === '士绅' && value > 0) return Math.round(value * 1.2)
    if (stateKey === '圣眷' && value > 0) return Math.round(value * 0.9)
  }
  if (origin === '没落世家') {
    if (stateKey === '中官' && value > 0) return Math.round(value * 1.15)
    if (stateKey === '清议' && value > 0) return Math.round(value * 0.8)
  }
  if (origin === '诗文清望') {
    if (stateKey === '清议' && value > 0) return Math.round(value * 1.25)
    if (stateKey === '中官' && value > 0) return Math.round(value * 0.7)
  }
  if (origin === '胥吏') {
    if (stateKey === '中官' && value > 0) return Math.round(value * 1.15)
    if (stateKey === '清议' && value > 0) return Math.round(value * 0.8)
  }
  if (origin === '海商') {
    if (stateKey === '士绅' && value > 0) return Math.round(value * 1.15)
    if (stateKey === '圣眷' && value > 0) return Math.round(value * 0.9)
    if (stateKey === '清议' && value > 0) return Math.round(value * 0.8)
  }
  if (origin === '罪臣之后') {
    if (stateKey === '圣眷' && value > 0) return Math.round(value * 0.8)
    if (stateKey === '清议' && value > 0) return Math.round(value * 1.15)
    if (stateKey === '士绅' && value > 0) return Math.round(value * 0.9)
  }
  if (origin === '军户') {
    if (stateKey === '清议' && value > 0) return Math.round(value * 0.85)
  }
  return value
}

/**
 * 「辞官/归隐」类结局文案。这类结局不可逆，需要二次确认。
 * 判定口径与数据侧约定一致：没有独立的标记字段，只能读选项文本。
 */
function isResignEndingChoice(choice: EventChoice): boolean {
  return choice.text.includes('辞官') ||
    choice.text.includes('归隐') ||
    choice.text.includes('请辞') ||
    choice.text.includes('致仕') ||
    choice.text.includes('挂冠') ||
    choice.text.includes('急流勇退') ||
    choice.text.includes('隐姓埋名')
}

/**
 * 破产结局在 BoundaryEventManager 里注册的 id 是 `triggerable_bankrupt`，
 * 而结局成就与图鉴登记认的是 `ending_bankrupt`。
 * 这里保留成就侧 id、改用注册版本携带的完整叙事（引文 / 处境 / 【结局·倾家荡产】回声）。
 * 此前引擎里手抄了一份只有两句描述的克隆，玩家看到的永远是干瘪版本，
 * 那整段结局回声从未显示过。
 */
function withEndingId(event: GameEvent): GameEvent {
  return { ...event, id: 'ending_bankrupt' }
}

function calculateMeritScore(
  character: Character,
  gameState: GameStateValues,
  baseScore: number = BASE_MERIT_SCORE,
  eventType?: string,
  isImportant: boolean = false
): number {
  const attrs = character.attributes
  let score = baseScore

  if (character.degree === '进士') {
    score += 60
  } else if (character.degree === '举人') {
    score += 30
  }

  score += (attrs.理政 - 50) * 1.2
  score += (attrs.文韬 - 50) * 0.9
  score += (attrs.武略 - 50) * 0.7
  score += (gameState.圣眷 - 50) * 0.9
  score += (gameState.民望 - 50) * 0.8

  if (isImportant || (eventType && IMPORTANT_EVENT_TYPES.includes(eventType))) {
    score += 80
  }

  return Math.floor(score)
}

function checkPromotion(currentScore: number, previousScore: number): { promoted: boolean; newRank?: string; message?: string; scoreBonus?: number } {
  const currentRankIndex = RANKS.slice().reverse().findIndex(r => currentScore >= r.minScore)
  const previousRankIndex = RANKS.slice().reverse().findIndex(r => previousScore >= r.minScore)
  const actualCurrentIndex = RANKS.length - 1 - currentRankIndex
  const actualPreviousIndex = RANKS.length - 1 - previousRankIndex

  if (actualCurrentIndex > actualPreviousIndex) {
    const newRank = RANKS[actualCurrentIndex]
    return {
      promoted: true,
      newRank: newRank.name,
      message: `恭喜！你因政绩卓著，被擢升为${newRank.name}！`,
      scoreBonus: PROMOTION_SCORE_BONUS
    }
  }
  return { promoted: false }
}

type DemotionReason =
  | '名望过低'
  | '道德败坏'
  | '帝心尽失'
  | '政绩不佳'
  | '党争失败'
  | '贪墨被查'
  | '失职渎职'
  | '民怨沸腾'
  | '才疏学浅'
  | '结党营私'
  | '言辞失当'
  | '体弱多病'
  | '财政亏空'
  | '办事不力'
  | '得罪权贵'
  | '清议不容'
  | '政绩下滑'

/**
 * 贬官判定的宽限期（月），与 `boundaryEvents.ts` 里阈值结局的
 * `THRESHOLD_ENDING_GRACE_TURNS` 同一个原则、同一个数值：**先让人真正上任，再让考核杀人。**
 *
 * 这条不是可调手感，是实测逼出来的。四个出身里有三个**开局就落在贬官判据里面**：
 * 「办事不力」的条件是 `圣眷<30 且 理政<40`，而寒门开局 圣眷20/理政30、
 * 没落世家 20/25、诗文清望 25/28 —— 全部同时成立。
 * 于是新官上任第一个月就可能被记一次"贬官"，玩家还一个事件都没看完。
 * 归零那条线早就有宽限期加两级警告，考核这条线此前完全没有。
 */
const DEMOTION_GRACE_TURNS = 12

function checkDemotion(
  currentScore: number,
  previousScore: number,
  character: Character,
  gameState: GameStateValues,
  zeroGraceTurns: number = 30
): {
  demoted: boolean;
  newRank?: string;
  message?: string;
  reason?: DemotionReason;
  newIdentity?: IdentityType;
} {
  if ((gameState?.turn ?? 0) < DEMOTION_GRACE_TURNS) return { demoted: false }

  /**
   * 已经弃职亡命的人不进考功名册。
   *
   * 第二十五轮逐月抄表量出来的：《亡命江湖》那一格的两个 潜逃 玩家，数值门槛全都满足过
   * （圣眷最低 8／0，道德最低 22／15，体质 85／58），却在年窗打开之前先后被这台机器和
   * `龙颜震怒`(p3) 收走。根因不是数值，是**身份**：
   * 选了【连夜束装，弃官南还】、印信留在案上的人，游戏还在按在任官员考他，
   * 吏部题本就是革职。那张 潜逃 票于是只是履历上的一行字，逃与不逃一个死法。
   *
   * 这里不让考功机器继续办他，等于让"逃"真的算一次逃：之后国势崩解、党争、
   * 甲申国变那些**不依赖官身**的死线照样要他的命（八条归零死线一条没绕），
   * 唯一停下来的是"以官员身份被开除"这件事本身。
   */
  if (character.flags?.includes(FUGITIVE_FLAG)) return { demoted: false }

  const currentRankData = RANKS.find(r => r.name === character.rank)
  const currentRankBaseScore = currentRankData?.minScore ?? 500
  const moralWarnedAt = character.flagTurns?.[zeroWarnFlag('道德值')]
  const moralWarningMature =
    moralWarnedAt !== undefined
      ? (gameState.turn - moralWarnedAt) >= zeroGraceTurns
      : gameState.turn >= zeroGraceTurns
  const corruptionWarnedAt = character.flagTurns?.[CORRUPTION_WARNING_FLAG]
  const corruptionWarningMature =
    corruptionWarnedAt !== undefined
      ? (gameState.turn - corruptionWarnedAt) >= zeroGraceTurns
      : gameState.turn >= zeroGraceTurns

  const reasons: { condition: boolean; reason: DemotionReason; severity: number; message: string }[] = [
    {
      condition: currentScore < currentRankBaseScore,
      reason: '政绩不佳',
      severity: 1,
      message: `政绩分低于${currentRankBaseScore}分，不足以胜任${character.rank}，考核不合格`
    },
    {
      // 道德归零有两条判死通路：`boundaryEvents` 的 `moral_degeneracy`（要求先收到
      // 「归零警告·道德值」那条危机事件）和这一条 severity 3 的即时革职。
      // 后者从前不问警告，于是同一个维度上「归零两次才要命」的规则被自己作废了一半 ——
      // 实测到第十四轮放开灰色池的年代门槛后，49% 的局在第 10 个月被这条直接收尾，
      // 玩家连"你已经丧尽天良"这句提示都没见过。现在两条通路同进同退。
      condition: character.hidden.道德值 <= 0 && !!character.flags?.includes(zeroWarnFlag('道德值')) && moralWarningMature,
      reason: '道德败坏',
      severity: 3,
      message: '道德败坏，丧尽天良，天人共愤'
    },
    {
      condition: gameState.圣眷 < 10,
      reason: '帝心尽失',
      severity: 2,
      message: '圣上震怒，龙颜不悦，失宠于上'
    },
    {
      condition: character.attributes.理政 < 15,
      reason: '政绩不佳',
      severity: 1,
      message: '政绩平庸，碌碌无为，不堪其任'
    },
    {
      // severity 3 = 当场革职，屏幕上一句提示都没有。第十九轮给「道德败坏」补过前置
      // （它现在要求先收过「归零警告·道德值」），这一条漏在外面。第二十四轮为
      // 《落草为寇》《亡命江湖》造的画像 40 局里 34 局死在这里，局长平均 37 个月 ——
      // 那两格要 道德≤20／≤30，而这条判据读的合取正好被"往失德那边走、一路捡钱一路纵欲"
      // 的人撞满。合取本身不改（贪而失德照样要丢官），只是第一次撞线先由
      // 「风闻入告」那张卡当面说一次（`src/data/demotionWarningEvents.ts`）。
      condition:
        isCorruptExposed({
          财帛: character.attributes.财帛,
          欲望值: character.hidden.欲望值,
          道德值: character.hidden.道德值
        }) && !!character.flags?.includes(CORRUPTION_WARNING_FLAG) && corruptionWarningMature,
      reason: '贪墨被查',
      // 风闻入告是最后一次通知：宽限到期后先降两级，不当场革职。
      // 旧版 severity 3 让 16–31 个月的局直接结案，玩家连中年的门都没摸到。
      severity: 2,
      message: '贪墨受贿，中饱私囊，东窗事发'
    },
    {
      condition: gameState.国势 < 25 && character.attributes.武略 < 30 && character.attributes.理政 < 40,
      reason: '失职渎职',
      severity: 2,
      message: '国势衰微，武备废弛，政务弛懈，失职渎职'
    },
    {
      condition: character.attributes.文韬 < 25,
      reason: '才疏学浅',
      severity: 1,
      message: '才疏学浅，文章不通，难堪大任'
    },
    {
      condition: character.hidden.野心值 > 70 && gameState.圣眷 < 40,
      reason: '结党营私',
      severity: 2,
      message: '结党营私，图谋不轨，圣心猜忌'
    },
    {
      condition: gameState.士绅 > 75 && gameState.圣眷 < 25,
      reason: '得罪权贵',
      severity: 2,
      message: '功高震主，树大招风，遭人构陷'
    },
    {
      condition: character.attributes.体质 < 15,
      reason: '体弱多病',
      severity: 2,
      message: '体弱多病，难以视事，被责令养病'
    },
    {
      condition: character.attributes.财帛 < 15 && character.hidden.欲望值 > 60 && character.hidden.道德值 < 35,
      reason: '财政亏空',
      severity: 1,
      message: '家资匮乏而贪欲不减，行止不检，被御史参劾'
    },
    {
      condition: gameState.圣眷 < 30 && character.attributes.理政 < 40,
      reason: '办事不力',
      severity: 1,
      message: '办事不力，屡出差错，上峰不满'
    },
    {
      condition: character.hidden.道德值 < 0 && gameState.清议 > 50,
      reason: '清议不容',
      severity: 1,
      message: '清议攻讦，士林非议，被迫请辞'
    },
    {
      condition: gameState.民望 < 20 && gameState.圣眷 < 40,
      reason: '言辞失当',
      severity: 1,
      message: '言辞失当，触怒龙颜，被贬外放'
    },
    {
      condition: previousScore - currentScore > 80,
      reason: '政绩下滑',
      severity: 1,
      message: '政绩大幅下滑，考核不合格，降级留用'
    }
  ]

  const triggeredReasons = reasons.filter(r => r.condition)

  if (triggeredReasons.length > 0) {
    const worstReason = triggeredReasons.sort((a, b) => b.severity - a.severity)[0]
    // 以「本回合结算前」的政绩分对应的官阶为基准扣减：
    // currentScore 已经反映了本回合的下滑，若再以它为基准会重复惩罚。
    const previousRankIndex = rankIndexForScore(previousScore)
    const demotionLevels = worstReason.severity

    if (worstReason.severity >= 3) {
      return {
        demoted: true,
        newRank: '革职查办',
        message: `【革职】${worstReason.message}，你被革职查办，贬为庶民！`,
        reason: worstReason.reason,
        newIdentity: 'exiled'
      }
    }

    const newRankIndex = Math.max(0, previousRankIndex - demotionLevels)
    const newRank = RANKS[newRankIndex]

    // 是否构成一次"真实的降级"？
    //
    // previousRankIndex 是由**政绩分**推导出的档位，而目标官阶同样只取决于分数。
    // 因此当某条降级理由持续成立时（例如体质长期低于 15 的「体弱多病」），
    // 每次判定都会算出同一个目标官阶 —— 官阶并没有真的再降，
    // 但只比较 `newRankIndex < previousRankIndex` 会让贬官次数一次次 +1、
    // 「贬官一级」的生平记录一条条堆积，玩家会看到"隔一阵子又被贬一次"的荒谬场面。
    //
    // 改为与角色**当前实际官阶**比较：只有官阶真的会下降，才算一次贬官。
    // 若当前官阶不在 RANKS 中（例如已被革职查办、或旧存档里的自定义官阶），
    // 退回原来的分数档位比较，保持向后兼容。
    const actualRankIndex = RANKS.findIndex(r => r.name === character.rank)
    const isRealDemotion =
      actualRankIndex >= 0 ? newRankIndex < actualRankIndex : newRankIndex < previousRankIndex

    if (isRealDemotion) {
      return {
        demoted: true,
        newRank: newRank.name,
        message: `【贬官】${worstReason.message}，你被贬为${newRank.name}！`,
        reason: worstReason.reason,
        newIdentity: 'official'
      }
    }
  }

  return { demoted: false }
}

function createInitialCharacter(
  originType: OriginType,
  deg: DegreeType,
  attrs: Attributes,
  playerName?: string,
  playerCourtesyName?: string,
  playerHometown?: string,
  playerCustomAge?: number | null,
  legacyPerkId?: LegacyPerkId | null,
  careerGoalId?: CareerGoalId | null
): Character {
  const originData = origins[originType]
  // 出身只声明部分隐藏属性，其余（含机敏值 / 忠诚值）补齐为默认值 50
  const hidden = normalizeHidden(originData.initialHidden)
  const defaultAge = deg === '进士' ? 22 : deg === '举人' ? 24 : 16 + Math.floor(Math.random() * 6)
  const initialAge = (playerCustomAge != null && playerCustomAge >= 16) ? playerCustomAge : defaultAge

  const tempCharacter: Character = {
    name: playerName || '',
    courtesyName: playerCourtesyName || '',
    hometown: playerHometown || '',
    age: initialAge,
    origin: originType,
    rank: '',
    degree: deg,
    attributes: { ...attrs },
    hidden: hidden,
    // 开局即实任知县，与功名无关：第六十五轮的胥吏是举人出身，官却是实缺。
    flags: ['地方官任职'],
    flagTurns: { 地方官任职: 0 },
    history: [],
    wives: [],
    lovers: [],
    examHistory: [],
    promotionCount: 0,
    demotionCount: 0,
    careerGoal: careerGoalId ?? undefined,
    faction: {
      东林好感: 50,
      阉党好感: 50,
      立场: '未定' as PlayerFaction,
      党争烈度: 30
    }
  }

  tempCharacter.rank = '正七品·知县'
  applyLegacyPerk(tempCharacter, legacyPerkId)
  return tempCharacter
}

export function useGameEngine(props: UseGameEngineProps) {
  const {
    origin,
    degree,
    bonusAttributes,
    playerName,
    playerCourtesyName,
    playerHometown,
    playerCustomAge,
    loadSaveData,
    difficulty,
    legacyPerkId,
    careerGoalId,
    onReturnToMenu
  } = props

  const difficultyConfig = useMemo(() => getDifficultyConfig(difficulty), [difficulty])

  const [character, setCharacter] = useState<Character>(() => {
    if (loadSaveData) {
      const char = loadSaveData.character
      const flags = !char.flags.includes('地方官任职')
        ? [...char.flags, '地方官任职']
        : char.flags
      return {
        ...char,
        courtesyName: char.courtesyName || '',
        hometown: char.hometown || '',
        flags,
        flagTurns: flags === char.flags
          ? char.flagTurns
          : { ...(char.flagTurns || {}), 地方官任职: loadSaveData.gameState.turn },
        faction: char.faction || {
          东林好感: 50,
          阉党好感: 50,
          立场: '未定',
          党争烈度: 30
        }
      }
    }
    return createInitialCharacter(origin, degree, bonusAttributes, playerName, playerCourtesyName, playerHometown, playerCustomAge, legacyPerkId, careerGoalId)
  })

  const [gameState, setGameState] = useState<GameStateValues>(() => {
    if (loadSaveData) {
      return normalizeLegacyGameState(loadSaveData.gameState)
    }
    const originData = origins[origin]
    const initialGameStateFromOrigin = originData.initialGameState || {}
    return {
      currentYear: GAME_START_YEAR,
      currentMonth: 1,
      turn: 0,
      圣眷: initialGameStateFromOrigin.圣眷 ?? 50,
      中官: initialGameStateFromOrigin.中官 ?? 50,
      清议: initialGameStateFromOrigin.清议 ?? 50,
      士绅: initialGameStateFromOrigin.士绅 ?? 50,
      民望: initialGameStateFromOrigin.民望 ?? 50,
      国势: 75
    }
  })

  // 读档挂载时，首帧就必须已经带着存档里的事件与待办队列。
  //
  // 读档本身在 useEffect 里，而 effect 的执行顺序是**子组件先、父组件后**：
  // EventDisplay 有一条「没有事件就自动 onContinue」的守卫，首帧若为 null，
  // 它会在读档 effect 跑之前就调 handleContinue → handleNextMonth，300ms 后
  // 把刚恢复的事件换成下个月的事件、并把新一批 id 写进历史（存档也随之被覆盖）。
  // 实测生产包：点「继续游戏」100ms 时还是「己巳之变」，400ms 变成「崇祯帝临朝」。
  // eventHistory 早已按同一模式从存档初始化，这里补齐事件与待办队列。
  const [currentEvent, setCurrentEvent] = useState<GameEvent | null>(
    () => loadSaveData?.currentEvent ?? null
  )
  const [pendingEvents, setPendingEvents] = useState<GameEvent[]>(
    () => loadSaveData?.pendingEvents ?? []
  )
  const [isProcessing, setIsProcessing] = useState(false)
  /**
   * 「后续年份的事件还没到齐」——只有在跨年那一刻、且后台那一批还没下完时才会为 true。
   * 屏幕上要因此盖一张「正在展开案卷」，否则玩家会看到整整一个月没有卡。
   */
  const [awaitingEventData, setAwaitingEventData] = useState(false)
  // 后续年份补齐后必须重渲染一次：`getGameEvents()` 会换成一份新数组，
  // 而 React 不知道这件事 —— 没有这行，第二批事件要等下一次别的状态变化才进候选池。
  const [eventDataTick, setEventDataTick] = useState(0)
  useEffect(() => subscribeEventData(() => setEventDataTick(t => t + 1)), [])
  const [eventHistory, setEventHistory] = useState<string[]>(() => loadSaveData ? loadSaveData.eventHistory : [])
  // 悔棋快照。字段必须覆盖一次抉择改动的**全部**东西 ——
  // 此前只存了 character / gameState / eventHistory，于是悔棋之后
  // 生平记录里仍然留着那一条（悔过的选择在「生平回顾」里赖着不走），
  // 连击统计（luckyStreak / unluckyStreak）也不会回退，
  // 「时来运转 / 屋漏偏逢雨」可以靠 选→悔→选 反复刷。
  const [undoHistory, setUndoHistory] = useState<Array<{
    character: Character
    gameState: GameStateValues
    eventHistory: string[]
    lifeRecords: LifeRecord[]
    playerStats: PlayerStats
    pendingEvents: GameEvent[]
    currentStoryline?: string
    meritBonus: number
  }>>([])

  const initialScoreForMerit = (() => {
    if (loadSaveData) {
      return calculateMeritScore(loadSaveData.character, loadSaveData.gameState)
    }
    const initialChar = createInitialCharacter(origin, degree, bonusAttributes, playerName, playerCourtesyName, playerHometown, playerCustomAge, legacyPerkId, careerGoalId)
    const originData = origins[origin]
    const initialGameStateFromOrigin = originData.initialGameState || {}
    const initialState = {
      currentYear: GAME_START_YEAR,
      currentMonth: 1,
      turn: 0,
      圣眷: initialGameStateFromOrigin.圣眷 ?? 50,
      中官: initialGameStateFromOrigin.中官 ?? 50,
      清议: initialGameStateFromOrigin.清议 ?? 50,
      士绅: initialGameStateFromOrigin.士绅 ?? 50,
      民望: initialGameStateFromOrigin.民望 ?? 50,
      国势: 75
    }
    return calculateMeritScore(initialChar, initialState)
  })()

  const [meritScore, setMeritScore] = useState<number>(() => initialScoreForMerit)
  const meritScoreRef = useRef(meritScore)
  useEffect(() => { meritScoreRef.current = meritScore }, [meritScore])

  /**
   * 选项显式声明的政绩分累计值（`choice.effects.meritScore`）。
   *
   * 它必须单独记账：calculateMeritScore 只从属性/圣眷/民望推导分数，
   * 完全看不到这类加分。此前加分是写进 previousMeritScore 的（`prev => prev + finalChange`），
   * 而升迁 effect 末尾无条件执行 `setPreviousMeritScore(adjustedScore)` 重新算基准 ——
   * 同一次抉择必然改动属性、属性就在该 effect 的依赖里，于是它紧接着重跑并把加分冲掉。
   * 结果是全部事件的 meritScore 加分都是空转：提示「政绩分变化：+30」照常弹出，
   * 分数与升迁却纹丝不动。
   */
  const [meritBonus, setMeritBonus] = useState(0)
  const meritBonusRef = useRef(meritBonus)
  useEffect(() => { meritBonusRef.current = meritBonus }, [meritBonus])

  const [previousMeritScore, setPreviousMeritScore] = useState<number>(() =>
    initialScoreForMerit / difficultyConfig.promotionThresholdMultiplier
  )
  const previousMeritScoreRef = useRef(previousMeritScore)
  useEffect(() => { previousMeritScoreRef.current = previousMeritScore }, [previousMeritScore])
  const [promotionMessage, setPromotionMessage] = useState<string | null>(null)

  const [identityType, setIdentityType] = useState<IdentityType>(() => {
    if (loadSaveData) {
      return (loadSaveData as any).identityType || 'official'
    }
    return 'official'
  })

  const [isGameOver, setIsGameOver] = useState(false)

  /** 本局已经用过「重走人生」的事件 id；同一事件只给一次重选。 */
  const [retriedEndingEventIds, setRetriedEndingEventIds] = useState<string[]>(() => {
    const saved = (loadSaveData as { retriedEndingEventIds?: string[] } | undefined)?.retriedEndingEventIds
    return Array.isArray(saved) ? saved : []
  })
  const retriedEndingEventIdsRef = useRef(retriedEndingEventIds)
  useEffect(() => { retriedEndingEventIdsRef.current = retriedEndingEventIds }, [retriedEndingEventIds])

  const [saveNotification, setSaveNotification] = useState<{ isOpen: boolean; message: string; subMessage: string }>({
    isOpen: false,
    message: '',
    subMessage: ''
  })

  const [resignConfirmModal, setResignConfirmModal] = useState<{
    isOpen: boolean;
    choice: EventChoice | null;
    newStateVals: Partial<GameStateValues>;
    newAttrs: Attributes;
  }>({ isOpen: false, choice: null, newStateVals: {}, newAttrs: character.attributes })

  const [isCheatModeOpen, setIsCheatModeOpen] = useState(false)
  const [isSaveSlotsOpen, setIsSaveSlotsOpen] = useState(false)
  const [saveSlotsMode, setSaveSlotsMode] = useState<'save' | 'load'>('save')

  const [isAchievementPanelOpen, setIsAchievementPanelOpen] = useState(false)
  const [newAchievement, setNewAchievement] = useState<Achievement | null>(null)

  // 教程不再自动弹出。
  //
  // 原来这里是 `!hasSeenTutorial && !loadSaveData`：首次进入游戏会被一个
  // 8 页的模态框挡住，必须点满"下一步"或点"跳过教程"才能开始玩。
  // 玩家的真实反馈是"进入时有一段验证"，把它误认为已删除的口令门。
  // 现在改为完全不拦截：教程保持随时可从状态栏「帮助」打开，
  // 但不再成为进入游戏的必经步骤。`chongzhen_tutorial_seen` 标记
  // 仍然照写不误（用于统计看过教程的玩家，也兼容旧存档）。
  const [showTutorial, setShowTutorial] = useState(false)
  const [showHelp, setShowHelp] = useState(false)
  const [showAIAdvisor, setShowAIAdvisor] = useState(false)
  const [showImageGenerator, setShowImageGenerator] = useState(false)

  // 游玩时长（秒）。此前只有初值、没有 setter，因此新开一局的时长永远是 0，
  // 存档预览里的"游玩时长"是个毫无意义的常量。现在按真实经过时间累计：
  //   playTimeRef  —— 权威累计值（秒，浮点）
  //   playTime     —— 仅供 UI 显示的镜像，由心跳定期同步
  const [playTime, setPlayTime] = useState<number>(() => {
    const saved = (loadSaveData as { playTime?: number } | undefined)?.playTime
    return typeof saved === 'number' && Number.isFinite(saved) && saved > 0 ? saved : 0
  })

  const [lifeRecords, setLifeRecords] = useState<LifeRecord[]>(() => {
    if (loadSaveData) {
      return (loadSaveData as any).lifeRecords || []
    }
    return []
  })

  const [isLifeReviewOpen, setIsLifeReviewOpen] = useState(false)

  const [deathEndingState, setDeathEndingState] = useState<{
    show: boolean
    type: 'martyrdom' | 'suicide' | 'killed' | 'execution'
    title: string
    description: string
    echo: string
    tags: string[]
  }>({
    show: false,
    type: 'martyrdom',
    title: '',
    description: '',
    echo: '',
    tags: []
  })

  const [biography, setBiography] = useState<string>('')
  const [lastAutosaveFingerprint, setLastAutosaveFingerprint] = useState<string>('')

  const [currentStoryline, setCurrentStoryline] = useState<string | undefined>(() => {
    if (loadSaveData && (loadSaveData as any).currentStoryline) {
      return (loadSaveData as any).currentStoryline
    }
    return undefined
  })

  /**
   * 局内统计计数（成就判定用，随存档持久化，见 SaveData.stats）。
   * 升迁 / 贬官次数不在这里 —— 它们已经存在 character.promotionCount / demotionCount 上。
   * 读档时按现有 useState 初始化模式从 loadSaveData 恢复；旧存档没有 stats 时补 0。
   */
  const [playerStats, setPlayerStats] = useState<PlayerStats>(() => {
    if (loadSaveData) return normalizePlayerStats(loadSaveData.stats)
    return createEmptyPlayerStats()
  })

  // refs 用于在稳定回调中读取最新状态
  const characterRef = useRef(character)
  const gameStateRef = useRef(gameState)
  const currentEventRef = useRef(currentEvent)
  const pendingEventsRef = useRef(pendingEvents)
  const eventHistoryRef = useRef(eventHistory)
  const undoHistoryRef = useRef(undoHistory)
  /** 推进月份的同步重入闸门（见 handleNextMonth） */
  const advanceInFlightRef = useRef(false)
  /**
   * 跨年闸门被数据挡住时，等补齐后要能再叫一次 handleNextMonth。
   * 用 ref 而不是在 promise 里闭包 handleNextMonth：那个闭包会抓着旧 props。
   */
  const advanceRef = useRef<(() => void) | null>(null)
  /**
   * 首帧发牌/读档恢复是否已经落定。
   *
   * React 的被动 effect 是**子组件先、父组件后**：EventDisplay 的
   * 「没有事件就自动 onContinue」会在本文件末尾的初始化 effect 之前跑。
   * 首帧若还没有事件（新开局、或存档里 currentEvent 为 null 的旧档），
   * 那一次 onContinue 会先把月份 +1 并排好下个月的一批事件，随后初始化
   * effect 才按当月发牌 —— 结果新局从 2 月 / 第 1 回合开始，旧档则显示
   * 下个月的卡，还会把一批玩家没看过的 id 烧进 eventHistory。
   * 初始化 effect 一开始就把它置真，此前的任何推进都按空操作处理。
   */
  const engineReadyRef = useRef(false)
  /**
   * 引擎是否仍挂载。卸载后任何延时回调都不许再碰状态与成就。
   *
   * 成就数据是模块级单例（每个存档一份），`checkAchievements()` 会直接写它。
   * `handleNextMonth` 的 300ms 定时器、升贬提示的 100ms/3000ms 定时器此前都没有
   * 清理：玩家点「进 下 月」后立刻返回主菜单或切存档，它们照旧执行 ——
   * 于是弃局的状态会被写进下一局的成就里（实测：卸载后 300ms 仍在判定并解锁）。
   */
  const engineMountedRef = useRef(true)
  /** 「进 下 月」排下的 300ms 推进定时器；卸载时必须清掉 */
  const monthAdvanceTimerRef = useRef<number | null>(null)
  const identityTypeRef = useRef(identityType)
  const lifeRecordsRef = useRef(lifeRecords)
  const isProcessingRef = useRef(isProcessing)
  const difficultyConfigRef = useRef(difficultyConfig)
  const playTimeRef = useRef(playTime)
  // 上一次把「墙钟时间」折算进 playTimeRef 的时刻。两次折算之间经过的时间
  // 尚未计入 playTimeRef，写存档时需要用 getTotalPlayTime() 补上，
  // 否则每次都会丢掉不足一个心跳周期的那几秒。
  const playTimeSessionStartRef = useRef<number>(Date.now())
  const onReturnToMenuRef = useRef(onReturnToMenu)
  const currentStorylineRef = useRef(currentStoryline)
  const playerStatsRef = useRef(playerStats)

  useEffect(() => { characterRef.current = character }, [character])
  useEffect(() => { gameStateRef.current = gameState }, [gameState])
  useEffect(() => { currentEventRef.current = currentEvent }, [currentEvent])
  useEffect(() => { pendingEventsRef.current = pendingEvents }, [pendingEvents])
  useEffect(() => { eventHistoryRef.current = eventHistory }, [eventHistory])
  useEffect(() => { undoHistoryRef.current = undoHistory }, [undoHistory])
  useEffect(() => { identityTypeRef.current = identityType }, [identityType])
  useEffect(() => { lifeRecordsRef.current = lifeRecords }, [lifeRecords])
  useEffect(() => { isProcessingRef.current = isProcessing }, [isProcessing])
  useEffect(() => { difficultyConfigRef.current = difficultyConfig }, [difficultyConfig])
  useEffect(() => { onReturnToMenuRef.current = onReturnToMenu }, [onReturnToMenu])
  useEffect(() => { currentStorylineRef.current = currentStoryline }, [currentStoryline])
  useEffect(() => { playerStatsRef.current = playerStats }, [playerStats])

  // 卸载闸门：清掉仍在排队的月度推进，并让所有延时回调从此变成空操作。
  useEffect(() => {
    engineMountedRef.current = true
    return () => {
      engineMountedRef.current = false
      if (monthAdvanceTimerRef.current !== null) {
        window.clearTimeout(monthAdvanceTimerRef.current)
        monthAdvanceTimerRef.current = null
      }
    }
  }, [])

  /**
   * 游玩时长的**唯一**权威读取口：累计值 + 尚未折算进累计值的这一段（不足一个心跳）。
   * 写存档一律走它，保证"刚玩完就存档"不会丢秒。
   */
  const getTotalPlayTime = useCallback((): number => {
    const now = Date.now()
    const pending = (now - playTimeSessionStartRef.current) / 1000
    return Math.floor(playTimeRef.current + (pending > 0 ? pending : 0))
  }, [])

  // 游玩时长心跳：把经过的墙钟时间折算进 playTimeRef，并同步给 UI。
  // 注意方向 —— 必须是「ref 为准、state 为镜像」。
  // 早先这里写的是 `playTimeRef.current = playTime`（state 覆盖 ref），
  // 一旦改成累计就会在每次 state 变化时被清零。
  useEffect(() => {
    const tick = () => {
      const now = Date.now()
      const elapsed = (now - playTimeSessionStartRef.current) / 1000
      if (elapsed <= 0) return
      playTimeSessionStartRef.current = now
      playTimeRef.current += elapsed
      setPlayTime(playTimeRef.current)
    }
    const timer = window.setInterval(tick, PLAY_TIME_TICK_MS)
    return () => {
      window.clearInterval(timer)
      // 卸载时把最后不足一个心跳的一段也计入，避免频繁切屏时每次都丢几秒
      const now = Date.now()
      const elapsed = (now - playTimeSessionStartRef.current) / 1000
      if (elapsed > 0) {
        playTimeSessionStartRef.current = now
        playTimeRef.current += elapsed
      }
    }
  }, [])

  /**
   * 更新局内统计。
   * 同时写 ref 与 state：ref 保证同一 tick 内连续自增不丢（例如一次选项同时命中
   * 「第一个选项」与连击计数），state 保证自动存档能读到最新值并触发重跑。
   */
  const updatePlayerStats = useCallback((updater: (prev: PlayerStats) => PlayerStats) => {
    const next = updater(playerStatsRef.current)
    playerStatsRef.current = next
    setPlayerStats(next)
  }, [])

  // 全量事件池 —— 由 `data/events/store` 管，见那边的注释。
  //
  // 第七十九轮之后这里改成"读仓库"而不是"读常量数组"：
  //   1. 开局只需要 1628 年那一片，其余 2.3 MB 在后台补（`future.ts` 文件头写着账）；
  //   2. 数据补齐后要**换一份新数组**，下面的四个热路径每次都要重新取，
  //      否则闭包里抓着的是开局那一份 —— 表现就是"第二年一整个 1632 年播不出卡"。
  // 取引用本身是 O(1)（仓库内部只在补齐时重建一次），月度热路径没有新增分配。
  const allGameEvents = () => getGameEvents()

  /** 推断当前剧情线：优先使用玩家选择后持久化的剧情线，否则从历史事件反推 */
  const getCurrentStoryline = useCallback((): string | undefined => {
    if (currentStorylineRef.current) return currentStorylineRef.current
    const history = eventHistoryRef.current
    const events = allGameEvents()
    for (let i = history.length - 1; i >= Math.max(0, history.length - 8); i--) {
      const id = history[i]
      const ev = events.find(e => e.id === id)
      if (ev?.storyline) return ev.storyline
    }
    return undefined
  }, [])

  /**
   * 事件能不能抛给玩家：先过事件级条件，再过"至少有一个选项点得动"。
   *
   * 后半句在第十五轮之前是可以省的——那时候选项级 flag 门槛根本不参与判定
   * （`checkChoiceRequirement` 里只有一行「简化处理，假设所有 flag 都满足」），
   * 所以「全部选项都锁着」的事件不可能出现。现在它出现了，而且正是设计意图：
   * `historical_*_aftermath` 那一族分支事件，每个选项都要求上一事件对应分支写下的 flag。
   *
   * 不补这道筛子的后果不是"少一个事件"，是**卡死**：底部「进 下 月」在玩家作出选择
   * 之前一直是禁用的，而一屏不能点的选项里没有出路。
   * 判定用的是 UI 同一个函数（`utils/choiceRequirements`），所以"抛出来"与"点得动"
   * 不会因为两份实现而漂移。
   */
  const findAvailableEvent = useCallback((): GameEvent | null => {
    const available = allGameEvents()
      .filter(e => checkEventConditions(e, characterRef.current, gameStateRef.current))
      .filter(e => hasOpenChoice(e, characterRef.current, gameStateRef.current))
    return pickEvent(available, eventHistoryRef.current, getCurrentStoryline())
  }, [])

  const findAvailableEventWithState = useCallback((state: GameStateValues): GameEvent | null => {
    const available = allGameEvents()
      .filter(e => checkEventConditions(e, characterRef.current, state))
      .filter(e => hasOpenChoice(e, characterRef.current, state))
    return pickEvent(available, eventHistoryRef.current, getCurrentStoryline())
  }, [])

  const weightedPick = useCallback(<T extends { storyline?: string }>(pool: T[], activeStoryline?: string): T | null => {
    if (pool.length === 0) return null
    if (pool.length === 1) return pool[0]
    const currentLine = activeStoryline ?? currentStorylineRef.current
    const weights = pool.map(item => {
      if (!currentLine) return 1
      if (item.storyline === currentLine) return 6
      if (item.storyline && item.storyline.startsWith(currentLine)) return 3
      return 1
    })
    const total = weights.reduce((a, b) => a + b, 0)
    let r = Math.random() * total
    for (let i = 0; i < pool.length; i++) {
      r -= weights[i]
      if (r <= 0) return pool[i]
    }
    return pool[pool.length - 1]
  }, [])

  /**
   * 事件 id → 最后一次被选中的**月份**（state.turn）。冷却的唯一尺子。
   *
   * `EVENT_COOLDOWN_MONTHS` 的表头写的是「冷却期（月）」，可它原先只按 `eventHistory` 的
   * **条目距离**判定，而一个月会往 history 里追加 1~3 条（一条大事件 + 最多两个支线）。
   * 于是 gray 的 6 实际是 2~3 个月，emotion 的 12 实际是 4~6 个月 ——
   * 可重复支线比设计意图早一半以上就能重演。第十四轮把中官 / 体质 / 士绅的回升通道
   * 做成可重复 gray 之后，这个偏差直接表现成「同一次节礼在三个月里打点了两遍」，
   * 并被 tests/unit/engine.strictMode.test.ts 的「历史里不该有重复 id」抓到。
   *
   * 第十四轮起另外记了这张月份表，但当时保留了条目距离作为**同时生效**的门。
   * 第五十九轮量出这扇门的反作用：空月里 `eventHistory` 不再增长，条目距离就永远停在
   * 最后一次播放时的那一格 —— 一个月不播卡，距离只增加 0；一年不播，还是 0。
   * 实测（seed 6 / warden / 寒门）1644-05 到 1645-08 播完 18 张之后，
   * 1649-08 这一个月 `available` 有卡、`findAllEventsForState` 返回空，
   * 接着 276 个月一张也没有，直到年满七十被《寿终正寝》收走。
   * 所以条目距离**整条拆掉**：冷却只按月份判，空月里月份照走，锁不会越锁越死。
   *
   * 读档后这张表是空的（存档不记 turn 轨迹）。此时**不判冷却** ——
   * 旧存档已经把卡播过了，再用历史反推冷却只会把中晚年的存档整批锁死；
   * 月份记录缺失时，"不知道"应当按"没在冷却"处理，而不是按"刚刚播过"。
   *
   * crisis 类临界事件（`checkBoundary`）第十四轮之前根本不走这套判定，现在共用同一张表、
   * 同一份月份轨迹，因此这条 ref 也是那条路径的唯一记录处。
   */
  const lastTurnByIdRef = useRef<Map<string, number>>(new Map())

  /**
   * 当前事件刚摆上桌时的局面快照，供「重走人生」回到同一张卡。
   * 只在事件 id 变化时拍一次，不能在每次属性变化时覆盖 —— 否则快照会变成
   * 「选完之后」的局面，重选就等于把同一次抉择的收益再加一遍。
   */
  const endingRetryCheckpointRef = useRef<EndingRetryCheckpoint | null>(null)
  useEffect(() => {
    if (!currentEvent || !currentEvent.choices?.length) {
      endingRetryCheckpointRef.current = null
      return
    }
    endingRetryCheckpointRef.current = {
      event: currentEvent,
      character: JSON.parse(JSON.stringify(characterRef.current)),
      gameState: JSON.parse(JSON.stringify(gameStateRef.current)),
      eventHistory: [...eventHistoryRef.current],
      pendingEvents: [...pendingEventsRef.current],
      lastTurnById: new Map(lastTurnByIdRef.current),
      currentStoryline: currentStorylineRef.current,
      meritBonus: meritBonusRef.current,
      previousMeritScore: previousMeritScoreRef.current,
      meritScore: meritScoreRef.current,
      playerStats: { ...playerStatsRef.current },
      lifeRecords: [...lifeRecordsRef.current],
      identityType: identityTypeRef.current
    }
  }, [currentEvent?.id])

  const findAllEventsForState = useCallback((state: GameStateValues): GameEvent[] => {
    const history = eventHistoryRef.current
    // 与 findAvailableEvent 同一把尺子：事件级条件 + 「至少一个选项点得动」。
    // 放在这一步是因为只有过了条件的少数事件才需要算选项门，全池 400 条不必都算。
    const allEvents = allGameEvents()
    const eventById = new Map(allEvents.map(e => [e.id, e]))
    const available = allEvents
      .filter(e => checkEventConditions(e, characterRef.current, state))
      .filter(e => hasOpenChoice(e, characterRef.current, state))
    if (available.length === 0) return []

    const activeStoryline = getCurrentStoryline()

    // 已触发集合构建一次。
    //
    // 改造前：下面 4 处 `!history.includes(e.id)` 各自对最多 2000 个候选做一次线性扫描，
    // 而 history 一局能涨到 200+ 项 —— 单次推进要做几十万次字符串比较。
    // 改成 Set 之后全是 O(1) 查询，语义与原来完全一致。
    const seen = new Set(history)

    // 换皮事件互斥：`exclusiveGroup` 相同的卡，一局只发一次。
    // 必须从 eventHistory 反查（而不是只看 lastTurnById），这样读档后仍然认得旧局里
    // 已经发过的同组事件；否则读档清空冷却表，换皮卡会立刻再撞一次。
    const seenExclusiveGroups = new Set<string>()
    for (const id of history) {
      const group = eventById.get(id)?.exclusiveGroup
      if (group) seenExclusiveGroups.add(group)
    }
    const isExclusiveGroupBlocked = (e: GameEvent) =>
      !!e.exclusiveGroup && seenExclusiveGroups.has(e.exclusiveGroup)

    // 本局经历过的事件不再发第二次：包括 random / gray / character / national / faction。
    // 以前这几类是可重复池、按冷却月数重演；现在的口径和 historical / transition 一样，
    // 以 eventHistory 为唯一判据，读档后也不会因为 lastTurnById 为空而把旧卡重新发出来。
    const unseenOnly = (pool: GameEvent[]): GameEvent[] =>
      pool.filter(e => !seen.has(e.id) && !isExclusiveGroupBlocked(e))

    const results: GameEvent[] = []

    // 1. 历史大事件（一次性）
    //
    // `chain` 必须与 `historical` 同层。数据侧有 15 个 type='chain' 的事件
    // （新君登基 / 皮岛经营 / 松山之战 / 勤王末路 …，全在 src/data/events/historical/*.ts），
    // 它们带完整的年份 + 月份 + 出身 + flags 条件，是这个游戏的主线正文；
    // 但选择器此前只认 historical / transition / random / emotion / gray / character /
    // national / faction，从来没有 chain 这一支 —— 于是这 15 个事件在任何存档里
    // 都不可能被子选中，属于彻头彻尾的死内容。
    // 其中 002_danger / 020_crisis / 013_aftermath 这类续写事件本身带 flags.has 前置，
    // 只有玩家在前序事件里拿到对应标记后才会解锁，正好符合"接续"的设计意图。
    const historical = available.filter(
      e => (e.type === 'historical' || e.type === 'chain') && !seen.has(e.id)
    )

    // 2. 结局前奏先演
    //
    // 改造前前奏是 `historical` 的 else 分支：只有当这个月**没有**历史卡时才轮得到它。
    // 而 7 张 isPreEnding 前奏的年月（1643-09 / 1643-12 / 1644-01 / 1644-02 / 1644-03）
    // 全都排着历史卡，于是 256 局里 6 张前奏 0 次登场 —— 玩家永远看不到
    // 「决战前夜」「城破前夜」这些专门的过渡戏，直接从历史卡跳进结局。
    // 引擎本来就支持一个月多张卡（results[0] 进 currentEvent，其余进 pendingEvents，
    // 界面上用「进下一件」翻页），所以这里把前奏排在历史卡之前、同月一起发：
    // 1643-09《决战前夜》→《孙传庭殉国》，时序天然。
    // 1644-03 的配对要更小心：《煤山遗恨》问的是同一道"殉国/降/逃/藏"，
    // 走过《城破前夜》的人已经答过（见 historical/1644.ts 里那张卡的条件），
    // 它不会排在队列里 —— 三月只留前奏这一拍。
    const prelude = available.find(
      e => e.type === 'transition' && e.isPreEnding === true && !seen.has(e.id)
    )
    if (prelude) results.push(prelude)

    // 2.5 「过了这个月就再也见不到」的过渡卡，同月多发一张。
    //
    // 选择器按 historical → transition 分层，而历史卡几乎月月不断档，
    // 单月固定的一次性过渡卡整类被饿死：240 局实测 75 张过渡卡从未播出，
    // 其中 50 张只开一个月（「冬至祭天」1628-11 恰好撞上「阉党覆灭」11–12 月）。
    // 这类卡没有第二年 —— 错过不是"下次再来"，是永远看不到。
    //
    // 它只**追加**，不占别的槽位，也不改变历史卡在前、其余在后的次序：
    // 主戏照旧先演，末班车排在同一个月的队列里（「进下一件」翻页）。
    // 曾经试过让它顶掉「没有历史卡时的普通过渡补位」—— 结果 160 局医家线里
    // 《悬壶之念》0 次：那些过渡卡本来就靠这一格发牌。补位一个字不改。
    const lastChance = available.filter(
      e => e.type === 'transition' && !seen.has(e.id) && lastChanceThisMonth(e, state)
    )

    const pickedHistorical = weightedPick(historical, activeStoryline)
    if (pickedHistorical) {
      results.push(pickedHistorical)
    } else if (!prelude) {
      // 3. 没有历史卡也没有前奏时，才用普通过渡事件补位
      const transition = available.filter(e => e.type === 'transition' && !seen.has(e.id))
      const pickedTransition = weightedPick(transition, activeStoryline)
      if (pickedTransition) {
        results.push(pickedTransition)
      }
    }

    if (lastChance.length > 0) results.push(...lastChance)

    // 4. 若本月没有大事件/过渡事件，用随机事件填充（本局一次性）
    if (results.length === 0) {
      const random = unseenOnly(available.filter(e => e.type === 'random'))
      const pickedRandom = weightedPick(random, activeStoryline)
      if (pickedRandom) {
        results.push(pickedRandom)
      }
    }

    // 5. 支线事件：本局一次性，经历过的不再发
    const branchEmotion = unseenOnly(available.filter(e => e.type === 'emotion'))
    const branchOnce = branchRepeatableEventTypes.flatMap(type =>
      unseenOnly(available.filter(e => e.type === type))
    )
    const branchPool = [...branchEmotion, ...branchOnce]

    // 按剧情线加权的无放回抽样，最多 2 个
    const branchWeighted = branchPool.map(e => ({
      e,
      w: activeStoryline && e.storyline === activeStoryline ? 4 : 1
    }))
    const branchSelected: GameEvent[] = []
    const selectedExclusiveGroups = new Set<string>()
    const remaining = [...branchWeighted]
    while (branchSelected.length < 2 && remaining.length > 0) {
      const total = remaining.reduce((a, b) => a + b.w, 0)
      let r = Math.random() * total
      let selectedIndex = -1
      for (let i = 0; i < remaining.length; i++) {
        r -= remaining[i].w
        if (r <= 0) {
          selectedIndex = i
          break
        }
      }
      if (selectedIndex === -1) selectedIndex = remaining.length - 1
      const candidate = remaining[selectedIndex].e
      // 同一批里也可能同时抽到两张换皮卡：前一张已选中时，后一张直接丢掉。
      if (candidate.exclusiveGroup && selectedExclusiveGroups.has(candidate.exclusiveGroup)) {
        remaining.splice(selectedIndex, 1)
        continue
      }
      branchSelected.push(candidate)
      if (candidate.exclusiveGroup) selectedExclusiveGroups.add(candidate.exclusiveGroup)
      remaining.splice(selectedIndex, 1)
    }
    results.push(...branchSelected)

    // 去重并过滤掉已经在本月结果中的事件
    const picked = results.filter((e, i, arr) => arr.findIndex(x => x.id === e.id) === i)
    // 记下本月真正发给玩家的这些事件（含支线）发生在哪一格月份上。
    // 三个调用点都在「拿到非空结果就 break / 就使用」的路径上，所以这里不会给
    // 从未发出的事件记冷却；重复调用只会把同一个 id 写回同一个 turn，是幂等的。
    for (const e of picked) lastTurnByIdRef.current.set(e.id, state.turn)
    return picked
  }, [getCurrentStoryline, weightedPick])

  const addLifeRecord = useCallback((record: Omit<LifeRecord, 'id'>) => {
    const newRecord: LifeRecord = {
      ...record,
      id: `record_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
    }
    setLifeRecords(prev => [...prev, newRecord])
  }, [])

  const getEndingType = useCallback((event?: GameEvent | null): 'legendary' | 'good' | 'normal' | 'bad' | 'tragic' => {
    const attrs = characterRef.current.attributes
    const hidden = characterRef.current.hidden
    const state = gameStateRef.current

    if (event) {
      const eventId = event.id
      const endingTitle = event.title

      const isLegendary = characterRef.current.rank === '正一品·太师' &&
        state.民望 >= 80 &&
        state.圣眷 >= 70 &&
        hidden.道德值 >= 70 &&
        attrs.理政 >= 70

      if (isLegendary) return 'legendary'

      const isRetire = eventId.includes('retire') || endingTitle.includes('归隐') || endingTitle.includes('辞官')
      if (isRetire && hidden.道德值 >= 70 && state.民望 >= 60) return 'good'

      const isDeath = eventId.includes('death') || endingTitle.includes('病逝') || endingTitle.includes('油尽灯枯')
      if (isDeath && hidden.道德值 >= 60) return 'good'

      if (eventId.includes('demotion') || endingTitle.includes('革职') || endingTitle.includes('庶民')) return 'bad'

      if (eventId.includes('emperor') || eventId.includes('moral') || endingTitle.includes('众叛亲离')) return 'tragic'
    }

    const checkTrigger = (): string | null => {
      if (attrs.财帛 <= 0) return '财帛'
      if (attrs.体质 <= 0) return '体质'
      if (state.圣眷 <= 0) return '圣眷'
      if (state.中官 <= 0) return '中官'
      if (state.清议 <= 0) return '清议'
      if (state.士绅 <= 0) return '士绅'
      if (state.民望 <= 0) return '民望'
      if (attrs.文韬 <= 0) return '文韬'
      if (attrs.理政 <= 0) return '理政'
      if (attrs.武略 <= 0) return '武略'
      if (hidden.道德值 <= 0) return '道德值'
      return null
    }

    const triggerAttr = checkTrigger()

    if (triggerAttr === '道德值') return 'tragic'
    if (triggerAttr === '圣眷') return 'bad'
    if (triggerAttr) return 'normal'

    return 'normal'
  }, [])

  const checkAchievements = useCallback((hasEnded?: boolean, endingType?: string) => {
    // 卸载后的延时回调不许再写模块级成就单例（见 engineMountedRef）
    if (!engineMountedRef.current) return
    const stats = playerStatsRef.current
    const ctx: AchievementContext = {
      attributes: characterRef.current.attributes,
      gameState: gameStateRef.current,
      characterRank: characterRef.current.rank,
      eventHistory: eventHistoryRef.current,
      hasEnded: hasEnded,
      endingType: endingType,
      // 出身（noble_climb 成就需要按出身判定）
      origin: characterRef.current.origin,
      // 升迁 / 贬官次数直接读角色对象上的累计值（存档里也在角色身上，无需额外持久化）
      promotionCount: characterRef.current.promotionCount ?? 0,
      demotionCount: characterRef.current.demotionCount ?? 0,
      // 以下计数来自局内统计（随存档持久化）
      luckyStreak: stats.luckyStreak,
      unluckyStreak: stats.unluckyStreak,
      firstChoiceCount: stats.firstChoiceCount,
      // 来自「听天由命」按钮（EventDisplay.handleRandomChoice）
      randomChoiceCount: stats.randomChoiceCount,
      undoCount: stats.undoCount,
      saveCount: stats.saveCount,
      // 当前存档内已解锁的成就。「结局收藏」类成就必须靠它统计**跨局**解锁的结局数，
      // 而不是靠 eventHistory（那是单局流水，一局只会走到一个结局）。
      unlockedAchievements: loadAchievements().unlocked
    }
    const newlyUnlocked = checkAndUnlockAchievements(ctx)
    // 成就解锁后不再弹出弹窗，仅在后台记录
    void newlyUnlocked
  }, [])

  const handleGameOver = useCallback((event?: GameEvent) => {
    const endingType = getEndingType(event)
    checkAchievements(true, endingType)
    if (event) {
      setEventHistory(prev => prev.includes(event.id) ? prev : [...prev, event.id])
      triggerEndingAchievements(event)
      const bio = generateBiography(characterRef.current, gameStateRef.current, event, lifeRecordsRef.current)
      setBiography(bio)
    }
    setIsGameOver(true)
  }, [])

  const handleChoice = useCallback((choice: EventChoice, opts?: { random?: boolean; skipResignConfirm?: boolean }) => {
    const currentCharacter = characterRef.current
    const currentGameState = gameStateRef.current
    const currentEvent = currentEventRef.current
    const currentEventHistory = eventHistoryRef.current

    const snapshotChar = JSON.parse(JSON.stringify(currentCharacter))
    const snapshotState = JSON.parse(JSON.stringify(currentGameState))
    // 这些必须在**任何统计计数之前**取，而不是等到 push 的时候取：
    // 下面的 firstChoiceCount / randomChoiceCount / 连击数都会同步改写 playerStatsRef，
    // 到 setUndoHistory 那一步 ref 已经带着本次抉择的痕迹了，快照会变成「事后」而非「事前」。
    const snapshotStats: PlayerStats = { ...playerStatsRef.current }
    const snapshotLifeRecords = [...lifeRecordsRef.current]
    const snapshotPendingEvents = [...pendingEventsRef.current]
    const snapshotStoryline = currentStorylineRef.current
    const snapshotMeritBonus = meritBonusRef.current

    let newAttrs = { ...currentCharacter.attributes }

    if (choice.staminaCost && choice.staminaCost > 0) {
      const capped = capDamage(newAttrs.体质, -choice.staminaCost)
      newAttrs.体质 = Math.round(Math.max(0, newAttrs.体质 + capped))
    }

    if (choice.staminaBonus && choice.staminaBonus > 0) {
      const bounds = ATTR_BOUNDS.体质
      newAttrs.体质 = Math.max(bounds.min, Math.min(bounds.max, newAttrs.体质 + choice.staminaBonus))
    }

    if (choice.effects.attributes) {
      for (const [key, value] of Object.entries(choice.effects.attributes)) {
        const mappedKey = ATTR_MAP[key] || key
        const attrKey = mappedKey as keyof Attributes
        const bounds = ATTR_BOUNDS[attrKey] || { min: 0, max: 150 }
        // 难度只放大「获得」。此前正负都乘，简单模式罚得更重、困难模式罚得更轻，
        // 与设置页写的「属性获得更容易 / 更难」正好相反。
        // 最后取整：1.5 倍会把 3 变成 4.5，属性面板没有小数位。
        const difficultyAdjusted = value > 0
          ? value * difficultyConfigRef.current.attributeMultiplier
          : value * difficultyConfigRef.current.lossMultiplier
        const adjustedValue = Math.round(
          applyOriginModifier(currentCharacter.origin, mappedKey, difficultyAdjusted)
        )
        const cappedValue = capDamage(newAttrs[attrKey] || 0, adjustedValue)
        newAttrs[attrKey] = Math.round(Math.max(bounds.min, Math.min(bounds.max, (newAttrs[attrKey] || 0) + cappedValue)))
      }
    }

    let newStateVals = { ...currentGameState }
    if (choice.effects.gameState) {
      const isFugitive = !!currentCharacter.flags?.includes(FUGITIVE_FLAG)
      for (const [key, value] of Object.entries(choice.effects.gameState)) {
        const mappedKey = STATE_MAP[key] || key
        const stateKey = mappedKey as keyof GameStateValues
        if (stateKey === 'currentYear' || stateKey === 'currentMonth' || stateKey === 'turn') continue
        // 印信已经留在案上的人不再领朝廷的恩。
        // 第二十六轮第一次装这条时量出来的是"机制成立、格子做死"（结案 1→0），于是回滚。
        // 那句话到第二十七轮才被推翻 —— 错在量具不在闸：旧画像（`vanish`）给 财帛/欲望 打负分，
        // 而年窗内 159 条零门下坡里最陡的那一批恰恰同时发钱发欲望，道德 永远压在门槛之上，
        // 圣眷 挡不挡路根本看不见。换掉画像（`fugitive`）之后只动这一行重测，同种子 40 局：
        // 门开 5 月 → 11 月，结案 5 局 → 8 局，带票之后 圣眷 上涨 988（共 2471 月）→ 0（共 2279 月），
        // 逃后年窗内关门的差池从 圣眷>15×353 换成 道德>30×240 · 体质<25×129 —— 闸把 圣眷 这一整条
        // 拿掉了，剩下两条是这一格自己声明的代价（弃官南还自带 财帛−70），不该由引擎代消。
        // 控制组 `vanish` 的结案两版都是 4，第廿四轮那批读数没有被动到。
        // 逐月读数与断言见 `tests/unit/simulation.fugitiveGate.test.ts`。
        if (isFugitive && stateKey === '圣眷' && value > 0) continue
        const currentVal = (newStateVals[stateKey] as number) || 0
        const difficultyAdjusted = value < 0 ? value * difficultyConfigRef.current.lossMultiplier : value
        const adjustedStateValue = Math.round(applyOriginStateModifier(currentCharacter.origin, mappedKey, difficultyAdjusted))
        const cappedStateValue = capDamage(currentVal, adjustedStateValue)
        newStateVals[stateKey] = Math.round(Math.max(0, Math.min(100, currentVal + cappedStateValue)))
      }
    }

    const attrsForCheck = { ...newAttrs } as Record<string, number>
    const stateForCheck = { ...newStateVals } as Record<string, number>
    const hiddenForCheck = { ...currentCharacter.hidden } as Record<string, number>

    // 辞官类结局的二次确认必须发生在**任何写入之前**。
    // 原先这段判定排在 setCharacter / addLifeRecord / 统计计数之后，只把
    // setGameState 挡在了后面 —— 于是「取消」会留下一个半应用的抉择：
    // 属性、隐藏属性、flags、生平记录、连击统计全部生效，唯独五方态度被丢掉；
    // 而玩家重新选一次又会把属性再加一遍。确认后走 handleChoice(skipResignConfirm)
    // 重放整条链路（含结局落账），取消则什么都不发生。
    if (choice.effects.special?.type === 'ending' && !opts?.skipResignConfirm && isResignEndingChoice(choice)) {
      setResignConfirmModal({
        isOpen: true,
        choice: choice,
        newStateVals: newStateVals,
        newAttrs: newAttrs
      })
      // null = 这次抉择还没有落账。EventDisplay 据此不画结算，取消后也不会留下
      // 一张“已经选过”的结果页。
      return null
    }

    // 结算面板 / 读屏播报要的是**实际落账值**，不是 choice.effects 里的声明值。
    // 属性已过难度倍率与出身修正、五方态度已过出身修正、隐藏属性已夹 0-100；
    // 这里在写入前把每一格的真实差值算出来，由 handleChoice 回传给 EventDisplay。
    const appliedEffects: AppliedChoiceEffects = {
      attributes: {},
      gameState: {},
      hidden: {}
    }
    for (const key of Object.keys(newAttrs) as Array<keyof Attributes>) {
      const delta = Math.round((newAttrs[key] ?? 0) - (currentCharacter.attributes[key] ?? 0))
      if (delta !== 0) appliedEffects.attributes[key] = delta
    }
    for (const key of Object.keys(newStateVals) as Array<keyof GameStateValues>) {
      if (key === 'currentYear' || key === 'currentMonth' || key === 'turn') continue
      const delta = Math.round(((newStateVals[key] as number) ?? 0) - ((currentGameState[key] as number) ?? 0))
      if (delta !== 0) appliedEffects.gameState[key] = delta
    }
    if (choice.effects.hidden) {
      const hiddenBase = normalizeHidden(currentCharacter.hidden)
      for (const [key, value] of Object.entries(choice.effects.hidden)) {
        if (!(key in HIDDEN_DEFAULTS)) {
          // 未知隐藏属性键：跳过而不是写入 NaN（NaN 会被 JSON 序列化成 null，
          // 并让条件判定在「永远通过」和「永远不通过」之间摇摆）
          console.warn('[effects] 未知的隐藏属性键，已忽略：', key)
          continue
        }
        const hiddenKey = key as keyof HiddenAttributes
        const adjustedValue = value < 0 ? value * difficultyConfigRef.current.lossMultiplier : value
        const cappedValue = capDamage(hiddenBase[hiddenKey], adjustedValue)
        const next = Math.round(Math.max(0, Math.min(100, hiddenBase[hiddenKey] + cappedValue)))
        const delta = Math.round(next - hiddenBase[hiddenKey])
        if (delta !== 0) appliedEffects.hidden[key] = delta
      }
    }

    // 归零警告是「最后一次通知」，不是「换一种死法」。
    // 玩家选了警告卡之后，保这一维回到难度对应的安全下限；只保这一击，
    // 下一张卡再把它打回 0，仍然照常结案。
    const warningKey = zeroWarningKeyOf(currentEvent?.id ?? '')
    // 潜逃者不再领朝廷的恩：圣眷警告也不能把他抬回去，
    // 否则「弃官南还」之后还能靠保底重新长圣眷，逻辑上说不通。
    const skipFugitiveGrace =
      warningKey === '圣眷' && !!currentCharacter.flags?.includes(FUGITIVE_FLAG)
    if (warningKey && !skipFugitiveGrace) {
      const floor = difficultyConfigRef.current.zeroRescueFloor
      if (warningKey in newAttrs) {
        const key = warningKey as keyof Attributes
        const next = Math.max(newAttrs[key] ?? 0, floor)
        if (next !== newAttrs[key]) {
          newAttrs[key] = next
          appliedEffects.attributes[warningKey] = next - (currentCharacter.attributes[key] ?? 0)
        }
      } else if (warningKey in newStateVals) {
        const key = warningKey as keyof GameStateValues
        const next = Math.max((newStateVals[key] as number) ?? 0, floor)
        if (next !== newStateVals[key]) {
          newStateVals[key] = next
          appliedEffects.gameState[warningKey] = next - ((currentGameState[key] as number) ?? 0)
        }
      } else if (warningKey === '道德值') {
        const hiddenBase = normalizeHidden(currentCharacter.hidden)
        const current = hiddenBase.道德值 + (appliedEffects.hidden.道德值 ?? 0)
        if (current < floor) {
          appliedEffects.hidden.道德值 = floor - hiddenBase.道德值
        }
      }
    }

    // ===== 成就统计（选项侧）=====

    // 「果断抉择」：本次选择是否为当前事件的第一个选项
    if (currentEvent?.choices[0]?.id === choice.id) {
      updatePlayerStats(prev => ({ ...prev, firstChoiceCount: prev.firstChoiceCount + 1 }))
    }

    // 「随心所欲」：本次选择是否来自「听天由命」随机挑选。
    // 这是 randomChoiceCount 的**唯一**自增点 —— 在 EventDisplay 加上那个入口之前，
    // 这个计数恒为 0，导致对应成就无法达成。
    if (opts?.random) {
      updatePlayerStats(prev => ({ ...prev, randomChoiceCount: prev.randomChoiceCount + 1 }))
    }

    // 「时来运转 / 屋漏偏逢雨」的「负面回合」定义：
    // 把本次选项**实际生效**的全部增量相加 ——
    //   属性五项差值（已含难度倍率、出身修正与上下限裁剪）、
    //   五方态度差值（已含出身修正与 0-100 裁剪）、
    //   隐藏属性声明增量（实际写入时另有 0-100 裁剪，这里按声明值近似）。
    // 总和 < 0 记为「负面回合」→ unluckyStreak+1 且 luckyStreak 清零；
    // 总和 >= 0 记为「非负面回合」→ luckyStreak+1 且 unluckyStreak 清零。
    const attrDelta = (Object.keys(newAttrs) as Array<keyof Attributes>)
      .reduce((sum, key) => sum + ((newAttrs[key] ?? 0) - (currentCharacter.attributes[key] ?? 0)), 0)
    const stateDelta = (Object.keys(newStateVals) as Array<keyof GameStateValues>)
      .reduce((sum, key) => {
        if (key === 'currentYear' || key === 'currentMonth' || key === 'turn') return sum
        return sum + (((newStateVals[key] as number) ?? 0) - ((currentGameState[key] as number) ?? 0))
      }, 0)
    const hiddenEffects = choice.effects.hidden as Record<string, number> | undefined
    const hiddenDelta = hiddenEffects
      ? Object.keys(hiddenEffects).reduce((sum, key) => sum + (hiddenEffects[key] ?? 0), 0)
      : 0
    const netEffect = attrDelta + stateDelta + hiddenDelta
    updatePlayerStats(prev => netEffect < 0
      ? { ...prev, unluckyStreak: prev.unluckyStreak + 1, luckyStreak: 0 }
      : { ...prev, luckyStreak: prev.luckyStreak + 1, unluckyStreak: 0 })

    setUndoHistory(prev => [...prev, {
      character: snapshotChar,
      gameState: snapshotState,
      eventHistory: [...currentEventHistory],
      lifeRecords: snapshotLifeRecords,
      playerStats: snapshotStats,
      pendingEvents: snapshotPendingEvents,
      currentStoryline: snapshotStoryline,
      meritBonus: snapshotMeritBonus
    }])

    setCharacter(prev => {
      const newChar = { ...prev }
      newChar.attributes = newAttrs

      const currentEventTitle = currentEvent?.title || '未知事件'
      const historyEntry = `${currentGameState.currentYear}年${currentGameState.currentMonth}月：${currentEventTitle} - ${choice.text}`
      newChar.history = [...newChar.history, historyEntry]

      if (choice.effects.hidden) {
        // 先规整：旧存档里可能缺键或是 NaN/null，直接相加会污染成 NaN。
        // 增量用上面算好的 appliedEffects.hidden（与结算面板同一份数），
        // 这样夹在上下限上的那部分也有一致的读数。
        newChar.hidden = normalizeHidden(newChar.hidden)
        for (const [key, delta] of Object.entries(appliedEffects.hidden)) {
          const hiddenKey = key as keyof HiddenAttributes
          newChar.hidden[hiddenKey] = Math.max(0, Math.min(100, newChar.hidden[hiddenKey] + delta))
        }
      }
      if (choice.effects.flags?.add) {
        newChar.flags = [...newChar.flags, ...choice.effects.flags.add.filter(f => !newChar.flags.includes(f))]
      }
      if (choice.effects.flags?.remove) {
        newChar.flags = newChar.flags.filter(f => !choice.effects.flags!.remove!.includes(f))
      }
      // 与 flags 同步维护「这段经历落在哪一个月」—— conditions.flags.since 只读它。
      // 移除时必须一起删：复婚、再中进士这类第二次发生的经历，若留着第一次的月份，
      // since 门算出来的是上一段的年纪。
      if (choice.effects.flags?.add || choice.effects.flags?.remove) {
        const turns = { ...(newChar.flagTurns || {}) }
        for (const f of choice.effects.flags?.add || []) {
          if (turns[f] === undefined) turns[f] = currentGameState.turn
        }
        for (const f of choice.effects.flags?.remove || []) delete turns[f]
        newChar.flagTurns = turns
      }

      // 宽限倒计时只累计“仍在警告带内”的月份。某维回到 warnAt 以上，
      // 就把它的警告计时推到本月；否则旧警告会在 30 月后继续处决一个已经恢复的局面。
      newChar.flagTurns = refreshZeroWarningCountdown(
        newChar.flags,
        newChar.flagTurns,
        { ...newAttrs, ...newStateVals, ...newChar.hidden },
        currentGameState.turn
      )

      const addedFlags = choice.effects.flags?.add || []
      const removedFlags = choice.effects.flags?.remove || []
      if (addedFlags.length > 0 || removedFlags.length > 0) {
        newChar.faction = { ...newChar.faction }
        let { 东林好感, 阉党好感, 立场, 党争烈度 } = newChar.faction

        for (const flag of addedFlags) {
          if (flag === '阉党路线') {
            阉党好感 = Math.min(100, 阉党好感 + 20)
            东林好感 = Math.max(0, 东林好感 - 15)
            立场 = '阉党'
            党争烈度 = Math.min(100, 党争烈度 + 10)
          } else if (flag === '复社成员' || flag === '东林死忠') {
            东林好感 = Math.min(100, 东林好感 + 20)
            阉党好感 = Math.max(0, 阉党好感 - 15)
            立场 = '东林'
            党争烈度 = Math.min(100, 党争烈度 + 8)
          } else if (flag === '叛徒') {
            if (立场 === '阉党') {
              东林好感 = Math.min(100, 东林好感 + 25)
              阉党好感 = Math.max(0, 阉党好感 - 30)
              立场 = '中间'
            }
          } else if (flag === '两面三刀') {
            党争烈度 = Math.min(100, 党争烈度 + 5)
          } else if (flag === '主和派') {
            阉党好感 = Math.min(100, 阉党好感 + 10)
            东林好感 = Math.max(0, 东林好感 - 10)
          }
        }

        for (const flag of removedFlags) {
          if (flag === '阉党路线') {
            阉党好感 = Math.max(0, 阉党好感 - 25)
            立场 = '中间'
          }
        }

        if (choice.effects.gameState) {
          if (choice.effects.gameState['清议'] && choice.effects.gameState['清议'] > 0) {
            东林好感 = Math.min(100, 东林好感 + Math.floor(choice.effects.gameState['清议'] / 2))
          }
          if (choice.effects.gameState['中官'] && choice.effects.gameState['中官'] > 0) {
            阉党好感 = Math.min(100, 阉党好感 + Math.floor(choice.effects.gameState['中官'] / 2))
          }
          if (choice.effects.gameState['清议'] && choice.effects.gameState['清议'] < 0) {
            东林好感 = Math.max(0, 东林好感 + Math.floor(choice.effects.gameState['清议'] / 2))
          }
          if (choice.effects.gameState['中官'] && choice.effects.gameState['中官'] < 0) {
            阉党好感 = Math.max(0, 阉党好感 + Math.floor(choice.effects.gameState['中官'] / 2))
          }
        }

        newChar.faction = { 东林好感, 阉党好感, 立场, 党争烈度 }
      }

      return newChar
    })

    addLifeRecord({
      year: currentGameState.currentYear,
      month: currentGameState.currentMonth,
      type: currentEvent?.type === 'historical' ? 'event' : 'choice',
      title: currentEvent?.title || '未知事件',
      description: choice.text,
      impact: choice.resultDescription || choice.result?.title,
      attributesChange: choice.effects.attributes,
      gameStateChange: choice.effects.gameState,
      hiddenChange: choice.effects.hidden,
      relatedEvent: currentEvent?.id
    })

    // 剧情线推进：优先采用选项显式指定的非 ordinary 剧情线；其次继承当前事件的非 ordinary 剧情线
    const explicitChoiceLine = choice.storyline && choice.storyline !== 'ordinary' ? choice.storyline : undefined
    const eventLine = currentEvent?.storyline && currentEvent.storyline !== 'ordinary' ? currentEvent.storyline : undefined
    const newStoryline = explicitChoiceLine || eventLine
    if (newStoryline && newStoryline !== currentStorylineRef.current) {
      currentStorylineRef.current = newStoryline
      setCurrentStoryline(newStoryline)
    }

    if (choice.effects.meritScore !== undefined) {
      const baseChange = choice.effects.meritScore
      const eventMultiplier = (currentEvent?.type === 'historical' || currentEvent?.type === 'ending') ? 2 : 1
      const finalChange = baseChange * eventMultiplier * difficultyConfigRef.current.meritScoreMultiplier

      // 记账到独立的 meritBonus（升迁 effect 会把它并进分数与判定标尺）。
      // 原先这里是 `setPreviousMeritScore(prev => prev + finalChange)`，
      // 而升迁 effect 结尾无条件用 adjustedScore 覆写 previousMeritScore，
      // 同一次抉择一定改属性 → 该 effect 立刻重跑 → 加分被冲掉，等于白加。
      if (finalChange !== 0) {
        setMeritBonus(prev => prev + finalChange)
        const changeText = finalChange > 0 ? `+${Math.round(finalChange)}` : `${Math.round(finalChange)}`
        setPromotionMessage(`政绩分变化：${changeText}`)
        setTimeout(() => setPromotionMessage(null), 2000)
      }
    }

    // 五方态度必须在结局分支**之前**落账。
    // 原先这段排在 ending 分支的 return 之后，于是所有带 special.type='ending' 的选项
    // 都会丢掉 gameState 增量：属性、隐藏属性、flags 已经写了，五方态度却停在原地，
    // 结局屏与史馆传略读到的是「改了一半」的局势。
    setGameState(prev => {
      const newState = { ...prev, ...newStateVals }
      if (newState.民望 !== undefined) {
        newState.民望 = Math.max(-100, Math.min(100, newState.民望))
      }
      if (newState.士绅 !== undefined) {
        newState.士绅 = Math.max(0, Math.min(100, newState.士绅))
      }
      if (newState.圣眷 !== undefined) {
        newState.圣眷 = Math.max(0, Math.min(100, newState.圣眷))
      }
      if (newState.中官 !== undefined) {
        newState.中官 = Math.max(0, Math.min(100, newState.中官))
      }
      return newState
    })

    if (choice.effects.special?.type === 'ending') {
      // 指定了 endingId：这一票当场定论，收进**那一格**结局，而不是用当前卡收笔。
      // 1644 的历史抉择（死守九门 / 守节不仕 / 开城投降 / 诈降反戈）排在《城破前夜》之后，
      // 前奏已写下 殉国报君，若只落 flag 等月份推进的边界判定，会被《殉国死节》抢先收走。
      // 这里与下方降临型结局对齐：清掉本月待处理队列（否则「继续」会拿普通卡盖掉结局屏），
      // 再把 currentEvent 换成目标格 —— GameOverScreen 读的就是 currentEvent。
      const targetId = choice.effects.special.endingId
      if (targetId) {
        const target = allEndingEvents.find(e => e.id === targetId)
        if (target) {
          pendingEventsRef.current = []
          setPendingEvents([])
          setCurrentEvent(target)
          handleGameOver(target)
          return appliedEffects
        }
      }
      // 辞官类结局已在函数开头完成确认（未确认时根本走不到这里），
      // 其余结局直接结算。
      handleGameOver(currentEvent ?? undefined)
      return appliedEffects
    }

    // 刚答完的那张卡本身就是「史馆请笔」时，跳过这一次判定。
    // 下面 params.flags 传的是**抉择前**的 character.flags（setCharacter 的更新函数还没跑），
    // 而这类卡的条件读的正是刚写下去的 `搁笔·<格名>`（notHas）—— 拿旧值判会当场把同一张卡
    // 再摆一次，玩家永远走不出这一格。
    // 没有顺手把 flags 也改成抉择后的值：那会让全部 flag 型结局提前一个月命中，是另一件事。
    if (!currentEvent?.declinable) {
      try {
        const params = {
          attributes: attrsForCheck,
          gameState: stateForCheck,
          hidden: hiddenForCheck,
          faction: currentCharacter.faction,
          flags: currentCharacter.flags,
          currentYear: currentGameState.currentYear,
          currentMonth: currentGameState.currentMonth,
          characterAge: currentCharacter.age,
          // conditions.flags.since（这段经历满几年）读它；老存档没这张表时缺项放行
          flagTurns: currentCharacter.flagTurns
        }

        const triggeredEvent = boundaryEventManager.checkByType(params, 'ending')

        if (triggeredEvent) {
          if (triggeredEvent.id === 'bankrupt') {
            setCurrentEvent(withEndingId(triggeredEvent.event))
            handleGameOver(withEndingId(triggeredEvent.event))
            return appliedEffects
          }
          // 结局卡必须吃掉本月剩下的待处理事件。不清队列的话，玩家点「继 续」时
          // `handleContinue` 会先弹队列里的普通卡，把这张结局卡直接盖掉；而降临型
          // 结局的窗口常常只有一个月（甲申国变 1644 年五月），盖掉就等于永远错过 ——
          // 错过之后没有任何一格还能收笔，人活到三千多年（§1.4 ㉛）。
          // `checkBoundary` 在月份推进时本来就是"命中即 return，本月普通事件不发"，
          // 这里与它对齐。
          //
          // 请笔卡是例外（§1.4 54）：它不结案，玩家拒了笔还要接着过这个月，
          // 队列必须原样留着 —— 清掉就是把当月历史卡与末班车一起吞了。
          if (!triggeredEvent.event.declinable) {
            pendingEventsRef.current = []
            setPendingEvents([])
          }
          setCurrentEvent(triggeredEvent.event)
        }
      } catch (e) {
        console.error('handleChoice boundary check error:', e)
      }
    }

    return appliedEffects
  }, [])

  const checkBoundary = useCallback((): GameEvent | null => {
    try {
      const currentCharacter = characterRef.current
      const currentGameState = gameStateRef.current
      const currentEvent = currentEventRef.current

      if (!currentCharacter?.attributes || !currentGameState) return null
      if (currentEvent?.id?.startsWith('boundary_')) return null

      const params = {
        attributes: { ...currentCharacter.attributes } as Record<string, number>,
        // gameState 里必须带上 turn。wrapBatchAsBoundaryEvents 会给每个叙事结局
        // 注入 `gameState.turn >= 36` 这道「不许开局秒结束」的兜底门，
        // 而 checkLegacyObj 取值是 `src[key] ?? 0` —— 不带 turn 就等于 turn=0，
        // 于是这条注入把所有结局都判成「还没玩满 3 年」，
        // 本函数（推进月份时的边界检查）永远不可能触发任何结局。
        gameState: { 圣眷: currentGameState.圣眷, 中官: currentGameState.中官, 清议: currentGameState.清议, 士绅: currentGameState.士绅, 民望: currentGameState.民望, 国势: currentGameState.国势, turn: currentGameState.turn },
        hidden: { ...currentCharacter.hidden } as Record<string, number>,
        faction: currentCharacter.faction,
        flags: currentCharacter.flags,
        currentYear: currentGameState.currentYear,
        currentMonth: currentGameState.currentMonth,
        // 年岁门（conditions.age）读的正是这个 —— 《寿终正寝》那一格靠它收熬过
        // 全部年窗的人；不带这个键，年龄门会被 compiler 按 0 判成恒假（§1.4 ㉟）。
        characterAge: currentCharacter.age,
        // 难度化宽限：史话 24 / 标准 18 / 铁人 12。边界判据缺省时回落到全局默认。
        thresholdGraceTurns: difficultyConfigRef.current.zeroGraceTurns,
        // 时长门（conditions.flags.since）读它 —— 结局格上「守了三年孤城」这类判据
        // 问的是经历落下多久，不是公元几年；不带这张表，缺项按放行。
        flagTurns: currentCharacter.flagTurns
      }

      const triggeredEvent = boundaryEventManager.checkByType(params, 'ending')
      if (triggeredEvent) {
        if (triggeredEvent.id === 'bankrupt') {
          setCurrentEvent(withEndingId(triggeredEvent.event))
          handleGameOver(withEndingId(triggeredEvent.event))
          return triggeredEvent.event
        }
        // 「史馆请笔」（§1.4 ⑬）：善终类结局命中时只把卡摆上桌，不替玩家结案。
        // 收笔与否由玩家在卡上选 —— 点【搁笔】就带着这个身份继续走到甲申之变。
        // 第七十六轮起它**不再吃掉当月发牌**：拒笔之后这一个月照样要过，
        // 把当月历史卡与末班车整批吞掉，等于用一张可拒绝的邀请换走了玩家的一个月
        // （§1.4 54）。降临型结局与危机照旧命中即 return —— 那些是真的没有下个月。
        if (triggeredEvent.event.declinable) {
          setCurrentEvent(triggeredEvent.event)
          return triggeredEvent.event
        }
        setCurrentEvent(triggeredEvent.event)
        handleGameOver(triggeredEvent.event)
        return triggeredEvent.event
      }

      // crisis 类临界事件此前**只在挂载 effect 里查过一次**，而那个 effect 带一次性守卫、
      // 整个生命周期只跑一次。于是这类事件成了死内容：玩家只有在开局那一瞬间就已经
      // 满足条件时才可能遇到，「重病缠身」之类在游戏中途永远触发不了。
      // 这里补上同一条检查，概率门与挂载路径共用 CRISIS_EVENT_PROBABILITY。
      const crisisEvent = boundaryEventManager.checkByType(params, 'crisis')
      if (crisisEvent) {
        if (crisisEventMayShow(crisisEvent.id, crisisEvent.event, currentGameState.turn, lastTurnByIdRef.current, new Set(eventHistoryRef.current))) {
          // 记进月份轨迹，同时把危机卡写进事件历史：这张卡走的是边界路径，
          // 不会经过 findAllEventsForState 的「发牌即入历史」，漏记就会在几个月后重演。
          lastTurnByIdRef.current.set(crisisEvent.event.id, currentGameState.turn)
          if (!eventHistoryRef.current.includes(crisisEvent.event.id)) {
            const nextHistory = [...eventHistoryRef.current, crisisEvent.event.id]
            eventHistoryRef.current = nextHistory
            setEventHistory(nextHistory)
          }
          setCurrentEvent(crisisEvent.event)
          return crisisEvent.event
        }
      }
    } catch (e) {
      console.error('checkBoundary error:', e)
    }
    return null
  }, [])

  const handleNextMonth = useCallback(() => {
    // 首帧发牌之前不许推进（见 engineReadyRef 的声明处）。
    if (!engineReadyRef.current) return

    // 同步的重入闸门。isProcessing 是 state，要等渲染后才由 effect 回写进 ref，
    // 而真正的推进排在 300ms 定时器里 —— 双击或连按 Space 时两次调用都落在
    // 同一次 flush 之前，state 与 ref 都还是旧值，于是 turn +2、age += 2/12、
    // 两批事件 id 各写一次历史、pendingEvents 被第二次覆盖。
    // ActionBar 那边又把 isProcessing 当成「可点」，所以按钮在这 300ms 里根本不禁用。
    if (advanceInFlightRef.current) return

    // ── 跨年数据闸门 ────────────────────────────────────────────────────
    // 开局只装了 1628 年那一片（见 data/events/store.ts）。如果此刻正要从
    // 12 月跨进下一年，而下一年的数据还没补齐，**绝不能让下面那段空月跳过跑起来**：
    // 它会在"候选池里没有那一年的事件"的情况下连跳最多 24 个月，
    // 表现是玩家点一下【进下月】，屏幕上的年份直接飞过一两年 —— 而且无声。
    const nextYearIfAdvance = gameStateRef.current.currentMonth >= 12
      ? gameStateRef.current.currentYear + 1
      : gameStateRef.current.currentYear
    if (!eventDataCovers(nextYearIfAdvance)) {
      setIsProcessing(true)
      setAwaitingEventData(true)
      // 闸门期间不放行重入，但要允许数据到了以后重新进来
      advanceInFlightRef.current = false
      let attempt = 0
      const resumeWhenReady = (): void => {
        whenEventDataReady().then(() => {
          if (eventDataCovers(nextYearIfAdvance)) {
            setAwaitingEventData(false)
            setIsProcessing(false)
            advanceRef.current?.()
            return
          }
          // 还是没到 —— 说明分片真的拉不下来（离线、CDN 抖）。隔 1.5 秒再试，最多 5 次。
          // **不在这里放行**：放行就等于让"空月连跳"把年份推过去，静默改档比卡住更坏。
          if (++attempt < 5) {
            window.setTimeout(resumeWhenReady, 1500)
          } else {
            console.error('[事件数据] 跨年所需分片连续 5 次加载失败，已停在此月，刷新页面可重试')
          }
        })
      }
      resumeWhenReady()
      return
    }
    advanceInFlightRef.current = true

    setIsProcessing(true)
    setUndoHistory([])

    // ── 纯计算部分 ──────────────────────────────────────────────────────
    // 这一整段必须在 setState 更新函数**之外**执行。
    //
    // 早先它写在 `setGameState(prev => {...})` 的更新函数里，而那个更新函数还顺手做了
    // 增龄、排 300ms 定时器、改事件历史这些**副作用**。React 的更新函数必须是纯的：
    // StrictMode 在开发构建下会重复调用它来暴露不纯的代码，并发渲染下也可能重放。
    // 一旦被重放，那些副作用就各执行两遍 —— 事件 id 重复写进历史、年龄被加两次、
    // 两个定时器互相抢事件。有回归测试盯着（tests/unit/engine.strictMode.test.ts）。
    //
    // 现在改为「先从 gameStateRef 同步算出结果 → 一次性 setGameState → 再做副作用」。
    const prev = gameStateRef.current
    let newState = { ...prev }
    let allEvents: GameEvent[] = []
    let skippedMonths = 0
    const maxSkip = 12
    // 本次推进跨过了几个"正月"，用来结算岁俸（见下方 setCharacter）
    let newYearTicks = 0

    // 连续跳过空月，直到找到事件或达到上限，避免玩家反复点击继续
    while (skippedMonths < maxSkip) {
      let nextMonth = newState.currentMonth + 1
      let nextYear = newState.currentYear

      if (nextMonth > 12) {
        nextMonth = 1
        nextYear++
        newYearTicks++
      }

      const current国势 = newState.国势 ?? 75
      let 国势Decay = 0
      const decayMultiplier = difficultyConfigRef.current.countryPowerDecay
      if (nextYear >= 1636) {
        国势Decay = -1 * decayMultiplier
      }
      if (nextYear >= 1640) {
        国势Decay = -2 * decayMultiplier
      }
      if (nextYear >= 1643) {
        国势Decay = -3 * decayMultiplier
      }

      newState = {
        ...newState,
        currentMonth: nextMonth,
        currentYear: nextYear,
        turn: newState.turn + 1,
        国势: Math.max(0, Math.min(100, current国势 + 国势Decay))
      }

      allEvents = findAllEventsForState(newState)
      skippedMonths++
      if (allEvents.length > 0) break
    }

    setGameState(newState)

    // ── 副作用部分：每次调用只执行一次 ────────────────────────────────
    const isFleeing = !!characterRef.current.flags?.includes(FUGITIVE_FLAG)
    const stipend = newYearTicks > 0 ? annualIncomeFor(characterRef.current.rank, isFleeing) : 0
    if (stipend > 0) {
      // 俸银要留痕。第十一轮的教训就是"归零无声"——数值变了而屏幕上什么都没有，
      // 玩家只能事后猜。进项同样不该是暗账：史馆《生平》里要能查到哪一年领了多少。
      // 南还那年不能写成"任职某某照例支领" —— 印信已经留在案上了（见 annualIncomeFor）。
      addLifeRecord({
        year: newState.currentYear,
        month: 1,
        type: 'choice',
        title: isFleeing ? '祖产·幕馆' : '支领岁俸',
        description: isFleeing
          ? `新岁寓居他乡，卖祖产、幕馆束脩得${stipend}两，不足以养家，仅免断炊。`
          : `新岁任职${characterRef.current.rank}，照例支领俸银${stipend}两。`,
        attributesChange: { 财帛: stipend }
      })
    }
    setCharacter(prevChar => {
      const aged = { ...prevChar, age: prevChar.age + skippedMonths / 12 }
      let next = aged
      if (stipend > 0) {
        const bounds = ATTR_BOUNDS.财帛
        next = {
          ...aged,
          attributes: {
            ...aged.attributes,
            财帛: Math.max(bounds.min, Math.min(bounds.max, aged.attributes.财帛 + stipend))
          }
        }
      }
      // 每月也刷新一次：玩家可能整月不点抉择，但这一维已经回到警告线以上。
      // 只在仍有旧警告 flag 时推进计时；没有警告的维度不受影响。
      next.flagTurns = refreshZeroWarningCountdown(
        next.flags,
        next.flagTurns,
        { ...next.attributes, ...newState, ...normalizeHidden(next.hidden) },
        newState.turn
      )
      return next
    })

    monthAdvanceTimerRef.current = window.setTimeout(() => {
      monthAdvanceTimerRef.current = null
      // 卸载后不再发牌、不再判定成就（见 engineMountedRef）
      if (!engineMountedRef.current) return
      advanceInFlightRef.current = false
      const boundary = checkBoundary()
      if (boundary) {
        // 请笔卡只是"邀请"，不是"降临"：玩家拒了笔还要过完这一个月，
        // 所以当月的普通事件不许被它吃掉（§1.4 54）。队列照发，卡先演。
        if (boundary.declinable && allEvents.length > 0) {
          setPendingEvents(allEvents)
          setEventHistory(prevHistory => [...prevHistory, ...allEvents.map(e => e.id)])
          setIsProcessing(false)
          checkAchievements()
          return
        }
        setIsProcessing(false)
        return
      }
      if (allEvents.length > 0) {
        setCurrentEvent(allEvents[0])
        setPendingEvents(allEvents.slice(1))
        setEventHistory(prevHistory => [...prevHistory, ...allEvents.map(e => e.id)])
      } else {
        setCurrentEvent(null)
      }
      setIsProcessing(false)
      checkAchievements()
    }, 300)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 跨年闸门用到的"再叫一次"入口（见 handleNextMonth 顶部的数据闸门）
  advanceRef.current = handleNextMonth

  const handleContinue = useCallback(() => {
    const currentPending = pendingEventsRef.current
    if (currentPending.length > 0) {
      // 第五十七轮：同月队列是按**月初**的状态排好的，而前奏的抉择会改写状态。
      // 《城破前夜》选了【出家】之后，《煤山遗恨》还在队列里问同一道
      // "殉国 / 投降 / 逃 / 藏" —— 再点一次就会在身上同时挂 出家+和尚 与 殉国报君
      // 两张互斥的票，两个结局都收不了，人一路活到七十岁（实测 缙绅/warden/seed1）。
      // 出队之前用**现在**的状态再筛一遍：事件条件不成立、或所有选项都关死的卡直接丢掉，
      // 与 `findAllEventsForState` 的那把尺子（`checkEventConditions` + `hasOpenChoice`）同源。
      //
      // 只在**前奏之后**做这一步：普通月份里历史卡与支线同月并排是常态，
      // 每次抉择都重筛会连带丢掉"抉择前合法、抉择后巧合不合法"的支线，
      // 把整局的发牌随机流往后推（实测 寒门/warden/seed1 的结局从 1644 挪到 1636）。
      // 前奏是引擎自己插进当月队列的那一张，只有它需要这道"抉择后的复核"。
      const valid = currentEventRef.current?.isPreEnding
        ? currentPending.filter(e =>
            checkEventConditions(e, characterRef.current, gameStateRef.current) &&
            hasOpenChoice(e, characterRef.current, gameStateRef.current)
          )
        : currentPending
      if (valid.length > 0) {
        const [next, ...rest] = valid
        pendingEventsRef.current = rest
        setCurrentEvent(next)
        setPendingEvents(rest)
        return
      }
      pendingEventsRef.current = []
      setPendingEvents([])
    }

    // 当前月份事件已处理完，直接进入下月，不再显示空事件界面
    handleNextMonth()
  }, [handleNextMonth])

  const handleUndo = useCallback(() => {
    const history = undoHistoryRef.current
    if (history.length === 0) return
    const snapshot = history[history.length - 1]
    // 先整体回到抉择前，再单独把「悔棋」这一次计数加回去 ——
    // 顺序反过来会被快照覆写，undoCount 恒为 0，「谨慎行事」成就永远达不成。
    setCharacter({ ...snapshot.character })
    setGameState(snapshot.gameState)
    setEventHistory(snapshot.eventHistory)
    setLifeRecords([...snapshot.lifeRecords])
    setPendingEvents([...snapshot.pendingEvents])
    setMeritBonus(snapshot.meritBonus)
    meritBonusRef.current = snapshot.meritBonus
    currentStorylineRef.current = snapshot.currentStoryline
    setCurrentStoryline(snapshot.currentStoryline)
    const restoredStats: PlayerStats = { ...snapshot.playerStats, undoCount: snapshot.playerStats.undoCount + 1 }
    playerStatsRef.current = restoredStats
    setPlayerStats(restoredStats)
    setUndoHistory(prev => prev.slice(0, -1))
  }, [])

  /**
   * 打开「存档槽」弹窗。
   * 注意：这里不写盘，真正的写入在 handleSaveToSlot —— 因此手动存档计数
   * （PlayerStats.saveCount）也只加在 handleSaveToSlot 里。
   */
  const handleSave = useCallback(() => {
    setSaveSlotsMode('save')
    setIsSaveSlotsOpen(true)
  }, [])

  const handleSaveToSlot = useCallback((slotId: number) => {
    const currentCharacter = characterRef.current
    const currentGameState = gameStateRef.current
    const currentEventHistory = eventHistoryRef.current
    const currentLifeRecords = lifeRecordsRef.current
    const charForSave = { ...currentCharacter }
    // 「习惯性存档」成就：手动存档计数（自动存档不计入）。
    // 先把本次存档算进去，写盘成功后才落到内存 —— 写失败（配额不足）不虚增。
    const statsForSave: PlayerStats = {
      ...playerStatsRef.current,
      saveCount: playerStatsRef.current.saveCount + 1
    }
    // 必须和自动存档写入同一组字段：事件 id 在下月时就已经进了 eventHistory，
    // 若存档不带 currentEvent / pendingEvents，读档后该事件不会重放，
    // 玩家会永久错过一个已经「消耗掉」的事件（早期手动存档就存在这个问题）。
    const saveData: SaveData = {
      character: charForSave as any,
      gameState: currentGameState,
      eventHistory: currentEventHistory,
      currentEventId: currentEventRef.current?.id || null,
      currentEvent: currentEventRef.current || null,
      pendingEvents: pendingEventsRef.current,
      origin,
      degree,
      playerName: currentCharacter.name || playerName || '',
      identityType: identityTypeRef.current,
      lifeRecords: currentLifeRecords,
      savedAt: new Date().toISOString(),
      // 用 getTotalPlayTime() 而不是 playTime state：后者最多滞后一个心跳周期
      playTime: getTotalPlayTime(),
      achievements: loadAchievements(),
      difficulty,
      currentStoryline: currentStorylineRef.current,
      stats: statsForSave,
      meritBonus: meritBonusRef.current,
      retriedEndingEventIds: retriedEndingEventIdsRef.current
    }
    const ok = saveSaveSlot(slotId, saveData)
    if (ok) {
      playerStatsRef.current = statsForSave
      setPlayerStats(statsForSave)
      // 顺手推到云端（未登录/静态部署时 no-op，绝不阻塞或打断游戏）
      void syncSaveSlotToCloud(slotId, saveData)
    }
    setIsSaveSlotsOpen(false)
    if (ok) {
      setSaveNotification({
        isOpen: true,
        message: '存档成功',
        subMessage: `${currentCharacter.name || '无名氏'} · ${currentGameState.currentYear}年${currentGameState.currentMonth}月 · ${currentCharacter.rank}`
      })
    } else {
      setSaveNotification({
        isOpen: true,
        message: '存档失败',
        subMessage: 'localStorage 写入异常，请检查浏览器存储空间或隐私模式设置'
      })
    }
  }, [origin, degree, playerName, difficulty, getTotalPlayTime])

  const handleLoadFromSlot = useCallback((slotId: number) => {
    const saveData = loadSaveSlot(slotId)
    if (saveData) {
      setIsSaveSlotsOpen(false)
      if (onReturnToMenuRef.current) {
        onReturnToMenuRef.current()
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('loadSave', { detail: saveData }))
        }, 100)
      }
    }
  }, [])

  /**
   * 「重走人生」：回到触发结局的那张事件卡，允许同一事件重选一次。
   *
   * 和 handleRestart 的整局重开是两件事：
   *   - handleRestart 是彻底新开一局（死亡结局 / 生平回顾的「重新开始」）；
   *   - 本函数只回滚到当前结局事件的抉择前快照，保留姓名、年号、履历与已走过的月份。
   * 同一事件只要重选过一次，就会记进 retriedEndingEventIds；若这次仍是死路，
   * 结局屏拿到的 canRetryEnding 为 false，按钮锁定。
   */
  const handleRetryEnding = useCallback((): boolean => {
    const event = currentEventRef.current
    const checkpoint = endingRetryCheckpointRef.current
    if (!event || !checkpoint || checkpoint.event.id !== event.id) return false
    if (!event.choices?.length) return false
    if (retriedEndingEventIdsRef.current.includes(event.id)) return false

    const nextRetried = [...retriedEndingEventIdsRef.current, event.id]
    retriedEndingEventIdsRef.current = nextRetried
    setRetriedEndingEventIds(nextRetried)

    const restoredCharacter: Character = JSON.parse(JSON.stringify(checkpoint.character))
    const restoredState: GameStateValues = JSON.parse(JSON.stringify(checkpoint.gameState))
    const restoredHistory = [...checkpoint.eventHistory]
    const restoredPending = [...checkpoint.pendingEvents]
    const restoredStats: PlayerStats = { ...checkpoint.playerStats }
    const restoredLifeRecords = [...checkpoint.lifeRecords]
    // 必须换一个新的 event 引用：EventDisplay 的复位 effect 依赖 event 对象本身，
    // 若原样 setCurrentEvent(event)，React 会认为事件没变，旧的「已抉择/结算」状态
    // 会留在牌桌上，重选时连选项都点不出来。
    const retryDisplayEvent: GameEvent = { ...event }

    characterRef.current = restoredCharacter
    gameStateRef.current = restoredState
    eventHistoryRef.current = restoredHistory
    pendingEventsRef.current = restoredPending
    lastTurnByIdRef.current = new Map(checkpoint.lastTurnById)
    currentStorylineRef.current = checkpoint.currentStoryline
    meritBonusRef.current = checkpoint.meritBonus
    previousMeritScoreRef.current = checkpoint.previousMeritScore
    meritScoreRef.current = checkpoint.meritScore
    playerStatsRef.current = restoredStats
    lifeRecordsRef.current = restoredLifeRecords
    identityTypeRef.current = checkpoint.identityType
    currentEventRef.current = retryDisplayEvent

    setCharacter(restoredCharacter)
    setGameState(restoredState)
    setEventHistory(restoredHistory)
    setPendingEvents(restoredPending)
    setCurrentStoryline(checkpoint.currentStoryline)
    setMeritBonus(checkpoint.meritBonus)
    setPreviousMeritScore(checkpoint.previousMeritScore)
    setMeritScore(checkpoint.meritScore)
    setPlayerStats(restoredStats)
    setLifeRecords(restoredLifeRecords)
    setIdentityType(checkpoint.identityType)
    setCurrentEvent(retryDisplayEvent)
    setUndoHistory([])
    setBiography('')
    setDeathEndingState({
      show: false,
      type: 'martyrdom',
      title: '',
      description: '',
      echo: '',
      tags: []
    })
    setIsGameOver(false)
    setIsLifeReviewOpen(false)
    setPromotionMessage(null)
    setResignConfirmModal({
      isOpen: false,
      choice: null,
      newStateVals: {},
      newAttrs: restoredCharacter.attributes
    })
    // 回滚后的局面要重新写自动存档，否则刷新页面会读回结局前那份「已死」的档。
    setLastAutosaveFingerprint('')
    return true
  }, [])

  /**
   * 重开一局（死亡 / 结局后的「重新开始」）。
   *
   * 这里必须重置**引擎的全部局内状态**。早先只重置了 gameState/lifeRecords/
   * currentEvent/isGameOver，导致两个严重问题：
   *   1. eventHistory 仍标记着上一局已触发过的全部事件 id，而事件选择器会过滤
   *      `history.includes(id)`，于是新一局几乎没有事件可触发；
   *   2. 角色（姓名、官阶、属性、升迁次数）沿用上一局的，等于用死者的身份重开。
   * 现在按「用同样的出身与姓名重新捏一个角色」的语义做完整重置。
   */
  const handleRestart = useCallback(() => {
    const freshCharacter = createInitialCharacter(
      origin,
      degree,
      bonusAttributes,
      playerName,
      playerCourtesyName,
      playerHometown,
      playerCustomAge,
      legacyPerkId,
      careerGoalId
    )
    const originData = origins[origin]
    const initialGameStateFromOrigin = originData.initialGameState || {}
    const freshGameState: GameStateValues = {
      currentYear: GAME_START_YEAR,
      currentMonth: 1,
      turn: 0,
      圣眷: initialGameStateFromOrigin.圣眷 ?? 50,
      中官: initialGameStateFromOrigin.中官 ?? 50,
      清议: initialGameStateFromOrigin.清议 ?? 50,
      士绅: initialGameStateFromOrigin.士绅 ?? 50,
      民望: initialGameStateFromOrigin.民望 ?? 50,
      国势: 75
    }
    const freshMeritScore = calculateMeritScore(freshCharacter, freshGameState)

    setCharacter(freshCharacter)
    setGameState(freshGameState)
    setEventHistory([])
    // 月份冷却表是局内状态，必须跟着新局清空，否则上一局看过的支线会把新一局挡住。
    lastTurnByIdRef.current.clear()
    setPendingEvents([])
    setCurrentEvent(null)
    setUndoHistory([])
    retriedEndingEventIdsRef.current = []
    setRetriedEndingEventIds([])
    endingRetryCheckpointRef.current = null
    setMeritScore(freshMeritScore)
    // 选项加分属于上一局，必须清零，否则新的一局开局就白拿一段政绩分。
    meritBonusRef.current = 0
    setMeritBonus(0)
    setPreviousMeritScore(freshMeritScore / difficultyConfig.promotionThresholdMultiplier)
    setIdentityType('official')
    setCurrentStoryline(undefined)
    setBiography('')
    setLifeRecords([])
    setDeathEndingState({
      show: false,
      type: 'martyrdom',
      title: '',
      description: '',
      echo: '',
      tags: []
    })
    setIsGameOver(false)
    setIsLifeReviewOpen(false)
    setPromotionMessage(null)
    setLastAutosaveFingerprint('')
    // 新的一局：局内统计清零（否则上一局的存档次数 / 连击数会串进新局，成就等于白送）
    const freshStats = createEmptyPlayerStats()
    playerStatsRef.current = freshStats
    setPlayerStats(freshStats)
    // 游玩时长同样从 0 重新计，并把心跳基准对齐到"现在"
    playTimeRef.current = 0
    playTimeSessionStartRef.current = Date.now()
    setPlayTime(0)
    // 清掉上一局的自动存档，否则返回标题后「继续游戏」会恢复已结束的那一局
    deleteAutosave()
  }, [
    origin,
    degree,
    bonusAttributes,
    playerName,
    playerCourtesyName,
    playerHometown,
    playerCustomAge,
    legacyPerkId,
    careerGoalId,
    difficultyConfig
  ])

  const handleReturnToMenu = useCallback(() => {
    setIsGameOver(false)
    if (onReturnToMenuRef.current) {
      onReturnToMenuRef.current()
    }
  }, [])

  const generateLifeSummary = useCallback((): LifeSummary => {
    const startYear = GAME_START_YEAR
    const endYear = gameStateRef.current.currentYear
    const character = characterRef.current
    const gameState = gameStateRef.current
    const lifeRecords = lifeRecordsRef.current

    const getReputation = () => {
      const { 理政 } = character.attributes
      const { 圣眷, 民望 } = gameState
      const { 道德值 } = character.hidden

      if (道德值 >= 70 && 民望 >= 60) return '清廉正直，深得民心'
      if (道德值 >= 50 && 理政 >= 60) return '政绩卓著，为官清廉'
      if (圣眷 >= 70) return '深受皇恩，位极人臣'
      if (道德值 <= 30) return '贪墨成性，声名狼藉'
      if (民望 <= 30) return '民怨沸腾，臭名昭著'
      return '平平无奇，碌碌无为'
    }

    const getLegacy = () => {
      const { 理政, 文韬 } = character.attributes
      const { 民望, 清议 } = gameState

      if (理政 >= 70 && 民望 >= 60) return '其政绩为后人所称道，百姓立碑纪念。'
      if (文韬 >= 70 && 清议 >= 60) return '其文章传世，为士林所推崇。'
      if (character.promotionCount >= 3) return '历经宦海沉浮，最终位极人臣。'
      if (character.demotionCount >= 2) return '仕途坎坷，屡遭贬谪，令人唏嘘。'
      return '其一生平淡，未留下太多痕迹。'
    }

    const achievements: string[] = []
    if (character.promotionCount >= 3) achievements.push(`历经${character.promotionCount}次升迁`)
    if (character.attributes.理政 >= 70) achievements.push('政绩斐然')
    if (character.attributes.文韬 >= 70) achievements.push('文采出众')
    if (character.attributes.武略 >= 70) achievements.push('武艺超群')
    if (gameState.圣眷 >= 70) achievements.push('深受皇恩')
    if (gameState.民望 >= 70) achievements.push('深得民心')
    if (character.hidden.道德值 >= 70) achievements.push('清廉自守')

    const controversies: string[] = []
    if (character.demotionCount >= 2) controversies.push(`遭贬${character.demotionCount}次`)
    if (character.hidden.道德值 <= 30) controversies.push('贪墨受贿')
    if (gameState.民望 <= 30) controversies.push('民怨沸腾')
    if (character.hidden.欲望值 >= 70) controversies.push('欲望膨胀')

    return {
      totalRecords: lifeRecords.length,
      // 与人物志共用同一套筛选口径（见 pickKeyLifeRecords 的说明），
      // 避免"两处各挑一套、口径不一致"的老问题再次出现
      keyEvents: pickKeyLifeRecords(lifeRecords, 10),
      finalTitle: character.rank,
      finalRank: character.degree,
      reputation: getReputation(),
      legacy: getLegacy(),
      lifespan: { start: startYear, end: endYear },
      achievements,
      controversies
    }
  }, [])

  const handleDeathEnding = useCallback((ending: {
    type: 'martyrdom' | 'suicide' | 'killed' | 'execution'
    title: string
    description: string
    echo: string
    tags: string[]
  }) => {
    const currentGameState = gameStateRef.current
    addLifeRecord({
      year: currentGameState.currentYear,
      month: currentGameState.currentMonth,
      type: 'death',
      title: ending.title,
      description: ending.description,
      impact: ending.echo
    })
    setDeathEndingState({
      show: true,
      ...ending
    })
  }, [])

  // UI 开关回调
  const openCheatMode = useCallback(() => setIsCheatModeOpen(true), [])
  const closeCheatMode = useCallback(() => setIsCheatModeOpen(false), [])
  const openAchievementPanel = useCallback(() => setIsAchievementPanelOpen(true), [])
  const closeAchievementPanel = useCallback(() => setIsAchievementPanelOpen(false), [])
  const openHelp = useCallback(() => setShowHelp(true), [])
  const closeHelp = useCallback(() => setShowHelp(false), [])
  const openAIAdvisor = useCallback(() => setShowAIAdvisor(true), [])
  const closeAIAdvisor = useCallback(() => setShowAIAdvisor(false), [])
  const openImageGenerator = useCallback(() => setShowImageGenerator(true), [])
  const closeImageGenerator = useCallback(() => setShowImageGenerator(false), [])
  const openLifeReview = useCallback(() => setIsLifeReviewOpen(true), [])
  const closeLifeReview = useCallback(() => setIsLifeReviewOpen(false), [])
  const closeTutorial = useCallback(() => setShowTutorial(false), [])
  const completeTutorial = useCallback(() => {
    localStorage.setItem('chongzhen_tutorial_seen', 'true')
    setShowTutorial(false)
  }, [])
  const closeSaveNotification = useCallback(() => setSaveNotification(prev => ({ ...prev, isOpen: false })), [])
  const closeSaveSlots = useCallback(() => setIsSaveSlotsOpen(false), [])
  const dismissNewAchievement = useCallback(() => setNewAchievement(null), [])
  const closeDeathEnding = useCallback(() => setDeathEndingState(prev => ({ ...prev, show: false })), [])

  const confirmResign = useCallback(() => {
    const pending = resignConfirmModal.choice
    setResignConfirmModal(prev => ({ ...prev, isOpen: false, choice: null, newStateVals: {}, newAttrs: characterRef.current.attributes }))
    if (!pending) {
      setIsGameOver(true)
      return
    }
    // 重放这次抉择，让它走完整条结算链路：属性、五方态度、隐藏属性、flags、
    // 生平记录、成就统计、结局图鉴登记，以及最重要的 handleGameOver
    // —— 它负责生成史馆传略并解锁对应结局成就。
    // 此前这里只有一句 setIsGameOver(true)：确认辞官后 gameState 的五方态度被整份丢弃，
    // 结局屏的「史馆传略」是空的，这个结局也永远不会写进图鉴。
    handleChoice(pending, { skipResignConfirm: true })
  }, [resignConfirmModal.choice, handleChoice])

  const cancelResign = useCallback(() => {
    // 什么都不必回滚：确认弹窗现在在一切写入之前就弹出（见 handleChoice 开头的辞官分支），
    // 取消 = 这次抉择从未发生。
    setResignConfirmModal(prev => ({ ...prev, isOpen: false, choice: null, newStateVals: {}, newAttrs: characterRef.current.attributes }))
  }, [])

  const handleLoadAutosave = useCallback(() => {
    setIsSaveSlotsOpen(false)
    // 必须走统一的 loadAutosave()，它内含 schema 迁移与隐藏属性/属性规整。
    //
    // 原来这里是自己 localStorage.getItem + JSON.parse —— 也就是**绕过了迁移**。
    // 后果：同一个自动存档，从标题屏读是好的（App.tsx 走 loadAutosave），
    // 从游戏内存档面板的「继续上次游戏」读就会绕过所有兜底直接进渲染，
    // 旧存档缺 attributes 时当场白屏（ErrorBoundary 接管）。
    // 这条路径玩家最容易误触（"读档闪退"），所以必须收敛到同一个入口。
    const saveData = loadAutosave()
    if (!saveData) return
    window.dispatchEvent(new CustomEvent('loadSave', { detail: saveData }))
  }, [])

  // 当 loadSaveData 变化时（读档），恢复存档数据
  useEffect(() => {
    if (!loadSaveData) return
    const char = loadSaveData.character
    const flags = !char.flags.includes('地方官任职')
      ? [...char.flags, '地方官任职']
      : char.flags

    const faction = (char as any).faction || {
      东林好感: 50,
      阉党好感: 50,
      立场: '未定',
      党争烈度: 30
    }

    const fixedCharacter = {
      ...char,
      courtesyName: char.courtesyName || '',
      hometown: char.hometown || '',
      flags,
      flagTurns: flags === char.flags
        ? char.flagTurns
        : { ...(char.flagTurns || {}), 地方官任职: loadSaveData.gameState.turn },
      faction
    }

    const oldState = loadSaveData.gameState
    // 与首帧初始化器共用同一张旧键表（`normalizeLegacyGameState`）：
    // 此前两处各写一遍，初始化器把「百姓口碑」同时接给士绅/民望、又漏了「安全」，
    // 首帧读到的是错位局势，要等这个 effect 跑完才修回来。
    const numOr = (value: unknown, fallback: number): number => {
      const n = typeof value === 'number' ? value : Number(value)
      return Number.isFinite(n) ? n : fallback
    }
    const initialGameState = normalizeLegacyGameState(oldState)

    const currentScore = calculateMeritScore(fixedCharacter, initialGameState)
    const correctRank = RANKS.slice().reverse().find(r => currentScore >= r.minScore)

    if (correctRank && fixedCharacter.rank !== correctRank.name) {
      fixedCharacter.rank = correctRank.name
    }

    setCharacter(fixedCharacter)
    setGameState(initialGameState)
    setEventHistory(loadSaveData.eventHistory)
    const restoredRetried = (loadSaveData as { retriedEndingEventIds?: string[] }).retriedEndingEventIds
    if (Array.isArray(restoredRetried)) {
      retriedEndingEventIdsRef.current = restoredRetried
      setRetriedEndingEventIds(restoredRetried)
    }
    setUndoHistory([])
    setPendingEvents((loadSaveData as any).pendingEvents || [])
    const restoredEvent = (loadSaveData as any).currentEvent || null
    setCurrentEvent(restoredEvent)
    // 必须同步 ref：本文件末尾的「初始化第一个事件」effect 用 currentEventRef 作守卫，
    // 而 ref 由另一个 effect 在渲染后才回写。两个 effect 在同一次 commit 里按声明顺序执行，
    // 读档 effect 先跑、初始化 effect 后跑，此时 ref 仍是首帧的 null ——
    // 于是守卫失效，初始化逻辑重新摇一个事件覆盖掉刚读出来的那个，
    // 并把它的 id 连同整批候选 id 一起烧进 eventHistory（该事件永久消失）。
    currentEventRef.current = restoredEvent

    // 生平流水必须一起换掉。此前这里漏了 lifeRecords，导致在引擎已挂载的情况下
    // 切换存档（切槽位 / 读另一份自动存档）时，新的「生平回顾」里混着上一辈子的记录。
    // App.tsx 因为会先回标题页把 GameScreen 卸载，把这个缺陷掩盖了。
    setLifeRecords(loadSaveData.lifeRecords || [])

    // 游玩时长同样要换成存档里的值，并把心跳基准对齐到"现在"
    const restoredPlayTime =
      typeof loadSaveData.playTime === 'number' && Number.isFinite(loadSaveData.playTime)
        ? loadSaveData.playTime
        : 0
    playTimeRef.current = restoredPlayTime
    playTimeSessionStartRef.current = Date.now()
    setPlayTime(restoredPlayTime)

    // 局内统计随存档一起恢复（旧存档没有 stats → 全 0）
    const restoredStats = normalizePlayerStats(loadSaveData.stats)
    playerStatsRef.current = restoredStats
    setPlayerStats(restoredStats)

    // 事件侧显式加成的「政绩分」不来自属性，必须随存档一起存活，
    // 否则读档后这些加分被清零（见 meritBonus 状态声明处的说明）。
    const restoredMeritBonus = numOr((loadSaveData as any).meritBonus, 0)
    setMeritBonus(restoredMeritBonus)
    meritBonusRef.current = restoredMeritBonus

    const displayScore = currentScore + restoredMeritBonus
    setMeritScore(displayScore)
    // previousMeritScore 与升迁判定用的是**除以难度系数之后**的那条标尺
    // （见文件末尾升迁 effect 里的 adjustedScore）。这里必须一致，
    // 否则读档后 previous=base、current=base/系数，两者之差会被误判成
    // 「政绩下滑/擢升」——简单模式一读档就凭空升一级、困难模式就凭空贬一级。
    // 重开一局那条路径（handleRestart）本来就除了，唯独这里漏了。
    setPreviousMeritScore(displayScore / difficultyConfig.promotionThresholdMultiplier)

    if ((loadSaveData as any).identityType) {
      setIdentityType((loadSaveData as any).identityType)
    }

    const savedStoryline = (loadSaveData as any).currentStoryline
    if (savedStoryline) {
      currentStorylineRef.current = savedStoryline
      setCurrentStoryline(savedStoryline)
    }
  }, [loadSaveData])

  // 组件挂载/读档时初始化第一个事件
  // React 18 StrictMode 下挂载 effect 会执行两次（清理后重跑）。原守卫只依赖
  // currentEventRef / isProcessingRef，而这两个 ref 是由另外的 effect 在渲染后同步的，
  // 第二次执行时它们仍是旧值 → 事件 id 被重复写进 eventHistory、年龄被加两次。
  // 这里加一次性 ref 守卫，保证初始化逻辑只跑一次。
  const firstEventInitialisedRef = useRef(false)
  useEffect(() => {
    if (firstEventInitialisedRef.current) return
    firstEventInitialisedRef.current = true
    // 初始化接管：在此之前 EventDisplay 的自动继续已被 handleNextMonth 挡掉。
    engineReadyRef.current = true

    if (currentEventRef.current) return
    if (isProcessingRef.current) return

    // ── 读档进来的跨年数据闸门 ──────────────────────────────────────
    // 存档停在 1639，而第二批事件（1629 以后）还在下：此时发牌只会发到空手，
    // 然后被下面那段"最多连跳 24 个月"的补位循环把年份一路推过去 —— 静默改档。
    // 所以先等数据，等到之后把一次性守卫放开、耦合 `eventDataTick` 让本 effect 再跑一遍。
    if (!eventDataCovers(gameStateRef.current.currentYear)) {
      firstEventInitialisedRef.current = false
      setAwaitingEventData(true)
      let attempt = 0
      const resumeWhenReady = (): void => {
        whenEventDataReady().then(() => {
          if (eventDataCovers(gameStateRef.current.currentYear)) {
            setAwaitingEventData(false)
            setEventDataTick(t => t + 1)
            return
          }
          if (++attempt < 5) {
            window.setTimeout(resumeWhenReady, 1500)
          } else {
            console.error('[事件数据] 读档所需分片连续 5 次加载失败，已停在此月，刷新页面可重试')
          }
        })
      }
      resumeWhenReady()
      return
    }

    checkAchievements()

    const params = {
      attributes: { ...characterRef.current.attributes } as Record<string, number>,
      // 同 checkBoundary：turn 缺失会让注入的 turn ≥ 36 判定恒假。
      gameState: { 圣眷: gameStateRef.current.圣眷, 中官: gameStateRef.current.中官, 清议: gameStateRef.current.清议, 士绅: gameStateRef.current.士绅, 民望: gameStateRef.current.民望, 国势: gameStateRef.current.国势, turn: gameStateRef.current.turn },
      hidden: { ...characterRef.current.hidden } as Record<string, number>,
      faction: characterRef.current.faction,
      flags: characterRef.current.flags,
      // 这两个键缺失时 compileConditions 的第 1)、2) 步会直接 `return false`
      // （它要求 currentYear / currentMonth 必须是 number 才继续判定年份窗口），
      // 于是所有带年份窗口的结局（甲申之变、殉国煤山这一类）在挂载路径上永不触发。
      // 「读档进来时条件本来就已经成立」这种最常见的场景恰好走的就是这条路径。
      currentYear: gameStateRef.current.currentYear,
      currentMonth: gameStateRef.current.currentMonth,
      characterAge: characterRef.current.age,
      thresholdGraceTurns: difficultyConfigRef.current.zeroGraceTurns,
      // 时长门（conditions.flags.since）的入参，同 checkBoundary —— 挂载/读档这条路径漏了它，
      // 「读档进来时这段经历早已满几年」那种场景就会比引擎少结一次案。
      flagTurns: characterRef.current.flagTurns
    }

    const endingEvent = boundaryEventManager.checkByType(params, 'ending')
    if (endingEvent) {
      const bankrupt = endingEvent.id === 'bankrupt'
      const shown = bankrupt ? withEndingId(endingEvent.event) : endingEvent.event
      // 这个结局如果已经在历史里出现过，说明玩家是带着它走过一段之后才存的档。
      // 此时不再重播，否则会变成「读档 → 立刻又弹同一个结局」的死循环，存档再也进不去。
      if (eventHistoryRef.current.includes(shown.id) || eventHistoryRef.current.includes(endingEvent.event.id)) {
        // 继续走下面的正常开局流程
      } else {
        setCurrentEvent(shown)
        if (bankrupt) {
          handleGameOver(shown)
        }
        return
      }
    }

    const crisisEvent = boundaryEventManager.checkByType(params, 'crisis')
    if (crisisEvent) {
      // 与 checkBoundary 同一条规则（读档时月份轨迹是空的，所以这里等价于只过概率门）。
      if (crisisEventMayShow(crisisEvent.id, crisisEvent.event, gameStateRef.current.turn, lastTurnByIdRef.current, new Set(eventHistoryRef.current))) {
        // 与 checkBoundary 同一条规则：边界卡不经过普通发牌路径，必须在这里入历史。
        lastTurnByIdRef.current.set(crisisEvent.event.id, gameStateRef.current.turn)
        if (!eventHistoryRef.current.includes(crisisEvent.event.id)) {
          const nextHistory = [...eventHistoryRef.current, crisisEvent.event.id]
          eventHistoryRef.current = nextHistory
          setEventHistory(nextHistory)
        }
        setCurrentEvent(crisisEvent.event)
        return
      }
    }

    let allEvents = findAllEventsForState(gameStateRef.current)
    let newState = gameStateRef.current
    let attempts = 0
    while (allEvents.length === 0 && attempts < 24) {
      const nextMonth = newState.currentMonth + 1
      newState = nextMonth > 12
        ? { ...newState, currentMonth: 1, currentYear: newState.currentYear + 1 }
        : { ...newState, currentMonth: nextMonth }
      allEvents = findAllEventsForState(newState)
      attempts++
    }

    if (allEvents.length > 0) {
      if (newState !== gameStateRef.current) setGameState(newState)
      setCurrentEvent(allEvents[0])
      setPendingEvents(allEvents.slice(1))
      setEventHistory(prev => [...prev, ...allEvents.map(e => e.id)])
    }

    // 初始化时若跳过若干月份才找到事件，需同步增加角色年龄
    if (attempts > 0) {
      setCharacter(prev => ({
        ...prev,
        age: prev.age + attempts / 12
      }))
    }
    // eventDataTick：第二批事件到齐后要重跑一遍（见上面的跨年数据闸门）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventDataTick])

  /**
   * 第二批事件（1629 以后）的点火点。
   *
   * 为什么不在初始化 effect 里直接开跑：那一刻第一张卡还没上屏，
   * 而这 1.2 MB 会和"首卡要的那几片"抢同一条带宽 —— 分批就白分了。
   * 这里等首卡一出现，再延后 200ms 点火：paint 已经发生，玩家正在读第一行字，
   * 下载完全藏在阅读时间里。
   */
  useEffect(() => {
    if (!currentEvent) return
    const timer = window.setTimeout(() => startEventDataLoad(), 200)
    return () => window.clearTimeout(timer)
  }, [currentEvent])

  // 自动存档
  const autosaveTimerRef = useRef<number | null>(null)
  useEffect(() => {
    if (isProcessing) return
    if (!character || !gameState) return
    if (gameState.currentYear < GAME_START_YEAR) return
    if (gameState.currentMonth < 1 || gameState.currentMonth > 12) return

    const charForSave = { ...character }
    const data: SaveData = {
      character: charForSave as any,
      gameState,
      eventHistory,
      currentEventId: currentEvent?.id || null,
      currentEvent: currentEvent || null,
      pendingEvents,
      origin,
      degree,
      playerName: character.name || playerName || '',
      identityType,
      lifeRecords,
      savedAt: new Date().toISOString(),
      // 同手动存档：累计值 + 尚未折算进累计值的当前区间
      playTime: getTotalPlayTime(),
      achievements: loadAchievements(),
      difficulty,
      currentStoryline,
      stats: playerStats,
      meritBonus,
      retriedEndingEventIds
    }

    const fingerprint = autosaveFingerprint(data)
    if (fingerprint === lastAutosaveFingerprint) return

    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current)
    }
    autosaveTimerRef.current = window.setTimeout(() => {
      const result = saveAutosaveDetailed(data)
      if (!result.ok) {
        // 写入失败。以前这里静默失败，玩家会在毫无提示的情况下丢掉整局进度。
        // 两种失败原因给两种说法：配额满要清理空间；跨标签页要收拢到一个页里玩。
        setSaveNotification({
          isOpen: true,
          message: result.reason === 'stale' ? '本页已停止自动存档' : '自动存档失败',
          subMessage: result.reason === 'stale'
            ? '另一个标签页正在继续这一局。请只在一个标签页里游玩，否则两边的进度会互相覆盖。'
            : '浏览器本地存储已满，请删除旧存档或清理站点数据，否则进度可能丢失'
        })
      }
      setLastAutosaveFingerprint(fingerprint)
      // 顺手推到云端（未登录/静态部署时 no-op，绝不阻塞或打断游戏）
      void syncSaveSlotToCloud('auto', data)
      autosaveTimerRef.current = null
    }, 400)

    return () => {
      if (autosaveTimerRef.current !== null) {
        window.clearTimeout(autosaveTimerRef.current)
        autosaveTimerRef.current = null
      }
    }
  }, [character, gameState, eventHistory, currentEvent, pendingEvents, isProcessing, identityType, lifeRecords, playTime, lastAutosaveFingerprint, origin, degree, playerName, difficulty, currentStoryline, playerStats, meritBonus, retriedEndingEventIds])

  // 升官贬官检查
  useEffect(() => {
    const currentCharacter = characterRef.current
    const currentGameState = gameStateRef.current
    // 属性推导分 + 选项显式加分。两者必须同尺计入，否则 effects.meritScore 无处落地。
    const baseScore = calculateMeritScore(currentCharacter, currentGameState) + Math.round(meritBonus)
    const adjustedScore = baseScore / difficultyConfig.promotionThresholdMultiplier

    setMeritScore(baseScore)

    if (identityType === 'official') {
      const promotion = checkPromotion(adjustedScore, previousMeritScore)
      if (promotion.promoted && promotion.message) {
        setPromotionMessage(promotion.message)
        setCharacter(prev => ({
          ...prev,
          rank: promotion.newRank || prev.rank,
          promotionCount: prev.promotionCount + 1,
          history: [...prev.history, `${currentGameState.currentYear}年${currentGameState.currentMonth}月：${promotion.message}`]
        }))
        addLifeRecord({
          year: currentGameState.currentYear,
          month: currentGameState.currentMonth,
          type: 'promotion',
          title: '官升一级',
          description: promotion.message,
          impact: `晋升为${promotion.newRank}`
        })
        const bonus = promotion.scoreBonus ?? 0
        // 升官后立即更新基准分，避免同一轮再次触发升降官或 immediate 贬官
        setPreviousMeritScore(adjustedScore + bonus)
        setTimeout(() => { if (engineMountedRef.current) checkAchievements() }, 100)
        setTimeout(() => { if (engineMountedRef.current) setPromotionMessage(null) }, 3000)
        return
      }

      const demotion = checkDemotion(adjustedScore, previousMeritScore, currentCharacter, currentGameState, difficultyConfig.zeroGraceTurns)
      if (demotion.demoted && demotion.message) {
        if (demotion.newIdentity === 'civilian' || demotion.newIdentity === 'exiled') {
          addLifeRecord({
            year: currentGameState.currentYear,
            month: currentGameState.currentMonth,
            type: 'demotion',
            title: '革职查办',
            description: demotion.message,
            impact: '被贬为庶民'
          })
          const isExiled = demotion.newIdentity === 'exiled'
          const demotionEndingEvent = buildDemotionEndingEvent(isExiled, demotion.message)
          setCurrentEvent(demotionEndingEvent)
          setIdentityType(demotion.newIdentity || 'civilian')
          // 必须走 handleGameOver：它负责把结局 id 写进 eventHistory、登记结局成就、
          // 生成史馆传略。此前这里只有 setIsGameOver(true)，于是革职为民/流放边疆
          // 这两个结局的结算屏是空白传略，而成就 ending_demotion_done
          // （判据是 eventHistory 含 'ending_demotion'）在数学上永远无法达成。
          // 卡片本身已挪到 data/events/ending/endingsDemotion.ts —— 图鉴要认它，
          // 而图鉴只认 data 里登记过的格子。
          handleGameOver(demotionEndingEvent)
          return
        }

        setPromotionMessage(demotion.message)
        setCharacter(prev => {
          const consumedCorruptionWarning = demotion.reason === '贪墨被查'
          const nextFlags = consumedCorruptionWarning
            ? prev.flags.filter(f => f !== CORRUPTION_WARNING_FLAG)
            : prev.flags
          const nextFlagTurns = consumedCorruptionWarning
            ? Object.fromEntries(Object.entries(prev.flagTurns || {}).filter(([f]) => f !== CORRUPTION_WARNING_FLAG))
            : prev.flagTurns
          return {
            ...prev,
            rank: demotion.newRank || prev.rank,
            demotionCount: prev.demotionCount + 1,
            flags: nextFlags,
            flagTurns: nextFlagTurns,
            history: [...prev.history, `${currentGameState.currentYear}年${currentGameState.currentMonth}月：${demotion.message}（第${prev.demotionCount + 1}次贬官）`]
          }
        })
        addLifeRecord({
          year: currentGameState.currentYear,
          month: currentGameState.currentMonth,
          type: 'demotion',
          title: '贬官一级',
          description: demotion.message,
          impact: `贬为${demotion.newRank}`
        })
        setTimeout(() => { if (engineMountedRef.current) checkAchievements() }, 100)
        setTimeout(() => { if (engineMountedRef.current) setPromotionMessage(null) }, 3000)
      }
    }

    setPreviousMeritScore(adjustedScore)
    // 依赖数组必须是"判定真正读过的一切"。此前漏了 4 个：
    //   character.attributes.体质  —— 「体弱多病」贬官理由
    //   character.hidden.野心值     —— 「结党营私」贬官理由
    //   character.degree            —— calculateMeritScore 里的功名加成（进士 +60 / 举人 +30）
    //   gameState.国势              —— 「失职渎职」贬官理由
    // 漏掉的后果是这些字段单独变化时判定根本不重跑，那几条理由形同虚设。
    //
    // 刻意**不**加入 character.rank：rank 会被贬官/升官本身改写，
    // 一旦进依赖就会形成「贬官 → rank 变 → 重新判定 → 再贬」的自激循环。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [character.attributes.理政, character.attributes.文韬, character.attributes.武略, character.attributes.财帛, character.attributes.体质, character.hidden.道德值, character.hidden.欲望值, character.hidden.野心值, character.degree, gameState.圣眷, gameState.中官, gameState.清议, gameState.士绅, gameState.民望, gameState.国势, difficultyConfig, identityType, previousMeritScore, meritBonus])

  const retriedCurrentEnding = currentEvent?.id
    ? retriedEndingEventIds.includes(currentEvent.id)
    : false
  const canRetryEnding = Boolean(
    isGameOver &&
    currentEvent &&
    currentEvent.choices?.length &&
    endingRetryCheckpointRef.current?.event.id === currentEvent.id &&
    !retriedCurrentEnding
  )

  return {
    // 状态
    character,
    gameState,
    currentEvent,
    pendingEvents,
    eventHistory,
    currentStoryline,
    undoHistory,
    meritScore,
    previousMeritScore,
    promotionMessage,
    identityType,
    isGameOver,
    retriedEndingEventIds,
    canRetryEnding,
    retryEndingLocked: Boolean(isGameOver && retriedCurrentEnding),
    saveNotification,
    resignConfirmModal,
    isCheatModeOpen,
    isSaveSlotsOpen,
    saveSlotsMode,
    isAchievementPanelOpen,
    newAchievement,
    showTutorial,
    showHelp,
    showAIAdvisor,
    showImageGenerator,
    playTime,
    // 局内统计（「果断抉择 / 随心所欲 / 谨慎行事 / 习惯性存档」等成就的计数来源）。
    // 暴露出来既方便将来做统计面板，也让这些计数可被测试直接断言。
    playerStats,
    lifeRecords,
    isLifeReviewOpen,
    deathEndingState,
    biography,
    lastAutosaveFingerprint,
    isProcessing,
    /** 跨年时后续年份的事件还没下完（见 handleNextMonth 顶部的数据闸门） */
    awaitingEventData,

    // UI 开关
    openCheatMode,
    closeCheatMode,
    openAchievementPanel,
    closeAchievementPanel,
    openHelp,
    closeHelp,
    openAIAdvisor,
    closeAIAdvisor,
    openImageGenerator,
    closeImageGenerator,
    openLifeReview,
    closeLifeReview,
    closeTutorial,
    completeTutorial,
    closeSaveNotification,
    closeSaveSlots,
    dismissNewAchievement,
    closeDeathEnding,

    // 核心回调
    handleChoice,
    handleNextMonth,
    handleContinue,
    handleUndo,
    handleSave,
    handleSaveToSlot,
    handleLoadFromSlot,
    handleLoadAutosave,
    handleRestart,
    handleRetryEnding,
    handleReturnToMenu,
    handleGameOver,
    handleDeathEnding,
    confirmResign,
    cancelResign,

    // 辅助函数
    getCurrentStoryline,
    findAvailableEvent,
    findAvailableEventWithState,
    findAllEventsForState,
    addLifeRecord,
    generateLifeSummary,
    checkAchievements,
    getEndingType,
    checkBoundary
  }
}
