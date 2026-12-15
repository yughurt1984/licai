"""证券账户资金对账(推导层)。

账户 = 资金账户(broker_accounts.broker_account_id, 一券商可多账户); 业务表列统一叫 broker_account_id,
应用层仍兼容 broker_id 键。资金事件(初始/出入金/结息)人工维护在 account_cash_events;
交易的现金影响从 position_actions 推导(cash_impact 分派)。
余额 = 初始 + Σ出入金/结息 + Σ交易现金影响 —— 全部可重放, 无第二本账。

现金影响分派(唯一一处实现, 按 main_assets_type):
  现货类(quote 交收: 股票/基金/加密/固收):
    OPEN(买入/申购) → −(价×股 + 费 + 税)          [送股/拆合股 = 份额事件, 0]
    CLOSE(卖出/赎回) → +(价×股 − 费 − 税)
    C-DIVIDEND → +(每股股息×股 − 税)
  衍生品(期货/期权, 保证金口径):
    OPEN → −费                                    [保证金是冻结不是流出]
    CLOSE/EXERCISE → +已实现(realized_events 每笔值, 已含费税/乘数/方向)
  汇率: 交易按每笔 fx_rate(成交日汇率, 没记按当日牌价)折 CNY —— 与账本同口径;
  人工事件按人民币录入(换汇后的人民币金额), 不做二次折算。
"""
from __future__ import annotations

import asyncio
from datetime import date, datetime, timedelta, timezone

from services.position_ledger import INCOME

CASH_EVENT_TYPES = ("initial", "deposit", "withdraw", "interest")

_ACQ_CASH = {"OPEN", "BUY", "ADD"}
_REL_CASH = {"CLOSE", "SELL", "REDUCE", "EXERCISE"}


def _cst_today() -> str:
    return (datetime.now(timezone.utc) + timedelta(hours=8)).strftime("%Y-%m-%d")


def _norm(t: str | None) -> str:
    """动作类型归一(兼容手填别名)。"""
    s = str(t or "").strip().upper()
    if s == "SPLIT":
        return "STOCK-SPLIT"
    return {"STOCK_DIVIDEND": "S-DIVIDEND", "BONUS": "S-DIVIDEND",
            "INCOME": "C-DIVIDEND", "DIVIDEND": "C-DIVIDEND",
            "STOCK_SPLIT": "STOCK-SPLIT", "REVERSE_SPLIT": "REVERSE-SPLIT",
            "BUY": "OPEN", "ADD": "OPEN", "SELL": "CLOSE", "REDUCE": "CLOSE"}.get(s, s)


def _uid() -> int:
    from services.context import current_user_id
    return current_user_id()


async def _code_meta() -> dict[str, dict]:
    """code → {broker_id, name, is_deriv}: 持仓行优先, 流水行兜底(已清仓删行的标的)。

    broker_id 是应用层键; 库列是 broker_account_id, 直接查库并别名回 broker_id
    (get_all_holdings 会把资金账户 id pop 成账户名)。"""
    from database import get_all_holdings, get_position_actions, is_derivative_kind, get_db
    from services.context import current_user_id
    uid = current_user_id()
    db = await get_db()
    try:
        cur = await db.execute(
            "SELECT code, broker_account_id AS broker_id FROM holdings WHERE user_id = ?", (uid,))
        hbid = {r[0]: r[1] for r in await cur.fetchall()}
    finally:
        await db.close()
    meta: dict[str, dict] = {}
    for h in await get_all_holdings():
        code = h.get("stock_code")
        if code and code not in meta:
            meta[code] = {"broker_id": hbid.get(code),
                          "name": h.get("stock_name") or code,
                          "main_assets_type": h.get("main_assets_type")}
    for a in await get_position_actions(limit=5000):
        code = a.get("stock_code") or ""
        if code and code not in meta:
            meta[code] = {"broker_id": a.get("broker_id"),
                          "name": a.get("ticker") or code,
                          "main_assets_type": None}
    for m in meta.values():
        ma = m.get("main_assets_type")
        m["is_deriv"] = bool(ma) and is_derivative_kind(ma)
    return meta


async def _manual_events() -> list[dict]:
    """人工资金事件: [{broker_id, date, kind, amount(CNY, 带方向)}]。"""
    from database import list_cash_events
    sign = {"initial": 1.0, "deposit": 1.0, "withdraw": -1.0, "interest": 1.0}
    out = []
    for r in await list_cash_events():
        if r["event_type"] in sign:
            out.append({"broker_id": r["broker_id"], "date": r["event_date"] or "",
                        "kind": r["event_type"],
                        "amount": sign[r["event_type"]] * float(r["amount"] or 0)})
    return out


