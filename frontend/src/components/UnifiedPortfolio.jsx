import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { fmtMoney, fmtPct, loadBrokers, priceColor } from '../helpers'
import { api, fetchJSON } from '../hooks/useApi'
import SkeletonCard from './Skeleton'
import Tooltip from './Tooltip'
import { AllocationDonut, FxHint, MarketChip, RowActions, TodayPulse, TypeChip, TypeMiniInfo, WeightBar } from './portfolio/atoms'
import { TYPE_COLOR, TYPE_ORDER, TYPE_META, typeFromClassify } from './portfolio/constants'
import { aggregate, normalizeHolding, todayPnlOf, realizedOf } from './portfolio/model'
import { HoldingRow } from './portfolio/HoldingRow'
import { PortfolioModals } from './portfolio/PortfolioModals'
import { ClosedPositionsBlock, SummaryStrip } from './portfolio/summary'
import { usePortfolioModals } from './portfolio/useModals'
import { useAllAssetClasses } from './portfolio/forms/AssetClassPicker'

// ============================================================
// UnifiedPortfolio — 持仓总览
// Groups: A股 / 基金 / 固定收益 / 现金 / 衍生品. Sorted by market value desc
// within groups. Hover-only row actions. Donut allocation header.
// ============================================================

// 顶部资产大类标签的固定顺序(按 assets_class key)。「全部」由渲染处固定在最前。
// 未在此列出的大类(如 commodity/forex/insurance)与兜底展示桶(机器人等)排在已知大类之后,
// 保持目录出现顺序 —— 这样目录新增大类不会打乱既定顺序。
const ASSET_CLASS_TAB_ORDER = ['stock', 'fund', 'derivatives', 'crypto', 'fix-income', 'cash_equal']

