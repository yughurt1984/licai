import * as React from 'react'
import { isDerivSub } from './components/portfolio/constants'

// 全局错误边界: 渲染崩溃时把堆栈画在页面上(而不是整页白屏)。
// 生产/开发都生效 —— 白屏排查的成本远高于多几行兜底代码。
class _ErrBoundary extends React.Component {
  state = { err: null }
  static getDerivedStateFromError(err) { return { err } }
  render() {
    if (this.state.err) {
      const stack = String((this.state.err && this.state.err.stack) || this.state.err)
      return (
        <div className="min-h-screen bg-bg p-4">
          <pre className="whitespace-pre-wrap text-[12px] text-bear bg-surface border border-bear/40 rounded-lg p-3"
            style={{ fontFamily: 'ui-monospace, monospace' }}>{stack}</pre>
          <button onClick={() => { this.setState({ err: null }); try { window.location.hash = 'portfolio' } catch {} }}
            className="mt-2 px-3 py-1.5 rounded-md border border-border text-text-dim text-[12px] cursor-pointer">
            重试
          </button>
        </div>
      )
    }
    return this.props.children
  }
}
import { useState, useEffect, useCallback, useRef } from 'react'
import { useWebSocket } from './hooks/useWebSocket'
import { api, fetchJSON, AUTH_EVENT } from './hooks/useApi'
import AuthPage from './components/AuthPage'
import Header from './components/Header'
import Sidebar, { NAV } from './components/Sidebar'
import Dashboard from './components/Dashboard'
import RiskBanner from './components/RiskBanner'
import StaleBundleNotice from './components/StaleBundleNotice'
import UnifiedPortfolio from './components/UnifiedPortfolio'
import AILedger from './components/AILedger'
import Rankings from './components/Rankings'
import { GlobalStockModal } from './components/ask/stockOpener'
import TradePlans, { PlanToast, PLAN_EVENT } from './components/TradePlans'
import AccountPage from './components/AccountPage'
import { initPrefs, resetPrefs } from './prefs'
import EditModal from './components/EditModal'
import TransactionHistory from './components/TransactionHistory'
// 市场·开盘情绪
import MorningBriefing from './components/MorningBriefing'
import SentimentThermometer from './components/SentimentThermometer'
// 市场·板块
import SectorShare from './components/SectorShare'
import SectorMatrix from './components/SectorMatrix'
import SectorOpportunities from './components/SectorOpportunities'
// 市场·大盘股池
import MarketPools from './components/MarketPools'
import AnalyzerLists from './components/AnalyzerLists'
// 市场·资金机构 / 宏观 / 资讯
import ProviderInstTheme from './components/ProviderInstTheme'
import PortfolioNews from './components/PortfolioNews'
// 我的·资金现金流
import Cashflow from './components/Cashflow'
// 我的·绩效基准
import BenchmarkCompare from './components/BenchmarkCompare'
import SectorRadar from './components/SectorRadar'
import PortfolioCurve from './components/PortfolioCurve'
import ExcessCurve from './components/ExcessCurve'
import PnlCalendar from './components/PnlCalendar'
// 我的·复盘
import AITradeReview from './components/AITradeReview'
import EntryReview from './components/EntryReview'

// 合法 view key。setView 与 hash 初始化共用 —— 只在初始化校验的话,
// 运行时传入非法 key(历史上有已删视图的残留调用)会让内容区渲染成空白。
// 直接从侧栏 NAV 派生, 不再手抄一份: 两份列表漂移时两个方向都是静默失败
// (NAV 多一个 → 点了跳回持仓; 这边多一个 → 一个谁也点不到的页), 都不报错。
const VIEWS = NAV.flatMap(s => s.items.map(i => i.key))
const normalizeView = (v) => (VIEWS.includes(v) ? v : 'portfolio')

// 已退役视图的 deep-link 改派: 收藏夹/历史记录里的旧 hash 不至于落回持仓页。
// profile → 设置页(账户已并入设置); allocation/ask → 持仓(功能已下线)。
const RETIRED_VIEW = { profile: 'settings', allocation: 'portfolio', ask: 'portfolio' }

