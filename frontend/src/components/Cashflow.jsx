import { useCallback, useEffect, useMemo, useState } from 'react'
import { fetchJSON } from '../hooks/useApi'
import { fmtMoney } from '../helpers'

// ============================================================
// 资金对账 — 证券账户现金余额的推导与核对(替代原资金·现金流页)。
//
// 原理: 余额不是记录出来的, 是推导出来的 ——
//   推导余额 = 初始建账 + Σ出入金/结息(人工维护) + Σ交易现金影响(position_actions 推导)
// 把券商 App 显示的实际余额手填进来, 与推导余额的差额 = 漏记的流水/估费偏差。
// 事件与对账快照存 account_cash_events / cash_reconcile(均人工维护)。
// ============================================================

const EVENT_LABEL = { initial: '初始建账', deposit: '入金', withdraw: '出金', interest: '结息' }
const OP_LABEL = { OPEN: '证券买入', CLOSE: '证券卖出', 'C-DIVIDEND': '现金股息',
                   DIVIDEND: '现金股息', 'S-DIVIDEND': '送股', 'STOCK-SPLIT': '拆股',
                   'REVERSE-SPLIT': '合股', EXERCISE: '行权', deriv_open: '开仓费',
                   deriv_close: '平仓盈亏', initial: '初始建账', deposit: '入金',
                   withdraw: '出金', interest: '结息' }
// 对账单行: [{date, operation, code, name, quantity, price, amount, balance}]

