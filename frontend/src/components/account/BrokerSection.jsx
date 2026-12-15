import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fetchJSON } from '../../hooks/useApi'
import { clearBrokersCache, BROKERS_EVENT } from '../../helpers'

export { BROKERS_EVENT }

const MARGIN_KEY = '__margin__'

function notifyBrokersChanged() {
  clearBrokersCache()
  try { window.dispatchEvent(new CustomEvent(BROKERS_EVENT)) } catch {}
  try { localStorage.setItem('licai:brokers-changed', String(Date.now())) } catch {}
}

const tier = (key, label, currency, subs, fields, labels = {}, units = {}) =>
  ({ key, label, currency, subs, fields, labels, units })
const BASE_GROUPS = {
  cn_broker: {
    label: '国内券商基础费率',
    tiers: [
      tier('cn_stock', 'A股', 'CNY', ['a_comm_stock'],
        ['commission', 'bj_commission', 'commission_min'], { commission: '沪深佣金' }),
      tier('cn_fund', '基金', 'CNY', ['cn_etf_fund', 'cn_lof_fund', 'cn_reits_fund'],
        ['commission', 'commission_min']),
      tier('cn_bond', '可转债', 'CNY', ['cn_tran_bond'], ['commission', 'commission_min']),
      tier('hk_connect', '沪港通', 'CNY', ['hk_comm_stock'], ['commission', 'commission_min']),
    ],
  },
  cn_future: {
    label: '国内期货基础费率',
    tiers: [
      tier('cn_futures', '中国期货', 'CNY', ['cn_futures'], ['futures_commission'],
        { futures_commission: '标准费率加成' }, { futures_commission: '元' }),
      tier('cn_future_option', '中国期货期权', 'CNY', ['cn_options'], ['futures_commission'],
        { futures_commission: '标准费率加成' }, { futures_commission: '元' }),
    ],
  },
  global_broker: {
    label: '全球基础费率',
    tiers: [
      tier('hk_comm_stock', '港股', 'HKD', ['hk_comm_stock'], ['commission', 'commission_min', 'platform_fee', 'platform_min']),
      tier('us_comm_stock', '美股', 'USD', ['us_comm_stock'], ['commission', 'commission_min', 'platform_fee', 'platform_min']),
      tier('hk_options', '港股期权', 'HKD', ['hk_options'], ['commission', 'commission_min', 'platform_fee', 'platform_min']),
      tier('us_options', '美股期权', 'USD', ['us_options'], ['commission', 'commission_min', 'platform_fee', 'platform_min']),
    ],
  },
}
const LEGACY_TIERS = [tier('cn_etf_option', 'ETF期权', 'CNY', ['cn_options'], ['option_commission'])]
const ALL_TIERS = Object.fromEntries(
  [...Object.values(BASE_GROUPS).flatMap(g => g.tiers), ...LEGACY_TIERS].map(t => [t.key, t]))
const SUB_CCY = Object.fromEntries(
  Object.values(ALL_TIERS).flatMap(t => t.subs.map(s => [s, t.currency])))
const DEFAULT_FEE = { fields: ['commission', 'commission_min'], labels: {}, units: {} }
const feeFields = (key, classes = []) => {
  const t = ALL_TIERS[key]
  if (t) return { fields: t.fields, labels: t.labels, units: t.units }
  const c = classes.find(x => x.sub_assets_type === key)
  if (c?.assets_class === 'derivatives') {
    return c.main_assets_type === 'options'
      ? { fields: ['option_commission'], labels: {}, units: {} }
      : { fields: ['futures_commission'], labels: {}, units: {} }
  }
  return DEFAULT_FEE
}
const defaultsFor = (key, classes = []) => {
  const meta = feeFields(key, classes)
  const out = { key }
  for (const kind of meta.fields) {
    const f = FIELDS[kind]
    if (f.unitCol) out[f.unitCol] = meta.units[kind] || f.defaultUnit
  }
  return out
}
const symOf = (ccy) => (ccy === 'HKD' ? 'HK$' : ccy === 'USD' ? '$' : ccy === 'U' ? 'U' : '¥')
const ccyLabel = (ccy) => (!ccy ? '—' : ccy === 'U' ? 'USDT' : ccy)
const subOf = (fee) => ALL_TIERS[fee.key]?.subs?.[0] || fee.applies_to?.[0] || fee.key
const ccyOf = (fee, classMap) => fee.currency || ALL_TIERS[fee.key]?.currency
  || classMap[subOf(fee)]?.currency || SUB_CCY[subOf(fee)]
const feeLabel = (key, sub, classMap) =>
  ALL_TIERS[key]?.label || classMap[sub]?.sub_assets_type_name || key
const CLASS_ORDER = ['stock', 'fund', 'derivatives', 'fix-income', 'crypto',
  'cash_equal', 'commodity', 'forex', 'insurance']
