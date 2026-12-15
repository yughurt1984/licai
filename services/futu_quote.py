"""富途 OpenAPI REST **报价源**(港/美股行情快照): https://open.futunn.com/zh-cn/api/overview/getting-started

- 职责单一: 已录入资产的**报价更新**(case ①) —— 快照接口 POST /api/v1.0/quote/snapshot
  (body {"code_list": [...]}, 单次 ≤400 只; 快照字段 last_price/open_price/high_price/
  low_price/prev_close_price/volume/turnover, update_time 毫秒时间戳→北京时间落库)。
  标的信息(instruments)在 services/instruments.py; REST 公共层(鉴权/配置)在 services/futu_auth.py。
- code 格式: 项目标准码是「代码.市场」(00700.HK / SNDK.US), futu 是「市场.代码」(HK.00700)。
  转换收在本模块: 请求前用标准码段位+ticker 拼接成 futu 码(查不到段交换兜底),
  响应转回标准码 —— futu 码绝不写数据库(见 _futu_symbol_map/_std_code)。
- 鉴权: futu_auth 统一选择(OAuth Bearer 优先, 其次 API Key 签名)。
- 所有请求 best-effort: 未配置/网络错误 → 返回 [], 不连累持仓页; -12011(限流)进 60s 冷却。
- 访问策略(与 ths/fuyao 一致): 只有手动刷新(force)和新增持仓冷启动(quote_latest 无行)
  才联网, 其余一律读 PG(market.quote_latest)。
"""
from __future__ import annotations

import asyncio
import json
import time
from datetime import datetime
from typing import Optional
from zoneinfo import ZoneInfo

import services.futu_auth as _FA                   # 公共层: 配置/鉴权/会话
from services.futu_auth import _session            # 快照 HTTP 会话(测试 patch 点)
from services.futu_auth import futu_config
from services.quote_source import QuoteRow  # 规范层模型(仅依赖 pydantic, 无循环导入)

_SNAPSHOT_PATH = "/api/v1.0/quote/snapshot"
_BATCH_LIMIT = 400
_COOLDOWN_ON_RATE_LIMIT = 60.0

_last_error: str = ""               # 报价级错误(鉴权级错误在 futu_auth.last_error)
_cooldown_until: float = 0.0        # 限流冷却截止


def last_error() -> str:
    return _last_error


def invalidate_ctx():
    """设置页改了凭证/授权后清缓存(futu_auth) + 清本模块限流冷却。"""
    global _cooldown_until
    _FA.invalidate_ctx()
    _cooldown_until = 0.0


# ── 分红派息事件(corporate-actions/dividends) ─────────────────────────────
def _futu_date(v) -> str | None:
    """富途日期 YYYY/MM/DD → ISO(YYYY-MM-DD); 空返回 None。"""
    import datetime as _dt
    try:
        return _dt.datetime.strptime(str(v or ""), "%Y/%m/%d").date().isoformat()
    except ValueError:
        return None


async def dividends_sync(futu_code: str) -> Optional[list[dict]]:
    """富途分红派息事件(futu_code 前缀形态 HK.00700 / US.AAPL):
    [{ex_date, pay_date, per_share, currency, declared, source=futu}], 除净日降序。
    只取 process=Implementation(已实施), 预案不要。有凭证走签名请求, 没凭证试匿名
    (文档示例免鉴权)。拉不到 → None。"""
    cfg = await futu_config()
    path = f"/api/v1.0/quote/{futu_code}/corporate-actions/dividends"
    headers = {}
    if cfg.get("app_key") and cfg.get("private_key"):
        try:
            headers = build_auth_headers("GET", path, "", b"",
                                         cfg["app_key"], cfg["private_key"], cfg.get("algo") or "ed25519")
        except Exception:
            headers = {}                      # 签名失败按匿名试(文档示例免鉴权)

    def _req() -> Optional[list]:
        r = _session.get((cfg.get("host") or "https://webapi.futunn.com") + path,
                         headers=headers or None, timeout=10)
        if r.status_code != 200:
            return None
        j = r.json()
        if j.get("ret_code") != 0:
            return None
        return (j.get("data") or {}).get("dividend_list") or []

    rows = await asyncio.to_thread(_req)
    if rows is None:
        return None
    out = []
    for row in rows:
        if (row.get("process") or "") != "Implementation":
            continue                          # 预案(Plan)不要
        ex = _futu_date(row.get("ex_date"))
        if not ex:
            continue
        try:
            ps = float(row.get("dividend_per_share") or 0)
        except (TypeError, ValueError):
            continue
        if ps <= 0:
            continue
        out.append({"ex_date": ex, "pay_date": _futu_date(row.get("dividend_payable_date")),
                    "per_share": ps, "currency": str(row.get("currency") or ""),
                    "declared": str(row.get("statement") or ""), "source": "futu"})
    return out


