// 崇祯云端 API —— Cloudflare Pages Functions 单一入口（绑定 D1: DB）
// 会话：随机 token 放 HttpOnly Cookie，库里只存 SHA-256(token)。
// 密码：PBKDF2-SHA256（100000 轮，Workers WebCrypto 上限），每用户随机盐。

export interface Env {
  DB: D1Database
}

interface UserRow {
  id: number
  email: string
  display_name: string
  created_at: string
}

const SESSION_COOKIE = 'cz_session'
const SESSION_TTL_SEC = 30 * 24 * 3600
const MAX_SAVE_BYTES = 1_900_000 // D1 单行上限 2,000,000 字节，留出字段开销；按 UTF-8 字节数校验而不是字符数
const SLOTS = new Set(['auto', '1', '2', '3'])
const ENDING_TYPES = new Set(['legendary', 'good', 'normal', 'bad', 'dark', 'tragic'])

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers()
  headers.set('Content-Type', 'application/json; charset=utf-8')
  headers.set('Cache-Control', 'no-store')
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) headers.append(k, v)
  }
  return new Response(JSON.stringify(data), { status, headers })
}

function error(message: string, status: number): Response {
  return json({ error: message }, status)
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('')
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return [...buf].map(b => b.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return toHex(digest)
}

async function hashPassword(password: string, saltHex: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: fromHex(saltHex), iterations: 100_000, hash: 'SHA-256' },
    key,
    256
  )
  return toHex(bits)
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {}
  const raw = req.headers.get('Cookie') || ''
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k) out[k] = decodeURIComponent(v)
  }
  return out
}

function isSecureRequest(req: Request): boolean {
  try {
    return new URL(req.url).protocol === 'https:'
  } catch {
    return false
  }
}

function sessionCookie(token: string, req: Request, maxAge: number): string {
  const parts = [`${SESSION_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`]
  if (isSecureRequest(req)) parts.push('Secure')
  return parts.join('; ')
}

async function createSession(db: D1Database, userId: number): Promise<string> {
  const token = randomHex(32)
  const tokenHash = await sha256Hex(token)
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC
  await db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .bind(tokenHash, userId, expiresAt, new Date().toISOString())
    .run()
  return token
}

async function getSessionUser(req: Request, env: Env): Promise<{ user: UserRow; tokenHash: string } | null> {
  const token = parseCookies(req)[SESSION_COOKIE]
  if (!token || token.length < 16) return null
  const tokenHash = await sha256Hex(token)
  const now = Math.floor(Date.now() / 1000)
  const row = await env.DB.prepare(
    'SELECT u.id, u.email, u.display_name, u.created_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?'
  ).bind(tokenHash, now).first<UserRow>()
  if (!row) return null
  return { user: row, tokenHash }
}

function userJson(u: UserRow) {
  return { id: u.id, email: u.email, displayName: u.display_name, createdAt: u.created_at }
}

async function readJsonObject(req: Request): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false }> {
  try {
    const body = await req.json()
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false }
    return { ok: true, body: body as Record<string, unknown> }
  } catch {
    return { ok: false }
  }
}

function isValidEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

function safeString(v: unknown, max: number, fallback = ''): string {
  return typeof v === 'string' ? v.slice(0, max) : fallback
}

function buildPreview(data: any) {
  const c = data?.character ?? {}
  const g = data?.gameState ?? {}
  return {
    playerName: safeString(c.name, 60, '无名氏') || '无名氏',
    year: Number.isFinite(g.currentYear) ? g.currentYear : 1628,
    month: Number.isFinite(g.currentMonth) ? g.currentMonth : 1,
    rank: safeString(c.rank, 40),
    degree: safeString(c.degree, 20),
    savedAt: safeString(data?.savedAt, 40),
    playTime: Number.isFinite(data?.playTime) ? data.playTime : 0,
    title: ''
  }
}

