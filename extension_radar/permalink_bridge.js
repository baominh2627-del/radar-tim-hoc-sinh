// MAIN-world helper: trích xuất chính xác link bài viết (/groups/<gid>/posts/<id>/)
// từ React Fiber / props nội bộ của Facebook Comet khi thẻ <a href="#"> chưa được hydrate.
// Chỉ đọc (read-only), không gọi mạng, không click hay thao tác vào Facebook.

(() => {
  if (window.__radarPermalinkBridgeInstalled) return;
  window.__radarPermalinkBridgeInstalled = true;

  const RESERVED = new Set([
    "feed", "discover", "joins", "create", "notifications", "search", "categories", "your_groups",
  ]);
  const SKIP_KEYS = new Set([
    "attached_story", "comments", "display_comments", "comment_rendering_instance",
    "comment_rendering_instance_for_feed_location", "top_level_comments", "replies",
    "actors", "author", "children", "return", "sibling", "alternate", "stateNode",
    "_owner", "_store", "ref", "window", "document", "ownerDocument", "parentNode",
  ]);
  const URL_KEYS = new Set([
    "wwwURL", "permalink_url", "permalink", "url", "href", "targetUrl",
    "canonical_url", "share_url", "link_url", "uri",
  ]);
  const ID_KEYS = new Set([
    "post_id", "top_level_post_id", "mf_story_key", "subscription_target_id", "legacy_story_api_id",
  ]);
  const BAD_TYPENAMES = new Set(["Comment", "User", "Page", "Group", "Actor", "Photo", "Video"]);

  function parsePostUrl(str, expectedGroupId) {
    if (typeof str !== "string" || str.length < 10) return null;
    if (!str.includes("/groups/") && !str.includes("multi_permalinks=") && !str.includes("story_fbid=") && !str.includes("/share/p/")) {
      return null;
    }
    try {
      const u = new URL(str, location.origin);
      if (!u.hostname.includes("facebook.com")) return null;
      let m = u.pathname.match(/\/groups\/([^/?#]+)\/(?:posts|permalink)\/(\d+|pfbid[A-Za-z0-9]+)/);
      if (m && !RESERVED.has(m[1].toLowerCase())) {
        return {
          url: `https://www.facebook.com/groups/${m[1]}/posts/${m[2]}/`,
          exactGroup: !expectedGroupId || m[1].toLowerCase() === expectedGroupId.toLowerCase(),
        };
      }
      const mp = u.searchParams.get("multi_permalinks");
      if (mp && /^\d{6,24}$/.test(mp)) {
        const g = u.pathname.match(/\/groups\/([^/?#]+)/);
        const gid = (g && !RESERVED.has(g[1].toLowerCase()) ? g[1] : null) || expectedGroupId;
        if (gid) {
          return {
            url: `https://www.facebook.com/groups/${gid}/posts/${mp}/`,
            exactGroup: !expectedGroupId || gid.toLowerCase() === expectedGroupId.toLowerCase(),
          };
        }
      }
      m = u.pathname.match(/\/share\/p\/([A-Za-z0-9]+)/);
      if (m) return { url: `https://www.facebook.com/share/p/${m[1]}/`, exactGroup: false };
      const sfb = u.searchParams.get("story_fbid");
      const id = u.searchParams.get("id");
      if (sfb && id) {
        return {
          url: `https://www.facebook.com/permalink.php?story_fbid=${sfb}&id=${id}`,
          exactGroup: false,
        };
      }
    } catch {}
    return null;
  }

  function getFiber(el) {
    if (!el) return null;
    for (const k of Object.keys(el)) {
      if (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) {
        return el[k];
      }
    }
    return null;
  }

  function getReactProps(el) {
    if (!el) return null;
    for (const k of Object.keys(el)) {
      if (k.startsWith("__reactProps$")) {
        return el[k];
      }
    }
    return null;
  }

  function isInsideCommentEl(el) {
    const art = el?.closest?.('[role="article"]');
    if (!art) return false;
    const lbl = art.getAttribute("aria-label") || "";
    return /^(Bình luận|Phản hồi|Comment|Reply)/i.test(lbl);
  }

  function scanObjectForPost(rootObj, expectedGroupId, state) {
    if (!rootObj || typeof rootObj !== "object") return;
    const queue = [{ obj: rootObj, depth: 0, inStoryContext: false }];

    while (queue.length > 0 && state.visitedCount < 550) {
      const { obj, depth, inStoryContext } = queue.shift();
      if (!obj || typeof obj !== "object") continue;
      if (obj instanceof Node || obj === window || obj === document) continue;
      if (state.seen.has(obj)) continue;
      state.seen.add(obj);
      state.visitedCount++;

      if (Array.isArray(obj)) {
        // Bỏ qua mảng dài (thường là danh sách nhiều bài trong feed hoặc danh sách bình luận)
        if (obj.length > 8 || depth >= 5) continue;
        for (let i = 0; i < obj.length; i++) {
          const v = obj[i];
          if (v && typeof v === "object") {
            queue.push({ obj: v, depth: depth + 1, inStoryContext });
          }
        }
        continue;
      }

      const tn = typeof obj.__typename === "string" ? obj.__typename : "";
      if (BAD_TYPENAMES.has(tn)) continue;
      if ("comment_id" in obj && !("post_id" in obj)) continue;

      const isStoryObj =
        inStoryContext ||
        tn === "Story" ||
        tn === "Feedback" ||
        "comet_sections" in obj ||
        "post_id" in obj ||
        "story" in obj ||
        "feedback" in obj ||
        "creation_time" in obj;

      let keys;
      try {
        keys = Object.keys(obj);
      } catch {
        continue;
      }
      if (keys.length > 80) continue;

      for (const k of keys) {
        if (SKIP_KEYS.has(k) || k.startsWith("__")) continue;
        let v;
        try {
          v = obj[k];
        } catch {
          continue;
        }
        if (v == null) continue;

        if (typeof v === "string") {
          if (URL_KEYS.has(k) || v.includes("/groups/")) {
            const parsed = parsePostUrl(v, expectedGroupId);
            if (parsed) {
              if (parsed.exactGroup) {
                state.bestUrl = parsed.url;
                return;
              }
              if (!state.fallbackUrl) state.fallbackUrl = parsed.url;
            }
          }
          if (!state.postId && isStoryObj && ID_KEYS.has(k) && /^\d{8,24}$/.test(v)) {
            if (!expectedGroupId || v !== expectedGroupId) {
              state.postId = v;
            }
          }
        } else if (typeof v === "number") {
          if (!state.postId && isStoryObj && ID_KEYS.has(k)) {
            const sv = String(v);
            if (/^\d{8,24}$/.test(sv) && (!expectedGroupId || sv !== expectedGroupId)) {
              state.postId = sv;
            }
          }
        } else if (typeof v === "object" && depth < 5) {
          if (k === "to" || k === "target_group" || k === "group") {
            const gid = typeof v.id === "string" ? v.id : "";
            if (gid && !state.discoveredGroupId && !RESERVED.has(gid.toLowerCase())) {
              state.discoveredGroupId = gid;
            }
            continue;
          }
          const nextCtx =
            isStoryObj || k === "story" || k === "feedback" || k === "post" || k === "node" || k === "comet_sections" || k === "linkProps";
          queue.push({ obj: v, depth: depth + 1, inStoryContext: nextCtx });
        }
      }
    }
  }

  function resolveFromCard(card) {
    const expectedGroupId = (card.dataset.radarGroupId || "").trim() || null;
    const cardTop = card.getBoundingClientRect().top;

    // Ưu tiên kiểm tra các thẻ neo thuộc chính bài viết này: link thời gian ở header, nội dung bài, nút UFI, chính thẻ card
    const seeds = [];
    const seenSeed = new Set();
    const pushSeed = (el) => {
      if (el && !seenSeed.has(el) && !isInsideCommentEl(el)) {
        seenSeed.add(el);
        seeds.push(el);
      }
    };

    // 1) Link ở phần đầu bài (timestamp, author)
    card.querySelectorAll('a[href], a[role="link"]').forEach((a) => {
      if (seeds.length >= 6 || isInsideCommentEl(a)) return;
      const r = a.getBoundingClientRect();
      if (r.height > 0 && r.top - cardTop <= 170) pushSeed(a);
    });
    // 2) Vùng nội dung bài viết & nút hành động bài viết (Thích / Bình luận / Chia sẻ)
    card
      .querySelectorAll(
        '[data-ad-comet-preview="message"], [data-ad-preview="message"], [aria-label="Viết bình luận"], [aria-label="Để lại bình luận"], [aria-label="Leave a comment"], [aria-label="Thích"], [aria-label="Like"]'
      )
      .forEach((el) => {
        if (seeds.length < 10) pushSeed(el);
      });
    pushSeed(card);

    // Kiểm tra data-ft nếu còn tồn tại
    const dataFtEl = card.hasAttribute("data-ft") ? card : card.querySelector("[data-ft]");
    if (dataFtEl && !isInsideCommentEl(dataFtEl)) {
      try {
        const ft = JSON.parse(dataFtEl.getAttribute("data-ft") || "{}");
        const pid = String(ft.top_level_post_id || ft.mf_story_key || "");
        const gid = expectedGroupId || String(ft.page_id || "");
        if (/^\d{8,24}$/.test(pid) && gid && pid !== gid) {
          return `https://www.facebook.com/groups/${gid}/posts/${pid}/`;
        }
      } catch {}
    }

    const state = {
      seen: new WeakSet(),
      visitedCount: 0,
      bestUrl: null,
      fallbackUrl: null,
      postId: null,
      discoveredGroupId: null,
    };

    for (const seed of seeds) {
      const rp = getReactProps(seed);
      if (rp) {
        scanObjectForPost(rp, expectedGroupId, state);
        if (state.bestUrl) return state.bestUrl;
      }

      let fiber = getFiber(seed);
      let steps = 0;
      let outerDomHops = 0;

      while (fiber && steps < 36 && state.visitedCount < 550) {
        const sn = fiber.stateNode;
        if (sn instanceof Element && sn !== card && !card.contains(sn)) {
          const role = sn.getAttribute("role");
          if (role === "feed" || role === "main" || sn === document.body) break;
          // Dừng ngay nếu phần tử cha bao trùm nhiều hơn 1 bài viết
          const footers = sn.querySelectorAll(
            '[aria-label="Viết bình luận"], [aria-label="Để lại bình luận"], [aria-label="Leave a comment"]'
          );
          if (footers.length > 1) break;
          outerDomHops++;
          if (outerDomHops > 2) break;
        }

        if (fiber.memoizedProps) {
          scanObjectForPost(fiber.memoizedProps, expectedGroupId, state);
          if (state.bestUrl) return state.bestUrl;
        }

        // Facebook Comet dùng Relay Hooks (useFragment) nên dữ liệu story/feedback đã giải mã nằm trong memoizedState
        let hook = fiber.memoizedState;
        let hCount = 0;
        while (hook && typeof hook === "object" && hCount < 10 && state.visitedCount < 550) {
          const hm = hook.memoizedState;
          if (hm && typeof hm === "object" && !Array.isArray(hm)) {
            scanObjectForPost(hm, expectedGroupId, state);
            if (state.bestUrl) return state.bestUrl;
          }
          hook = hook.next;
          hCount++;
        }

        fiber = fiber.return;
        steps++;
      }
    }

    if (state.fallbackUrl) return state.fallbackUrl;
    const gid = expectedGroupId || state.discoveredGroupId;
    if (state.postId && gid) {
      return `https://www.facebook.com/groups/${gid}/posts/${state.postId}/`;
    }
    return "";
  }

  document.addEventListener("radar-resolve-permalink", (ev) => {
    const card = ev.target;
    if (!(card instanceof HTMLElement)) return;
    try {
      const url = resolveFromCard(card);
      if (url) {
        card.dataset.radarPostUrl = url;
      }
    } catch {}
  });
})();
