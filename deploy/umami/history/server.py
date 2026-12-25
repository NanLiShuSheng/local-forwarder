#!/usr/bin/env python3
"""Local-only Umami activity history browser keyed by anonymous install ID."""

from __future__ import annotations

import html
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.parse
import uuid
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable
from zoneinfo import ZoneInfo

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 3001
DEFAULT_DEPLOY_ROOT = "/srv/local-forwarder-umami"
DEFAULT_WEBSITE_NAME = "Local Forwarder"
DEFAULT_TIMEZONE = "Asia/Shanghai"
DEFAULT_BASE_PATH = "/activity-history"
SQL_TIMEOUT_SECONDS = 30
MAX_SEARCH_LENGTH = 200
MAX_QUERY_BYTES = 16 * 1024

EVENT_TYPE_LABELS = {1: "页面", 2: "事件"}
RESULT_LABELS = {"success": "成功", "failure": "失败", "canceled": "已取消"}


class HistoryQueryError(RuntimeError):
    """Raised when PostgreSQL cannot serve the read-only history query."""


def sql_literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def normalize_uuid(value: str | None) -> str | None:
    if not value:
        return None
    try:
        return str(uuid.UUID(value.strip()))
    except (AttributeError, ValueError):
        return None


def version_sort_key(value: str) -> tuple[tuple[int, Any], ...]:
    parts: list[tuple[int, Any]] = []
    for part in re.split(r"(\d+)", value):
        if not part:
            continue
        parts.append((0, int(part)) if part.isdigit() else (1, part.lower()))
    return tuple(parts)


def sort_versions(values: list[Any]) -> list[str]:
    unique = {str(value) for value in values if value is not None and str(value).strip()}
    return sorted(unique, key=lambda value: (version_sort_key(value), value))


def parse_timestamp(value: Any, tz: ZoneInfo) -> datetime | None:
    if not value:
        return None
    if isinstance(value, datetime):
        parsed = value
    else:
        try:
            parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except ValueError:
            return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(tz)


def localize_timestamp(value: Any, tz: ZoneInfo) -> str | None:
    parsed = parse_timestamp(value, tz)
    if parsed is None:
        return None
    return parsed.isoformat(timespec="milliseconds")


def display_timestamp(value: Any, tz: ZoneInfo, *, include_date: bool = True) -> str:
    parsed = parse_timestamp(value, tz)
    if parsed is None:
        return "—"
    return parsed.strftime("%Y-%m-%d %H:%M:%S" if include_date else "%H:%M:%S")


def build_list_sql(website_name: str) -> str:
    name = sql_literal(website_name)
    return f"""
WITH scoped_website AS (
  SELECT website_id, name
  FROM website
  WHERE name = {name}
  ORDER BY created_at, website_id
  LIMIT 1
),
ids AS (
  SELECT
    s.distinct_id,
    count(DISTINCT s.session_id)::int AS session_count,
    count(DISTINCT e.event_id)::int AS event_count,
    min(e.created_at) AS first_seen_at,
    max(e.created_at) AS last_seen_at
  FROM "session" s
  JOIN scoped_website w ON w.website_id = s.website_id
  LEFT JOIN website_event e
    ON e.session_id = s.session_id
   AND e.website_id = s.website_id
  WHERE s.distinct_id IS NOT NULL
    AND btrim(s.distinct_id) <> ''
  GROUP BY s.distinct_id
)
SELECT jsonb_build_object(
  'website_id', (SELECT website_id FROM scoped_website),
  'website_name', (SELECT name FROM scoped_website),
  'items', COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'distinct_id', i.distinct_id,
        'session_count', i.session_count,
        'event_count', i.event_count,
        'first_seen_at', i.first_seen_at,
        'last_seen_at', i.last_seen_at,
        'versions', COALESCE((
          SELECT jsonb_agg(v.app_version ORDER BY v.app_version)
          FROM (
            SELECT DISTINCT d.string_value AS app_version
            FROM "session" s2
            JOIN scoped_website w2 ON w2.website_id = s2.website_id
            JOIN website_event e2
              ON e2.session_id = s2.session_id
             AND e2.website_id = s2.website_id
            JOIN event_data d
              ON d.website_event_id = e2.event_id
             AND d.website_id = e2.website_id
            WHERE s2.distinct_id = i.distinct_id
              AND d.data_key = 'app_version'
              AND d.string_value IS NOT NULL
              AND d.string_value <> ''
          ) v
        ), '[]'::jsonb)
      )
      ORDER BY i.last_seen_at DESC NULLS LAST, i.distinct_id
    )
    FROM ids i
  ), '[]'::jsonb)
)::text;
""".strip()


