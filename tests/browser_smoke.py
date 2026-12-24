"""Kiểm tra tiện ích thực với Edge + Playwright, không kết nối Facebook hoặc Firebase.

py -m unittest discover -s tests -p browser_smoke.py -v
"""
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright, expect
import firebase_app
import radar


ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "app" / "public"
GROUP = "https://www.facebook.com/groups/123456789"
LINK = GROUP + "/posts/987654321/"
SEARCH = GROUP + "/search/?q=gia+su"
TEXT = "Em cần tìm gia sư lí ôn thi thptqg,hphi hssv"
POST_ID, OTHER_ID = "a" * 20, "b" * 20

APP_STUB = """
const initializeApp = () => ({}), getAuth = () => ({}), getFirestore = () => ({});
function onAuthStateChanged(_, callback) { setTimeout(() => callback({}), 0); }
function onSnapshot(ref, cb) {
  if (ref !== "posts") return;
  window.refreshPosts = (list) => cb({
    docs: list.map(({id, ...post}) => ({id, data: () => post})), docChanges: () => []
  });
  window.refreshPosts(window.fixture);
}
const collection = (_, name) => name, query = name => name, doc = (_,name,id) => id;
const orderBy = () => {}, limit = () => {}, isSupported = async () => false;
const updateDoc = async () => {};
"""