async function handleRegister(req: Request, env: Env): Promise<Response> {
  const parsed = await readJsonObject(req)
  if (!parsed.ok) return error('请求格式不正确', 400)
  const email = safeString(parsed.body.email, 254).trim().toLowerCase()
  const password = typeof parsed.body.password === 'string' ? parsed.body.password : ''
  const displayName = safeString(parsed.body.displayName, 30).trim()
  if (!isValidEmail(email)) return error('邮箱格式不正确', 400)
  if (password.length < 8) return error('密码至少需要 8 位', 400)
  if (password.length > 128) return error('密码过长', 400)
  const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first()
  if (existing) return error('该邮箱已注册', 409)
  const salt = randomHex(16)
  const passwordHash = await hashPassword(password, salt)
  const name = displayName || email.split('@')[0].slice(0, 30) || '无名氏'
  const now = new Date().toISOString()
  const result = await env.DB.prepare(
    'INSERT INTO users (email, display_name, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(email, name, passwordHash, salt, now).run()
  const id = Number(result.meta.last_row_id)
  const token = await createSession(env.DB, id)
  const user: UserRow = { id, email, display_name: name, created_at: now }
  return json({ user: userJson(user) }, 201, { 'Set-Cookie': sessionCookie(token, req, SESSION_TTL_SEC) })
}

async function handleLogin(req: Request, env: Env): Promise<Response> {
  const parsed = await readJsonObject(req)
  if (!parsed.ok) return error('请求格式不正确', 400)
  const email = safeString(parsed.body.email, 254).trim().toLowerCase()
  const password = typeof parsed.body.password === 'string' ? parsed.body.password : ''
  if (!email || !password) return error('请输入邮箱和密码', 400)
  const row = await env.DB.prepare(
    'SELECT id, email, display_name, created_at, password_hash, password_salt FROM users WHERE email = ?'
  ).bind(email).first<UserRow & { password_hash: string; password_salt: string }>()
  // 即使用户不存在也做一次同成本哈希，避免通过响应时间枚举邮箱
  const salt = row?.password_salt ?? '00000000000000000000000000000000'
  const computed = await hashPassword(password, salt)
  if (!row || !timingSafeEqual(computed, row.password_hash)) return error('邮箱或密码不正确', 401)
  const token = await createSession(env.DB, row.id)
  return json({ user: userJson(row) }, 200, { 'Set-Cookie': sessionCookie(token, req, SESSION_TTL_SEC) })
}

async function handleLogout(req: Request, env: Env): Promise<Response> {
  const token = parseCookies(req)[SESSION_COOKIE]
  if (token) {
    const tokenHash = await sha256Hex(token)
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run()
  }
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', req, 0) })
}

async function handleListSaves(env: Env, userId: number): Promise<Response> {
  const rows = await env.DB.prepare('SELECT slot, data, updated_at FROM saves WHERE user_id = ?').bind(userId).all<{ slot: string; data: string; updated_at: string }>()
  const saves = (rows.results || []).map(r => {
    let preview = null
    try { preview = buildPreview(JSON.parse(r.data)) } catch { preview = null }
    return { slot: r.slot, updatedAt: r.updated_at, preview }
  })
  saves.sort((a, b) => (a.slot === 'auto' ? -1 : Number(a.slot)) - (b.slot === 'auto' ? -1 : Number(b.slot)))
  return json({ saves })
}

async function handleGetSave(env: Env, userId: number, slot: string): Promise<Response> {
  if (!SLOTS.has(slot)) return error('无效的存档槽', 400)
  const row = await env.DB.prepare('SELECT slot, data, updated_at FROM saves WHERE user_id = ? AND slot = ?').bind(userId, slot).first<{ slot: string; data: string; updated_at: string }>()
  if (!row) return error('云端没有这份存档', 404)
  let data: unknown
  try { data = JSON.parse(row.data) } catch { return error('云端存档已损坏', 500) }
  return json({ slot: row.slot, updatedAt: row.updated_at, data })
}

async function handlePutSave(req: Request, env: Env, userId: number, slot: string): Promise<Response> {
  if (!SLOTS.has(slot)) return error('无效的存档槽', 400)
  const parsed = await readJsonObject(req)
  if (!parsed.ok) return error('请求格式不正确', 400)
  const data = parsed.body.data as Record<string, unknown> | undefined
  if (!data || typeof data !== 'object' || Array.isArray(data)) return error('存档数据缺失', 400)
  if (!data.character || typeof data.character !== 'object') return error('存档缺少角色数据', 400)
  if (!data.gameState || typeof data.gameState !== 'object') return error('存档缺少局势数据', 400)
  const serialized = JSON.stringify(data)
  if (new TextEncoder().encode(serialized).byteLength > MAX_SAVE_BYTES) return error('存档太大，无法上传', 413)
  const now = new Date().toISOString()
  await env.DB.prepare(
    'INSERT INTO saves (user_id, slot, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, slot) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'
  ).bind(userId, slot, serialized, now).run()
  return json({ ok: true, slot, updatedAt: now, preview: buildPreview(data) })
}

async function handleDeleteSave(env: Env, userId: number, slot: string): Promise<Response> {
  if (!SLOTS.has(slot)) return error('无效的存档槽', 400)
  await env.DB.prepare('DELETE FROM saves WHERE user_id = ? AND slot = ?').bind(userId, slot).run()
  return json({ ok: true })
}

async function handleSubmitRun(req: Request, env: Env, userId: number): Promise<Response> {
  const parsed = await readJsonObject(req)
  if (!parsed.ok) return error('请求格式不正确', 400)
  const b = parsed.body
  const runKey = safeString(b.runKey, 120).trim()
  if (!runKey) return error('缺少对局标识', 400)
  const meritScore = Number(b.meritScore)
  if (!Number.isFinite(meritScore) || meritScore < 0 || meritScore > 100000) return error('政绩分不合法', 400)
  const endingType = safeString(b.endingType, 20)
  if (!ENDING_TYPES.has(endingType)) return error('结局类型不合法', 400)
  const playerName = safeString(b.playerName, 30, '无名氏') || '无名氏'
  const finalRank = safeString(b.finalRank, 40)
  const year = Number.isFinite(Number(b.year)) ? Math.trunc(Number(b.year)) : 0
  const difficulty = ['easy', 'normal', 'hard'].includes(String(b.difficulty)) ? String(b.difficulty) : 'normal'
  const result = await env.DB.prepare(
    'INSERT OR IGNORE INTO runs (user_id, run_key, player_name, merit_score, ending_type, final_rank, year, difficulty, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(userId, runKey, playerName, Math.floor(meritScore), endingType, finalRank, year, difficulty, new Date().toISOString()).run()
  return json({ ok: true, accepted: result.meta.changes > 0 })
}

async function handleLeaderboard(env: Env, url: URL): Promise<Response> {
  const limitRaw = Number(url.searchParams.get('limit') ?? 50)
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.trunc(limitRaw))) : 50
  const rows = await env.DB.prepare(
    'SELECT r.player_name, r.merit_score, r.ending_type, r.final_rank, r.year, r.difficulty, r.created_at, u.display_name FROM runs r JOIN users u ON u.id = r.user_id ORDER BY r.merit_score DESC, r.created_at ASC LIMIT ?'
  ).bind(limit).all()
  return json({ leaderboard: rows.results || [] })
}

