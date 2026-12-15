"""Compute current position state from chronological buy/sell actions.

加权平均成本法(2026-11 定稿, 替代 FIFO+综合成本摊薄):
- OPEN → 加权进成本: 累计买入(含买入费)金额 ÷ 累计买入股数
- CLOSE / EXERCISE → 立即结算已实现 = (卖价−当时均价)×股数−卖出费, 生成事件;
  **成本价不动**(总成本与份额同减, 均价不变)
- STOCK_DIVIDEND → 送股(价 0): 份额增加、金额不变, 均价被动摊低
- STOCK_SPLIT / REVERSE_SPLIT → 拆股/合股(港美股): 比例记在 price(新股数/旧股数, >1 拆股、<1 合股),
  shares 记 0; 份额×比例、总成本不动 → 均价自动 ÷比例
- DIVIDEND → 现金分红, 全额进已实现(不动成本, 用户定稿口径)
- 份额归零 → 成本基准清零, 重新建仓从新买价起算

action_type 统一取值: OPEN/CLOSE/C-DIVIDEND/S-DIVIDEND/STOCK-SPLIT/REVERSE-SPLIT/EXERCISE。

港美股账本是原币, 另并行一套人民币口径: 每笔按自己的 fx_rate(成交日汇率, 没有就用当前汇率)折算,
已实现的汇兑损益单列(*_cny / realized_fx_pnl 字段)。A 股汇率恒为 1。

Derived quantities:
- shares        : current total shares
- cost_price    : 加权平均成本价(含买入费, 原币每单位; 卖出不改它)
- realized_pnl  : Σ 全部平仓事件 + 分红(原币口径; *_cny 为人民币)
- realized_events : 每笔平仓的事件明细(全部历史)
- weighted_days : capital-weighted holding days (for TVM calculations)
- lots          : 剩余买入批次 with (shares, price, trade_date)
"""
from __future__ import annotations
from datetime import date, datetime
from typing import Iterable

from services.market_data import is_a_share

ACQUIRE = {"OPEN",                          # 开仓(买入/加仓已统一为 OPEN)
           "S-DIVIDEND",                    # 送股(价 0 只加 shares, 均价被动摊低)
           "BUY", "ADD", "BONUS",           # ← 旧值兜底(库已迁移, 仅测试/旧快照仍可能出现)
           "STOCK_DIVIDEND"}                # ← 旧值兜底
RELEASE = {"CLOSE", "EXERCISE",            # 平仓 / 行权(期权按行权价了结期权腿)
           "SELL", "REDUCE"}               # ← 旧值兜底
INCOME  = {"C-DIVIDEND",                   # 现金股息 → realized_pnl (不动 lot, 不动 cost_price)
           "DIVIDEND", "INCOME"}           # ← 旧值兜底
SPLIT_TYPES = {"STOCK-SPLIT", "REVERSE-SPLIT",
               "STOCK_SPLIT", "REVERSE_SPLIT", "SPLIT"}   # 拆股/合股: 比例见 split_ratio; 旧值兜底
SPLIT   = "SPLIT"                          # 兼容旧引用: 判断请用 SPLIT_TYPES

from services import market_fees


def _legacy_tier(rate, min_fee, unit: str) -> dict:
    """旧签名(rate/min/unit)→ 费率档 dict; 仅给兼容调用方用。"""
    return {"commission": rate, "commission_min": min_fee,
            "commission_unit": unit or "%",
            "option_commission": rate, "option_unit": unit or "张",
            "futures_commission": rate, "futures_unit": unit or "笔"}


def _asset_type_of(code: str, unit: str = "%", is_option: bool = False,
                   market: str | None = None, is_etf: bool = False) -> str:
    if is_option:
        return (market_fees.HK_OPTION if market == "HK" else
                market_fees.US_OPTION if market == "US" else market_fees.CN_OPTION)
    if market == "HK":
        return market_fees.HK_ETF if is_etf else market_fees.HK_STOCK
    if market == "US":
        return market_fees.US_ETF if is_etf else market_fees.US_STOCK
    if str(unit) == "张":
        return market_fees.CN_OPTION
    return market_fees.CN_FUND if is_etf else market_fees.A_STOCK


