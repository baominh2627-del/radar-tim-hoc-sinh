// Content script v3.2:
// 1. Tự mở "Xem thêm" (See more) trên bài viết để đọc trọn nội dung bên dưới (không bao giờ sót dòng Địa chỉ ở cuối bài!).
// 2. Bắt mọi kiểu bài đăng: chữ thường, chữ to 1 dòng, chữ trên nền màu/ảnh nền.
// 3. Khảo sát thời gian đăng bài: bài <= 2 ngày mới nhận, quá 2 ngày tự loại.
// 4. Cuộn sâu liên tục trong Group để quét nhiều bài nhất có thể cho tới khi gặp loạt bài quá 2 ngày mới dừng.
// 5. Khi mở bài từ App Radar HS (#radar_q=...&radar_cmt=...), tự cuộn tới đúng bài + hiện khung Bình luận soạn sẵn.

(() => {
  const seenKeys = new Set();
  const cardByKey = new Map();
  let scanTimer = null;
  let crawlRunning = false;

  const RESERVED_GROUP_SLUGS = new Set([
    "feed", "discover", "joins", "create", "notifications", "search", "categories", "your_groups"
  ]);

  function simpleHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function currentGroupIdFromUrl() {
    const m = location.pathname.match(/^\/groups\/([^/?#]+)/);
    if (m && !RESERVED_GROUP_SLUGS.has(m[1].toLowerCase())) return m[1];
    return null;
  }

  const SEARCH_FILLER_WORDS = new Set([
    "ạ", "a", "nha", "nhé", "nhe", "nhỉ", "nhi", "ơi", "oi", "với", "voi", "huhu", "hic", "hicc", "mn", "mng",
  ]);

  function buildGroupSearchQuery(text) {
    const raw = (text || "").replace(/https?:\/\/\S+/gi, " ").trim();
    if (!raw) return "";
    // Ưu tiên lấy đúng vế câu đầu tiên (trước dấu phẩy/chấm/xuống dòng) nếu đủ dài (>= 4 từ) để FB Group Search không bị rớt kết quả vì từ thừa/cắt dở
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

  function normalizeForMatch(text) {
    return (text || "")
      .replace(/đ/gi, "d")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function resolvePermalinkViaBridge(card, groupId) {
    if (!card || !(card instanceof HTMLElement)) return null;
    if (card.dataset.radarPostUrl) {
      return extractPostUrlFromHref(card.dataset.radarPostUrl, groupId) || card.dataset.radarPostUrl;
    }
    try {
      if (groupId) card.dataset.radarGroupId = groupId;
      else delete card.dataset.radarGroupId;
      delete card.dataset.radarPostUrl;
      card.dispatchEvent(new Event("radar-resolve-permalink", { bubbles: true }));
      const resolved = (card.dataset.radarPostUrl || "").trim();
      if (resolved) {
        return extractPostUrlFromHref(resolved, groupId) || resolved;
      }
    } catch {}
    return null;
  }

  function cardHasKnownPostUrl(card, groupId) {
    if (isExactPostPage()) return true;
    if (card.dataset.radarPostUrl) return true;
    const links = card.querySelectorAll("a[href]");
    for (const a of links) {
      if (extractPostUrlFromHref(a.href || "", groupId)) return true;
    }
    return false;
  }

  // Kích hoạt Facebook Comet tự điền href thật (/groups/.../posts/<id>/) cho thẻ <a href="#"> ở phần đầu bài
  function hydrateCardLinks(card, groupId) {
    if (!card || card.dataset.radarHydrated === "1") return false;
    if (cardHasKnownPostUrl(card, groupId)) return false;
    if (resolvePermalinkViaBridge(card, groupId)) return false;

    const cardTop = card.getBoundingClientRect().top;
    const targets = [];
    card.querySelectorAll('a[href], a[role="link"]').forEach((a) => {
      if (targets.length >= 3 || isInsideComment(a)) return;
      const r = a.getBoundingClientRect();
      if (r.height === 0 || r.top - cardTop > 160) return;
      const rawHref = a.getAttribute("href") || "";
      const txt = (a.innerText || "").replace(/·/g, " ").trim();
      const aria = a.getAttribute("aria-label") || "";
      const looksLikeTimestamp =
        rawHref === "#" ||
        rawHref.endsWith("#") ||
        !rawHref ||
        !!parseAgeString(txt) ||
        !!parseAgeString(aria);
      if (looksLikeTimestamp) targets.push(a);
    });

    card.dataset.radarHydrated = "1";
    if (!targets.length) return false;

    for (const a of targets) {
      try {
        a.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, cancelable: true }));
        a.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true }));
        a.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
        a.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      } catch {}
    }
    setTimeout(() => {
      for (const a of targets) {
        try {
          a.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, cancelable: true }));
          a.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, cancelable: true }));
          a.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
          a.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
        } catch {}
      }
    }, 180);

    card.dataset.radarHydrateAt = String(Date.now());
    return true;
  }

  function isCardWaitingHydrate(card) {
    const t0 = Number(card.dataset.radarHydrateAt || "0");
    return t0 > 0 && Date.now() - t0 < 450;
  }

  function extractPostUrlFromHref(href, fallbackGroupId = null) {
    if (!href || !href.includes("facebook.com")) return null;
    try {
      const u = new URL(href, location.origin);
      let m = u.pathname.match(/\/groups\/([^/?#]+)\/(?:posts|permalink)\/(\d+|pfbid[A-Za-z0-9]+)/);
      if (m && !RESERVED_GROUP_SLUGS.has(m[1].toLowerCase())) {
        return `https://www.facebook.com/groups/${m[1]}/posts/${m[2]}/`;
      }
      const mp = u.searchParams.get("multi_permalinks");
      if (mp) {
        const g = u.pathname.match(/\/groups\/([^/?#]+)/);
        const gid = (g && !RESERVED_GROUP_SLUGS.has(g[1].toLowerCase()) ? g[1] : null) || fallbackGroupId;
        if (gid) return `https://www.facebook.com/groups/${gid}/posts/${mp}/`;
      }
      const setParam = u.searchParams.get("set") || "";
      m = setParam.match(/^(?:gm|pcb)\.(\d+)/);
      if (m) {
        const gid = fallbackGroupId || currentGroupIdFromUrl();
        if (gid) return `https://www.facebook.com/groups/${gid}/posts/${m[1]}/`;
      }
      m = u.pathname.match(/\/share\/p\/([A-Za-z0-9]+)/);
      if (m) return `https://www.facebook.com/share/p/${m[1]}/`;
      const sfb = u.searchParams.get("story_fbid");
      const id = u.searchParams.get("id");
      if (sfb && id) return `https://www.facebook.com/permalink.php?story_fbid=${sfb}&id=${id}`;
    } catch {}
    return null;
  }

  function isInsideComment(el) {
    if (!el || !(el instanceof Element)) return false;
    const art = el.closest('[role="article"]');
    if (art) {
      const lbl = art.getAttribute("aria-label") || "";
      if (/^(Bình luận|Phản hồi|Comment|Reply)/i.test(lbl)) return true;
      // Bài viết có bình luận lồng bên trong -> article con nằm trong article cha là bình luận!
      if (art.parentElement && art.parentElement.closest('[role="article"]')) return true;
    }
    const ul = el.closest("ul");
    if (ul && !ul.closest('[role="navigation"]')) {
      const hasReply = Array.from(ul.querySelectorAll('div[role="button"], span')).some((x) => {
        const t = (x.textContent || "").trim();
        return t === "Trả lời" || t === "Reply";
      });
      if (hasReply) return true;
    }
    return false;
  }

  function isVisibleNode(el) {
    if (!el || !(el instanceof HTMLElement)) return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    if (el.offsetWidth <= 1 || el.offsetHeight <= 1) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0 || parseFloat(st.fontSize) === 0) {
      return false;
    }
    return true;
  }

  // --------------------------------------------------- 1) Tự thu thập tên các Nhóm đã tham gia
  function discoverGroupsOnPage() {
    const found = [];
    const curGid = currentGroupIdFromUrl();
    if (curGid) {
      const titleName = getActiveGroupNameFromPage();
      if (titleName && titleName.length > 2 && !titleName.includes("Bây giờ trong")) {
        found.push({ id: curGid, name: titleName });
      }
    }
    if (location.pathname.startsWith("/groups/joins") || location.pathname.startsWith("/groups/feed")) {
      document.querySelectorAll('a[href*="/groups/"]').forEach((a) => {
        if (a.closest('[aria-label*="Thông báo"], [aria-label*="Notifications"]')) return;
        try {
          const u = new URL(a.href, location.origin);
          const m = u.pathname.match(/^\/groups\/([^/?#]+)\/?$/);
          if (!m) return;
          const gid = m[1];
          if (RESERVED_GROUP_SLUGS.has(gid.toLowerCase())) return;
          let txt = (a.innerText || "").trim().split("\n")[0].trim();
          if (!txt || txt.length < 3 || txt.length > 90) return;
          if (/^(Chưa đọc|Bây giờ trong|Truy cập|Xem nhóm|Tham gia|Đã tham gia|Visit|View group|\d+\s*(thành viên|bài viết|phút|giờ))/i.test(txt)) return;
          found.push({ id: gid, name: txt });
        } catch {}
      });
    }
    if (found.length) {
      chrome.runtime.sendMessage({ type: "RADAR_DISCOVERED_GROUPS", groups: found }, () => void chrome.runtime.lastError);
    }
  }

  // --------------------------------------------------- 2) Parse thời gian đăng bài (giờ)
  function parseAgeString(raw) {
    if (!raw) return null;
    const s = raw.replace(/\s+/g, " ").trim().toLowerCase();
    if (!s || s.length > 45) return null;

    if (/^(vừa xong|bây giờ|just now|now)$/i.test(s)) {
      return { ageHours: 0.02, ageText: "Vừa xong" };
    }
    if (/^(hôm qua|yesterday)(\s+lúc.*|\s+at.*)?$/i.test(s)) {
      return { ageHours: 24, ageText: "Hôm qua" };
    }

    let m = s.match(/^(\d+)\s*(giây|sec|seconds?|s)(?:\s+trước|\s+ago)?$/i);
    if (m) return { ageHours: 0.02, ageText: `${m[1]} giây` };

    m = s.match(/^(\d+)\s*(phút|phut|mins?|minutes?|m)(?:\s+trước|\s+ago)?$/i);
    if (m) return { ageHours: Number(m[1]) / 60, ageText: `${m[1]} phút` };

    m = s.match(/^(\d+)\s*(giờ|gio|hrs?|hours?|h)(?:\s+trước|\s+ago)?$/i);
    if (m) return { ageHours: Number(m[1]), ageText: `${m[1]} giờ` };

    m = s.match(/^(\d+)\s*(ngày|ngay|days?|d)(?:\s+trước|\s+ago)?$/i);
    if (m) {
      const d = Number(m[1]);
      return { ageHours: d * 24, ageText: `${d} ngày` };
    }

    m = s.match(/^(\d+)\s*(tuần|tuan|weeks?|wks?|w)(?:\s+trước|\s+ago)?$/i);
    if (m) {
      const w = Number(m[1]);
      return { ageHours: w * 168, ageText: `${w} tuần` };
    }

    m = s.match(/^(\d+)\s*(tháng|thang|năm|nam|months?|years?)(?:\s+trước|\s+ago)?$/i);
    if (m) return { ageHours: 999, ageText: `${m[1]} ${m[2]}` };

    // Dạng ngày cụ thể: "25 tháng 11", "24 thg 11 lúc 22:17", "12 tháng 10, 2025"
    m = s.match(/^(\d{1,2})\s*(?:tháng|thg)\s*(\d{1,2})(?:\s*,?\s*(\d{4}))?/i);
    if (m) {
      const now = new Date();
      const day = Number(m[1]);
      const month = Number(m[2]) - 1;
      const year = m[3] ? Number(m[3]) : now.getFullYear();
      const dt = new Date(year, month, day, 12, 0, 0);
      if (!isNaN(dt.getTime())) {
        const diffH = Math.max(0, (now.getTime() - dt.getTime()) / 3600000);
        return { ageHours: diffH, ageText: `${day}/${month + 1}` };
      }
    }
    return null;
  }

  function extractCardAge(card) {
    const cardTop = card.getBoundingClientRect().top;
    // Chỉ xét vùng header đầu bài (tránh nhầm chữ "1 tuần 3 buổi" trong nội dung bài)
    const candidates = card.querySelectorAll("a[href], a[role='link'], span");
    for (const el of candidates) {
      if (isInsideComment(el)) continue;
      if (el.closest('[data-ad-comet-preview="message"], [data-ad-preview="message"]')) continue;
      const r = el.getBoundingClientRect();
      if (r.height === 0 || r.top - cardTop > 125) continue;

      const aria = el.getAttribute("aria-label");
      if (aria) {
        const pa = parseAgeString(aria);
        if (pa) return pa;
      }
      if (el.children.length <= 2) {
        const txt = (el.innerText || "").replace(/·/g, " ").trim();
        const pt = parseAgeString(txt);
        if (pt) return pt;
      }
    }
    return { ageHours: null, ageText: "" };
  }

  // --------------------------------------------------- 3) Mở rộng "Xem thêm" để lấy trọn phần dưới bài viết
  function expandSeeMoreInCard(card) {
    let clicked = false;
    const btns = card.querySelectorAll('div[role="button"], span[role="button"]');
    for (const b of btns) {
      if (isInsideComment(b)) continue;
      const t = (b.textContent || "").trim();
      if (t === "Xem thêm" || t === "See more") {
        if (b.dataset.radarClicked === "1") continue;
        b.dataset.radarClicked = "1";
        try {
          b.click();
          clicked = true;
        } catch {}
      }
    }
    if (clicked) {
      card.dataset.radarExpandAt = String(Date.now());
    }
    return clicked;
  }

  function isCardWaitingExpand(card) {
    const t0 = Number(card.dataset.radarExpandAt || "0");
    return t0 > 0 && Date.now() - t0 < 650;
  }

  // --------------------------------------------------- 4) Định vị chuẩn từng thẻ bài viết
  // QUAN TRỌNG: Đếm theo TỪNG loại nút độc lập rồi lấy max (tuyệt đối không cộng dồn nút Bình luận + Chia sẻ + ô nhập bình luận của CÙNG 1 bài thành 2-3!)
  function countPostFooters(container) {
    let nCommentBtn = 0;
    container.querySelectorAll('[aria-label="Để lại bình luận"], [aria-label="Leave a comment"]').forEach((b) => {
      if (!isInsideComment(b)) nCommentBtn++;
    });
    let nShareBtn = 0;
    container.querySelectorAll('[aria-label*="Gửi nội dung này"], [aria-label*="Send this to friends"]').forEach((b) => {
      if (!isInsideComment(b)) nShareBtn++;
    });
    let nLikeBtn = 0;
    container.querySelectorAll('[aria-label="Thích"], [aria-label="Like"], [aria-label="Bỏ thích"], [aria-label="Remove Like"]').forEach((b) => {
      if (!isInsideComment(b) && !b.closest("ul")) nLikeBtn++;
    });
    const best = Math.max(nCommentBtn, nShareBtn, nLikeBtn);
    if (best > 0) return best;

    let nComposer = 0;
    container.querySelectorAll('[aria-label="Viết bình luận"], [aria-label="Write a comment"], [aria-label^="Bình luận dưới tên"], [aria-label^="Comment as"]').forEach((b) => {
      if (!isInsideComment(b)) nComposer++;
    });
    return nComposer;
  }

  function findPostCards() {
    // Trang xem thẳng 1 bài viết (/groups/.../posts/<id>/ hoặc /permalink/...) -> bắt thẳng khối bài chính!
    if (isExactPostPage()) {
      const main = document.querySelector('[role="dialog"]') || document.querySelector('[role="main"]');
      if (main) {
        const outerArticles = Array.from(main.querySelectorAll('[role="article"]')).filter((a) => !isInsideComment(a) && a.offsetWidth >= 280 && a.offsetHeight >= 80);
        if (outerArticles.length > 0) {
          return outerArticles.filter((c) => !outerArticles.some((o) => o !== c && c.contains(o)));
        }
        // Fallback: chính khối [role="main"] khi trang chỉ hiển thị 1 bài duy nhất
        if (main.offsetWidth >= 300 && main.offsetHeight >= 100) {
          return [main];
        }
      }
    }

    const roots = document.querySelectorAll('[role="dialog"], [role="main"]');
    const seeds = new Set();

    (roots.length ? roots : [document.body]).forEach((root) => {
      root.querySelectorAll(
        'h2, h3, h4, [data-ad-comet-preview="message"], [data-ad-preview="message"], [aria-label="Viết bình luận"], [aria-label="Để lại bình luận"], [aria-label^="Bình luận dưới tên"], [aria-label="Thích"], [aria-label="Like"]'
      ).forEach((el) => {
        if (!isInsideComment(el) && !el.closest('[role="complementary"], [role="navigation"], [role="banner"]')) {
          seeds.add(el);
        }
      });
    });

    const cards = [];
    const seenEl = new Set();

    for (const seed of seeds) {
      let cur = seed;
      let best = null;
      for (let depth = 0; depth < 14 && cur && cur !== document.body; depth++) {
        const role = cur.getAttribute("role");
        if (role === "feed" || role === "main") break;
        if (cur.offsetWidth >= 300 && cur.offsetHeight >= 95) {
          const fCount = countPostFooters(cur);
          if (fCount > 1) break;
          const hasHeader = !!cur.querySelector('h2, h3, h4, strong, a[role="link"]');
          if (hasHeader && (fCount === 1 || cur.querySelector('[aria-label*="bình luận"], [aria-label*="Bình luận"], [aria-label*="Comment"], [aria-label="Thích"], [aria-label="Like"]'))) {
            best = cur;
          }
        }
        cur = cur.parentElement;
      }
      if (best && !seenEl.has(best)) {
        seenEl.add(best);
        cards.push(best);
      }
    }

    return cards.filter((c) => !cards.some((other) => other !== c && c.contains(other)));
  }

  const UI_NOISE_RE = /^(Xem thêm|See more|Ẩn bớt|Xem bản dịch|See translation|Đáng chú ý|Phù hợp nhất|Bài viết mới|Tất cả cảm xúc|Thích|Bình luận|Chia sẻ|Viết bình luận.*|Theo dõi|Tham gia|Bài viết ẩn danh|\d+\s*(giây|phút|giờ|ngày|tuần|bình luận|lượt chia sẻ).*|Vừa xong)$/i;

  const BAD_GROUP_HEADINGS = new Set([
    "thông báo", "đoạn chat", "notifications", "chats", "chat", "menu", "facebook", "tìm kiếm", "search",
  ]);

  function getActiveGroupNameFromPage() {
    const h1 = document.querySelector('[role="main"] h1');
    const cand = (h1?.innerText || "").trim().split("\n")[0].trim();
    if (cand && cand.length > 2 && !BAD_GROUP_HEADINGS.has(cand.toLowerCase())) {
      return cand;
    }
    const titleName = document.title.replace(/^\(\d+\)\s*/, "").replace(/\s*\|\s*Facebook.*$/i, "").trim();
    if (titleName && titleName.length > 2 && !BAD_GROUP_HEADINGS.has(titleName.toLowerCase())) {
      return titleName;
    }
    return "";
  }

  function extractCardDetails(card) {
    const pageGroupId = currentGroupIdFromUrl();
    let groupId = pageGroupId;
    let groupName = "";
    let author = "";
    let postUrl = null;

    if (pageGroupId) {
      groupName = getActiveGroupNameFromPage();
    }

    const allLinks = card.querySelectorAll("a[href]");
    let commentPostUrl = null;
    for (const a of allLinks) {
      const h = a.href || "";
      const lynx = a.getAttribute("data-lynx-uri") || "";
      const inCmt = isInsideComment(a);
      if (!groupId && !inCmt && h.includes("/groups/")) {
        const gm = h.match(/facebook\.com\/groups\/([^/?#]+)/);
        if (gm && !RESERVED_GROUP_SLUGS.has(gm[1].toLowerCase())) {
          groupId = gm[1];
          const lt = (a.innerText || "").trim().split("\n")[0].trim();
          if (lt && lt.length > 2 && lt.length < 90 && !/^\d+\s*(giây|phút|giờ|ngày)/i.test(lt)) {
            groupName = groupName || lt;
          }
        }
      }
      const extracted = extractPostUrlFromHref(h, groupId) || (lynx ? extractPostUrlFromHref(lynx, groupId) : null);
      if (extracted) {
        if (!inCmt && !postUrl) postUrl = extracted;
        else if (inCmt && !commentPostUrl) commentPostUrl = extracted;
      }
    }
    if (!postUrl && commentPostUrl) {
      postUrl = commentPostUrl;
    }
    if (!postUrl) {
      postUrl = resolvePermalinkViaBridge(card, groupId);
    }
    if (!postUrl && isExactPostPage()) {
      postUrl = extractPostUrlFromHref(location.href, groupId) || location.href.split("#")[0];
    }

    // Xác định ranh giới thanh Thích/Bình luận/ô nhập bình luận (chỉ tính nút nằm dưới phần header >= 70px)
    const cardTop = card.getBoundingClientRect().top;
    let actionBarTop = Infinity;
    card.querySelectorAll('[contenteditable="true"], [aria-label="Viết bình luận"], [aria-label="Để lại bình luận"], [aria-label^="Bình luận dưới tên"], [aria-label="Leave a comment"], [aria-label="Thích"], [aria-label="Like"]').forEach((el) => {
      if (isInsideComment(el)) return;
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.top > cardTop + 70 && r.top < actionBarTop) {
        actionBarTop = r.top;
      }
    });
    const isBelowActionBar = (el) => {
      if (!isFinite(actionBarTop)) return false;
      const r = el.getBoundingClientRect();
      return r.top >= actionBarTop - 4;
    };

    const headers = card.querySelectorAll("h2, h3, h4");
    for (const hd of headers) {
      if (isInsideComment(hd) || isBelowActionBar(hd)) continue;
      const ht = (hd.innerText || "").trim().split("\n")[0].trim();
      if (!ht) continue;
      if (!groupName && groupId && hd.querySelector(`a[href*="/groups/${groupId}"]`)) {
        groupName = ht;
      } else if (!author && ht !== groupName) {
        author = ht;
      }
    }

    const { ageHours, ageText } = extractCardAge(card);

    const pieces = [];
    const seenPiece = new Set();
    const addPiece = (raw) => {
      for (const ln of (raw || "").split(/\n+/)) {
        const s = ln.replace(/\s+/g, " ").trim();
        if (!s || s.length < 2) continue;
        if (UI_NOISE_RE.test(s)) continue;
        if (s === groupName || s === author) continue;
        if (/^Facebook(?:Facebook)+$/i.test(s)) continue;
        if (!seenPiece.has(s)) {
          seenPiece.add(s);
          pieces.push(s);
        }
      }
    };

    card.querySelectorAll('[data-ad-comet-preview="message"], [data-ad-preview="message"]').forEach((m) => {
      if (!isInsideComment(m) && !isBelowActionBar(m) && isVisibleNode(m)) addPiece(m.innerText);
    });

    if (pieces.length === 0) {
      card.querySelectorAll('div[dir="auto"], blockquote').forEach((d) => {
        if (isInsideComment(d) || isBelowActionBar(d)) return;
        if (d.closest('h1, h2, h3, h4, [role="button"], form, ul, nav')) return;
        if (!isVisibleNode(d)) return;
        const childDir = Array.from(d.querySelectorAll('div[dir="auto"]')).some((c) => c !== d && isVisibleNode(c));
        if (childDir) return;
        addPiece(d.innerText);
      });
    }

    if (pieces.length === 0) {
      card.querySelectorAll('span[dir="auto"]').forEach((sp) => {
        if (isInsideComment(sp) || isBelowActionBar(sp)) return;
        if (sp.closest('h1, h2, h3, h4, a, [role="button"], form, ul, nav')) return;
        if (!isVisibleNode(sp)) return;
        addPiece(sp.innerText);
      });
    }

    if (pieces.length === 0) {
      card.querySelectorAll('div[role="img"][aria-label], div[style*="background-image"][aria-label]').forEach((bg) => {
        if (!isInsideComment(bg) && !isBelowActionBar(bg) && bg.offsetHeight >= 140) {
          addPiece(bg.getAttribute("aria-label") || "");
        }
      });
    }

    const body = pieces.join("\n").trim();
    const searchQ = groupId && body ? buildGroupSearchQuery(body) : "";
    const fallbackUrl = groupId
      ? (searchQ
        ? `https://www.facebook.com/groups/${groupId}/search/?q=${encodeURIComponent(searchQ)}`
        : `https://www.facebook.com/groups/${groupId}/?sorting_setting=CHRONOLOGICAL`)
      : location.href.split("#")[0];

    return {
      groupName: groupName || "Nhóm Facebook",
      author,
      body,
      href: postUrl || fallbackUrl,
      hasExactPostUrl: !!postUrl,
      ageHours,
      ageText,
    };
  }

  // --------------------------------------------------- 5) Quét Chuông (chỉ phụ trợ, bỏ bài có dấu "…" cắt cụt dài nghi ngờ thiếu địa chỉ? Vẫn kiểm tra thời gian <= 2 ngày)
  function collectBellNotifications(batch) {
    const anchors = document.querySelectorAll(
      'a[href*="notif_id="], div[role="alert"] a[href*="/groups/"], div[aria-label*="Thông báo"] a[href*="/groups/"], div[aria-label*="Notifications"] a[href*="/groups/"]'
    );
    for (const a of anchors) {
      const href = a.href;
      if (!href || !href.includes("facebook.com")) continue;
      const text = (a.innerText || "").trim();
      if (text.length < 10) continue;

      // Tìm dòng thời gian ở cuối thông báo chuông ("3 ngày", "1 tuần"...)
      let ageHours = null;
      let ageText = "";
      const lines = text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
      if (lines.length >= 2) {
        const tail = lines[lines.length - 1].split("·")[0].trim();
        const pa = parseAgeString(tail);
        if (pa) {
          ageHours = pa.ageHours;
          ageText = pa.ageText;
        }
      }

      const clean = extractPostUrlFromHref(href);
      let key = clean ? "post:" + clean : "";
      if (!key) {
        try {
          const nid = new URL(href, location.origin).searchParams.get("notif_id");
          if (nid) key = "nid:" + nid;
        } catch {}
      }
      if (!key) key = "bell:" + simpleHash(text.slice(0, 120));
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      batch.push({ source: "bell", key, href: clean || href, text, ageHours, ageText });
    }
  }

  function highlightMatchedCard(card, reason, comment) {
    if (card.dataset.radarHighlighted) return;
    card.dataset.radarHighlighted = "1";
    card.style.outline = "3px solid #4285F4";
    card.style.borderRadius = "16px";

    const bar = document.createElement("div");
    bar.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 13px;margin:6px 0;" +
      "background:#F0F4F9;color:#1F1F1F;border:1px solid #4285F4;border-radius:14px;" +
      "box-shadow:0 2px 10px rgba(66,133,244,.14);font:600 13px/1.4 'Google Sans',system-ui,sans-serif;z-index:9;";
    const lbl = document.createElement("span");
    lbl.textContent = `✦ BM STUDY · ĐÚNG MỤC TIÊU (${reason})`;
    lbl.style.color = "#1A56DB";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "📋 Copy bình luận mẫu";
    btn.style.cssText =
      "padding:6px 12px;border-radius:999px;border:0;background:linear-gradient(135deg,#088DF9,#4285F4,#9273CE);" +
      "color:#fff;font-weight:600;cursor:pointer;white-space:nowrap;";
    btn.onclick = async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(comment || "");
        btn.textContent = "✅ Đã copy! Dán Ctrl+V bên dưới";
      } catch {}
    };
    bar.append(lbl, btn);
    card.prepend(bar);
  }

  function collectFeedPosts(batch) {
    if (isGroupSearchPage()) {
      return { cards: [], pendingExpand: false };
    }
    if (!location.pathname.startsWith("/groups") && location.pathname !== "/" && !document.querySelector('[role="dialog"]')) {
      return { cards: [], pendingExpand: false };
    }
    const cards = findPostCards();
    let pendingExpand = false;

    const pageGroupId = currentGroupIdFromUrl();
    for (const card of cards) {
      // Mở "Xem thêm" trước khi đọc để lấy trọn cả dòng Địa chỉ ở cuối bài!
      if (expandSeeMoreInCard(card) || isCardWaitingExpand(card)) {
        pendingExpand = true;
        continue;
      }
      // Nếu bài chưa có link /posts/<id>/ thật -> thử đánh thức thẻ <a href="#"> trước khi đọc
      if (hydrateCardLinks(card, pageGroupId) || isCardWaitingHydrate(card)) {
        pendingExpand = true;
        continue;
      }

      const info = extractCardDetails(card);
      if (!info.body || info.body.length < 6) continue;
      const normBody = info.body.replace(/\s+/g, " ").trim();
      const key = info.hasExactPostUrl
        ? "post:" + info.href
        : "feed:" + simpleHash(`${info.groupName}|${info.author}|${normBody.slice(0, 140)}`);
      cardByKey.set(key, card);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      batch.push({
        source: "feed",
        key,
        href: info.href,
        groupName: info.groupName,
        author: info.author,
        body: info.body,
        ageHours: info.ageHours,
        ageText: info.ageText,
        text: `Bây giờ trong ${info.groupName}: ${info.body}`,
      });
    }
    return { cards, pendingExpand };
  }

  // Nhận bài viết trực tiếp từ feed_reader.js (đọc <script data-sjs> & /api/graphql/ kể cả khi tab ẩn!)
  let pendingForceSjs = false;
  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.origin !== location.origin) return;
    const data = ev.data;
    if (!data || data.type !== "RADAR_SJS_STORIES" || !Array.isArray(data.stories)) return;
    if (isGroupSearchPage()) return;
    if (!location.pathname.startsWith("/groups") && location.pathname !== "/") return;

    const pageGname = getActiveGroupNameFromPage();
    const pageGid = currentGroupIdFromUrl();
    const batch = [];
    for (const s of data.stories) {
      const body = (s?.body || "").trim();
      if (body.length < 6) continue;
      const href = (s.href || "").trim() || (pageGid ? `https://www.facebook.com/groups/${pageGid}/?sorting_setting=CHRONOLOGICAL` : location.href.split("#")[0]);
      const hasExact = /\/(?:posts|permalink)\/|story_fbid=|\/share\/p\//.test(href);
      const groupName = (s.groupName && !BAD_GROUP_HEADINGS.has(s.groupName.toLowerCase())) ? s.groupName : (pageGname || "Nhóm Facebook");
      const author = (s.author || "").trim();
      const normBody = body.replace(/\s+/g, " ").trim();
      const key = hasExact ? ("post:" + href) : ("sjs:" + simpleHash(`${groupName}|${author}|${normBody.slice(0, 140)}`));
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      batch.push({
        source: "sjs",
        key,
        href,
        groupName,
        author,
        body,
        ageHours: typeof s.ageHours === "number" ? s.ageHours : null,
        ageText: s.ageText || "",
        text: `Bây giờ trong ${groupName}: ${body}`,
      });
    }
    if (batch.length > 0) {
      const useForce = pendingForceSjs;
      pendingForceSjs = false;
      chrome.runtime.sendMessage({ type: "RADAR_NOTIFS", items: batch, force: useForce }, (res) => {
        void chrome.runtime.lastError;
        const matched = res?.data?.matchedItems || [];
        for (const m of matched) {
          const card = cardByKey.get(m.key) || (isExactPostPage() ? findPostCards()[0] : null);
          if (card) highlightMatchedCard(card, m.reason, m.comment);
        }
      });
    }
  });

  function requestSjsStories(force = false) {
    if (force) pendingForceSjs = true;
    try {
      document.dispatchEvent(new Event("radar-request-sjs-stories"));
    } catch {}
  }

  function scanAll(force = false) {
    discoverGroupsOnPage();
    requestSjsStories(force);
    const batch = [];
    collectBellNotifications(batch);
    const { pendingExpand } = collectFeedPosts(batch);
    if (pendingExpand) {
      scheduleScan(750);
    }
    if (batch.length > 0) {
      chrome.runtime.sendMessage({ type: "RADAR_NOTIFS", items: batch, force }, (res) => {
        void chrome.runtime.lastError;
        const matched = res?.data?.matchedItems || [];
        for (const m of matched) {
          const card = cardByKey.get(m.key) || (isExactPostPage() ? findPostCards()[0] : null);
          if (card) highlightMatchedCard(card, m.reason, m.comment);
        }
      });
    }
    return batch.length;
  }

  function scheduleScan(delay = 700) {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(scanAll, delay);
  }

  // --------------------------------------------------- 6) Cuộn sâu quét TẤT CẢ bài <= 2 ngày trong Nhóm rồi mới dừng!
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function runDeepCrawlUntil2Days(maxSteps = 55) {
    if (crawlRunning) return;
    crawlRunning = true;
    const startGroupId = currentGroupIdFromUrl();
    const startPath = location.pathname;
    let unchangedHeightCount = 0;
    let lastScrollHeight = 0;

    try {
      try {
        if ("scrollRestoration" in history) history.scrollRestoration = "manual";
        window.scrollTo(0, 0);
      } catch {}
      await sleep(2200);
      for (let step = 0; step < maxSteps; step++) {
        if (startGroupId ? currentGroupIdFromUrl() !== startGroupId : location.pathname !== startPath) break;

        // Bước 1: Mở hết các nút "Xem thêm" và đánh thức link bài viết thật trước khi đọc
        const cardsBefore = findPostCards();
        const curGid = currentGroupIdFromUrl();
        let anyExpanded = false;
        for (const c of cardsBefore) {
          if (expandSeeMoreInCard(c)) anyExpanded = true;
          if (hydrateCardLinks(c, curGid)) anyExpanded = true;
        }
        if (anyExpanded) {
          await sleep(750);
        }

        // Bước 2: Quét toàn bộ bài đã mở đầy đủ
        scanAll();

        // Bước 3: Kiểm tra mốc 2 ngày (bỏ qua 2 thẻ đầu tiên phòng bài ghim cũ của Admin)
        const cardsNow = findPostCards();
        if (cardsNow.length >= 5) {
          const nonPinned = cardsNow.slice(2);
          let tailOldStreak = 0;
          for (let i = nonPinned.length - 1; i >= 0; i--) {
            const { ageHours } = extractCardAge(nonPinned[i]);
            if (ageHours === null) continue;
            if (ageHours > 54) tailOldStreak++;
            else break;
          }
          // Đã gặp liên tiếp >= 3 bài cũ hơn 2 ngày ở cuối danh sách -> đã vét sạch bài dưới 2 ngày!
          if (tailOldStreak >= 3) {
            break;
          }
        }

        // Bước 4: Cuộn đồng bộ (KHÔNG dùng behavior:"smooth" vì Chrome đóng băng smooth-scroll ở tab chạy nền!)
        const curH = document.documentElement.scrollHeight;
        if (step >= 2 && cardsNow.length > 0) {
          if (curH <= lastScrollHeight + 20) {
            unchangedHeightCount++;
            if (unchangedHeightCount >= 5) break;
          } else {
            unchangedHeightCount = 0;
            lastScrollHeight = curH;
          }
        } else if (curH > lastScrollHeight) {
          lastScrollHeight = curH;
        }

        const dy = Math.max(850, Math.round(window.innerHeight * 0.95));
        const beforeY = window.scrollY;
        window.scrollBy(0, dy);
        if (window.scrollY === beforeY) {
          document.documentElement.scrollTop += dy;
        }
        await sleep(1800);
      }
      scanAll();
    } finally {
      crawlRunning = false;
    }
  }

  if (location.search.includes("radar_watch=1")) {
    runDeepCrawlUntil2Days(55);
  }

  // --------------------------------------------------- 7) Nhảy trúng bài + Hiện sẵn khung Bình luận từ App Radar HS
  function isExactPostPage() {
    return /\/(?:posts|permalink)\//i.test(location.pathname) || location.search.includes("story_fbid=");
  }

  function isGroupSearchPage() {
    return /^\/groups\/[^/?#]+\/search/i.test(location.pathname);
  }

  function findLocatorCandidates() {
    const out = [];
    const seen = new Set();
    for (const c of findPostCards()) {
      if (!seen.has(c)) {
        seen.add(c);
        out.push(c);
      }
    }
    const main = document.querySelector('[role="main"]') || document.body;
    main.querySelectorAll('[role="article"]').forEach((art) => {
      if (!seen.has(art) && !isInsideComment(art) && art.offsetWidth >= 260 && art.offsetHeight >= 70) {
        seen.add(art);
        out.push(art);
      }
    });
    return out;
  }

  function getCardSearchableText(card) {
    const parts = [card.innerText || ""];
    card.querySelectorAll('div[role="img"][aria-label], div[style*="background-image"][aria-label]').forEach((bg) => {
      if (!isInsideComment(bg)) {
        const lbl = bg.getAttribute("aria-label") || "";
        if (lbl) parts.push(lbl);
      }
    });
    return parts.join(" ");
  }

  function cardMatchesSnippet(card, snippet) {
    const normNeedle = normalizeForMatch(snippet);
    if (!normNeedle || normNeedle.length < 4) return false;
    const normCard = normalizeForMatch(getCardSearchableText(card));
    if (!normCard) return false;

    const shortNeedle = normNeedle.slice(0, 32).trim();
    if (shortNeedle.length >= 8 && normCard.includes(shortNeedle)) return true;

    const tokens = normNeedle.split(" ").filter((w) => w.length >= 2).slice(0, 10);
    if (tokens.length < 3) return normCard.includes(normNeedle);
    let hits = 0;
    for (const tk of tokens) {
      if (normCard.includes(tk)) hits++;
    }
    return hits / tokens.length >= 0.75;
  }

  function setFloatingLocatorStatus(text, actionBtn = undefined) {
    const box = document.getElementById("radar-draft-floating");
    if (!box) return;
    const st = box.querySelector("#rd-loc-status");
    if (st) {
      st.textContent = text;
      st.style.display = text ? "block" : "none";
    }
    const act = box.querySelector("#rd-loc-action");
    if (act && actionBtn !== undefined) {
      if (actionBtn) {
        act.textContent = actionBtn.label;
        act.onclick = actionBtn.onClick;
        act.style.display = "block";
      } else {
        act.style.display = "none";
      }
    }
  }

  function buildHandoffHash(snippet, comment) {
    const h = new URLSearchParams();
    if (snippet) h.set("radar_q", snippet);
    if (comment) h.set("radar_cmt", comment);
    return h.toString();
  }

  function handleAppHandoff() {
    if (!location.hash || (!location.hash.includes("radar_cmt=") && !location.hash.includes("radar_q="))) return;
    const params = new URLSearchParams(location.hash.slice(1));
    const targetSnippet = (params.get("radar_q") || "").trim();
    const draftComment = (params.get("radar_cmt") || "").trim();

    history.replaceState(null, "", location.pathname + location.search);

    if (draftComment || targetSnippet) {
      showFloatingDraftBox(draftComment, targetSnippet);
    }
    if (targetSnippet) {
      locateAndScrollToPost(targetSnippet, draftComment, 0, 0);
    }
  }

  function locateAndScrollToPost(snippet, draftComment, attempt, scrollCount) {
    const exactPage = isExactPostPage();
    const searchPage = isGroupSearchPage();
    const gid = currentGroupIdFromUrl();

    if (attempt === 0 && !exactPage) {
      setFloatingLocatorStatus("🔎 Đang tìm & cuộn tới đúng bài đăng...");
    }

    const candidates = findLocatorCandidates();
    for (const c of candidates) {
      if (cardMatchesSnippet(c, snippet)) {
        expandSeeMoreInCard(c);
        c.style.outline = "3px solid #4285F4";
        c.style.borderRadius = "16px";
        c.scrollIntoView({ behavior: "smooth", block: "center" });
        if (!c.querySelector(".radar-opened-tag")) {
          const tag = document.createElement("div");
          tag.className = "radar-opened-tag";
          tag.textContent = searchPage
            ? "✦ RADAR HS - BM STUDY · ĐÚNG BÀI ĐĂNG TỪ RADAR — BẤM VÀO BÀI (HOẶC Ô BÌNH LUẬN) RỒI NHẤN CTRL + V"
            : "✦ RADAR HS - BM STUDY · BÀI ĐĂNG BẠN VỪA MỞ — BẤM VÀO Ô BÌNH LUẬN BÊN DƯỚI RỒI NHẤN CTRL + V";
          tag.style.cssText =
            "padding:9px 13px;background:linear-gradient(135deg,#088DF9,#4285F4,#9273CE);color:#fff;font:600 13px 'Google Sans',system-ui,sans-serif;border-radius:12px;margin-bottom:6px;";
          c.prepend(tag);
        }
        setFloatingLocatorStatus("🎯 Đã tìm thấy & cuộn tới đúng bài!", null);
        return;
      }
    }

    // Nếu đã vào thẳng link /posts/<id>/ -> không cuộn bừa qua bài, chỉ chờ bài load xong rồi đánh dấu
    if (exactPage) {
      if (attempt < 8) {
        setTimeout(() => locateAndScrollToPost(snippet, draftComment, attempt + 1, scrollCount), 900);
      }
      return;
    }

    if (searchPage) {
      // Trên trang Tìm kiếm trong nhóm (/groups/<gid>/search/?q=...): chờ kết quả load, cuộn nhẹ tối đa 3 nhịp
      const maxAttempts = 10;
      if (attempt < maxAttempts) {
        let nextScroll = scrollCount;
        if (candidates.length > 0 && attempt >= 2 && scrollCount < 3) {
          window.scrollBy(0, 700);
          nextScroll++;
        }
        setTimeout(() => locateAndScrollToPost(snippet, draftComment, attempt + 1, nextScroll), 1000);
      } else if (gid) {
        const hash = buildHandoffHash(snippet, draftComment);
        setFloatingLocatorStatus("ℹ️ Bài mới đăng có thể chưa lên Tìm kiếm FB:", {
          label: "🕒 Quét trong mục Bài mới nhất của nhóm",
          onClick: () => {
            location.href = `https://www.facebook.com/groups/${encodeURIComponent(gid)}/?sorting_setting=CHRONOLOGICAL#${hash}`;
          },
        });
      }
      return;
    }

    // Trên trang dòng thời gian của nhóm: chờ có thẻ bài mới bắt đầu cuộn, cuộn sâu tối đa 18 nhịp
    const maxFeedAttempts = 22;
    if (attempt < maxFeedAttempts && scrollCount < 18) {
      let nextScroll = scrollCount;
      if (candidates.length > 0 && attempt >= 1) {
        window.scrollBy(0, 900);
        nextScroll++;
      }
      setTimeout(() => locateAndScrollToPost(snippet, draftComment, attempt + 1, nextScroll), 1100);
    } else if (gid) {
      const q = buildGroupSearchQuery(snippet);
      const hash = buildHandoffHash(snippet, draftComment);
      if (q) {
        setFloatingLocatorStatus("ℹ️ Chưa thấy bài ở đầu nhóm — thử tìm trong nhóm:", {
          label: "🔎 Tìm chính xác bài này trong nhóm",
          onClick: () => {
            location.href = `https://www.facebook.com/groups/${encodeURIComponent(gid)}/search/?q=${encodeURIComponent(q)}#${hash}`;
          },
        });
      }
    }
  }

  function showFloatingDraftBox(initialComment, targetSnippet = "") {
    const old = document.getElementById("radar-draft-floating");
    if (old) old.remove();

    const logoUrl = chrome.runtime.getURL("icons/radar-hs-logo.png");
    const box = document.createElement("div");
    box.id = "radar-draft-floating";
    box.style.cssText =
      "position:fixed;right:18px;bottom:18px;width:356px;max-width:92vw;z-index:2147483647;" +
      "background:#FFFFFF;color:#1F1F1F;border:1px solid #DCE4F2;border-top:4px solid #4285F4;border-radius:20px;padding:14px;" +
      "box-shadow:0 12px 34px rgba(15,23,42,.16),0 2px 10px rgba(66,133,244,.12);font:13.5px/1.45 'Google Sans',system-ui,sans-serif;";

    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <div style="display:flex;align-items:center;gap:8px;">
          <img src="${logoUrl}" alt="Radar HS - BM Study" style="height:28px;width:auto;display:block;" />
          <span style="padding:2px 8px;border-radius:999px;background:#EDF4FF;color:#1A56DB;font-weight:700;font-size:11.5px;">✦ Bình luận sẵn</span>
        </div>
        <button id="rd-close" style="background:#F0F4F9;border:0;color:#5F6368;width:26px;height:26px;border-radius:999px;font-size:14px;cursor:pointer;">✕</button>
      </div>
      <div id="rd-loc-status" style="display:none;color:#1A56DB;font-size:12px;font-weight:600;margin-bottom:6px;"></div>
      <button id="rd-loc-action" type="button" style="display:none;width:100%;margin-bottom:8px;padding:7px 10px;border-radius:999px;border:1px solid #C8DDFC;background:#EDF4FF;color:#1A56DB;font-weight:600;font-size:12px;cursor:pointer;"></button>
      <div id="rd-chips" style="display:flex;gap:6px;margin-bottom:8px;">
        <button data-m="toan" style="flex:1;padding:5px;border-radius:999px;border:1px solid #DCE4F2;background:#F0F4F9;color:#1F1F1F;font-weight:600;cursor:pointer;font-size:12px;">📘 Toán</button>
        <button data-m="ly" style="flex:1;padding:5px;border-radius:999px;border:1px solid #DCE4F2;background:#F0F4F9;color:#1F1F1F;font-weight:600;cursor:pointer;font-size:12px;">⚡ Lý</button>
        <button data-m="hoa" style="flex:1;padding:5px;border-radius:999px;border:1px solid #DCE4F2;background:#F0F4F9;color:#1F1F1F;font-weight:600;cursor:pointer;font-size:12px;">🧪 Hóa</button>
      </div>
      <textarea id="rd-ta" rows="5" style="width:100%;box-sizing:border-box;background:#F8FAFD;color:#1F1F1F;border:1px solid #DCE4F2;border-radius:12px;padding:9px;font:inherit;resize:vertical;"></textarea>
      <div style="display:flex;gap:8px;margin-top:9px;align-items:center;">
        <button id="rd-copy" style="flex:1;padding:9px;border-radius:999px;border:0;background:linear-gradient(135deg,#088DF9 0%,#4285F4 52%,#9273CE 100%);color:#fff;font-weight:600;cursor:pointer;box-shadow:0 2px 10px rgba(66,133,244,.28);">📋 Copy bình luận</button>
      </div>
      <div id="rd-msg" style="color:#137333;font-size:12px;font-weight:500;margin-top:6px;">Đã copy sẵn — bấm ô bình luận FB rồi nhấn Ctrl + V!</div>
    `;
    document.body.appendChild(box);

    const ta = box.querySelector("#rd-ta");
    const msg = box.querySelector("#rd-msg");
    ta.value = initialComment || "";
    if (initialComment) {
      navigator.clipboard?.writeText(initialComment).catch(() => {});
    }

    // Nếu đang ở trang nhóm (chưa vào đúng link /posts/) -> gắn sẵn nút chuyển nhanh Tìm kiếm / Bài mới nhất nếu cần
    const gid = currentGroupIdFromUrl();
    if (gid && targetSnippet && !isExactPostPage()) {
      const hash = buildHandoffHash(targetSnippet, initialComment);
      if (isGroupSearchPage()) {
        setFloatingLocatorStatus("🔎 Đang định vị đúng bài trong kết quả tìm kiếm...", {
          label: "🕒 Hoặc xem trong mục Bài mới nhất",
          onClick: () => {
            location.href = `https://www.facebook.com/groups/${encodeURIComponent(gid)}/?sorting_setting=CHRONOLOGICAL#${hash}`;
          },
        });
      } else {
        const q = buildGroupSearchQuery(targetSnippet);
        if (q) {
          setFloatingLocatorStatus("🔎 Đang tìm & cuộn tới đúng bài đăng...", {
            label: "🔎 Tìm ngay bằng ô Tìm kiếm trong nhóm",
            onClick: () => {
              location.href = `https://www.facebook.com/groups/${encodeURIComponent(gid)}/search/?q=${encodeURIComponent(q)}#${hash}`;
            },
          });
        }
      }
    }

    box.querySelector("#rd-close").onclick = () => box.remove();
    box.querySelector("#rd-copy").onclick = async () => {
      try {
        await navigator.clipboard.writeText(ta.value);
        msg.textContent = "✅ Đã copy vào bộ nhớ tạm — nhấn Ctrl + V để dán!";
      } catch {
        ta.select();
        msg.textContent = "Hãy nhấn Ctrl + C để copy đoạn đang bôi đen";
      }
    };

    chrome.runtime.sendMessage({ type: "RADAR_RECENT" }, (res) => {
      void chrome.runtime.lastError;
      const tpls = res?.templates || {};
      box.querySelectorAll("[data-m]").forEach((b) => {
        b.onclick = async () => {
          const val = tpls[b.dataset.m];
          if (val) {
            ta.value = val;
            try { await navigator.clipboard.writeText(val); } catch {}
            msg.textContent = `✅ Đã đổi & copy mẫu ${b.textContent}!`;
          }
        };
      });
    });
  }

  chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
    if (msg?.type === "FORCE_SCAN") {
      seenKeys.clear();
      if (location.pathname.startsWith("/groups/") && !isExactPostPage() && !isGroupSearchPage()) {
        scanAll(true);
        runDeepCrawlUntil2Days(40);
      } else {
        scanAll(true);
      }
      sendResponse({ ok: true });
    }
  });

  const obs = new MutationObserver(() => scheduleScan(700));
  obs.observe(document.documentElement, { childList: true, subtree: true });
  handleAppHandoff();
  setTimeout(scanAll, 1200);
  setTimeout(scanAll, 3000);
})();
