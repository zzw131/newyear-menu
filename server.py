#!/usr/bin/env python3
"""2026 跨年食材名单 - 轻量 CRUD 服务（Python 标准库 + 本地 JSON 文件）

数据保护：
- 写操作在深拷贝上执行，原子落盘成功后才替换内存状态（失败不污染内存）
- 每次写入前自动滚动快照（保留最近 20 份），恢复备份前额外留档
- item.version + base_version 乐观锁，防止多人并发覆盖
- 全局 rev 供前端轮询感知变更
"""
import copy
import hashlib
import json
import os
import re
import sqlite3
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
DATA_DIR.mkdir(parents=True, exist_ok=True)
SNAP_DIR = DATA_DIR / "snapshots"
SNAP_DIR.mkdir(parents=True, exist_ok=True)
DATA_FILE = DATA_DIR / "menu.json"
DB_PATH = DATA_DIR / "menu.db"

CATEGORIES = ["烧烤", "火锅", "其他"]
DEFAULT_UNITS = ["份", "串", "盒", "袋", "斤", "个", "盘", "块", "把", "瓶", "杯", "锅"]
MAX_BODY = 1024 * 1024  # 1 MB
MAX_SNAPSHOTS = 20
MAX_RESTORE_SNAPSHOTS = 5
MAX_LOGS = 500
PRESENCE_TTL = 25  # 秒：超过该时间无心跳视为离线
PRESENCE_COLORS = [
    "#E16B5A", "#D99A3E", "#6E9C7B", "#5D8AA8", "#9B7BB5",
    "#C86A8E", "#7B8A5B", "#4E9A9A", "#B57A57", "#7A6FBF",
]

SEED_ITEMS = [
    ("肥牛", "火锅", "盒", "", ""),
    ("牛眼肉", "火锅", "盒", "", ""),
    ("羊卷", "火锅", "盒", "", ""),
    ("毛肚", "火锅", "盒", "", ""),
    ("宽粉", "火锅", "份", "", ""),
    ("金针菇", "火锅", "份", "", ""),
    ("午餐肉", "火锅", "盒", "", ""),
    ("平菇", "火锅", "份", "", ""),
    ("藕", "火锅", "斤", "", ""),
    ("豆腐", "火锅", "块", "", ""),
    ("牛筋丸", "火锅", "袋", "", ""),
    ("鱼豆腐", "火锅", "袋", "", ""),
    ("羊肉串", "烧烤", "串", "", ""),
    ("松针大油边", "烧烤", "串", "", ""),
    ("烤韭菜", "烧烤", "份", "", ""),
    ("烤鸡翅儿", "烧烤", "串", "", ""),
    ("清汤+麻辣锅底", "其他", "份", "", "锅底，来自清单中的「清汤+麻辣」"),
    ("蘸料", "其他", "份", "", "原清单仅列出标题，待补充具体蘸料"),
]

LOCK = threading.Lock()
DATA = None
PRESENCE_LOCK = threading.Lock()
PRESENCE = {}  # session_id -> {name, color, first_seen, last_seen}


class ApiError(Exception):
    def __init__(self, status, message, extra=None):
        super().__init__(message)
        self.status = status
        self.payload = {"error": message, **(extra or {})}


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def blank_data():
    return {"rev": 1, "next_id": 1, "next_log_id": 1, "items": [], "units": [], "logs": [], "seeded": False}


def save_to_file(draft):
    """原子落盘：写临时文件 → fsync → os.replace。失败时抛异常，不改动内存。"""
    body = json.dumps(draft, ensure_ascii=False, indent=2).encode("utf-8")
    tmp = DATA_FILE.with_suffix(".tmp")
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
    return body


