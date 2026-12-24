"""Chạy từ thư mục dự án bằng py -m unittest discover -s tests."""
import json
import unittest
from http.client import HTTPConnection
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import firebase_app
import radar


POST_ID = "aBcDeFg1234567890xyz"
GROUP = "https://www.facebook.com/groups/123456789"
SEARCH = GROUP + "/search/?q=gia+su"
DIRECT = GROUP + "/posts/987654321/"
TEXT = "Em cần tìm gia sư lí ôn thi thptqg,hphi hssv"
ORIGIN = "chrome-extension://" + "a" * 32


class Matches(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(radar._app_posts, clear=True))
        self.enterContext(patch.object(radar, "_recent_events", []))
        self.enterContext(patch.object(radar, "log"))
        self.enterContext(patch.object(radar, "load_json", return_value={"ids": []}))
        self.enterContext(patch.object(radar, "save_json"))
        self.enterContext(patch.object(radar, "danh_gia_bai", return_value=(True, "Lý")))
        self.send = self.enterContext(patch.object(firebase_app, "gui", return_value=POST_ID))
        self.upgrade = self.enterContext(patch.object(firebase_app, "cap_nhat_link"))

    def ingest(self, url):
        item = {"groupName": "Gia Sư Online", "key": url, "href": url, "body": TEXT,
                "author": "A" if url == DIRECT else ""}
        return radar.xu_ly_thong_bao_extension([item], {})

    def test_direct_then_feed_no_second_push(self):
        first = self.ingest(DIRECT)
        second = self.ingest(SEARCH)
        self.assertEqual(first["matchedItems"][0]["postId"], POST_ID)
        self.assertEqual(second["matchedItems"][0]["postId"], POST_ID)
        self.assertEqual(second["matchedItems"][0]["link"], DIRECT)
        self.assertEqual(second["matched"], 0)
        self.send.assert_called_once()
        self.upgrade.assert_not_called()

    def test_feed_then_direct_only_upgrades_link(self):
        self.ingest(SEARCH)
        radar._app_posts[POST_ID]["status"] = "skip"
        second = self.ingest(DIRECT)
        self.upgrade.assert_called_once_with({}, POST_ID, DIRECT)
        self.assertEqual(second["matchedItems"][0]["link"], DIRECT)
        self.assertEqual(second["matchedItems"][0]["status"], "skip")
        self.send.assert_called_once()

    def test_ambiguous_different_group_and_short_text(self):
        self.ingest(DIRECT)
        self.assertIsNone(radar.tim_bai_trong_app(SEARCH.replace("123456789", "other"), TEXT))
        self.assertIsNone(radar.tim_bai_trong_app(DIRECT.replace("987654321", "555555555"), TEXT))
        radar._app_posts["other"] = {"link": DIRECT.replace("987654321", "555555555"), "text": TEXT}
        self.assertIsNone(radar.tim_bai_trong_app(SEARCH, TEXT))
        radar._app_posts["short"] = {"link": DIRECT, "text": "Tìm gia sư"}
        self.assertIsNone(radar.tim_bai_trong_app(SEARCH, "Tìm gia sư"))

    def test_read_existing_including_processed_posts(self):
        data = {"documents": [{
            "name": "projects/demo/databases/(default)/documents/posts/" + POST_ID,
            "fields": {"link": {"stringValue": DIRECT}, "text": {"stringValue": TEXT},
                       "status": {"stringValue": "done"}},
        }]}
        with patch.object(firebase_app, "_get_token", return_value=("stub", "demo")), \
                patch.object(firebase_app, "_http_json", return_value=(200, data, "")) as http:
            removed, active = firebase_app.dong_bo_bai({})
            http.assert_called_once()
        self.assertEqual(removed, 0)
        radar._app_posts.update(active)
        result = self.ingest(SEARCH)["matchedItems"][0]
        self.assertEqual((result["postId"], result["status"]), (POST_ID, "done"))
        self.send.assert_not_called()


class StatusEndpoint(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(radar, "log"))
        self.enterContext(patch.object(firebase_app, "_get_token", return_value=("test", "demo")))
        self.http = self.enterContext(patch.object(firebase_app, "_http_json", return_value=(200, {}, "")))
        self.server = radar.khoi_dong_cong_extension({"cong_extension": 0})
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def request(self, status="done", post_id=POST_ID, origin=ORIGIN):
        conn = HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)
        self.addCleanup(conn.close)
        conn.request("POST", "/post-status", json.dumps({"postId": post_id, "status": status}),
                     {"Origin": origin, "Content-Type": "application/json"})
        res = conn.getresponse()
        return res.status, json.loads(res.read())

    def test_update_existing_only(self):
        for status in ("done", "skip"):
            code, data = self.request(status)
            self.assertEqual(code, 200)
            self.assertEqual(data, {"ok": True, "postId": POST_ID, "status": status})
            method, url, _, payload = self.http.call_args.args
            self.assertEqual(method, "PATCH")
            self.assertTrue(urlsplit(url).path.endswith("/posts/" + POST_ID))
            params = parse_qs(urlsplit(url).query)
            self.assertEqual(params["currentDocument.exists"], ["true"])
            self.assertCountEqual(params["updateMask.fieldPaths"], ["opened", "status", "updatedAt"])
            self.assertEqual(payload["fields"]["opened"], {"booleanValue": False})
            self.assertEqual(payload["fields"]["status"], {"stringValue": status})

    def test_invalid_requests_and_deleted_post(self):
        self.assertEqual(self.request(origin="https://www.facebook.com")[0], 403)
        self.assertEqual(self.request("new")[0], 400)
        self.assertEqual(self.request(post_id="../settings/templates")[0], 400)
        self.http.assert_not_called()
        self.http.return_value = (404, {}, "")
        self.assertEqual(self.request()[0], 404)
        self.http.return_value = (503, {}, "")
        self.assertEqual(self.request()[0], 502)