# ── 代码转换(futu 专用, 绝不落库) ─────────────────────────────────────────
# 标准码是「代码.市场」(00700.HK / SNDK.US, 与 symbol_dict/ths/tickflow 同构); futu 是
# 「市场.代码」(HK.00700)。转换只发生在本模块内: 请求前把标准码翻成 futu 码, 响应转回
# 标准码后才进 QuoteRow/落库链 —— futu 码任何形态都不写数据库。
_FUTU_MARKETS = ("HK", "US", "JP", "SH", "SZ", "BJ")   # 标准码段位 / exchange.futu 后缀


def _std_code(futu_code: str) -> str:
    """futu 码(HK.00700 / US.SNDK / JP.7203) → 标准码(00700.HK / SNDK.US / 7203.JP)。futu 第一段是市场, 段交换, 兜底原样。"""
    c = (futu_code or "").strip().upper()
    if "." in c:
        mkt, body = c.split(".", 1)
        if mkt == "HK" and body.isdigit():
            body = body.zfill(5)                   # futu 有时不带前导零(如 HK.700)
        if mkt in _FUTU_MARKETS and body:
            return f"{body}.{mkt}"
    return c


def _to_futu_code(code: str) -> str:
    """标准码(00700.HK) → futu 码(HK.00700)。段交换兜底; symbol_dict 拼接优先(见 _futu_symbol_map)。"""
    c = (code or "").strip().upper()
    if "." in c:
        body, mkt = c.split(".", 1)
        if mkt == "HK" and body.isdigit():
            body = body.zfill(5)
        if mkt in _FUTU_MARKETS and body:
            return f"{mkt}.{body}"
    return c


async def _futu_symbol_map(codes: list[str]) -> dict[str, str]:
    """标准码 → futu 码。symbol_dict 已无 suffix: 优先用标准码段位,
    段位不可信时用 exchange_mic → exchange 表的 futu 后缀; 最后才段交换兜底。"""
    std = sorted({str(x or "").strip().upper() for x in codes} - {""})
    if not std:
        return {}
    out: dict[str, str] = {}
    try:
        from database import get_db
        from services.exchange_map import resolve_source_code
        db = await get_db()
        try:
            cur = await db.execute(
                "SELECT code, ticker, exchange_mic FROM symbol_dict WHERE UPPER(code) = ANY(?)", (std,))
            for code, ticker, mic in await cur.fetchall():
                c = str(code or "").strip().upper()
                ticker = str(ticker or "").strip().upper()
                mkt = c.rsplit(".", 1)[1].upper() if "." in c else ""
                if mkt not in _FUTU_MARKETS and mic:
                    mkt = str(await resolve_source_code(str(mic), "futu") or "").strip().upper()
                if c and ticker and mkt in _FUTU_MARKETS:
                    out[c] = f"{mkt}.{ticker}"
        finally:
            await db.close()
    except Exception as e:
        print(f"[futu] symbol_dict 码表查询失败(段交换兜底): {e}")
    for c in std:
        out.setdefault(c, _to_futu_code(c))        # 没登记/登记不可信 → 段交换
    return out


