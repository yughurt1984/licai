"""券商目录种子: 读同目录 seed_broker_catalog.json, upsert 到 broker_catalog 表。

用法: python scripts/seed_broker_catalog.py
JSON 文件是唯一真源 —— 重跑会覆盖同名行(含手工改库的); 增删券商/改标准费率
改 JSON 后重跑本脚本即可, 无需重启服务(前端下次拉 /api/brokers/catalog 即生效)。
"""
from __future__ import annotations

import asyncio
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

from database import upsert_broker_catalog, init_db


async def main() -> None:
    # 目录表若还没建(新部署/服务未重启过), 先幂等建表 —— 脚本不依赖服务重启顺序
    await init_db()
    f = pathlib.Path(__file__).with_name("seed_broker_catalog.json")
    data = json.loads(f.read_text(encoding="utf-8"))
    entries = data.get("entries") or []
    if not entries:
        print("seed_broker_catalog.json 里没有 entries, 什么都不做")
        return
    for e in entries:
        name = (e.get("name") or "").strip()
        if not name:
            continue
        await upsert_broker_catalog(
            name,
            categories=e.get("categories", "stock"),
            fee_templates=e.get("fee_templates"),
            is_active=int(e.get("is_active", 1)),
            sort=int(e.get("sort", 100)),
            domain=e.get("domain", ""),
        )
    print(f"broker_catalog: 已写入 {len(entries)} 条(name 唯一, 同名覆盖)")


if __name__ == "__main__":
    asyncio.run(main())