const pctOf = (rate) => {
  if (rate == null || rate === '' || isNaN(Number(rate))) return '—'
  return `${Number(Number(rate) * 100).toFixed(4).replace(/\.?0+$/, '')}%`
}
const CATEGORY_ALIAS = {
  cn_brokers: 'cn_broker', cn_futures: 'cn_future', global_brokers: 'global_broker',
}
const ACCOUNT_LABELS = {
  证券: '证券账户', 两融: '融资账户', 期权: '期权账户',
  HKD: '港币账户', USD: '美元账户', JPY: '日元账户',
}
const accountLabelName = (label) => ACCOUNT_LABELS[label] || label
const normalizedCats = (category) => String(category || '')
  .split(',').map(s => CATEGORY_ALIAS[s.trim()] || s.trim()).filter(Boolean)
const tierSubs = (f) => (Array.isArray(f?.applies_to) && f.applies_to.length)
  ? f.applies_to : (f?.key ? [f.key] : [])
const isOptionTier = (f) => {
  const key = String(f?.key || '')
  return ['cn_etf_option', 'cn_future_option', 'cn_options_etf', 'cn_options_future',
    'hk_options', 'us_options'].includes(key)
    || tierSubs(f).some(s => String(s).includes('option'))
}
const isFutureTier = (f) => tierSubs(f).some(s => String(s).includes('future'))
const tierCurrencies = (f, classMap) => {
  const found = [...new Set(tierSubs(f).map(s => classMap?.[s]?.currency).filter(Boolean))]
  return found.length ? found : [f?.currency || 'CNY']
}
const plannedAccounts = (category, brokerName, fees = [], accountKind = 'cash', classMap = {}) => {
  const cats = normalizedCats(category)
  const prefix = (brokerName || '券商名').trim() || '券商名'
  const build = (label, ccy, kind) => ({ label, name: `${prefix}.${accountLabelName(label)}`, ccy, kind })
  const tiers = (fees || []).filter(f => f?.key && f.key !== '__margin__')
  const plans = []
  if (cats.includes('cn_future')) {
    if (tiers.length) plans.push(build('期货', 'CNY', accountKind || 'cash'))
    return plans
  }
  if (cats.some(c => c === 'global_broker' || c === 'crypto')) {
    const byCcy = new Map()
    for (const f of tiers) {
      for (const ccy of tierCurrencies(f, classMap)) {
        if (!byCcy.has(ccy)) byCcy.set(ccy, [])
        byCcy.get(ccy).push(f)
      }
    }
    for (const ccy of [...byCcy.keys()].sort()) plans.push(build(ccy, ccy, accountKind || 'cash'))
    return plans
  }
  const security = tiers.filter(f => !isOptionTier(f) && !isFutureTier(f))
  const options = tiers.filter(isOptionTier)
  if (security.length) {
    plans.push(build('证券', 'CNY', 'cash'))
    if (accountKind === 'margin') plans.push(build('两融', 'CNY', 'margin'))
  }
  if (options.length) plans.push(build('期权', 'CNY', 'cash'))
  return plans
}

const FIELDS = {
  commission:         { col: 'commission', unitCol: 'commission_unit', label: '佣金', defaultUnit: '%' },
  bj_commission:      { col: 'bj_commission', unitCol: 'bj_unit', label: '北交所佣金', defaultUnit: '%' },
  commission_min:     { col: 'commission_min', label: '最低佣金' },
  option_commission:  { col: 'option_commission', unitCol: 'option_unit', label: '期权佣金', defaultUnit: '张' },
  futures_commission: { col: 'futures_commission', unitCol: 'futures_unit', label: '期货手续费', defaultUnit: '笔' },
  platform_fee:       { col: 'platform_fee', unitCol: 'platform_unit', label: '平台使用费', defaultUnit: '笔' },
  platform_min:       { col: 'platform_min', label: '最低平台使用费' },
}
const UNITS = ['笔', '股', '张', '%', '元']

const fmtRate = (v) => {
  if (v == null || v === '' || isNaN(Number(v))) return '—'
  let s = Number(v).toFixed(5)
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '')
  return s === '-0' ? '0' : s
}
const chipText = (kind, fee, sym, defaultUnit) => {
  const f = FIELDS[kind]
  const v = fee[f.col]
  if (f.unitCol) {
    if (v == null || v === '') return '—'
    if (Number(v) === 0) return '免佣'
    const u = fee[f.unitCol] || defaultUnit || f.defaultUnit || '笔'
    if (u === '%') return `${fmtRate(v)}%`
    if (u === '元') return `${sym}${fmtRate(v)}`
    return `${sym}${fmtRate(v)}/${u}`
  }
  return v == null || v === '' ? '—' : `${sym}${fmtRate(v)}`
}

function useTypeGroups(classes, exclude = []) {
  return useMemo(() => {
    const used = new Set(exclude)
    const rank = (c) => { const i = CLASS_ORDER.indexOf(c.assets_class); return i < 0 ? CLASS_ORDER.length : i }
    const sorted = classes.filter(c => !used.has(c.sub_assets_type))
      .slice().sort((a, b) => rank(a) - rank(b))
    const groups = []
    const gmap = new Map()
    for (const c of sorted) {
      const g = c.assets_class_name || c.assets_class || '其他'
      if (!gmap.has(g)) { gmap.set(g, []); groups.push([g, gmap.get(g)]) }
      gmap.get(g).push(c)
    }
    return groups
  }, [classes, exclude])
}