# ── 快照 ──────────────────────────────────────────────────────────────────
def _snapshot_sync(codes: list[str], cfg: dict, sym_map: dict[str, str] | None = None,
                   auth: tuple | None = None) -> Optional[list[dict]]:
    """批量快照(≤400/次, 自动分块)。失败返回 None(错误记 _last_error)。

    codes 是标准码(00700.HK); 请求体里换成 futu 码(sym_map), 响应码转回标准码再返回。
    auth: ("oauth", headers) 或 ("apikey", app_key, key_obj, algo) —— 鉴权在调用方(async)
    预解析; 签名模式的 body 逐块不同, 在此按块构造签名头。
    """
    global _last_error, _cooldown_until
    if time.time() < _cooldown_until:
        _last_error = "限流冷却中, 稍后再试"
        return None
    if not auth:
        _last_error = "未配置 futu OAuth(授权) 或 API Key 签名(AppKey+PEM 私钥)"
        return None
    sym_map = sym_map or {}

    out: list[dict] = []
    for i in range(0, len(codes), _BATCH_LIMIT):
        chunk = codes[i:i + _BATCH_LIMIT]
        body = json.dumps({"code_list": [sym_map.get(c, _to_futu_code(c)) for c in chunk]},
                          separators=(",", ":")).encode("utf-8")
        if auth[0] == "oauth":
            headers = auth[1]
        else:
            _, app_key, key_obj, algo = auth
            headers = _FA.build_auth_headers("POST", _SNAPSHOT_PATH, "", body,
                                             app_key, key_obj, algo)
        try:
            r = _session.post(cfg["host"] + _SNAPSHOT_PATH, data=body,
                              headers=headers, timeout=10)
            j = r.json()
        except Exception as e:
            _last_error = str(e)[:160]
            return None
        ret = j.get("ret_code")
        if ret != 0:
            _last_error = f"ret_code={ret}: {j.get('ret_msg', '')[:120]}"
            if ret == -12011:                       # 请求被限流
                _cooldown_until = time.time() + _COOLDOWN_ON_RATE_LIMIT
            return None
        rows = ((j.get("data") or {}).get("snapshot_list")) or []
        for it in rows:
            try:
                last = float(it.get("last_price") or 0)
                prev = float(it.get("prev_close_price") or 0)
                code = _std_code(it.get("code"))     # futu 码(HK.00700) → 标准码(00700.HK)
                if not last or not code:
                    continue
                out.append({
                    "code": code,
                    "name": str(it.get("sc_name") or it.get("tc_name") or it.get("name") or ""),
                    "price": last,
                    "prev_close": prev or None,
                    "change_pct": round((last - prev) / prev * 100, 3) if prev else None,
                    "open": float(it.get("open_price") or 0) or None,
                    "high": float(it.get("high_price") or 0) or None,
                    "low": float(it.get("low_price") or 0) or None,
                    "volume": float(it.get("volume") or 0),
                    "turnover": float(it.get("turnover") or 0),
                    "update_time": int(it.get("update_time") or 0),
                    "currency": _quote_currency(code),
                })
            except Exception:
                continue
    _last_error = ""
    return out or None


def _quote_time_bj(update_time_ms: int) -> str:
    """futu update_time 毫秒时间戳 → 北京时间 'YYYY-MM-DD HH:MM:SS'。"""
    if not update_time_ms:
        return ""
    try:
        dt = datetime.fromtimestamp(int(update_time_ms) / 1000, tz=ZoneInfo("UTC"))
        return dt.astimezone(ZoneInfo("Asia/Shanghai")).strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        return ""


def _quote_currency(std_code: str) -> str:
    """标准码 → 计价币种(HKD/JPY, 其余按 USD; A 股段位 SH/SZ 由上游 _norm_params 层不经过本源)。"""
    c = (std_code or "").strip().upper()
    if c.endswith(".HK"):
        return "HKD"
    if c.endswith(".JP"):
        return "JPY"
    return "USD"


async def snapshot_rows(codes: list[str]) -> list[QuoteRow]:
    """futu 报价源适配器: 标准码(00700.HK / SNDK.US) → 规范 QuoteRow。

    代码转换收在本模块: 请求前经 _futu_symbol_map(标准码段位+ticker 拼接,
    段交换兜底)翻成 futu 码, 响应码转回标准码 —— futu 码绝不落库。
    契约: 不抛异常 —— 未配置/鉴权失败/OpenAPI 报错/部分码无数据, 都表现为该码不在返回里,
    派发层据此把缺码交给链上的下一个源(兜底)。
    """
    clean = [str(c or "").strip().upper() for c in codes if str(c or "").strip()]
    if not clean:
        return []
    cfg = await futu_config()
    sym_map = await _futu_symbol_map(clean)
    auth = await _FA.auth_for("POST", _SNAPSHOT_PATH)
    if auth[0] is None:
        _last_error = auth[1]
        return []
    items = await asyncio.to_thread(_snapshot_sync, clean, cfg, sym_map, auth)
    if not items:
        return []
    out: list[QuoteRow] = []
    for it in items:
        try:
            code = str(it.get("code") or "").upper()
            if not code or not it.get("price"):
                continue
            mkt = _std_code(code).rsplit(".", 1)[-1] if "." in code else "US"
            out.append(QuoteRow(
                code=code, market=mkt,
                name=it.get("name") or "", price=float(it["price"]),
                open=it.get("open"), high=it.get("high"), low=it.get("low"),
                prev_close=it.get("prev_close"),
                volume=it.get("volume") or 0, amount=it.get("turnover") or 0,
                change_pct=it.get("change_pct"),
                currency=it.get("currency") or _quote_currency(code),
                quote_time=_quote_time_bj(it.get("update_time") or 0), source="futu"))
        except Exception:
            continue
    return out


class _FutuSource:
    name = "futu"
    asset_types = ("HK", "US")

    async def snapshot(self, codes: list[str]) -> list[QuoteRow]:
        return await snapshot_rows(codes)


SOURCE = _FutuSource()
