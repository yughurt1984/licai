"""理财助手 (licai) — 个人理财本地驾驶舱.

入口: python run.py → http://localhost:8888
"""
from __future__ import annotations
import asyncio
import os
import warnings
from contextlib import asynccontextmanager
import uvicorn
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

from database import init_db, get_config, set_config
from services import llm_client
from api.portfolio_routes import router as portfolio_router
from api.market_routes import router as market_router
from api.settings_routes import router as settings_router
from api.briefing_routes import router as briefing_router
from api.broker_routes import router as broker_router
from api.auth_routes import router as auth_router
from api.cash_routes import router as cash_router
from api.ledger_routes import router as ledger_router
from api.ws import router as ws_router, price_monitor_loop, backup_loop, briefing_loop, dividend_sync_loop

# macOS 系统 Python 3.9 用 LibreSSL 2.8.3, urllib3 v2 会嗷嗷叫。无害, 屏蔽
warnings.filterwarnings("ignore", message=".*OpenSSL.*", module="urllib3")

# 清掉所有代理 env, 避免 akshare / requests 走系统代理被 EM/Sina 拒
for _k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"):
    os.environ.pop(_k, None)

# 极简 .env 加载(不引第三方依赖): 只认 KEY=VALUE 行, 已在 os.environ 里的不覆盖。
# 用于扩展数据源凭证等 secrets —— .env 被 .gitignore 挡着, 不进库。
_envf = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.env")   # 部署配置(与 db.py 加载同一文件)
if os.path.exists(_envf):
    with open(_envf, encoding="utf-8") as _f:
        for _line in _f:
            _line = _line.strip()
            if not _line or _line.startswith("#") or "=" not in _line:
                continue
            _key, _val = _line.split("=", 1)
            _key, _val = _key.strip(), _val.strip().strip('"').strip("'")
            if _key and _key not in os.environ:
                os.environ[_key] = _val


@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    # 上一个进程留下的"在跑"的 agent 轮次: 进程一没那些 task 就不存在了, 留着 running
    # 会让界面一直转。标成 interrupted, 过程留着(不自动重跑 —— 重跑要再烧一遍 token)。
    try:
        from database import interrupt_running_ask_runs
        _n = await interrupt_running_ask_runs()
        if _n:
            print(f"[startup] 上次没跑完的 agent 轮次 {_n} 条, 已标记为中断")
    except Exception as e:
        print(f"[startup] 标记中断轮次失败: {e}")
    # 模型、代理、各数据源的已存配置。评测脚本也调这同一个函数, 两边才是同一套取数链路
    from services.startup_config import apply_saved_config
    await apply_saved_config()

    # 行情库(fx_daily)汇率缓存预热: 同步读路径(fx_rate_on 等)靠它零 IO 取 PG 数据
    try:
        from services import market_store
        await market_store.warm_fx_cache()
    except Exception as e:
        print(f"[startup] 汇率缓存预热失败(用磁盘/远端兜底): {e}")

    # 已实现事件全量重建(幂等): 加权平均口径的 realized_events 由流水重放生成,
    # 启动时逐用户逐标的重建 —— 覆盖部署迁移与任何手工修库, 写路径另有增量挂钩。
    try:
        from services.position_ledger import rebuild_all_realized_events
        _n = await rebuild_all_realized_events()
        if _n:
            print(f"[startup] 已实现事件重建完成: {_n} 个标的")
    except Exception as e:
        print(f"[startup] 已实现事件重建失败: {e}")

    # 汇率日度刷新(SAFE 中间价, 单源一天一个价): fx_daily 缺最新交易日才联网(一天最多一次),
    # 失败不影响启动 —— 当日统计沿用 PG/磁盘里最近已知值。此动作不受 quote_auto_fetch 门控:
    # 它是记账折算的数据底座, 启动后台抓一次即可, 页面路径仍零外网。
    try:
        from services.market_data import fx_refresh_if_stale
        _fx = await fx_refresh_if_stale()
        _fx_desc = ", ".join(f"{k}:{v}天" for k, v in sorted(_fx.items())[:6])
        print(f"[startup] 汇率中间价已入库({len(_fx)} 币种: {_fx_desc}{'…' if len(_fx) > 6 else ''})")
    except Exception as e:
        print(f"[startup] 汇率刷新失败(沿用现有数据): {e}")
    # logo 启动对账: 严格按持仓比对 market.logo_cache 状态机
    # (hit 回镜像 / miss 30 天内跳过 / miss 过期或无行联网重取 / stop 永久跳过)。
    # 放在行情对账之后, 失败不影响启动。
    try:
        from services.logostream import refresh_holdings_logos
        stats = await refresh_holdings_logos()
        print(f"[startup] logo 对账: {stats}")
    except Exception as e:
        print(f"[startup] logo 对账失败(不影响启动): {e}")

    # 飞书 webhook 是个人配置(PER_USER_KEYS): 不在启动时恢复, 由各后台循环在
    # run_as_user(uid) 里 feishu_notify.refresh_config() 按用户加载。
    # 后台任务分两类: 本地/PG 任务恒跑; 联网类(行情采集/预热/定时推送)只在
    # quote_auto_fetch=True(自动联网模式)时启动 —— 纯 PG 模式下数据由「手动刷新」
    # (POST /api/market/refresh)或日批量任务写入, 启动零外网、首页毫秒级。
    from services.market_data import quote_auto_fetch
    _tasks = [
        asyncio.create_task(price_monitor_loop()),
        asyncio.create_task(backup_loop()),
    ]
    # 早报循环依赖 news/fundamental_score(暂留), 仍按 quote_auto_fetch 门控
    if quote_auto_fetch():
        _tasks.append(asyncio.create_task(briefing_loop()))
        _tasks.append(asyncio.create_task(dividend_sync_loop()))   # 派息全自动落账(6h 一轮)
    else:
        print("[startup] 纯 PG 模式(quote_auto_fetch=false): 跳过联网后台任务(早报/派息同步)")
    print(f"全资产看板已启动: http://localhost:{os.environ.get('PORT', '8888')}")
    yield
    for _t in _tasks:
        _t.cancel()
    try:
        from services import market_store
        await market_store.close_pool()
    except Exception:
        pass


