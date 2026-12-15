"""统一交易费用引擎: 公式模板 + 默认参数 + 按券商档案费率计算。

2026-12 定稿口径:
- 唯一费率来源 = 用户自己的 broker_accounts.fee_rate 费率档; 旧覆盖配置、
  前端本地公式、symbol_dict 的 open/close_fee_rate 均不再作为手续费来源。
- fee = 券商佣金 + 平台使用费 + 交易所/清算系统使用费; tax = 印花税/规费/预扣税。
  两者分开返回, 由调用方分别写入 position_actions.fee / position_actions.tax。
- % 档按百分数存: 0.025 表示 0.025%, 计算时统一 /100。
- 历史流水不重算; 只有新流水与预览走本引擎。
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

# 资产类型(由账户费率档或小类映射得到)
A_STOCK = "A_STOCK"
BJ_STOCK = "BJ_STOCK"
CN_FUND = "CN_FUND"
CN_OPTION = "CN_OPTION"
HK_STOCK = "HK_STOCK"
HK_ETF = "HK_ETF"
HK_OPTION = "HK_OPTION"
US_STOCK = "US_STOCK"
US_ETF = "US_ETF"
US_OPTION = "US_OPTION"
FUTURE = "FUTURE"

# 公式模板: 集中列出所有市场的口径, 实际实现在 _quote_* 函数。
FORMULA_TEMPLATES = {
    A_STOCK:  "fee=max(额×率,最低); tax=卖出额×0.05%",
    BJ_STOCK: "fee=max(额×北交所率,最低); tax=卖出额×0.05%",
    CN_FUND:  "fee=max(额×率,最低); tax=0",
    CN_OPTION: "fee=权利金×张数(按张档); tax=0",
    HK_STOCK: "fee=佣金+平台费; tax=印花税+结算费+交易费+证监会征费+会财局征费",
    HK_ETF:   "fee=佣金+平台费; tax=结算费+交易费+证监会征费+会财局征费(无印花税)",
    HK_OPTION: "fee=佣金+平台费; tax=1 HKD/张",
    US_STOCK: "fee=佣金+平台费; tax=交收费+SEC+TAF+CAT",
    US_ETF:   "fee=佣金+平台费; tax=交收费+SEC+TAF+CAT",
    US_OPTION: "fee=佣金+平台费; tax=SEC+TAF+ORF+OCC清算+期权交收+CAT",
    FUTURE:   "fee=名义额×品种/券商档费率; tax=0",
}

# 默认参数(仅用于没有券商费率档时兜底, 不是配置源)
DEFAULT_PARAMS = {
    "a_commission_pct": 0.025, "a_commission_min": 5.0,
    "stamp_sell_rate": 0.0005,
    "hk_stamp_rate": 0.001, "hk_settlement_rate": 0.000042,
    "hk_settlement_min": 2.0, "hk_settlement_max": 100.0,
    "hk_trading_fee_rate": 0.0000565, "hk_trading_fee_min": 0.01,
    "hk_sfc_rate": 0.000027, "hk_sfc_min": 0.01,
    "hk_afrc_rate": 0.0000015, "hk_option_system_fee": 1.0,
    "us_settlement_per_share": 0.003, "us_settlement_cap_pct": 0.07,
    "us_sec_rate": 0.0000206, "us_sec_min": 0.01,
    "us_taf_rate": 0.000195, "us_taf_min": 0.01, "us_taf_cap": 9.79,
    "us_cat_per_share": 0.000003, "us_cat_min": 0.01,
    "us_option_sec_rate": 0.0000206, "us_option_sec_min": 0.01,
    "us_option_taf_per_contract": 0.00329, "us_option_taf_min": 0.01,
    "us_option_orf": 0.02295, "us_option_occ": 0.025,
    "us_option_settlement": 0.18, "us_option_cat_per_contract": 0.0003,
    "us_option_cat_min": 0.01,
}

# 按成交日分段: (起始日, 费率, 封顶或 None)
US_SEC_RATE = [("2024-05-22", 0.0000278, None), ("2025-05-14", 0.0, None),
               ("2026-04-04", 0.0000206, None)]
US_TAF_RATE = [("2024-01-01", 0.000166, 8.30), ("2026-01-01", 0.000195, 9.79),
               ("2026-10-01", 0.0, 0.0), ("2027-01-01", 0.000195, 9.79)]

US_DIVIDEND_TAX_RATE = 0.10


@dataclass
class FeeQuote:
    """一笔委托的手续费/税费拆分(原币)。"""
    fee: float = 0.0
    tax: float = 0.0
    fee_parts: dict = field(default_factory=dict)
    tax_parts: dict = field(default_factory=dict)

    @property
    def total(self) -> float:
        return round(self.fee + self.tax, 6)

    def as_dict(self) -> dict:
        return {"fee": round(self.fee, 6), "tax": round(self.tax, 6),
                "fee_parts": self.fee_parts, "tax_parts": self.tax_parts}


def _f(value, default=0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return float(default)


def _on(table: list, day: str):
    row = table[0]
    for r in table:
        if str(day or "") >= r[0]:
            row = r
    return row


def _commission(amount: float, shares: float, contracts: float,
                rate, min_fee, unit: str) -> float:
    """券商佣金: % 档按百分数, 股/张档按数量, 笔档按每单固定额。"""
    r, m = _f(rate), _f(min_fee)
    u = str(unit or "%")
    if u == "%":
        return max(amount * r / 100.0, m)
    if u == "股":
        return max(shares * r, m)
    if u == "张":
        return max(contracts * r, m)
    return max(r, m)


def _platform(amount: float, shares: float, contracts: float, tier: dict) -> float:
    rate = _f(tier.get("platform_fee"))
    unit = str(tier.get("platform_unit") or "笔")
    minimum = _f(tier.get("platform_min"))
    if unit == "%":
        v = amount * rate / 100.0
    elif unit == "股":
        v = shares * rate
    elif unit == "张":
        v = contracts * rate
    else:
        v = rate
    return max(v, minimum)


def _default_tier() -> dict:
    return {"commission": DEFAULT_PARAMS["a_commission_pct"],
            "commission_min": DEFAULT_PARAMS["a_commission_min"],
            "commission_unit": "%"}


def _add(q: FeeQuote, fee_key: str | None = None, fee_value: float = 0.0,
         tax_key: str | None = None, tax_value: float = 0.0) -> None:
    if fee_key:
        q.fee_parts[fee_key] = round(fee_value, 6)
        q.fee += fee_value
    if tax_key:
        q.tax_parts[tax_key] = round(tax_value, 6)
        q.tax += tax_value


def _quote_cn(q: FeeQuote, asset_type: str, side: str, amount: float,
              contracts: float, tier: dict, exchange: str | None) -> None:
    if asset_type == CN_OPTION:
        fee = _commission(amount, 0, contracts, tier.get("option_commission"), 0,
                          str(tier.get("option_unit") or "张"))
        _add(q, fee_key="option_commission", fee_value=fee)
        return
    rate = tier.get("commission")
    if asset_type == BJ_STOCK and tier.get("bj_commission") is not None:
        rate = tier.get("bj_commission")
    fee = _commission(amount, 0, 0, rate, tier.get("commission_min"),
                      str(tier.get("commission_unit") or "%"))
    _add(q, fee_key="commission", fee_value=fee)
    if asset_type in (A_STOCK, BJ_STOCK) and side == "sell":
        _add(q, tax_key="stamp", tax_value=amount * DEFAULT_PARAMS["stamp_sell_rate"])


def _quote_hk(q: FeeQuote, asset_type: str, amount: float, contracts: float,
              tier: dict) -> None:
    fee = _commission(amount, 0, 0, tier.get("commission"), tier.get("commission_min"),
                      str(tier.get("commission_unit") or "%"))
    _add(q, fee_key="commission", fee_value=fee)
    _add(q, fee_key="platform", fee_value=_platform(amount, 0, contracts, tier))
    if asset_type == HK_OPTION:
        _add(q, tax_key="system_fee", tax_value=contracts * DEFAULT_PARAMS["hk_option_system_fee"])
        return
    p = DEFAULT_PARAMS
    if asset_type == HK_STOCK:
        _add(q, tax_key="stamp", tax_value=math.ceil(amount * p["hk_stamp_rate"]))
    _add(q, tax_key="settlement", tax_value=min(
        max(amount * p["hk_settlement_rate"], p["hk_settlement_min"]), p["hk_settlement_max"]))
    _add(q, tax_key="trading_fee", tax_value=max(amount * p["hk_trading_fee_rate"], p["hk_trading_fee_min"]))
    _add(q, tax_key="sfc_levy", tax_value=max(amount * p["hk_sfc_rate"], p["hk_sfc_min"]))
    _add(q, tax_key="afrc_levy", tax_value=amount * p["hk_afrc_rate"])


def _quote_us_stock(q: FeeQuote, side: str, amount: float, shares: float,
                    day: str, tier: dict) -> None:
    fee = _commission(amount, shares, 0, tier.get("commission"), tier.get("commission_min"),
                      str(tier.get("commission_unit") or "股"))
    _add(q, fee_key="commission", fee_value=fee)
    _add(q, fee_key="platform", fee_value=_platform(amount, shares, 0, tier))
    p = DEFAULT_PARAMS
    _add(q, tax_key="settlement", tax_value=min(shares * p["us_settlement_per_share"],
                                                amount * p["us_settlement_cap_pct"]))
    _, sec_rate, _ = _on(US_SEC_RATE, day)
    _, taf_rate, taf_cap = _on(US_TAF_RATE, day)
    if side == "sell":
        _add(q, tax_key="sec", tax_value=max(amount * sec_rate, p["us_sec_min"]))
        _add(q, tax_key="taf", tax_value=min(max(shares * taf_rate, p["us_taf_min"]), taf_cap))
    _add(q, tax_key="cat", tax_value=max(shares * p["us_cat_per_share"], p["us_cat_min"]))


def _quote_us_option(q: FeeQuote, side: str, amount: float, contracts: float,
                     day: str, tier: dict) -> None:
    fee = _commission(amount, 0, contracts, tier.get("commission"), tier.get("commission_min"),
                      str(tier.get("commission_unit") or "%"))
    _add(q, fee_key="commission", fee_value=fee)
    _add(q, fee_key="platform", fee_value=_platform(amount, 0, contracts, tier))
    p = DEFAULT_PARAMS
    if side == "sell":
        _add(q, tax_key="sec", tax_value=max(amount * p["us_option_sec_rate"], p["us_option_sec_min"]))
        _add(q, tax_key="taf", tax_value=max(contracts * p["us_option_taf_per_contract"],
                                            p["us_option_taf_min"]))
    _add(q, tax_key="orf", tax_value=contracts * p["us_option_orf"])
    _add(q, tax_key="occ_clearing", tax_value=contracts * p["us_option_occ"])
    _add(q, tax_key="option_settlement", tax_value=contracts * p["us_option_settlement"])
    _add(q, tax_key="cat", tax_value=max(contracts * p["us_option_cat_per_contract"],
                                        p["us_option_cat_min"]))


def _quote_future(q: FeeQuote, amount: float, shares: float, tier: dict) -> None:
    rate = _f(tier.get("futures_commission"))
    unit = str(tier.get("futures_unit") or "笔")
    # 期货手续费按名义金额比例或每手固定额(库里历史 unit='笔' 即每手)收, tax=0。
    fee = amount * rate / 100.0 if unit == "%" else rate * shares
    _add(q, fee_key="futures_commission", fee_value=fee)


def quote_trade(asset_type: str, side: str, amount: float, shares: float = 0,
                contracts: float = 0, day: str = "", tier: dict | None = None,
                exchange: str | None = None) -> FeeQuote:
    """按资产类型与券商费率档计算一笔交易的 fee/tax。

    side: buy/sell(真实资金方向)。amount 为原币成交额; shares 为股数; contracts 为张/手数。
    """
    q = FeeQuote()
    t = tier or _default_tier()
    amount, shares, contracts = _f(amount), _f(shares), _f(contracts)
    side = "sell" if str(side).lower() in ("sell", "close", "r", "卖出") else "buy"
    day = str(day or "")[:10]
    if asset_type in (A_STOCK, BJ_STOCK, CN_FUND, CN_OPTION):
        _quote_cn(q, asset_type, side, amount, contracts, t, exchange)
    elif asset_type in (HK_STOCK, HK_ETF, HK_OPTION):
        _quote_hk(q, asset_type, amount, contracts, t)
    elif asset_type in (US_STOCK, US_ETF):
        _quote_us_stock(q, side, amount, shares, day, t)
    elif asset_type == US_OPTION:
        _quote_us_option(q, side, amount, contracts, day, t)
    elif asset_type == FUTURE:
        _quote_future(q, amount, shares, t)
    q.fee = round(q.fee, 6)
    q.tax = round(q.tax, 6)
    return q


def dividend_tax_rate(market: str, broker: str | None = None) -> float:
    """分红预扣税默认税率(原币): 美股 10%, 港股 0。实际以 action.tax 手填为准。"""
    return US_DIVIDEND_TAX_RATE if str(market or "").upper() == "US" else 0.0
