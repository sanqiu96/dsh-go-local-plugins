// 节点监控 v0.3.0
//
// 两项改动：
//  1) 延迟测试重写。旧版用裸 net.connect 测 TCP 握手，在手机上会被本地透明代理
//     立刻应答（连 192.0.2.1 这种不可路由地址都「成功」），数字毫无意义。
//     新版改成三层，每一层都要求对端真的回数据才算通过：
//       · 裸 TCP   —— 只当参考，单独标注「易被本地代理伪造」
//       · Reality  —— 真做一次 TLS1.3 握手拿到 fallback 证书，这才是真实往返
//       · 出口 IP  —— 落到哪个机房、是不是东京，顺手核对线路
//     再加「连续采样取分位」，避免单次抖动误导。
//  2) 解除 / 恢复限速。走 SSH 到服务器改 tc qdisc，操作前先读真实状态，
//     幂等执行（重复 add/del 会报 Error: Exclusivity flag / handle of zero）。
//     SSH 单程 3-4 秒，超过 handler 的 3 秒上限，所以用 pending 延后效果。
import net from 'node:net'
import tls from 'node:tls'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFileSync } from 'node:fs'

const pexec = promisify(execFile)

export const name = 'local-vps-monitor'

const HOST = '45.32.141.109'
const PORT = 443
const SNI = 'www.bing.com'
const IFACE = 'enp1s0'
const MAX_HISTORY = 30
const POLL_MS = 60000
const SAMPLE_N = 5          // 「重新测延迟」连采几次取中位数
const SAMPLE_GAP_MS = 250

// ── SSH ───────────────────────────────────────────────────────────────────
// 密钥从文档里记的路径读，也可用环境变量覆盖。读不到就让限速功能显示「不可用」，
// 而不是抛异常把整个面板搞挂。
const KEY_PATH =
  process.env.VPS_SSH_KEY || '/root/workspace/clash-build/id_ed25519'
const SSH_PORT = process.env.VPS_SSH_PORT || '22'
const SSH_USER = process.env.VPS_SSH_USER || 'root'

function sshBaseArgs() {
  return [
    '-i', KEY_PATH,
    '-o', 'BatchMode=yes',              // 绝不卡在密码提示上
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=5',
    '-o', 'LogLevel=ERROR',
    '-p', SSH_PORT,
    `${SSH_USER}@${HOST}`,
  ]
}

function sshReady() {
  try {
    readFileSync(KEY_PATH)
    return true
  } catch {
    return false
  }
}

async function sshRun(cmd, timeoutMs = 25000) {
  const t0 = Date.now()
  try {
    const { stdout } = await pexec('ssh', [...sshBaseArgs(), cmd], {
      timeout: timeoutMs,
      maxBuffer: 1 << 20,
    })
    return { ok: true, out: String(stdout).trim(), ms: Date.now() - t0 }
  } catch (err) {
    const msg = String(err && (err.stderr || err.message) || '未知错误').trim()
    return { ok: false, out: '', err: msg.split('\n')[0].slice(0, 120), ms: Date.now() - t0 }
  }
}

// ── tc 限速 ───────────────────────────────────────────────────────────────
// 服务器上现有两种状态：
//   限速中  qdisc tbf ... rate 100Mbit burst 128Kb lat 50ms
//   已解除  qdisc fq  ...（内核默认）
// 三档策略。数字都是实测出来的，不是拍脑袋：
//   100mbit/128kb  原来保守档，实测 11.7 MB/s
//   500mbit/5mb    新档。burst 必须放大——5mb 实测刚好 504 Mbps，
//                  1mb 只有 455、3mb 478，都跑不满
//   off            完全解除，实测 136 MB/s
const PROFILES = {
  slow:  { label: '保守 100Mbit', cmd: `tc qdisc add dev ${IFACE} root tbf rate 100mbit burst 128kb latency 50ms`, rate: '100Mbit', burst: '128Kb' },
  fast:  { label: '500Mbit',      cmd: `tc qdisc add dev ${IFACE} root tbf rate 500mbit burst 5mb latency 50ms`,   rate: '500Mbit', burst: '5Mb' },
  off:   { label: '全速',          cmd: null, rate: null, burst: null },
}

/** 读真实状态。返回 { ok, limited, rateText, raw } */
/** 读服务器流量用量。走 /usr/local/bin/traffic-stat.sh（随插件一起部署）。 */
async function readTraffic() {
  const r = await sshRun('/usr/local/bin/traffic-stat.sh')
  if (!r.ok) return { ok: false, raw: r.err || 'SSH 失败' }
  try {
    const j = JSON.parse(r.out)
    return {
      ok: true,
      rx: Number(j.rx_bytes) || 0,
      tx: Number(j.tx_bytes) || 0,
      monthRx: Number(j.month_rx_bytes) || 0,
      monthTx: Number(j.month_tx_bytes) || 0,
      quota: Number(j.quota_bytes) || 0,
      quotaGb: Number(j.quota_gb) || 0,
      usedPct: Number(j.used_pct) || 0,
      basis: String(j.basis || ''),
      at: Date.now(),
    }
  } catch (e) {
    return { ok: false, raw: '输出解析失败' }
  }
}