def estimate_trade_quote(action_type: str, price: float, shares: float, stock_code: str = "",
                         commission_rate: float | None = None,
                         commission_min: float | None = None,
                         trade_date: str | None = None, broker: str | None = None,
                         fee_overrides: str | None = None,
                         commission_unit: str = "%",
                         apply_statutory: bool | None = None,
                         tier: dict | None = None, is_etf: bool = False,
                         exchange: str | None = None) -> market_fees.FeeQuote:
    """统一费用引擎的兼容入口: 返回 fee/tax 拆分的 FeeQuote(原币)。"""
    del fee_overrides, apply_statutory, broker  # 旧覆盖配置与开关已废弃
    if action_type not in ACQUIRE and action_type not in RELEASE:
        return market_fees.FeeQuote()
    mkt = _foreign_market(stock_code)
    if not mkt and stock_code and not is_a_share(stock_code) and str(commission_unit) != "张":
        return market_fees.FeeQuote()
    amount = float(price or 0) * float(shares or 0)
    if amount <= 0 and str(commission_unit) != "张":
        return market_fees.FeeQuote()
    asset_type = _asset_type_of(
        stock_code, commission_unit,
        is_option=(str(commission_unit) == "张"
                   or (tier or {}).get("option_commission") is not None),
        market=mkt, is_etf=is_etf)
    if asset_type == market_fees.A_STOCK and exchange and (
            "BJ" in str(exchange).upper() or "XBEI" in str(exchange).upper()):
        asset_type = market_fees.BJ_STOCK
    side = "sell" if action_type in RELEASE else "buy"
    return market_fees.quote_trade(
        asset_type, side, amount, shares=shares,
        contracts=shares if str(commission_unit) == "张" else 0,
        day=str(trade_date or "")[:10] or date.today().isoformat(),
        tier=tier or _legacy_tier(commission_rate, commission_min, commission_unit),
        exchange=exchange)


def estimate_trade_fee(*args, **kwargs) -> float:
    """兼容旧调用方: 返回 fee+tax 合计。新代码请用 estimate_trade_quote 拆分入账。"""
    return estimate_trade_quote(*args, **kwargs).total


def _foreign_market(code: str) -> str | None:
    """港/美股判定(标准码「代码.市场」: 00700.HK / SNDK.US; 兼容旧前缀形态)。"""
    c = (code or "").upper()
    if c.endswith(".HK") or c.startswith("HK."):
        return "HK"
    if c.endswith(".US") or c.startswith("US."):
        return "US"
    return None


def _order_key(a: dict) -> tuple:
    """粗分组键: 代码 + 日期 + 真实交易方向(资金口径)。**同一张委托的判定不在这儿** —— 组内还要按
    trade_fills.one_order_clusters(同一分钟 + 首尾 ≤4 跳板)再聚一次。

    为什么不能只按 代码+日期+方向+成交时刻(这是旧写法): 那样完全不看价格, 于是
    9-01 长江电力 148.62 与 148.95 同在 09:32 被算成一张委托, 只收了一次 5 元最低佣金 ——
    可它们差 33 个跳板, 一张委托的分笔成交吃不掉那么多档(用户确认是两次下单)。
    另外没记成交时刻的老流水会整天同方向并成一组, 少算最低佣金, 也是旧写法的已知代价。

    换成"粗分组 + 跳板聚簇"后, 全账本只有 6 组被拆开: 5 组是没记时刻的老行(价差
    15~86 跳板, 显然是多张单)、1 组是长电。零误拆, 总费用 1745.42 → 1795.42 元
    (差额全是 5 元最低佣金该收几次)。

    仍然修不了的方向: 真的分几次下单、而价格恰好落在同一分钟 4 跳板内, 照样会被合掉。
    那一半只有券商交割单里的**合同编号**能判。真实费用可以直接填 action 的 fee 字段覆盖估算。
    """
    return (a.get("stock_code") or "", str(a.get("trade_date") or "")[:10], _trade_side(a))


def _trade_side(a: dict) -> str:
    """真实交易方向(资金口径): 多头 OPEN=买入(A)、CLOSE/EXERCISE=卖出(R);
    空头(卖开买平)相反: OPEN=卖出、CLOSE=买入。其余类型按集合判, 不认识的 '?'(被调用方跳过)。"""
    t = (a.get("action_type") or "").upper()
    if t in ("OPEN", "CLOSE", "EXERCISE"):
        short = str(a.get("direction") or "").upper() == "SHORT"
        if t == "OPEN":
            return "R" if short else "A"
        return "A" if short else "R"
    return "A" if t in ACQUIRE else ("R" if t in RELEASE else "?")


