import { getPrefs } from './prefs'

// 价格小数位按市场最小报价单位: A 股 2 位不变; 港股 10 元以下档位 0.001-0.01 → 3 位;
// 美股 1 美元以下报价到 0.0001 → 4 位。code 可空(按 A 股处理)。
export function fmtPrice(v, code) {
  if (v == null || v === 0) return '--'
  const n = parseFloat(v)
  const c = String(code || '').toUpperCase()
  if ((c.endsWith('.HK') || c.startsWith('HK.')) && Math.abs(n) < 10) return n.toFixed(3)
  if ((c.endsWith('.US') || c.startsWith('US.')) && Math.abs(n) < 1) return n.toFixed(4)
  return n.toFixed(2)
}

// ---------------------------------------------------------------------------
// 时区换算(走 Intl, 夏令时自动对)。成交时刻 trade_time / at_time 在后端统一存北京时间;
// 美股界面按美东录入/展示, 日期则一律是美东交易日(券商成交记录上的那天)。
// ---------------------------------------------------------------------------
export const US_TZ = 'America/New_York'
const BJ_TZ = 'Asia/Shanghai'
const _dtf = {}
function _parts(ms, tz) {
  const f = _dtf[tz] || (_dtf[tz] = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }))
  const o = {}
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value
  return o
}
// 某时区的墙上时间 → UTC 毫秒
function _wallToUtc(date, time, tz) {
  const [y, mo, d] = String(date).slice(0, 10).split('-').map(Number)
  const [h = 0, mi = 0, s = 0] = String(time).split(":").map(x => Number(x) || 0)
  const guess = Date.UTC(y, mo - 1, d, h, mi, s)
  const off = (ms) => {
    const p = _parts(ms, tz)
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms
  }
  let utc = guess - off(guess)
  utc = guess - off(utc)        // 跨夏令时切换点再校一次
  return utc
}
function _fmt(ms, tz, withSec) {
  const p = _parts(ms, tz)
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}${withSec ? ':' + p.second : ''}` }
}
function _shiftDate(date, days) {
  const [y, mo, d] = String(date).slice(0, 10).split('-').map(Number)
  return new Date(Date.UTC(y, mo - 1, d + days)).toISOString().slice(0, 10)
}

// 美东交易日 + 美东时刻 → 北京时间 HH:MM(存库用)。参数缺失返回原值。
export function etToBjTime(usDate, etTime) {
  if (!usDate || !etTime) return etTime
  return _fmt(_wallToUtc(usDate, etTime, US_TZ), BJ_TZ, String(etTime).length > 5).time
}

// 北京时间 HH:MM[:SS](库里的) + 美东交易日 → 美东时刻。北京时间凌晨的成交属于前一个美东日,
// 所以按"换算后美东日期 == 交易日"在前后三天里挑那个北京日期。对不上返回 null。
export function bjToEtTime(usDate, bjTime) {
  if (!usDate || !bjTime) return null
  const withSec = String(bjTime).length > 5
  const day = String(usDate).slice(0, 10)
  for (const k of [0, 1, -1]) {
    const r = _fmt(_wallToUtc(_shiftDate(day, k), bjTime, BJ_TZ), US_TZ, withSec)
    if (r.date === day) return r.time
  }
  return null
}

// 美东今天(YYYY-MM-DD), 美股表单默认日期用
export function usTodayDate() {
  return _fmt(Date.now(), US_TZ, false).date
}

export function fmtCost(v) {
  if (v == null) return '--'
  return parseFloat(v).toFixed(4)
}

export function fmtPct(v) {
  if (v == null) return '--'
  const sign = v > 0 ? '+' : ''
  return `${sign}${parseFloat(v).toFixed(2)}%`
}

export function fmtMoney(v) {
  if (v == null) return '--'
  const abs = Math.abs(v)
  // 显示偏好(账户页·显示设置): wanUnit 开 → ≥1万压缩为「万」; 关 → 千分位完整数字
  if (getPrefs().wanUnit && abs >= 10000) return (v / 10000).toFixed(2) + '万'
  return v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

// 涨跌色: 走 --color-up/--color-down 语义变量(红涨绿跌/绿涨红跌由显示设置交换),
// 不再直接 bull/bear —— 这是全站涨跌用色的中心入口, 新代码一律用它。
export function priceColor(v) {
  if (v == null || v === 0) return 'text-text-dim'
  return v > 0 ? 'text-up-bright' : 'text-down-bright'
}

export function signalLabel(s) {
  return { STRONG: '强信号', MODERATE: '中等', WEAK: '弱信号' }[s] || s
}

export function signalColor(s) {
  return {
    STRONG: 'bg-signal-strong text-white',
    MODERATE: 'bg-signal-moderate text-black',
    WEAK: 'bg-signal-weak text-text-dim',
    CLOSED: 'bg-signal-closed text-text-dim',
  }[s] || 'bg-signal-closed text-text-dim'
}

export function fmtDays(n) {
  if (n == null) return '--'
  if (n < 30) return `${n}天`
  if (n < 365) return `${Math.round(n / 30)}月`
  return `${(n / 365).toFixed(1)}年`
}

export function fmtHealthColor(level) {
  if (level === 'green') return 'text-bull-bright'
  if (level === 'yellow') return 'text-signal-moderate'
  if (level === 'red') return 'text-bear-bright'
  return 'text-text-dim'
}

export function fmtHealthEmoji(level) {
  return { green: '🟢', yellow: '🟡', red: '🔴' }[level] || '⚪'
}

export function fmtHealthLabel(level) {
  return { green: '可加仓', yellow: '仅浅档', red: '暂停加仓' }[level] || '未知'
}

// 场内 ETF/LOF 判定 — 跟后端 _is_onchain_etf 同规则 (深 1xxxxx / 沪 5xxxxx, 6 位)。
// 场内走券商佣金、按市价成交, 没有申购费, 不走 T+1 净值确认。
export function isOnchainEtf(code = '') {
  const c = String(code || '').trim()
  return c.length === 6 && /^[15]/.test(c)
}

// 基金细分类型: 'etf'(场内, 股票式市价记账) | 'open'(场外开放式, NAV T+1) | 'reits'(场内REITs, tickflow行情)。
// 用户显式选择存 asset.fund_kind; 老数据列里没值时按代码段位兜底(与 isOnchainEtf 同规则)。
export function fundKindOf(asset = {}) {
  const k = String(asset.fund_kind || '').trim().toLowerCase()
  if (k === 'etf' || k === 'open' || k === 'reits') return k
  return isOnchainEtf(asset.code) ? 'etf' : 'open'
}

// 场内口径(etf/reits/mm): 按市价/净值成交、股票式记账, 不走净值 T+1/申购赎回
//   mm = 场内货币基金(assets_classify 标记 valuation_type=quote/nav → 持仓账本 holdings/position_actions)
export function isOnchainFundKind(k) {
  return k === 'etf' || k === 'reits' || k === 'mm'
}

// 券商费率: 短 TTL 缓存. resolveFee 按 (券商名, kind) 给 {rate, min}
// fee_rate 只是旧 fees 的改名, 内容仍是费率档数组(applies_to/commission/...)。
// 三个自愈口(修"添加券商后前端不显示"):
//   1. TTL 15s —— 过期后下次 loadBrokers 重拉(另一台设备/另一窗口加的券商最迟 15s 可见)
//   2. 失败不缓存 —— 以前 fetch 失败会把 [] 缓存到天荒地老, 下拉只能靠 F5 救
//   3. 跨标签页 —— 保存方写 localStorage, 其他标签页 storage 事件清缓存并重放窗口广播
let _brokersCache = null
let _brokersCacheAt = 0
const BROKERS_CACHE_TTL = 15_000
export const BROKERS_EVENT = 'licai:brokers-changed'

export async function loadBrokers() {
  const now = Date.now()
  if (_brokersCache && now - _brokersCacheAt < BROKERS_CACHE_TTL) return _brokersCache
  try {
    const r = await fetch('/api/brokers')
    _brokersCache = await r.json()
    _brokersCacheAt = now
  } catch {
    return _brokersCache || []      // 失败保留旧值且不落缓存, 下次调用重试
  }
  return _brokersCache
}
export function clearBrokersCache() { _brokersCache = null; _brokersCacheAt = 0 }

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === 'licai:brokers-changed') {
      clearBrokersCache()
      try { window.dispatchEvent(new CustomEvent(BROKERS_EVENT)) } catch {}
    }
  })
}

// 资产类别 → 资产小类(assets_classify.sub_assets_type)。账户来自 /api/brokers:
// 账户能结算哪些品种完全由券商费率档 fee_rate 的 applies_to 决定, 不靠账户上钉住单一小类。
export const ASSET_BROKER_TYPE = {
  A: 'a_comm_stock', HK: 'hk_comm_stock', US: 'us_comm_stock',
  a_stock: 'a_comm_stock', etf: 'cn_etf_fund', hk_stock: 'hk_comm_stock', us_stock: 'us_comm_stock',
  FUND: ['cn_etf_fund', 'cn_lof_fund', 'cn_reits_fund'],
  CRYPTO: 'crypto_spot', BOT: 'crypto_spot',
  FUT: ['cn_futures', 'hk_futures', 'us_futures'],
  OPT: ['cn_options', 'hk_options', 'us_options', 'hk_warrant'],
}
const listOf = (t) => {
  const w = ASSET_BROKER_TYPE[t]
  return Array.isArray(w) ? w : (w ? [w] : [])
}

// 费率档覆盖的小类: applies_to 优先, 自定义档 key 就是小类
export function feeSubsOf(f) {
  if (Array.isArray(f?.applies_to) && f.applies_to.length) return f.applies_to
  return f?.key ? [f.key] : []
}
const covers = (f, subs) => feeSubsOf(f).some(s => subs.includes(s))

// 下拉按资产类型筛账户: 只看 fee_rate 费率档 applies_to 覆盖的品种; 同名账户只出一次
export function brokersOfType(brokers, t) {
  const list = listOf(t)
  if (!list.length) return brokers || []
  const seen = new Set()
  return (brokers || []).filter(b => {
    if (seen.has(b.name)) return false
    const ok = (b.fee_rate || []).some(f => covers(f, list))
    if (ok) seen.add(b.name)
    return ok
  })
}

// 图片压缩: 最长边 maxDim, JPEG 质量 0.85。File → data URL(头像/目录 logo 上传共用)
export function compressImage(file, maxDim = 256) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('读取文件失败'))
    reader.onload = () => {
      const img = new Image()
      img.onerror = () => reject(new Error('图片解析失败'))
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height))
        const w = Math.max(1, Math.round(img.width * scale))
        const h = Math.max(1, Math.round(img.height * scale))
        const canvas = document.createElement('canvas')
        canvas.width = w; canvas.height = h
        canvas.getContext('2d').drawImage(img, 0, 0, w, h)
        resolve(canvas.toDataURL('image/jpeg', 0.85))
      }
      img.src = reader.result
    }
    reader.readAsDataURL(file)
  })
}