export default function Cashflow() {
  const [accounts, setAccounts] = useState([])       // 每账户资金汇总
  const [selected, setSelected] = useState(null)     // null = 全部账户
  const [events, setEvents] = useState([])
  const [statement, setStatement] = useState(null)
  const [recon, setRecon] = useState([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')

  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState({ broker_id: '', event_type: 'deposit',
                                     amount: '', event_date: '', note: '' })
  const [reconForm, setReconForm] = useState({ actual: '', note: '', date: '' })
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setLoading(true); setErr('')
    try {
      const bq = selected != null ? `?broker_id=${selected}` : ''
      const [acc, ev, sm, rc] = await Promise.all([
        fetchJSON('/api/cash/accounts'),
        fetchJSON(`/api/cash/events${bq}`),
        fetchJSON(`/api/cash/statement${bq}`),
        fetchJSON(`/api/cash/reconcile${bq}`),
      ])
      setAccounts(acc.accounts || [])
      setEvents(ev.items || [])
      setStatement(sm || null)
      setRecon(rc.items || [])
    } catch (e) { setErr(e?.message || '加载失败') }
    finally { setLoading(false) }
  }, [selected])

  useEffect(() => { load() }, [load])

  const accById = useMemo(() => Object.fromEntries(accounts.map(a => [a.broker_id, a])), [accounts])
  const selectedName = selected != null ? (accById[selected]?.name || '') : '全部账户'

  // ---- 手动事件 CRUD ----
  const submitEvent = async () => {
    const f = form
    if (!f.broker_id || !f.amount || !f.event_date) return alert('账户/金额/日期必填')
    setBusy(true)
    try {
      await fetchJSON('/api/cash/events', { method: 'POST', body: JSON.stringify({
        broker_id: parseInt(f.broker_id), event_type: f.event_type,
        amount: parseFloat(f.amount), event_date: f.event_date, note: f.note || '',
      }) })
      setAdding(false)
      setForm({ broker_id: f.broker_id, event_type: 'deposit', amount: '', event_date: '', note: '' })
      await load()
    } catch (e) { alert(e?.message || '保存失败') }
    finally { setBusy(false) }
  }
  const deleteEvent = async (id) => {
    if (!confirm('删除这条资金事件？推导余额会相应变化。')) return
    await fetchJSON(`/api/cash/events/${id}`, { method: 'DELETE' })
    await load()
  }

  // ---- 对账: 手填实际余额 → 快照 ----
  const submitReconcile = async () => {
    if (selected == null) return alert('先选择一个具体账户再对账')
    if (!reconForm.actual || !reconForm.date) return alert('对账日期与实际余额必填')
    setBusy(true)
    try {
      const d = await fetchJSON('/api/cash/reconcile', { method: 'POST', body: JSON.stringify({
        broker_id: selected, check_date: reconForm.date,
        actual_balance: parseFloat(reconForm.actual), note: reconForm.note || '',
      }) })
      alert(`对账完成: 推导余额 ¥${fmtMoney(d.derived_balance)}, 差异 ${d.diff >= 0 ? '+' : ''}¥${fmtMoney(Math.abs(d.diff))}`)
      setReconForm({ actual: '', note: '', date: '' })
      await load()
    } catch (e) { alert(e?.message || '对账失败') }
    finally { setBusy(false) }
  }

  const lastRecon = recon[0]
  const items = statement?.items || []
  const finalBalance = statement?.final_balance || 0
  const totalBalance = accounts.reduce((s, a) => s + (a.balance || 0), 0)
  const fmt = (v) => `${v >= 0 ? '+' : '−'}¥${fmtMoney(Math.abs(v))}`

  if (loading && !accounts.length && !err) {
    return <div className="py-16 text-center text-text-dim text-[0.9286rem]">资金对账加载中…</div>
  }

  return (
    <section className="rounded-xl border border-border bg-surface/60 overflow-hidden"
      style={{ animation: 'fade-up 0.4s ease-out' }}>
      {/* 卡头: 账户选择 + 推导余额 */}
      <div className="px-3 md:px-6 py-3 md:py-4 border-b border-border flex flex-col md:flex-row md:items-center md:justify-between gap-3 flex-wrap"
        style={{ background: 'linear-gradient(180deg, var(--color-surface-2), var(--color-surface))' }}>
        <div className="flex flex-col gap-2">
          <div className="flex items-baseline gap-3 flex-wrap">
            <h2 className="text-[1.0714rem] font-semibold text-text-bright tracking-wide m-0">资金对账</h2>
            <span className="text-[0.8571rem] text-text-dim">证券账户现金余额 · 推导 vs 券商实际</span>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button onClick={() => setSelected(null)}
              className={`px-2.5 py-[3px] rounded text-[0.8571rem] cursor-pointer transition-colors ${selected == null ? 'bg-accent/15 text-accent font-medium' : 'text-text-dim hover:text-text border border-border'}`}>
              全部账户
            </button>
            {accounts.map(a => (
              <button key={a.broker_id} onClick={() => setSelected(a.broker_id)}
                className={`px-2.5 py-[3px] rounded text-[0.8571rem] cursor-pointer transition-colors ${selected === a.broker_id ? 'bg-accent/15 text-accent font-medium' : 'text-text-dim hover:text-text border border-border'}`}>
                {a.name}
              </button>
            ))}
          </div>
        </div>
        <div className="text-right">
          <div className="text-[0.8214rem] text-text-dim">
            {selected != null ? `${selectedName} · 推导余额` : '全部账户合计'}
          </div>
          <div className="font-mono font-bold text-[1.3571rem] text-text-bright">
            ¥{fmtMoney(selected != null
              ? (accById[selected]?.balance || 0) : totalBalance)}
          </div>
          {lastRecon && (
            <div className="text-[0.75rem] text-text-muted">
              上次对账 {lastRecon.check_date}: 差异
              <span className={lastRecon.diff === 0 ? ' text-text-dim' : lastRecon.diff > 0 ? ' text-bull' : ' text-bear'}>
                {' '}{lastRecon.diff >= 0 ? '+' : ''}¥{fmtMoney(Math.abs(lastRecon.diff))}
              </span>
            </div>
          )}
        </div>
      </div>

      {err && <div className="px-3 md:px-6 py-2 text-bear text-[0.8571rem] border-b border-border">{err}</div>}

      {/* 账户卡片(全部视图): 每账户余额一览 */}
      {selected == null && accounts.length > 0 && (
        <div className="px-3 md:px-6 py-3 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2 border-b border-border-subtle">
          {accounts.map(a => (
            <button key={a.broker_id} onClick={() => setSelected(a.broker_id)}
              className="text-left rounded-lg border border-border px-3 py-2 hover:border-accent/60 transition-colors cursor-pointer bg-surface-2/40">
              <div className="flex justify-between items-baseline">
                <span className="text-[0.8571rem] text-text">{a.name}</span>
                <span className="font-mono text-[0.9286rem] text-text-bright">¥{fmtMoney(a.balance)}</span>
              </div>
              <div className="text-[0.75rem] text-text-muted mt-0.5">
                初始 {a.initial >= 0 ? '+' : ''}{a.initial} · 出入金 {a.deposit >= 0 ? '+' : ''}{a.deposit}/{a.withdraw} · 交易净 {a.trade_net >= 0 ? '+' : ''}{a.trade_net}
              </div>
            </button>
          ))}
        </div>
      )}

      {/* 对账单: 逐笔资金流水 + 后资金金额(新→旧排列, 参考券商交割单) */}
      <div className="border-b border-border">
        <div className="px-3 md:px-6 py-2 flex items-baseline justify-between flex-wrap gap-2 border-b border-border-subtle">
          <span className="text-[0.8214rem] text-text-dim">
            对账单 —— 逐笔资金流水, 金额为该笔对账户现金的变动, 后资金余额为变动后的账户资金
          </span>
          <span className="text-[0.7857rem] text-text-muted font-mono">
            最新余额 ¥{fmtMoney(finalBalance)}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[0.8571rem]">
            <thead>
              <tr className="text-text-dim text-left border-b border-border-subtle">
                <th className="py-1.5 px-3 font-normal">日期</th>
                <th className="py-1.5 px-2 font-normal">操作</th>
                <th className="py-1.5 px-2 font-normal">证券代码</th>
                <th className="py-1.5 px-2 font-normal">证券名称</th>
                <th className="py-1.5 px-2 text-right font-normal">成交数量</th>
                <th className="py-1.5 px-2 text-right font-normal">成交均价</th>
                <th className="py-1.5 px-2 text-right font-normal">成交金额</th>
                <th className="py-1.5 px-2 text-right font-normal">发生金额</th>
                <th className="py-1.5 px-3 text-right font-normal">后资金金额</th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 && (
                <tr><td colSpan={9} className="py-4 text-center text-text-dim">
                  还没有资金流水 —— 录入初始建账或第一笔交易开始
                </td></tr>
              )}
              {items.map(it => {
                const amt = it.amount || 0
                const qty = it.quantity
                const flowColor = amt > 0 ? 'text-bull' : amt < 0 ? 'text-bear' : 'text-text-dim'
                return (
                  <tr key={it.date + it.kind + (it.code || '') + it.balance}
                    className="border-t border-border-subtle hover:bg-surface-2/40 transition-colors">
                    <td className="py-1.5 px-3 font-mono text-text-dim">{it.date}</td>
                    <td className="py-1.5 px-2">
                      <span className={`px-1.5 py-[1px] rounded text-[0.7857rem] font-medium ${amt > 0 ? 'bg-bull/10 text-bull' : amt < 0 ? 'bg-bear/10 text-bear' : 'bg-surface-3 text-text-dim'}`}>
                        {OP_LABEL[it.operation] || it.operation}
                      </span>
                    </td>
                    <td className="py-1.5 px-2 font-mono text-text">{it.code || '—'}</td>
                    <td className="py-1.5 px-2 text-text">{it.name || '—'}</td>
                    <td className="py-1.5 px-2 text-right font-mono text-text-dim">{qty != null ? qty : '—'}</td>
                    <td className="py-1.5 px-2 text-right font-mono text-text-dim">{it.price != null ? it.price : '—'}</td>
                    <td className="py-1.5 px-2 text-right font-mono text-text-dim">{it.quantity != null && it.price != null ? `${it.amount >= 0 ? '+' : '−'}¥${fmtMoney(Math.abs(it.price * Math.abs(it.quantity || 0)))}` : '—'}</td>
                    <td className={`py-1.5 px-2 text-right font-mono ${flowColor}`}>{fmt(it.amount)}</td>
                    <td className="py-1.5 px-3 text-right font-mono text-text-bright">¥{fmtMoney(it.balance)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className="px-3 md:px-6 py-1.5 text-[0.75rem] text-text-muted">
          发生金额 = 该笔对账户现金的变动(买入为负、卖出/分红/入金为正, 含费税) · 人民币口径, 交易按成交日汇率折算
        </div>
      </div>

      {/* 对账区: 手填实际余额 */}
      <div className="px-3 md:px-6 py-3 border-b border-border space-y-2">
        <div className="text-[0.8214rem] text-text-dim">
          对账 —— 把券商 App 显示的实际资金余额填进来, 与推导余额的差额就是漏记的流水
        </div>
        {selected == null ? (
          <div className="text-[0.8571rem] text-text-muted py-1">先选择一个具体账户再对账(全部账户视角不区分币种)</div>
        ) : (
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-text-muted">对账日期</span>
              <input type="date" value={reconForm.date} onChange={e => setReconForm({ ...reconForm, date: e.target.value })}
                className="bg-bg border border-border rounded px-2 py-1 text-[0.8571rem] font-mono text-text" />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-text-muted">券商实际余额 ¥</span>
              <input type="number" step="0.01" value={reconForm.actual}
                onChange={e => setReconForm({ ...reconForm, actual: e.target.value })}
                className="bg-bg border border-border rounded px-2 py-1 text-[0.8571rem] font-mono text-text w-32" />
            </label>
            <label className="flex flex-col gap-0.5 flex-1 min-w-[140px]">
              <span className="text-[10px] text-text-muted">备注</span>
              <input value={reconForm.note} onChange={e => setReconForm({ ...reconForm, note: e.target.value })}
                className="bg-bg border border-border rounded px-2 py-1 text-[0.8571rem] text-text" placeholder="可选" />
            </label>
            <button onClick={submitReconcile} disabled={busy}
              className="px-3 py-1.5 rounded-md bg-accent text-bg font-medium text-[0.8571rem] hover:opacity-90 disabled:opacity-50 cursor-pointer">
              对账
            </button>
          </div>
        )}
      </div>

      {/* 资金事件管理: 列表 + 新增 */}
      <div className="px-3 md:px-6 py-3 space-y-2">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <span className="text-[0.8214rem] text-text-dim">
            资金事件(初始建账/出入金/结息 —— 来自账单, 人工维护; 交易的现金影响由流水推导, 不在此录)
          </span>
          <button onClick={() => setAdding(a => !a)}
            className="px-3 py-1 rounded border border-accent/50 bg-accent/10 text-accent text-[0.8214rem] hover:bg-accent/20 cursor-pointer">
            {adding ? '收起' : '+ 记一笔资金事件'}
          </button>
        </div>
        {adding && (
          <div className="flex flex-wrap items-end gap-2 bg-surface-2/50 border border-border-subtle rounded p-2">
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-text-muted">账户</span>
              <select value={form.broker_id} onChange={e => setForm({ ...form, broker_id: e.target.value })}
                className="bg-bg border border-border rounded px-2 py-1 text-[0.8571rem] text-text">
                <option value="">选择…</option>
                {accounts.map(a => <option key={a.broker_id} value={a.broker_id}>{a.name}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-text-muted">类型</span>
              <select value={form.event_type} onChange={e => setForm({ ...form, event_type: e.target.value })}
                className="bg-bg border border-border rounded px-2 py-1 text-[0.8571rem] text-text">
                <option value="initial">初始建账</option>
                <option value="deposit">入金</option>
                <option value="withdraw">出金</option>
                <option value="interest">结息</option>
              </select>
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-text-muted">金额 ¥</span>
              <input type="number" step="0.01" min="0" value={form.amount}
                onChange={e => setForm({ ...form, amount: e.target.value })}
                className="bg-bg border border-border rounded px-2 py-1 text-[0.8571rem] font-mono text-text w-28" />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-text-muted">日期</span>
              <input type="date" value={form.event_date} onChange={e => setForm({ ...form, event_date: e.target.value })}
                className="bg-bg border border-border rounded px-2 py-1 text-[0.8571rem] font-mono text-text" />
            </label>
            <label className="flex flex-col gap-0.5 flex-1 min-w-[120px]">
              <span className="text-[10px] text-text-muted">备注</span>
              <input value={form.note} onChange={e => setForm({ ...form, note: e.target.value })}
                className="bg-bg border border-border rounded px-2 py-1 text-[0.8571rem] text-text" />
            </label>
            <button onClick={submitEvent} disabled={busy}
              className="px-3 py-1.5 rounded-md bg-accent text-bg font-medium text-[0.8571rem] hover:opacity-90 disabled:opacity-50 cursor-pointer">
              保存
            </button>
          </div>
        )}
        {events.length === 0 ? (
          <div className="text-[0.8571rem] text-text-muted py-2">
            还没有资金事件 —— 录一笔初始资金开始建账
          </div>
        ) : (
          <div className="space-y-1">
            {events.map(ev => (
              <div key={ev.id} className="flex items-center gap-3 text-[0.8571rem] py-1 border-b border-border-subtle/50">
                <span className="font-mono text-text-dim w-24">{ev.event_date}</span>
                <span className="w-16 text-text-dim">{EVENT_LABEL[ev.event_type] || ev.event_type}</span>
                <span className={`font-mono w-28 ${ev.amount >= 0 ? 'text-bull' : 'text-bear'}`}>
                  {ev.amount >= 0 ? '+' : '−'}¥{fmtMoney(Math.abs(ev.amount))}
                </span>
                <span className="text-text-muted flex-1 truncate">{ev.note}</span>
                <button onClick={() => deleteEvent(ev.id)}
                  className="text-[0.7857rem] text-bear hover:underline cursor-pointer">删除</button>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