def allocate_trade_fees_ex(actions: list[dict], commission_rate: float | None = None,
                           commission_min: float | None = None, fee_overrides: str | None = None,
                           commission_unit: str = "%", apply_statutory: bool | None = None,
                           tier: dict | None = None, is_etf: bool = False,
                           exchange: str | None = None) -> tuple[list[float], list[float]]:
    """按「委托单」整体算 fee/tax, 再按成交额/数量分摊。返回 (fees, taxes)。

    最低佣金/平台最低费/封顶都只能按一张委托收一次; 分笔成交按权重分摊回每条流水。
    """
    del fee_overrides, apply_statutory
    from services.trade_fills import one_order_clusters, tick_for_code
    groups: dict[tuple, list[int]] = {}
    for i, a in enumerate(actions):
        groups.setdefault(_order_key(a), []).append(i)

    fees = [0.0] * len(actions)
    taxes = [0.0] * len(actions)
    for key, coarse in groups.items():
        code = key[0]
        mkt = _foreign_market(code)
        if code and not mkt and not is_a_share(code) and str(commission_unit) != "张":
            continue
        if key[2] not in ("A", "R"):
            continue
        rows = [actions[i] for i in coarse]
        clusters = one_order_clusters(rows, price_of=lambda a: a.get("price"),
                                      time_of=lambda a: a.get("trade_time"),
                                      tick=tick_for_code(code, float(rows[0].get("price") or 0) or None))
        for cl in clusters:
            idxs = [coarse[j] for j in cl]
            amts = [float(actions[i].get("price") or 0) * float(actions[i].get("shares") or 0)
                    for i in idxs]
            total = sum(amts)
            shares = sum(float(actions[i].get("shares") or 0) for i in idxs)
            if total <= 0 and shares <= 0:
                continue
            quote = market_fees.quote_trade(
                _asset_type_of(code, commission_unit, market=mkt, is_etf=is_etf),
                "sell" if key[2] == "R" else "buy", total, shares=shares,
                contracts=shares if str(commission_unit) == "张" else 0,
                day=key[1], tier=tier or _legacy_tier(commission_rate, commission_min, commission_unit),
                exchange=exchange)
            weights = ([float(actions[i].get("shares") or 0) for i in idxs]
                       if str(commission_unit) in ("股", "张") else amts)
            total_w = sum(weights) or total
            if total_w <= 0:
                continue
            for i, w in zip(idxs, weights):
                fees[i] += quote.fee * (w / total_w)
                taxes[i] += quote.tax * (w / total_w)
    return fees, taxes


def allocate_trade_fees(actions: list[dict], *args, **kwargs) -> list[float]:
    """兼容旧调用方: 返回 fee+tax 合计列表。新代码请用 allocate_trade_fees_ex 拆分。"""
    fees, taxes = allocate_trade_fees_ex(actions, *args, **kwargs)
    return [round(f + t, 6) for f, t in zip(fees, taxes)]


def _parse_date(s: str | None) -> date:
    if not s:
        return date.today()
    s = str(s)[:10]
    try:
        return datetime.strptime(s, "%Y-%m-%d").date()
    except Exception:
        return date.today()


def split_ratio(a: dict) -> float:
    """SPLIT 行的拆合股比例(新股数/旧股数)。position_actions 记在 price(shares 为 0);
    场外账本(external_asset_actions)沿用 shares 记倍数、price 为空 —— 两种写法都认。"""
    try:
        r = float(a.get("price") or 0) or float(a.get("shares") or 0)
    except (TypeError, ValueError):
        return 0.0
    return r if r > 0 else 0.0


def _action_fx(a: dict, fx_now) -> float:
    """这笔流水折人民币的汇率: 有成交日汇率用它, 否则用当前汇率(A 股传进来的 fx_now 是 1)。"""
    try:
        v = float(a.get("fx_rate") or 0)
    except (TypeError, ValueError):
        v = 0.0
    return v if v > 0 else fx_now()


