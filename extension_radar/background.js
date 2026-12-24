// Background service worker v3.5:
// - Lưu danh sách nhóm đã biết (knownGroups) & danh sách nhóm tích chọn (selectedGroupIds)
// - Chế độ 1 (rotate): dùng 1 tab ghim chạy nền, xoay vòng qua từng Group đã tích ở chế độ Bài mới nhất
// - Tự khôi phục alarm xoay vòng sau khi máy ngủ / Chrome cập nhật, chống kẹt fetch (timeout 4s)
// - Tự dọn sạch tên nhóm bị dính chữ thông báo cũ ("Chưa đọc...", "Bây giờ trong...", "Thông báo", "Đoạn chat")

const RADAR_INGEST = "http://127.0.0.1:8765/ingest";
const RADAR_HEALTH = "http://127.0.0.1:8765/health";
const RADAR_RECENT = "http://127.0.0.1:8765/recent";
const RADAR_STATUS = "http://127.0.0.1:8765/post-status";
const ALARM_ROTATE = "radar-rotate-group";

const SEED_GROUPS = [
  { id: "280811807457314", name: "Tìm Gia Sư – Kết Nối Học Sinh & Giáo Viên" },
  { id: "453699015081222", name: "Gia sư Hà Nội" },
  { id: "giasudaykemonline", name: "Gia Sư Online - Dạy Kèm Online" },
  { id: "giasudaytoan", name: "GIA SƯ TOÁN - GIA SƯ DẠY TOÁN" },
  { id: "timgiasumienphihn", name: "Tìm Gia Sư Miễn Phí Hà Nội" },
  { id: "congdonggiasusinhvien", name: "Cộng Đồng Gia Sư Sinh Viên" },
  { id: "giasuhanoi.banmai", name: "Gia sư Hà Nội (Ban Mai)" },
  { id: "vatlyphysics", name: "VẬT LÝ PHYSICS" },
  { id: "Trungtamgiasuhanoi", name: "Trung Tâm Gia Sư Hà Nội" },
  { id: "giaoviengiasutrogiang", name: "Giáo Viên - Gia Sư - Trợ Giảng" },
  { id: "vieclamgiaovientrogiangtimgiasu", name: "Việc Làm Giáo Viên, Trợ Giảng, Tìm Gia Sư" }
];

const DEFAULT_SELECTED = [
  "280811807457314",
  "453699015081222",
  "giasudaykemonline",
  "giasudaytoan",
  "timgiasumienphihn",
  "congdonggiasusinhvien"
];

function isPollutedGroupName(name) {
  if (!name) return true;
  const s = name.trim();
  if (s.length < 2 || s.length > 90) return true;
  return /^(Chưa đọc|Unread|Bây giờ trong|Thông báo|Đoạn chat|Notifications|Chats|Facebook|Menu)/i.test(s) || s.includes("Bây giờ trong ");
}

function cleanGroupName(name, id) {
  if (!name) return id;
  let s = String(name).trim().split("\n")[0].trim();
  // Nếu tên bị dính chuỗi thông báo cũ -> tách lấy tên nhóm sạch hoặc dùng ID tạm
  const m = s.match(/Bây giờ trong\s+([^:]{2,70})/i);
  if (m) return m[1].trim();
  if (isPollutedGroupName(s)) return id;
  return s;
}

