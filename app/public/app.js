import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, onAuthStateChanged, signOut,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, collection, query, orderBy, limit, onSnapshot, doc, updateDoc, deleteDoc, setDoc, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  getMessaging, getToken, onMessage, isSupported,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging.js";

const app = initializeApp(self.FIREBASE_CONFIG);
const auth = getAuth(app);
const db = getFirestore(app);

const $ = (s) => document.querySelector(s);
let posts = [];
let templates = { toan: "", ly: "", hoa: "", ngau_nhien: "" };
let currentTab = "new";
let focusId = new URLSearchParams(location.search).get("id");
let unsub = null;
let unsubTpls = null;
let swReg = null;

// Lưu các bài đã bấm nút Copy để hiện viền in đậm (bền qua reload + đồng bộ Firestore)
const CLICKED_STORE_KEY = "radar_clicked_ids_v1";
const clickedIds = new Set((() => {
  try { return JSON.parse(localStorage.getItem(CLICKED_STORE_KEY) || "[]"); }
  catch { return []; }
})());

function saveClickedIds() {
  try { localStorage.setItem(CLICKED_STORE_KEY, JSON.stringify([...clickedIds])); } catch {}
}

function markCardOpened(id, el) {
  clickedIds.add(id);
  saveClickedIds();
  if (el) el.classList.add("opened");
  updateDoc(doc(db, "posts", id), { opened: true }).catch(() => {});
}

// ---------------------------------------------------------------- tiện ích
function toast(msg, ms = 2500) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), ms);
}

async function copyText(txt, okMsg = "📋 Đã sao chép!") {
  if (!txt || !txt.trim()) return toast("Chưa có nội dung để sao chép");
  try {
    await navigator.clipboard.writeText(txt);
    toast(okMsg);
  } catch {
    toast("Không copy tự động được, hãy bôi đen copy tay");
  }
}

function guessTemplateByReason(reason = "") {
  if (reason.includes("Toán") && templates.toan) return templates.toan;
  if (reason.includes("Lý") && templates.ly) return templates.ly;
  if (reason.includes("Hóa") && templates.hoa) return templates.hoa;
  return templates.toan || templates.ly || templates.hoa || templates.ngau_nhien || "";
}

const RESERVED_GROUP_SLUGS = new Set([
  "feed", "discover", "joins", "create", "notifications", "search", "categories", "your_groups",
]);

const SEARCH_FILLER_WORDS = new Set([
  "ạ", "a", "nha", "nhé", "nhe", "nhỉ", "nhi", "ơi", "oi", "với", "voi", "huhu", "hic", "hicc", "mn", "mng",
]);

function buildGroupSearchQuery(text) {
  const raw = (text || "").replace(/https?:\/\/\S+/gi, " ").trim();
  if (!raw) return "";
  const firstClause = raw.split(/[\n.!?,;()]+/).map((s) => s.trim()).find((s) => s.length >= 12) || raw;
  const source = firstClause.split(/\s+/).length >= 4 ? firstClause : raw;
  const cleaned = source
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const words = cleaned.split(" ").filter((w) => w && !SEARCH_FILLER_WORDS.has(w.toLowerCase()));
  const list = words.length >= 3 ? words : cleaned.split(" ").filter(Boolean);
  let out = "";
  for (const w of list.slice(0, 8)) {
    if (out && out.length + 1 + w.length > 48) break;
    out = out ? `${out} ${w}` : w;
  }
  return out || cleaned.slice(0, 48).trim();
}

function facebookLink(raw) {
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || !/^(?:(?:www|web|m)\.)?facebook\.com$/i.test(url.hostname)) return null;
    const clean = new URL("https://www.facebook.com");
    clean.pathname = url.pathname;
    clean.search = url.search;
    return clean;
  } catch { return null; }
}