def build_history_sql(website_name: str, distinct_id: str) -> str:
    name = sql_literal(website_name)
    install_id = sql_literal(distinct_id)
    return f"""
WITH scoped_website AS (
  SELECT website_id, name
  FROM website
  WHERE name = {name}
  ORDER BY created_at, website_id
  LIMIT 1
),
matching_sessions AS (
  SELECT s.*
  FROM "session" s
  JOIN scoped_website w ON w.website_id = s.website_id
  WHERE s.distinct_id = {install_id}
),
matching_events AS (
  SELECT
    e.event_id,
    e.session_id,
    e.created_at,
    e.url_path,
    e.url_query,
    e.page_title,
    e.event_type,
    e.visit_id,
    COALESCE((
      SELECT jsonb_object_agg(
        d.data_key,
        COALESCE(d.string_value, d.number_value::text, d.date_value::text, '')
      )
      FROM event_data d
      WHERE d.website_event_id = e.event_id
        AND d.website_id = e.website_id
    ), '{{}}'::jsonb) AS properties
  FROM website_event e
  JOIN scoped_website w ON w.website_id = e.website_id
  JOIN matching_sessions s ON s.session_id = e.session_id
)
SELECT jsonb_build_object(
  'distinct_id', {install_id},
  'website_id', (SELECT website_id FROM scoped_website),
  'website_name', (SELECT name FROM scoped_website),
  'summary', (
    SELECT jsonb_build_object(
      'session_count', count(DISTINCT s.session_id)::int,
      'event_count', count(DISTINCT e.event_id)::int,
      'first_seen_at', min(e.created_at),
      'last_seen_at', max(e.created_at),
      'versions', COALESCE((
        SELECT jsonb_agg(DISTINCT version)
        FROM (
          SELECT e2.properties->>'app_version' AS version
          FROM matching_events e2
          WHERE COALESCE(e2.properties->>'app_version', '') <> ''
        ) v
      ), '[]'::jsonb)
    )
    FROM matching_sessions s
    LEFT JOIN matching_events e ON e.session_id = s.session_id
  ),
  'sessions', COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'session_id', q.session_id,
        'created_at', q.created_at,
        'browser', q.browser,
        'os', q.os,
        'device', q.device,
        'screen', q.screen,
        'language', q.language,
        'country', q.country,
        'region', q.region,
        'city', q.city,
        'event_count', q.event_count,
        'first_event_at', q.first_event_at,
        'last_event_at', q.last_event_at
      )
      ORDER BY q.created_at, q.session_id
    )
    FROM (
      SELECT
        s.session_id,
        s.created_at,
        s.browser,
        s.os,
        s.device,
        s.screen,
        s.language,
        s.country,
        s.region,
        s.city,
        count(DISTINCT e.event_id)::int AS event_count,
        min(e.created_at) AS first_event_at,
        max(e.created_at) AS last_event_at
      FROM matching_sessions s
      LEFT JOIN matching_events e ON e.session_id = s.session_id
      GROUP BY
        s.session_id, s.created_at, s.browser, s.os, s.device, s.screen,
        s.language, s.country, s.region, s.city
    ) q
  ), '[]'::jsonb),
  'events', COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'event_id', e.event_id,
        'session_id', e.session_id,
        'created_at', e.created_at,
        'url_path', e.url_path,
        'url_query', e.url_query,
        'page_title', e.page_title,
        'event_type', e.event_type,
        'visit_id', e.visit_id,
        'properties', e.properties
      )
      ORDER BY e.created_at DESC, e.event_id
    )
    FROM matching_events e
  ), '[]'::jsonb)
)::text;
""".strip()


def default_psql_runner(sql: str) -> str:
    deploy_root = os.environ.get("UMAMI_HISTORY_DEPLOY_ROOT", DEFAULT_DEPLOY_ROOT)
    docker_binary = os.environ.get("UMAMI_HISTORY_DOCKER_BIN") or shutil.which("docker") or "docker"
    sudo_binary = os.environ.get("UMAMI_HISTORY_SUDO_BIN") or shutil.which("sudo") or "sudo"
    command = [
        *([] if os.geteuid() == 0 else [sudo_binary, "-n"]),
        docker_binary,
        "compose",
        "exec",
        "-T",
        "database",
        "psql",
        "-U",
        "umami",
        "-d",
        "umami",
        "-X",
        "-q",
        "-A",
        "-t",
        "-v",
        "ON_ERROR_STOP=1",
    ]
    try:
        completed = subprocess.run(
            command,
            cwd=deploy_root,
            input=sql,
            text=True,
            capture_output=True,
            timeout=SQL_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise HistoryQueryError("无法连接 Umami 数据库") from exc
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "").strip()
        if detail:
            print(f"umami-history psql error: {detail[:1000]}", file=sys.stderr)
        raise HistoryQueryError("Umami 数据库查询失败")
    return completed.stdout


class HistoryRepository:
    def __init__(
        self,
        *,
        website_name: str = DEFAULT_WEBSITE_NAME,
        tz: ZoneInfo | None = None,
        query_runner: Callable[[str], str] = default_psql_runner,
    ) -> None:
        self.website_name = website_name
        self.tz = tz or ZoneInfo(DEFAULT_TIMEZONE)
        self.query_runner = query_runner

    def _query_json(self, sql: str) -> dict[str, Any]:
        raw = self.query_runner(sql).strip()
        if not raw:
            raise HistoryQueryError("Umami 数据库返回了空结果")
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise HistoryQueryError("Umami 数据库返回格式异常") from exc
        if not isinstance(payload, dict):
            raise HistoryQueryError("Umami 数据库返回格式异常")
        return payload

    def list_ids(self) -> dict[str, Any]:
        payload = self._query_json(build_list_sql(self.website_name))
        items = []
        for item in payload.get("items") or []:
            if not isinstance(item, dict) or not item.get("distinct_id"):
                continue
            items.append(
                {
                    "distinct_id": str(item["distinct_id"]),
                    "session_count": int(item.get("session_count") or 0),
                    "event_count": int(item.get("event_count") or 0),
                    "first_seen_at": localize_timestamp(item.get("first_seen_at"), self.tz),
                    "last_seen_at": localize_timestamp(item.get("last_seen_at"), self.tz),
                    "versions": sort_versions(item.get("versions") or []),
                }
            )
        items.sort(key=lambda item: item["distinct_id"])
        items.sort(key=lambda item: item["last_seen_at"] or "", reverse=True)
        return {
            "website_id": payload.get("website_id"),
            "website_name": payload.get("website_name") or self.website_name,
            "items": items,
        }

    def get_history(self, distinct_id: str) -> dict[str, Any] | None:
        canonical = normalize_uuid(distinct_id)
        if canonical is None:
            raise ValueError("invalid UUID")
        payload = self._query_json(build_history_sql(self.website_name, canonical))
        summary_raw = payload.get("summary") if isinstance(payload.get("summary"), dict) else {}

        events = []
        for event in payload.get("events") or []:
            if not isinstance(event, dict):
                continue
            props = event.get("properties") if isinstance(event.get("properties"), dict) else {}
            properties = {str(key): value for key, value in props.items()}
            events.append(
                {
                    "event_id": event.get("event_id"),
                    "session_id": event.get("session_id"),
                    "created_at": localize_timestamp(event.get("created_at"), self.tz),
                    "url_path": event.get("url_path"),
                    "url_query": event.get("url_query"),
                    "page_title": event.get("page_title"),
                    "event_type": event.get("event_type"),
                    "visit_id": event.get("visit_id"),
                    "properties": properties,
                }
            )

        sessions = []
        for session in payload.get("sessions") or []:
            if not isinstance(session, dict):
                continue
            sessions.append(
                {
                    "session_id": session.get("session_id"),
                    "created_at": localize_timestamp(session.get("created_at"), self.tz),
                    "browser": session.get("browser"),
                    "os": session.get("os"),
                    "device": session.get("device"),
                    "screen": session.get("screen"),
                    "language": session.get("language"),
                    "country": session.get("country"),
                    "region": session.get("region"),
                    "city": session.get("city"),
                    "event_count": int(session.get("event_count") or 0),
                    "first_event_at": localize_timestamp(session.get("first_event_at"), self.tz),
                    "last_event_at": localize_timestamp(session.get("last_event_at"), self.tz),
                }
            )
        sessions.sort(key=lambda item: item["created_at"] or "")

        session_count = int(summary_raw.get("session_count") or 0)
        if session_count == 0:
            return None

        versions = sort_versions(
            [
                *(summary_raw.get("versions") or []),
                *[event["properties"].get("app_version") for event in events],
            ]
        )
        summary = {
            "session_count": session_count,
            "event_count": int(summary_raw.get("event_count") or 0),
            "first_seen_at": localize_timestamp(summary_raw.get("first_seen_at"), self.tz),
            "last_seen_at": localize_timestamp(summary_raw.get("last_seen_at"), self.tz),
            "versions": versions,
        }
        return {
            "distinct_id": canonical,
            "website_id": payload.get("website_id"),
            "website_name": payload.get("website_name") or self.website_name,
            "summary": summary,
            "sessions": sessions,
            "events": events,
        }


