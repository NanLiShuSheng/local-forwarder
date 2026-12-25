#!/usr/bin/env python3
"""Unit tests for the local Umami full-history http service."""

from __future__ import annotations

import http.client
import json
import sys
import threading
import unittest
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))

import server

SAMPLE_ID = "ecf29cce-23c1-4318-8a94-741854f0bff0"
UNKNOWN_ID = "00000000-0000-4000-8000-000000000000"


class FakeRepository:
    website_name = "Local Forwarder"

    def __init__(self, detail: dict | None) -> None:
        self.detail = detail

    def list_ids(self) -> dict:
        return {
            "website_id": "4071ca4f-68fe-46f6-a520-910960eb5841",
            "website_name": "Local Forwarder",
            "items": [
                {
                    "distinct_id": SAMPLE_ID,
                    "session_count": 2,
                    "event_count": 122,
                    "first_seen_at": "2026-12-15T22:30:22.000+08:00",
                    "last_seen_at": "2026-12-24T14:56:07.581+08:00",
                    "versions": ["3.5.5", "3.5.8"],
                }
            ],
        }

    def get_history(self, canonical_distinct_id: str) -> dict | None:
        if canonical_distinct_id != SAMPLE_ID:
            return None
        return self.detail


class ServerTests(unittest.TestCase):
    def make_detail(self) -> dict:
        return {
            "distinct_id": SAMPLE_ID,
            "website_id": "4071ca4f-68fe-46f6-a520-910960eb5841",
            "website_name": "Local Forwarder",
            "summary": {
                "session_count": 2,
                "event_count": 2,
                "first_seen_at": "2026-12-15T22:30:22.000+08:00",
                "last_seen_at": "2026-12-24T14:56:07.581+08:00",
                "versions": ["3.5.5", "3.5.8"],
            },
            "sessions": [
                {
                    "session_id": "session-one",
                    "created_at": "2026-12-15T22:30:22.000+08:00",
                    "browser": "Chrome",
                    "os": "Windows",
                    "device": "Desktop",
                    "screen": "",
                    "language": "zh-CN",
                    "country": "CN",
                    "region": "",
                    "city": "",
                    "event_count": 1,
                    "first_event_at": "2026-12-15T22:30:22.000+08:00",
                    "last_event_at": "2026-12-15T22:30:22.000+08:00",
                },
                {
                    "session_id": "session-two",
                    "created_at": "2026-12-24T14:52:47.410+08:00",
                    "browser": "Chrome",
                    "os": "Windows",
                    "device": "Desktop",
                    "screen": "",
                    "language": "zh-CN",
                    "country": "CN",
                    "region": "",
                    "city": "",
                    "event_count": 1,
                    "first_event_at": "2026-12-24T14:55:51.198+08:00",
                    "last_event_at": "2026-12-24T14:55:51.198+08:00",
                },
            ],
            "events": [
                {
                    "event_id": "event-two",
                    "session_id": "session-two",
                    "created_at": "2026-12-24T14:55:51.198+08:00",
                    "url_path": "/启动应用",
                    "url_query": "appVersion=3.5.8",
                    "page_title": "启动应用",
                    "event_type": 1,
                    "visit_id": "visit-two",
                    "properties": {
                        "event_name": "app_launch",
                        "event_label": "<script>alert(1)</script>",
                        "app_version": "3.5.8",
                        "platform": "win32",
                        "arch": "x64",
                    },
                },
                {
                    "event_id": "event-one",
                    "session_id": "session-one",
                    "created_at": "2026-12-15T22:30:22.000+08:00",
                    "url_path": "/启动代理",
                    "url_query": "result=success",
                    "page_title": "启动代理",
                    "event_type": 2,
                    "visit_id": "visit-one",
                    "properties": {
                        "event_name": "proxy_start",
                        "event_label": "启动代理",
                        "app_version": "3.5.5",
                        "result": "success",
                        "result_label": "成功",
                    },
                },
            ],
        }

    def setUp(self) -> None:
        self.httpd = server.create_server(
            "127.0.0.1",
            0,
            FakeRepository(self.make_detail()),
            base_path="/activity-history",
            tz=ZoneInfo("Asia/Shanghai"),
        )
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.httpd.server_address[1]

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)

    def request(self, path: str) -> tuple[int, dict[str, str], bytes]:
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        connection.request("GET", path)
        response = connection.getresponse()
        body = response.read()
        headers = {key.lower(): value for key, value in response.getheaders()}
        connection.close()
        return response.status, headers, body

    def test_list_page_links_to_full_history(self) -> None:
        status, headers, body = self.request("/activity-history/")
        text = body.decode("utf-8")
        self.assertEqual(status, 200)
        self.assertEqual(headers["content-type"], "text/html; charset=utf-8")
        self.assertEqual(headers["cache-control"], "no-store")
        self.assertIn("全量活动历史", text)
        self.assertIn(SAMPLE_ID, text)
        self.assertIn(f'href="/activity-history/id/{SAMPLE_ID}"', text)
        self.assertIn(">3.5.8<", text)

    def test_detail_page_escapes_and_shows_every_event(self) -> None:
        status, _, body = self.request(f"/activity-history/id/{SAMPLE_ID}")
        text = body.decode("utf-8")
        self.assertEqual(status, 200)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", text)
        self.assertNotIn("<script>alert(1)</script>", text)
        self.assertIn("2026-12-24", text)
        self.assertIn("2026-12-15", text)
        self.assertIn("启动代理", text)
        self.assertIn("全部事件（2）", text)

    def test_json_endpoints(self) -> None:
        status, _, body = self.request("/activity-history/api/ids")
        payload = json.loads(body)
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["count"], 1)
        self.assertEqual(payload["items"][0]["versions"], ["3.5.5", "3.5.8"])

        status, _, body = self.request(f"/activity-history/api/history/{SAMPLE_ID}")
        payload = json.loads(body)
        self.assertEqual(status, 200)
        self.assertEqual(payload["summary"]["event_count"], 2)
        self.assertEqual(len(payload["events"]), 2)
        self.assertEqual(payload["timezone"], "Asia/Shanghai")

        status, _, body = self.request("/activity-history/api/history?distinct_id=not-a-uuid")
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"], "invalid_distinct_id")

        status, _, body = self.request(f"/activity-history/api/history/{UNKNOWN_ID}")
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body)["error"], "not_found")

    def test_redirects_health_and_unknown_routes(self) -> None:
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        connection.request("GET", "/activity-history")
        response = connection.getresponse()
        response.read()
        self.assertEqual(response.status, 308)
        self.assertEqual(response.getheader("Location"), "/activity-history/")
        connection.close()

        status, _, body = self.request("/healthz")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["ok"])

        status, _, _ = self.request("/not-in-scope")
        self.assertEqual(status, 404)


