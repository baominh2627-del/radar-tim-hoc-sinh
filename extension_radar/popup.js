const $ = (s) => document.querySelector(s);
const RESERVED = new Set(["feed", "discover", "joins", "create", "notifications", "search"]);

function parseGroupFromTab(tab) {
  if (!tab?.url) return null;
  try {
    const u = new URL(tab.url);
    if (!u.hostname.includes("facebook.com")) return null;
    const m = u.pathname.match(/^\/groups\/([^/?#]+)/);
    if (m && !RESERVED.has(m[1].toLowerCase())) {
      const name = (tab.title || m[1]).replace(/^\(\d+\)\s*/, "").replace(/\s*\|\s*Facebook.*$/i, "").trim();
      return { id: m[1], name: name || m[1] };
    }
  } catch {}
  return null;
}

async function fetchLocalJson(path, ms = 3000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(`http://127.0.0.1:8765${path}`, { cache: "no-store", signal: ctrl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function renderRecent(evs) {
  const box = $("#recent");
  if (!evs || !evs.length) return;
  box.innerHTML = "";
  for (const ev of evs.slice(0, 6)) {
    const d = document.createElement("div");
    d.className = "ev" + (ev.ok ? " hit" : "");
    d.textContent = `${ev.ok ? "✅ ĐẠT" : "⏭"} [${ev.time}] ${ev.snippet || ev.group} — (${ev.reason})`;
    box.appendChild(d);
  }
}

async function refreshUI() {
  chrome.runtime.sendMessage({ type: "RADAR_HEALTH" }, async (res) => {
    const swErr = chrome.runtime.lastError;
    if (!swErr && res?.ok) {
      $("#status").textContent = "🟢 Đang kết nối radar.py chạy ngầm";
      return;
    }
    // Dự phòng: gọi thẳng http://127.0.0.1:8765/health từ popup phòng khi Service Worker vừa ngủ dậy
    const direct = await fetchLocalJson("/health");
    if (direct?.ok) {
      $("#status").textContent = "🟢 Đang kết nối radar.py chạy ngầm";
      chrome.runtime.sendMessage({ type: "RADAR_CONFIG_CHANGED" }, () => void chrome.runtime.lastError);
    } else {
      $("#status").textContent = "🔴 Chưa bật radar.py — hãy chạy chay_ngam_radar.vbs";
    }
  });

  const st = await chrome.storage.local.get([
    "mode", "intervalSec", "selectedGroupIds", "knownGroups", "currentWatchGroup", "lastRotateAt", "useWindow"
  ]);
  const selected = new Set(st.selectedGroupIds || []);
  $("#mode").value = st.mode || "rotate";
  $("#interval").value = String(st.intervalSec || 60);
  if ($("#use-window")) $("#use-window").checked = !!st.useWindow;
  $("#row-interval").style.display = ($("#mode").value === "rotate") ? "flex" : "none";
  $("#grp-count").textContent = selected.size;
  $("#watch-info").textContent = st.currentWatchGroup
    ? `Đang canh: ${st.currentWatchGroup}` + (st.lastRotateAt ? ` (${st.lastRotateAt})` : "")
    : "Bấm 'Chuyển nhóm ngay' để mở tab canh tự động.";

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const curGrp = parseGroupFromTab(tab);
  const addBtn = $("#add-current");
  if (curGrp) {
    addBtn.classList.remove("hidden");
    const isTicked = selected.has(curGrp.id);
    addBtn.textContent = isTicked
      ? `✅ Nhóm "${curGrp.name.slice(0, 26)}" đã được tích canh`
      : `➕ Tích chọn nhóm "${curGrp.name.slice(0, 26)}"`;
    addBtn.onclick = async () => {
      const map = new Map((st.knownGroups || []).map((g) => [g.id, g]));
      map.set(curGrp.id, curGrp);
      if (selected.has(curGrp.id)) selected.delete(curGrp.id);
      else selected.add(curGrp.id);
      await chrome.storage.local.set({
        knownGroups: Array.from(map.values()),
        selectedGroupIds: Array.from(selected),
      });
      chrome.runtime.sendMessage({ type: "RADAR_CONFIG_CHANGED" });
      refreshUI();
    };
  } else {
    addBtn.classList.add("hidden");
  }

  chrome.runtime.sendMessage({ type: "RADAR_RECENT" }, async (res) => {
    const swErr = chrome.runtime.lastError;
    if (!swErr && res?.events?.length) {
      renderRecent(res.events);
      return;
    }
    const direct = await fetchLocalJson("/recent");
    if (direct?.events?.length) {
      renderRecent(direct.events);
    }
  });
}

$("#mode").onchange = async (e) => {
  await chrome.storage.local.set({ mode: e.target.value });
  chrome.runtime.sendMessage({ type: "RADAR_CONFIG_CHANGED" });
  refreshUI();
};

$("#interval").onchange = async (e) => {
  await chrome.storage.local.set({ intervalSec: Number(e.target.value) });
  chrome.runtime.sendMessage({ type: "RADAR_CONFIG_CHANGED" });
};

if ($("#use-window")) {
  $("#use-window").onchange = async (e) => {
    await chrome.storage.local.set({ useWindow: e.target.checked, watcherTabId: null, watcherWindowId: null });
    chrome.runtime.sendMessage({ type: "RADAR_CONFIG_CHANGED" });
  };
}

$("#open-groups").onclick = () => chrome.runtime.openOptionsPage();

$("#step-now").onclick = () => {
  chrome.runtime.sendMessage({ type: "RADAR_STEP_NOW" }, () => setTimeout(refreshUI, 400));
};

$("#scan-now").onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id && tab.url && tab.url.includes("facebook.com")) {
    $("#status").textContent = "🔍 Đang quét trang Facebook hiện tại...";
    chrome.tabs.sendMessage(tab.id, { type: "FORCE_SCAN" }, (res) => {
      if (chrome.runtime.lastError || !res?.ok) {
        // Tab FB này mở từ trước khi bấm Reload tiện ích -> tự tải lại tab để nạp bản mới nhất!
        $("#status").textContent = "🔄 Đang tự F5 tab Facebook để kết nối bản mới...";
        chrome.tabs.reload(tab.id);
        setTimeout(refreshUI, 3500);
        return;
      }
      setTimeout(refreshUI, 1000);
    });
  } else {
    $("#status").textContent = "ℹ️ Hãy đứng ở tab Facebook rồi bấm Quét trang này";
  }
};

$("#open-app").onclick = () => {
  chrome.tabs.create({ url: "https://tool-tu-dong-fb.web.app/", active: true });
};

refreshUI();