def esc(value: Any) -> str:
    if value is None:
        return ""
    return html.escape(str(value), quote=True)


def href(base_path: str, route: str) -> str:
    base = base_path.rstrip("/")
    if not base:
        return route
    return base + (route if route.startswith("/") else "/" + route)


def site_label(website_name: str) -> str:
    return website_name or DEFAULT_WEBSITE_NAME


def render_page(
    title: str,
    body: str,
    *,
    base_path: str,
    website_name: str,
    active: str,
) -> str:
    site = esc(site_label(website_name))
    dashboard_href = "/"
    history_href = href(base_path, "/")
    dashboard_class = "active" if active == "dashboard" else ""
    history_class = "active" if active == "history" else ""
    return f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{esc(title)} · Local Forwarder</title>
  <style>
    :root {{
      --bg: #f4f6f8;
      --surface: #ffffff;
      --surface-muted: #f8fafb;
      --text: #17222e;
      --muted: #687586;
      --border: #e2e7ec;
      --accent: #176b5b;
      --accent-hover: #115548;
      --accent-soft: #eaf5f2;
      --danger: #b42318;
      --danger-soft: #feeceb;
      --warning: #a15c07;
      --warning-soft: #fff4e5;
      --shadow: 0 1px 2px rgba(16, 24, 40, .04), 0 8px 24px rgba(16, 24, 40, .04);
    }}
    * {{ box-sizing: border-box; }}
    html {{ color-scheme: light; }}
    body {{
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
        "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    }}
    a {{ color: var(--accent); text-decoration: none; }}
    a:hover {{ color: var(--accent-hover); text-decoration: underline; }}
    code, pre {{
      font-family: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace;
    }}
    .topbar {{
      background: #13201e;
      color: #eef6f4;
      border-bottom: 1px solid #223531;
    }}
    .topbar-inner {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 24px;
      min-height: 64px;
    }}
    .brand {{ display: flex; align-items: center; gap: 12px; }}
    .brand-mark {{
      display: inline-grid;
      place-items: center;
      width: 34px;
      height: 34px;
      border-radius: 9px;
      background: #2e806e;
      color: white;
      font-weight: 700;
      font-size: 13px;
      letter-spacing: .04em;
    }}
    .brand-copy {{ display: flex; flex-direction: column; line-height: 1.25; }}
    .brand-copy strong {{ font-size: 15px; font-weight: 650; }}
    .brand-copy span {{ color: #a8bcb7; font-size: 12px; }}
    .topnav {{ display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }}
    .topnav a {{
      color: #cfe0dc;
      padding: 7px 11px;
      border-radius: 8px;
      font-weight: 500;
    }}
    .topnav a:hover {{ background: rgba(255,255,255,.08); color: white; text-decoration: none; }}
    .topnav a.active {{ background: #25413c; color: white; }}
    .wrap {{ width: min(1240px, calc(100% - 40px)); margin: 0 auto; }}
    main.wrap {{ padding: 30px 0 56px; }}
    .page-head {{
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 20px;
      margin-bottom: 22px;
    }}
    h1 {{ margin: 0; font-size: 24px; line-height: 1.3; letter-spacing: -.02em; }}
    h2 {{ margin: 0; font-size: 17px; line-height: 1.35; }}
    h3 {{ margin: 0; font-size: 14px; }}
    .subtitle {{ margin: 7px 0 0; color: var(--muted); }}
    .subtle {{ color: var(--muted); }}
    .mono {{ font-family: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace; }}
    .actions {{ display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }}
    .button, button {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 36px;
      padding: 0 14px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--surface);
      color: var(--text);
      font: inherit;
      font-weight: 550;
      cursor: pointer;
    }}
    .button:hover, button:hover {{ border-color: #c7d0d9; text-decoration: none; }}
    button.primary {{ border-color: var(--accent); background: var(--accent); color: white; }}
    button.primary:hover {{ background: var(--accent-hover); }}
    .stats {{
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 14px;
      margin-bottom: 18px;
    }}
    .stat {{
      padding: 17px 18px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: var(--shadow);
    }}
    .stat-label {{ color: var(--muted); font-size: 12px; }}
    .stat-value {{ margin-top: 5px; font-size: 23px; line-height: 1.15; font-weight: 680; }}
    .stat-note {{ margin-top: 4px; color: var(--muted); font-size: 12px; }}
    .panel {{
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: var(--shadow);
      overflow: hidden;
    }}
    .panel-head {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 17px 18px;
      border-bottom: 1px solid var(--border);
    }}
    .panel-body {{ padding: 18px; }}
    .searchbar {{
      display: flex;
      gap: 10px;
      align-items: center;
      padding: 16px 18px;
      border-bottom: 1px solid var(--border);
      background: var(--surface-muted);
    }}
    .searchbar input {{
      width: min(520px, 100%);
      min-height: 38px;
      padding: 0 12px;
      border: 1px solid #cfd7df;
      border-radius: 8px;
      background: white;
      color: var(--text);
      font: inherit;
      outline: none;
    }}
    .searchbar input:focus {{
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(23, 107, 91, .12);
    }}
    .table-wrap {{ overflow-x: auto; }}
    table {{ width: 100%; border-collapse: collapse; }}
    th {{
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      background: var(--surface-muted);
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
      text-align: left;
      white-space: nowrap;
    }}
    td {{
      padding: 13px 14px;
      border-bottom: 1px solid #edf0f3;
      vertical-align: top;
    }}
    tbody tr:last-child td {{ border-bottom: 0; }}
    tbody tr:hover td {{ background: #fbfcfd; }}
    .id-cell {{ max-width: 390px; }}
    .id-link {{ font-weight: 600; word-break: break-all; }}
    .id-link:hover {{ text-decoration: none; }}
    .id-full {{
      display: inline-block;
      padding: 7px 10px;
      border: 1px solid #d7e8e4;
      border-radius: 8px;
      background: var(--accent-soft);
      color: #10584b;
      font-weight: 600;
      word-break: break-all;
    }}
    .num {{ font-variant-numeric: tabular-nums; white-space: nowrap; }}
    .chips {{ display: flex; flex-wrap: wrap; gap: 6px; }}
    .chip {{
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      background: #eef2f6;
      color: #425061;
      font-size: 12px;
      white-space: nowrap;
    }}
    .chip.version {{ background: var(--accent-soft); color: #155e50; }}
    .chip.page {{ background: #edf4ff; color: #245ca6; }}
    .chip.event {{ background: #f2edff; color: #5b3da6; }}
    .chip.success {{ background: #e7f6ed; color: #187447; }}
    .chip.failure {{ background: var(--danger-soft); color: var(--danger); }}
    .chip.canceled {{ background: var(--warning-soft); color: var(--warning); }}
    .empty {{ padding: 46px 20px; text-align: center; color: var(--muted); }}
    .breadcrumb {{ margin-bottom: 13px; color: var(--muted); }}
    .breadcrumb a {{ font-weight: 500; }}
    .summary-card {{ padding: 20px; margin-bottom: 18px; }}
    .summary-id {{
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 16px;
    }}
    .summary-id span.label {{ color: var(--muted); }}
    .metrics {{
      display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: 12px;
    }}
    .metric {{
      padding: 12px 14px;
      border: 1px solid var(--border);
      border-radius: 9px;
      background: var(--surface-muted);
    }}
    .metric .label {{ color: var(--muted); font-size: 12px; }}
    .metric .value {{ margin-top: 3px; font-weight: 650; word-break: break-word; }}
    .section {{ margin-top: 22px; }}
    .section-head {{
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 14px;
      margin-bottom: 10px;
    }}
    .section-head p {{ margin: 0; color: var(--muted); font-size: 12px; }}
    .session-list {{ display: grid; gap: 10px; }}
    .session {{
      padding: 14px 16px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
    }}
    .session-top {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }}
    .session-id {{ font-weight: 600; word-break: break-all; }}
    .session-meta {{ margin-top: 8px; color: var(--muted); }}
    .session-tags {{ margin-top: 9px; }}
    .day {{ margin-top: 16px; }}
    .day:first-child {{ margin-top: 0; }}
    .day-head {{
      display: flex;
      align-items: baseline;
      gap: 9px;
      padding: 0 2px 8px;
    }}
    .day-head span {{ color: var(--muted); font-size: 12px; }}
    .events-table {{ min-width: 950px; }}
    .events-table td {{ padding-top: 11px; padding-bottom: 11px; }}
    .time {{ white-space: nowrap; color: #344253; font-variant-numeric: tabular-nums; }}
    .event-title {{ font-weight: 600; color: var(--text); }}
    .event-path {{
      margin-top: 3px;
      color: var(--muted);
      font-size: 12px;
      word-break: break-all;
    }}
    .props {{
      max-width: 310px;
      color: var(--muted);
      font-size: 12px;
    }}
    .props summary {{ cursor: pointer; color: var(--accent); font-weight: 550; }}
    .props pre {{
      margin: 8px 0 0;
      padding: 9px 10px;
      border: 1px solid var(--border);
      border-radius: 7px;
      background: #f7f9fb;
      color: #344253;
      font-size: 11px;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
    }}
    .notice {{
      padding: 13px 15px;
      border: 1px solid #d7e8e4;
      border-radius: 9px;
      background: var(--accent-soft);
      color: #285d54;
      margin-bottom: 18px;
    }}
    .error-card {{ max-width: 640px; margin: 70px auto; text-align: center; }}
    .error-code {{ color: var(--muted); font-size: 13px; letter-spacing: .08em; }}
    .error-card h1 {{ margin-top: 8px; }}
    .error-card p {{ color: var(--muted); }}
    footer {{ color: var(--muted); font-size: 12px; text-align: center; padding: 0 0 32px; }}
    @media (max-width: 900px) {{
      .metrics {{ grid-template-columns: repeat(2, minmax(0, 1fr)); }}
      .stats {{ grid-template-columns: repeat(3, minmax(0, 1fr)); }}
    }}
    @media (max-width: 640px) {{
      .wrap {{ width: min(100% - 24px, 1240px); }}
      .topbar-inner {{ align-items: flex-start; padding: 12px 0; flex-direction: column; gap: 8px; }}
      main.wrap {{ padding-top: 20px; }}
      .page-head {{ align-items: stretch; flex-direction: column; }}
      .stats, .metrics {{ grid-template-columns: 1fr; }}
      .searchbar {{ align-items: stretch; flex-direction: column; }}
      .searchbar input {{ width: 100%; }}
    }}
    @media print {{
      body {{ background: white; }}
      .topbar, .searchbar, .actions, footer {{ display: none; }}
      .panel, .session, .summary-card {{ box-shadow: none; }}
    }}
  </style>
</head>
<body>
  <header class="topbar">
    <div class="wrap topbar-inner">
      <div class="brand">
        <span class="brand-mark">LF</span>
        <div class="brand-copy">
          <strong>{site}</strong>
          <span>使用统计后台</span>
        </div>
      </div>
      <nav class="topnav" aria-label="页面导航">
        <a class="{dashboard_class}" href="{dashboard_href}">Umami 后台</a>
        <a class="{history_class}" href="{history_href}">全量活动历史</a>
      </nav>
    </div>
  </header>
  <main class="wrap">
    {body}
  </main>
  <footer>Local Forwarder 匿名埋点只读视图 · 一个唯一 ID 对应一台安装设备</footer>
</body>
</html>"""


def filter_items(items: list[dict[str, Any]], query: str) -> list[dict[str, Any]]:
    needle = query.strip().lower()
    if not needle:
        return items
    return [
        item
        for item in items
        if needle in item["distinct_id"].lower()
        or any(needle in version.lower() for version in item["versions"])
    ]


def render_list_page(
    payload: dict[str, Any],
    *,
    query: str,
    base_path: str,
    tz: ZoneInfo,
) -> str:
    all_items = payload["items"]
    items = filter_items(all_items, query)
    total_events = sum(item["event_count"] for item in all_items)
    total_sessions = sum(item["session_count"] for item in all_items)
    website_name = payload.get("website_name") or DEFAULT_WEBSITE_NAME
    rows = []
    for item in items:
        versions = "".join(
            f'<span class="chip version">{esc(version)}</span>' for version in item["versions"]
        ) or '<span class="subtle">—</span>'
        item_href = href(base_path, f"/id/{urllib.parse.quote(item['distinct_id'], safe='')}")
        rows.append(
            f"""<tr>
  <td class="id-cell">
    <a class="id-link mono" href="{esc(item_href)}">{esc(item['distinct_id'])}</a>
  </td>
  <td><div class="chips">{versions}</div></td>
  <td class="num">{item['session_count']}</td>
  <td class="num">{item['event_count']}</td>
  <td class="num">{esc(display_timestamp(item['first_seen_at'], tz))}</td>
  <td class="num">{esc(display_timestamp(item['last_seen_at'], tz))}</td>
</tr>"""
        )
    table = (
        f"""<div class="table-wrap">
  <table>
    <thead>
      <tr>
        <th>唯一 ID</th>
        <th>代理版本</th>
        <th>会话</th>
        <th>事件</th>
        <th>首次访问（上海时间）</th>
        <th>最近访问（上海时间）</th>
      </tr>
    </thead>
    <tbody>{''.join(rows)}</tbody>
  </table>
</div>"""
        if rows
        else f'<div class="empty">没有找到匹配 “{esc(query)}” 的唯一 ID。</div>'
    )
    clear = (
        f'<a class="button" href="{esc(href(base_path, "/"))}">清除筛选</a>'
        if query.strip()
        else ""
    )
    body = f"""
<div class="page-head">
  <div>
    <h1>全量活动历史</h1>
    <p class="subtitle">按匿名安装唯一 ID 跨会话聚合全部埋点，不再受 Umami 当前会话时间范围限制。</p>
  </div>
  <div class="actions">
    <a class="button" href="{esc(href(base_path, "/api/ids"))}">JSON 列表</a>
  </div>
</div>
<div class="stats">
  <div class="stat">
    <div class="stat-label">唯一 ID</div>
    <div class="stat-value">{len(all_items)}</div>
    <div class="stat-note">当前网站：{esc(website_name)}</div>
  </div>
  <div class="stat">
    <div class="stat-label">累计事件</div>
    <div class="stat-value">{total_events}</div>
    <div class="stat-note">包含全部页面访问与功能事件</div>
  </div>
  <div class="stat">
    <div class="stat-label">累计会话</div>
    <div class="stat-value">{total_sessions}</div>
    <div class="stat-note">同一唯一 ID 的不同日期会话均纳入</div>
  </div>
</div>
<section class="panel">
  <form class="searchbar" method="get" action="{esc(href(base_path, "/"))}">
    <input type="search" name="q" value="{esc(query)}" placeholder="搜索唯一 ID 或代理版本号" aria-label="搜索唯一 ID 或代理版本号">
    <button class="primary" type="submit">搜索</button>
    {clear}
  </form>
  {table}
</section>
"""
    return render_page(
        "全量活动历史",
        body,
        base_path=base_path,
        website_name=website_name,
        active="history",
    )


def event_properties_for_session(
    events: list[dict[str, Any]], session_id: str
) -> dict[str, list[str]]:
    keys = ("app_version", "platform", "arch", "os_version", "locale")
    values: dict[str, set[str]] = {key: set() for key in keys}
    for event in events:
        if event.get("session_id") != session_id:
            continue
        props = event.get("properties") or {}
        for key in keys:
            value = props.get(key)
            if value is not None and str(value).strip():
                values[key].add(str(value))
    return {key: sort_versions(list(found)) if key == "app_version" else sorted(found) for key, found in values.items()}


def render_event_group(events: list[dict[str, Any]], tz: ZoneInfo) -> str:
    rows = []
    for event in events:
        props = event.get("properties") or {}
        event_type = event.get("event_type")
        type_label = EVENT_TYPE_LABELS.get(event_type, "其他")
        type_class = "page" if event_type == 1 else "event"
        label = (
            props.get("event_label")
            or props.get("event_name")
            or event.get("page_title")
            or event.get("url_path")
            or "未命名事件"
        )
        event_name = props.get("event_name")
        query = event.get("url_query")
        path_text = f"{event.get('url_path') or ''}{'?' + query if query else ''}"
        result_value = str(props.get("result") or "")
        result_label = props.get("result_label") or RESULT_LABELS.get(result_value) or result_value
        result_chip = (
            f'<span class="chip {esc(result_value)}">{esc(result_label)}</span>'
            if result_label
            else '<span class="subtle">—</span>'
        )
        version = props.get("app_version") or "—"
        extra = []
        if props.get("route_label") or props.get("route"):
            extra.append(str(props.get("route_label") or props.get("route")))
        if props.get("platform"):
            platform = str(props["platform"])
            if props.get("arch"):
                platform += f" · {props['arch']}"
            extra.append(platform)
        if props.get("os_version"):
            extra.append(f"系统 {props['os_version']}")
        if props.get("locale"):
            extra.append(str(props["locale"]))
        extra_text = " / ".join(extra) if extra else "—"
        pretty_props = json.dumps(props, ensure_ascii=False, indent=2, sort_keys=True)
        rows.append(
            f"""<tr>
  <td class="time">{esc(display_timestamp(event.get('created_at'), tz, include_date=False))}</td>
  <td><span class="chip {type_class}">{esc(type_label)}</span></td>
  <td>
    <div class="event-title">{esc(label)}</div>
    <div class="event-path mono">{esc(event_name or '')}{' · ' if event_name else ''}{esc(path_text)}</div>
  </td>
  <td>{result_chip}</td>
  <td><span class="chip version">{esc(version)}</span></td>
  <td class="props">
    <div>{esc(extra_text)}</div>
    <details>
      <summary>全部属性</summary>
      <pre>{esc(pretty_props)}</pre>
    </details>
  </td>
</tr>"""
        )
    return f"""<div class="table-wrap">
  <table class="events-table">
    <thead>
      <tr>
        <th>时间</th>
        <th>类型</th>
        <th>事件 / 页面</th>
        <th>结果</th>
        <th>版本</th>
        <th>其他属性</th>
      </tr>
    </thead>
    <tbody>{''.join(rows)}</tbody>
  </table>
</div>"""


def render_detail_page(
    detail: dict[str, Any],
    *,
    base_path: str,
    tz: ZoneInfo,
) -> str:
    payload = detail
    summary = payload["summary"]
    website_name = payload.get("website_name") or DEFAULT_WEBSITE_NAME
    distinct_id = payload["distinct_id"]
    versions_html = "".join(
        f'<span class="chip version">{esc(version)}</span>' for version in summary["versions"]
    ) or '<span class="chip">未知版本</span>'

    session_cards = []
    for session in payload["sessions"]:
        derived = event_properties_for_session(payload["events"], session.get("session_id") or "")
        tags = []
        for version in derived["app_version"]:
            tags.append(f'<span class="chip version">{esc(version)}</span>')
        for platform in derived["platform"]:
            tags.append(f'<span class="chip">{esc(platform)}</span>')
        for arch in derived["arch"]:
            tags.append(f'<span class="chip">{esc(arch)}</span>')
        for os_version in derived["os_version"]:
            tags.append(f'<span class="chip">系统 {esc(os_version)}</span>')
        for locale in derived["locale"]:
            tags.append(f'<span class="chip">{esc(locale)}</span>')
        location = " · ".join(
            str(value)
            for value in (session.get("country"), session.get("region"), session.get("city"))
            if value
        )
        session_tags = "".join(tags) or '<span class="subtle">无事件属性</span>'
        session_cards.append(
            f"""<article class="session">
  <div class="session-top">
    <code class="session-id">{esc(session.get('session_id') or '—')}</code>
    <span class="chip">{session['event_count']} 条事件</span>
  </div>
  <div class="session-meta">
    会话建立：{esc(display_timestamp(session.get('created_at'), tz))}
    · 活跃区间：{esc(display_timestamp(session.get('first_event_at'), tz))} ～ {esc(display_timestamp(session.get('last_event_at'), tz))}
    {f' · {esc(location)}' if location else ''}
  </div>
  <div class="session-tags chips">{session_tags}</div>
</article>"""
        )
    if not session_cards:
        session_cards.append('<div class="empty">暂无会话信息</div>')

    day_groups: list[tuple[str, list[dict[str, Any]]]] = []
    for event in payload["events"]:
        parsed = parse_timestamp(event.get("created_at"), tz)
        day = parsed.strftime("%Y-%m-%d") if parsed else "未知日期"
        if not day_groups or day_groups[-1][0] != day:
            day_groups.append((day, []))
        day_groups[-1][1].append(event)

    grouped_events = []
    for day, events in day_groups:
        grouped_events.append(
            f"""<section class="day">
  <div class="day-head">
    <h3>{esc(day)}</h3>
    <span>{len(events)} 条事件</span>
  </div>
  <div class="panel">{render_event_group(events, tz)}</div>
</section>"""
        )
    events_html = "".join(grouped_events) or '<div class="panel empty">该唯一 ID 暂无事件记录。</div>'
    api_href = href(base_path, f"/api/history/{urllib.parse.quote(distinct_id, safe='')}")

    body = f"""
<div class="breadcrumb"><a href="{esc(href(base_path, "/"))}">← 返回全部唯一 ID</a></div>
<div class="page-head">
  <div>
    <h1>唯一 ID 全量历史</h1>
    <p class="subtitle">以下记录聚合该安装设备的全部会话；时间统一显示为 Asia/Shanghai（UTC+08:00）。</p>
  </div>
  <div class="actions">
    <a class="button" href="{esc(api_href)}">JSON 明细</a>
  </div>
</div>
<section class="panel summary-card">
  <div class="summary-id">
    <span class="label">唯一 ID</span>
    <code class="id-full">{esc(distinct_id)}</code>
  </div>
  <div class="metrics">
    <div class="metric">
      <div class="label">事件总数</div>
      <div class="value">{summary['event_count']}</div>
    </div>
    <div class="metric">
      <div class="label">会话数</div>
      <div class="value">{summary['session_count']}</div>
    </div>
    <div class="metric">
      <div class="label">代理版本</div>
      <div class="value chips">{versions_html}</div>
    </div>
    <div class="metric">
      <div class="label">首次访问</div>
      <div class="value">{esc(display_timestamp(summary['first_seen_at'], tz))}</div>
    </div>
    <div class="metric">
      <div class="label">最近访问</div>
      <div class="value">{esc(display_timestamp(summary['last_seen_at'], tz))}</div>
    </div>
  </div>
</section>
<section class="section">
  <div class="section-head">
    <h2>会话（{summary['session_count']}）</h2>
    <p>每次产生新 session_id 时列出一次</p>
  </div>
  <div class="session-list">{''.join(session_cards)}</div>
</section>
<section class="section">
  <div class="section-head">
    <h2>全部事件（{summary['event_count']}）</h2>
    <p>按发生时间倒序，按上海日期分组，未做截断</p>
  </div>
  {events_html}
</section>
"""
    return render_page(
        "唯一 ID 全量历史",
        body,
        base_path=base_path,
        website_name=website_name,
        active="history",
    )


def render_error_page(
    status: int,
    title: str,
    message: str,
    *,
    base_path: str,
    website_name: str,
) -> str:
    body = f"""
<section class="panel error-card">
  <div class="error-code">HTTP {status}</div>
  <h1>{esc(title)}</h1>
  <p>{esc(message)}</p>
  <p><a class="button" href="{esc(href(base_path, "/"))}">返回全部唯一 ID</a></p>
</section>
"""
    return render_page(
        title,
        body,
        base_path=base_path,
        website_name=website_name,
        active="history",
    )


class HistoryApplication:
    def __init__(self, repository: HistoryRepository, *, base_path: str, tz: ZoneInfo) -> None:
        self.repository = repository
        self.base_path = base_path.rstrip("/")
        self.tz = tz

    def website_name(self) -> str:
        return getattr(self.repository, "website_name", DEFAULT_WEBSITE_NAME) or DEFAULT_WEBSITE_NAME

    def route_path(self, path: str) -> tuple[str | None, bool]:
        """Return (app path, redirect_to_slash). None means out of scope."""
        base = self.base_path
        if not base:
            return path or "/", False
        if path == base:
            return None, True
        prefix = base + "/"
        if not path.startswith(prefix):
            return None, False
        remainder = path[len(base):]
        return remainder or "/", False


class HistoryHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "LocalForwarderHistory/1.0"

    @property
    def app(self) -> HistoryApplication:
        return self.server.app  # type: ignore[attr-defined]

    def log_message(self, format: str, *args: Any) -> None:
        # Keep UUIDs and search text out of access logs.
        safe_args = list(args)
        if safe_args and isinstance(safe_args[0], str):
            request_parts = safe_args[0].split(" ")
            if len(request_parts) >= 2:
                safe_path = request_parts[1].split("?", 1)[0]
                for prefix in ("/activity-history/id/", "/activity-history/api/history/"):
                    if safe_path.startswith(prefix):
                        safe_path = prefix + "<uuid>"
                request_parts[1] = safe_path
                safe_args[0] = " ".join(request_parts)
        message = format % tuple(safe_args)
        print(f"{self.log_date_time_string()} {self.address_string()} {message}", file=sys.stderr)

    def _read_json_body(self) -> None:
        length_header = self.headers.get("Content-Length")
        if length_header and int(length_header) > 0:
            # Drain tiny accidental bodies so keep-alive connections stay synchronized.
            remaining = min(int(length_header), MAX_QUERY_BYTES)
            self.rfile.read(remaining)

    def _send(
        self,
        status: int,
        body: bytes,
        content_type: str,
        *,
        send_body: bool = True,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; "
            "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        )
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        if send_body:
            self.wfile.write(body)

    def _send_html(
        self,
        status: int,
        content: str,
        *,
        send_body: bool = True,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self._send(
            status,
            content.encode("utf-8"),
            "text/html; charset=utf-8",
            send_body=send_body,
            extra_headers=extra_headers,
        )

    def _send_json(
        self,
        status: int,
        payload: Any,
        *,
        send_body: bool = True,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        self._send(
            status,
            (body + "\n").encode("utf-8"),
            "application/json; charset=utf-8",
            send_body=send_body,
        )

    def _error(
        self,
        status: int,
        title: str,
        message: str,
        *,
        is_api: bool,
        send_body: bool = True,
    ) -> None:
        if is_api:
            self._send_json(
                status,
                {"ok": False, "error": title, "message": message},
                send_body=send_body,
            )
        else:
            page = render_error_page(
                status,
                title,
                message,
                base_path=self.app.base_path,
                website_name=self.app.website_name(),
            )
            self._send_html(status, page, send_body=send_body)

    def _handle(self, *, send_body: bool) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path or "/"
        is_api_path = "/api/" in path or path.endswith("/api")
        route, wants_slash_redirect = self.app.route_path(path)
        if wants_slash_redirect:
            location = self.app.base_path + "/"
            self._send_html(
                HTTPStatus.PERMANENT_REDIRECT,
                "",
                send_body=False,
                extra_headers={"Location": location},
            )
            return

        # Direct localhost health check is used by systemd/deployment verification.
        if path == "/healthz" or route == "/healthz":
            self._send_json(HTTPStatus.OK, {"ok": True, "service": "local-forwarder-umami-history"}, send_body=send_body)
            return

        if route is None:
            self._error(
                HTTPStatus.NOT_FOUND,
                "页面不存在",
                "请从全量活动历史入口进入。",
                is_api=is_api_path,
                send_body=send_body,
            )
            return

        if route in ("", "/"):
            query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True).get("q", [""])[0]
            query = query[:MAX_SEARCH_LENGTH]
            try:
                payload = self.app.repository.list_ids()
            except HistoryQueryError:
                self._error(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    "数据库暂不可用",
                    "无法读取 Umami 活动记录，请稍后重试。",
                    is_api=is_api_path,
                    send_body=send_body,
                )
                return
            page = render_list_page(
                payload,
                query=query,
                base_path=self.app.base_path,
                tz=self.app.tz,
            )
            self._send_html(HTTPStatus.OK, page, send_body=send_body)
            return

        if route == "/api/ids":
            try:
                payload = self.app.repository.list_ids()
            except HistoryQueryError:
                self._send_json(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    {"ok": False, "error": "database_unavailable", "message": "无法读取 Umami 活动记录"},
                    send_body=send_body,
                )
                return
            query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True).get("q", [""])[0][:MAX_SEARCH_LENGTH]
            items = filter_items(payload["items"], query)
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "website": {"id": payload.get("website_id"), "name": payload.get("website_name")},
                    "timezone": self.app.tz.key,
                    "count": len(items),
                    "items": items,
                },
                send_body=send_body,
            )
            return

        if route.startswith("/id/"):
            raw_id = urllib.parse.unquote(route[len("/id/") :]).strip("/")
            canonical = normalize_uuid(raw_id)
            if canonical is None:
                self._error(
                    HTTPStatus.BAD_REQUEST,
                    "唯一 ID 格式无效",
                    "唯一 ID 必须是标准 UUID。",
                    is_api=False,
                    send_body=send_body,
                )
                return
            try:
                detail = self.app.repository.get_history(canonical)
            except HistoryQueryError:
                self._error(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    "数据库暂不可用",
                    "无法读取 Umami 活动记录，请稍后重试。",
                    is_api=False,
                    send_body=send_body,
                )
                return
            if detail is None:
                self._error(
                    HTTPStatus.NOT_FOUND,
                    "未找到活动记录",
                    f"唯一 ID {canonical} 在 Local Forwarder 网站下没有会话记录。",
                    is_api=False,
                    send_body=send_body,
                )
                return
            page = render_detail_page(detail, base_path=self.app.base_path, tz=self.app.tz)
            self._send_html(HTTPStatus.OK, page, send_body=send_body)
            return

        if route == "/api/history" or route.startswith("/api/history/"):
            raw_id = ""
            if route.startswith("/api/history/"):
                raw_id = urllib.parse.unquote(route[len("/api/history/") :]).strip("/")
            else:
                raw_id = urllib.parse.parse_qs(parsed.query, keep_blank_values=True).get("distinct_id", [""])[0]
            canonical = normalize_uuid(raw_id)
            if canonical is None:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"ok": False, "error": "invalid_distinct_id", "message": "distinct_id 必须是标准 UUID"},
                    send_body=send_body,
                )
                return
            try:
                detail = self.app.repository.get_history(canonical)
            except HistoryQueryError:
                self._send_json(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    {"ok": False, "error": "database_unavailable", "message": "无法读取 Umami 活动记录"},
                    send_body=send_body,
                )
                return
            if detail is None:
                self._send_json(
                    HTTPStatus.NOT_FOUND,
                    {
                        "ok": False,
                        "error": "not_found",
                        "message": f"唯一 ID {canonical} 没有会话记录",
                    },
                    send_body=send_body,
                )
                return
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "website": {"id": detail.get("website_id"), "name": detail.get("website_name")},
                    "timezone": self.app.tz.key,
                    "distinct_id": detail["distinct_id"],
                    "summary": detail["summary"],
                    "sessions": detail["sessions"],
                    "events": detail["events"],
                },
                send_body=send_body,
            )
            return

        self._error(
            HTTPStatus.NOT_FOUND,
            "页面不存在",
            "请检查链接是否正确。",
            is_api=is_api_path,
            send_body=send_body,
        )

    def _safe_handle(self, *, send_body: bool) -> None:
        try:
            self._handle(send_body=send_body)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception:
            print("umami-history unexpected request error", file=sys.stderr)
            import traceback

            traceback.print_exc(file=sys.stderr)
            try:
                self._error(
                    HTTPStatus.INTERNAL_SERVER_ERROR,
                    "服务内部错误",
                    "读取活动历史时出现意外错误，请查看服务日志。",
                    is_api="/api/" in self.path,
                    send_body=send_body,
                )
            except (BrokenPipeError, ConnectionResetError):
                pass

    def do_GET(self) -> None:  # noqa: N802
        self._safe_handle(send_body=True)

    def do_HEAD(self) -> None:  # noqa: N802
        self._safe_handle(send_body=False)

    def do_POST(self) -> None:  # noqa: N802
        self._read_json_body()
        self._send_json(
            HTTPStatus.METHOD_NOT_ALLOWED,
            {"ok": False, "error": "method_not_allowed", "message": "只支持 GET 请求"},
        )

    def do_PUT(self) -> None:  # noqa: N802
        self.do_POST()

    def do_DELETE(self) -> None:  # noqa: N802
        self.do_POST()


class HistoryHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int], app: HistoryApplication) -> None:
        self.app = app
        super().__init__(address, HistoryHandler)


def create_server(
    host: str,
    port: int,
    repository: HistoryRepository,
    *,
    base_path: str = DEFAULT_BASE_PATH,
    tz: ZoneInfo | None = None,
) -> HistoryHTTPServer:
    timezone_value = tz or ZoneInfo(DEFAULT_TIMEZONE)
    app = HistoryApplication(repository, base_path=base_path, tz=timezone_value)
    return HistoryHTTPServer((host, port), app)


def main() -> int:
    host = os.environ.get("UMAMI_HISTORY_HOST", DEFAULT_HOST)
    port = int(os.environ.get("UMAMI_HISTORY_PORT", str(DEFAULT_PORT)))
    base_path = os.environ.get("UMAMI_HISTORY_BASE_PATH", DEFAULT_BASE_PATH)
    website_name = os.environ.get("UMAMI_HISTORY_WEBSITE_NAME", DEFAULT_WEBSITE_NAME)
    timezone_name = os.environ.get("UMAMI_HISTORY_TIMEZONE", DEFAULT_TIMEZONE)
    tz = ZoneInfo(timezone_name)
    repository = HistoryRepository(website_name=website_name, tz=tz)
    server = create_server(host, port, repository, base_path=base_path, tz=tz)
    print(f"Umami history listening on http://{host}:{port}{base_path}/", flush=True)
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