async def _deriv_close_pnl() -> dict[int, float]:
    """衍生品平仓的已实现(CNY, 已含费税): action_id → 值。realized_events 已重建。"""
    from database import list_realized_events
    out: dict[int, float] = {}
    for e in await list_realized_events(limit=5000):
        if e.get("action_id") is not None:
            out[int(e["action_id"])] = float(e.get("realized_pnl") or 0)
    return out


async def trade_flows() -> list[dict]:
    """交易现金影响流(CNY, 带方向): [{broker_id, date, kind, amount, code, name}]。

    现货: 买入=−(价×股×fx + 费 + 税), 卖出=+(价×股×fx − 费 − 税), 分红=+(股息×股−税)×fx。
    衍生品: OPEN 只有费流出(保证金是冻结); CLOSE/EXERCISE 现金 = +已实现(事件表)。
    """
    from database import get_position_actions
    from services.market_data import code_currency, fx_rate_on

    meta = await _code_meta()
    actions = await get_position_actions(limit=5000)
    ev_pnl = await _deriv_close_pnl()

    fx_cache: dict[tuple, float] = {}

    async def fx_of(cur: str, d: str) -> float:
        if cur in (None, "", "CNY"):
            return 1.0
        key = (cur, d)
        if key not in fx_cache:
            try:
                v = await asyncio.to_thread(fx_rate_on, cur, d)
                fx_cache[key] = float(v) or 1.0
            except Exception:
                fx_cache[key] = 1.0
        return fx_cache[key]

    flows: list[dict] = []
    for a in actions:
        code = a.get("stock_code") or ""
        m = meta.get(code)
        if m is None:
            continue
        t = _norm(a.get("action_type"))
        d = str(a.get("trade_date") or "")[:10]
        fee = abs(float(a.get("fee") or 0))
        tax = abs(float(a.get("tax") or 0))
        cur = code_currency(code) or "CNY"
        base = {"broker_id": m["broker_id"] or 0, "date": d,
                "code": code, "name": m["name"]}

        qty = float(a.get("shares") or 0)
        px = float(a.get("price") or 0)

        if m["is_deriv"]:
            if t == "OPEN":
                if fee:
                    flows.append({**base, "kind": "deriv_open", "amount": -fee})
                else:
                    flows.append({**base, "kind": "shares_only", "amount": 0.0,
                                  "quantity": qty, "price": px})
            elif t in ("CLOSE", "EXERCISE"):
                flows.append({**base, "kind": "deriv_close",
                              "amount": ev_pnl.get(int(a.get("id") or 0), 0.0),
                              "quantity": -qty, "price": px})
            continue

        gross_native = px * qty
        fx = await fx_of(cur, d)

        if t in ("OPEN", "BUY", "ADD"):
            flows.append({**base, "kind": "buy", "amount": -(gross_native * fx + fee + tax),
                          "quantity": qty, "price": px})
        elif t in ("CLOSE", "SELL", "REDUCE"):
            flows.append({**base, "kind": "sell", "amount": gross_native * fx - fee - tax,
                          "quantity": -qty, "price": px})
        elif t in INCOME:
            flows.append({**base, "kind": "dividend", "amount": gross_native - fee - tax,
                          "quantity": qty, "price": px})
        else:
            # S-DIVIDEND 送股 / 拆合股: 无现金影响, 只记数量变化(对账单可见)
            flows.append({**base, "kind": "shares_only", "amount": 0.0,
                          "quantity": qty, "price": px})
    return flows


async def balance_series(broker_id: int | None = None) -> list[dict]:
    """全部现金影响流(人工 + 交易)按 date 升序:
    [{broker_id, date, kind, amount(CNY 带方向), code, name}]。
    broker_id 给定时只取该账户。
    """
    manual = await _manual_events()
    trade = await trade_flows()
    out = manual + trade
    if broker_id is not None:
        out = [f for f in out if f["broker_id"] == broker_id]
    return sorted(out, key=lambda f: (f["date"], f.get("kind") or ""))