def compute_position_state(
    actions: Iterable[dict],
    today: date | None = None,
    stock_code: str = "",
    commission_rate: float | None = None,
    commission_min: float | None = None,
    fx_now: float | None = None,
    commission_unit: str = "%",
    apply_statutory: bool | None = None,
) -> dict:
    """加权平均成本法: 一次按时间顺序遍历流水, 成本=累计买入(含费)÷累计买入股数。

    每笔卖出/平仓立即结算为已实现事件((卖价−当时均价)×股数−卖出费), 全部事件在
    realized_events 里; 已实现 = Σ全部平仓事件+分红(自用户首次使用起全历史)。
    份额归零 → 成本基准清零重起。卖出不改成本价。

    Each action must have: action_type, price (float), shares (int), trade_date (str).
    Actions with missing trade_date are ordered by created_at fallback (today).

    If stock_code is provided, applies A-share trading fees (佣金/印花税/过户费) to the
    weighted-average cost so it matches what the brokerage app displays.

    fx_now: 港美股当前汇率(没记 fx_rate 的流水按它折人民币); 不传且用得到时现取 code_fx。
    """
    if today is None:
        today = date.today()

    # ── 期货/期权方向语义(负价技巧) ──────────────────────────────
    # 加权平均成本法下同样成立: SHORT 全部价格取负 → 均价为负, 展示时取负还原;
    # realized = (−卖价 − (−均价))×手数 = (均价−卖价)×手数 = 空头真实盈亏, 无需翻转。
    direction = next((str(a.get("direction") or "").upper() for a in actions if a.get("direction")), "")
    if direction in ("LONG", "SHORT"):
        sign = -1.0 if direction == "SHORT" else 1.0
        # 加权平均成本法按 买入/卖出 配对: 多头 OPEN→BUY、CLOSE/EXERCISE→SELL;
        # 空头走负价技巧, 映射相同(价格已取负, 配对数学不变)。
        remap = {"OPEN": "BUY", "CLOSE": "SELL", "EXERCISE": "SELL"}
        actions = [dict(a,
                        price=(float(a.get("price") or 0) * sign),
                        action_type=remap.get(a.get("action_type"), a.get("action_type")))
                   for a in actions]

    def sort_key(a):
        return _parse_date(a.get("trade_date") or a.get("created_at"))

    sorted_actions = sorted(actions, key=sort_key)

    foreign = _foreign_market(stock_code or next((a.get("stock_code") for a in sorted_actions
                                                  if a.get("stock_code")), "")) is not None
    _fx_cur: list = [1.0 if not foreign else fx_now]

    def _now_fx() -> float:
        if _fx_cur[0] is None:                    # 懒取: 每笔都记了 fx_rate 就不用打网络
            from services.market_data import code_fx
            _fx_cur[0] = code_fx(stock_code or next(a.get("stock_code") for a in sorted_actions
                                                    if a.get("stock_code")))
        return _fx_cur[0]

    def _fx_of(a) -> float:
        return _action_fx(a, _now_fx) if foreign else 1.0

    # 估算费用先按「委托单」整体算一遍再分摊回每笔 —— 逐笔各取一次 5 元最低佣金
    # 会把同一张委托的分笔成交重复收费(实测这份流水多收 101.22 元)。
    _alloc_fees, _alloc_taxes = allocate_trade_fees_ex(
        [dict(a, stock_code=a.get("stock_code") or stock_code) for a in sorted_actions],
        commission_rate, commission_min,
        commission_unit=commission_unit, apply_statutory=apply_statutory) if stock_code else ([], [])

    def _fee_of(a, t, price, shares, idx=None):
        # action.fee 非 NULL = 用户手填覆盖; 否则用调用方按每笔 broker 预算的 _auto_fee;
        # 都没有再用分摊后的估算。费用一律 CNY。
        if not stock_code:
            return 0.0
        override = a.get("fee")
        if override is not None:
            return float(override)
        if a.get("_auto_fee") is not None:
            return float(a["_auto_fee"])
        return _alloc_fees[idx] if (idx is not None and idx < len(_alloc_fees)) else 0.0

    def _tax_of(a, idx=None):
        if not stock_code:
            return 0.0
        override = a.get("tax")
        if override is not None:
            return float(override)
        if a.get("_auto_tax") is not None:
            return float(a["_auto_tax"])
        return _alloc_taxes[idx] if (idx is not None and idx < len(_alloc_taxes)) else 0.0

    # ── 加权平均成本法(2026-11 定稿, 替代 FIFO+综合成本摊薄) ──────────────
    #   · 成本价 = 累计买入(含买入费)金额 ÷ 累计买入股数 —— 只由买入决定, 卖出不改
    #   · 卖出/平仓: 已实现 = (卖价 − 当时均价)×股数×乘数 − (卖出费 + 税), 立即结算并生成事件
    #   · 加仓按加权更新; S-DIVIDEND(送股, 价 0)摊低均价; 拆合股 份额×r → 均价自动 ÷r
    #   · 份额归零 → 成本基准清零(重新建仓从新买价起算, 无"持仓段"概念)
    #   · 分红(C-DIVIDEND): 全额进已实现, 不碰成本(与成本法无关的独立收益流)
    #   · 汇率: 账本按原币记, 每笔的 CNY 口径 = 原币 × 该笔汇率; 已实现的汇兑部分单列
    #     (basis 的隐含平均汇率 = basis_c/basis_n, 卖出汇率偏离它即是汇兑损益)
    basis_n = basis_c = 0.0        # 累计买入金额(原币 / CNY), 含买入费与税
    basis_sh = 0.0                 # 累计买入股数(剩余持仓口径)
    buy_lots = []                  # 剩余买入批次 {shares, price, fx, date}: 天数加权与展示用
    all_events: list[dict] = []    # 每笔卖出/平仓的已实现事件(全部历史, 落 realized_events 用)
    income_realized = income_realized_c = 0.0   # 现金分红累计(税后, 原币/CNY)
    dividend_tax = 0.0             # 港美股分红预扣税累计(原币)
    fx_realized = 0.0              # 已实现里的汇兑部分(CNY)
    total_fees = 0.0               # 全周期手续费+税(CNY, 展示用)

    for _i, a in enumerate(sorted_actions):
        t = a.get("action_type", "")
        price = float(a.get("price", 0))
        shares = float(a.get("shares") or 0)
        ad = _parse_date(a.get("trade_date") or a.get("created_at"))

        if t in ACQUIRE and shares > 0:
            fx = _fx_of(a)
            f = _fee_of(a, t, price, shares, _i)
            taxv = _tax_of(a, _i)
            # 衍生品乘数口径: basis_n 是"每价格单位"账(平仓时 ×mult), 绝对费/税入基要 ÷mult,
            # 否则费/税被乘数放大(实测 70 → 350); basis_c 是绝对 CNY, 费/税按绝对值入基
            mult = float(a.get("contract_multiplier") or 0) or 1.0
            basis_n += price * shares + ((f + taxv) / mult / fx)
            basis_c += price * shares * fx + f + taxv
            basis_sh += shares
            buy_lots.append({"shares": shares, "price": price, "fx": fx, "date": ad})
            total_fees += f + taxv
        elif t in RELEASE and shares > 0:
            fx = _fx_of(a)
            if basis_sh <= 1e-9:
                continue                    # 无持仓的卖出(漏录买入): 不硬算, 不生成事件
            avg_n = basis_n / basis_sh
            avg_c = basis_c / basis_sh
            matched = min(shares, basis_sh)   # 超卖钳位(漏录买入的防御), 事件按实际配平的股数
            f = _fee_of(a, t, price, shares, _i)
            taxv = _tax_of(a, _i)
            # 衍生品乘数: 账本按"每单位"记, 价差部分 ×乘数(流水每笔带历史乘数);
            # 费用/税是整单绝对值, 不乘乘数
            mult = float(a.get("contract_multiplier") or 0) or 1.0
            pnl_n = ((price - avg_n) * matched) * mult - ((f + taxv) / fx)
            pnl_c = ((price * fx - avg_c) * matched) * mult - (f + taxv)
            fx_realized += avg_n * matched * (fx - (avg_c / avg_n if avg_n else 1.0)) * mult
            basis_n -= avg_n * matched
            basis_c -= avg_c * matched
            basis_sh -= matched
            scale = basis_sh / (basis_sh + matched) if (basis_sh + matched) > 1e-9 else 0.0
            for lot in buy_lots:            # 天数加权批次按比例缩减(非配对, 只做权重)
                lot["shares"] *= scale
            buy_lots = [l for l in buy_lots if l["shares"] > 1e-9]
            total_fees += f
            all_events.append({
                "action_id": a.get("id"),
                "side": t,
                "direction": direction or None,
                "close_shares": matched,
                # 空头走负价技巧(price 已取负) → 还原真实成交价; 事件表存正数
                "close_price": (-price if direction == "SHORT" else price),
                "avg_cost": abs(avg_n),
                "realized_pnl": round(pnl_c, 2),
                "realized_pnl_native": round(pnl_n, 2),
                "fee": round(f, 2),
                "fx_rate": fx,
                "contract_multiplier": float(a.get("contract_multiplier") or 0) or None,
                "trade_date": ad.isoformat(),
            })
            if basis_sh <= 1e-9:            # 清仓: 成本基准清零(浮点尾数一并归零)
                basis_n = basis_c = 0.0
                basis_sh = 0.0
                buy_lots = []
        elif t in SPLIT_TYPES:
            r = split_ratio(a)
            if r > 0 and basis_sh > 1e-9:
                # 拆股/合股: 股数×r, 总成本一分不动 → 均价自动 ÷r。合股零碎股券商折现金
                # (cash in lieu): 零头从最后一批买入扣掉, 它的成本并进剩余买入。
                basis_sh *= r
                for lot in buy_lots:
                    lot["shares"] *= r
                    lot["price"] /= r
                total = sum(l["shares"] for l in buy_lots)
                whole = total if _foreign_market(a.get("stock_code") or stock_code) == "US" else int(total + 1e-6)
                frac, moved = total - whole, 0.0
                for lot in reversed(buy_lots):
                    if frac <= 1e-9:
                        break
                    take = min(frac, lot["shares"])
                    lot["shares"] -= take
                    moved += take * lot["price"]
                    frac -= take
                buy_lots = [l for l in buy_lots if l["shares"] > 1e-9]
                if buy_lots and moved:
                    buy_lots[-1]["price"] += moved / buy_lots[-1]["shares"]
                basis_sh = whole
                if basis_sh <= 1e-9:
                    basis_n = basis_c = 0.0
                    basis_sh = 0.0
                    buy_lots = []
        elif t in INCOME:
            # 现金分红: 显式 amount, 或 price(每股股息) × shares(持股数) —— 都是税前。
            # 全额进已实现, 不碰成本(用户定稿口径; 与成本法无关的独立收益流)。
            amt = float(a.get("amount") or 0)
            if amt <= 0:
                amt = float(a.get("price") or 0) * float(a.get("shares") or 0)
            # 预扣税: 优先读 tax 列(手填/自动同步), 旧口径的 fee 列兜底(历史行把税记在 fee);
            # 都没有按收费方案的默认税率估(美股 W-8BEN 10%, 港股 0)
            tax = 0.0
            mkt = _foreign_market(a.get("stock_code") or stock_code)
            if mkt:
                if a.get("tax") is not None:
                    tax = float(a["tax"])
                elif a.get("fee") is not None:
                    tax = float(a["fee"])
                else:
                    from services.market_fees import dividend_tax_rate
                    tax = amt * dividend_tax_rate(mkt, a.get("broker"))
            dividend_tax += tax
            income_realized += amt - tax
            income_realized_c += (amt - tax) * _fx_of(a)

    # ── 汇总: 已实现 = Σ 全部平仓事件 + 分红(全历史) ──────────────
    # 全部口径从用户首次使用起回溯全部历史(用户定稿 2026-11-27, 取代之前的切换日不回溯):
    # 每笔卖出的"当时均价"由其之前的买入序列唯一决定, 全量重放无歧义。
    realized_pnl = round(sum(e["realized_pnl_native"] for e in all_events) + income_realized, 2)
    realized_pnl_cny = round(sum(e["realized_pnl"] for e in all_events) + income_realized_c, 2)
    # carry 概念已死: 浮动 = 市值 − 成本×份额, 从不含已实现 → 顶栏总盈亏直接相加。
    # 兼容旧消费方: realized_carry = 已实现本身。
    realized_carry = realized_pnl
    realized_carry_cny = realized_pnl_cny

    total_shares = basis_sh
    avg_n = basis_n / total_shares if total_shares > 1e-9 else 0.0
    avg_c = basis_c / total_shares if total_shares > 1e-9 else 0.0

    # Capital-weighted days on remaining buy lots (each lot has a concrete date)
    capital_days_sum = sum(
        l["shares"] * l["price"] * max(0, (today - l["date"]).days)
        for l in buy_lots
    )
    lot_amount = sum(l["shares"] * l["price"] for l in buy_lots)
    weighted_days = capital_days_sum / lot_amount if lot_amount > 0 else 0
    whole = int(round(total_shares))

    return {
        "shares": whole if abs(total_shares - whole) < 1e-6 else round(total_shares, 4),
        # SHORT(负价技巧): 成本价是负的每单位均价 → 取负还原为正的展示值
        "cost_price": round(-avg_n, 4) if direction == "SHORT" else round(avg_n, 4),
        "cost_price_raw": round(-avg_n, 4) if direction == "SHORT" else round(avg_n, 4),
        "fifo_cost_price": round(-avg_n, 4) if direction == "SHORT" else round(avg_n, 4),
        "total_fees": round(total_fees, 2),
        "weighted_days": int(round(weighted_days)),
        "realized_pnl": realized_pnl,                    # 原币口径(全部历史事件 + 分红)
        "realized_carry": realized_carry,                # 兼容键 = realized_pnl(浮动已不含已实现)
        "realized_events": all_events,                   # 全部平仓事件(落 realized_events 表用)
        "income_realized": round(income_realized, 2),   # 累计现金分红 (DIVIDEND, 全额进已实现)
        "dividend_tax": round(dividend_tax, 2),         # 港美股分红预扣税累计(原币; 手填 fee 才有)
        "cost_value_cny": round(abs(avg_c * total_shares), 2) if direction == "SHORT" else round(avg_c * total_shares, 2),
        "realized_pnl_cny": realized_pnl_cny,
        "realized_carry_cny": realized_carry_cny,
        "realized_fx_pnl": round(fx_realized, 2),       # 人民币: 已实现里本金的汇兑部分(A 股恒 0)
        "lots": [
            {"shares": round(l["shares"], 4) if l["shares"] % 1 else int(l["shares"]), "price": l["price"],
             "trade_date": l["date"].isoformat()}
            for l in buy_lots
        ],
    }


