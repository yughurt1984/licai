import { describe, expect, it } from 'vitest'

import { brokersOfType } from '../helpers'

// 资金账户固件。真实结构来自 /api/brokers: 一行 = 一个账户, fee_rate 只是旧 fees 的改名,
// 内容仍是费率档数组, 一档用 applies_to 覆盖多个资产小类。
const BROKERS = [
  { name: '招商证券', broker_name: '招商证券',
    fee_rate: [
      { key: 'cn_stock', applies_to: ['a_comm_stock'],
        commission: 0.025, commission_unit: '%', commission_min: 5 },
      { key: 'cn_fund', applies_to: ['cn_etf_fund', 'cn_lof_fund', 'cn_reits_fund'],
        commission: 0.01, commission_unit: '%', commission_min: 0.1 },
    ] },
  { name: '银河证券', broker_name: '银河证券',
    fee_rate: [
      { key: 'cn_stock', applies_to: ['a_comm_stock'],
        commission: 0.025, commission_unit: '%', commission_min: 5 },
      { key: 'cn_fund', applies_to: ['cn_etf_fund', 'cn_lof_fund', 'cn_reits_fund'],
        commission: 0.02, commission_unit: '%', commission_min: 5 },
    ] },
]

// 券商设置表单: 按分类出基础档 + 资产小类全量, 字段名/币种按档位切换
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FeeTypeSelect, FeeItemEditor } from '../components/account/BrokerSection'

const CLASSES = [
  { sub_assets_type: 'a_comm_stock', sub_assets_type_name: 'A股', assets_class: 'stock',
    assets_class_name: '股票', currency: 'CNY', valuation_type: 'quote' },
  { sub_assets_type: 'cn_etf_fund', sub_assets_type_name: '中国ETF', assets_class: 'fund',
    assets_class_name: '基金', currency: 'CNY', valuation_type: 'quote' },
  { sub_assets_type: 'cn_tran_bond', sub_assets_type_name: '可转债', assets_class: 'fix-income',
    assets_class_name: '固定收益', currency: 'CNY', valuation_type: 'quote' },
  { sub_assets_type: 'hk_comm_stock', sub_assets_type_name: '港股', assets_class: 'stock',
    assets_class_name: '股票', currency: 'HKD', valuation_type: 'quote' },
  { sub_assets_type: 'cn_options', sub_assets_type_name: '国内期权', assets_class: 'derivatives',
    assets_class_name: '衍生品', main_assets_type: 'options', currency: 'CNY', valuation_type: 'quote' },
  { sub_assets_type: 'hk_options', sub_assets_type_name: '香港期权', assets_class: 'derivatives',
    assets_class_name: '衍生品', main_assets_type: 'options', currency: 'HKD', valuation_type: 'quote' },
  { sub_assets_type: 'cn_wealth', sub_assets_type_name: '中国理财', assets_class: 'fix-income',
    assets_class_name: '固定收益', currency: 'CNY', valuation_type: 'nav' },
]
const selectOf = (category) => renderToStaticMarkup(createElement(FeeTypeSelect,
  { value: '', onChange: () => {}, classes: CLASSES, category, className: '' }))
const editorOf = (key, category) => renderToStaticMarkup(createElement(FeeItemEditor,
  { fee: { key }, classes: CLASSES, category, onChange: () => {}, onRemove: () => {}, inp: 'inp' }))

describe('费率档下拉 — 按券商分类', () => {
  it('cn_broker 显示国内券商基础档, 不显示期货/全球档, 且含全部资产小类', () => {
    const html = selectOf('cn_broker')
    expect(html).toContain('国内券商基础费率')
    expect(html).toContain('>A股</option>')
    expect(html).toContain('>沪港通</option>')
    expect(html).not.toContain('国内期货基础费率')
    expect(html).not.toContain('全球基础费率')
    expect(html).toContain('按资产分类 · 股票')
    expect(html).not.toContain('中国理财')
    expect(html).not.toMatch(/CNY|HKD|USD|USDT/)
  })
  it('cn_future / global_broker 各显示对应基础档', () => {
    const fut = selectOf('cn_future')
    expect(fut).toContain('国内期货基础费率')
    expect(fut).toContain('>中国期货期权</option>')
    expect(fut).not.toContain('国内券商基础费率')
    const global = selectOf('global_broker')
    expect(global).toContain('全球基础费率')
    expect(global).toContain('>港股期权</option>')
    expect(global).toContain('>美股期权</option>')
    expect(global).not.toContain('国内券商基础费率')
    expect(global).not.toContain('国内期货基础费率')
  })
})

describe('费率编辑字段', () => {
  it('A股: 沪深佣金/北交所佣金各带单位, 最低佣金', () => {
    const html = editorOf('cn_stock', 'cn_broker')
    expect(html).toContain('沪深佣金')
    expect(html).toContain('北交所佣金')
    expect(html).toContain('最低佣金')
    expect(html).toContain('单位')
  })
  it('中国期货: 标准费率加成, 单位含元', () => {
    const html = editorOf('cn_futures', 'cn_future')
    expect(html).toContain('标准费率加成')
    expect(html).toContain('value="元"')
    expect(html).not.toContain('期货手续费')
  })
  it('全球券商: 平台使用费', () => {
    expect(editorOf('hk_comm_stock', 'global_broker')).toContain('平台使用费')
  })
  it('ETF期权/期货期权徽标都有币种', () => {
    expect(editorOf('cn_etf_option', 'cn_broker')).toContain('CNY')
    expect(editorOf('cn_future_option', 'cn_future')).toContain('CNY')
  })
})

describe('brokersOfType — 账户覆盖范围只看费率档', () => {
  it('同一账户覆盖 A股/基金, 不再靠账户钉住的小类筛选', () => {
    const accounts = BROKERS.slice(0, 1)
    expect(brokersOfType(accounts, 'A').map(b => b.name)).toEqual(['招商证券'])
    expect(brokersOfType(accounts, 'FUND').map(b => b.name)).toEqual(['招商证券'])
    expect(brokersOfType(accounts, 'OPT')).toEqual([])
  })
})

describe('__margin__ 保留档 — 融资利率不参与交易费率', () => {
  const marginAccounts = [{
    name: '招商证券 · 两融', broker_name: '招商证券', account_kind: 'margin',
    fee_rate: [
      { key: 'cn_stock', applies_to: ['a_comm_stock'],
        commission: 0.03, commission_unit: '%', commission_min: 5 },
      { key: '__margin__', applies_to: [], margin_rate: 0.05 },
    ],
  }]

  it('融资档不会让账户被误判为可交易期权', () => {
    expect(brokersOfType(marginAccounts, 'A').map(b => b.name)).toEqual(['招商证券 · 两融'])
    expect(brokersOfType(marginAccounts, 'OPT')).toEqual([])
  })
})