_OP_LABEL = {"OPEN": "证券买入", "BUY": "证券买入", "ADD": "买入",
             "CLOSE": "证券卖出", "SELL": "证券卖出", "REDUCE": "卖出",
             "C-DIVIDEND": "现金股息", "DIVIDEND": "现金股息",
             "S-DIVIDEND": "送股", "STOCK_DIVIDEND": "送股",
             "STOCK-SPLIT": "拆股", "STOCK_SPLIT": "拆股",
             "REVERSE-SPLIT": "合股", "REVERSE_SPLIT": "合股",
             "EXERCISE": "行权", "deriv_open": "开仓费", "deriv_close": "平仓盈亏",
             "initial": "初始建账", "deposit": "入金", "withdraw": "出金", "interest": "结息",
             "sell": "证券卖出", "buy": "证券买入", "deriv_close": "平仓盈亏"}


async def statement(broker_id: int | None = None) -> dict:
    """对账单(交割单模式): 全部资金事件+交易现金影响, 逐笔带后资金金额。

    返回 {items: [{date, operation, code, name, quantity, price, amount, balance}...] (新→旧),
          final_balance, begin_date}。balance 为该笔之后的账户资金余额(人民币口径)。
    """
    from database import get_position_actions
    meta = await _code_meta()
    manual = await _manual_events()
    rows_src = []
    for a in await get_position_actions(limit=5000):
        code = a.get("stock_code") or ""
        m = meta.get(code)
        if m is None:
            continue
        rows_src.append({**a, "code": code, "name": m["name"],
                         "main_assets_type": m.get("main_assets_type")})
    trade = await trade_flows()

    # 逐笔行(升序): 交易行带数量/均价, 人工行纯金额
    items: list[dict] = []
    for f in sorted(trade + manual, key=lambda x: (x["date"], x.get("kind") or "")):
        op = _OP_LABEL.get(f["kind"].upper(), _OP_LABEL.get(f["kind"], f["kind"]))
        items.append({
            "date": f["date"], "operation": op,
            "code": f.get("code") or "", "name": f.get("name") or "",
            "quantity": f.get("quantity"), "price": f.get("price"),
            "amount": round(float(f["amount"] or 0), 2),
            "sort_key": (f["date"], f.get("kind") or ""),
        })

    # 资金余额逐笔累加(升序), 展示时再倒序
    bal = 0.0
    out = []
    for it in items:
        bal += it["amount"]
        out.append({**it, "balance": round(bal, 2)})
    out.reverse()
    final = round(bal, 2)
    begin = out[-1]["balance"] if out else 0.0
    return {"items": out, "final_balance": final, "begin_balance": round(begin, 2)}


async def account_summaries(broker_id: int | None = None) -> list[dict]:
    """每账户资金汇总(所选范围内): 初始/出入金/结息/交易净流入/推导余额/最近日期。"""
    from database import get_db
    from services.context import current_user_id
    uid = current_user_id()
    series = await balance_series(broker_id)

    db = await get_db()
    try:
        cur = await db.execute(
            "SELECT broker_account_id AS broker_id, broker_account_name AS name, currency "
            "FROM broker_accounts WHERE user_id = ? ORDER BY broker_account_id", (uid,))
        brokers = {r["broker_id"]: dict(r) for r in await cur.fetchall()}
    finally:
        await db.close()

    accounts: dict[int, dict] = {}

    def _acc(bid: int) -> dict:
        if bid not in accounts:
            b = brokers.get(bid) or {}
            accounts[bid] = {"broker_id": bid, "name": b.get("name") or "未指定账户",
                             "currency": b.get("currency") or "CNY",
                             "initial": 0.0, "deposit": 0.0, "withdraw": 0.0,
                             "interest": 0.0, "trade_net": 0.0, "balance": 0.0,
                             "last_date": ""}
        return accounts[bid]

    for e in series:
        acc = _acc(int(e["broker_id"] or 0))
        acc["balance"] += float(e["amount"] or 0)
        k = e["kind"]
        if k == "initial":
            acc["initial"] += e["amount"]
        elif k == "deposit":
            acc["deposit"] += e["amount"]
        elif k == "withdraw":
            acc["withdraw"] += e["amount"]
        elif k == "interest":
            acc["interest"] += e["amount"]
        else:
            acc["trade_net"] += e["amount"]
        acc["last_date"] = max(acc["last_date"], e["date"])

    out = []
    for bid, acc in sorted(accounts.items()):
        for k in ("initial", "deposit", "withdraw", "interest", "trade_net", "balance"):
            acc[k] = round(acc[k], 2)
        out.append(acc)
    return out



async def derived_balance_at(broker_id: int, as_of: str) -> float:
    """对账用: 截至某日(含)的推导余额 = 初始 + Σ出入金/结息 + Σ交易现金影响(date ≤ as_of)。"""
    series = await balance_series(broker_id)
    return round(sum(float(f["amount"] or 0) for f in series if f["date"] <= as_of), 2)