app = FastAPI(title="全资产看板", lifespan=lifespan)

from services.origin_guard import host_ok as _host_ok, LOCAL_HOSTS as _LOCAL_HOSTS
from services.context import set_current_user as _set_current_user

# /api 里不需要登录就能访问的路径(注册/登录本身、注册用的邮箱验证码, 以及给已开
# 标签页检测 bundle 版本的)。email-code 的 bind 用途在路由内部自行要求登录。
_AUTH_WHITELIST = {"/api/auth/login", "/api/auth/register", "/api/auth/email-code", "/api/app-version"}


async def _resolve_session_user(request):
    """cookie → 用户。有效返回 dict, 无效/缺失返回 None。"""
    token = request.cookies.get("licai_session") or ""
    if not token:
        return None
    from services import auth
    return await auth.resolve_session(token)


@app.middleware("http")
async def auth_gate(request, call_next):
    """多用户鉴权: /api/* 全部要有效会话(白名单除外), 校验通过把 user_id 注入上下文
    —— 之后所有 database.py 的用户数据 SQL 自动按该用户过滤。静态页面放行,
    前端启动时用 /api/auth/me 的结果决定渲染主界面还是登录页。"""
    from fastapi.responses import JSONResponse
    path = request.url.path
    if path.startswith("/api/"):
        user = await _resolve_session_user(request)
        if user is None and path not in _AUTH_WHITELIST:
            return JSONResponse({"detail": "未登录"}, status_code=401)
        _set_current_user(user["user_id"] if user else 0)
    return await call_next(request)


@app.middleware("http")
async def same_origin_only(request, call_next):
    """1) 所有请求的 Host 必须是本机名或 IP(防 DNS 重绑定);
    2) 改数据的请求只收本应用页面发来的: 浏览器里别的网站能悄悄朝 localhost 发无请求体的
    POST(不触发 CORS 预检), 比如批准一条待确认的画像。浏览器跨站请求一定带 Origin 或
    Sec-Fetch-Site, 据此判断; 两者都没有的(curl、本机脚本)照常放行。"""
    from urllib.parse import urlsplit
    from fastapi.responses import JSONResponse
    if not _host_ok(urlsplit("//" + request.headers.get("host", "")).hostname or ""):
        return JSONResponse({"detail": "Host 不在允许范围"}, status_code=403)
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        origin = request.headers.get("origin")
        if origin:
            o = urlsplit(origin)
            ok = o.netloc == request.headers.get("host", "") or (o.hostname or "") in _LOCAL_HOSTS
        else:
            ok = request.headers.get("sec-fetch-site", "same-origin") in ("same-origin", "none")
        if not ok:
            return JSONResponse({"detail": "跨站请求已拒绝"}, status_code=403)
    return await call_next(request)

# Mount static files (Vite build output)
app.mount("/assets", StaticFiles(directory="static/assets"), name="assets")

# Include routers
app.include_router(portfolio_router)
app.include_router(market_router)
app.include_router(settings_router)
app.include_router(briefing_router)
app.include_router(broker_router)
app.include_router(auth_router)
app.include_router(cash_router)
app.include_router(ledger_router)
app.include_router(ws_router)


@app.get("/")
async def index():
    # Never cache the entry HTML so SW updates / new bundle hashes are picked up
    return FileResponse(
        "static/index.html",
        headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
    )


@app.get("/api/app-version")
async def app_version():
    """当前 index.html 引用的 bundle 文件名。

    给已经开着的标签页判断"我这份 JS 是不是过期了"用: static/assets 从磁盘直接伺服,
    重新构建立刻生效, 但开着的页面不会自己换 bundle —— 旧 JS 对着新 API 跑出来的毛病
    最难查(界面上没有任何地方显示版本)。读不到就回空串, 让前端别乱报。
    """
    import re
    from pathlib import Path
    try:
        html = Path("static/index.html").read_text(encoding="utf-8")
        m = re.search(r'assets/(index-[A-Za-z0-9_\-]+\.js)', html)
        return {"bundle": m.group(1) if m else ""}
    except Exception:
        return {"bundle": ""}


@app.get("/sw.js")
async def sw_js():
    return FileResponse(
        "static/sw.js",
        media_type="application/javascript",
        headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
    )


# PWA files
@app.get("/manifest.json")
async def manifest():
    return FileResponse("static/manifest.json", media_type="application/manifest+json")

@app.get("/icon-192.svg")
async def icon192():
    return FileResponse("static/icon-192.svg", media_type="image/svg+xml")

@app.get("/icon-512.svg")
async def icon512():
    return FileResponse("static/icon-512.svg", media_type="image/svg+xml")


if __name__ == "__main__":
    uvicorn.run(
        "run:app",
        host=os.environ.get("HOST", "0.0.0.0"),
        port=int(os.environ.get("PORT", "8888")),
        reload=False,
    )