// ============================================================
// Main
// ============================================================
export default function UnifiedPortfolio({ holdings, loading = false, onEdit, onHistory, onAdd, dataVersion = 0, onHoldingsChanged }) {
  const [brokers, setBrokers] = useState([])
  useEffect(() => { loadBrokers().then(setBrokers) }, [])
  // 个人中心改了券商费率 → 立即重拉(顺带清 helpers 的模块缓存)
  useEffect(() => {
    const onChange = () => { loadBrokers().then(setBrokers).catch(() => {}) }
    window.addEventListener('licai:brokers-changed', onChange)
    return () => window.removeEventListener('licai:brokers-changed', onChange)
  }, [])
  const [collapsed, setCollapsed] = useState({})
  const [hoverId, setHoverId] = useState(null)
  const [filter, setFilter] = useState('ALL')
  const [sortKey, setSortKey] = useState('mv')
  // 顶部大类标签与 assets_classify 统一: 期货/期权同属 derivatives → 合并为一个「衍生品」tab;
  // 其余大类(股票/基金/加密/理财/现金…)直接取 DB 大类名。typeFromClassify 映射不到的小类桶(TYPE_ORDER)兜底保留。
  const { classOptions, rows: classRows } = useAllAssetClasses()
  const classBuckets = useMemo(() => {
    const m = {}
    for (const r of (classRows || [])) {
      const b = typeFromClassify(r)
      if (b) (m[r.assets_class] = m[r.assets_class] || new Set()).add(b)
    }
    return m
  }, [classRows])
  const tabDefs = useMemo(() => {
    const defs = []
    const seen = new Set()
    for (const [k, l] of classOptions) {
      const buckets = classBuckets[k]
      if (buckets && buckets.size) {
        const arr = [...buckets]
        defs.push({ key: k, label: l, buckets, color: TYPE_COLOR[arr[0]] || '#8a8378' })
        arr.forEach(b => seen.add(b))
      }
    }
    // 兜底: DB 里没有对应大类的展示桶(如机器人), 仍按原桶保留 tab
    for (const t of TYPE_ORDER) {
      if (!seen.has(t) && TYPE_META[t]) {
        defs.push({ key: t, label: TYPE_META[t].label, buckets: new Set([t]), color: TYPE_COLOR[t] || '#8a8378' })
      }
    }
    // 按固定顺序排: 已知大类优先(全部在渲染处固定最前), 其余(未列出大类/兜底桶)后置且保持原顺序
    defs.sort((a, b) => {
      const ia = ASSET_CLASS_TAB_ORDER.indexOf(a.key)
      const ib = ASSET_CLASS_TAB_ORDER.indexOf(b.key)
      if (ia === -1 && ib === -1) return 0
      if (ia === -1) return 1
      if (ib === -1) return -1
      return ia - ib
    })
    return defs
  }, [classOptions, classBuckets])
  const activeTab = filter === 'ALL' ? null : tabDefs.find(d => d.key === filter)
  // 九个弹窗/内联表单的开关(原来是九个同构 useState) —— 见 usePortfolioModals
  const { open, show, hide } = usePortfolioModals()
  const [thesisCodes, setThesisCodes] = useState(() => new Set())
  const loadThesisCodes = useCallback(async () => {
    try {
      const list = await fetchJSON('/api/portfolio/thesis')
      setThesisCodes(new Set((list || []).map(t => t.code)))
    } catch {}
  }, [])
  // 挂载加载(订阅式 effect): setState 走异步回调, 规则按同步误报 —— 按惯例标注
  useEffect(() => { loadThesisCodes() /* eslint-disable-line react-hooks/set-state-in-effect */ }, [loadThesisCodes])
  const [realized, setRealized] = useState({ stock: 0 })
  const [todayPnl, setTodayPnl] = useState(null)     // 券商口径当日盈亏(后端算)
  // 已实现统计口径: ALL=全部 | YEAR=本年(自然年, 平仓事件+分红按 trade_date 过滤)
  const [pnlScope, setPnlScope] = useState('ALL')

  const loadRealized = useCallback(async () => {
    try {
      const yq = pnlScope === 'YEAR' ? `?year=${new Date().getFullYear()}` : ''
      const s = await fetchJSON(`/api/portfolio/realized${yq}`)
      // 加权平均口径: 浮动 = 市值 − 成本×份额, 从不含已实现 → 总盈亏 = 浮动 + 已实现
      // 直接相加(全部平仓事件 + 分红; 本年口径由端点按 trade_date 过滤), 无需任何补偿。
      const realizedTotal = s.total_realized_pnl != null
        ? s.total_realized_pnl
        : (s.items || []).reduce((sum, it) => sum + (it.realized_pnl || 0), 0)
      setRealized({
        stock: Math.round(realizedTotal * 100) / 100,
        stockItems: s.items || [],
      })
    } catch (e) { console.error('realized load failed', e) }
  }, [pnlScope])

  const loadTodayPnl = useCallback(async () => {
    try {
      const d = await fetchJSON('/api/portfolio/today-pnl')
      setTodayPnl(d && typeof d.total === 'number' ? d : null)   // 出错时置 null → 退回前端口径
    } catch { setTodayPnl(null) }
  }, [])

  useEffect(() => {   // 挂载加载 + 30s 轮询订阅(setState 在 await 之后, 规则误报)
    loadRealized() /* eslint-disable-line react-hooks/set-state-in-effect */
    loadTodayPnl()
    const t = setInterval(() => { loadRealized(); loadTodayPnl() }, 30000)
    return () => clearInterval(t)
  }, [loadRealized, loadTodayPnl])

  // 交易流水编辑后 (dataVersion 变化): 立即重载已实现, 不用等轮询
  useEffect(() => {   // 流水编辑广播: 立即重载(同上, 规则误报)
    if (dataVersion > 0) { loadRealized() /* eslint-disable-line react-hooks/set-state-in-effect */; loadTodayPnl() }
  }, [dataVersion, loadRealized, loadTodayPnl])

  // 后端当日盈亏 per-code(today_pnl.items): 贴到行上, 摘要条的"今日盈亏"=Σ可见行 →
  // 与下方各类资产的今日统计天然一致(后端没有的行退回前端纯市值口径)。
  const todayByCode = useMemo(() => {
    const m = {}
    for (const it of (todayPnl?.items || [])) {
      if (it.today_pnl != null) m[it.code] = it.today_pnl
    }
    return m
  }, [todayPnl])

  // 固收已并入持仓账本: rows = holdings(含固收 nav/quote 行, 按目录大类自动归 W 桶)
  const rows = useMemo(() => {
    // 0 持仓的股票/基金 不在主列表显示, 走 "已清仓" 区块
    const a = (holdings || []).filter(h => (h.shares || 0) > 0)
      .map(h => ({ ...normalizeHolding(h), srvToday: todayByCode[h.stock_code] }))
    return [...a]
  }, [holdings, todayByCode])

  const filtered = useMemo(
    () => (filter === 'ALL' || !activeTab) ? rows : rows.filter(r => activeTab.buckets.has(r.type)),
    [rows, filter, activeTab]
  )

  const agg = useMemo(() => aggregate(filtered), [filtered])
  // 个股「历史已实现」(平仓事件+分红, 不在当前浮动里 —— 浮动只看市值−成本). 用来在
  // 行内补「真实总盈亏」: 浮动 + 已实现, 否则只看浮动会误判这只票全周期的赚赔。
  const carryByCode = useMemo(() => {
    const m = {}
    for (const it of (realized?.stockItems || [])) {
      if (it.realized_carry) m[it.stock_code] = it.realized_carry
    }
    return m
  }, [realized])
  // 一组持仓的已实现盈亏合计(与行内 realizedOf 同口径), 供分组/次级行的「已实现盈亏」列展示
  const realizedSum = (items) => items.reduce((s, it) => s + realizedOf(it, carryByCode[it.code]), 0)
  // 顶部 tab 由 tabDefs 驱动(数据来自 assets_classify); 内容分组仍按桶(TYPE_ORDER)渲染
  // visibleTypes: from filtered rows — drives content section rendering
  const visibleTypes = TYPE_ORDER.filter(t => agg.groups[t])

  const removeAsset = async (row) => {
    if (!confirm(`删除 ${row.name}？`)) return
    // 全部资产行(股票/期货/期权/基金/固收)都是 holdings 表 → 按 code(+方向) 删
    await api.deleteHolding(row._raw.stock_code, row._raw.direction)
    onHoldingsChanged?.()
  }

  const handleEdit = (row) => {
    // 持仓行(A股/期货/期权/基金/固收, src=holding) → App 的 EditModal(shares/成本/最新价/删除)
    if (row.src === 'holding') onEdit?.(row._raw)
  }
  const handleAddLot = (row) => {
    if (row.type === 'A') return  // A股 走 TransactionHistory
    if (row.type === 'T' || row.type === 'O') return show('futLot', row._raw)  // 期货/期权: 同向 OPEN
    onHistory?.(row._raw, 'OPEN')  // 基金/固收持仓: 买入=持仓流水预选 开仓(OPEN)
  }
  const handleCloseLot = (row) => {
    if (row.type === 'T' || row.type === 'O') show('futClose', row._raw)       // 平仓 CLOSE
  }
  const handleReduceLot = (row) => {
    onHistory?.(row._raw, 'CLOSE') // 基金/固收持仓: 卖出=持仓流水预选 平仓(CLOSE)
  }
  const handleShowActions = (row) => {
    if (row.type === 'A') return
    onHistory?.(row._raw)   // 流水=position_actions(按代码)
  }

  // 行内操作的一整套回调。RowActions 的入参本来就是这几个, 所以整体传,
  // 不在 HoldingRow 上摊成九个 prop。
  // onHistory(raw, preset): A股 买入/卖出按钮打开流水弹窗并预选方向, preset 挂在 raw 上带给 App。
  const rowActions = {
    onEdit: handleEdit,
    onHistory: (raw, preset) => onHistory?.(preset ? { ...raw, presetType: preset } : raw), onRemove: removeAsset,
    onAddLot: handleAddLot, onReduceLot: handleReduceLot, onCloseLot: handleCloseLot,
    onShowActions: handleShowActions,
    onKline: (h) => show('kline', h),
    onThesis: (r) => show('thesis', r),
    onQuality: (r) => show('quality', r),
  }

  const isEmpty = rows.length === 0
  if (isEmpty) {
    if (loading) return <SkeletonCard rows={8} label="持仓加载中" />
    const noHoldings = !(holdings || []).length
    return (
      <section className="rounded-xl border border-border bg-surface/60 overflow-hidden">
        <div className="px-3 md:px-6 py-8 flex flex-col items-center gap-3 text-center">
          <div className="text-[1.0713rem] font-semibold text-text-bright">持仓总览</div>
          <div className="text-[0.8571rem] text-text-dim">
            {noHoldings ? '还没有持仓 —— 先添加一项资产开始记账。' : '当前筛选下没有持仓。'}
          </div>
          <button
            onClick={() => (noHoldings ? show('add', 'menu') : setFilter('ALL'))}
            className="px-4 py-1.5 rounded-md bg-accent text-bg-deeper text-[0.8571rem] font-medium hover:opacity-90 cursor-pointer">
            {noHoldings ? '+ 添加资产' : '显示全部'}
          </button>
        </div>
        <PortfolioModals
          open={open} show={show} hide={hide} brokers={brokers}
          onAdd={onAdd}
          onRealizedChanged={loadRealized}
          onThesisSaved={loadThesisCodes} />
      </section>
    )
  }

  return (
    <section className="rounded-xl border border-border bg-surface/60 overflow-hidden"
      style={{ animation: 'fade-up 0.4s ease-out' }}>
      {/* Header: summary + donut */}
      <div className="px-3 md:px-6 py-3 md:py-5 border-b border-border flex flex-col md:flex-row md:flex-wrap md:justify-between md:items-center gap-4 md:gap-8"
        style={{ background: 'linear-gradient(180deg, var(--color-surface-2), var(--color-surface))' }}>
        <div className="flex flex-col gap-3 w-full md:flex-1 md:w-auto min-w-0 md:min-w-[340px]">
          <div className="flex items-baseline gap-3 flex-wrap">
            <h2 className="text-[1.0714rem] font-semibold text-text-bright tracking-wide m-0">持仓总览</h2>
            <span className="text-[0.8571rem] text-text-dim">股票 · 基金 · 固定收益 · 现金 · 加密 · 机器人</span>
            {/* 已实现统计口径: 全部 | 本年(自然年) —— 作用于 总盈亏/已实现(浮动与当日是时点值) */}
            <div className="flex gap-1 ml-1 self-center">
              {[['ALL', '全部'], ['YEAR', '本年']].map(([k, l]) => {
                const on = pnlScope === k
                return (
                  <button key={k} onClick={() => setPnlScope(k)}
                    className="px-2 py-[2px] rounded text-[0.7857rem] cursor-pointer transition-colors"
                    style={{
                      border: '1px solid',
                      borderColor: on ? 'var(--color-accent)' : 'var(--color-border-med)',
                      color: on ? 'var(--color-accent)' : 'var(--color-text-dim)',
                      background: on ? 'var(--color-accent)1a' : 'transparent',
                    }}>
                    {l}
                  </button>
                )
              })}
            </div>
          </div>
          {isEmpty
            ? <div className="text-text-dim text-[0.9286rem] py-2">还没有持仓,点击下方「+ 添加」开始</div>
            : <SummaryStrip agg={agg} realized={realized} todayPnl={todayPnl} pnlScope={pnlScope} />
          }
        </div>
        {!isEmpty && <AllocationDonut groups={agg.groups} totalMv={agg.totalMv} />}
      </div>

      {/* Toolbar */}
      <div className="px-3 md:px-6 py-2 border-b border-border flex justify-between items-center gap-3 flex-wrap"
        style={{ background: 'var(--color-surface-2)' }}>
        <div className="flex gap-1.5 flex-wrap">
          {[['ALL', '全部'], ...tabDefs.map(d => [d.key, d.label])].map(([k, l]) => {
            const active = filter === k
            const c = k === 'ALL' ? '#c8a876' : (tabDefs.find(d => d.key === k)?.color || '#8a8378')
            return (
              <button key={k} onClick={() => setFilter(k)}
                className="px-2.5 py-[3px] rounded-md text-[0.8571rem] border transition-colors cursor-pointer"
                style={{
                  borderColor: active ? c : 'var(--color-border-med)',
                  background: active ? `${c}1a` : 'transparent',
                  color: active ? c : 'var(--color-text-dim)',
                }}>
                {l}
              </button>
            )
          })}
        </div>
        <div className="flex gap-1.5">
          <button onClick={() => setSortKey(sortKey === 'mv' ? 'pnl' : 'mv')}
            className="px-2.5 py-[3px] rounded-md text-[0.8571rem] border border-border-med bg-transparent text-text-dim hover:text-text transition-colors cursor-pointer">
            排序 · {sortKey === 'mv' ? '市值' : '盈亏'}
          </button>
          {/* 已选中具体类型时直接打开对应大类表单(表单内再选中类/币种); 只有 ALL 才出类型菜单。
              展示桶 → 大类(assets_classify.assets_class): 期货/期权同归 derivatives。 */}
          <button onClick={() => show('add', filter === 'ALL' ? 'menu' : filter)}
            title={filter !== 'ALL' ? `添加${tabDefs.find(d => d.key === filter)?.label || ''}` : undefined}
            className="px-2.5 py-[3px] rounded-md text-[0.8571rem] border border-accent/40 bg-accent/10 text-accent hover:bg-accent/20 transition-colors cursor-pointer">
            {filter !== 'ALL' ? `+ 添加${tabDefs.find(d => d.key === filter)?.label || ''}` : '+ 添加'}
          </button>
        </div>
      </div>

      {/* 弹窗与内联表单: 全部收在 PortfolioModals 里 */}
      <PortfolioModals
        open={open} show={show} hide={hide} brokers={brokers}
        onAdd={onAdd}
        onRealizedChanged={loadRealized}
        onThesisSaved={loadThesisCodes} />

      {/* Column headers */}
      {!isEmpty && (
        <div className="licai-row px-3 md:px-6 py-2 text-[0.8214rem] text-text-dim tracking-wider font-medium border-b border-border bg-surface">
          <div className="text-left">名称 · 代码</div>
          <div className="text-left">交易方向</div>
          <div className="text-right">市值</div>
          <div className="text-right licai-md-only">成本</div>
          <div className="text-right">浮动盈亏</div>
          <div className="text-right">已实现盈亏</div>
          <div className="text-right">今日</div>
          <div className="text-right licai-md-only">占比</div>
          <div className="text-left pl-2">操作</div>
        </div>
      )}

      {/* Groups + rows */}
      {visibleTypes.map(type => {
        const g = agg.groups[type]
        const isCol = collapsed[type]
        const items = [...g.items].sort((a, b) =>
          sortKey === 'pnl'
            ? (b.pnl || 0) - (a.pnl || 0)
            : (b.mv || 0) - (a.mv || 0)
        )
        return (
          <div key={type}>
            {/* Group strip */}
            <div onClick={() => setCollapsed(c => ({ ...c, [type]: !c[type] }))}
              className="licai-row px-3 md:px-6 py-2 border-b border-border cursor-pointer select-none items-center text-[0.8571rem] font-semibold text-text"
              style={{ background: 'var(--color-surface-2)' }}>
              <div className="flex items-center gap-2">
                <span className="inline-block w-2 text-text-dim transition-transform"
                  style={{ transform: isCol ? 'rotate(-90deg)' : 'rotate(0)' }}>▾</span>
                <div className="w-[3px] h-[13px] rounded-sm" style={{ background: TYPE_COLOR[type] }} />
                <span>{TYPE_META[type].label}</span>
                <span className="text-text-dim font-normal text-[0.8214rem]">{items.length} 项</span>
              </div>
              <div />
              <div className="text-right flex flex-col items-end">
                <span className="font-mono text-text">¥{fmtMoney(g.mv)}</span>
              </div>
              <div className="text-right font-mono text-text-dim text-[0.8214rem] licai-md-only">¥{fmtMoney(g.cost)}</div>
              <div className={`text-right font-mono ${priceColor(g.pnl)}`}>
                {g.pnl >= 0 ? '+' : ''}{fmtMoney(g.pnl)}
                <span className="text-[0.7857rem] opacity-80 ml-1.5">({fmtPct(g.pnlPct)})</span>
              </div>
              {/* 已实现盈亏汇总: 与行内 realizedOf 同口径 */}
              <div className={`text-right font-mono ${priceColor(realizedSum(items))}`}>
                {Math.abs(realizedSum(items)) > 0.5 ? (realizedSum(items) >= 0 ? '+' : '') + fmtMoney(realizedSum(items)) : ''}
              </div>
              {/* 今日栏汇总: 与浮动盈亏同构, 口径同 model.js 的 g.todayPnl(T+1 闭市/净值滞后已剔除) */}
              <div className="text-right font-mono">
                <span className={priceColor(g.todayPnl)}>
                  {g.todayPnl >= 0 ? '+' : ''}{fmtMoney(g.todayPnl)}
                </span>
              </div>
              <div className="text-right font-mono text-text licai-md-only">{(g.weight * 100).toFixed(1)}%</div>
              <div />
            </div>

            {/* Rows (with optional fund subcategory headers) */}
            {!isCol && (() => {
              // key 必须挂在这里而不是 HoldingRow 内部的根 div: 这个函数是在 map 里
              // 调的, React 认的是 map 直接产出的那个元素上的 key。
              const renderRow = (row, isLast) => (
                <HoldingRow key={row.id} row={row} isLast={isLast}
                  hovered={hoverId === row.id} onHover={setHoverId}
                  totalMv={agg.totalMv}
                  carry={carryByCode[row.code]} hasThesis={thesisCodes.has(row.code)}
                  actions={rowActions} />
              )

              // 基金按「基金类别」子类分组(场内ETF/场外基金/REITs…); 股票桶(A)按**市场**分两层: A股 / 港股 / 美股
              // (以前 A 股按行业分组 —— 行业来自外网公司概况接口, 现改为整体三层)。
              if (type === 'A' && items.length > 1) {
                const MK_LABEL = { A: 'A股', HK: '港股', US: '美股', JP: '日股' }
                const MK_ORDER = ['A', 'HK', 'US', 'JP']
                const clusters = {}
                for (const it of items) {
                  const mk = it.extra?.market || 'A'
                  if (!clusters[mk]) clusters[mk] = { id: `mk-${mk}`, label: MK_LABEL[mk] || mk, items: [], mv: 0, cost: 0, pnl: 0, todayPnl: 0 }
                  clusters[mk].items.push(it)
                  clusters[mk].mv += it.mv || 0
                  clusters[mk].cost += it.cost || 0
                  clusters[mk].pnl += it.pnl || 0
                  clusters[mk].todayPnl += todayPnlOf(it)
                }
                const ordered = MK_ORDER.filter(mk => clusters[mk]).map(mk => clusters[mk])
                if (ordered.length > 1) {
                  return ordered.map((cl, ci) => {
                    const isLastCluster = ci === ordered.length - 1
                    return (
                      <React.Fragment key={cl.id}>
                        <div className="licai-row px-3 md:px-6 py-1.5 items-center text-[0.8214rem] text-text-dim border-b border-border-subtle"
                          style={{ background: 'var(--color-surface)' }}>
                          <div className="flex items-center gap-1.5 pl-4">
                            <span className="inline-block w-1 h-1 rounded-full" style={{ background: TYPE_COLOR[type] }} />
                            <span className="font-medium text-text">{cl.label}</span>
                            <span className="opacity-70">{cl.items.length} 项</span>
                          </div>
                          <div />
                          <div className="text-right font-mono">¥{fmtMoney(cl.mv)}</div>
                          <div className="licai-md-only" />
                          <div className={`text-right font-mono ${priceColor(cl.pnl)}`}>
                            {cl.pnl >= 0 ? '+' : ''}{fmtMoney(cl.pnl)}
                          </div>
                          <div className={`text-right font-mono ${priceColor(realizedSum(cl.items))}`}>
                            {Math.abs(realizedSum(cl.items)) > 0.5 ? (realizedSum(cl.items) >= 0 ? '+' : '') + fmtMoney(realizedSum(cl.items)) : ''}
                          </div>
                          <div className="text-right font-mono">
                            <span className={priceColor(cl.todayPnl)}>
                              {cl.todayPnl >= 0 ? '+' : ''}{fmtMoney(cl.todayPnl)}
                            </span>
                          </div>
                          <div className="licai-md-only" />
                          <div />
                        </div>
                        {cl.items.map((row, ri) =>
                          renderRow(row, isLastCluster && ri === cl.items.length - 1))}
                      </React.Fragment>
                    )
                  })
                }
              }
              // 基金: 按「基金类别」子类分组(>1 项才分组); 类别来自 assets_classify 小类,
              // 不再按基金名关键词匹配行业/主题(行业分类已下线)
              if (type === 'F' && items.length > 1) {
                const clusters = {}
                for (const it of items) {
                  const cid = it.category?.id || 'other'
                  if (!clusters[cid]) clusters[cid] = { id: cid, label: it.category?.label || '其他', items: [], mv: 0, cost: 0, pnl: 0, todayPnl: 0 }
                  clusters[cid].items.push(it)
                  clusters[cid].mv += it.mv || 0
                  clusters[cid].cost += it.cost || 0
                  clusters[cid].pnl += it.pnl || 0
                  clusters[cid].todayPnl += todayPnlOf(it)
                }
                const ordered = Object.values(clusters).sort((a, b) => b.mv - a.mv)
                if (ordered.length > 1) {
                  return ordered.map((cl, ci) => {
                    const isLastCluster = ci === ordered.length - 1
                    return (
                      <React.Fragment key={cl.id}>
                        <div className="licai-row px-3 md:px-6 py-1.5 items-center text-[0.8214rem] text-text-dim border-b border-border-subtle"
                          style={{ background: 'var(--color-surface)' }}>
                          <div className="flex items-center gap-1.5 pl-4">
                            <span className="inline-block w-1 h-1 rounded-full" style={{ background: TYPE_COLOR[type] }} />
                            <span className="font-medium text-text">{cl.label}</span>
                            <span className="opacity-70">{cl.items.length} 项</span>
                          </div>
                          <div />
                          <div className="text-right font-mono">¥{fmtMoney(cl.mv)}</div>
                          <div className="licai-md-only" />
                          <div className={`text-right font-mono ${priceColor(cl.pnl)}`}>
                            {cl.pnl >= 0 ? '+' : ''}{fmtMoney(cl.pnl)}
                          </div>
                          <div className={`text-right font-mono ${priceColor(realizedSum(cl.items))}`}>
                            {Math.abs(realizedSum(cl.items)) > 0.5 ? (realizedSum(cl.items) >= 0 ? '+' : '') + fmtMoney(realizedSum(cl.items)) : ''}
                          </div>
                          <div className="text-right font-mono">
                            <span className={priceColor(cl.todayPnl)}>
                              {cl.todayPnl >= 0 ? '+' : ''}{fmtMoney(cl.todayPnl)}
                            </span>
                          </div>
                          <div className="licai-md-only" />
                          <div />
                        </div>
                        {cl.items.map((row, ri) =>
                          renderRow(row, isLastCluster && ri === cl.items.length - 1))}
                      </React.Fragment>
                    )
                  })
                }
              }
              return items.map((row, ri) => renderRow(row, ri === items.length - 1))
            })()}
          </div>
        )
      })}

      {filtered.length === 0 && !isEmpty && (
        <div className="py-8 text-center text-text-dim text-[0.9286rem]">
          当前筛选下没有持仓
        </div>
      )}

      <ClosedPositionsBlock
        items={[
          ...(realized?.stockItems || []).filter(i => !i.still_holding),
        ]}
        onHistory={onHistory} onKline={(h) => show('kline', h)} />
    </section>
  )
}