function resolveOpenLink(rawLink, postText) {
  const base = facebookLink(rawLink);
  if (!base) return "";
  const group = base.pathname.match(/^\/groups\/([\w.-]+)(?:\/search)?\/?$/i)?.[1];
  if (!group || RESERVED_GROUP_SLUGS.has(group.toLowerCase())) return base.href;
  const groupUrl = "https://www.facebook.com/groups/" + group;
  const direct = base.searchParams.get("multi_permalinks") || base.searchParams.get("story_fbid");
  if (/^(?:\d+|pfbid[A-Za-z0-9]+)$/.test(direct)) return groupUrl + "/posts/" + direct + "/";

  // Một số bài cũ có cả bản từ bảng tin (link tìm kiếm) và bản JSON (link bài).
  // Giữ nguyên ID của thẻ được bấm, chỉ mượn đường dẫn nếu khớp duy nhất.
  const normalize = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const text = normalize(postText);
  const ids = new Set();
  if (text.length >= 24) {
    for (const p of posts) {
      if (normalize(p.text) !== text) continue;
      const m = facebookLink(p.link)?.pathname.match(/^\/groups\/([\w.-]+)\/(?:posts|permalink)\/(\d+|pfbid[A-Za-z0-9]+)\/?$/i);
      if (m && m[1].toLowerCase() === group.toLowerCase()) ids.add(m[2]);
    }
  }
  if (ids.size === 1) return groupUrl + "/posts/" + [...ids][0] + "/";
  const q = buildGroupSearchQuery(postText);
  return q ? groupUrl + "/search/?q=" + encodeURIComponent(q) : base.href;
}

function timeAgo(date) {
  if (!date) return "";
  const s = Math.floor((Date.now() - date.getTime()) / 1000);
  if (s < 60) return "vừa xong";
  if (s < 3600) return `${Math.floor(s / 60)} phút trước`;
  if (s < 86400) return `${Math.floor(s / 3600)} giờ trước`;
  return date.toLocaleString("vi-VN");
}

const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
const isStandalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;

// ---------------------------------------------------------------- đăng nhập
$("#btn-login").onclick = async () => {
  const provider = new GoogleAuthProvider();
  try {
    await signInWithPopup(auth, provider);
  } catch (e) {
    if (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment") {
      await signInWithRedirect(auth, provider);
    } else {
      $("#login-error").textContent = e.message;
    }
  }
};
$("#btn-logout").onclick = () => signOut(auth);

onAuthStateChanged(auth, async (user) => {
  if (unsub) { unsub(); unsub = null; }
  if (unsubTpls) { unsubTpls(); unsubTpls = null; }
  if (!user) {
    $("#login").classList.remove("hidden");
    $("#main").classList.add("hidden");
    return;
  }
  if (self.OWNER_EMAIL && user.email !== self.OWNER_EMAIL) {
    $("#login-error").textContent = `Tài khoản ${user.email} không có quyền dùng app này.`;
    await signOut(auth);
    return;
  }
  $("#login").classList.add("hidden");
  $("#main").classList.remove("hidden");
  if (isIOS && !isStandalone) $("#ios-hint").classList.remove("hidden");
  listenTemplates();
  listenPosts();
  initPush(false);
});

// ---------------------------------------------------------------- mẫu bình luận nhanh
function listenTemplates() {
  unsubTpls = onSnapshot(doc(db, "settings", "templates"), (snap) => {
    if (snap.exists()) {
      const d = snap.data();
      templates = {
        toan: d.toan || "",
        ly: d.ly || "",
        hoa: d.hoa || "",
        ngau_nhien: d.ngau_nhien || "",
      };
      if (document.activeElement !== $("#tpl-toan")) $("#tpl-toan").value = templates.toan;
      if (document.activeElement !== $("#tpl-ly")) $("#tpl-ly").value = templates.ly;
      if (document.activeElement !== $("#tpl-hoa")) $("#tpl-hoa").value = templates.hoa;
      if (document.activeElement !== $("#tpl-ngau_nhien")) $("#tpl-ngau_nhien").value = templates.ngau_nhien;
      render();
    }
  });
}

document.querySelectorAll("[data-copy-tpl]").forEach((btn) => {
  btn.onclick = () => {
    const k = btn.dataset.copyTpl;
    const label = { toan: "Toán", ly: "Lý", hoa: "Hóa", ngau_nhien: "Ngẫu nhiên" }[k] || k;
    const val = $(`#tpl-${k}`).value;
    copyText(val, `📋 Đã sao chép mẫu môn ${label}!`);
  };
});

