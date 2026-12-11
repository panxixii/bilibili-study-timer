"""Local focus-tracker ingestion and time-range queries for browser visits."""

import math
import re
import time
from contextlib import closing
from urllib.parse import urlsplit, urlunsplit


def collector_request(headers):
    # A website cannot set this header without a successful CORS preflight.
    origin = headers.get("Origin")
    return (
        re.fullmatch(r"127\.0\.0\.1(?::[0-9]+)?", headers.get("Host", "")) is not None
        and headers.get("X-Focus-Tracker-Collector") == "1"
        and headers.get_content_type() == "application/json"
        and (origin is None or re.fullmatch(r"(?:moz|chrome)-extension://[a-z0-9-]+", origin) is not None)
    )


def ensure_schema(con):
    con.execute("""
        CREATE TABLE IF NOT EXISTS browser_activity (
            id TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT NOT NULL,
            start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL)
    """)
    con.execute("CREATE INDEX IF NOT EXISTS idx_browser_activity_end ON browser_activity(end_ms)")


def ingest(connect, body):
    segments = body.get("segments")
    if not isinstance(segments, list) or not 1 <= len(segments) <= 20:
        raise ValueError("segments 须包含 1 到 20 条浏览时段")

    now_ms = int(time.time() * 1000)
    cutoff = now_ms - 7 * 24 * 60 * 60 * 1000
    rows = []
    for segment in segments:
        if not isinstance(segment, dict):
            raise ValueError("浏览时段须为 JSON 对象")
        key, url, title, start, end = (segment.get(field) for field in ("id", "url", "title", "start_ms", "end_ms"))
        if not isinstance(key, str) or not re.fullmatch(r"[0-9a-f-]{36}", key):
            raise ValueError("无效的浏览时段 ID")
        if type(start) is not int or type(end) is not int or not 0 < end - start <= 75_000:
            raise ValueError("无效的浏览时段起止时间")
        if not isinstance(url, str) or len(url) > 1024 or not isinstance(title, str) or len(title) > 200:
            raise ValueError("无效的浏览地址或标题")
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None:
            raise ValueError("仅接受 HTTP(S) 网页")
        if cutoff <= end <= now_ms + 5000:
            clean_url = urlunsplit((parts.scheme, parts.netloc, parts.path or "/", "", ""))
            title = title.encode("utf-8", "replace").decode("utf-8")
            rows.append((key, clean_url, " ".join(title.split()), start, end))

    with closing(connect()) as con, con:
        ensure_schema(con)
        con.executemany("INSERT INTO browser_activity VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING", rows)
    return {"ok": True}


def summarize(connect, bounds, query):
    timer_id = None
    with closing(connect()) as con:
        if "timer_id" in query:
            if {"from", "to", "day"} & query.keys():
                raise ValueError("timer_id 须单独指定时间范围")
            timer_id = int(query["timer_id"])
            timer = con.execute("SELECT start, end FROM timers WHERE id = ? AND kind = 'pomodoro'", (timer_id,)).fetchone()
            if timer is None:
                return 404, {"error": "未找到该番茄"}
            start, end = timer
        else:
            start, end = bounds(query)
        if not (math.isfinite(start) and math.isfinite(end) and 0 <= start <= end):
            raise ValueError("无效的查询时间范围")
        t0, t1 = start * 1000, end * 1000
        if not (math.isfinite(t0) and math.isfinite(t1)):
            raise ValueError("无效的查询时间范围")
        ensure_schema(con)
        rows = con.execute("""
            SELECT url, title, MAX(start_ms, ?), MIN(end_ms, ?)
            FROM browser_activity WHERE end_ms > ? AND start_ms < ? ORDER BY start_ms, end_ms
        """, (t0, t1, t0, t1)).fetchall()

    pages = {}
    for url, title, first, last in rows:
        if last <= first:
            continue
        page = pages.setdefault(url, {"url": url, "title": "", "milliseconds": 0, "visits": 0,
                                      "first_ms": first, "last_ms": first})
        previous = page["last_ms"]
        if not page["visits"] or first > previous:
            page["visits"] += 1
        if title and (last >= previous or not page["title"]):
            page["title"] = title
        page["milliseconds"] += max(0, last - max(first, previous))
        page["last_ms"] = max(last, previous)

    minimum = max(0, float(query.get("min_seconds", 0))) * 1000
    limit = max(1, min(500, int(query.get("limit", 120))))
    items = sorted(pages.values(), key=lambda page: (-page["milliseconds"], page["url"]))
    total_ms = sum(page["milliseconds"] for page in items)
    items = [page for page in items if page["milliseconds"] >= minimum][:limit]
    for page in items:
        page["seconds"] = round(page.pop("milliseconds") / 1000, 3)
        page["first_ts"] = page.pop("first_ms") / 1000
        page["last_ts"] = page.pop("last_ms") / 1000
    return 200, {"from": start, "to": end, "timer_id": timer_id, "seconds": round(total_ms / 1000, 3),
                 "page_count": len(items), "pages": items}
