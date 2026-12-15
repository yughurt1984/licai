# api/broker_routes.py
from __future__ import annotations
from pathlib import Path
from typing import Optional
from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel

from database import (
    MARGIN_KEY, get_db, list_brokers, list_broker_profiles, list_broker_accounts,
    add_broker, update_broker, delete_broker, add_broker_account,
    update_broker_account, delete_broker_account, append_broker_fees,
    list_broker_catalog, catalog_fee_templates, fee_sub_types,
)

router = APIRouter(prefix="/api/brokers", tags=["brokers"])

_asset_subs_cache: dict = {"data": None, "ts": 0.0}
BROKER_UNITS = ["笔", "股", "张", "%", "元"]


async def _asset_subs() -> frozenset | None:
    """assets_classify 里全部已登记小类(带 60s 缓存); 查库失败返回 None 跳过校验。"""
    import time
    now = time.time()
    if _asset_subs_cache["data"] is not None and now - _asset_subs_cache["ts"] < 60:
        return _asset_subs_cache["data"]
    data = None
    try:
        db = await get_db()
        try:
            cur = await db.execute("SELECT sub_assets_type FROM assets_classify")
            found = frozenset(r[0] for r in await cur.fetchall() if r[0])
            if found:
                data = found
        finally:
            await db.close()
    except Exception:
        pass
    _asset_subs_cache["data"] = data
    _asset_subs_cache["ts"] = now
    return data


def _check_margin_rate(rate: float | None) -> None:
    """融资年化利率用小数比例: 5% = 0.05。"""
    if rate is None:
        return
    if not 0 <= float(rate) <= 1:
        raise HTTPException(400, "margin_rate 必须用小数比例, 范围 0~1(5% = 0.05)")


async def _validate_fee_rate(fee_rate) -> None:
    if not isinstance(fee_rate, list):
        raise HTTPException(400, "fee_rate 必须是费率档数组")
    allowed = await _asset_subs()
    for f in fee_rate:
        if not isinstance(f, dict):
            raise HTTPException(400, "费率档必须是对象")
        if f.get("key") == MARGIN_KEY:
            _check_margin_rate(f.get("margin_rate"))
            if f.get("margin_rate") is None:
                raise HTTPException(400, "__margin__ 档必须配置 margin_rate")
            continue
        subs = fee_sub_types(f)
        if not subs:
            raise HTTPException(400, "费率档必须配置 applies_to(覆盖的资产小类)")
        if allowed is not None:
            for s in subs:
                if s not in allowed:
                    raise HTTPException(400, f"applies_to 含 assets_classify 未登记小类: {s}")
        for k in ("commission_unit", "bj_unit", "option_unit", "futures_unit", "platform_unit"):
            if f.get(k) and f[k] not in BROKER_UNITS:
                raise HTTPException(400, f"计价单位必须是 {'/'.join(BROKER_UNITS)}")
        if f.get("platform_min") not in (None, ""):
            try:
                if float(f["platform_min"]) < 0:
                    raise HTTPException(400, "最低平台使用费不能为负")
            except (TypeError, ValueError):
                raise HTTPException(400, "最低平台使用费必须是数字")


_BROKER_ICON_DIR: Optional[Path] = None
_CTYPE_BY_EXT = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
                 "webp": "image/webp", "svg": "image/svg+xml", "gif": "image/gif",
                 "ico": "image/x-icon"}


def _broker_icon_file(name: str) -> Optional[Path]:
    global _BROKER_ICON_DIR
    safe = (name or "").strip()
    if not safe or len(safe) > 64 or any(ch in safe for ch in '/\\:*?"<>|'):
        return None
    if _BROKER_ICON_DIR is None:
        _BROKER_ICON_DIR = Path(__file__).resolve().parent.parent / "icons" / "brokers"
    for ext in ("png", "jpg", "jpeg", "webp", "svg", "gif", "ico"):
        f = _BROKER_ICON_DIR / f"{safe}.{ext}"
        if f.is_file():
            return f
    return None