# ---------- 带费用/汇率解析的统一入口(异步, 读库) ----------
# 所有要「某只票现在的账」的地方都走 ledger_state: 每笔按自己的券商档案费率估费,
# fee/tax 由 services.market_fees 统一出, 当前汇率懒取。

async def _product_fee_of(code: str) -> dict | None:
    """thscode → 品种行(symbol_dict JOIN assets_classify), 含比例费率与每手乘数。

    品种 = 合约主体的字母前缀(CU2601 → CU / IO2601-C-4000 → IO); 查不到品种行 → None。
    费率口径: symbol_dict 品种行比例费率(品种级, 原在 assets_classify 小类级 —— 粒度错了已归位)
    (open_fee_rate × 名义金额, 0.0001 = 万一); 行里没配费率时由调用方回退券商档案。
    """
    try:
        import re as _re
        from database import get_futures_product
        body = (code or "").split(".")[0]
        m = _re.match(r"^[A-Za-z]+", body)
        if not m:
            return None
        return await get_futures_product(m.group(0).upper())
    except Exception:
        return None


async def _asset_meta_of_codes(codes: list[str]) -> dict:
    """从 symbol_dict JOIN assets_classify 取小类/中类/乘数; 分类统一以库为准。"""
    codes = sorted({c for c in codes if c})
    if not codes:
        return {}
    try:
        from database import get_db
        db = await get_db()
        try:
            cur = await db.execute(
                "SELECT s.code, s.sub_assets_type, c.main_assets_type, s.trade_amount "
                "FROM symbol_dict s LEFT JOIN assets_classify c "
                "ON c.sub_assets_type = s.sub_assets_type WHERE s.code = ANY(?)", (codes,))
            return {r[0]: {"sub": r[1], "main": r[2], "trade_amount": r[3]}
                    for r in await cur.fetchall()}
        finally:
            await db.close()
    except Exception:
        return {}