async function handleMyRuns(env: Env, userId: number): Promise<Response> {
  const rows = await env.DB.prepare(
    'SELECT player_name, merit_score, ending_type, final_rank, year, difficulty, created_at FROM runs WHERE user_id = ? ORDER BY merit_score DESC, created_at ASC LIMIT 20'
  ).bind(userId).all()
  return json({ runs: rows.results || [] })
}

export async function onRequest(context: { request: Request; env: Env }): Promise<Response> {
  const { request, env } = context
  const url = new URL(request.url)
  const path = url.pathname.replace(/^\/api\/?/, '')
  const seg = path.split('/').filter(Boolean).map(decodeURIComponent)
  const method = request.method.toUpperCase()

  try {
    if (path === 'health' && method === 'GET') return json({ ok: true, service: 'chongzhen-cloud' })

    if (seg[0] === 'auth') {
      if (seg[1] === 'register' && method === 'POST') return await handleRegister(request, env)
      if (seg[1] === 'login' && method === 'POST') return await handleLogin(request, env)
      if (seg[1] === 'logout' && method === 'POST') return await handleLogout(request, env)
      if (seg[1] === 'me' && method === 'GET') {
        const session = await getSessionUser(request, env)
        if (!session) return json({ user: null }, 200)
        return json({ user: userJson(session.user) })
      }
      return error('接口不存在', 404)
    }

    // 排行榜公开可读，方便未登录访客围观
    if (seg[0] === 'runs' && seg[1] === 'leaderboard' && method === 'GET') {
      return await handleLeaderboard(env, url)
    }

    // 下面全部需要登录
    const session = await getSessionUser(request, env)
    if (!session) return error('请先登录', 401)
    const userId = session.user.id

    if (seg[0] === 'saves') {
      if (seg.length === 1 && method === 'GET') return await handleListSaves(env, userId)
      if (seg.length === 2 && method === 'GET') return await handleGetSave(env, userId, seg[1])
      if (seg.length === 2 && method === 'PUT') return await handlePutSave(request, env, userId, seg[1])
      if (seg.length === 2 && method === 'DELETE') return await handleDeleteSave(env, userId, seg[1])
      return error('接口不存在', 404)
    }

    if (seg[0] === 'runs') {
      if (seg.length === 1 && method === 'POST') return await handleSubmitRun(request, env, userId)
      if (seg.length === 2 && seg[1] === 'leaderboard' && method === 'GET') return await handleLeaderboard(env, url)
      if (seg.length === 2 && seg[1] === 'mine' && method === 'GET') return await handleMyRuns(env, userId)
      return error('接口不存在', 404)
    }

    return error('接口不存在', 404)
  } catch (e) {
    console.error('[api] unhandled', e)
    return error('服务器内部错误', 500)
  }
}
