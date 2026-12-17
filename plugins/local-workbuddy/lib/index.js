// WorkBuddy 本机插件 —— dsh-go 手机 App 原生面板 + 原 dsh-connect-workbuddy 宿主能力。
//
// 2026-12-18 合并：原 `dsh-connect-workbuddy` 的完整宿主代码（模型 provider、账号池、
// 签到、额度路由、设置与设备 SDK 等）已打包进本目录 `lib/workbuddy/`，由本插件的
// `apply()` 直接挂载，不再依赖 profile 里是否还装着那个旧插件。原生面板仍通过
// 本机 `/plugins/dsh-connect-workbuddy/*` 路由读数据、切账号、签到——这些路由现在
// 由本插件自己提供给宿主，所以卸载旧的 `dsh-connect-workbuddy` 后功能照常。
//
// 数据源与网页版**完全一致**：都走宿主自己的 /plugins/dsh-connect-workbuddy/*，
// 所以两处读数不可能分叉。这里不缓存、不持久化任何凭据，只转发渲染用的数字。
//
// 视图与数据的分工：`view` 只画结构并用 `{"$":"data.xxx"}` 绑定；真实内容由
// `data` 推出去，桥接负责算差量。list 的 items 不能逐行绑定，所以整份列表作为一个
// data 字段推。

import { createHash, createHmac } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { join, dirname } from 'node:path'
import {
  apply as applyWorkBuddyHost,
  Config as WorkBuddyHostConfig,
} from './workbuddy/index.js'

export const name = 'local-workbuddy'

/**
 * 原 dsh-connect-workbuddy 的配置 schema：宿主按它校验并回填本插件配置行的
 * `config`（账号选择、regions、账号池、cliBridge 等仍在原位置）。设置服务也靠
 * 它把配置页挂到本插件的 entry id 下。
 */
export const Config = WorkBuddyHostConfig

/**
 * 原宿主半侧需要 llm 与 settings；原生面板部分则等 dshGo 服务（见 apply 内的
 * ctx.inject）。把这两个服务声明进顶层 inject，Cordis 才会等服务可用后再调 apply。
 */
export const inject = ['llm', 'settings']

/** 宿主上的插件路由前缀。 */
const BASE = '/plugins/dsh-connect-workbuddy'

/** 引擎跑在哪个端口；拿不到环境变量时按 dsh web 的默认值。 */
function hostBase() {
  const port = process.env.DSH_WEB_PORT ?? process.env.DSH_PORT ?? '3080'
  return `http://127.0.0.1:${port}`
}

/**
 * 本机 DSH 的浏览器会话 cookie 名与值。
 *
 * 宿主给每条路由都加了一道闸（dsh-app 的 route-guard.diff）：除 `/connect` 与
 * `/oauth/callback` 外，任何路由都要过 Connection 的 Host/Origin 校验**加**一个
 * 浏览器 cookie 或 API 凭证，否则一律 401。所以插件自己的 `/plugins/...` 路由
 * 也不是「本机就能随便读」——这正是它防 DNS-rebinding 的方式。
 *
 * 这里是同一个进程、同一个 $DSH_HOME，读得到 `browser-session` 记录的密钥，
 * 就能按宿主的规则签一个合法 cookie（`$DSH_HOME/bin/balance.mjs` 用的是同一套
 * 办法）。cookie 只活在内存里，不落盘、不外发、不进日志。
 *
 * 签不出来就返回 undefined，请求退化成匿名——那时宿主会 401，面板显示「读不到
 * 数据」，不会假装成功。
 */