$("#btn-save-tpls").onclick = async () => {
  const data = {
    toan: $("#tpl-toan").value.trim(),
    ly: $("#tpl-ly").value.trim(),
    hoa: $("#tpl-hoa").value.trim(),
    ngau_nhien: $("#tpl-ngau_nhien").value.trim(),
    updatedAt: serverTimestamp(),
  };
  await setDoc(doc(db, "settings", "templates"), data, { merge: true });
  toast("✅ Đã lưu mẫu bình luận!");
};

// ---------------------------------------------------------------- dữ liệu bài viết
const AUTO_DELETE_MS = 48 * 3600 * 1000;
let lastAutoCleanupAt = 0;

function cleanupOldProcessedPosts(list) {
  const now = Date.now();
  if (now - lastAutoCleanupAt < 10 * 60 * 1000) return;
  lastAutoCleanupAt = now;
  const expired = list.filter((p) => {
    if (p.status !== "done" && p.status !== "skip") return false;
    const refDate = p.updatedAt?.toDate?.() || p.createdAt?.toDate?.();
    return refDate && now - refDate.getTime() >= AUTO_DELETE_MS;
  });
  for (const p of expired) {
    deleteDoc(doc(db, "posts", p.id)).catch(() => {});
  }
}

function listenPosts() {
  const q = query(collection(db, "posts"), orderBy("createdAt", "desc"), limit(200));
  let first = true;
  unsub = onSnapshot(q, (snap) => {
    posts = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const activeIds = new Set(posts.filter((p) => p.opened !== false).map((p) => p.id));
    let pruned = false;
    for (const cid of [...clickedIds]) {
      if (!activeIds.has(cid)) { clickedIds.delete(cid); pruned = true; }
    }
    if (pruned) saveClickedIds();
    cleanupOldProcessedPosts(posts);
    if (!first) {
      const added = snap.docChanges().filter((c) => c.type === "added").length;
      if (added) toast(`🔔 Có ${added} bài mới!`);
    }
    first = false;
    if (focusId) {
      const p = posts.find((x) => x.id === focusId);
      if (p && (p.status || "new") !== "new") focusId = null;
      if (new URLSearchParams(location.search).has("id")) {
        const cleanUrl = new URL(location.href);
        cleanUrl.searchParams.delete("id");
        history.replaceState(history.state, "", cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
      }
    }
    render();
  }, (err) => toast("Lỗi tải dữ liệu: " + err.message, 5000));
}

async function setStatus(id, status) {
  if (focusId === id) focusId = null;
  clickedIds.delete(id);
  saveClickedIds();
  await updateDoc(doc(db, "posts", id), { status, opened: false, updatedAt: serverTimestamp() });
}

// ---------------------------------------------------------------- giao diện
document.querySelectorAll(".tab").forEach((b) => {
  b.onclick = () => { currentTab = b.dataset.tab; focusId = null; render(); };
});

function render() {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === currentTab));
  $("#count-new").textContent = posts.filter((p) => (p.status || "new") === "new").length;
  $("#count-done").textContent = posts.filter((p) => p.status === "done").length;
  $("#count-skip").textContent = posts.filter((p) => p.status === "skip").length;

  const list = $("#list");
  list.innerHTML = "";
  const items = posts.filter((p) => (p.status || "new") === currentTab);
  $("#empty").classList.toggle("hidden", items.length > 0);
  const tpl = $("#card-tpl");

  for (const p of items) {
    const el = tpl.content.firstElementChild.cloneNode(true);
    el.querySelector(".reason").textContent = p.reason || "";
    el.querySelector(".time").textContent = timeAgo(p.createdAt?.toDate?.());
    el.querySelector(".subject").textContent = p.subject || "";
    const text = el.querySelector(".text");
    text.textContent = p.text || "";
    if ((p.text || "").length > 300) {
      text.classList.add("clamp");
      const more = el.querySelector(".more");
      more.classList.remove("hidden");
      more.onclick = () => { text.classList.toggle("clamp"); more.textContent = text.classList.contains("clamp") ? "Xem thêm" : "Thu gọn"; };
    }
    const ta = el.querySelector(".comment");
    ta.value = p.comment || guessTemplateByReason(p.reason);

    el.querySelectorAll("[data-pick]").forEach((chip) => {
      chip.onclick = () => {
        const k = chip.dataset.pick;
        const label = { toan: "Toán", ly: "Lý", hoa: "Hóa", ngau_nhien: "Ngẫu nhiên" }[k] || k;
        const val = $(`#tpl-${k}`)?.value || templates[k] || "";
        if (val) {
          ta.value = val;
          copyText(val, `📋 Đã đổi & copy mẫu ${label}!`);
        }
      };
    });

    el.querySelector(".act-open").onclick = () => {
      markCardOpened(p.id, el);
      const cmt = ta.value.trim();
      if (cmt) {
        copyText(cmt, "📋 Đã copy bình luận — dán vào Facebook nhé!");
      }
      const base = resolveOpenLink(p.link, p.text || "");
      if (base) {
        const snippet = (p.text || "").replace(/\s+/g, " ").trim().slice(0, 180);
        const hash = new URLSearchParams();
        hash.set("radar_id", p.id);
        hash.set("radar_status", p.status || "new");
        if (snippet) hash.set("radar_q", snippet);
        if (cmt) hash.set("radar_cmt", cmt);
        window.open(`${base}#${hash.toString()}`, "_blank", "noopener");
      } else {
        toast("Bài này không có link trực tiếp");
      }
    };
    el.querySelector(".act-done").onclick = () => setStatus(p.id, "done");
    el.querySelector(".act-skip").onclick = () => setStatus(p.id, "skip");
    const restore = el.querySelector(".act-restore");
    if (currentTab !== "new") {
      restore.classList.remove("hidden");
      restore.onclick = () => setStatus(p.id, "new");
      el.querySelector(currentTab === "done" ? ".act-done" : ".act-skip").classList.add("hidden");
    }

    if (clickedIds.has(p.id) || p.opened) el.classList.add("opened");
    if (p.id === focusId) el.classList.add("highlight");
    list.appendChild(el);
  }
  if (focusId) {
    const h = list.querySelector(".highlight");
    if (h) h.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

// ---------------------------------------------------------------- thông báo đẩy
async function initPush(askPermission) {
  const btn = $("#btn-notify");
  if (!("serviceWorker" in navigator) || !(await isSupported())) {
    btn.textContent = isIOS ? "🔔 Cần thêm vào MH chính" : "🔕 Trình duyệt không hỗ trợ";
    btn.disabled = true;
    return;
  }
  swReg = swReg || await navigator.serviceWorker.register("/firebase-messaging-sw.js");

  if (Notification.permission === "denied") {
    btn.textContent = "🔕 Thông báo bị chặn";
    btn.onclick = () => toast("Hãy cho phép thông báo trong cài đặt trình duyệt/điện thoại", 5000);
    return;
  }
  if (Notification.permission !== "granted") {
    btn.textContent = "🔔 Bật thông báo";
    btn.onclick = () => initPush(true);
    if (!askPermission) return;
    const perm = await Notification.requestPermission();
    if (perm !== "granted") return initPush(false);
  }

  try {
    const messaging = getMessaging(app);
    const token = await getToken(messaging, { vapidKey: self.VAPID_KEY, serviceWorkerRegistration: swReg });
    await setDoc(doc(db, "tokens", token), {
      token, ua: navigator.userAgent, updatedAt: serverTimestamp(),
    });
    btn.textContent = "🔔 Đã bật";
    btn.classList.add("on");
    btn.onclick = () => toast("Thiết bị này đã nhận thông báo");

    onMessage(messaging, (payload) => {
      const n = payload.notification || {};
      toast(n.title || "Có bài mới");
      swReg.showNotification(n.title || "Có bài mới", {
        body: n.body, icon: "/icons/icon-192.png", tag: payload.data?.postId,
        data: { postId: payload.data?.postId },
      });
    });
  } catch (e) {
    toast("Không bật được thông báo: " + e.message, 5000);
  }
}

navigator.serviceWorker?.addEventListener("message", (e) => {
  if (e.data?.type === "open-post" && e.data.postId) {
    currentTab = "new";
    const p = posts.find((x) => x.id === e.data.postId);
    focusId = (!p || (p.status || "new") === "new") ? e.data.postId : null;
    render();
  }
});

// Tự kiểm tra cập nhật Service Worker mỗi khi mở lại app
let lastSwCheckAt = 0;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && swReg && Date.now() - lastSwCheckAt > 10 * 60 * 1000) {
    lastSwCheckAt = Date.now();
    swReg.update().catch(() => {});
  }
});