export function FeeTypeSelect({ value, onChange, classes, category, currency, className = '' }) {
  const quoteClasses = useMemo(() => classes.filter(c => c.valuation_type === 'quote'
    && (!currency || c.currency === currency)), [classes, currency])
  const typeGroups = useTypeGroups(quoteClasses)
  const cats = String(category || '').split(',').map(s => s.trim()).filter(Boolean)
  const active = Object.keys(BASE_GROUPS).filter(k => cats.includes(k))
  const shown = active.length ? active : Object.keys(BASE_GROUPS)
  const groupTiers = Object.fromEntries(shown.map(k => [k,
    BASE_GROUPS[k].tiers.filter(t => !currency || !t.currency || t.currency === currency)]))
  const shownKeys = new Set(Object.values(groupTiers).flat().map(t => t.key))
  return (
    <select className={className} value={value || ''} onChange={e => onChange(e.target.value)}>
      {!value && <option value="">选择费率档</option>}
      {shown.map(k => groupTiers[k].length > 0 && (
        <optgroup key={k} label={BASE_GROUPS[k].label}>
          {groupTiers[k].map(t =>
            <option key={t.key} value={t.key}>{t.label}</option>)}
        </optgroup>
      ))}
      {value && !shownKeys.has(value) && value !== MARGIN_KEY
        && !quoteClasses.some(c => c.sub_assets_type === value) && (
        <option value={value}>
          {ALL_TIERS[value]?.label || classes.find(c => c.sub_assets_type === value)?.sub_assets_type_name || value}（原档）
        </option>
      )}
      {typeGroups.map(([label, list]) => (
        <optgroup key={label} label={`按资产分类 · ${label}`}>
          {list.map(c =>
            <option key={c.sub_assets_type} value={c.sub_assets_type}>{c.sub_assets_type_name}</option>)}
        </optgroup>
      ))}
    </select>
  )
}

const FEE_HUES = {
  cn_stock: '#c04a4a', cn_fund: '#4a7096', cn_bond: '#2c8a7d',
  hk_connect: '#8a63c9', cn_etf_option: '#c04a8a',
  cn_futures: '#d4932c', cn_future_option: '#8a6a3c',
}
const TYPE_HUES = {
  a_comm_stock: '#c04a4a', hk_comm_stock: '#8a63c9', us_comm_stock: '#4a7096',
  crypto_spot: '#d4932c', crypto_perpetual: '#d4932c', cfd: '#3f9bb5',
  cn_futures: '#2c8a7d', hk_futures: '#5b6bc9', us_futures: '#3f9bb5',
  cn_options: '#c04a8a',
  hk_options: '#7d9a3c', us_options: '#6a8aa8', hk_warrant: '#7d9a3c',
}
const badgeTone = (key) => {
  const fixed = FEE_HUES[key] || TYPE_HUES[key]
  if (fixed) return { fg: fixed, bg: fixed + '14', bd: fixed + '44' }
  let h = 0
  for (const ch of String(key || '')) h = (h * 31 + ch.charCodeAt(0)) % 360
  return { fg: `hsl(${h} 46% 43%)`, bg: `hsl(${h} 46% 43% / 0.08)`, bd: `hsl(${h} 46% 43% / 0.27)` }
}

function TypeBadge({ type, label, currency, classMap }) {
  const tone = badgeTone(type)
  const ccy = currency || classMap?.[type]?.currency
  return (
    <span className="shrink-0 px-1.5 py-0.5 rounded border text-[0.75rem] font-medium whitespace-nowrap"
      style={{ color: tone.fg, background: tone.bg, borderColor: tone.bd }}>
      {label || classMap?.[type]?.sub_assets_type_name || type}
      {ccy && <span className="opacity-70 font-normal ml-1">{ccyLabel(ccy)}</span>}
    </span>
  )
}

