# api/cash_routes.py
"""证券账户资金对账端点(账户/资金事件/月度视图/对账快照)。

推导逻辑在 services/account_cash.py; 事件与对账快照存 account_cash_events /
cash_reconcile(均人工维护)。position_actions 不感知资金域。
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from database import (add_cash_event, delete_cash_event, list_cash_events,
                      list_cash_reconcile, update_cash_event, upsert_cash_reconcile)
from services.account_cash import account_summaries, derived_balance_at, statement

router = APIRouter(prefix="/api/cash", tags=["cash"])

_EVENT_TYPES = {"initial", "deposit", "withdraw", "interest"}


class CashEventIn(BaseModel):
    broker_id: int
    event_type: str            # initial | deposit | withdraw | interest
    amount: float              # 正数(方向由类型决定)
    currency: str = "CNY"
    event_date: str            # YYYY-MM-DD
    note: str = ""


class CashEventUpdate(BaseModel):
    event_type: Optional[str] = None
    amount: Optional[float] = None
    currency: Optional[str] = None
    event_date: Optional[str] = None
    note: Optional[str] = None


class ReconcileIn(BaseModel):
    broker_id: int
    check_date: str            # YYYY-MM-DD
    actual_balance: float      # 手填: 券商 App 显示的实际余额
    note: str = ""


def _check_event(event_type: str, amount: float | None, event_date: str):
    if event_type not in _EVENT_TYPES:
        raise HTTPException(400, f"event_type 应为 {'/'.join(_EVENT_TYPES)}")
    if amount is None or amount <= 0:
        raise HTTPException(400, "金额必须为正数(方向由类型决定)")
    if len(event_date or "") < 10:
        raise HTTPException(400, "日期格式应为 YYYY-MM-DD")


@router.get("/accounts")
async def cash_accounts():
    """全部账户的资金概览: 每账户 初始/出入金/结息/交易净流入/推导余额。"""
    return {"accounts": await account_summaries()}


@router.get("/events")
async def cash_events_list(broker_id: int = None):
    rows = await list_cash_events(broker_id)
    return {"items": rows}


@router.post("/events")
async def cash_event_add(body: CashEventIn):
    _check_event(body.event_type, body.amount, body.event_date)
    eid = await add_cash_event(body.broker_id, body.event_type, body.amount,
                               body.event_date, body.currency or "CNY", body.note or "")
    return {"message": "已记录", "id": eid}


@router.put("/events/{event_id}")
async def cash_event_update(event_id: int, body: CashEventUpdate):
    fields = {k: v for k, v in body.model_dump().items() if v is not None}
    if fields:
        _check_event(fields.get("event_type") or "deposit",
                     fields.get("amount") if "amount" in fields else 1.0,
                     fields.get("event_date") or "2000-01-01")
    await update_cash_event(event_id, **fields)
    return {"message": "已更新"}


@router.delete("/events/{event_id}")
async def cash_event_delete(event_id: int):
    await delete_cash_event(event_id)
    return {"message": "已删除"}


@router.get("/statement")
async def cash_statement(broker_id: int = None):
    """对账单(交割单模式): 全部资金事件+交易现金影响, 逐笔带后资金金额, 新→旧排列。"""
    return await statement(broker_id)


@router.post("/reconcile")
async def cash_reconcile_save(body: ReconcileIn):
    """对账: 手填券商实际余额 → 与推导余额的差额定格落表(同账户同日重对覆盖)。"""
    if len(body.check_date or "") < 10:
        raise HTTPException(400, "日期格式应为 YYYY-MM-DD")
    derived = await derived_balance_at(body.broker_id, body.check_date)
    await upsert_cash_reconcile(body.broker_id, body.check_date,
                                float(body.actual_balance), float(derived), body.note or "")
    diff = round(float(body.actual_balance) - float(derived), 2)
    return {"message": "对账完成", "derived_balance": derived, "diff": diff}


@router.get("/reconcile")
async def cash_reconcile_list(broker_id: int = None):
    return {"items": await list_cash_reconcile(broker_id)}