async function fetchWithTimeout(url, opts = {}, ms = 4000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { cache: "no-store", ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function initDefaults() {
  const st = await chrome.storage.local.get(["knownGroups", "selectedGroupIds", "mode", "intervalSec"]);
  const map = new Map();
  for (const g of SEED_GROUPS) map.set(g.id, g);
  for (const g of st.knownGroups || []) {
    if (!g?.id) continue;
    const cleaned = cleanGroupName(g.name, g.id);
    const seed = map.get(g.id);
    const chosen = cleaned !== g.id ? cleaned : (seed?.name || g.id);
    map.set(g.id, { id: g.id, name: chosen });
  }
  const updates = { knownGroups: Array.from(map.values()) };
  if (!Array.isArray(st.selectedGroupIds)) {
    updates.selectedGroupIds = DEFAULT_SELECTED;
  }
  if (!st.mode) updates.mode = "rotate";
  if (!st.intervalSec) updates.intervalSec = 60;
  await chrome.storage.local.set(updates);
  await syncAlarm();
  await checkHealth();
}

async function syncAlarm() {
  const { mode = "rotate", intervalSec = 60, selectedGroupIds = [] } = await chrome.storage.local.get([
    "mode",
    "intervalSec",
    "selectedGroupIds",
  ]);
  await chrome.alarms.clear(ALARM_ROTATE);
  if (mode === "rotate" && selectedGroupIds.length > 0) {
    const periodMin = Math.max(0.75, (Number(intervalSec) || 60) / 60);
    chrome.alarms.create(ALARM_ROTATE, { delayInMinutes: 0.5, periodInMinutes: periodMin });
  }
}

async function ensureAlarm() {
  const { mode = "rotate", selectedGroupIds = [] } = await chrome.storage.local.get(["mode", "selectedGroupIds"]);
  if (mode !== "rotate" || !selectedGroupIds.length) return;
  const existing = await chrome.alarms.get(ALARM_ROTATE);
  if (!existing) {
    await syncAlarm();
  }
}

async function checkHealth() {
  try {
    const r = await fetchWithTimeout(RADAR_HEALTH, {}, 3500);
    if (r.ok) {
      chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
      chrome.action.setBadgeText({ text: "ON" });
      return true;
    }
  } catch {}
  chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
  chrome.action.setBadgeText({ text: "OFF" });
  return false;
}

async function stepRotateGroup(forceOpen = false) {
  const st = await chrome.storage.local.get([
    "mode",
    "selectedGroupIds",
    "knownGroups",
    "rotateIndex",
    "watcherTabId",
    "watcherWindowId",
    "useWindow",
  ]);
  if (!forceOpen && st.mode !== "rotate") return { ok: false, reason: "manual_mode" };
  const ids = st.selectedGroupIds || [];
  if (!ids.length) return { ok: false, reason: "no_groups" };

  const idx = ((st.rotateIndex || 0) % ids.length + ids.length) % ids.length;
  const gid = ids[idx];
  const gInfo = (st.knownGroups || []).find((x) => x.id === gid);
  const gLabel = cleanGroupName(gInfo?.name, gid);
  const targetUrl = `https://www.facebook.com/groups/${encodeURIComponent(gid)}/?sorting_setting=CHRONOLOGICAL&radar_watch=1`;

  let tab = null;
  let winId = st.watcherWindowId || null;
  if (st.watcherTabId) {
    try {
      tab = await chrome.tabs.get(st.watcherTabId);
    } catch {
      tab = null;
    }
  }
  if (!tab) {
    try {
      const existing = await chrome.tabs.query({ url: ["*://*.facebook.com/*radar_watch=1*"] });
      if (existing.length > 0) tab = existing[0];
    } catch {}
  }

  try {
    if (st.useWindow) {
      let winValid = false;
      if (tab?.windowId && winId && tab.windowId === winId) {
        try {
          await chrome.windows.get(winId);
          winValid = true;
        } catch {
          winValid = false;
        }
      }
      if (winValid && tab?.id) {
        await chrome.tabs.update(tab.id, { url: targetUrl, active: true });
      } else {
        const win = await chrome.windows.create({
          url: targetUrl,
          type: "popup",
          width: 520,
          height: 760,
          focused: false,
        });
        winId = win.id;
        tab = win.tabs?.[0] || null;
      }
    } else if (tab?.id) {
      await chrome.tabs.update(tab.id, { url: targetUrl, pinned: true });
    } else {
      tab = await chrome.tabs.create({ url: targetUrl, active: false, pinned: true });
    }
  } catch {
    try {
      tab = await chrome.tabs.create({ url: targetUrl, active: false, pinned: true });
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  await chrome.storage.local.set({
    watcherTabId: tab?.id || null,
    watcherWindowId: st.useWindow ? winId : null,
    rotateIndex: (idx + 1) % ids.length,
    currentWatchGroup: gLabel,
    lastRotateAt: new Date().toLocaleTimeString("vi-VN"),
  });
  return { ok: true, groupId: gid, groupName: gLabel };
}

chrome.runtime.onInstalled.addListener(() => initDefaults());
chrome.runtime.onStartup.addListener(() => initDefaults());

// Đảm bảo alarm luôn tồn tại mỗi khi Service Worker thức dậy sau khi máy ngủ hoặc Chrome cập nhật
ensureAlarm().catch(() => {});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_ROTATE) {
    stepRotateGroup(false).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "RADAR_POST_STATUS") {
    const { postId, status } = msg;
    if (_sender.id !== chrome.runtime.id || !/^https:\/\/(?:www|web)\.facebook\.com\//.test(_sender.url) ||
        !/^[A-Za-z0-9]{20}$/.test(postId) || !["done", "skip"].includes(status)) {
      sendResponse({ ok: false, error: "Không xác định được bài trong Radar." });
      return false;
    }
    fetchWithTimeout(RADAR_STATUS, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ postId, status }),
    }, 35000)
      .then(async (r) => {
        const data = await r.json();
        if (r.ok && data.ok && data.postId === postId && data.status === status) {
          sendResponse(data);
        } else {
          sendResponse({ ok: false, error: data.error || "Hãy khởi động lại Radar trên máy tính." });
        }
      })
      .catch(() => sendResponse({ ok: false, error: "Chưa kết nối được Radar. Kiểm tra Radar trên máy rồi thử lại." }));
    return true;
  }
  if (msg?.type === "RADAR_HEALTH") {
    Promise.all([checkHealth(), ensureAlarm()])
      .then(([ok]) => sendResponse({ ok }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg?.type === "RADAR_RECENT") {
    fetchWithTimeout(RADAR_RECENT, {}, 4000)
      .then((r) => r.json())
      .then((d) => sendResponse(d))
      .catch((err) => sendResponse({ ok: false, events: [], templates: {}, error: String(err) }));
    return true;
  }

  if (msg?.type === "RADAR_CONFIG_CHANGED") {
    syncAlarm()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg?.type === "RADAR_STEP_NOW") {
    stepRotateGroup(true)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg?.type === "RADAR_DISCOVERED_GROUPS" && Array.isArray(msg.groups)) {
    chrome.storage.local.get(["knownGroups"]).then(async (st) => {
      const map = new Map();
      for (const g of st.knownGroups || []) {
        if (g?.id) map.set(g.id, { id: g.id, name: cleanGroupName(g.name, g.id) });
      }
      let added = 0;
      for (const g of msg.groups) {
        if (!g?.id) continue;
        const incoming = cleanGroupName(g.name, g.id);
        const prev = map.get(g.id);
        const prevName = prev ? cleanGroupName(prev.name, g.id) : "";
        let betterName = prevName || incoming || g.id;
        if (incoming && incoming !== g.id && (!prevName || prevName === g.id || isPollutedGroupName(prev?.name))) {
          betterName = incoming;
        }
        if (!prev) added++;
        map.set(g.id, { id: g.id, name: betterName });
      }
      await chrome.storage.local.set({ knownGroups: Array.from(map.values()) });
      sendResponse({ ok: true, total: map.size, added });
    }).catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg?.type === "RADAR_NOTIFS" && Array.isArray(msg.items) && msg.items.length) {
    fetchWithTimeout(RADAR_INGEST, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: msg.items, force: !!msg.force }),
    }, 8000)
      .then((r) => r.json())
      .then(async (data) => {
        chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
        chrome.action.setBadgeText({ text: "ON" });
        const prev = await chrome.storage.local.get(["totalScanned", "totalMatched"]);
        await chrome.storage.local.set({
          totalScanned: (prev.totalScanned || 0) + (data.new || 0),
          totalMatched: (prev.totalMatched || 0) + (data.matched || 0),
          lastScanAt: new Date().toLocaleTimeString("vi-VN"),
        });
        sendResponse({ ok: true, data });
      })
      .catch((err) => {
        chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
        chrome.action.setBadgeText({ text: "OFF" });
        sendResponse({ ok: false, error: String(err) });
      });
    return true;
  }
  return false;
});