export default function BrokerSection() {
  const [accounts, setAccounts] = useState(null)
  const [catalog, setCatalog] = useState([])
  const [assetClasses, setAssetClasses] = useState([])
  const [form, setForm] = useState(null)   // null | {mode:'add'} | {mode:'edit'|'add-fees', account}
  const [busy, setBusy] = useState('')
  const [status, setStatus] = useState({ text: '', ok: null })

  const load = useCallback(() => fetchJSON('/api/brokers/accounts'), [])
  useEffect(() => { load().then(setAccounts).catch(() => setAccounts([])) }, [load])
  useEffect(() => { fetchJSON('/api/brokers/catalog').then(setCatalog).catch(() => {}) }, [])
  useEffect(() => {
    fetchJSON('/api/market/asset-classes')
      .then(d => setAssetClasses(d.items || []))
      .catch(() => {})
  }, [])
  const classMap = useMemo(
    () => Object.fromEntries(assetClasses.map(x => [x.sub_assets_type, x])), [assetClasses])
  const brokerGroups = useMemo(() => {
    const map = new Map()
    for (const a of accounts || []) {
      const name = a.broker_name || '未命名券商'
      if (!map.has(name)) map.set(name, { name, accounts: [] })
      map.get(name).accounts.push(a)
    }
    return [...map.values()].sort((x, y) => x.name.localeCompare(y.name, 'zh'))
  }, [accounts])

  const done = (text, ok = true) => {
    setStatus({ text, ok }); setForm(null); setBusy('')
    load().then(setAccounts).catch(() => {})
    notifyBrokersChanged()
  }
  const remove = async (a) => {
    if (!confirm(`删除资金账户「${a.broker_account_name}」？相关持仓手续费会回退内置默认。`)) return
    setBusy(`del-${a.id}`)
    try {
      await fetchJSON(`/api/brokers/accounts/${a.id}`, { method: 'DELETE' })
      done(`已删除「${a.broker_account_name}」`)
    } catch (e) { setStatus({ text: e.message, ok: false }); setBusy('') }
  }

  return (
    <section className="rounded-xl border border-border bg-surface/60 overflow-hidden">
      <div className="px-3 md:px-5 py-3 border-b border-border flex items-center justify-between flex-wrap gap-2"
        style={{ background: 'linear-gradient(180deg, var(--color-surface-2), var(--color-surface))' }}>
        <div>
          <h2 className="text-[1.2857rem] font-semibold text-text-bright m-0">券商账户设置</h2>
          <p className="text-[0.8571rem] text-text-dim m-0 mt-1">
            同一券商的账户归组显示, 每个账户单独配置费率与融资利率
            <span className="text-[0.75rem] text-text-muted">
              {' · 部分 Logo 由 '}
              <a href="https://logo.dev" target="_blank" rel="noreferrer"
                className="text-text-muted underline decoration-border-subtle hover:text-accent transition-colors">Logo.dev</a>
              {' 提供'}
            </span>
          </p>
        </div>
        {!form && (
          <button onClick={() => setForm({ mode: 'add' })}
            className="px-3 py-1.5 rounded-md border border-accent/40 bg-accent/10 text-accent text-[0.8571rem] hover:bg-accent/20 transition-colors cursor-pointer">
            + 新增券商
          </button>
        )}
      </div>

      <div className="p-3 md:p-4 space-y-3">
        {status.text && <p className={`text-[0.8571rem] ${status.ok ? 'text-bull' : 'text-bear'}`}>{status.text}</p>}
        {accounts === null ? (
          <div className="text-[0.8571rem] text-text-dim py-2">加载中…</div>
        ) : form?.mode === 'add' ? (
          <AccountForm mode="add" catalog={catalog} classes={assetClasses} classMap={classMap}
            onDone={done} onCancel={() => setForm(null)} />
        ) : brokerGroups.length === 0 ? (
          <div className="text-[0.8571rem] text-text-muted py-2">
            还没有资金账户 —— 点右上「+ 新增券商」开始配置。
          </div>
        ) : (
          brokerGroups.map(g => (
            <BrokerGroupCard key={g.name} group={g} catalog={catalog} classes={assetClasses}
              classMap={classMap} busy={busy} form={form} onForm={setForm}
              onRemove={remove} onDone={done} />
          ))
        )}
      </div>
    </section>
  )
}

const accountLabel = (a) => {
  const full = a.broker_account_name || ''
  const prefix = `${a.broker_name}.`
  return full.startsWith(prefix) ? full.slice(prefix.length) : full
}

function BrokerGroupCard({ group, catalog, classes, classMap, busy, form, onForm, onRemove, onDone }) {
  return (
    <div className="rounded-xl border border-border bg-surface/70 overflow-hidden">
      <div className="px-3 md:px-4 py-2.5 flex items-center gap-3"
        style={{ background: 'linear-gradient(180deg, var(--color-surface-2), var(--color-surface))' }}>
        <img src={`/api/brokers/logo?name=${encodeURIComponent(group.name)}`} alt=""
          className="w-10 h-10 rounded-md border border-border-subtle object-contain bg-surface shrink-0"
          onError={e => { e.currentTarget.style.visibility = 'hidden' }} />
        <div className="min-w-0">
          <div className="text-[0.9286rem] font-semibold text-text-bright">{group.name}</div>
          <div className="text-[0.7rem] text-text-muted">{group.accounts.length} 个资金账户</div>
        </div>
      </div>
      <div className="divide-y divide-border-subtle">
        {group.accounts.map(a => (
          <AccountCard key={a.id} account={a} catalog={catalog} classes={classes}
            classMap={classMap} busy={busy} form={form} onForm={onForm}
            onRemove={onRemove} onDone={onDone} />
        ))}
      </div>
    </div>
  )
}