// hash → view。初始化和 hashchange(前进/后退键) 共用这一份, 两处各写一份必然漂移。
// 支持 #view?k=v 形式的 deep-link(子参数由各组件自行读取)。
function resolveHash() {
  const raw = (window.location.hash || '').slice(1)
  let h = raw.split('?')[0]
  if (RETIRED_VIEW[h]) h = RETIRED_VIEW[h]
  // 退役 deep-link #rankings?t=pools: 股池不再是榜单的一个页签, 已经是【市场】下的
  // 独立页。这是"整页搬走"而不是"页签改名", 所以在这里改派到那一页 —— 落回榜单
  // 随便挑一个页签(会静默落到「涨幅」)给的是另一份数据, 等于骗人。
  if (h === 'rankings' && new URLSearchParams(raw.split('?')[1] || '').get('t') === 'pools') {
    // 改写 hash 会再触发一次 hashchange, 那一次 h 已是 pools、不再命中这个分支, 会收敛
    try { window.location.hash = 'pools' } catch { /* 忽略, 视图已经切对了 */ }
    // 走 normalizeView 而不是直接 return: 万一哪天 'pools' 从 NAV 里下掉,
    // 这里跟着回落持仓页, 而不是把一个不存在的 key 塞进 state 渲染成空白。
    return normalizeView('pools')
  }
  return normalizeView(h)
}

// 与 BenchmarkCompare/SectorRadar 同款的 section 外壳 + 标题带。给"自身没有卡壳"的
// 组件用: 那类组件原先住在别的卡内部(根节点只是 mb-3), 单独上页会浮在背景上。
// [&>div]:mb-0 抹掉组件自带的 mb-3, 否则会和页面 space-y-3 叠成双份间距。
function CardShell({ title, sub, children }) {
  return (
    <section className="rounded-xl border border-border bg-surface/60 overflow-hidden"
      style={{ animation: 'fade-up 0.4s ease-out' }}>
      <div className="px-3 md:px-5 py-3 border-b border-border flex items-baseline gap-2 flex-wrap"
        style={{ background: 'linear-gradient(180deg, var(--color-surface-2), var(--color-surface))' }}>
        <h3 className="text-[0.9286rem] font-semibold text-text-bright m-0">{title}</h3>
        <span className="text-[0.7857rem] text-text-dim">{sub}</span>
      </div>
      <div className="px-3 md:px-5 py-3 [&>div]:mb-0">
        {children}
      </div>
    </section>
  )
}

// 市场模块整组标记「即将支持」: 侧栏逐项挂角标(Sidebar), 这里给每个市场页顶部
// 加一条提示。市场组件本身一行不动 —— 哪天整组下线, 摘掉这层包装即可。
function SoonBanner() {
  return (
    <div className="shrink-0 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-[0.8571rem] text-warn flex items-center gap-2">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
        <circle cx="12" cy="12" r="9" /><path d="M12 8v4.5M12 16h.01" />
      </svg>
      市场模块即将支持，当前页面仅供预览，功能与数据可能不完整。
    </div>
  )
}