function sessionCookie(authority) {
  try {
    const home = process.env.DSH_HOME ?? '/root/.dsh'
    const text = readFileSync(join(home, '.credentials.yaml'), 'utf8')
    const found = text.match(/client-connection\/browser-session:[\s\S]*?secret:\s*(\S+)/)
    if (found === null) return undefined
    const secret = Buffer.from(found[1].trim().replace(/^["']|["']$/g, ''), 'base64url')
    const body = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const name = 'dsh-auth-' + Buffer.from(createHash('sha256').update(authority).digest()).toString('base64url')
    const issuedAt = Date.now()
    const payload = body({ version: 1, authority, issuedAt, expiresAt: issuedAt + 86_400_000 })
    const signature = Buffer.from(createHmac('sha256', secret).update(payload).digest()).toString('base64url')
    return `${name}=v1.${payload}.${signature}`
  } catch {
    return undefined
  }
}

/**
 * 带会话凭证请一次宿主路由，返回 Response。
 *
 * `timeoutMs` 默认 10 秒——读接口都在这之内。签到这类串行打上游的写操作要
 * 单独放宽（三个账号逐个读状态再领取，实测 10 秒不够）。调用方也可以传
 * `init.signal` 把自己的取消信号接进来，延后效果超时时靠它停手。
 */
async function hostFetch(path, init = {}, timeoutMs = 10_000) {
  const authority = new URL(hostBase()).host
  const cookie = sessionCookie(authority)
  if (cookie === undefined) return undefined
  try {
    return await fetch(`${hostBase()}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        origin: hostBase(),
        cookie,
        ...(init.headers ?? {}),
      },
      // 调用方给了 signal 就用它的（延后效果超时要能中止）；否则按自己的超时。
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return undefined
  }
}

/** 读宿主一个 JSON 路由；失败返回 undefined，由调用方决定怎么显示。 */
async function getJson(path) {
  const response = await hostFetch(path)
  if (response === undefined || !response.ok) return undefined
  try {
    return await response.json()
  } catch {
    return undefined
  }
}

/** 千分位 + 最多两位小数，与网页版同一套格式。 */
function fmt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(value)
}

/** 月/日 时:分。 */
function when(atMs) {
  if (typeof atMs !== 'number' || atMs <= 0) return ''
  return new Date(atMs).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
}

/** 一行账号的副标题：最近到期，没有就省略。 */
function subtitleOf(account) {
  const amount = account.next?.amount
  const at = account.next?.atMs
  if (typeof amount !== 'number' || typeof at !== 'number') return undefined
  return `最近到期 ${fmt(amount)}（${when(at)}）`
}

/**
 * 消耗记录。
 *
 * ## 为什么要自己记
 *
 * 宿主没有「每天花了多少」的接口：`/usage` 只给当前余额，`turnCredits` 是这个
 * 进程生命周期内的累计（重启归零，而且只覆盖当前账号）。上游的账单接口
 * （`/v2/billing/meter/*`）只回余额，不回按日流水。
 *
 * 所以唯一诚实的做法是**采样余额、自己算差**：每次读快照时记下每个账号的
 * 余额，与上一次比较，减少的部分算消耗，增加的部分算充值/签到（不计入消耗，
 * 也不把基线往下拉）。这样签到 +100 不会被算成负消耗。
 *
 * ## 为什么基线要分日
 *
 * 「今日消耗」必须从当天第一次观测开始算，不能沿用昨天的 last；「累计消耗」
 * 则是所有已观测日期之和。两者都在这个文件里滚动保存。
 *
 * ## 边界（会写进面板文案，不假装精确）
 *
 * - 从第一次采样开始记，之前的花费看不到。
 * - 引擎停机期间发生的消耗会在下次采样时一次性计入「今天」。
 * - 记录每个账号保留 90 天，更早的按日条目被丢弃（累计值不受影响）。
 */
const USAGE_STATE_VERSION = 1
const USAGE_KEEP_DAYS = 90

/** 状态文件位置：与 `local-balance.json` 同一个 state 目录。 */
function usageStatePath() {
  const home = process.env.DSH_HOME ?? '/root/.dsh'
  return join(home, 'dsh-go', 'state', 'local-workbuddy-usage.json')
}

/** 本地日历日 `YYYY-MM-DD`（上游按本地零点重置，不能用 UTC）。 */
function localDayKey(nowMs = Date.now()) {
  const d = new Date(nowMs)
  const p = (n) => `${n}`.padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 读状态文件；损坏就当空的，不让一个坏文件把面板打死。 */
function readUsageState() {
  try {
    const raw = JSON.parse(readFileSync(usageStatePath(), 'utf8'))
    if (raw === null || typeof raw !== 'object') return { version: USAGE_STATE_VERSION, accounts: {} }
    if (raw.version !== USAGE_STATE_VERSION) return { version: USAGE_STATE_VERSION, accounts: {} }
    return { version: USAGE_STATE_VERSION, accounts: raw.accounts ?? {} }
  } catch {
    return { version: USAGE_STATE_VERSION, accounts: {} }
  }
}

/** 原子写：先写临时文件再 rename，避免中途崩掉留下半个 JSON。 */
function writeUsageState(state) {
  const path = usageStatePath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(state))
    renameSync(tmp, path)
  } catch {
    // 写不进去就算了：面板少两行数字，不影响额度本身。
  }
}

/**
 * 用当前余额更新一个账号的消耗记录，返回它的今日 / 累计消耗。
 *
 * `balance` 为 undefined（额度接口没读到）时只回已有记录，不推进基线——
 * 拿「读不到」当 0 会把一整天的消耗算成充值。
 */
function recordUsage(state, accountId, balance) {
  const today = localDayKey()
  const entry = state.accounts[accountId] ??= { days: {}, total: 0, addedTotal: 0, since: today }
  const day = entry.days[today] ??= { baseline: balance, last: balance, consumed: 0, added: 0 }

  if (typeof balance === 'number' && Number.isFinite(balance)) {
    if (typeof day.last !== 'number') {
      // 这一天的第一条真实数字：建立基线。
      day.baseline = balance
      day.last = balance
    } else {
      const delta = balance - day.last
      if (delta < 0) day.consumed += -delta
      else if (delta > 0) { day.added += delta; entry.addedTotal += delta }
      day.last = balance
    }
  }

  // 滚动清理：只留最近 90 天，累计值不动。
  const keys = Object.keys(entry.days).sort()
  if (keys.length > USAGE_KEEP_DAYS) {
    for (const old of keys.slice(0, keys.length - USAGE_KEEP_DAYS)) {
      const dropped = entry.days[old]
      entry.total += dropped?.consumed ?? 0
      delete entry.days[old]
    }
  }

  const live = Object.values(entry.days).reduce((sum, d) => sum + (d?.consumed ?? 0), 0)
  return {
    today: day.consumed ?? 0,
    total: entry.total + live,
    addedToday: day.added ?? 0,
    since: entry.since,
  }
}

/**
 * 取某一个区域的账号快照。
 *
 * 合并方式与网页版 `wb-data.ts` 的 `mergeAccounts` 保持一致：以
 * `account-credits` 为准（它回答「每个账号有多少钱」），用 `usage` 补
 * 「当前用的是谁」。两份都拿不到时返回 undefined，面板显示提示而不是空列表。
 */
async function snapshotOf(region) {
  const [usage, credits] = await Promise.all([
    getJson(`${BASE}/usage?region=${region}&detail=full`),
    getJson(`${BASE}/account-credits?region=${region}`),
  ])
  if (usage === undefined) return undefined

  const currentId = typeof usage.accountId === 'string' ? usage.accountId : ''
  const rows = new Map()

  for (const item of Array.isArray(credits?.accounts) ? credits.accounts : []) {
    if (item === null || typeof item !== 'object' || typeof item.id !== 'string') continue
    rows.set(item.id, {
      id: item.id,
      name: typeof item.accountName === 'string' ? item.accountName : '',
      credits: typeof item.credits === 'number' ? item.credits : undefined,
      next: item.nextExpiry,
    })
  }
  // 额度接口失败时，usage 里还有账号——不能因此让账号凭空消失。
  for (const item of Array.isArray(usage.accounts) ? usage.accounts : []) {
    if (item === null || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id : ''
    if (id === '' || rows.has(id)) continue
    rows.set(id, {
      id,
      name: typeof item.accountName === 'string' ? item.accountName : '',
      credits: undefined,
      next: undefined,
    })
  }

  const accounts = [...rows.values()].sort((a, b) =>
    Number(b.id === currentId) - Number(a.id === currentId))

  // 记一笔消耗。只有拿到了真实余额才推进基线：读不到时给已有记录，
  // 不把「读不到」当成「余额归零」。
  const state = readUsageState()
  for (const account of accounts) {
    account.usage = recordUsage(state, account.id, account.credits)
  }
  writeUsageState(state)

  const todayConsumed = accounts.reduce((sum, a) => sum + (a.usage?.today ?? 0), 0)

  // 余额不足账本汇总（Web 插件在收到 hard_credit / soft_rate 时记录）。
  // 读不到就没有——面板不显示这一块，不编造数字。
  const quotaCaps = usage.quotaCaps !== null && typeof usage.quotaCaps === 'object'
    ? usage.quotaCaps : undefined

  return {
    region,
    signedIn: usage.status === 'signed-in',
    message: typeof usage.message === 'string' ? usage.message : '',
    currentId,
    currentName: typeof usage.accountName === 'string' ? usage.accountName : '',
    total: typeof usage.credits?.total === 'number' ? usage.credits.total : undefined,
    checkin: usage.checkin,
    todayConsumed,
    quotaCaps,
    accounts,
  }
}

/** 哪个区域有登录就用哪个；都没登录回退国内版。 */
async function bestSnapshot() {
  const cn = await snapshotOf('cn')
  if (cn !== undefined && cn.signedIn) return cn
  const other = await snapshotOf('global')
  if (other !== undefined && other.signedIn) return other
  return cn ?? other
}

/**
 * 正在进行的登录，key 是宿主给的 `loginId`。
 *
 * 只放在内存里：登录会话本身在宿主那边就不落盘，引擎一重启就失效，这里也没
 * 有必要留。存着的目的只有一个——面板重开时能告诉用户「上一次那笔还在等」。
 */
const polls = new Map()

/**
 * 最近一次一键签到的结果。
 *
 * 存在内存里就够：它是「刚才那一按发生了什么」的即时反馈，重启后没有意义。
 * 面板把它渲染成一行，用户不用去翻 Toast（Toast 会自己消失）。
 */
let lastCheckin = undefined

/**
 * 登录完成后要通知的监听者。
 *
 * 后台轮询跑在 handler 之外，没有 `emit` 可用；但登录成功后账号表变了，面板必须
 * 自己更新，否则用户得手动点刷新（实测就是这样，很难理解）。所以 `data` 启动时
 * 在这里登记一个回调，轮询收尾时调用它重新推一次数据。
 */
const loginListeners = new Set()

/** 通知所有监听者「账号表变了」。 */
function notifyLoginChanged() {
  for (const listener of loginListeners) {
    try {
      listener()
    } catch { /* 某个面板已经关掉了，忽略 */ }
  }
}

/** 一次登录最多等这么久；宿主那边的会话是 600 秒，这里留一点余量。 */
const LOGIN_TIMEOUT_MS = 620_000

/**
 * 申请一次登录。
 *
 * 形状来自宿主的 `POST /plugins/dsh-connect-workbuddy/oauth?action=start`：
 * `{ loginId, verificationUri, expiresIn }`。拿不到就返回 undefined，由调用方
 * 给用户一句人话，不抛。
 */
async function startLogin(region) {
  const response = await hostFetch(`${BASE}/oauth?region=${region}&action=start`, { method: 'POST' })
  if (response === undefined || !response.ok) return undefined
  let body
  try {
    body = await response.json()
  } catch {
    return undefined
  }
  const loginId = typeof body?.loginId === 'string' ? body.loginId : ''
  const verificationUri = typeof body?.verificationUri === 'string' ? body.verificationUri : ''
  if (loginId === '' || verificationUri === '') return undefined
  return {
    loginId,
    verificationUri,
    expiresInSeconds: typeof body.expiresIn === 'number' && body.expiresIn > 0 ? body.expiresIn : 600,
  }
}

/**
 * 后台轮询一次登录，直到完成或超时。
 *
 * 为什么不 await：用户要在浏览器里输手机号、收验证码，可能几分钟，而面板的
 * action handler 只有 3 秒可用（`handlerTimeoutMs`）。先返回 `link` 把用户送进
 * 浏览器，轮询在后台慢慢等。
 */
function pollLoginUntilDone(loginId) {
  const deadline = Date.now() + LOGIN_TIMEOUT_MS
  polls.set(loginId, { startedAt: Date.now(), done: false, accountName: undefined, error: undefined })

  const tick = async () => {
    const state = polls.get(loginId)
    if (state === undefined || state.done) return
    if (Date.now() > deadline) {
      state.done = true
      state.error = '登录超时，请重新开始'
      return
    }
    const response = await hostFetch(`${BASE}/oauth?region=cn&action=poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginId }),
    })
    if (response === undefined) {
      notifyLoginChanged()
      setTimeout(() => { void tick() }, 2000)
      return
    }
    let body
    try {
      body = await response.json()
    } catch {
      notifyLoginChanged()
      setTimeout(() => { void tick() }, 2000)
      return
    }
    if (body?.done !== true) {
      // 还在等：通知面板重画一次，让「已等待 N 秒」跟着走。
      // 不通知的话整块内容只在打开面板时算过一次，秒数会一直停在 1。
      notifyLoginChanged()
      setTimeout(() => { void tick() }, 2000)
      return
    }
    state.done = true
    if (typeof body.error === 'string' && body.error !== '') {
      const text = body.error.toLowerCase()
      state.error = text.includes('not found') || text.includes('timed out')
        ? '登录已失效，请重新开始'
        : text.includes('another region')
          ? '这次登录属于另一个区域'
          : '登录失败，请重试'
      notifyLoginChanged()
      return
    }
    state.accountName = typeof body.accountName === 'string' ? body.accountName : undefined
    // 凭据已落库：让打开着的面板立刻重读账号表，新账号直接出现。
    notifyLoginChanged()
  }

  void tick()
}

/**
 * 面板里显示登录进度的那一行。
 *
 * - 还在等：显示已等待秒数（用户知道后台没卡住）。
 * - 刚成功：显示「已添加」，几秒后自己消失（账号行已经出现了，不需要常驻）。
 * - 失败/超时：显示原因，同样几秒后清掉，避免下次打开还挂着一条旧错误。
 * - 已经过去很久的记录直接丢弃，`polls` 不会无限增长。
 */
function loginProgressNode() {
  const now = Date.now()
  let waiting
  let failed
  let added

  for (const [loginId, state] of polls) {
    const age = now - state.startedAt
    // 结束超过 30 秒的记录已经没意义，顺手回收。
    if (state.done && age > 30_000) {
      polls.delete(loginId)
      continue
    }
    if (!state.done) {
      waiting ??= `已发送授权链接，等待登录完成…（${Math.round(age / 1000)} 秒）`
      continue
    }
    if (state.error !== undefined) failed ??= state.error
    else added ??= state.accountName === undefined ? '账号已添加' : `已添加账号 ${state.accountName}`
  }

  if (waiting !== undefined) return { type: 'callout', tone: 'info', text: waiting }
  if (failed !== undefined) return { type: 'callout', tone: 'warn', text: failed }
  if (added !== undefined) return { type: 'callout', tone: 'good', text: added }
  return undefined
}

/**
 * 把快照摊成视图要的数据模型。
 *
 * 输出的是**标量字段 + 列表 + 表格行**，不是整棵子树——视图那边是固定结构，
 * 只是把这些值绑进去。为什么不做成「data 生成整棵 children」：App 实测不展开
 * 数组型的 `children` 绑定（显示成「暂无数据」），而 `list.items` 和
 * `table.rows` 的绑定是能用的。
 *
 * ## 为什么消耗改用 table 而不是挂在 list 的 subtitle 上
 *
 * 上一版把「今日 / 累计」塞进账号行的 subtitle，实测被行高和省略号截断，
 * 两个数字只能看到一个半。`table` 是 App 里唯一「放不下时横向滑动」的组件
 * （组件文档写明），所以把四个数字放进列里而不是拼成一句话，数字再长也不会
 * 被吃掉——这正是这次要修的问题。
 *
 * 文案为空时给 `undefined`：App 对空字符串会画出一个没有文字的空色块（实测
 * 就是那条黄色空条），给 undefined 时该行直接是「—」或空列表，不会出现空块。
 */
function dataOf(snapshot) {
  const progress = loginProgressNode()

  if (snapshot === undefined) {
    return {
      notice: '读不到 WorkBuddy 数据，请确认插件已装好。',
      currentName: '—',
      total: '—',
      todayTotal: '—',
      allTotal: '—',
      usageCaption: undefined,
      checkinText: undefined,
      usageRows: [],
      capRows: [],
      capCaption: undefined,
      accounts: [],
    }
  }

  if (!snapshot.signedIn) {
    return {
      notice: '还没有登录 WorkBuddy，点下面的「添加账号」。',
      currentName: '—',
      total: '—',
      todayTotal: '—',
      allTotal: '—',
      usageCaption: undefined,
      checkinText: undefined,
      usageRows: [],
      capRows: [],
      capCaption: undefined,
      accounts: snapshot.accounts.map(account => ({
        title: account.name === '' ? '未命名账号' : account.name,
        ...(subtitleOf(account) === undefined ? {} : { subtitle: subtitleOf(account) }),
        icon: 'account',
      })),
    }
  }

  const checkin = snapshot.checkin
  const checkinText = checkin !== undefined && checkin.active === true
    ? (checkin.todayCheckedIn === true ? `今天已签到（连续 ${checkin.streakDays ?? 0} 天）` : '今天还没签到')
    : undefined

  // 一键签到的结果行：只保留 60 秒，之后自然消失（那是刚才那一按的反馈，
  // 不是需要长期挂着的事实）。
  let checkinResult
  if (lastCheckin !== undefined && Date.now() - lastCheckin.at < 60_000) {
    const parts = []
    if (lastCheckin.claimed > 0) parts.push(`${lastCheckin.claimed} 个已领取`)
    if (lastCheckin.already > 0) parts.push(`${lastCheckin.already} 个今天已签`)
    if (lastCheckin.failed > 0) parts.push(`${lastCheckin.failed} 个失败`)
    checkinResult = `${lastCheckin.total} 个账号：${parts.join('，')}`
  } else if (lastCheckin !== undefined && Date.now() - lastCheckin.at >= 60_000) {
    lastCheckin = undefined
  }

  // 消耗合计：今日是所有账号当天消耗之和，累计是所有账号从开始记录起之和。
  let todaySum = 0
  let allSum = 0
  let sinceEarliest = ''
  for (const account of snapshot.accounts) {
    const usage = account.usage
    if (usage === undefined) continue
    todaySum += usage.today ?? 0
    allSum += usage.total ?? 0
    const since = usage.since ?? ''
    if (since !== '' && (sinceEarliest === '' || since < sinceEarliest)) sinceEarliest = since
  }

  // 每个账号一行，四列全部给出，不做字符串拼接。
  const usageRows = snapshot.accounts.map(account => {
    const usage = account.usage
    const isCurrent = account.id === snapshot.currentId
    const name = account.name === '' ? '未命名账号' : account.name
    return [
      isCurrent ? `${name}（当前）` : name,
      account.credits === undefined ? '读取失败' : fmt(account.credits),
      usage === undefined ? '—' : fmt(usage.today ?? 0),
      usage === undefined ? '—' : fmt(usage.total ?? 0),
    ]
  })

  // 余额不足观测：每账号的日上限下限（来自 Web 插件的 quotaCaps）。
  // 没触发过的账号显示「—」，不编造。
  const caps = snapshot.quotaCaps !== undefined ? snapshot.quotaCaps : {}
  const capRows = snapshot.accounts.map(account => {
    const isCurrent = account.id === snapshot.currentId
    const name = account.name === '' ? '未命名账号' : account.name
    const cap = caps[account.id]
    if (cap === undefined) return [isCurrent ? `${name}（当前）` : name, '—', '0 天', '—', '—']
    const day = typeof cap.lastExhaustedDay === 'string' ? cap.lastExhaustedDay.slice(5) : '—'
    // 重置时间只展示上游报文里实际声明的时刻（Web 插件解析后放进
    // quotaCaps.lastResetAtMs）；没读到就显示「—」，不猜零点。
    const resetAt = typeof cap.lastResetAtMs === 'number' ? (when(cap.lastResetAtMs) || '—') : '—'
    return [
      isCurrent ? `${name}（当前）` : name,
      `${fmt(cap.observedMaxDayConsumed ?? 0)}`,
      `${cap.daysObserved ?? 0} 天`,
      day,
      resetAt,
    ]
  })
  const capCount = Object.keys(caps).length

  return {
    notice: progress === undefined ? undefined : progress.text,
    currentName: snapshot.currentName === '' ? '—' : snapshot.currentName,
    total: fmt(snapshot.total),
    todayTotal: fmt(todaySum),
    allTotal: fmt(allSum),
    usageCaption: sinceEarliest === ''
      ? '余额采样自本次安装，之前的花费看不到'
      : `自 ${sinceEarliest} 起按余额差记录`,
    capRows,
    capCaption: capCount === 0
      ? '还没有触发过余额不足；触发后会自动记录当天的消耗，逐步逼近真实日上限'
      : `已记录 ${capCount} 个账号的余额不足触发；日上限下限=触发当天的消耗；重置时间取自上游限流报文，未声明则显示「—」`,
    checkinText,
    checkinResult,
    usageRows,
    accounts: snapshot.accounts.map(account => {
      const isCurrent = account.id === snapshot.currentId
      return {
        title: account.name === '' ? '未命名账号' : account.name,
        ...(subtitleOf(account) === undefined ? {} : { subtitle: subtitleOf(account) }),
        trailing: account.credits === undefined ? '额度读取失败' : `${fmt(account.credits)} 积分`,
        icon: isCurrent ? 'check' : 'account',
        ...(isCurrent ? {} : { action: { id: 'switch', args: { accountId: account.id, name: account.name } } }),
      }
    }),
  }
}

export function apply(ctx, config) {
  // 真实宿主里 llm/settings 已由顶层 inject 保证可用；dsh-go 插件检查器
  // (`check.mjs --load`) 的测试 ctx 没有这两个服务，那里跳过宿主半侧，只
  // 验证原生面板。不要在缺失服务时硬调，否则会掩盖真正的启动错误。
  const hostReady = typeof ctx?.get === 'function'
    && ctx.get('llm') !== undefined
    && ctx.get('settings') !== undefined
  if (hostReady) {
    // 嵌入的完整 WorkBuddy 宿主半侧：注册模型 provider、本机路由与后台任务。
    // 设置命名空间取本插件 entry id（local-workbuddy），配置行已随迁移一起挪过来。
    applyWorkBuddyHost(ctx, config ?? {})
  }

  ctx.inject(['dshGo'], (ctx) => {
    // 输入框上方的常驻读数：当前账号的剩余积分。
    ctx.dshGo.strip('credit', (scope, emit) => {
      let alive = true
      const tick = async () => {
        const snapshot = await bestSnapshot()
        if (!alive) return
        if (snapshot === undefined) {
          emit({ text: 'WorkBuddy —', icon: 'wallet', tone: 'bad' })
          return
        }
        if (!snapshot.signedIn) {
          emit({ text: 'WorkBuddy 未登录', icon: 'wallet', tone: 'warn' })
          return
        }
        emit({ text: `WorkBuddy ${fmt(snapshot.total)} 积分`, icon: 'wallet' })
      }
      void tick()
      const timer = setInterval(() => { void tick() }, 300_000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    })

    // 面板：结构用绑定，内容由 data 推。
    ctx.dshGo.panel('accounts', {
      /**
       * 视图把整棵内容树连同**空行过滤**交给 data 生成。
       *
       * 为什么不让 view 自己拼结构：`view` 拿不到运行时数据，只能写绑定；而
       * 绑定解析成空串时 App 仍会画一个空的 `callout` 色块（实测是截图里那条
       * 没有文字的黄条）。所以「这一行要不要出现」必须在有数据的 `data` 里决定。
       *
       * 视图仍然负责外壳（标题、类型、刷新按钮），内容部分是一个 `children`
       * 绑定——App 支持 `{"$": "data.children"}` 直接展开一个数组。
       */
      /**
       * 视图：结构写死，内容用**逐字段绑定**。
       *
       * 试过把整棵子树作为一个绑定（`children: {"$": "data.children"}`）：schema
       * 允许，检查器也通过，但 App 实测渲染成「暂无数据」——数组类型的绑定在这个
       * 位置没被展开。改成固定几个容器、各自绑定一个标量之后恢复正常。
       *
       * 所以这里的分工是：
       *   - 固定的行（当前账号/剩余积分/签到/提示）各自绑一个标量；
       *   - 账号列表绑 `data.accounts`（`list.items` 明确接受绑定，实测可用）；
       *   - 消耗明细绑 `data.usageRows`（`table.rows` 同样接受绑定）；
       *   - 空字符串的提示行 App 会画成空色块，因此由 data 决定文案，
       *     没有内容时给一个空数组让 list / table 自己收起来。
       */
      view: () => ({
        v: 1,
        type: 'stack',
        title: 'WorkBuddy 账号',
        children: [
          { type: 'callout', text: { $: 'data.notice' }, tone: 'info' },
          { type: 'metric', label: '当前账号', value: { $: 'data.currentName' } },
          { type: 'metric', label: '剩余积分', value: { $: 'data.total' }, tone: 'info' },
          // 消耗合计放在剩余积分下面，两个数字各自一个 metric：
          // 拼成一句「今日 x / 累计 y」在小屏上会被截掉后半截。
          { type: 'metric', label: '今日消耗', value: { $: 'data.todayTotal' }, tone: 'warn' },
          { type: 'metric', label: '累计消耗', value: { $: 'data.allTotal' } },
          { type: 'callout', text: { $: 'data.checkinText' }, tone: 'good' },
          { type: 'callout', text: { $: 'data.checkinResult' }, tone: 'info' },
          { type: 'text', text: '逐账号消耗' },
          // 表格是唯一「放不下就横向滑动」的组件，四个数字一列一个，
          // 不会被行高或省略号吃掉。
          {
            type: 'table',
            columns: [
              { label: '账号', align: 'start' },
              { label: '剩余', align: 'end' },
              { label: '今日消耗', align: 'end' },
              { label: '累计消耗', align: 'end' },
            ],
            rows: { $: 'data.usageRows' },
          },
          { type: 'text', text: { $: 'data.usageCaption' }, tone: 'muted' },
          // 余额不足观测：触发过才会出现表格。
          { type: 'text', text: '每日上限观测（余额不足触发时记录）' },
          {
            type: 'table',
            columns: [
              { label: '账号', align: 'start' },
              { label: '日上限下限', align: 'end' },
              { label: '观测天数', align: 'end' },
              { label: '最近触发', align: 'end' },
              { label: '重置时间', align: 'end' },
            ],
            rows: { $: 'data.capRows' },
          },
          { type: 'text', text: { $: 'data.capCaption' }, tone: 'muted' },
          { type: 'text', text: '账号池（点一行切换）' },
          { type: 'list', items: { $: 'data.accounts' } },
          {
            type: 'actions',
            items: [
              { label: '一键签到', action: 'checkinAll', icon: 'check', style: 'primary' },
              { label: '添加账号', action: 'addAccount', icon: 'add' },
            ],
          },
        ],
      }),

      data: (scope, emit) => {
        let alive = true
        const push = async () => {
          const snapshot = await bestSnapshot()
          if (!alive) return
          emit(dataOf(snapshot))
        }
        // 登录在后台完成时，这个回调让面板立刻刷新（见 `loginListeners`）。
        loginListeners.add(push)
        void push()
        return () => {
          alive = false
          loginListeners.delete(push)
        }
      },
      actions: {
        reload: () => ({ refresh: true }),

        /**
         * 一键签到：给本机**所有已登录账号**各领一次今日签到（含不在账号池里的）。
         *
         * ## 为什么用池批量接口而不是逐账号调
         *
         * 宿主已经实现了这件事（`POST /pool?action=checkin` → `checkinAllAccounts`），
         * 它会先读每个账号的状态，已签到的报 `already`（不重复领），没签到的才
         * `claimed`。逐账号自己调会绕过这层幂等判断，还可能撞上上游的
         * 「今天已签到」错误（实测 400 / code 10001）。
         *
         * ## 覆盖范围
         *
         * 宿主的一键签到覆盖本机所有已登录账号，不再只限账号池成员。
         * 新增账号无需手工加池，签到会自动带上它（池成员资格只约束会花
         * 积分的批量测试/自动换号）。
         *
         * ## 为什么改成延后效果（这一版修的问题）
         *
         * 宿主这个接口是**串行**打上游的：先给每个池成员读一次签到状态，再逐个
         * 领取，每次都是真实网络往返。三个账号实测 5–15 秒，偶尔更久。
         *
         * 而面板的 handler 只有 **3 秒**，App 3 秒内收不到效果就判定「无响应」，
         * 结果那条响应还会被丢弃——用户看到的就是「WorkBuddy 无响应，要重新进来
         * 才看到结果」。旧代码在这里 `await` 整个请求，正好踩在这个上限上。
         *
         * 改成 `pending` + `result`：点按后立刻回等待状态（App 在按钮上转小环），
         * 真正的结果最多 60 秒后到，走同一条通道推 `patch`。超时或用户取消时
         * `signal` 触发，请求被真正中止，不留下继续跑的野任务。
         */
        checkinAll: () => ({
          pending: { label: '正在签到', timeoutMs: 60_000 },
          result: async (signal) => {
            // 签到是串行打上游的写操作，给它 55 秒（比延后窗口短 5 秒，
            // 免得请求还在飞、App 那边已经判定超时）。
            const response = await hostFetch(
              `${BASE}/pool?region=cn&action=checkin`,
              { method: 'POST', signal },
              55_000,
            )
            if (response === undefined || !response.ok) {
              return { toast: '签到失败，请稍后再试' }
            }
            let body
            try {
              body = await response.json()
            } catch {
              return { toast: '签到返回异常' }
            }
            const rows = Array.isArray(body?.rows) ? body.rows : []
            if (rows.length === 0) return { toast: '没有已登录的账号' }

            let claimed = 0
            let already = 0
            let failed = 0
            for (const row of rows) {
              if (row?.status === 'claimed') claimed += 1
              else if (row?.status === 'already') already += 1
              else failed += 1
            }

            // 结果写成一句人话，只报真正发生的事。
            const parts = []
            if (claimed > 0) parts.push(`${claimed} 个已领取`)
            if (already > 0) parts.push(`${already} 个今天已签`)
            if (failed > 0) parts.push(`${failed} 个失败`)
            lastCheckin = { at: Date.now(), claimed, already, failed, total: rows.length }

            // 必须推 `patch`：只回 toast 的话面板不会重画，「刚才签到几个」那一行
            // 要等到下次打开才出现（第一版就是这样，实测点了看不到结果）。
            // 顺手重新读一次快照，让积分和签到状态也是新的。
            const after = await bestSnapshot()
            return {
              toast: `签到：${parts.join('，')}`,
              patch: dataOf(after),
            }
          },
        }),

        /**
         * 添加账号：申请一次登录、把授权页交给系统浏览器、然后轮询结果。
         *
         * ## 为什么这样编排
         *
         * 手机上没有「弹窗」这个概念，`link` 效果是唯一能让用户在真实浏览器里
         * 完成登录的通道（用户确认后由 App 打开）。所以流程是：
         *
         *   1. 向宿主申请 `loginId` + `verificationUri`
         *   2. 先把链接交给用户（`link` 效果），同时**在后台开始轮询**
         *   3. 用户登录完成 → 宿主把凭据写进 vault → 下一次面板数据就有新账号
         *
         * ## 为什么先回 `link` 而不是等轮询完
         *
         * `link` 属于「静态效果」，必须在 handler 里立刻返回；而轮询要等用户
         * 在浏览器里操作，可能要几分钟，远超 handler 的 3 秒上限。所以这里
         * 返回 `link` + 一条说明，轮询放到**不阻塞返回的后台任务**里，完成后
         * 通过 `patch` 把新账号推回面板。
         *
         * 轮询状态存在模块级 Map 里（`polls`），key 是 loginId；面板再次打开时
         * 如果还有在跑的登录，`data` 会把进度写进内容树，用户看得到。
         */
        addAccount: async () => {
          const started = await startLogin('cn')
          if (started === undefined) {
            return { toast: '拿不到授权链接，请稍后再试' }
          }
          pollLoginUntilDone(started.loginId)
          return {
            link: started.verificationUri,
            toast: '登录完成后账号会自动出现',
          }
        },
        switch: async (scope, event) => {
          const accountId = event?.value?.accountId
          const target = event?.value?.name ?? ''
          if (typeof accountId !== 'string' || accountId === '') return { toast: '没有可切换的账号' }
          const response = await hostFetch(`${BASE}/__save`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ field: 'accounts', value: { cn: accountId } }),
          })
          if (response === undefined || !response.ok) return { toast: '切换失败，请重试' }

          // 回读确认真生效了（写成功 ≠ 生效，与网页版同一条规则）。
          const after = await bestSnapshot()
          if (after?.currentId !== accountId) return { toast: '没切换成功，请重试' }

          // 用 `patch` 把新内容直接推回去，而不是只回一个 `refresh`。
          //
          // 实测：`{ refresh: true }` 从面板内的点按回来时没有让界面重画（当前
          // 账号仍显示旧的那个，额度也没变）。`patch` 是显式的数据合并，走的是
          // 同一条 feed 通道，界面一定会收到 —— 而且省掉一次重取。
          return {
            toast: `已切换到 ${target}`,
            patch: dataOf(after),
          }
        },
      },
    })
  })
}