class RepositoryTests(unittest.TestCase):
    def test_uuid_validation_and_sql_literals(self) -> None:
        self.assertEqual(server.normalize_uuid(SAMPLE_ID.upper()), SAMPLE_ID)
        self.assertIsNone(server.normalize_uuid("x'; drop table website_event; --"))
        self.assertEqual(server.sql_literal("a'b"), "'a''b'")

    def test_version_sorting_is_natural(self) -> None:
        self.assertEqual(
            server.sort_versions(["3.5.10", "3.5.8", "3.5.5", "3.5.8"]),
            ["3.5.5", "3.5.8", "3.5.10"],
        )

    def test_repository_normalizes_utc_timestamps_to_shanghai(self) -> None:
        detail_payload = {
            "distinct_id": SAMPLE_ID,
            "website_id": "site",
            "website_name": "Local Forwarder",
            "summary": {
                "session_count": 2,
                "event_count": 2,
                "first_seen_at": "2026-12-15T14:30:22+00:00",
                "last_seen_at": "2026-12-24T06:56:07.581+00:00",
                "versions": ["3.5.8", "3.5.5"],
            },
            "sessions": [
                {
                    "session_id": "session-one",
                    "created_at": "2026-12-15T14:30:22+00:00",
                    "event_count": 1,
                    "first_event_at": "2026-12-15T14:30:22+00:00",
                    "last_event_at": "2026-12-15T14:30:22+00:00",
                }
            ],
            "events": [
                {
                    "event_id": "event-one",
                    "session_id": "session-one",
                    "created_at": "2026-12-15T14:30:22+00:00",
                    "properties": {"app_version": "3.5.5"},
                }
            ],
        }
        seen_sql = []

        def runner(sql: str) -> str:
            seen_sql.append(sql)
            return json.dumps(detail_payload)

        repository = server.HistoryRepository(
            query_runner=runner,
            tz=ZoneInfo("Asia/Shanghai"),
        )
        detail = repository.get_history(SAMPLE_ID.upper())
        self.assertIsNotNone(detail)
        assert detail is not None
        self.assertEqual(detail["summary"]["first_seen_at"], "2026-12-15T22:30:22.000+08:00")
        self.assertEqual(detail["summary"]["last_seen_at"], "2026-12-24T14:56:07.581+08:00")
        self.assertEqual(detail["summary"]["versions"], ["3.5.5", "3.5.8"])
        self.assertEqual(detail["events"][0]["created_at"], "2026-12-15T22:30:22.000+08:00")
        self.assertIn(f"'{SAMPLE_ID}'", seen_sql[0])

    def test_unknown_id_returns_none_without_running_event_aggregation(self) -> None:
        def runner(sql: str) -> str:
            return json.dumps(
                {
                    "distinct_id": UNKNOWN_ID,
                    "summary": {"session_count": 0, "event_count": 0},
                    "sessions": [],
                    "events": [],
                }
            )

        repository = server.HistoryRepository(
            query_runner=runner,
            tz=ZoneInfo("Asia/Shanghai"),
        )
        self.assertIsNone(repository.get_history(UNKNOWN_ID))


if __name__ == "__main__":
    unittest.main()