async def broker_fee_resolver():
    """一次性读用户自己的资金账户, 返回按券商档案费率档计算的 quote 解析器。"""
    from database import list_brokers, fee_for_sub
    accounts = await list_brokers()
    byname = {x["name"]: x for x in accounts}
    _SUB_BY_MKT = {"A": "a_comm_stock", "HK": "hk_comm_stock", "US": "us_comm_stock"}
    _OPT_BY_MKT = {"A": "cn_options", "HK": "hk_options", "US": "us_options"}

    def tier(name, market=None, is_option=False, exchange=None, sub=None) -> dict | None:
        if sub is None:
            sub = (_OPT_BY_MKT if is_option else _SUB_BY_MKT).get(market)
        acct = byname.get(name) if name else None
        if not acct:
            return None
        return fee_for_sub(acct.get("fee_rate"), sub) or fee_for_sub(acct.get("fee_rate"))

    def quote(name, *, market=None, is_option=False, is_etf=False, exchange=None,
              sub=None, side="buy", amount=0, shares=0, contracts=0,
              day="", future=False) -> market_fees.FeeQuote:
        hit = tier(name, market, is_option, exchange, sub)
        if future:
            asset_type = market_fees.FUTURE
        else:
            asset_type = _asset_type_of("", "%", is_option=is_option, market=market, is_etf=is_etf)
            if asset_type == market_fees.A_STOCK and exchange and (
                    "BJ" in str(exchange).upper() or "XBEI" in str(exchange).upper()):
                asset_type = market_fees.BJ_STOCK
        return market_fees.quote_trade(
            asset_type, side, amount, shares=shares, contracts=contracts, day=day,
            tier=hit or _legacy_tier(None, None, "%"), exchange=exchange)

    quote.tier = tier
    return quote