def make_snapshot(reason="auto"):
    """写入前保留上一版 JSON 快照；before-restore 独立配额，不被日常写入冲掉。"""
    if not DATA_FILE.is_file():
        return
    try:
        ts = datetime.now().strftime("%Y%m%d-%H%M%S.%f")[:-3]
        rev = DATA.get("rev", 1) if DATA else 0
        target = SNAP_DIR / f"menu-rev{rev}-{ts}-{reason}.json"
        target.write_bytes(DATA_FILE.read_bytes())
        restore_snaps = sorted(
            (p for p in SNAP_DIR.glob("menu-rev*.json") if p.name.endswith("-before-restore.json")),
            key=lambda p: p.stat().st_mtime,
        )
        for old in restore_snaps[:-MAX_RESTORE_SNAPSHOTS]:
            old.unlink(missing_ok=True)
        auto_snaps = sorted(
            (p for p in SNAP_DIR.glob("menu-rev*.json") if not p.name.endswith("-before-restore.json")),
            key=lambda p: p.stat().st_mtime,
        )
        for old in auto_snaps[:-MAX_SNAPSHOTS]:
            old.unlink(missing_ok=True)
    except OSError:
        pass  # 快照失败不阻塞主写入


def commit(fn, reason="auto"):
    """事务式提交：fn(draft) 返回 (status, payload)；只有落盘成功才替换 DATA。"""
    global DATA
    with LOCK:
        draft = copy.deepcopy(DATA)
        status, payload = fn(draft)
        draft["rev"] = draft.get("rev", 0) + 1
        make_snapshot(reason)
        save_to_file(draft)
        DATA = draft
        return status, payload


def seed_data(d):
    ts = now()
    for idx, (name, category, unit, qty, note) in enumerate(SEED_ITEMS):
        d["items"].append({
            "id": d["next_id"], "name": name, "category": category,
            "unit": unit, "qty": qty, "note": note, "ready": False,
            "sort_order": idx, "editor": "初始清单", "version": 1,
            "created_at": ts, "updated_at": ts,
        })
        d["next_id"] += 1
    for unit in DEFAULT_UNITS:
        if unit not in d["units"]:
            d["units"].append(unit)
    add_log(d, "系统", "初始化", "2026 跨年食材名单", f"导入初始食材 {len(SEED_ITEMS)} 项", ts)
    d["seeded"] = True


def migrate_from_sqlite(d):
    """旧版 SQLite 数据平滑迁移到 JSON，不丢已有内容。"""
    if not DB_PATH.is_file():
        return False
    try:
        conn = sqlite3.connect(DB_PATH, timeout=5)
        conn.row_factory = sqlite3.Row
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(items)").fetchall()}
        editor_col = "editor" if "editor" in cols else "''"
        for r in conn.execute(
            f"SELECT id, name, category, unit, qty, note, ready, sort_order, "
            f"{editor_col} AS editor, created_at, updated_at FROM items ORDER BY sort_order, id"
        ).fetchall():
            d["items"].append({
                "id": r["id"], "name": r["name"], "category": r["category"],
                "unit": r["unit"] or "", "qty": r["qty"] or "", "note": r["note"] or "",
                "ready": bool(r["ready"]), "sort_order": r["sort_order"] or 0,
                "editor": r["editor"] or "", "version": 1,
                "created_at": r["created_at"], "updated_at": r["updated_at"],
            })
            d["next_id"] = max(d["next_id"], r["id"] + 1)
        for r in conn.execute("SELECT name FROM units ORDER BY id").fetchall():
            if r["name"] not in d["units"]:
                d["units"].append(r["name"])
        for r in conn.execute("SELECT * FROM logs ORDER BY id").fetchall():
            d["logs"].append({
                "id": r["id"], "editor": r["editor"], "action": r["action"],
                "target": r["target"], "detail": r["detail"], "created_at": r["created_at"],
            })
            d["next_log_id"] = max(d["next_log_id"], r["id"] + 1)
        seeded = conn.execute("SELECT value FROM meta WHERE key='seeded'").fetchone()
        d["seeded"] = bool(seeded)
        conn.close()
        return True
    except (sqlite3.Error, OSError):
        return False


