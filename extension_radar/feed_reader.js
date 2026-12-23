// MAIN-world passive feed reader (run_at: document_start)
// Giải quyết triệt để lỗi Chrome đóng băng IntersectionObserver ở tab chạy nền:
//   1. Đọc trực tiếp toàn bộ bài đăng mới trong thẻ <script type="application/json" data-sjs>
//      (đã nằm sẵn trong trang FB khi vừa tải -> lấy đủ 3-6+ bài mới nhất, đầy đủ chữ sau "Xem thêm",
//      đúng link /groups/<gid>/posts/<id>/ và đúng thời gian unix creation_time NGAY CẢ KHI TAB ĐANG ẨN!).
//   2. Quan sát thụ động (chỉ đọc) các gói JSON /api/graphql/ mà chính Facebook tự tải khi cuộn trang.
// Tuyệt đối KHÔNG gọi mạng riêng, KHÔNG sửa request/response, KHÔNG đọc cookie/mật khẩu.

(() => {
  if (window.__radarFeedReaderInstalled) return;
  window.__radarFeedReaderInstalled = true;

  const RESERVED = new Set([
    "feed", "discover", "joins", "create", "notifications", "search", "categories", "your_groups",
    "groups", "watch", "marketplace", "gaming", "events", "pages", "reel", "reels", "stories", "photo",
  ]);

  const SKIP_TRAVERSE_KEYS = new Set([
    "comments", "display_comments", "top_level_comments", "comment_rendering_instance",
    "comment_rendering_instance_for_feed_location", "replies", "interesting_comments",
    "attached_story", "reactors", "likers", "seen_by", "comet_ufi_summary_and_actions_renderer",
    "ufi_renderer", "feedback_context", "top_reactions", "subattachments",
  ]);

  const capturedByKey = new Map();
  const capturedOrder = [];
  const MAX_BUFFER = 180;

  function currentGroupIdFromUrl() {
    const m = location.pathname.match(/^\/groups\/([^/?#]+)/);
    if (m && !RESERVED.has(m[1].toLowerCase())) return m[1];
    return null;
  }

  function decodeBase64PostId(rawId, expectedGroupId) {
    if (typeof rawId !== "string" || rawId.length < 8 || rawId.length > 180) return null;
    if (/^\d{8,24}$/.test(rawId)) return null;
    if (!/^[A-Za-z0-9+/=_-]+$/.test(rawId)) return null;
    try {
      const b64 = rawId.replace(/-/g, "+").replace(/_/g, "/");
      const decoded = atob(b64);
      let m = decoded.match(/^feedback:(\d{8,24})$/);
      if (m && (!expectedGroupId || m[1] !== expectedGroupId)) return m[1];
      m = decoded.match(/^S:_I\d+:(\d{8,24})(?::|$)/);
      if (m && (!expectedGroupId || m[1] !== expectedGroupId)) return m[1];
      m = decoded.match(/group_post:(\d{8,24})/);
      if (m && (!expectedGroupId || m[1] !== expectedGroupId)) return m[1];
    } catch {}
    return null;
  }

  function normalizePermalink(rawUrl, fallbackGroupId) {
    if (typeof rawUrl !== "string" || rawUrl.length < 10) return null;
    try {
      const u = new URL(rawUrl, location.origin);
      if (!u.hostname.includes("facebook.com")) return null;
      let m = u.pathname.match(/\/groups\/([^/?#]+)\/(?:posts|permalink)\/(\d+|pfbid[A-Za-z0-9]+)/);
      if (m && !RESERVED.has(m[1].toLowerCase())) {
        return `https://www.facebook.com/groups/${m[1]}/posts/${m[2]}/`;
      }
      const mp = u.searchParams.get("multi_permalinks");
      if (mp && /^\d{6,24}$/.test(mp)) {
        const g = u.pathname.match(/\/groups\/([^/?#]+)/);
        const gid = (g && !RESERVED.has(g[1].toLowerCase()) ? g[1] : null) || fallbackGroupId;
        if (gid) return `https://www.facebook.com/groups/${gid}/posts/${mp}/`;
      }
      m = u.pathname.match(/\/share\/p\/([A-Za-z0-9]+)/);
      if (m) return `https://www.facebook.com/share/p/${m[1]}/`;
      m = u.pathname.match(/^\/([^/?#]+)\/posts\/(\d+|pfbid[A-Za-z0-9]+)/);
      if (m && !RESERVED.has(m[1].toLowerCase())) {
        return `https://www.facebook.com/${m[1]}/posts/${m[2]}/`;
      }
      const sfb = u.searchParams.get("story_fbid");
      const id = u.searchParams.get("id");
      if (sfb && id) return `https://www.facebook.com/permalink.php?story_fbid=${sfb}&id=${id}`;
    } catch {}
    return null;
  }

  function formatAge(ageHours) {
    if (ageHours == null || !isFinite(ageHours)) return "";
    if (ageHours < 1 / 60) return "Vừa xong";
    if (ageHours < 1) return `${Math.max(1, Math.round(ageHours * 60))} phút`;
    if (ageHours < 24) return `${Math.round(ageHours)} giờ`;
    return `${Math.round(ageHours / 24)} ngày`;
  }

  function pickMessageText(story) {
    if (!story || typeof story !== "object") return "";
    const cs = story.comet_sections;
    const cStory = cs?.content?.story;
    const candidates = [
      cStory?.comet_sections?.message?.story?.message?.text,
      cStory?.comet_sections?.message_container?.story?.message?.text,
      cStory?.message_container?.story?.message?.text,
      cStory?.message?.text,
      cs?.message?.story?.message?.text,
      cs?.message_container?.story?.message?.text,
      story.message?.text,
      story.message_with_entities?.text,
      story.text_with_entities?.text,
      cStory?.comet_sections?.message?.story?.comet_sections?.text?.text,
    ];
    for (const c of candidates) {
      if (typeof c === "string" && c.trim().length >= 6) return c.trim();
    }
    // Tìm sâu có giới hạn trong riêng nhánh comet_sections.content / message (bỏ qua bình luận & đính kèm)
    const roots = [cStory?.comet_sections?.message, cStory?.comet_sections?.message_container, cs?.content, story.comet_sections?.message];
    const seen = new WeakSet();
    const q = [];
    for (const r of roots) {
      if (r && typeof r === "object") q.push({ obj: r, d: 0 });
    }
    let steps = 0;
    while (q.length > 0 && steps < 180) {
      const { obj, d } = q.shift();
      if (!obj || typeof obj !== "object" || seen.has(obj)) continue;
      seen.add(obj);
      steps++;
      if ("comment_id" in obj || obj.__typename === "Comment") continue;
      if (obj.message && typeof obj.message.text === "string" && obj.message.text.trim().length >= 6) {
        return obj.message.text.trim();
      }
      if (d >= 5) continue;
      for (const k of Object.keys(obj)) {
        if (SKIP_TRAVERSE_KEYS.has(k) || k === "attachments" || k === "actors") continue;
        const v = obj[k];
        if (v && typeof v === "object") q.push({ obj: v, d: d + 1 });
      }
    }
    return "";
  }

  function pickCreationTime(story) {
    const nums = [];
    const pushIfEpoch = (v) => {
      if (typeof v === "number" && v > 1500000000 && v < 2500000000) nums.push(v);
    };
    pushIfEpoch(story.creation_time);
    pushIfEpoch(story.comet_sections?.content?.story?.creation_time);
    pushIfEpoch(story.comet_sections?.timestamp?.story?.creation_time);
    const meta = story.comet_sections?.context_layout?.story?.comet_sections?.metadata;
    if (Array.isArray(meta)) {
      for (const m of meta) {
        pushIfEpoch(m?.story?.creation_time);
        pushIfEpoch(m?.creation_time);
      }
    }
    return nums.length ? nums[0] : null;
  }

  function pickUrlAndIds(story, pageGroupId) {
    const cs = story.comet_sections;
    const cStory = cs?.content?.story;
    const ctxStory = cs?.context_layout?.story;

    // 1. Tìm groupId & groupName
    let groupId = null;
    let groupName = "";
    const groupObjs = [
      story.to,
      cStory?.to,
      ctxStory?.comet_sections?.title?.story?.to,
      ctxStory?.to,
      story.target_group,
      cStory?.target_group,
    ];
    for (const g of groupObjs) {
      if (g && typeof g === "object") {
        if (!groupId && typeof g.id === "string" && /^\d{5,24}$/.test(g.id)) groupId = g.id;
        if (!groupName && typeof g.name === "string" && g.name.trim().length > 1) groupName = g.name.trim();
      }
    }
    if (!groupId) groupId = pageGroupId;

    // 2. Tìm URL trực tiếp
    const urlCandidates = [
      story.wwwURL,
      story.permalink_url,
      story.url,
      cStory?.wwwURL,
      cStory?.url,
      cs?.timestamp?.story?.url,
    ];
    const meta = ctxStory?.comet_sections?.metadata;
    if (Array.isArray(meta)) {
      for (const m of meta) {
        urlCandidates.push(m?.story?.url, m?.url);
      }
    }
    let href = null;
    for (const u of urlCandidates) {
      href = normalizePermalink(u, groupId);
      if (href) break;
    }

    // 3. Nếu chưa có URL -> lấy postId để ghép https://www.facebook.com/groups/<gid>/posts/<pid>/
    let postId = null;
    const idCandidates = [
      story.post_id,
      cStory?.post_id,
      cs?.feedback?.story?.post_id,
      story.feedback?.subscription_target_id,
      cStory?.feedback?.subscription_target_id,
      cs?.feedback?.story?.feedback_context?.feedback_target_with_context?.subscription_target_id,
    ];
    for (const id of idCandidates) {
      const s = id != null ? String(id) : "";
      if (/^\d{8,24}$/.test(s) && s !== groupId) {
        postId = s;
        break;
      }
    }
    if (!postId) {
      const b64s = [story.feedback?.id, cStory?.feedback?.id, story.id, cStory?.id];
      for (const b of b64s) {
        const dec = decodeBase64PostId(b, groupId);
        if (dec) {
          postId = dec;
          break;
        }
      }
    }

    if (!href && postId && groupId) {
      href = `https://www.facebook.com/groups/${groupId}/posts/${postId}/`;
    }

    // 4. Tên tác giả
    let author = "";
    const actorLists = [
      story.actors,
      cStory?.actors,
      ctxStory?.comet_sections?.actor_photo?.story?.actors,
      ctxStory?.comet_sections?.title?.story?.actors,
      ctxStory?.actors,
    ];
    for (const arr of actorLists) {
      if (Array.isArray(arr) && arr[0]?.name) {
        author = String(arr[0].name).trim();
        break;
      }
    }

    return { groupId, groupName, author, postId, href };
  }

  function extractStoriesFromObject(rootObj, out) {
    if (!rootObj || typeof rootObj !== "object") return;
    const pageGroupId = currentGroupIdFromUrl();
    const pagePermalink = normalizePermalink(location.href, pageGroupId);
    const seen = new WeakSet();
    const stack = [{ obj: rootObj, ctx: { groupId: pageGroupId, groupName: "", author: "", postId: "", href: "", ctime: null } }];
    let visited = 0;

    while (stack.length > 0 && visited < 5500) {
      const { obj: cur, ctx } = stack.pop();
      if (!cur || typeof cur !== "object") continue;
      if (seen.has(cur)) continue;
      seen.add(cur);
      visited++;

      if (Array.isArray(cur)) {
        for (let i = cur.length - 1; i >= 0; i--) {
          if (cur[i] && typeof cur[i] === "object") stack.push({ obj: cur[i], ctx });
        }
        continue;
      }

      // Bỏ qua các object bình luận
      if ("comment_id" in cur && !("post_id" in cur)) continue;
      if (cur.__typename === "Comment") continue;

      const looksLikeStory =
        cur.__typename === "Story" ||
        (cur.comet_sections && typeof cur.comet_sections === "object") ||
        (cur.post_id && cur.message && typeof cur.message === "object");

      let nextCtx = ctx;
      if (looksLikeStory) {
        const meta = pickUrlAndIds(cur, ctx.groupId || pageGroupId);
        const ctime = pickCreationTime(cur) || ctx.ctime;
        const merged = {
          groupId: meta.groupId || ctx.groupId || pageGroupId || "",
          groupName: meta.groupName || ctx.groupName || "",
          author: meta.author || ctx.author || "",
          postId: meta.postId || ctx.postId || "",
          href: meta.href || ctx.href || "",
          ctime,
        };
        if (!merged.href && merged.postId && merged.groupId) {
          merged.href = `https://www.facebook.com/groups/${merged.groupId}/posts/${merged.postId}/`;
        }
        nextCtx = merged;

        const body = pickMessageText(cur);
        const finalHref = merged.href || pagePermalink || "";
        if (body && body.length >= 6 && (finalHref || merged.postId)) {
          const ageHours = merged.ctime ? Math.max(0, (Date.now() / 1000 - merged.ctime) / 3600) : null;
          out.push({
            href: finalHref,
            postId: merged.postId || "",
            groupId: merged.groupId || "",
            groupName: merged.groupName || "",
            author: merged.author || "",
            body,
            ageHours,
            ageText: ageHours !== null ? formatAge(ageHours) : "",
          });
          continue;
        }
      }

      const keys = Object.keys(cur);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (SKIP_TRAVERSE_KEYS.has(k)) continue;
        const v = cur[k];
        if (v && typeof v === "object") stack.push({ obj: v, ctx: nextCtx });
      }
    }
  }

  function recordAndEmit(stories) {
    if (!stories || !stories.length) return;
    const fresh = [];
    for (const s of stories) {
      const k = s.href || `pid:${s.postId}` || `txt:${s.body.slice(0, 100)}`;
      if (capturedByKey.has(k)) continue;
      capturedByKey.set(k, s);
      capturedOrder.push(k);
      if (capturedOrder.length > MAX_BUFFER) {
        const old = capturedOrder.shift();
        capturedByKey.delete(old);
      }
      fresh.push(s);
    }
    if (fresh.length) {
      try {
        window.postMessage({ type: "RADAR_SJS_STORIES", stories: fresh }, location.origin);
      } catch {}
    }
  }

  function parseJsonText(raw) {
    if (!raw || typeof raw !== "string") return;
    if (!raw.includes("comet_sections") && !raw.includes("post_id")) return;
    const stories = [];
    // GraphQL Facebook hay trả nhiều dòng JSON (NDJSON) hoặc tiền tố "for (;;);"
    const cleaned = raw.replace(/^\s*for\s*\(\s*;\s*;\s*\)\s*;\s*/, "");
    if (cleaned.startsWith("{")) {
      try {
        extractStoriesFromObject(JSON.parse(cleaned), stories);
        recordAndEmit(stories);
        return;
      } catch {}
    }
    for (const line of cleaned.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      if (!trimmed.includes("comet_sections") && !trimmed.includes("post_id")) continue;
      try {
        extractStoriesFromObject(JSON.parse(trimmed), stories);
      } catch {}
    }
    recordAndEmit(stories);
  }

  function scanSjsScripts() {
    const scripts = document.querySelectorAll('script[type="application/json"]');
    for (const sc of scripts) {
      if (sc.dataset.radarSjsRead === "1") continue;
      const txt = sc.textContent || "";
      if (txt.length < 200) continue;
      if (!txt.includes("comet_sections") && !txt.includes("post_id")) continue;
      sc.dataset.radarSjsRead = "1";
      parseJsonText(txt);
    }
  }

  // 1) Quan sát thụ động XHR /api/graphql/ (chỉ đọc bản sao phản hồi khi đã tải xong)
  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      try {
        this.__radarUrl = typeof url === "string" ? url : String(url || "");
      } catch {}
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      try {
        if (this.__radarUrl && this.__radarUrl.includes("/api/graphql")) {
          this.addEventListener("load", () => {
            try {
              if (this.responseType === "" || this.responseType === "text") {
                parseJsonText(this.responseText);
              }
            } catch {}
          });
        }
      } catch {}
      return origSend.apply(this, arguments);
    };
  } catch {}

  // 2) Quan sát thụ động fetch /api/graphql/ (chỉ đọc clone())
  try {
    const origFetch = window.fetch;
    window.fetch = function (input) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = typeof input === "string" ? input : (input?.url || "");
        if (url.includes("/api/graphql")) {
          p.then((resp) => {
            try {
              if (resp && resp.ok) {
                resp.clone().text().then(parseJsonText).catch(() => {});
              }
            } catch {}
          }).catch(() => {});
        }
      } catch {}
      return p;
    };
  } catch {}

  // 3) Trả toàn bộ bài đã bắt được khi content.js sẵn sàng yêu cầu
  document.addEventListener("radar-request-sjs-stories", () => {
    scanSjsScripts();
    const all = Array.from(capturedByKey.values());
    if (all.length) {
      try {
        window.postMessage({ type: "RADAR_SJS_STORIES", stories: all }, location.origin);
      } catch {}
    }
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      scanSjsScripts();
      setTimeout(scanSjsScripts, 1500);
      setTimeout(scanSjsScripts, 4000);
    });
  } else {
    scanSjsScripts();
    setTimeout(scanSjsScripts, 1500);
  }
})();