function AccountCard({ account, catalog, classes, classMap, busy, form, onForm, onRemove, onDone }) {
  const open = form?.account?.id === account.id ? form : null
  const tiers = (account.fee_rate || []).filter(f => f?.key !== MARGIN_KEY)
  const isMargin = account.account_kind === 'margin'
  return (
    <div className="px-3 md:px-4 py-2.5">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[0.9286rem] font-semibold text-text-bright">{accountLabel(account)}</span>
        {isMargin && (
          <span className="text-[0.7rem] px-1.5 py-px rounded border border-accent/40 bg-accent/10 text-accent">融资</span>
        )}
        <span className="text-[0.75rem] text-text-muted">
          {account.currency} · {tiers.length} 个费率项
          {isMargin && account.margin_rate != null && ` · 融资利率 ${pctOf(account.margin_rate)}`}
        </span>
        <div className="ml-auto flex items-center gap-2">
          <button onClick={() => onForm(open ? null : { mode: 'add-fees', account })} disabled={busy !== ''}
            className="px-2.5 py-1 rounded-md border border-accent/40 bg-accent/10 text-accent text-[0.75rem] hover:bg-accent/20 cursor-pointer">
            + 添加品种
          </button>
          <button onClick={() => onForm(open?.mode === 'edit' ? null : { mode: 'edit', account })} disabled={busy !== ''}
            className="px-2 py-1 rounded-md border border-border text-text-dim hover:text-accent text-[0.75rem] transition-colors cursor-pointer">
            {open?.mode === 'edit' ? '收起' : '编辑'}
          </button>
          <button onClick={() => onRemove(account)} disabled={busy !== ''}
            className="px-2 py-1 rounded-md text-text-dim hover:text-bear text-[0.75rem] transition-colors cursor-pointer">
            删除
          </button>
        </div>
      </div>

      {tiers.length === 0 ? (
        <div className="mt-1 text-[0.7857rem] text-text-muted">还没有费率项, 点「+ 添加品种」配置。</div>
      ) : (
        <div className="mt-1 space-y-1">
          {tiers.map((f, i) => {
            const key = f.key
            const meta = feeFields(key, classes)
            const sub = subOf(f)
            const ccy = ccyOf(f, classMap)
            const sym = symOf(ccy)
            return (
              <div key={`${key}-${i}`} className="flex items-center gap-2.5 flex-wrap text-[0.8571rem]">
                <TypeBadge type={key} classMap={classMap} currency={ccy}
                  label={feeLabel(key, sub, classMap)} />
                <span className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-text-dim">
                  {meta.fields
                    .filter(k => k !== 'platform_min' || f.platform_unit === '股')
                    .map(k => <span key={k}>{meta.labels[k] || FIELDS[k].label}{' '}
                      <b className="text-text">{chipText(k, f, sym, meta.units[k])}</b></span>)}
                </span>
              </div>
            )
          })}
        </div>
      )}
      {open && (
        <div className="mt-2">
          <AccountForm mode={open.mode} account={account} catalog={catalog}
            classes={classes} classMap={classMap} onDone={onDone} onCancel={() => onForm(null)} />
        </div>
      )}
    </div>
  )
}