_UNSET = object()


async def attach_auto_fees(actions: list, stock_code: str, holding_broker, resolve=None,
                           fee_overrides=_UNSET):
    """给每笔流水挂 _auto_fee / _auto_tax(按用户券商档案 + 统一公式引擎)。"""
    del fee_overrides                      # app_config.fee_schedules 已废弃
    if resolve is None:
        resolve = await broker_fee_resolver()
    codes = [a.get("stock_code") or stock_code for a in actions]
    ex_map = {}
    try:
        from database import exchanges_of_codes
        ex_map = await exchanges_of_codes(codes)
    except Exception:
        pass
    metas = await _asset_meta_of_codes(codes)
    from services.ths_fuyao import is_thscode
    from services.trade_fills import one_order_clusters, tick_for_code

    # 同券商 + 同资产类型 + 同交易日才可能属于同一张委托; 委托切簇仍用 _order_key + tick。
    groups: dict[tuple, list[int]] = {}
    for i, a in enumerate(actions):
        code = a.get("stock_code") or stock_code
        meta = metas.get(code, {})
        future = is_thscode(code)
        is_etf = "etf" in str(meta.get("sub") or "") or "lof" in str(meta.get("sub") or "") \
            or "reits" in str(meta.get("sub") or "")
        key = (a.get("broker") or holding_broker, _foreign_market(code),
               bool(a.get("option_type")), is_etf,
               ex_map.get(str(code).upper()) or ex_map.get(code), future,
               meta.get("sub"), meta.get("trade_amount"))
        groups.setdefault(key, []).append(i)

    for key, idxs in groups.items():
        b, mkt, is_opt, is_etf, ex, future, sub, mult = key
        rows = [actions[i] for i in idxs]
        by_order: dict[tuple, list[int]] = {}
        for j, a in enumerate(rows):
            by_order.setdefault(_order_key(a), []).append(j)
        for order_key, coarse in by_order.items():
            clusters = one_order_clusters(
                [rows[j] for j in coarse], price_of=lambda a: a.get("price"),
                time_of=lambda a: a.get("trade_time"),
                tick=tick_for_code(rows[coarse[0]].get("stock_code") or stock_code,
                                   float(rows[coarse[0]].get("price") or 0) or None))
            for cl in clusters:
                group = [actions[coarse[j]] for j in cl]
                mult_v = float(mult or 0) or 1.0
                amounts = [float(a.get("price") or 0) * float(a.get("shares") or 0)
                           * (mult_v if future else 1.0) for a in group]
                total = sum(amounts)
                shares = sum(float(a.get("shares") or 0) for a in group)
                if total <= 0 and shares <= 0:
                    continue
                side = "sell" if order_key[2] == "R" else "buy"
                q = resolve(b, market=mkt, is_option=is_opt, is_etf=is_etf, exchange=ex,
                            sub=sub, side=side, amount=total, shares=shares,
                            contracts=shares if is_opt else 0,
                            day=str(order_key[1] or "")[:10], future=future)
                weights = amounts if not is_opt else [float(a.get("shares") or 0) for a in group]
                total_w = sum(weights) or total
                if total_w <= 0:
                    continue
                for a, w in zip(group, weights):
                    a["_auto_fee"] = q.fee * (w / total_w)
                    a["_auto_tax"] = q.tax * (w / total_w)
    return resolve