class BrowserSmoke(unittest.TestCase):
    def setUp(self):
        self.docs = [
            dict(id=POST_ID, text=TEXT, link=SEARCH, status="skip", opened=True, comment="Mẫu Lý"),
            dict(id=OTHER_ID, text=TEXT, link=LINK, status="new", reason="Lý", comment="Mẫu Lý"),
        ]
        self.enterContext(patch.dict(radar._app_posts, {d["id"]: d for d in self.docs}, clear=True))
        self.enterContext(patch.object(radar, "log"))
        self.enterContext(patch.object(radar, "load_json", return_value={"ids": []}))
        self.enterContext(patch.object(radar, "save_json"))
        self.enterContext(patch.object(radar, "gui_thong_bao", side_effect=AssertionError("unexpected post")))
        self.enterContext(patch.object(firebase_app, "_get_token", return_value=("stub", "test")))
        self.http = self.enterContext(patch.object(firebase_app, "_http_json", return_value=(200, {}, "")))
        server = radar.khoi_dong_cong_extension({"cong_extension": 0})
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.port = server.server_port

        temp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        ext = temp / "extension"
        shutil.copytree(ROOT / "extension_radar", ext)
        for name in ("manifest.json", "background.js"):
            path = ext / name
            code = path.read_text(encoding="utf8").replace(":8765/", f":{self.port}/")
            path.write_text(code.replace('updates.mode = "rotate"', 'updates.mode = "manual"'), encoding="utf8")
        pw = self.enterContext(sync_playwright())
        self.ctx = pw.chromium.launch_persistent_context(
            str(temp / "profile"), headless=True, channel="msedge", viewport={"width": 1540, "height": 870},
            args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
        self.addCleanup(self.ctx.close)
        self.ctx.route("**/*", self.route)

    def route(self, route):
        url = urlsplit(route.request.url)
        if url.hostname == "127.0.0.1" and url.port == self.port:
            return route.continue_()
        if url.hostname == "radar.test" and url.path == "/":
            return route.fulfill(path=PUBLIC / "index.html", content_type="text/html; charset=utf-8")
        if url.hostname == "radar.test" and url.path == "/app.js":
            code = (PUBLIC / "app.js").read_text(encoding="utf8")
            code = APP_STUB + "\nwindow.fixture = " + json.dumps(self.docs) + ";\n" + code[code.index("const app ="):]
            return route.fulfill(body=code, content_type="text/javascript; charset=utf-8")
        if url.hostname == "radar.test" and url.path == "/style.css":
            return route.fulfill(path=PUBLIC / "style.css", content_type="text/css")
        if url.hostname == "www.facebook.com":
            if url.query == "q=hidden":
                return route.fulfill(content_type="text/html", body="<main></main>")
            card = f"""<article role="article" style="display:flex;width:600px;min-height:240px;margin:10px auto">
                <div style="width:100%;background:#fff">
                  <h3><a href="{LINK}">Gia Sư Online</a></h3>
                  <div data-ad-comet-preview="message" style="height:150px">{TEXT}</div>
                  <div role="button" aria-label="Thích">Thích</div>
                </div></article>"""
            return route.fulfill(content_type="text/html; charset=utf-8",
                                 body='<main role="main"><div role="feed">' + card + '</div></main>')
        return route.abort()

    def test_open_and_move(self):
        app = self.ctx.pages[0]
        app.goto("https://radar.test/")
        app.locator('[data-tab="skip"]').click(timeout=6000)
        with self.ctx.expect_page(timeout=6000) as opened:
            app.locator(".act-open").click(timeout=6000)
        page = opened.value
        page.set_default_timeout(6000)
        expect(page.locator(".radar-hs-bar")).to_have_count(1)
        expect(page).to_have_url(LINK)
        expect(page.locator("#rd-ta")).to_have_value("Mẫu Lý")
        expect(page.locator(".radar-hs-bar button")).to_have_count(3)
        self.assertEqual(page.locator("[data-ad-comet-preview]").bounding_box()["width"], 600)
        for selector, status in [(".radar-hs-bar", "done"), ("#radar-draft-floating", "skip")]:
            page.locator(selector + f' [data-status="{status}"]').click()
            expect(page.locator('.radar-hs-actions [aria-pressed=true][data-status="' + status + '"]')).to_have_count(2)
            method, url, _, payload = self.http.call_args.args
            self.assertEqual(method, "PATCH")
            self.assertTrue(urlsplit(url).path.endswith("/posts/" + POST_ID))
            self.assertEqual(payload["fields"]["status"]["stringValue"], status)
            self.docs[0].update(status=status, opened=False)
            app.evaluate("posts => window.refreshPosts(posts)", self.docs)
            app.locator(f'[data-tab="{status}"]').click()
            expect(app.locator("#count-" + status)).to_have_text("1")
            expect(app.locator("#count-new")).to_have_text("1")
            expect(app.locator(".card.opened")).to_have_count(0)
        self.http.return_value = (503, {}, "")
        page.locator('.radar-hs-bar [data-status="done"]').click()
        expect(page.locator(".radar-hs-bar [role=status]")).to_contain_text("Không lưu được")
        expect(page.locator('.radar-hs-bar [data-status="skip"]')).to_have_attribute("aria-pressed", "true")

        # Sau khi mở từ tìm kiếm, giữ mã bài và bản nháp khi chuyển sang permalink.
        page.goto(SEARCH + "#radar_q=" + TEXT + "&radar_cmt=Nhap&radar_id=" + POST_ID)
        expect(page).to_have_url(LINK)
        expect(page.locator("#rd-ta")).to_have_value("Nhap")
        # Khi Facebook chưa dựng thẻ, đối chiếu dữ liệu bài trong nhóm với đúng nội dung.
        page.goto(GROUP + "/search/?q=hidden#radar_q=" + TEXT + "&radar_cmt=Nhap&radar_id=" + POST_ID)
        expect(page.locator("#rd-ta")).to_have_value("Nhap")
        page.evaluate("""stories => window.postMessage({type:"RADAR_SJS_STORIES", stories}, location.origin)""",
                      [{"href": LINK.replace("123456789", "999999999"), "body": TEXT},
                       {"href": LINK, "body": TEXT}])
        expect(page).to_have_url(LINK)
        expect(page.locator("#rd-ta")).to_have_value("Nhap")
        # Không mở từ app, chỉ có kết quả quét thẻ.
        page.goto(GROUP + "/")
        expect(page.locator('.radar-hs-bar [data-status="done"]')).to_be_visible()
        self.http.return_value = (200, {}, "")
        page.locator('.radar-hs-bar [data-status="done"]').click()
        expect(page.locator(".radar-hs-bar [role=status]")).to_contain_text("Đã chuyển")
        self.assertTrue(urlsplit(self.http.call_args.args[1]).path.endswith("/posts/" + OTHER_ID))