/** 字节转人类可读 */
function fmtBytes(n) {
  if (!n || n < 0) return '—'
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(v >= 10 ? 1 : 2)} ${u[i]}`
}

async function readShaping() {
  const r = await sshRun(`tc qdisc show dev ${IFACE}`)
  if (!r.ok) return { ok: false, limited: null, raw: r.err || 'SSH 失败' }
  const raw = r.out
  const limited = /\btbf\b/.test(raw)
  if (!limited) {
    return { ok: true, limited: false, profile: 'off', rateText: '', raw: raw.split('\n')[0].slice(0, 120) }
  }
  const m = raw.match(/rate\s+([0-9.]+)([KMG]?)bit/i)
  let profile = 'slow'
  let rateText = ''
  if (m) {
    const v = parseFloat(m[1])
    const unit = (m[2] || '').toUpperCase()
    const mbps = unit === 'G' ? v * 1000 : unit === 'M' ? v : v / 1000
    profile = mbps >= 400 ? 'fast' : 'slow'
    rateText = `${m[1]}${m[2]}bit`
    const b = raw.match(/burst\s+([0-9.]+[KMG]?b)/i)
    if (b) rateText += ` / burst ${b[1]}`
  }
  return { ok: true, limited: true, profile, rateText, raw: raw.split('\n')[0].slice(0, 120) }
}

/** 切到指定档位。幂等：已是目标档位就直接返回，不发多余命令。 */
async function setProfile(profile) {
  const before = await readShaping()
  if (!before.ok) return { ok: false, changed: false, err: before.raw }
  if (before.profile === profile) {
    return { ok: true, changed: false, state: before }
  }
  const spec = PROFILES[profile]
  const cmd = spec.cmd
    ? `tc qdisc del dev ${IFACE} root 2>/dev/null; ${spec.cmd}`
    : `tc qdisc del dev ${IFACE} root 2>/dev/null || true`
  const r = await sshRun(cmd)
  if (!r.ok) return { ok: false, changed: false, err: r.err }
  const after = await readShaping()
  if (!after.ok) return { ok: false, changed: true, err: after.raw }
  if (after.profile !== profile) {
    return { ok: false, changed: true, err: '命令执行后档位未变成目标值', state: after }
  }
  return { ok: true, changed: true, state: after }
}

// ── 延迟探测 ──────────────────────────────────────────────────────────────

/** 裸 TCP。只证明"有东西回应了"，本地代理会伪造，仅作参考。 */
function probeTcp(timeoutMs = 5000) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const sock = net.connect({ host: HOST, port: PORT })
    let done = false
    const finish = (ok, reason) => {
      if (done) return
      done = true
      try { sock.destroy() } catch {}
      resolve({ ok, ms: Date.now() - t0, reason: reason || null })
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('timeout', () => finish(false, '超时'))
    sock.once('error', (e) => finish(false, (e && e.code) || '失败'))
  })
}

/**
 * Reality 握手：完整走一次 TLS1.3，对端会回 bing 的 fallback 证书。
 * 拿到 secureConnect 才计时结束 —— 这是手机到东京的真实往返，本地代理伪造不了
 * （伪造的代理会在 1ms 内 connect，但拿不到真证书，这里会卡到超时）。
 */
function probeReality(timeoutMs = 9000) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    let settled = false
    let sock
    const finish = (ok, reason, meta) => {
      if (settled) return
      settled = true
      try { sock && sock.destroy() } catch {}
      resolve({ ok, ms: Date.now() - t0, reason: reason || null, meta: meta || null })
    }
    try {
      sock = tls.connect({
        host: HOST,
        port: PORT,
        servername: SNI,
        rejectUnauthorized: false,   // Reality 下客户端本就不校验证书链
        minVersion: 'TLSv1.2',
      })
    } catch (e) {
      return finish(false, (e && e.code) || '构造失败')
    }
    sock.setTimeout(timeoutMs)
    sock.once('secureConnect', () => {
      let meta = null
      try {
        const cert = sock.getPeerCertificate() || {}
        meta = {
          proto: sock.getProtocol() || '',
          san: String(cert.subjectaltname || '').slice(0, 80),
        }
      } catch {}
      finish(true, null, meta)
    })
    sock.once('timeout', () => finish(false, '超时'))
    sock.once('error', (e) => finish(false, (e && e.code) || '握手失败'))
  })
}

/** 出口 IP：确认流量真的落在东京，同时给出这条链路的实际可用性。 */
async function probeEgress(timeoutMs = 12000) {
  const t0 = Date.now()
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetch('https://ipinfo.io/json', { signal: ctl.signal })
    if (!res.ok) return { ok: false, ms: Date.now() - t0, reason: `HTTP ${res.status}` }
    const j = await res.json()
    return {
      ok: true,
      ms: Date.now() - t0,
      ip: String(j.ip || ''),
      city: String(j.city || ''),
      country: String(j.country || ''),
      org: String(j.org || '').slice(0, 48),
    }
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, reason: (e && e.name) || '失败' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 一轮完整探测。
 * 顺序有意义：先 Reality（最接近真实使用），再 TCP（对照），最后出口 IP。
 * 用 Promise.all 并发，但每个都有自己的超时，互不拖累。
 */
async function runFullProbe(withEgress = false) {
  const [reality, tcp, egress] = await Promise.all([
    probeReality(),
    probeTcp(),
    withEgress ? probeEgress() : Promise.resolve(state.last ? state.last.egress : null),
  ])
  const sample = {
    reality,
    tcp,
    egress,
    at: Date.now(),
    // 结论口径：只有 Reality 通了才算节点真的可用。TCP 通但 Reality 不通 = 端口开着但协议层不通。
    ok: reality.ok,
  }
  state.last = sample
  state.history.push(reality.ok ? reality.ms : -1)
  if (state.history.length > MAX_HISTORY) state.history.shift()
  return sample
}

/** 连采 N 次 Reality，取中位数 —— 单次结果抖动太大，中位数才是这条线路的代表值。 */
async function sampleReality(n = SAMPLE_N) {
  const out = []
  for (let i = 0; i < n; i++) {
    const r = await probeReality()
    out.push(r)
    if (i < n - 1) await sleep(SAMPLE_GAP_MS)
  }
  const good = out.filter((r) => r.ok).map((r) => r.ms).sort((a, b) => a - b)
  const median = good.length === 0 ? null : good[Math.floor(good.length / 2)]
  const p90 = good.length === 0 ? null : good[Math.min(good.length - 1, Math.ceil(good.length * 0.9) - 1)]
  return {
    n,
    okCount: good.length,
    loss: Math.round(((n - good.length) / n) * 100),
    median,
    min: good[0] ?? null,
    max: good[good.length - 1] ?? null,
    p90,
    samples: out,
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 状态 ──────────────────────────────────────────────────────────────────
const state = {
  history: [],      // 每轮 Reality 延迟，-1 表示失败
  last: null,       // 最近一次完整探测
  sample: null,     // 最近一次连采结果
  shaping: null,    // { ok, limited, profile, rateText, raw, at }
  traffic: null,    // { ok, rx, tx, monthTx, quota, usedPct, at }
  daily: null,      // { ok, days[], updatedAt, at }
  since: Date.now(),
  busy: false,
}

function summarize() {
  const h = state.history
  const total = h.length
  const okCount = h.filter((v) => v >= 0).length
  const rate = total === 0 ? 0 : Math.round((okCount / total) * 100)
  const good = h.filter((v) => v >= 0)
  const avg = good.length === 0 ? null : Math.round(good.reduce((a, b) => a + b, 0) / good.length)
  const best = good.length === 0 ? null : Math.min(...good)
  const worst = good.length === 0 ? null : Math.max(...good)
  return { total, okCount, rate, avg, best, worst }
}

function uptimeText() {
  const sec = Math.floor((Date.now() - state.since) / 1000)
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return h > 0 ? `${h} 小时 ${m} 分` : `${m} 分钟`
}

// ── 每日汇总 ──────────────────────────────────────────────────────────────
// 数据来自服务器 /var/lib/clash-daily/history.json（daily-history.py 维护）。
// 每行 = 北京自然日，含流量 + 当天采集的态势快照。

const DAILY_LIMIT = 14   // 面板只展示最近 14 天，再多画不下

async function readDaily() {
  const r = await sshRun('/usr/local/bin/daily-history.py dump --days ' + DAILY_LIMIT)
  if (!r.ok) return { ok: false, raw: r.err || 'SSH 失败' }
  try {
    const j = JSON.parse(r.out)
    const days = Array.isArray(j.days) ? j.days : []
    return { ok: true, days, updatedAt: j.updated_at || '', count: j.count || days.length, at: Date.now() }
  } catch (e) {
    return { ok: false, raw: '输出解析失败' }
  }
}

/** 按天判断健康度，用于给色 */
function dayTone(d) {
  const s = d.snapshot || {}
  if (s.xray && s.xray !== 'active') return 'bad'
  if (s.disk_pct >= 85) return 'warn'
  if (s.mem_pct >= 85) return 'warn'
  return 'good'
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.panel('vps-panel', {
      view: (scope, caps) => {
        const zh = !String(caps && caps.locale).startsWith('en')
        const t = (a, b) => (zh ? a : b)
        return {
          v: 2,
          type: 'stack',
          title: t('节点状态', 'Node status'),
          children: [
            {
              type: 'callout',
              text: { $: 'data.stateText' },
              tone: { $: 'data.stateTone' },
            },
            {
              type: 'metric',
              label: t('节点延迟（Reality 握手）', 'Latency (Reality handshake)'),
              value: { $: 'data.latency' },
              tone: { $: 'data.tone' },
              caption: t(
                '真实 TLS1.3 往返，本地代理伪造不了；裸 TCP 只作对照',
                'Real TLS1.3 round trip; the bare TCP number is reference only',
              ),
            },
            {
              type: 'keyValue',
              items: [
                [t('服务器', 'Server'), `${HOST}:${PORT}`],
                [t('线路', 'Route'), { $: 'data.route' }],
                [t('裸 TCP', 'Bare TCP'), { $: 'data.tcpText' }],
                [t('出口 IP', 'Egress IP'), { $: 'data.egressText' }],
                [t('在线率', 'Uptime'), { $: 'data.rate' }],
                [t('平均延迟', 'Average'), { $: 'data.avg' }],
                [t('最好 / 最差', 'Best / Worst'), { $: 'data.range' }],
                [t('连采结果', 'Sampled'), { $: 'data.sampleText' }],
                [t('探测次数', 'Probes'), { $: 'data.count' }],
                [t('本次运行', 'Running for'), { $: 'data.uptime' }],
              ],
            },
            {
              type: 'chart',
              kind: 'line',
              categories: { $: 'data.labels' },
              series: [{ name: t('延迟 ms', 'ms'), values: { $: 'data.history' } }],
              unit: 'ms',
              caption: t(
                '最近 30 次 Reality 握手，0 表示该次失败',
                'Last 30 Reality handshakes, 0 means failed',
              ),
            },

            // ── 流量 ──────────────────────────────────────────────────
            { type: 'text', text: { $: 'data.trafficTitle' }, style: { weight: 'bold' } },
            {
              type: 'callout',
              text: { $: 'data.trafficText' },
              tone: { $: 'data.trafficTone' },
            },
            {
              type: 'progress',
              value: { $: 'data.trafficBar' },
              max: 100,
              label: { $: 'data.trafficLabel' },
              caption: { $: 'data.trafficDetail' },
              tone: { $: 'data.trafficTone' },
            },
            {
              type: 'keyValue',
              items: [
                [t('本月出站', 'Month out'), { $: 'data.trafficUsed' }],
                [t('套餐配额', 'Quota'), { $: 'data.trafficQuota' }],
                [t('服务器累计', 'Server total'), { $: 'data.trafficTotal' }],
              ],
            },

            // ── 限速控制 ──────────────────────────────────────────────
            { type: 'text', text: { $: 'data.shapingTitle' }, style: { weight: 'bold' } },
            {
              type: 'callout',
              text: { $: 'data.shapingText' },
              tone: { $: 'data.shapingTone' },
            },
            {
              type: 'keyValue',
              items: [
                [t('当前策略', 'Current qdisc'), { $: 'data.shapingRaw' }],
                [t('实测上行', 'Measured upload'), { $: 'data.shapingSpeed' }],
              ],
            },
            {
              type: 'actions',
              items: [
                { label: t('保守 100M', '100M'), action: { id: 'setShaping', args: { profile: 'slow' } }, icon: 'power' },
                { label: t('上限 500M', '500M'), action: { id: 'setShaping', args: { profile: 'fast' } }, icon: 'bolt' },
                { label: t('全速', 'Full'), action: { id: 'setShaping', args: { profile: 'off' } }, icon: 'play' },
                { label: t('刷新', 'Refresh'), action: 'refreshAll', icon: 'refresh' },
              ],
            },

            {
              type: 'actions',
              items: [
                { label: t('测一轮延迟', 'Probe once'), action: 'probe', icon: 'refresh' },
                { label: t('连采 5 次', 'Sample ×5'), action: 'sample', icon: 'chart' },
              ],
            },
          ],
        }
      },

      data: (scope, emit, caps) => {
        const zh = !String(caps && caps.locale).startsWith('en')
        const t = (a, b) => (zh ? a : b)
        let alive = true

        const push = () => {
          if (!alive) return
          const s = summarize()
          const l = state.last
          const sh = state.shaping
          const sm = state.sample

          // ── 延迟 ──
          const r = l && l.reality
          const egress = l && l.egress
          const tcp = l && l.tcp

          // 这里的出口是「这台手机自己」的出口，走的是本机网络（成都 · 中国移动），
          // 不是节点出口。节点出口要看服务器侧，两码事，不能混着说成「东京」。
          const route = egress && egress.ok
            ? `${egress.country || '?'} · ${egress.city || '?'}`
            : (egress ? t('获取失败', 'lookup failed') : t('未测', 'n/a'))

          // ── 限速文案：说明当前档位和对应速度 ──
          let shapingText
          let shapingTone
          let shapingRaw = '—'
          let shapingSpeed = '—'
          if (!sshReady()) {
            shapingText = t(
              `读不到 SSH 私钥（${KEY_PATH}），限速控制不可用`,
              `SSH key missing (${KEY_PATH}); shaping control unavailable`,
            )
            shapingTone = 'warn'
          } else if (!sh || !sh.ok) {
            shapingText = t(
              `读不到限速状态：${(sh && sh.raw) || '尚未读取'}`,
              `Cannot read shaping state: ${(sh && sh.raw) || 'not read yet'}`,
            )
            shapingTone = 'warn'
          } else if (sh.profile === 'fast') {
            shapingText = t(
              '500Mbit 上限档（burst 5Mb）。实测约 504 Mbps，给单核 CPU 留余量。',
              'Capped at 500Mbit (burst 5Mb). Measured ~504 Mbps, leaves headroom for the single core.',
            )
            shapingTone = 'good'
            shapingRaw = sh.raw
            shapingSpeed = t('约 60 MB/s（实测 504 Mbps）', '~60 MB/s (504 Mbps measured)')
          } else if (sh.profile === 'slow') {
            shapingText = t(
              '保守 100Mbit 档。实测约 11.7 MB/s。',
              'Conservative 100Mbit. Measured ~11.7 MB/s.',
            )
            shapingTone = 'info'
            shapingRaw = sh.raw
            shapingSpeed = t('约 11.7 MB/s（受 tbf 约束）', '~11.7 MB/s (tbf-capped)')
          } else {
            shapingText = t(
              '当前完全不限速（全速）。单核机器在高并发下容易卡住 SSH 和监控。',
              'No limit at all. On a single core this can starve SSH and monitoring under load.',
            )
            shapingTone = 'warn'
            shapingRaw = sh.raw
            shapingSpeed = t('约 136 MB/s（实测）', '~136 MB/s (measured)')
          }

          // ── 流量 ──
          const tr = state.traffic
          let trafficText
          let trafficTone
          let trafficUsed = '—'
          let trafficQuota = '—'
          let trafficBar = 0
          let trafficDetail = '—'
          if (!sshReady()) {
            trafficText = t('读不到 SSH 私钥，流量统计不可用', 'SSH key missing; traffic unavailable')
            trafficTone = 'warn'
          } else if (!tr || !tr.ok) {
            trafficText = t(`读不到流量：${(tr && tr.raw) || '尚未读取'}`, `Cannot read traffic: ${(tr && tr.raw) || 'not read yet'}`)
            trafficTone = 'warn'
          } else {
            trafficUsed = fmtBytes(tr.monthTx)
            trafficQuota = `${tr.quotaGb} GB`
            trafficBar = Math.min(100, Math.round(tr.usedPct * 100) / 100)
            trafficDetail = t(
              `入站 ${fmtBytes(tr.monthRx)}（不计费）· 出站 ${fmtBytes(tr.monthTx)}（计费）`,
              `In ${fmtBytes(tr.monthRx)} (free) · Out ${fmtBytes(tr.monthTx)} (billed)`,
            )
            const p = tr.usedPct
            if (p >= 90) {
              trafficText = t(`已用 ${p.toFixed(1)}%，接近配额上限`, `${p.toFixed(1)}% used, near quota`)
              trafficTone = 'bad'
            } else if (p >= 70) {
              trafficText = t(`已用 ${p.toFixed(1)}%，注意余量`, `${p.toFixed(1)}% used, watch the remainder`)
              trafficTone = 'warn'
            } else {
              trafficText = t(`已用 ${p.toFixed(1)}%，余量充足`, `${p.toFixed(1)}% used, plenty left`)
              trafficTone = 'good'
            }
          }

          emit({
            // 流量
            trafficTitle: t('流量用量', 'Traffic'),
            trafficLabel: tr && tr.ok ? `${trafficUsed} / ${trafficQuota}` : '—',
            trafficTotal: tr && tr.ok ? `${fmtBytes(tr.rx)} / ${fmtBytes(tr.tx)}` : '—',
            trafficText,
            trafficTone,
            trafficUsed,
            trafficQuota,
            trafficBar,
            trafficDetail,
            // 延迟
            latency: r ? (r.ok ? `${r.ms}ms` : '—') : '—',
            tone: r ? (r.ok ? (r.ms > 1200 ? 'warn' : 'good') : 'bad') : 'info',
            stateText: !l
              ? (zh ? '尚未探测' : 'Not probed yet')
              : (r && r.ok
                ? t(
                    `节点在线，Reality 握手正常（${r.meta?.proto || 'TLS'}）`,
                    `Node online, Reality handshake OK (${r.meta?.proto || 'TLS'})`,
                  )
                : t(
                    `节点异常：${(r && r.reason) || '握手失败'}`,
                    `Node problem: ${(r && r.reason) || 'handshake failed'}`,
                  )),
            stateTone: !l ? 'info' : (r && r.ok ? 'good' : 'bad'),
            route,
            tcpText: tcp
              ? (tcp.ok ? `${tcp.ms}ms（易被本地代理伪造）` : t('失败', 'failed'))
              : '—',
            egressText: egress && egress.ok
              ? `${egress.ip} · ${egress.city || egress.country}`
              : (egress ? t('失败', 'failed') : '—'),
            rate: `${s.rate}%`,
            avg: s.avg === null ? '—' : `${s.avg}ms`,
            range: s.best === null ? '—' : `${s.best} / ${s.worst} ms`,
            sampleText: sm
              ? t(
                  `中位 ${sm.median ?? '—'}ms · 波动 ${sm.min ?? '—'}–${sm.max ?? '—'} · 失败 ${sm.loss}%`,
                  `median ${sm.median ?? '—'}ms · ${sm.min ?? '—'}–${sm.max ?? '—'} · ${sm.loss}% failed`,
                )
              : t('未连采', 'not sampled'),
            count: String(s.total),
            uptime: uptimeText(),
            labels: state.history.map((_, i) => String(i + 1)),
            history: state.history.map((v) => (v < 0 ? 0 : v)),

            // 限速
            shapingTitle: t('服务器限速', 'Server shaping'),
            shapingText,
            shapingTone,
            shapingRaw,
            shapingSpeed,
          })
        }

        let egressDone = false
        const refreshShaping = async () => {
          state.shaping = { ...(await readShaping()), at: Date.now() }
          push()
        }

        const refreshTraffic = async () => {
          state.traffic = await readTraffic()
          push()
        }

        // 首次进入：先出数（Reality 单次），限速状态并行去读
        if (state.history.length === 0) {
          runFullProbe(true).then(push).catch(push)
          if (sshReady()) {
            refreshShaping().catch(() => {})
            refreshTraffic().catch(() => {})
          }
        } else {
          push()
          if (!state.shaping || Date.now() - (state.shaping.at || 0) > 120000) {
            if (sshReady()) refreshShaping().catch(() => {})
          }
          if (!state.traffic || Date.now() - (state.traffic.at || 0) > 300000) {
            if (sshReady()) refreshTraffic().catch(() => {})
          }
        }

        const timer = setInterval(() => {
          if (state.busy) return
          runFullProbe(!egressDone).then((r) => {
            // 出口 IP 每 10 轮才重查一次，够用且省请求
            if (state.history.length % 10 === 0) egressDone = false
          }).then(push).catch(() => {})
          if (state.shaping && Date.now() - (state.shaping.at || 0) > 180000) {
            if (sshReady()) refreshShaping().catch(() => {})
          }
          const trAt = state.traffic && state.traffic.at ? state.traffic.at : 0
          if (Date.now() - trAt > 300000) {
            if (sshReady()) refreshTraffic().catch(() => {})
          }
        }, POLL_MS)

        return () => {
          alive = false
          clearInterval(timer)
        }
      },

      actions: {
        // 单次完整探测（Reality + TCP + 出口 IP），约 1-2 秒，够快，用普通效果
        probe: async () => {
          state.busy = true
          try {
            const r = await runFullProbe(true)
            return {
              refresh: true,
              toast: r.reality.ok
                ? `Reality ${r.reality.ms}ms`
                : `握手失败 ${r.reality.reason || ''}`.slice(0, 36),
            }
          } finally {
            state.busy = false
          }
        },

        // 连采 5 次约 5 秒，接近 handler 3 秒上限，用 pending
        sample: () => ({
          pending: { label: '连采 5 次', timeoutMs: 30000 },
          result: async () => {
            state.busy = true
            try {
              state.sample = await sampleReality()
              await runFullProbe().catch(() => {})
              const sm = state.sample
              return {
                patch: buildPatch(),
                toast: sm.median
                  ? `中位 ${sm.median}ms · 波动 ${sm.min}–${sm.max}`
                  : '全部失败',
              }
            } finally {
              state.busy = false
            }
          },
        }),

        // SSH 一趟 3-4 秒，超过 handler 的 3 秒，必须 pending；上限 60 秒
        // args: { profile: 'slow' | 'fast' | 'off' }
        setShaping: (scope, event) => {
          const target = (event && event.value && event.value.profile) || 'fast'
          return {
            pending: { label: '切换限速', timeoutMs: 45000 },
            result: async () => {
              const cur = state.shaping
              if (!cur || !cur.ok) {
                return { toast: '还没读到限速状态，先刷新' }
              }
              if (!PROFILES[target]) {
                return { toast: '未知档位' }
              }
              const r = await setProfile(target)
              if (!r.ok) {
                return { toast: `失败：${String(r.err || '').slice(0, 30)}` }
              }
              state.shaping = { ...r.state, at: Date.now() }
              return {
                patch: buildPatch(),
                toast: r.changed ? `已切到 ${PROFILES[target].label}` : '已是该档位',
              }
            },
          }
        },

        refreshAll: async () => {
          state.shaping = { ...(await readShaping()), at: Date.now() }
          state.traffic = await readTraffic()
          return {
            refresh: true,
            toast: state.traffic.ok ? `已用 ${fmtBytes(state.traffic.monthTx)}` : '读取失败',
          }
        },

        refreshTraffic: async () => {
          state.traffic = await readTraffic()
          return {
            refresh: true,
            toast: state.traffic.ok ? `已用 ${fmtBytes(state.traffic.monthTx)}` : '读取失败',
          }
        },

        refreshShaping: async () => {
          state.shaping = { ...(await readShaping()), at: Date.now() }
          return {
            refresh: true,
            toast: state.shaping.ok
              ? `当前 ${PROFILES[state.shaping.profile]?.label || '未知'}`
              : '读取失败',
          }
        },
      },
    })

    // ── 每日汇总面板 ─────────────────────────────────────────────────────
    ctx.dshGo.panel('daily-panel', {
      view: (scope, caps) => {
        const zh = !String(caps && caps.locale).startsWith('en')
        const t = (a, b) => (zh ? a : b)
        return {
          v: 2,
          type: 'stack',
          title: t('每日汇总', 'Daily summary'),
          children: [
            {
              type: 'callout',
              text: { $: 'data.headline' },
              tone: { $: 'data.headlineTone' },
            },
            {
              type: 'chart',
              kind: 'hbar',
              categories: { $: 'data.chartLabels' },
              series: [
                { name: t('出站 GB', 'Out GB'), values: { $: 'data.chartTx' } },
                { name: t('入站 GB', 'In GB'), values: { $: 'data.chartRx' } },
              ],
              unit: 'GB',
              caption: t('最近 14 天流量（北京时间自然日）', 'Last 14 days (Beijing calendar days)'),
            },
            {
              type: 'table',
              columns: [
                { label: t('日期', 'Date') },
                { label: t('出站', 'Out') },
                { label: t('入站', 'In') },
                { label: t('状态', 'Status') },
              ],
              rows: { $: 'data.rows' },
            },
            {
              type: 'keyValue',
              items: [
                [t('数据更新', 'Updated'), { $: 'data.updatedAt' }],
                [t('已记录', 'Recorded'), { $: 'data.countText' }],
                [t('保留策略', 'Retention'), t('90 天', '90 days')],
              ],
            },
            {
              type: 'actions',
              items: [
                { label: t('刷新', 'Refresh'), action: 'refreshDaily', icon: 'refresh' },
                { label: t('补采今天', 'Collect today'), action: 'collectToday', icon: 'download' },
              ],
            },
            {
              type: 'text',
              text: t(
                '每天 07:00 自动归档前一天。状态列：● 正常 / ● 注意 / ● 异常',
                'Auto-archived daily at 07:00. Status: ● ok / ● warn / ● bad',
              ),
              tone: 'muted',
            },
          ],
        }
      },

      data: (scope, emit, caps) => {
        const zh = !String(caps && caps.locale).startsWith('en')
        const t = (a, b) => (zh ? a : b)
        let alive = true

        const push = () => {
          if (!alive) return
          const d = state.daily
          if (!d || !d.ok) {
            emit({
              headline: d ? t(`读不到每日数据：${d.raw || '未知'}`, `Cannot read daily data: ${d.raw || 'unknown'}`) : t('正在读取…', 'Loading…'),
              headlineTone: 'warn',
              chartLabels: [],
              chartTx: [],
              chartRx: [],
              rows: [],
              updatedAt: d && d.updatedAt ? d.updatedAt.slice(0, 16).replace('T', ' ') : '—',
              countText: '—',
            })
            return
          }
          // 图表按时间正序（左旧右新）；表格按时间倒序（最新在上）
          const asc = [...d.days].sort((a, b) => (a.date < b.date ? -1 : 1))
          const desc = [...asc].reverse()

          const toGb = (n) => Math.round(((n || 0) / 1024 ** 3) * 100) / 100

          emit({
            headline: t(
              `共 ${d.count} 天记录，最新 ${desc[0] ? desc[0].date : '—'}`,
              `${d.count} days recorded, latest ${desc[0] ? desc[0].date : '—'}`,
            ),
            headlineTone: 'info',
            chartLabels: asc.map((x) => x.date.slice(5)),
            chartTx: asc.map((x) => toGb(x.tx)),
            chartRx: asc.map((x) => toGb(x.rx)),
            rows: desc.map((x) => {
              const s = x.snapshot || {}
              const mark = dayTone(x) === 'good' ? '●' : dayTone(x) === 'warn' ? '◐' : '○'
              const bits = []
              if (s.xray) bits.push(s.xray === 'active' ? 'xray ok' : 'xray down')
              if (s.shaping) bits.push(s.shaping)
              if (s.tls_ms) bits.push(`${s.tls_ms}ms`)
              if (s.banned_now) bits.push(`封${s.banned_now}`)
              return [
                x.date.slice(5),
                `${toGb(x.tx).toFixed(2)} GB`,
                `${toGb(x.rx).toFixed(2)} GB`,
                `${mark} ${bits.join(' · ') || t('仅流量', 'traffic only')}`,
              ]
            }),
            updatedAt: d.updatedAt ? d.updatedAt.slice(0, 16).replace('T', ' ') : '—',
            countText: t(`${d.count} 天`, `${d.count} days`),
          })
        }

        const refresh = async () => {
          state.daily = await readDaily()
          push()
        }

        if (sshReady()) {
          if (!state.daily || Date.now() - (state.daily.at || 0) > 600000) refresh().catch(() => {})
          else push()
        } else {
          state.daily = { ok: false, raw: '读不到 SSH 私钥' }
          push()
        }

        return () => { alive = false }
      },

      actions: {
        refreshDaily: async () => {
          state.daily = await readDaily()
          return {
            refresh: true,
            toast: state.daily.ok ? `${state.daily.count} 天` : '读取失败',
          }
        },
        // 补采今天（含态势快照），SSH 一趟 3-4 秒，走 pending
        collectToday: () => ({
          pending: { label: '归档今天', timeoutMs: 45000 },
          result: async () => {
            // 显式传北京今天：脚本默认收昨天（给 cron 用的），按钮语义是"今天"
            const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
            const r = await sshRun(`/usr/local/bin/daily-history.py collect ${today}`)
            state.daily = await readDaily()
            return {
              patch: (() => {
                const d = state.daily
                const desc = [...(d.days || [])].sort((a, b) => (a.date < b.date ? 1 : -1))
                const toGb = (n) => Math.round(((n || 0) / 1024 ** 3) * 100) / 100
                return {
                  headline: `共 ${d.count} 天记录，最新 ${desc[0] ? desc[0].date : '—'}`,
                  headlineTone: 'info',
                  rows: desc.map((x) => {
                    const st = x.snapshot || {}
                    const mark = dayTone(x) === 'good' ? '●' : dayTone(x) === 'warn' ? '◐' : '○'
                    const bits = []
                    if (st.xray) bits.push(st.xray === 'active' ? 'xray ok' : 'xray down')
                    if (st.shaping) bits.push(st.shaping)
                    if (st.tls_ms) bits.push(`${st.tls_ms}ms`)
                    return [x.date.slice(5), `${toGb(x.tx).toFixed(2)} GB`, `${toGb(x.rx).toFixed(2)} GB`, `${mark} ${bits.join(' · ') || '仅流量'}`]
                  }),
                  updatedAt: d.updatedAt ? d.updatedAt.slice(0, 16).replace('T', ' ') : '—',
                  countText: `${d.count} 天`,
                }
              })(),
              toast: r.ok ? '已归档今天' : '归档失败',
            }
          },
        }),
      },
    })
  })
}

/** pending 结果里只能带 patch，把数据整理成和 data() 里 emit 的一样。 */
function buildPatch() {
  const s = summarize()
  const l = state.last
  const sh = state.shaping
  const sm = state.sample
  const r = l && l.reality
  const patch = {
    latency: r ? (r.ok ? `${r.ms}ms` : '—') : '—',
    tone: r ? (r.ok ? (r.ms > 1200 ? 'warn' : 'good') : 'bad') : 'info',
    rate: `${s.rate}%`,
    avg: s.avg === null ? '—' : `${s.avg}ms`,
    range: s.best === null ? '—' : `${s.best} / ${s.worst} ms`,
    count: String(s.total),
    labels: state.history.map((_, i) => String(i + 1)),
    history: state.history.map((v) => (v < 0 ? 0 : v)),
  }
  if (sm) {
    patch.sampleText = `中位 ${sm.median ?? '—'}ms · 波动 ${sm.min ?? '—'}–${sm.max ?? '—'} · 失败 ${sm.loss}%`
  }
  if (sh && sh.ok) {
    patch.shapingRaw = sh.raw
    if (sh.profile === 'fast') {
      patch.shapingText = '500Mbit 上限档（burst 5Mb）。实测约 504 Mbps，给单核 CPU 留余量。'
      patch.shapingTone = 'good'
      patch.shapingSpeed = '约 60 MB/s（实测 504 Mbps）'
    } else if (sh.profile === 'slow') {
      patch.shapingText = '保守 100Mbit 档。实测约 11.7 MB/s。'
      patch.shapingTone = 'info'
      patch.shapingSpeed = '约 11.7 MB/s（受 tbf 约束）'
    } else {
      patch.shapingText = '当前完全不限速（全速）。单核机器在高并发下容易卡住 SSH 和监控。'
      patch.shapingTone = 'warn'
      patch.shapingSpeed = '约 136 MB/s（实测）'
    }
  }
  return patch
}