export default function App() {
  const [holdings, setHoldings] = useState([])
  const [portfolioLoading, setPortfolioLoading] = useState(true)
  // 顶栏三市场状态: {A, HK, US} 各自 'open'(交易中) / 'closed'(已收盘) / 'rest'(休息)
  const [marketStatus, setMarketStatus] = useState({ A: 'closed', HK: 'closed', US: 'closed' })
  const [editTarget, setEditTarget] = useState(null)
  const [historyTarget, setHistoryTarget] = useState(null)
  const [lastUpdate, setLastUpdate] = useState(null)
  // 多用户: undefined=会话探测中, null=未登录(整屏 AuthPage), object=已登录
  const [user, setUser] = useState(undefined)
  const [view, _setView] = useState(resolveHash)
  const setView = (v) => {
    const next = normalizeView(v)
    _setView(next)
    try { window.location.hash = next } catch {}
  }
  // 前进/后退键。缺了它, hash 变了但 view state 不动 —— 地址栏和页面对不上,
  // 看着像后退键坏了。setView 自己写 hash 也会触发这里, 但算出来是同一个值,
  // React 对相同 state 直接跳过重渲染, 不会来回打转。
  // ⚠️ 只管到"哪一页"。榜单页签那类页内子参数(#rankings?t=inst)由组件在挂载时
  // 各读一次, 单纯改子参数的前进/后退仍然不会切 —— 那要各组件自己听, 不在这里。
  useEffect(() => {
    const onHashChange = () => _setView(resolveHash())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])
  // 会话探测 + 登录态失效广播(任一 /api 请求吃 401 → useApi 统一派发 AUTH_EVENT)。
  // 监听器只把 user 置空, 不重新探测 —— 401 后再探测还是 401, 白打一轮请求。
  useEffect(() => {
    let alive = true
    fetchJSON('/api/auth/me')
      .then(u => { if (alive) setUser(u) })
      .catch(() => { if (alive) setUser(null) })
    const onAuthLost = () => setUser(null)
    window.addEventListener(AUTH_EVENT, onAuthLost)
    return () => { alive = false; window.removeEventListener(AUTH_EVENT, onAuthLost) }
  }, [])
  const handleLogout = async () => {
    try { await fetchJSON('/api/auth/logout', { method: 'POST' }) } catch {}
    resetPrefs()                      // 显示偏好回到默认, 上一用户的主题/开关不泄漏到登录页
    setAvatarUrl(null)
    setUser(null)
  }
  // 显示偏好 + 顶栏小头像: 登录成功的下一拍拉取(401/离线静默)
  const [avatarUrl, setAvatarUrl] = useState(null)
  useEffect(() => {
    if (!user) return
    initPrefs()
    fetchJSON('/api/auth/me/avatar')
      .then(d => setAvatarUrl(d.data || null))
      .catch(() => setAvatarUrl(null))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.user_id])
  // 侧栏(NAV) 与页面映射(PAGES) 必须一一对应。两边都手写, 漂了各有一种静默失败:
  // NAV 多一项 → 点了是空内容区(现在会显示兜底文案); PAGES 多一项 → 一页谁也点不到。
  // 生产构建里 import.meta.env.DEV 是常量 false, 整块被摇掉。
  useEffect(() => {
    if (!import.meta.env.DEV) return
    const pageKeys = Object.keys(PAGES)
    const noPage = VIEWS.filter(k => !pageKeys.includes(k))
    const noNav = pageKeys.filter(k => !VIEWS.includes(k))
    if (noPage.length) console.error(`App: 这些 NAV 项没有对应页面: ${noPage.join(', ')}`)
    if (noNav.length) console.error(`App: 这些页面点不到(不在 NAV 里): ${noNav.join(', ')}`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [dataVersion, setDataVersion] = useState(0)
  const quotesRef = useRef({})

  const loadPortfolio = useCallback(async () => {
    setPortfolioLoading(true)
    try { setHoldings(await api.getPortfolio() || []) }
    catch { setHoldings([]) }
    finally { setPortfolioLoading(false) }
  }, [])
  useEffect(() => {
    if (user === undefined) return
    if (!user) { setHoldings([]); setPortfolioLoading(false); return }
    loadPortfolio()
  }, [user, loadPortfolio])

  // 手动刷新(顶栏「刷新」按钮): 后端联网抓最新行情 → 落 PG(market.quote_latest),
  // 然后重拉持仓展示库里的新价。纯 PG 模式(quote_auto_fetch=false)下这是行情更新的唯一入口。
  const [refreshing, setRefreshing] = useState(false)
  const handleManualRefresh = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      await fetchJSON('/api/market/refresh', { method: 'POST', body: JSON.stringify({}) })
      try { window.dispatchEvent(new CustomEvent('licai:data-mutated', { detail: '/api/market/refresh' })) } catch {}
    } catch {}
    await loadPortfolio()
    setDataVersion(v => v + 1)
    setRefreshing(false)
  }, [refreshing, loadPortfolio])

  // 登录成功的下一拍: 挂载时的首轮拉取都被 401 挡了, 这里重拉 + 全局版本号+1
  useEffect(() => {
    if (user) { loadPortfolio(); setDataVersion(v => v + 1) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.user_id])
  // 顶栏三市场状态徽章: 登录后拉一次 + 每 60s 轮询。不走 WS 推送 —— price_update
  // 只发给有持仓可推的用户(无持仓的循环里直接 continue), 旧版单个"已收盘"徽章就是
  // 因为只靠它更新, 没持仓/推送前永远停在初始值。端点纯本地日历计算, 轮询零负担;
  // 时段边界(开盘/收盘/跨日)最迟 60s 内翻转。
  useEffect(() => {
    if (!user) return
    let alive = true
    const pull = async () => {
      try { const r = await fetchJSON('/api/market/status'); if (alive) setMarketStatus(r.statuses) } catch {}
    }
    pull()
    const t = setInterval(pull, 60_000)
    return () => { alive = false; clearInterval(t) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.user_id])
  // 港美股的 today_valid(今日涨跌算不算今天)只在 /api/portfolio 里按「港交所交易日 / 美股那场收盘距今」
  // 判, WebSocket 推价不带它(带了就直接用, 见下)。它只在开收盘/跨日这类时段边界翻转, 所以有港美股
  // 持仓时每 10 分钟整体重拉一次就够, 不在前端复刻两地交易日历。
  const hasForeign = holdings.some(h => /^(HK|US)\./i.test(String(h.stock_code || '')))
  useEffect(() => {
    if (!hasForeign) return
    const t = setInterval(loadPortfolio, 10 * 60 * 1000)
    return () => clearInterval(t)
  }, [hasForeign, loadPortfolio])

  const handleWsMessage = useCallback((msg) => {
    if (msg.type === 'plan_alert') {        // 交易计划触发/失效: 弹提示 + 刷新计划卡
      window.dispatchEvent(new CustomEvent(PLAN_EVENT, { detail: msg }))
      return
    }
    if (msg.type === 'price_update') {
      quotesRef.current = msg.data
      setLastUpdate(new Date())
      setHoldings(prev => prev.map(h => {
        const q = msg.data[h.stock_code]
        if (!q) return h
        const currentPrice = q.price
        const fxRate = q.fx_rate || h.fx_rate || 1
        // 期货/期权/股票空头: 市值=价×乘数×手数(股票空头乘数=1); 浮动按方向(空头 = 成本−市值, 价跌=赚);
        // price_change_pct 与后端同一约定 —— 已按方向折算, 空头翻号。
        // 币种折算: 后端给行内 currency(衍生品按合约码后缀判, ES2612.US→USD / HTI2611.HK→HKD);
        // 非人民币一律 ×fxRate(WS 行情无 fx 时用后端折好的行内 fx_rate) —— 之前衍生品强置 fx=1,
        // 港美期货(USD/HKD)每次推价都被未折算值覆盖, 页面一直显示原币数字。
        const isFut = isDerivSub(h.sub_assets_type)   // 期货/期权(assets_classify 小类)用乘数估值
        if (isFut || h.direction === 'SHORT') {
          const mult = h.contract_multiplier || 1
          const lots = h.shares
          const short = h.direction === 'SHORT'
          const costV = h.cost_price * mult * lots
          const mv = currentPrice * mult * lots
          const fx = h.currency && h.currency !== 'CNY' ? fxRate : 1
          const r2 = (x) => Math.round(x * 100) / 100
          const pnl = (short ? costV - mv : mv - costV) * fx
          return {
            ...h,
            current_price: currentPrice,
            price_change_pct: q.change_pct == null ? null : (short ? -q.change_pct : q.change_pct),
            original_cost_value: r2(costV),
            original_market_value: r2(mv),
            cost_value: r2(costV * fx),
            market_value: r2(mv * fx),
            unrealized_pnl: r2(pnl),
            pnl_pct: h.cost_price > 0
              ? Math.round((short ? (h.cost_price - currentPrice) / h.cost_price
                                 : (currentPrice - h.cost_price) / h.cost_price) * 10000) / 100
              : h.pnl_pct,
            // 股票空头资产贡献 = 成本 + 浮动(与后端 margin_value 同口径); 期货的 margin 保持后端算的
            ...(isFut ? {} : { margin_value: r2(costV * fx + pnl) }),
          }
        }
        const originalCostValue = h.cost_price * h.shares
        const originalMarketValue = currentPrice * h.shares
        const pnl = (originalMarketValue - originalCostValue) * fxRate
        const pnlPct = h.cost_price > 0 ? (currentPrice - h.cost_price) / h.cost_price * 100 : 0
        return {
          ...h,
          current_price: currentPrice,
          fx_rate: fxRate,
          fx_time: q.fx_time || h.fx_time || '',
          fx_source: q.fx_source || h.fx_source || '',
          price_change_pct: q.change_pct,
          today_valid: q.today_valid !== undefined ? q.today_valid : h.today_valid,
          unrealized_pnl: Math.round(pnl * 100) / 100,
          pnl_pct: Math.round(pnlPct * 100) / 100,
          original_cost_value: Math.round(originalCostValue * 100) / 100,
          original_market_value: Math.round(originalMarketValue * 100) / 100,
          cost_value: Math.round(originalCostValue * fxRate * 100) / 100,
          market_value: Math.round(originalMarketValue * fxRate * 100) / 100,
        }
      }))
    }
  }, [])
  useWebSocket(handleWsMessage, user !== null)   // 未登录不连(4401 循环)

  const handleHoldingChange = () => { loadPortfolio(); setDataVersion(v => v + 1) }

  const PAD = 'max-w-[1440px] mx-auto px-2 md:px-4 py-3 md:py-4'

  // view key → 这一页渲染什么。写成映射而不是一串 `{view === 'x' && ...}`:
  // 那种写法下"侧栏有这一项、但没人渲染它"是个静默失败(内容区一片空白, 不报错),
  // 而映射的键集合是可枚举的 —— 见下面 DEV 里对 NAV 的自检。
  const PAGES = {
    portfolio: () => (
      <div className={`${PAD} space-y-3 md:space-y-4`}>
        <UnifiedPortfolio
          holdings={holdings}
          loading={portfolioLoading}
          onEdit={setEditTarget}
          onHistory={setHistoryTarget}
          onAdd={handleHoldingChange}
          onHoldingsChanged={handleHoldingChange}
          dataVersion={dataVersion}
        />
      </div>
    ),

    // AI记账: 多品种统一记账入口 —— AI 解析(文本/截图/短信)预览入账 + 下拉切换复用持仓页的各表单
    ailedger: () => (
      <div className={`${PAD} space-y-3 md:space-y-4`}>
        <AILedger onMutated={handleHoldingChange} />
      </div>
    ),

    cashflow: () => (
      <div className={`${PAD} space-y-3 md:space-y-4`}>
        <Cashflow />
      </div>
    ),

    performance: () => (
      <div className={`${PAD} space-y-3 md:space-y-4`}>
        {/* 跑赢基准对照 + 盈亏日历 并列(窄屏堆叠) */}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 md:gap-4 items-start">
          <BenchmarkCompare />
          <PnlCalendar />
        </div>
        <SectorRadar />
        {/* 这两张卡原先住在 AI 复盘卡内部, 自身没有卡壳 —— 外壳见上面的 CardShell */}
        <CardShell title="盈亏曲线" sub="时间加权 · 对照沪深300">
          <PortfolioCurve />
        </CardShell>

        <CardShell title="超额收益" sub="当前收益 − 基准收益 · 基准可切换">
          <ExcessCurve />
        </CardShell>
      </div>
    ),

    review: () => (
      <div className={`${PAD} space-y-3 md:space-y-4`}>
        <TradePlans />
        <AITradeReview />
        <EntryReview />
      </div>
    ),

    // 市场模块(整组标记「即将支持」): 组件一行不动, 只在页顶加提示条(SoonBanner)。
    open: () => (
      <div className={`${PAD} space-y-3 md:space-y-4`}>
        <SoonBanner />
        <MorningBriefing />
        <SentimentThermometer />
      </div>
    ),

    sector: () => (
      <div className={`${PAD} space-y-3 md:space-y-4`}>
        <SoonBanner />
        <SectorShare />
        <SectorMatrix />
        <SectorOpportunities />
      </div>
    ),

    // 榜单是"占满一屏"的视图: 外壳撑满滚动区, 面板自己吃掉剩余高度。
    // 原来面板写死 h-[calc(100vh-11rem)] —— 那 11rem 是照着某个窗口估的顶栏高度,
    // 窗口一变高、顶栏一换行就对不上, 底下留出一条谁也用不上的空带。
    rankings: () => (
      <div className={`${PAD} h-full flex flex-col`}>
        <SoonBanner />
        <div className="flex-1 min-h-0"><Rankings /></div>
      </div>
    ),

    // 大盘·股池: 三列卡 + 连板梯队 + 历史分池回测表, 是"昨日涨停今天怎么样"的复盘面板,
    // 信息形态跟榜单那种左列表+右K线天生冲突 —— 所以单独上页, 满宽铺开。
    // MarketPools 的 onPick 可选, 不传就用它自带的 K 线弹窗。
    pools: () => (
      <div className={`${PAD} space-y-3 md:space-y-4`}>
        <SoonBanner />
        <MarketPools />
        <AnalyzerLists />
      </div>
    ),

    capital: () => (
      <div className={`${PAD} space-y-3 md:space-y-4`}>
        <SoonBanner />
        <ProviderInstTheme standalone />
      </div>
    ),

    news: () => (
      <div className={`${PAD} space-y-3 md:space-y-4`}>
        <SoonBanner />
        <PortfolioNews />
      </div>
    ),

    // 设置 = 原账户中心(资料/显示/券商)。旧的系统设置页已下线, 顶栏齿轮与头像都指到这里。
    // 宽度与分栏由 AccountPage 自己管(1440px 一体卡)。
    settings: () => (
      <AccountPage
        user={user}
        avatarUrl={avatarUrl}
        onUserChange={setUser}
        onAvatarChange={setAvatarUrl}
        onLogout={handleLogout}
      />
    ),
  }

  // ---- 多用户 auth gate: 会话探测中给个空屏, 未登录整屏登录/注册页(主界面不挂载,
  // 个人数据接口一个都不会发)。登录成功(user 翻真)后走上面的重拉 effect。----
  if (user === undefined) {
    return <div className="min-h-screen bg-bg" />
  }
  if (user === null) {
    return <AuthPage onAuthed={setUser} />
  }

  return (
    <_ErrBoundary>
    <div className="h-screen flex flex-col overflow-hidden">
      <Header
        marketStatus={marketStatus}
        lastUpdate={lastUpdate}
        onRefresh={handleManualRefresh}
        refreshing={refreshing}
        onSettings={() => setView('settings')}
        user={user}
        onLogout={handleLogout}
        avatarUrl={avatarUrl}
      />

      <div className="flex flex-1 min-h-0">
        <Sidebar active={view} onNav={setView} open={sidebarOpen} onToggle={() => setSidebarOpen(o => !o)} />

        <main className="flex-1 min-w-0 flex flex-col min-h-0">
          {/* 仪表盘概览条 + 风险条: 固定在内容区顶部, 不随内容滚动 */}
          <div className="shrink-0">
            <Dashboard holdings={holdings} />
            <RiskBanner holdings={holdings} />
          </div>

          {/* 视图内容: 唯一滚动区 — 侧边栏/顶栏/仪表盘全部固定 */}
          <div className="flex-1 min-h-0 overflow-y-auto">
            {PAGES[view]
              ? PAGES[view]()
              /* 侧栏点得到、这里却没有对应页 —— 原来是一片空白内容区, 什么都不说。
                 这个坑真踩过一次(关设置时 setView('dashboard'), 而 dashboard 不是任何一页),
                 所以留一句会说话的兜底, 顺带在开发期抛(见文件末尾的自检)。 */
              : (
                <div className={`${PAD} text-[0.9286rem] text-text-dim`}>
                  这一页还没接上内容(view=<code className="text-text">{view}</code>)。
                </div>
              )}
          </div>
        </main>
      </div>

      {editTarget && (
        <EditModal holding={editTarget} onClose={() => setEditTarget(null)} onChange={handleHoldingChange} />
      )}
      {historyTarget && (
        <TransactionHistory
          stockCode={historyTarget.stock_code}
          stockName={historyTarget.stock_name}
          direction={historyTarget.direction}
          contractMultiplier={historyTarget.contract_multiplier}
          defaultActionType={historyTarget.presetType}
          onClose={() => setHistoryTarget(null)}
          onChange={handleHoldingChange}
        />
      )}
      <StaleBundleNotice />
      <GlobalStockModal />
      <PlanToast />
    </div>
    </_ErrBoundary>
  )
}