async def ledger_state(code: str, actions: list | None = None, holding_broker=_UNSET, *,
                       resolve=None, fee_overrides=_UNSET,
                       fx_now: float | None = None) -> dict:
    """一只票的账(compute_position_state 的结果), 费用与汇率都按统一口径解析好。

    actions 不传则读库; holding_broker 不传则读持仓行的 broker。会原地给 actions 挂 _auto_fee。
    核算口径(加权平均): 成本只由买入决定, 每笔卖出立即结算为已实现事件; 已实现 = Σ
    全部平仓事件 + 分红(自用户首次使用起全历史)。
    港美股没传 fx_now 时取一次当前汇率(放线程里, 不卡事件循环)。
    """
    import asyncio
    if actions is None:
        from database import get_position_actions
        actions = await get_position_actions(code, limit=1000)
    if holding_broker is _UNSET:
        from database import get_holding
        holding_broker = ((await get_holding(code)) or {}).get("broker")
    resolve = await attach_auto_fees(actions, code, holding_broker, resolve, fee_overrides)
    if fx_now is None and _foreign_market(code) and any(not a.get("fx_rate") for a in actions):
        from services.market_data import code_fx
        fx_now = await asyncio.to_thread(code_fx, code)
    # attach_auto_fees 已按每笔券商档案挂好 _auto_fee/_auto_tax;
    # compute_position_state 优先读它们(手填 fee/tax 仍优先), 不再传 FeeSpec 旧参数。
    return await asyncio.to_thread(
        compute_position_state, actions, stock_code=code, fx_now=fx_now)


async def rebuild_realized_events(code: str):
    """重放一只标的的全部流水, 重建 realized_events(幂等, 多空各一本账)。

    direction 分组重放(与 /realized、_recompute_holding 同口径); 落表**全部历史**事件
    (全部口径自用户首次使用起统计)。事件带 action_id 可追溯到原流水。返回落表数。
    """
    from database import (get_position_actions, replace_realized_events,
                          get_holding, get_all_holdings)
    acts_all = await get_position_actions(code, limit=1000)
    if not acts_all:
        return await replace_realized_events(code, [])
    h0 = (await get_holding(code)) or {}
    # holdings 行可能已删(清仓后) → sub_assets_type 兜底, 没有就空着
    holdings_map = {h.get("stock_code"): h for h in await get_all_holdings()}
    h0 = h0 or holdings_map.get(code) or {}
    sub = h0.get("sub_assets_type")
    ticker = h0.get("ticker") or code.split(".")[0]
    resolve = await broker_fee_resolver()

    dir_groups: dict = {}
    for a in acts_all:
        dir_groups.setdefault(a.get("direction") or "LONG", []).append(a)
    rows: list[dict] = []
    for d, acts in dir_groups.items():
        st = await ledger_state(code, acts, h0.get("broker"), resolve=resolve)
        for e in st.get("realized_events") or []:
            rows.append({
                "code": code,
                "ticker": ticker,
                "direction": d if d != "LONG" else (h0.get("direction") or None),
                "sub_assets_type": sub,
                "action_id": e.get("action_id"),
                "side": e.get("side"),
                "close_shares": e.get("close_shares"),
                "close_price": e.get("close_price"),
                "avg_cost": e.get("avg_cost"),
                "realized_pnl": e.get("realized_pnl"),
                "realized_pnl_native": e.get("realized_pnl_native"),
                "fee": e.get("fee"),
                "fx_rate": e.get("fx_rate"),
                "contract_multiplier": e.get("contract_multiplier") or h0.get("trade_amount"),
                "trade_date": e.get("trade_date"),
            })
    return await replace_realized_events(code, rows)


async def rebuild_all_realized_events() -> int:
    """全量重建(启动迁移/手工触发): 逐用户 × 逐 code 重放。返回处理的 code 数。

    启动时无用户上下文(_uid()=0), 这里按 position_actions 里出现过的 user_id 逐个
    set_current_user 切上下文, 保证每个用户的 realized_events 按自己的流水重建。
    """
    from database import get_db
    from services.context import set_current_user
    db = await get_db()
    try:
        cur = await db.execute("SELECT DISTINCT user_id, code FROM position_actions")
        pairs = [(r[0], r[1]) for r in await cur.fetchall()]
    finally:
        await db.close()
    n = 0
    for uid in sorted({(u or 0) for u, _ in pairs}):
        set_current_user(uid)
        for code in sorted({c for u, c in pairs if (u or 0) == uid}):
            try:
                await rebuild_realized_events(code)
                n += 1
            except Exception as e:
                print(f"[realized-rebuild] {code}(user={uid}) 重建失败: {e}")
    set_current_user(0)
    return n
