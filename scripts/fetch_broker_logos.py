"""批量抓取券商 logo: 从目录表读官网域名, 走 Logo.dev API 取 PNG 存入 icons/brokers/。

用法: python scripts/fetch_broker_logos.py [--force] [--limit N]
  默认只抓还没有图片文件的券商; --force 全部重抓; --limit N 只处理前 N 个(调试用)。

数据源: broker_catalog.domain(部署人维护的官网域名) + config.env 的 LOGO_DEV_TOKEN
(logo.dev 的 publishable key)。只有目录行配了 domain 且 key 有效时才抓; 缺域名/抓不到的
跳过并列出 —— 手动放图到 icons/brokers/{券商名}.png 即可, 无需重启。
API: https://img.logo.dev/{domain}?token={key}&format=png&size=128&retina=true
返回即 PNG, 直接落盘, 不做格式转换。域名只传 hostname(不带协议/路径)。
"""
from __future__ import annotations

import asyncio
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

# import database 会经 db.py 把 config.env 的 LOGO_DEV_TOKEN 灌进 os.environ —— 必须在读 key 前

OUT_DIR = pathlib.Path(__file__).resolve().parent.parent / "icons" / "brokers"
HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124 Safari/537.36"}
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


async def fetch_one(name: str, domain: str, token: str, force: bool) -> str:
    target = OUT_DIR / f"{name}.png"
    if target.is_file() and not force:
        return "exists"
    import urllib.error
    import urllib.request

    def _get():
        url = (f"https://img.logo.dev/{domain}"
               f"?token={token}&format=png&size=128&retina=true")
        req = urllib.request.Request(url, headers=HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                data = resp.read()
                ctype = resp.headers.get("Content-Type", "")
        except urllib.error.HTTPError as e:
            return f"fail: HTTP {e.code}"
        if not data.startswith(PNG_MAGIC):
            return f"fail: 非 PNG ({ctype}, {len(data)}B)"
        if len(data) < 100:
            return f"fail: 图片过小 ({len(data)}B)"
        target.write_bytes(data)
        return "ok"

    return await asyncio.to_thread(_get)


async def main() -> None:
    args = sys.argv[1:]
    force = "--force" in args
    limit = None
    if "--limit" in args:
        try:
            limit = int(args[args.index("--limit") + 1])
        except (IndexError, ValueError):
            print("--limit 需要一个整数")
            return

    OUT_DIR.mkdir(parents=True, exist_ok=True)

    import os
    from database import get_db
    token = (os.environ.get("LOGO_DEV_TOKEN") or "").strip()
    if not token:
        print("LOGO_DEV_TOKEN 未配置(config.env), 不做任何抓取")
        return

    db = await get_db()
    try:
        cur = await db.execute(
            "SELECT name, domain FROM broker_catalog "
            "WHERE domain IS NOT NULL AND TRIM(domain) != '' ORDER BY sort ASC, name ASC")
        entries = [(r["name"], (r["domain"] or "").strip()) for r in await cur.fetchall()]
    finally:
        await db.close()

    if limit:
        entries = entries[:limit]
    if not entries:
        print("broker_catalog 里没有配 domain 的券商, 不做任何抓取")
        return

    results = {}
    for name, domain in entries:
        results[name] = await fetch_one(name, domain, token, force)

    ok = [n for n, r in results.items() if r in ("ok", "exists")]
    fails = [(n, r) for n, r in results.items() if r not in ("ok", "exists")]
    print(f"logo 完成: {len(ok)}/{len(entries)} (抓取成功 {sum(1 for r in results.values() if r == 'ok')})")
    if fails:
        print("以下抓取失败, 请手动放图到 icons/brokers/{券商名}.png:")
        for n, r in fails:
            print(f"  {n}: {r}")


if __name__ == "__main__":
    asyncio.run(main())
