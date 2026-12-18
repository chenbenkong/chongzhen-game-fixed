# 部署为全栈项目（Cloudflare Pages + Functions + D1）

本改造保留原有 GitHub Pages 纯静态部署——未登录时游戏完全按原样在本地存储运行，云端功能只是渐进增强。

**当前线上地址：<https://chongzhen-cloud-81d.pages.dev>**（2026-12-18 已部署，D1 数据库 `chongzhen-db`，id `224972e2-f525-414c-8c29-7c60d7920b85`，已建表）。

Cloudflare Pages 项目 `chongzhen-cloud` 已连接 GitHub 仓库 `chenbenkong/chongzhen-game-fixed` 的 `main` 分支：**后续改代码只需 commit 并 push 到 `main`，Cloudflare 会自动构建并发布**（构建命令 `npm run build`，输出目录 `dist`，Node 24，已绑定 D1 `DB`）。也可在 Cloudflare Dashboard 的 Deployments 里查看构建日志或手动 Retry deployment。

## 架构

| 层 | 技术 | 说明 |
|---|---|---|
| 前端 | Vite + React（`dist/`） | 与原项目一致，新增「登录 / 云端」与「排行」入口 |
| API | Cloudflare Pages Functions（`functions/api/[[path]].ts`） | 账号、存档、排行榜接口，单一入口路由 |
| 数据库 | Cloudflare D1（SQLite） | `migrations/0001_init.sql`：users / sessions / saves / runs |

## 功能

- 邮箱 + 密码注册/登录（PBKDF2-SHA256 100000 轮 + 随机盐，会话 token 放 HttpOnly Cookie，库里只存 SHA-256 摘要）
- 云存档：登录后每次手动存档 / 自动存档会自动 PUT 到 `/api/saves/:slot`；登录弹窗里可「上传本地全部存档」、把云端存档「导入本机」、删除云端存档
- 排行榜：结局时自动提交本局政绩分（同一局 `runKey` 幂等），`/api/runs/leaderboard` 公开可读
- 未登录 / 纯静态部署（GitHub Pages）时所有云端调用静默 no-op，原有本地存档与玩法不受影响

## 接口

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/health` | 否 | 健康检查 |
| POST | `/api/auth/register` | 否 | `{email,password,displayName?}` 注册并登录 |
| POST | `/api/auth/login` | 否 | `{email,password}` |
| POST | `/api/auth/logout` | 否 | 退出并清 Cookie |
| GET | `/api/auth/me` | 否 | 返回 `{user}` 或 `{user:null}` |
| GET | `/api/saves` | 是 | 云端存档摘要列表 |
| GET/PUT/DELETE | `/api/saves/:slot` | 是 | slot 为 `auto`/`1`/`2`/`3`；PUT body `{data}`，上限 1.9M UTF-8 字节 |
| POST | `/api/runs` | 是 | 提交一局成绩（账号 + runKey 幂等） |
| GET | `/api/runs/leaderboard` | 否 | 公开排行榜（`?limit=` 默认 50，上限 100） |
| GET | `/api/runs/mine` | 是 | 我的最近 20 局 |

## 本地开发验证

```bash
npm ci                              # 若已安装 depends on node_modules
npm run build                       # tsc --noEmit && vite build
# 1. 建本地 D1 表（Windows 下 TMP 需要指到可写目录，否则 workerd 会报 CreateDirectory #5）
npx wrangler d1 execute chongzhen-db --local --persist-to .wrangler/state --file=migrations/0001_init.sql
# 2. 起本地全栈服务（http://127.0.0.1:8788）
npx wrangler pages dev dist --port 8788 --persist-to .wrangler/state
```

Windows 下若 `wrangler d1 execute` 报 `miniflare-email-store CreateDirectory 拒绝访问`，在命令前设置：

```powershell
$env:TMP='<可写目录>'; $env:TEMP='<可写目录>'; $env:TMPDIR='<可写目录>'; npx wrangler d1 execute ...
```

## 正式部署（需要 Cloudflare 账号）

```bash
# 1. 登录 Cloudflare（或设置 CLOUDFLARE_API_TOKEN 环境变量）
npx wrangler login

# 2. 创建 D1 数据库，把输出的 database_id 填进 wrangler.toml（替换占位符）
npx wrangler d1 create chongzhen-db

# 3. 在线上 D1 建表
npx wrangler d1 execute chongzhen-db --remote --file=migrations/0001_init.sql

# 4. 在 Cloudflare Dashboard → Workers & Pages → Create → Pages → 连接 Git 仓库（推荐）
#    仓库选 chenbenkong/chongzhen-game-fixed，生产分支 main，构建命令 npm run build，输出目录 dist
#    然后在项目 Settings → Bindings 添加 D1 绑定：变量名 DB，数据库选 chongzhen-db
#    （也可用 API POST /pages/projects 创建 Git 关联项目，见仓库提交历史中的 cutover 脚本）
```

> 本项目当前是 Git 关联项目：直接 `wrangler pages deploy` 适用于 Direct Upload 项目，Git 关联项目请以 push 到 `main` 触发自动构建为准。

部署完成后访问 `https://chongzhen-cloud-81d.pages.dev`，标题屏底部会出现「登录 / 排行」按钮；`/api/health` 返回 `{"ok":true,"service":"chongzhen-cloud"}` 即后端生效。

## 配置要点

- `wrangler.toml` 的 `database_id` 已填入真实 id（`224972e2-f525-414c-8c29-7c60d7920b85`）；换账号或重建数据库时替换为新 id
- `compatibility_date` 为 2026-12-01，如遇兼容问题可改为当天日期
- 认证 Cookie：`HttpOnly; SameSite=Lax; Path=/`，HTTPS 下自动带 `Secure`，30 天有效
- 界面文案与接口错误信息均为中文

## 安全与限制说明

- 排行榜分数由客户端在结局时上报，服务端当前只做范围校验与去重，不做防作弊/回放校验；公开排行榜适合朋友间娱乐，若要严肃竞技需要在服务端重放结算
- 注册未做邮箱验证码与限流，公网开放前建议加 Cloudflare Turnstile / Rate Limiting
- 云端存档与本地存档双向独立：自动上传是「本地 → 云端」单向推送，云端导入本机需要玩家手动点「导入本机」