@router.get("/logo")
async def broker_logo(name: str = ""):
    """券商 logo: 资金账户名先还原券商名 → 本地文件 → 目录上传 → logo.dev → 404。"""
    raw = (name or "").strip()
    if not raw:
        return Response(status_code=404)
    broker_name = raw
    row = None
    try:
        db = await get_db()
        try:
            # 持仓行传的是资金账户名(如 '东方财富.证券账户'), 目录里存的是券商名。
            cur = await db.execute(
                "SELECT broker_name FROM broker_accounts WHERE broker_account_name = ? LIMIT 1",
                (raw,))
            acct = await cur.fetchone()
            if acct and acct[0]:
                broker_name = acct[0]
            cur = await db.execute(
                "SELECT logo, domain FROM broker_catalog WHERE name = ?", (broker_name,))
            row = await cur.fetchone()
        finally:
            await db.close()
    except Exception:
        pass
    f = _broker_icon_file(broker_name)
    if f:
        ctype = _CTYPE_BY_EXT.get(f.suffix.lstrip(".").lower(), "image/png")
        return Response(content=f.read_bytes(), media_type=ctype,
                        headers={"Cache-Control": "public, max-age=604800"})
    if row:
        if row["logo"]:
            data = row["logo"]
            import base64
            payload = data.split(",", 1)[1] if "," in data else data
            mtype = ("image/png" if data.startswith("data:image/png") else
                     "image/webp" if data.startswith("data:image/webp") else "image/jpeg")
            return Response(content=base64.b64decode(payload), media_type=mtype,
                            headers={"Cache-Control": "public, max-age=300"})
        domain = (row["domain"] or "").strip()
        if domain:
            import os
            token = (os.environ.get("LOGO_DEV_TOKEN") or "").strip()
            if token:
                from fastapi.responses import RedirectResponse
                return RedirectResponse(
                    f"https://img.logo.dev/{domain}?token={token}&format=png&size=128",
                    status_code=302)
    return Response(status_code=404)


class BrokerCreate(BaseModel):
    name: str                                  # 券商名
    account_name: Optional[str] = None          # 空则按目录分类派生基础账户
    currency: str = "CNY"
    account_kind: str = "cash"                 # cash / margin
    fee_rate: list[dict] = []
    margin_rate: Optional[float] = None         # 小数比例, 5%=0.05; 会写进 __margin__ 档


class BrokerUpdate(BaseModel):
    name: Optional[str] = None
    account_name: Optional[str] = None
    currency: Optional[str] = None
    account_kind: Optional[str] = None
    fee_rate: Optional[list[dict]] = None
    margin_rate: Optional[float] = None


class FeeRateAppend(BaseModel):
    fee_rate: list[dict]


class AccountCreate(BaseModel):
    broker_name: str
    name: str
    currency: str = "CNY"
    account_kind: str = "cash"
    fee_rate: list[dict] = []
    margin_rate: Optional[float] = None


class AccountUpdate(BaseModel):
    broker_name: Optional[str] = None
    name: Optional[str] = None
    currency: Optional[str] = None
    account_kind: Optional[str] = None
    fee_rate: Optional[list[dict]] = None
    margin_rate: Optional[float] = None


def _check_kind(kind: str) -> None:
    if kind not in ("cash", "margin"):
        raise HTTPException(400, "account_kind 只能是 cash 或 margin")


async def _check_currency(currency: str) -> None:
    """币种以 assets_classify 为唯一来源, 不接受未登记币种。"""
    ccy = (currency or "").strip()
    if not ccy:
        raise HTTPException(400, "币种不能为空")
    db = await get_db()
    try:
        cur = await db.execute(
            "SELECT 1 FROM assets_classify WHERE currency = ? LIMIT 1", (ccy,))
        found = await cur.fetchone()
    finally:
        await db.close()
    if not found:
        raise HTTPException(400, f"币种「{ccy}」不在 assets_classify 支持列表中")


def _dup_or_raise(e: Exception, label: str):
    if "duplicate key" in str(e).lower() or "unique" in str(e).lower():
        raise HTTPException(400, f"「{label}」已存在")
    raise e


@router.get("")
async def get_brokers():
    """扁平资金账户清单(录入/对账用); 一行一个账户, 费率在本行。"""
    return await list_brokers()


@router.get("/profiles")
async def get_broker_profiles():
    """设置页: 合并后一行就是一个独立配置的资金账户。"""
    return await list_broker_profiles()


@router.get("/accounts")
async def get_broker_accounts():
    return await list_broker_accounts()


async def _filter_fee_rate_by_currency(tiers, currency: str | None) -> list[dict]:
    """按 assets_classify.currency 过滤费率档; 未指定币种或查不到映射时原样返回。"""
    if not currency:
        return tiers
    subs = sorted({s for f in tiers for s in fee_sub_types(f)})
    if not subs:
        return tiers
    db = await get_db()
    try:
        cur = await db.execute(
            "SELECT sub_assets_type, currency FROM assets_classify "
            "WHERE sub_assets_type = ANY(?)", (subs,))
        ccy_of = {r[0]: r[1] for r in await cur.fetchall()}
    finally:
        await db.close()
    if not ccy_of:
        return tiers
    return [f for f in tiers
            if str(f.get("currency") or "") == currency
            or any(ccy_of.get(s) == currency for s in fee_sub_types(f))]