/* 账户配置: 单一账户独立一套费率档; 融资利率以 __margin__ 档存小数比例(5%=0.05)。 */
function AccountForm({ mode, account = null, catalog, classes, classMap = {}, onDone, onCancel }) {
  const [brokerName, setBrokerName] = useState(account?.broker_name || '')
  const [catalogName, setCatalogName] = useState('')
  const [accountName, setAccountName] = useState(account?.broker_account_name || '')
  const [currency] = useState(account?.currency || 'CNY')
  const [accountKind, setAccountKind] = useState(account?.account_kind || 'cash')
  const [fees, setFees] = useState(() =>
    mode === 'add-fees' ? [] : (account?.fee_rate || []).filter(f => f?.key !== MARGIN_KEY).map(f => ({ ...f })))
  const [marginPct, setMarginPct] = useState(account?.margin_rate != null
    ? String(Number(account.margin_rate) * 100) : '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [notice, setNotice] = useState('')

  const isNew = mode === 'add'
  const isAddFees = mode === 'add-fees'
  const target = account
  const targetEntry = catalog.find(c => c.name === (isNew ? catalogName : brokerName))
  const category = targetEntry?.categories || ''
  const finalBrokerName = isNew
    ? (catalogName === '__custom__' ? brokerName : catalogName || brokerName).trim()
    : brokerName
  const plan = isNew ? plannedAccounts(category, finalBrokerName, fees, accountKind, classMap) : []
  // 选目录券商: 载入全部标准费率模板; 账户按费率档币种自动拆分
  useEffect(() => {
    if (!isNew || !catalogName || catalogName === '__custom__') return
    let alive = true
    fetchJSON(`/api/brokers/base-fee-templates?name=${encodeURIComponent(catalogName)}`)
      .then(base => { if (alive && base?.length) setFees(base.map(f => ({ ...f }))) })
      .catch(() => {})
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogName])

  const updateFee = (idx, patch) => setFees(prev => prev.map((f, i) => i === idx ? { ...f, ...patch } : f))
  const addFee = () => setFees(prev => [...prev,
    { key: '', commission: null, commission_unit: '%', commission_min: null }])
  const removeFee = (idx) => setFees(prev => prev.filter((_, i) => i !== idx))
  const restoreTemplate = async () => {
    if (!brokerName) return
    if (!confirm('用标准费率模板替换当前费率档？点「保存」后生效。')) return
    setBusy(true); setErr(''); setNotice('')
    try {
      const tpl = await fetchJSON(
        `/api/brokers/base-fee-templates?name=${encodeURIComponent(brokerName)}`)
      if (!tpl?.length) throw new Error('目录里没有可恢复的标准费率模板')
      setFees(tpl.map(f => ({ ...f })))
      setNotice('已载入标准费率模板，点「保存」生效')
    } catch (e) { setErr(e.message) }
    finally { setBusy(false) }
  }

  const buildFeeRate = () => {
    const out = fees.map(f => ({ ...f })).filter(f => f.key && f.key !== MARGIN_KEY)
    if (accountKind === 'margin') {
      const pct = Number(marginPct)
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        throw new Error('融资利率请填 0~100 的百分数(如 5 表示 5%)')
      }
      out.push({ key: MARGIN_KEY, applies_to: [], margin_rate: pct / 100 })
    }
    return out
  }

  const submit = async () => {
    if (!isAddFees && !finalBrokerName) return setErr('请先选券商或填自定义名')
    if (!isAddFees && !isNew && !accountName.trim()) return setErr('账户名不能为空')
    if (!fees.length) return setErr('至少配置一个费率档')
    if (fees.some(f => !f.key)) return setErr('每个费率档都要选档位')
    setBusy(true); setErr(''); setNotice('')
    try {
      if (isNew) {
        let marginRate = null
        if (plan.some(p => p.kind === 'margin') && marginPct.trim() !== '') {
          const pct = Number(marginPct)
          if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
            throw new Error('融资利率请填 0~100 的百分数(如 5 表示 5%)')
          }
          marginRate = pct / 100
        }
        await fetchJSON('/api/brokers', { method: 'POST',
          body: JSON.stringify({
            name: finalBrokerName, currency, account_kind: accountKind,
            fee_rate: fees, margin_rate: marginRate,
          }) })
        onDone(`已为「${finalBrokerName}」创建 ${plan.length} 个资金账户`)
        return
      }
      if (isAddFees) {
        const res = await fetchJSON(`/api/brokers/profiles/${target.id}/fees`, { method: 'POST',
          body: JSON.stringify({ fee_rate: fees }) })
        if (!res.added) return setErr('这些费率档已存在, 未做改动')
      } else {
        await fetchJSON(`/api/brokers/accounts/${target.id}`, { method: 'PUT',
          body: JSON.stringify({
            broker_name: brokerName, name: accountName.trim(), currency: currency.trim() || 'CNY',
            account_kind: accountKind, fee_rate: buildFeeRate(),
          }) })
      }
      onDone(isAddFees ? `已给「${target.broker_account_name}」追加品种` : '已保存')
    } catch (e) { setErr(e.message) } finally { setBusy(false) }
  }

  const inp = 'bg-bg border border-border rounded px-2 py-1.5 text-[0.8571rem] text-text font-mono outline-none focus:border-accent w-24'
  return (
    <div className="px-3 md:px-4 py-3 bg-surface-2/60 border-t border-border-subtle fade-up space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <label className="text-[0.75rem] text-text-muted">券商名</label>
          {isNew ? (
            <CatalogCombo catalog={catalog} value={catalogName} onSelect={setCatalogName} />
          ) : <span className="text-[0.9286rem] text-text-bright">{brokerName}</span>}
        </div>
        {isNew && catalogName === '__custom__' && (
          <div className="flex flex-col gap-1">
            <label className="text-[0.75rem] text-text-muted">自定义券商名</label>
            <input className={`${inp} font-sans w-36`} value={brokerName}
              onChange={e => setBrokerName(e.target.value)} />
          </div>
        )}
        {!isAddFees && (
          <div className="flex flex-col gap-1">
            <label className="text-[0.75rem] text-text-muted">账户类型</label>
            <select className={`${inp} font-sans`} value={accountKind}
              onChange={e => setAccountKind(e.target.value)}>
              <option value="cash">现金</option>
              <option value="margin">融资</option>
            </select>
          </div>
        )}
        {isNew ? (
          <div className="w-full flex flex-col gap-1">
            <label className="text-[0.75rem] text-text-muted">将生成的资金账户（按券商分类自动命名）</label>
            <div className="flex flex-wrap gap-2">
              {plan.length === 0 && (
                <span className="text-[0.7857rem] text-text-muted">配置费率档后会按品种生成对应账户</span>
              )}
              {plan.map(p => (
                <span key={p.label}
                  className="px-2 py-1 rounded-md border border-border-subtle bg-surface/60 text-[0.7857rem] font-mono text-text-dim">
                  {p.name}
                  <span className="opacity-70 ml-1">({p.ccy} · {p.kind === 'margin' ? '融资' : '现金'})</span>
                </span>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            <label className="text-[0.75rem] text-text-muted">账户名</label>
            <input className={`${inp} font-sans w-44`} value={accountName}
              onChange={e => setAccountName(e.target.value)} />
          </div>
        )}
      </div>

      <div className="space-y-2">
        <div className="text-[0.7857rem] text-text-muted">
          {isAddFees ? `给「${target.broker_account_name}」添加交易品种(已有品种保留):`
            : '本账户独立费率配置(保存后只影响本账户):'}
        </div>
        {!isNew && !isAddFees && targetEntry?.fee_templates?.length > 0 && (
          <button type="button" onClick={restoreTemplate} disabled={busy}
            className="text-[0.75rem] px-2 py-1 rounded-md border border-accent/40 bg-accent/10 text-accent hover:bg-accent/20 cursor-pointer disabled:opacity-50">
            恢复标准费率模板
          </button>
        )}
        {isAddFees && (target?.fee_rate || []).filter(f => f?.key !== MARGIN_KEY).length > 0 && (
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[0.7857rem] text-text-dim">
            <span>已有:</span>
            {(target.fee_rate || []).filter(f => f?.key !== MARGIN_KEY).map((f, i) => {
              const k = f.key
              const sub = subOf(f)
              return <TypeBadge key={`${k}-${i}`} type={k} classMap={classMap}
                label={feeLabel(k, sub, classMap)} currency={ccyOf(f, classMap)} />
            })}
          </div>
        )}
        {fees.map((f, idx) => (
          <FeeItemEditor key={idx} fee={f} classes={classes} classMap={classMap} category={category}
            onChange={patch => updateFee(idx, patch)}
            onRemove={() => removeFee(idx)} inp={inp} />
        ))}
        {!isAddFees && accountKind === 'margin' && (
          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-accent/30 bg-accent/5 p-2">
            <div className="flex flex-col gap-1">
              <label className="text-[0.75rem] text-text-muted">融资利率(%)</label>
              <input type="number" step="any" min="0" max="100" className={inp} placeholder="5"
                value={marginPct} onChange={e => setMarginPct(e.target.value)} />
            </div>
            <span className="text-[0.7857rem] text-text-muted pb-1.5">
              按百分数填写(如 5 表示 5%), 库里存 0.05
            </span>
          </div>
        )}
        <button onClick={addFee} type="button"
          className="px-2 py-1 rounded-md border border-border text-text-dim text-[0.7857rem] hover:text-accent cursor-pointer">
          + 添加费率项
        </button>
      </div>

      <div className="flex gap-2 items-center">
        <button onClick={submit} disabled={busy}
          className="px-4 py-1.5 rounded-md bg-accent text-bg-deeper text-[0.8571rem] font-medium hover:opacity-90 disabled:opacity-50 cursor-pointer">
          {busy ? '保存中…' : (isNew ? '添加券商' : isAddFees ? '添加品种' : '保存')}
        </button>
        <button onClick={onCancel}
          className="px-3 py-1.5 rounded-md border border-border text-text-dim text-[0.8571rem] hover:text-text cursor-pointer">取消</button>
        {notice && <span className="text-[0.8571rem] text-bull">{notice}</span>}
        {err && <span className="text-[0.8571rem] text-bear">{err}</span>}
      </div>
      <p className="text-[0.75rem] text-text-muted m-0">
        融资利率界面填百分数(如 5), 库里以小数比例存 0.05。普通费率档的内容与口径不变。
      </p>
    </div>
  )
}

export function FeeItemEditor({ fee, classes, classMap = {}, category, onChange, onRemove, inp }) {
  const key = fee.key || ''
  const meta = feeFields(key, classes)
  const sub = ALL_TIERS[key]?.subs?.[0] || key
  const fields = meta.fields.filter(k => k !== 'platform_min' || fee.platform_unit === '股')
  const num = (v) => (v === '' || v == null ? null : Number(v))
  const field = (kind) => {
    const f = FIELDS[kind]
    const unit = fee[f.unitCol] || meta.units[kind] || f.defaultUnit
    return (
      <div key={kind} className="flex flex-col gap-1">
        <div className="flex gap-3">
          <label className="text-[0.75rem] text-text-muted">{meta.labels[kind] || f.label}</label>
          {f.unitCol && <label className="text-[0.75rem] text-text-muted">单位</label>}
        </div>
        {f.unitCol ? (
          <div className="flex gap-1">
            <input type="number" step="any" min="0" className={inp} placeholder="0"
              value={fee[f.col] ?? ''} onChange={e => onChange({ [f.col]: e.target.value === '' ? null : num(e.target.value) })} />
            <select className={`${inp} font-sans`} value={unit}
              onChange={e => onChange({ [f.unitCol]: e.target.value })}>
              {UNITS.map(u => <option key={u} value={u}>{u}</option>)}
            </select>
          </div>
        ) : (
          <input type="number" step="any" min="0" className={inp} placeholder="0"
            value={fee[f.col] ?? ''} onChange={e => onChange({ [f.col]: e.target.value === '' ? null : num(e.target.value) })} />
        )}
      </div>
    )
  }
  return (
    <div className="flex flex-wrap items-end gap-2 rounded-lg border border-border-subtle bg-surface/60 p-2">
      <div className="flex flex-col gap-1">
        <label className="text-[0.75rem] text-text-muted">费率档</label>
        <div className="flex items-center gap-2 flex-wrap">
          <FeeTypeSelect value={key} onChange={k => onChange(defaultsFor(k, classes))}
            classes={classes} category={category} className={`${inp} font-sans w-36`} />
          {key && <TypeBadge type={key} classMap={classMap}
            label={feeLabel(key, sub, classMap)} currency={ccyOf(fee, classMap)} />}
        </div>
      </div>
      {fields.map(field)}
      <button onClick={onRemove} type="button"
        className="px-2 py-1 rounded-md text-text-dim hover:text-bear text-[0.75rem] cursor-pointer ml-auto">删除</button>
    </div>
  )
}

// ── 券商搜索下拉: 汉字/拼音全拼/首字母, 列表带 logo ──
const GROUP_LABELS = { cn_broker: '中国券商', cn_future: '中国期货', global_broker: '全球券商', crypto: 'Crypto' }

function CatalogCombo({ catalog, value, onSelect }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [group, setGroup] = useState('all')
  const [pyMod, setPyMod] = useState(null)
  const [rect, setRect] = useState(null)
  const inputRef = useRef(null)
  const panelRef = useRef(null)
  const pyCache = useRef(new Map())

  const groupTabs = useMemo(() => {
    const present = new Set()
    for (const c of catalog) {
      const g = String(c.categories || '').split(',')[0]?.trim()
      if (g) present.add(g)
    }
    const tabs = [{ key: 'all', label: '全部' }]
    for (const [key, label] of Object.entries(GROUP_LABELS)) {
      if (present.has(key)) { tabs.push({ key, label }); present.delete(key) }
    }
    for (const key of present) tabs.push({ key, label: key })
    return tabs
  }, [catalog])

  useEffect(() => {
    if (open && pyMod === null) import('pinyin-pro').then(m => setPyMod(m)).catch(() => setPyMod(false))
  }, [open, pyMod])
  const openPanel = () => {
    const r = inputRef.current?.getBoundingClientRect()
    if (r) setRect({ top: r.bottom + 4, left: r.left, width: Math.max(r.width, 240) })
    setOpen(true); setQ('')
  }
  useEffect(() => {
    if (!open) return
    const close = (e) => { if (panelRef.current && panelRef.current.contains(e.target)) return; setOpen(false) }
    window.addEventListener('scroll', close, true); window.addEventListener('resize', close)
    return () => { window.removeEventListener('scroll', close, true); window.removeEventListener('resize', close) }
  }, [open])
  const pyOf = (name) => {
    if (!pyMod || !pyMod.pinyin) return { full: '', init: '' }
    if (!pyCache.current.has(name)) {
      const opt = { toneType: 'none' }
      pyCache.current.set(name, {
        full: pyMod.pinyin(name, opt).replace(/\s+/g, '').toLowerCase(),
        init: pyMod.pinyin(name, { ...opt, pattern: 'first' }).replace(/\s+/g, '').toLowerCase(),
      })
    }
    return pyCache.current.get(name)
  }
  const ql = q.trim().toLowerCase()
  const filtered = catalog.filter(c => {
    if (group !== 'all' && !String(c.categories || '').includes(group)) return false
    if (!ql) return true
    if (c.name.toLowerCase().includes(ql)) return true
    if (!pyMod) return false
    const p = pyOf(c.name)
    return p.init.includes(ql) || p.full.includes(ql)
  })
  const display = value === '__custom__' ? '自定义券商' : value
  return (
    <div className="relative flex items-center gap-2 flex-wrap">
      <select className="bg-bg border border-border rounded px-2 py-1.5 text-[0.8571rem] text-text font-sans outline-none focus:border-accent w-28 shrink-0"
        value={group} onChange={e => setGroup(e.target.value)} title="券商分类筛选">
        {groupTabs.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
      </select>
      <input ref={inputRef}
        className="bg-bg border border-border rounded px-2 py-1.5 text-[0.8571rem] text-text font-sans outline-none focus:border-accent w-40"
        value={open ? q : display} placeholder={open ? (value === '__custom__' ? '输入名字/拼音搜索' : value) : '选择券商'}
        onFocus={openPanel} onChange={e => { setQ(e.target.value); setOpen(true) }}
        onKeyDown={e => { if (e.key === 'Escape') { setOpen(false); e.currentTarget.blur() } }} />
      {open && rect && (
        <div ref={panelRef} className="fixed z-50 overflow-y-auto rounded-lg border border-border bg-surface shadow-xl py-1"
          style={{ top: rect.top, left: rect.left, width: rect.width, maxHeight: `min(320px, ${window.innerHeight - rect.top - 16}px)` }}
          onMouseDown={e => e.preventDefault()}>
          {filtered.map(c => (
            <button key={c.name} type="button" title={c.name}
              onMouseDown={() => { onSelect(c.name); setOpen(false); setQ('') }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-[0.8571rem] hover:bg-accent/10 cursor-pointer">
              <img src={`/api/brokers/logo?name=${encodeURIComponent(c.name)}`} alt=""
                className="w-5 h-5 rounded border border-border-subtle object-contain shrink-0"
                onError={e => { e.currentTarget.style.visibility = 'hidden' }} />
              <span className="text-text truncate w-[96px] shrink-0">{c.name}</span>
            </button>
          ))}
          {filtered.length === 0 && <div className="px-2.5 py-2 text-[0.7857rem] text-text-muted">没有匹配「{q}」的券商</div>}
          <button type="button" onMouseDown={() => { onSelect('__custom__'); setOpen(false); setQ('') }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-[0.8571rem] text-text-dim
                       hover:text-accent hover:bg-accent/10 border-t border-border-subtle cursor-pointer">
            <span className="w-5 text-center opacity-60">+</span> 自定义券商…
          </button>
        </div>
      )}
      {open && <div className="fixed inset-0 z-10" onMouseDown={() => { setOpen(false); setQ('') }} />}
    </div>
  )
}
