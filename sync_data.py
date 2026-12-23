#!/usr/bin/env python3
"""部署前同步线上数据到本地 data/menu.json，避免重新发布会覆盖云端清单。

用法：python3 sync_data.py <线上地址> <sharecode> [--dry-run] [--allow-empty]
例：  python3 sync_data.py https://example.app.workbuddy.host IAWGWRS7XU

兼容策略：优先 /api/backup（新版，含 logs/units），失败自动回退 /api/state（旧版）。
任何接口都不可用时直接报错退出，绝不覆盖本地数据。
"""
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DATA_FILE = BASE_DIR / "data" / "menu.json"


def fetch_json(url):
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    if not isinstance(payload, dict) or not isinstance(payload.get("items"), list):
        raise RuntimeError("线上返回格式不正确")
    return payload


def fetch_remote(base, code):
    sep = "&" if "?" in base else "?"
    errors = []
    for endpoint in ("/api/backup", "/api/state"):
        url = f"{base}{endpoint}{sep}sharecode={code}"
        try:
            payload = fetch_json(url)
            return payload, endpoint
        except (urllib.error.URLError, OSError, ValueError, RuntimeError) as exc:
            errors.append(f"{endpoint}: {exc}")
    raise RuntimeError("线上数据拉取失败，已中止同步（本地数据未改动）：" + "；".join(errors))


def normalize(payload):
    items = [i for i in payload["items"] if isinstance(i, dict) and i.get("name")]
    units = [u for u in payload.get("units", []) if isinstance(u, str)] if isinstance(payload.get("units"), list) else []
    logs = [l for l in payload.get("logs", []) if isinstance(l, dict)] if isinstance(payload.get("logs"), list) else []
    try:
        rev = max(int(payload.get("rev") or 1), 1)
    except (TypeError, ValueError):
        rev = 1
    try:
        next_id = max([int(i.get("id", 0)) for i in items] + [1]) + 1
    except (TypeError, ValueError):
        next_id = len(items) + 1
    try:
        next_log_id = max([int(l.get("id", 0)) for l in logs] + [1]) + 1
    except (TypeError, ValueError):
        next_log_id = len(logs) + 1
    return {
        "rev": rev,
        "next_id": next_id,
        "next_log_id": next_log_id,
        "items": items,
        "units": units,
        "logs": logs,
        "seeded": True,
    }


def main():
    args = sys.argv[1:]
    dry_run = "--dry-run" in args
    allow_empty = "--allow-empty" in args
    positional = [a for a in args if not a.startswith("--")]
    if len(positional) < 2:
        print("用法: python3 sync_data.py <线上地址> <sharecode> [--dry-run] [--allow-empty]", file=sys.stderr)
        sys.exit(1)
    base = positional[0].rstrip("/")
    code = positional[1]

    payload, endpoint = fetch_remote(base, code)
    draft = normalize(payload)
    summary = (f"来源 {endpoint}：{len(draft['items'])} 项食材、{len(draft['units'])} 个单位、"
               f"{len(draft['logs'])} 条日志、rev={draft['rev']}")
    if not draft["items"] and not allow_empty:
        raise RuntimeError("线上食材为空，已中止同步以防误覆盖本地；确认要清空请加 --allow-empty")
    if dry_run:
        print("[dry-run] " + summary + "（未写入本地）")
        return

    DATA_FILE.parent.mkdir(parents=True, exist_ok=True)
    if DATA_FILE.is_file():
        backup = DATA_FILE.with_name("menu.before-sync.json")
        backup.write_bytes(DATA_FILE.read_bytes())

    tmp = DATA_FILE.with_suffix(".tmp")
    body = json.dumps(draft, ensure_ascii=False, indent=2).encode("utf-8")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(body)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, DATA_FILE)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise

    # 同步成功校验：复读落盘文件，确认条目数一致
    verify = json.loads(DATA_FILE.read_text(encoding="utf-8"))
    if len(verify.get("items", [])) != len(draft["items"]):
        raise RuntimeError("同步校验失败：落盘条目数与线上不一致")
    print("已同步线上到本地 " + str(DATA_FILE) + "｜" + summary)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