@router.get("/base-fee-templates")
async def get_base_fee_templates(name: str = "", currency: str = ""):
    """券商目录 fee_templates → 费率档数组; 传 currency 时只返回该币种品种的档。"""
    db = await get_db()
    try:
        cur = await db.execute("SELECT fee_templates FROM broker_catalog WHERE name = ?", (name,))
        r = await cur.fetchone()
    finally:
        await db.close()
    tiers = catalog_fee_templates(r[0] if r else None)
    return await _filter_fee_rate_by_currency(tiers, currency)


@router.get("/catalog")
async def get_broker_catalog(all: int = 0):
    """券商目录(全局): 名称下拉 + 标准费率模板。?all=1 含下架行。"""
    return await list_broker_catalog(active_only=not all)


async def _find_profile(account_id: int) -> dict:
    target = next((b for b in await list_broker_profiles() if b["id"] == account_id), None)
    if not target:
        raise HTTPException(404, "资金账户不存在")
    return target


@router.post("")
async def create_broker(data: BrokerCreate):
    name = data.name.strip()
    if not name:
        raise HTTPException(400, "券商名不能为空")
    if not data.fee_rate:
        raise HTTPException(400, "至少配置一个费率档")
    _check_kind(data.account_kind)
    _check_margin_rate(data.margin_rate)
    await _check_currency(data.currency)
    await _validate_fee_rate(data.fee_rate)
    try:
        aid = await add_broker(name, "", data.fee_rate,
                               data.margin_rate is not None,
                               data.margin_rate, data.currency, data.account_kind)
    except Exception as e:
        _dup_or_raise(e, name)
    return {"id": aid, "message": "created"}


@router.put("/profiles/{account_id}")
async def modify_broker(account_id: int, data: BrokerUpdate):
    await _find_profile(account_id)
    payload = data.model_dump(exclude_unset=True)
    if "name" in payload:
        if not str(payload["name"] or "").strip():
            raise HTTPException(400, "券商名不能为空")
        payload["broker_name"] = str(payload["name"]).strip()
        payload.pop("name")
    if "account_name" in payload:
        if not str(payload["account_name"] or "").strip():
            raise HTTPException(400, "账户名不能为空")
        payload["broker_account_name"] = str(payload["account_name"]).strip()
        payload.pop("account_name")
    if "account_kind" in payload:
        _check_kind(payload["account_kind"])
    if "margin_rate" in payload:
        _check_margin_rate(payload["margin_rate"])
    if "fee_rate" in payload:
        await _validate_fee_rate(payload["fee_rate"])
    if not payload:
        raise HTTPException(400, "无可改字段")
    await update_broker(account_id, **payload)
    return {"message": "updated"}


@router.post("/profiles/{account_id}/fees")
async def append_fee_rate(account_id: int, data: FeeRateAppend):
    """给单个账户追加费率档(按小类去重)。"""
    await _find_profile(account_id)
    if not data.fee_rate:
        raise HTTPException(400, "至少配置一个费率档")
    await _validate_fee_rate(data.fee_rate)
    n = await append_broker_fees(account_id, data.fee_rate)
    return {"added": n}


@router.delete("/profiles/{account_id}")
async def remove_broker(account_id: int):
    await _find_profile(account_id)
    await delete_broker(account_id)
    return {"message": "deleted"}


@router.post("/accounts")
async def create_account(data: AccountCreate):
    name = data.name.strip()
    if not name or not data.broker_name.strip():
        raise HTTPException(400, "券商名和账户名都不能为空")
    _check_kind(data.account_kind)
    _check_margin_rate(data.margin_rate)
    await _check_currency(data.currency)
    await _validate_fee_rate(data.fee_rate)
    try:
        aid = await add_broker_account(
            data.broker_name.strip(), name, data.currency, data.account_kind,
            data.fee_rate, data.margin_rate)
    except Exception as e:
        _dup_or_raise(e, name)
    return {"id": aid, "message": "created"}


@router.put("/accounts/{account_id}")
async def modify_account(account_id: int, data: AccountUpdate):
    await _find_profile(account_id)
    payload = data.model_dump(exclude_unset=True)
    if "name" in payload:
        if not str(payload["name"] or "").strip():
            raise HTTPException(400, "账户名不能为空")
        payload["broker_account_name"] = str(payload["name"]).strip()
        payload.pop("name")
    if "broker_name" in payload and not str(payload["broker_name"] or "").strip():
        raise HTTPException(400, "券商名不能为空")
    if "account_kind" in payload:
        _check_kind(payload["account_kind"])
    if "margin_rate" in payload:
        _check_margin_rate(payload["margin_rate"])
    if "fee_rate" in payload:
        await _validate_fee_rate(payload["fee_rate"])
    if not payload:
        raise HTTPException(400, "无可改字段")
    await update_broker_account(account_id, **payload)
    return {"message": "updated"}


@router.delete("/accounts/{account_id}")
async def remove_account(account_id: int):
    await delete_broker_account(account_id)
    return {"message": "deleted"}