def init_data():
    global DATA
    DATA = blank_data()
    if DATA_FILE.is_file():
        try:
            loaded = json.loads(DATA_FILE.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and isinstance(loaded.get("items"), list):
                DATA.update(loaded)
        except (OSError, ValueError):
            DATA = blank_data()
    elif migrate_from_sqlite(DATA):
        pass
    if not DATA["seeded"] and not DATA["items"]:
        seed_data(DATA)
    else:
        DATA["seeded"] = True
    for idx, it in enumerate(DATA["items"]):
        # 旧数据（含从线上 /api/state 回填的种子数据）可能缺少字段，统一补齐避免导出/渲染取键报错
        it.setdefault("version", 1)
        it.setdefault("name", "")
        it.setdefault("category", CATEGORIES[0])
        it.setdefault("unit", "")
        it.setdefault("qty", "")
        it.setdefault("note", "")
        it.setdefault("ready", False)
        it.setdefault("sort_order", idx)
        it.setdefault("editor", "")
        it.setdefault("created_at", "")
        it.setdefault("updated_at", "")
    for log in DATA["logs"]:
        log.setdefault("editor", "")
        log.setdefault("action", "")
        log.setdefault("target", "")
        log.setdefault("detail", "")
        log.setdefault("created_at", "")
    DATA["rev"] = max(int(DATA.get("rev", 1)), 1)
    DATA["next_id"] = max(DATA["next_id"], max((i["id"] for i in DATA["items"]), default=0) + 1)
    DATA["next_log_id"] = max(DATA["next_log_id"], max((l["id"] for l in DATA["logs"]), default=0) + 1)
    save_to_file(DATA)


def clean_text(value, max_len=100):
    if value is None:
        return ""
    return str(value).strip()[:max_len]


def editor_of(body):
    return clean_text(body.get("editor"), 30) or "未署名"


def clean_category(value):
    value = clean_text(value, 20)
    return value if value in CATEGORIES else "其他"


def add_log(d, editor, action, target="", detail="", ts=None):
    d["logs"].append({
        "id": d["next_log_id"],
        "editor": clean_text(editor, 30) or "未署名",
        "action": clean_text(action, 30),
        "target": clean_text(target, 120),
        "detail": clean_text(detail, 300),
        "created_at": ts or now(),
    })
    d["next_log_id"] += 1
    if len(d["logs"]) > MAX_LOGS:
        d["logs"] = d["logs"][-MAX_LOGS:]


def add_unit(d, name):
    name = clean_text(name, 20)
    if name and name not in d["units"]:
        d["units"].append(name)
        return True
    return False


def next_order(d):
    return max((i.get("sort_order", 0) for i in d["items"]), default=-1) + 1


def presence_color(name):
    h = int.from_bytes(hashlib.md5(name.encode("utf-8")).digest()[:4], "big")
    return PRESENCE_COLORS[h % len(PRESENCE_COLORS)]


def pick_free_color():
    """优先分配当前在线未使用的颜色，保证前 N 位协作者颜色互不相同。"""
    used = {p["color"] for p in PRESENCE.values()}
    for color in PRESENCE_COLORS:
        if color not in used:
            return color
    return None


def active_presence():
    """清理超时会话，按姓名合并多设备，返回稳定排序的在线名单。"""
    now_ts = time.time()
    with PRESENCE_LOCK:
        for sid in list(PRESENCE):
            if now_ts - PRESENCE[sid]["last_seen"] > PRESENCE_TTL:
                PRESENCE.pop(sid, None)
        by_name = {}
        for sid, info in PRESENCE.items():
            name = info["name"]
            if name not in by_name or info["last_seen"] > by_name[name]["last_seen"]:
                by_name[name] = dict(info)
        return sorted(by_name.values(), key=lambda p: (p["first_seen"], p["name"]))


def touch_presence(session_id, name, leave=False):
    sid = clean_text(session_id, 64)
    name = clean_text(name, 30) or "未署名"
    now_ts = time.time()
    with PRESENCE_LOCK:
        if leave:
            if sid:
                PRESENCE.pop(sid, None)
        elif sid:
            prev = PRESENCE.get(sid)
            color = (prev or {}).get("color") or pick_free_color() or presence_color(name)
            PRESENCE[sid] = {
                "name": name,
                "color": color,
                "first_seen": prev["first_seen"] if prev else now_ts,
                "last_seen": now_ts,
            }
    return active_presence()


def get_state(d):
    items = sorted(d["items"], key=lambda i: (i.get("sort_order", 0), i["id"]))
    logs = sorted(d["logs"], key=lambda l: l["id"], reverse=True)[:100]
    return {
        "items": items, "units": list(d["units"]), "logs": logs,
        "categories": CATEGORIES, "rev": d.get("rev", 1),
        "presence": active_presence(),
    }


def read_json_body(handler):
    length = int(handler.headers.get("Content-Length") or 0)
    if length < 0:
        raise ApiError(400, "请求长度无效")
    if length > MAX_BODY:
        # 先排空请求体，避免客户端 BrokenPipe 而收不到 413 响应
        remaining = min(length, MAX_BODY * 4)
        while remaining > 0:
            chunk = handler.rfile.read(min(remaining, 65536))
            if not chunk:
                break
            remaining -= len(chunk)
        raise ApiError(413, "请求内容过大，请减少批量数量")
    if length == 0:
        return {}
    raw = handler.rfile.read(length)
    if len(raw) > MAX_BODY:
        raise ApiError(413, "请求内容过大，请减少批量数量")
    try:
        data = json.loads(raw.decode("utf-8"))
        return data if isinstance(data, dict) else {}
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ApiError(400, "请求内容不是合法 JSON")


class Handler(BaseHTTPRequestHandler):
    server_version = "NewYearMenu/1.0"

    def log_message(self, fmt, *args):
        pass

    def send_error(self, code, message=None, explain=None):
        if code == 501:
            body = json.dumps({"error": "不支持的请求方法"}, ensure_ascii=False).encode("utf-8")
            self.send_response(405)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Allow", "GET, POST, PUT, DELETE")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        super().send_error(code, message, explain)

    def send_json(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_file(self, filename, content_type):
        path = BASE_DIR / filename
        if not path.is_file():
            return self.send_json({"error": "文件不存在"}, 404)
        body = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def run_write(self, fn, reason="auto"):
        try:
            status, payload = commit(fn, reason)
            return self.send_json(payload, status)
        except ApiError as exc:
            return self.send_json(exc.payload, exc.status)
        except OSError as exc:
            # 落盘失败：内存未被修改，用户看到明确错误而非脏数据
            return self.send_json({"error": f"保存失败，未写入任何改动：{exc.strerror or '磁盘错误'}"}, 500)

    def do_GET(self):
        path = urlparse(self.path).path
        if path in ("/", "/index.html"):
            return self.send_file("index.html", "text/html; charset=utf-8")
        if path == "/app.js":
            return self.send_file("app.js", "application/javascript; charset=utf-8")
        if path == "/style.css":
            return self.send_file("style.css", "text/css; charset=utf-8")
        if re.fullmatch(r"/assets/[A-Za-z0-9_.-]+\.(png|jpg|jpeg|webp|svg|ico)", path):
            return self.send_file(path.lstrip("/"), {
                "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
                "webp": "image/webp", "svg": "image/svg+xml", "ico": "image/x-icon",
            }[path.rsplit(".", 1)[1].lower()])
        if path == "/api/state":
            with LOCK:
                return self.send_json(get_state(DATA))
        if path == "/api/presence":
            return self.send_json({"people": active_presence()})
        if path == "/api/logs":
            with LOCK:
                return self.send_json({"logs": sorted(DATA["logs"], key=lambda l: l["id"], reverse=True)})
        if path == "/api/backup":
            with LOCK:
                return self.send_json({
                    "items": list(DATA["items"]), "units": list(DATA["units"]),
                    "logs": list(DATA["logs"]), "rev": DATA.get("rev", 1),
                })
        self.send_json({"error": "未找到接口"}, 404)

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            body = read_json_body(self)
        except ApiError as exc:
            return self.send_json(exc.payload, exc.status)

        if path == "/api/presence":
            people = touch_presence(body.get("session_id"), body.get("name"), bool(body.get("leave")))
            return self.send_json({"people": people})

        if path == "/api/items":
            def op(d):
                name = clean_text(body.get("name"), 60)
                if not name:
                    raise ApiError(400, "食材名称不能为空")
                unit = clean_text(body.get("unit"), 20)
                category = clean_category(body.get("category"))
                qty = clean_text(body.get("qty"), 30)
                note = clean_text(body.get("note"), 200)
                editor = editor_of(body)
                ts = now()
                if unit:
                    add_unit(d, unit)
                item = {
                    "id": d["next_id"], "name": name, "category": category,
                    "unit": unit, "qty": qty, "note": note,
                    "ready": bool(body.get("ready")), "sort_order": next_order(d),
                    "editor": editor, "version": 1, "created_at": ts, "updated_at": ts,
                }
                d["next_id"] += 1
                d["items"].append(item)
                add_log(d, editor, "新增", f"[{category}] {name}",
                        " / ".join(x for x in [f"单位:{unit}" if unit else "", f"数量:{qty}" if qty else "",
                                              f"备注:{note}" if note else ""] if x), ts)
                return 201, {"item": item}
            return self.run_write(op)

        if path == "/api/items/batch":
            def op(d):
                names_raw = body.get("names")
                if isinstance(names_raw, str):
                    names = [n.strip() for n in re.split(r"[\s,，、;；\n\r]+", names_raw) if n.strip()]
                elif isinstance(names_raw, list):
                    names = [clean_text(n, 60) for n in names_raw if clean_text(n, 60)]
                else:
                    names = []
                if not names:
                    raise ApiError(400, "请至少输入一个食材名称")
                category = clean_category(body.get("category"))
                unit = clean_text(body.get("unit"), 20)
                editor = editor_of(body)
                ts = now()
                if unit:
                    add_unit(d, unit)
                order = next_order(d)
                added = []
                for name in names[:200]:
                    item = {
                        "id": d["next_id"], "name": name[:60], "category": category,
                        "unit": unit, "qty": "", "note": "", "ready": False,
                        "sort_order": order, "editor": editor, "version": 1,
                        "created_at": ts, "updated_at": ts,
                    }
                    d["items"].append(item)
                    added.append(item["id"])
                    d["next_id"] += 1
                    order += 1
                add_log(d, editor, "批量添加", f"[{category}] {len(added)} 项",
                        "、".join(clean_text(n, 60) for n in names[:200])[:300], ts)
                return 201, {"added": len(added), "ids": added}
            return self.run_write(op)

        if path == "/api/units":
            def op(d):
                name = clean_text(body.get("name"), 20)
                if not name:
                    raise ApiError(400, "单位名称不能为空")
                if add_unit(d, name):
                    add_log(d, editor_of(body), "新增单位", name, "", now())
                return 201, get_state(d)
            return self.run_write(op)

        if path == "/api/restore":
            def op(d):
                items = body.get("items")
                if not isinstance(items, list):
                    raise ApiError(400, "备份格式不正确")
                if not items:
                    raise ApiError(400, "备份内容为空，已拒绝恢复以免清空全部食材")
                if body.get("confirm") is not True:
                    raise ApiError(400, "恢复备份需要明确确认")
                editor = editor_of(body)
                ts = now()
                used_ids = set()
                restored = []
                for idx, it in enumerate(items[:500]):
                    if not isinstance(it, dict):
                        continue
                    name = clean_text(it.get("name"), 60)
                    if not name:
                        continue
                    unit = clean_text(it.get("unit"), 20)
                    if unit:
                        add_unit(d, unit)
                    # 尽量保留原 id，避免其他已打开页面基于旧 id 的操作错乱
                    old_id = it.get("id")
                    if isinstance(old_id, int) and old_id > 0 and old_id not in used_ids:
                        iid = old_id
                    else:
                        iid = d["next_id"]
                    used_ids.add(iid)
                    d["next_id"] = max(d["next_id"], iid + 1)
                    restored.append({
                        "id": iid, "name": name,
                        "category": clean_category(it.get("category")),
                        "unit": unit, "qty": clean_text(it.get("qty"), 30),
                        "note": clean_text(it.get("note"), 200),
                        "ready": bool(it.get("ready")), "sort_order": idx,
                        "editor": clean_text(it.get("editor"), 30) or editor,
                        "version": max(int(it.get("version") or 1), 1) + 1,
                        "created_at": clean_text(it.get("created_at"), 40) or ts,
                        "updated_at": ts,
                    })
                if not restored:
                    raise ApiError(400, "备份中没有有效食材，已拒绝恢复")
                d["items"] = restored
                units = body.get("units")
                if isinstance(units, list):
                    for u in units[:200]:
                        add_unit(d, u)
                add_log(d, editor, "恢复备份", f"共 {len(restored)} 项", "", ts)
                d["seeded"] = True
                return 200, get_state(d)
            return self.run_write(op, reason="before-restore")

        self.send_json({"error": "未找到接口"}, 404)

    def do_PUT(self):
        path = urlparse(self.path).path
        match = re.fullmatch(r"/api/items/(\d+)", path)
        if not match:
            return self.send_json({"error": "未找到接口"}, 404)
        item_id = int(match.group(1))
        try:
            body = read_json_body(self)
        except ApiError as exc:
            return self.send_json(exc.payload, exc.status)

        def op(d):
            existing = next((i for i in d["items"] if i["id"] == item_id), None)
            if not existing:
                raise ApiError(404, "食材不存在，可能已被他人删除")
            base_version = body.get("base_version")
            if base_version is not None:
                try:
                    base_version = int(base_version)
                except (TypeError, ValueError):
                    base_version = None
                if base_version is not None and base_version != existing.get("version", 1):
                    raise ApiError(409, "该食材已被他人修改，请刷新后重试", {"conflict": existing})
            snapshot = dict(existing)
            fields = dict(existing)
            labels = {"name": "名称", "category": "分类", "unit": "单位", "qty": "数量", "note": "备注", "ready": "已准备好"}
            diffs = []
            for key in labels:
                if key in body:
                    val = clean_text(body.get(key), 60 if key == "name" else 200)
                    if key == "category":
                        val = clean_category(val)
                    elif key == "ready":
                        val = bool(body.get(key))
                    fields[key] = val
                    if fields[key] != snapshot[key]:
                        old_v = snapshot[key]
                        new_v = fields[key]
                        old_s = ("是" if old_v else "否") if key == "ready" else (old_v or "空")
                        new_s = ("是" if new_v else "否") if key == "ready" else (new_v or "空")
                        diffs.append(f"{labels[key]}：{old_s} → {new_s}")
            if not fields["name"]:
                raise ApiError(400, "食材名称不能为空")
            editor = editor_of(body)
            ts = now()
            if fields["unit"]:
                add_unit(d, fields["unit"])
            existing.update(fields)
            existing["editor"] = editor
            existing["version"] = existing.get("version", 1) + 1
            existing["updated_at"] = ts
            if diffs:
                only_ready = len(diffs) == 1 and diffs[0].startswith("已准备好")
                action = ("标记已准备好" if fields["ready"] else "取消已准备好") if only_ready else "编辑"
                add_log(d, editor, action, f"[{fields['category']}] {fields['name']}", "；".join(diffs), ts)
            return 200, {"item": existing}
        return self.run_write(op)

    def do_DELETE(self):
        path = urlparse(self.path).path
        match = re.fullmatch(r"/api/items/(\d+)", path)
        if match:
            iid = int(match.group(1))
            try:
                body = read_json_body(self)
            except ApiError as exc:
                return self.send_json(exc.payload, exc.status)

            def op(d):
                existing = next((i for i in d["items"] if i["id"] == iid), None)
                if not existing:
                    raise ApiError(404, "食材不存在，可能已被他人删除")
                base_version = body.get("base_version")
                if base_version is not None:
                    try:
                        base_version = int(base_version)
                    except (TypeError, ValueError):
                        base_version = None
                    if base_version is not None and base_version != existing.get("version", 1):
                        raise ApiError(409, "该食材已被他人修改，请刷新后重试", {"conflict": existing})
                d["items"].remove(existing)
                add_log(d, editor_of(body), "删除", f"[{existing['category']}] {existing['name']}")
                return 200, {"ok": True}
            return self.run_write(op)

        match = re.fullmatch(r"/api/units/(.+)", path)
        if match:
            key = unquote(match.group(1))
            try:
                body = read_json_body(self)
            except ApiError as exc:
                return self.send_json(exc.payload, exc.status)

            def op(d):
                if key in d["units"]:
                    d["units"].remove(key)
                    add_log(d, editor_of(body), "删除单位", key)
                return 200, get_state(d)
            return self.run_write(op)

        self.send_json({"error": "未找到接口"}, 404)


def main():
    init_data()
    port = int(os.environ.get("PORT", "3000"))
    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    server.daemon_threads = True
    print(f"Menu app listening on 0.0.0.0:{port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
