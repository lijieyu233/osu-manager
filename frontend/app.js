(function () {
  "use strict";

  const IS_API_MODE = location.protocol.startsWith("http");
  const UNCATEGORIZED_ID = "__uncategorized__";

  const mock = window.OSU_MOCK || {
    library: [],
    discoverPool: [],
    collections: [],
    trash: [],
    backups: [],
    skins: [],
    storageBreakdown: { totalGB: 0, segments: [] },
    settings: {
      exePath: "",
      dataPath: "",
      exportDir: "D:\\Exports\\osu-assets",
      defaultMode: "mania-4k",
      defaultStarMin: 3.0,
      defaultStarMax: 4.0,
      defaultMaxLn: 10,
      mirrorPriority: "Sayobot → osu.direct → Beatconnect",
      syncUrl: "http://134.175.67.86/osu-sync",
      syncUser: "",
      syncPass: "",
      syncDeviceName: "My-PC",
      syncNoVideo: true,
    },
  };

  const state = {
    activeView: "library",
    activeCollectionId: null,
    clientRunning: false,
    loading: IS_API_MODE,
    library: IS_API_MODE
      ? []
      : mock.library.map((x) => ({ ...x, id: String(x.id), collections: [...(x.collections || [])] })),
    libraryById: new Map(),
    dataVersion: 0,
    lastLibraryRenderKey: "",
    lastBaseTotal: 0,
    lastRenderedList: [],
    lastVisibleIds: [],
    lastSelectedAnchorId: null,

    discoverPool: IS_API_MODE ? [] : mock.discoverPool.map((x) => ({ ...x })),
    discoverSearched: !IS_API_MODE,
    discoverLoading: false,
    collections: IS_API_MODE ? [] : mock.collections.map((x) => ({ ...x })),
    trash: IS_API_MODE ? [] : mock.trash.map((x) => ({ ...x, id: String(x.id) })),
    backups: IS_API_MODE ? [] : mock.backups.map((x) => ({ ...x })),
    skins: IS_API_MODE ? [] : mock.skins.map((x) => ({ ...x })),
    storageBreakdown: IS_API_MODE ? { totalGB: 0, segments: [] } : mock.storageBreakdown,
    settings: { ...mock.settings },

    preset: "all",
    filterMode: "all",
    layout: "grid",
    libFilterOpen: false,
    discFilterOpen: false,
    storageSubtab: "space",
    trashSubtab: "trash",
    selectedIds: new Set(),
    detailMapId: null,
    queue: [],
    queueTimer: null,
    dragIds: [],
    quickColTargetIds: [],
    ctxTargetIds: [],
    ctxColId: null,
    syncDiff: null,
    syncHistory: [],
    syncBusy: false,
    syncError: "",
    syncChecked: false,
    uploadingBackups: new Set(),
    uploadingSkins: new Set(),
    backupDraftNote: "",

    player: {
      track: null,
      playing: false,
      elapsed: 0,
      duration: 0,
      simTimer: null,
      shuffle: false,
      lastCurSec: -1,
    },
  };

  const audio = new Audio();
  audio.volume = 0.65;

  const VIEW_TITLES = {
    discover: "在线找谱",
    trash: "回收站与备份",
    storage: "皮肤与空间",
    sync: "云同步",
    settings: "偏好设置",
  };

  const PRESET_LABELS = {
    "4k-only": "4K 谱面",
    "non-4k": "纯非 4K",
    "unplayed-60d": "久未玩 (> 60天)",
    "has-video": "含背景视频",
    duplicate: "重复歌曲",
  };

  function fmtLnLimit(val) {
    const n = Number(val);
    return Number.isNaN(n) || n >= 100 ? "不限" : `${n}%`;
  }

  function $(id) {
    return document.getElementById(id);
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  function starColor(sr) {
    const v = Number(sr || 0);
    if (v < 2.0) return "#66ccff";
    if (v < 3.0) return "#88e66d";
    if (v < 4.0) return "#ffcc22";
    if (v < 5.0) return "#ff66aa";
    return "#aa88ff";
  }

  function lnBadge(pct) {
    const val = Number(pct || 0);
    if (val <= 5) return { cls: "tag-rice", textCls: "ln-low", text: `${val.toFixed(1)}% LN`, color: "#88e66d" };
    if (val <= 20) return { cls: "tag-midln", textCls: "ln-mid", text: `${val.toFixed(1)}% LN`, color: "#ffcc22" };
    return { cls: "tag-highln", textCls: "ln-high", text: `${val.toFixed(1)}% LN`, color: "#ff5566" };
  }

  function modeShort(modes) {
    const arr = modes || [];
    if (arr.includes("mania-4k")) return "4K";
    if (arr.includes("mania-7k")) return "7K";
    return arr.join("/") || "mania";
  }

  function modeBadge(modes) {
    const arr = modes || [];
    if (arr.includes("mania-4k")) return `<span class="tag tag-4k">4K</span>`;
    if (arr.includes("mania-7k")) return `<span class="tag">7K</span>`;
    return `<span class="tag">${esc(arr.join("/") || "mania")}</span>`;
  }

  function debounce(fn, delayMs) {
    let timer = null;
    function wrapped(...args) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn(...args);
      }, delayMs);
    }
    wrapped.cancel = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    return wrapped;
  }

  function rebuildLibraryIndex() {
    const map = new Map();
    for (let i = 0; i < state.library.length; i++) {
      const m = state.library[i];
      m.id = String(m.id);
      if (!Array.isArray(m.collections)) m.collections = [];
      m._searchKey = `${m.id} ${m.onlineId || ""} ${m.artist} ${m.artistAscii || ""} ${m.title} ${m.titleAscii || ""} ${m.creator}`.toLowerCase();
      m._normTitle = String(m.title || "").replace(/\(.*?\)/g, "").trim().toLowerCase();
      map.set(m.id, m);
    }
    state.libraryById = map;
    state.dataVersion++;
  }

  function matchesSetQuery(m, q) {
    if (!q) return true;
    if (m._searchKey) return m._searchKey.includes(q);
    return `${m.id} ${m.onlineId || ""} ${m.artist} ${m.artistAscii || ""} ${m.title} ${m.titleAscii || ""} ${m.creator}`
      .toLowerCase()
      .includes(q);
  }

  function toast(msg, type = "info", action = null) {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    const span = document.createElement("span");
    span.className = "toast-msg";
    span.textContent = msg;
    el.appendChild(span);

    if (action && action.label && typeof action.onClick === "function") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-action";
      btn.textContent = action.label;
      btn.addEventListener("click", () => {
        el.remove();
        action.onClick();
      });
      el.appendChild(btn);
    }

    $("toast-container").appendChild(el);
    setTimeout(() => el.remove(), action ? 5200 : 3400);
  }

  async function api(path, options = {}) {
    const opts = { ...options };
    if (opts.body && typeof opts.body !== "string") {
      opts.headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
      opts.body = JSON.stringify(opts.body);
    }
    const resp = await fetch(path, opts);
    let data = null;
    try {
      data = await resp.json();
    } catch {
      data = null;
    }
    if (!resp.ok) {
      const msg = (data && data.detail) || `请求失败 (HTTP ${resp.status})`;
      throw new Error(msg);
    }
    return data;
  }

  function sanitizeExternalUrl(rawUrl) {
    const str = String(rawUrl || "");
    if (/[\u0000-\u001f\u007f]/.test(str)) return "";
    const trimmed = str.trim();
    if (!trimmed || trimmed.length > 4096 || !/^https?:\/\//i.test(trimmed)) return "";
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) return "";
      return parsed.href;
    } catch {
      return "";
    }
  }

  function getSyncWebUrl(rawUrl = state.settings.syncUrl) {
    const base = String(rawUrl || "").trim().replace(/\/+$/, "");
    if (!base) return "";
    return sanitizeExternalUrl(`${base}/`);
  }

  function openSyncWebPage(rawUrl = state.settings.syncUrl) {
    const webUrl = getSyncWebUrl(rawUrl);
    if (!webUrl) {
      toast("请先填写有效的云同步服务器地址", "warn");
      return false;
    }
    return openExternalUrl(webUrl);
  }

  async function openExternalUrl(rawUrl) {
    const clean = sanitizeExternalUrl(rawUrl);
    if (!clean) {
      toast("无效的外部链接：仅允许 http:// 或 https:// 地址", "warn");
      return false;
    }
    const desktopOpen = window.pywebview && window.pywebview.api && window.pywebview.api.open_external;
    if (typeof desktopOpen === "function") {
      try {
        const ok = await desktopOpen(clean);
        if (ok) return true;
      } catch (_) {}
    }
    const win = window.open(clean, "_blank", "noopener,noreferrer");
    if (win) return true;
    if (IS_API_MODE) {
      try {
        const res = await api("/api/open-external", { method: "POST", body: { url: clean } });
        if (res && res.ok) return true;
      } catch (err) {
        toast(`打开链接失败：${err.message}`, "warn");
        return false;
      }
    }
    toast("未能打开外部浏览器，请手动访问该地址", "warn");
    return false;
  }

  function coverUrlFor(m, width = 380) {
    if (IS_API_MODE && m.bgHash) {
      const wq = width > 0 ? `&w=${width}` : "";
      return `/api/file/${encodeURIComponent(m.bgHash)}?ext=${encodeURIComponent(m.bgExt || ".jpg")}${wq}`;
    }
    if (m.coverUrl) return m.coverUrl;
    if (!IS_API_MODE) {
      const oid = Number(m.onlineId || m.id || 0);
      if (oid > 0) return `https://assets.ppy.sh/beatmaps/${oid}/covers/card.jpg`;
    }
    return "";
  }

  function coverImgHtml(m, width = 380) {
    const url = coverUrlFor(m, width);
    return url
      ? `<img class="cover-img" draggable="false" loading="lazy" decoding="async" src="${esc(url)}" alt="" onerror="this.remove()" />`
      : `<span class="album-fallback-icon">♪</span>`;
  }

  function getActiveRealCollection() {
    if (!state.activeCollectionId || state.activeCollectionId === UNCATEGORIZED_ID) return null;
    return state.collections.find((c) => c.id === state.activeCollectionId) || null;
  }

  function isUncategorizedView() {
    return state.activeView === "library" && state.activeCollectionId === UNCATEGORIZED_ID;
  }

  function currentSourceLabel() {
    if (state.activeView !== "library") return VIEW_TITLES[state.activeView] || "曲库";
    if (isUncategorizedView()) return "未分类";
    const c = getActiveRealCollection();
    return c ? c.name : "全部曲库";
  }

  rebuildLibraryIndex();

  // ==================== BOOTSTRAP & CLIENT STATUS ====================
  function updateClientStatus() {
    const dot = $("client-status-dot");
    const text = $("client-status-text");
    if (state.clientRunning) {
      if (dot) dot.className = "dot green";
      text.textContent = "osu! 运行中";
    } else {
      if (dot) dot.className = "dot amber";
      text.textContent = "osu! 未运行";
    }
  }

  async function loadBootstrap(silent = false) {
    if (!IS_API_MODE) return;
    if (!silent) {
      state.loading = true;
      renderCurrentView();
    }
    try {
      const data = await api("/api/bootstrap");
      state.clientRunning = Boolean(data.clientRunning);
      state.library = (data.library || []).map((m) => ({
        ...m,
        id: String(m.id),
        collections: m.collections || [],
      }));
      rebuildLibraryIndex();

      state.trash = (data.trash || []).map((t) => ({ ...t, id: String(t.id) }));
      state.collections = data.collections || [];
      state.skins = data.skins || [];
      state.storageBreakdown = data.storageBreakdown || { totalGB: 0, segments: [] };
      state.backups = data.backups || [];
      state.settings = { ...state.settings, ...(data.settings || {}) };
      if (Array.isArray(data.queue)) {
        state.queue = data.queue;
      }
      state.loading = false;

      if (!silent) {
        $("disc-sr-min").value = String(state.settings.defaultStarMin ?? 3.0);
        $("disc-sr-max").value = String(state.settings.defaultStarMax ?? 4.0);
        const cfgLn = state.settings.defaultMaxLn;
        if (cfgLn !== undefined && cfgLn !== null && Number(cfgLn) !== 10) {
          $("disc-ln-max").value = String(cfgLn);
        }
        $("disc-ln-max-label").textContent = fmtLnLimit($("disc-ln-max").value);
      }

      if (
        state.activeCollectionId &&
        state.activeCollectionId !== UNCATEGORIZED_ID &&
        !state.collections.some((c) => c.id === state.activeCollectionId)
      ) {
        state.activeCollectionId = null;
      }

      for (const sid of [...state.selectedIds]) {
        if (!state.libraryById.has(sid)) state.selectedIds.delete(sid);
      }

      state.lastLibraryRenderKey = "";
      updateClientStatus();
      updateGlobalBadges();
      renderCurrentView();
      if (state.detailMapId) {
        if (state.libraryById.has(state.detailMapId)) renderDetailView(state.detailMapId);
        else closeDetailView();
      }
      updatePlayerUI();
      ensureQueuePolling();
    } catch (err) {
      state.loading = false;
      toast(`加载本地数据库失败：${err.message}`, "warn");
      renderCurrentView();
    }
  }

  // ==================== MODAL & GLOBAL POPOVER CLOSING ====================
  function openModal(title, bodyHtml, buttons) {
    $("modal-title").textContent = title;
    $("modal-body").innerHTML = bodyHtml;
    const footer = $("modal-footer");
    footer.innerHTML = "";
    buttons.forEach((btn) => {
      const b = document.createElement("button");
      b.className = `btn ${btn.cls || ""}`;
      b.textContent = btn.label;
      b.addEventListener("click", () => {
        if (btn.onClick) btn.onClick();
      });
      footer.appendChild(b);
    });
    $("modal-backdrop").classList.add("open");
  }

  function closeModal() {
    $("modal-backdrop").classList.remove("open");
  }

  $("modal-close").addEventListener("click", closeModal);
  $("modal-backdrop").addEventListener("click", (e) => {
    if (e.target === $("modal-backdrop")) closeModal();
  });

  function closeLibFilterPopover() {
    state.libFilterOpen = false;
    $("lib-filter-popover").classList.remove("open");
  }

  function closeDiscFilterPopover() {
    state.discFilterOpen = false;
    $("disc-filter-popover").classList.remove("open");
  }

  function closeColMoreMenu() {
    $("col-more-menu").classList.remove("open");
  }

  function closeQuickColPopover() {
    $("quick-col-popover").classList.remove("open");
    state.quickColTargetIds = [];
  }

  function closeContextMenu() {
    $("context-menu").classList.remove("open");
    state.ctxTargetIds = [];
    state.ctxColId = null;
  }

  function closeAllFloatingMenus() {
    closeLibFilterPopover();
    closeDiscFilterPopover();
    closeColMoreMenu();
    closeQuickColPopover();
    closeContextMenu();
  }

  function alignFilterPopover(popEl) {
    popEl.style.left = "0px";
    const rect = popEl.getBoundingClientRect();
    const overflowRight = rect.right - (window.innerWidth - 18);
    if (overflowRight > 0) {
      popEl.style.left = `${-overflowRight}px`;
    }
  }

  document.addEventListener("click", (e) => {
    if (!e.target.closest("#lib-filter-wrap")) closeLibFilterPopover();
    if (!e.target.closest("#disc-filter-wrap")) closeDiscFilterPopover();
    if (!e.target.closest(".more-menu-wrap")) closeColMoreMenu();
    if (!e.target.closest("#quick-col-popover") && !e.target.closest("[data-quick-col]") && !e.target.closest("#player-fav-btn")) {
      closeQuickColPopover();
    }
    if (!e.target.closest("#context-menu")) closeContextMenu();
  });

  document.addEventListener("contextmenu", (e) => {
    if (
      !e.target.closest("#context-menu") &&
      !e.target.closest("#sidebar-collections [data-col-select]") &&
      !e.target.closest("#library-container [data-open-id]")
    ) {
      closeContextMenu();
    }
  });

  // ==================== SIDEBAR, NAVIGATION & COLLECTIONS ====================
  function updateGlobalBadges() {
    $("badge-library").textContent = state.library.length;
    $("badge-trash").textContent = state.trash.length;
    const totalGb = Number((state.storageBreakdown && state.storageBreakdown.totalGB) || 0);
    $("sidebar-total-gb").textContent = `${totalGb.toFixed(2)} GB`;
    const tot = totalGb || 1;
    $("sidebar-mini-bar").innerHTML = ((state.storageBreakdown && state.storageBreakdown.segments) || [])
      .map((s) => `<div style="width:${(s.gb / tot) * 100}%;background:${s.color};"></div>`)
      .join("");
    renderSidebarCollections();
  }

  function renderSidebarCollections() {
    let uncatCount = 0;
    const colCounts = new Map();
    for (let i = 0; i < state.library.length; i++) {
      const cols = state.library[i].collections;
      if (!cols || !cols.length) {
        uncatCount++;
        continue;
      }
      for (let j = 0; j < cols.length; j++) {
        colCounts.set(cols[j], (colCounts.get(cols[j]) || 0) + 1);
      }
    }

    const uncatActive = state.activeView === "library" && state.activeCollectionId === UNCATEGORIZED_ID;
    const uncatHtml = `
      <button class="side-col-item ${uncatActive ? "active" : ""}" data-col-select="${UNCATEGORIZED_ID}" title="尚未归入任何收藏夹的谱面（不支持拖入，拖出即自动整理）">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="3 3"><circle cx="12" cy="12" r="8"/></svg>
        <span class="side-col-name">未分类</span>
        <span class="nav-badge tabular">${uncatCount}</span>
      </button>`;

    const colsHtml = state.collections
      .map((c) => {
        const count = colCounts.get(c.name) || 0;
        const isActive = state.activeView === "library" && state.activeCollectionId === c.id;
        return `
          <button class="side-col-item ${isActive ? "active" : ""}" data-col-select="${esc(c.id)}" data-drop-col="${esc(c.name)}" title="${esc(c.name)}（可拖入谱面，右键可改名/管理）">
            <span class="col-dot" style="background:${c.color || "#ff66aa"};"></span>
            <span class="side-col-name">${esc(c.name)}</span>
            <span class="nav-badge tabular">${count}</span>
          </button>`;
      })
      .join("");

    $("sidebar-collections").innerHTML = uncatHtml + colsHtml;
  }

  function updateSidebarActiveState() {
    document.querySelectorAll(".nav-item").forEach((el) => {
      const active = el.dataset.view === state.activeView && !(state.activeView === "library" && state.activeCollectionId !== null);
      el.classList.toggle("active", active);
    });
    document.querySelectorAll("#sidebar-collections [data-col-select]").forEach((el) => {
      const active = state.activeView === "library" && state.activeCollectionId === el.dataset.colSelect;
      el.classList.toggle("active", active);
    });
  }

  function switchView(view, colId = null) {
    if (state.detailMapId) closeDetailView();
    state.activeView = view;
    if (view === "library") state.activeCollectionId = colId;
    if (state.selectedIds.size) {
      state.selectedIds.clear();
      syncSelectionDOM();
    }
    closeAllFloatingMenus();

    document.querySelectorAll(".view-panel").forEach((el) => {
      el.classList.toggle("active", el.id === `view-${view}`);
    });
    updateSidebarActiveState();
    renderCurrentView();
    updateBatchBar();

    if (view === "discover" && IS_API_MODE && !state.discoverSearched && !state.discoverLoading) {
      fetchDiscoverSearch();
    }
    if (view === "sync" && IS_API_MODE && !state.syncChecked && !state.syncBusy && state.settings.syncUrl) {
      checkSyncStatus(true);
    }
  }

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view, null));
  });

  $("sidebar-collections").addEventListener("click", (e) => {
    const item = e.target.closest("[data-col-select]");
    if (!item) return;
    switchView("library", item.dataset.colSelect);
  });

  $("sidebar-collections").addEventListener("contextmenu", (e) => {
    const item = e.target.closest("[data-col-select]");
    if (!item) return;
    const colId = item.dataset.colSelect;
    if (!colId || colId === UNCATEGORIZED_ID) return;
    const col = state.collections.find((c) => String(c.id) === String(colId));
    if (!col) return;

    e.preventDefault();
    closeLibFilterPopover();
    closeDiscFilterPopover();
    closeColMoreMenu();
    closeQuickColPopover();

    state.ctxTargetIds = [];
    state.ctxColId = col.id;
    $("context-menu").innerHTML = `
      <div class="ctx-header" title="${esc(col.name)}">${esc(col.name)}</div>
      <button class="ctx-item" type="button" data-ctx-side-rename="${esc(col.id)}">重命名收藏夹</button>
      <button class="ctx-item" type="button" data-ctx-side-add="${esc(col.id)}">+ 添加谱面到此收藏夹</button>
      <div class="ctx-divider"></div>
      <button class="ctx-item danger" type="button" data-ctx-side-del="${esc(col.id)}">删除收藏夹</button>`;
    positionFloatingBox($("context-menu"), e.clientX, e.clientY, false);
  });

  // Drag-and-drop onto real collections only (never on uncategorized)
  $("sidebar-collections").addEventListener("dragover", (e) => {
    if (!state.dragIds.length) return;
    const target = e.target.closest("[data-drop-col]");
    if (!target) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    document.querySelectorAll(".side-col-item.drag-over").forEach((el) => {
      if (el !== target) el.classList.remove("drag-over");
    });
    target.classList.add("drag-over");
  });

  $("sidebar-collections").addEventListener("dragleave", (e) => {
    const target = e.target.closest("[data-drop-col]");
    if (target && !target.contains(e.relatedTarget)) target.classList.remove("drag-over");
  });

  $("sidebar-collections").addEventListener("drop", async (e) => {
    const target = e.target.closest("[data-drop-col]");
    document.querySelectorAll(".side-col-item.drag-over").forEach((el) => el.classList.remove("drag-over"));
    if (!target || !state.dragIds.length) return;
    e.preventDefault();
    const colName = target.dataset.dropCol;
    const toAdd = state.dragIds.filter((id) => {
      const m = state.libraryById.get(id);
      return m && !m.collections.includes(colName);
    });
    state.dragIds = [];

    if (!toAdd.length) {
      toast(`所选谱面已在「${colName}」中`, "info");
      return;
    }

    await setCollectionMembership(toAdd, colName, true, `已将 ${toAdd.length} 套谱面拖入「${colName}」`);
  });

  // Optimistic collection membership update (instant UI + background persistence)
  async function setCollectionMembership(setIds, colName, shouldAdd, customSuccessMsg = null) {
    const targetIds = setIds.map(String).filter((id) => state.libraryById.has(id));
    if (!targetIds.length) return;

    const changed = [];
    for (let i = 0; i < targetIds.length; i++) {
      const m = state.libraryById.get(targetIds[i]);
      if (!m) continue;
      const hasCol = m.collections.includes(colName);
      if (shouldAdd && !hasCol) {
        m.collections.push(colName);
        changed.push(m);
      } else if (!shouldAdd && hasCol) {
        m.collections = m.collections.filter((n) => n !== colName);
        changed.push(m);
      }
    }

    if (!changed.length) return;
    state.dataVersion++;

    renderSidebarCollections();
    updatePlayerUI();
    if (state.detailMapId && changed.some((m) => m.id === state.detailMapId)) {
      renderDetailView(state.detailMapId);
    }

    const activeCol = getActiveRealCollection();
    const viewingAffectedScope =
      state.activeView === "library" &&
      (isUncategorizedView() || (activeCol && activeCol.name === colName));

    if (viewingAffectedScope) {
      state.lastLibraryRenderKey = "";
      renderLibrary();
    } else {
      // Patch card / row favorite heart indicators in-place without destroying gallery DOM
      for (let i = 0; i < changed.length; i++) {
        const m = changed[i];
        const hasAny = m.collections.length > 0;
        document.querySelectorAll(`[data-quick-col="${CSS.escape(m.id)}"]`).forEach((btn) => {
          btn.classList.toggle("in-any-col", hasAny);
        });
      }
    }

    if ($("quick-col-popover").classList.contains("open")) {
      renderQuickColList();
    }

    toast(
      customSuccessMsg || (shouldAdd ? `已加入收藏夹「${colName}」` : `已从「${colName}」移出`),
      shouldAdd ? "success" : "info"
    );

    if (IS_API_MODE) {
      try {
        if (shouldAdd) {
          await api("/api/collections/add-maps", {
            method: "POST",
            body: { collectionName: colName, setIds: changed.map((m) => m.id) },
          });
        } else if (changed.length === 1) {
          await api("/api/collections/remove-map", {
            method: "POST",
            body: { collectionName: colName, setId: changed[0].id },
          });
        } else {
          await api("/api/collections/remove-maps", {
            method: "POST",
            body: { collectionName: colName, setIds: changed.map((m) => m.id) },
          });
        }
      } catch (err) {
        toast(`收藏夹同步失败，正在恢复：${err.message}`, "warn");
        await loadBootstrap(true);
      }
    }
  }

  function toggleCollectionForSets(setIds, colName) {
    const ids = setIds.map(String).filter((id) => state.libraryById.has(id));
    if (!ids.length) return;
    const allIn = ids.every((id) => state.libraryById.get(id).collections.includes(colName));
    setCollectionMembership(ids, colName, !allIn);
  }

  // ==================== COLLECTION MANAGEMENT MODALS ====================
  $("col-more-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    closeLibFilterPopover();
    closeDiscFilterPopover();
    closeQuickColPopover();
    closeContextMenu();
    $("col-more-menu").classList.toggle("open");
  });

  function openCreateCollectionModal(onCreated) {
    openModal(
      "新建收藏夹",
      `<div class="form-row"><label>收藏夹名称</label><input class="input" id="new-col-name" placeholder="例如：最爱歌单" /></div>`,
      [
        { label: "取消", cls: "btn-ghost", onClick: closeModal },
        {
          label: "创建",
          cls: "btn-primary",
          onClick: async () => {
            const name = $("new-col-name").value.trim();
            if (!name) return;
            if (state.collections.some((c) => c.name === name)) {
              toast("同名收藏夹已存在", "warn");
              return;
            }
            closeModal();

            if (IS_API_MODE) {
              try {
                const res = await api("/api/collections", {
                  method: "POST",
                  body: { name, desc: "" },
                });
                const nc = { id: res.id || `c${Date.now()}`, name, color: "#ff66aa", mapCount: 0, desc: "" };
                state.collections.push(nc);
                renderSidebarCollections();
                if (onCreated) await onCreated(nc);
                else switchView("library", nc.id);
                toast(`已创建收藏夹「${name}」`, "success");
              } catch (err) {
                toast(`创建收藏夹失败：${err.message}`, "warn");
              }
              return;
            }

            const nc = { id: `c${Date.now()}`, name, color: "#ff66aa" };
            state.collections.push(nc);
            renderSidebarCollections();
            if (onCreated) await onCreated(nc);
            else switchView("library", nc.id);
            toast(`已创建收藏夹「${name}」`, "success");
          },
        },
      ]
    );
    const inp = $("new-col-name");
    if (inp) {
      inp.focus();
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          const btn = $("modal-footer").querySelector(".btn-primary");
          if (btn) btn.click();
        }
      });
    }
  }

  $("col-btn-new").addEventListener("click", () => openCreateCollectionModal());

  function openRenameCollectionModal(targetCol) {
    if (!targetCol) return;
    openModal(
      "重命名收藏夹",
      `<div class="form-row"><label>新名称</label><input class="input" id="rename-col-input" value="${esc(targetCol.name)}" /></div>`,
      [
        { label: "取消", cls: "btn-ghost", onClick: closeModal },
        {
          label: "保存",
          cls: "btn-primary",
          onClick: async () => {
            const newName = $("rename-col-input").value.trim();
            if (!newName || newName === targetCol.name) return closeModal();
            if (state.collections.some((c) => c.id !== targetCol.id && c.name === newName)) {
              toast("同名收藏夹已存在", "warn");
              return;
            }
            closeModal();

            const oldName = targetCol.name;
            targetCol.name = newName;
            state.library.forEach((m) => {
              m.collections = m.collections.map((n) => (n === oldName ? newName : n));
            });
            state.dataVersion++;
            renderSidebarCollections();
            if (state.activeView === "library" && state.activeCollectionId === targetCol.id) {
              renderTopbarHeader(state.lastBaseTotal, state.lastRenderedList.length);
            }
            if (state.detailMapId) renderDetailView(state.detailMapId);
            toast(`已重命名为「${newName}」`, "success");

            if (IS_API_MODE) {
              try {
                await api(`/api/collections/${encodeURIComponent(targetCol.id)}`, {
                  method: "PUT",
                  body: { name: newName },
                });
              } catch (err) {
                toast(`重命名同步失败：${err.message}`, "warn");
                await loadBootstrap(true);
              }
            }
          },
        },
      ]
    );
    const inp = $("rename-col-input");
    if (inp) {
      inp.focus();
      inp.select();
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          const btn = $("modal-footer").querySelector(".btn-primary");
          if (btn) btn.click();
        }
      });
    }
  }

  function openDeleteCollectionModal(targetCol) {
    if (!targetCol) return;
    openModal(
      "删除收藏夹",
      `<p style="font-size:13px;color:var(--text-secondary);">确定删除收藏夹 <strong>${esc(targetCol.name)}</strong> 吗？<br/>仅移除收藏夹分类，不会删除里面的谱面文件。</p>`,
      [
        { label: "取消", cls: "btn-ghost", onClick: closeModal },
        {
          label: "确认删除",
          cls: "btn-danger",
          onClick: async () => {
            const delId = targetCol.id;
            const delName = targetCol.name;
            const wasViewing = state.activeView === "library" && state.activeCollectionId === delId;
            closeModal();

            state.library.forEach((m) => {
              m.collections = m.collections.filter((n) => n !== delName);
            });
            state.collections = state.collections.filter((c) => c.id !== delId);
            state.dataVersion++;
            renderSidebarCollections();
            if (wasViewing) {
              switchView("library", null);
            } else {
              if (state.detailMapId) renderDetailView(state.detailMapId);
              renderCurrentView();
            }
            updatePlayerUI();
            toast(`已删除收藏夹「${delName}」`, "warn");

            if (IS_API_MODE) {
              try {
                await api(`/api/collections/${encodeURIComponent(delId)}`, { method: "DELETE" });
              } catch (err) {
                toast(`删除同步失败：${err.message}`, "warn");
                await loadBootstrap(true);
              }
            }
          },
        },
      ]
    );
  }

  function openAddMapsToCollectionModal(targetCol) {
    if (!targetCol) return;
    const candidates = state.library.filter((m) => !m.collections.includes(targetCol.name));
    if (!candidates.length) {
      toast(`全部谱面均已在「${targetCol.name}」中`, "info");
      return;
    }
    const picked = new Set();
    openModal(
      `添加谱面到「${targetCol.name}」`,
      `<div class="form-row" style="margin-top:0;"><input class="input" id="col-add-search" type="text" placeholder="搜索歌名、曲师、谱师或 SetID..." /></div>
       <div id="col-add-list" style="margin-top:10px;max-height:330px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;"></div>`,
      [
        { label: "取消", cls: "btn-ghost", onClick: closeModal },
        {
          label: "确认加入 (0)",
          cls: "btn-primary",
          onClick: async () => {
            if (!picked.size) {
              toast("请先勾选要加入的谱面", "warn");
              return;
            }
            const setIds = [...picked];
            closeModal();
            await setCollectionMembership(setIds, targetCol.name, true, `已将 ${setIds.length} 套谱面加入「${targetCol.name}」`);
          },
        },
      ]
    );

    const confirmBtn = $("modal-footer").querySelector(".btn-primary");
    function updateLbl() {
      if (confirmBtn) confirmBtn.textContent = `确认加入 (${picked.size})`;
    }
    function renderList() {
      const q = ($("col-add-search").value || "").trim().toLowerCase();
      const list = candidates.filter((m) => matchesSetQuery(m, q));
      const box = $("col-add-list");
      box.innerHTML = list.length
        ? list
            .map(
              (m) => `
                <label style="display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--border);border-radius:10px;background:rgba(13,11,20,0.45);cursor:pointer;">
                  <input type="checkbox" data-pick-id="${esc(m.id)}" ${picked.has(m.id) ? "checked" : ""} style="accent-color:var(--pink);flex-shrink:0;" />
                  <div style="flex:1;min-width:0;">
                    <div style="font-weight:600;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(m.title)}</div>
                    <div style="font-size:11.5px;color:var(--text-muted);">${esc(m.artist)} · ${esc(m.creator)}</div>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;font-size:11.5px;" class="tabular">
                    ${modeBadge(m.modes)}<span>${Number(m.starMin || 0).toFixed(1)}~${Number(m.starMax || 0).toFixed(1)}★</span>
                  </div>
                </label>`
            )
            .join("")
        : `<div class="empty-state" style="padding:24px 12px;">没有匹配的候选谱面</div>`;
    }
    $("col-add-search").addEventListener("input", debounce(renderList, 150));
    $("col-add-list").addEventListener("change", (e) => {
      const chk = e.target.closest("[data-pick-id]");
      if (!chk) return;
      if (chk.checked) picked.add(chk.dataset.pickId);
      else picked.delete(chk.dataset.pickId);
      updateLbl();
    });
    renderList();
  }

  $("col-btn-rename").addEventListener("click", () => {
    closeColMoreMenu();
    openRenameCollectionModal(getActiveRealCollection());
  });

  $("col-btn-delete").addEventListener("click", () => {
    closeColMoreMenu();
    openDeleteCollectionModal(getActiveRealCollection());
  });

  $("col-btn-add-maps").addEventListener("click", () => {
    openAddMapsToCollectionModal(getActiveRealCollection());
  });

  // ==================== QUICK COLLECTION POPOVER & CONTEXT MENU ====================
  function positionFloatingBox(el, x, y, preferAbove = false) {
    el.style.left = "0px";
    el.style.top = "0px";
    el.classList.add("open");
    const rect = el.getBoundingClientRect();
    const pad = 12;
    let left = Math.min(x, window.innerWidth - rect.width - pad);
    left = Math.max(pad, left);

    let top = preferAbove ? y - rect.height - 8 : y + 6;
    if (top + rect.height > window.innerHeight - pad) {
      top = Math.max(pad, y - rect.height - 8);
    }
    if (top < pad) {
      top = Math.min(window.innerHeight - rect.height - pad, y + 6);
    }
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(Math.max(pad, top))}px`;
  }

  function renderQuickColList() {
    const ids = state.quickColTargetIds;
    const listEl = $("quick-col-list");
    if (!state.collections.length) {
      listEl.innerHTML = `<div style="padding:10px 8px;font-size:12px;color:var(--text-muted);">暂无收藏夹，点击下方新建</div>`;
      return;
    }
    listEl.innerHTML = state.collections
      .map((c) => {
        const matchCount = ids.reduce(
          (acc, id) => acc + (state.libraryById.get(id)?.collections.includes(c.name) ? 1 : 0),
          0
        );
        const allIn = ids.length > 0 && matchCount === ids.length;
        const partial = matchCount > 0 && matchCount < ids.length;
        return `
          <button class="quick-col-opt ${allIn ? "active" : ""}" type="button" data-qcol-name="${esc(c.name)}">
            <span class="col-dot" style="background:${c.color || "#ff66aa"};"></span>
            <span class="quick-col-opt-name">${esc(c.name)}</span>
            <span class="quick-col-check">${allIn ? "✓" : partial ? "−" : ""}</span>
          </button>`;
      })
      .join("");
  }

  function openQuickColPopover(targetIds, anchorEl, preferAbove = false) {
    const ids = targetIds.map(String).filter((id) => state.libraryById.has(id));
    if (!ids.length) return;
    closeColMoreMenu();
    closeLibFilterPopover();
    closeDiscFilterPopover();
    closeContextMenu();

    state.quickColTargetIds = ids;
    $("quick-col-title").textContent = ids.length > 1 ? `将 ${ids.length} 套加入收藏夹` : "加入收藏夹";
    renderQuickColList();
    const r = anchorEl.getBoundingClientRect();
    positionFloatingBox($("quick-col-popover"), preferAbove ? r.left : r.right - 228, preferAbove ? r.top : r.bottom, preferAbove);
  }

  $("quick-col-close").addEventListener("click", closeQuickColPopover);
  $("quick-col-list").addEventListener("click", (e) => {
    const opt = e.target.closest("[data-qcol-name]");
    if (!opt || !state.quickColTargetIds.length) return;
    toggleCollectionForSets(state.quickColTargetIds, opt.dataset.qcolName);
  });
  $("quick-col-new").addEventListener("click", () => {
    const ids = [...state.quickColTargetIds];
    closeQuickColPopover();
    if (!ids.length) return;
    openCreateCollectionModal(async (nc) => {
      if (nc && nc.name) {
        await setCollectionMembership(ids, nc.name, true, `已创建「${nc.name}」并加入 ${ids.length} 套谱面`);
      }
    });
  });

  function renderContextMenu(targetIds) {
    const first = state.libraryById.get(targetIds[0]);
    if (!first) return;
    const activeCol = getActiveRealCollection();
    const titleLabel = targetIds.length > 1 ? `已选 ${targetIds.length} 套谱面` : `${first.title}`;
    const colsHtml = state.collections.length
      ? `<div class="ctx-col-scroll">${state.collections
          .map((c) => {
            const matchCount = targetIds.reduce(
              (acc, id) => acc + (state.libraryById.get(id)?.collections.includes(c.name) ? 1 : 0),
              0
            );
            const allIn = matchCount === targetIds.length;
            const partial = matchCount > 0 && matchCount < targetIds.length;
            return `
              <button class="ctx-item" type="button" data-ctx-col="${esc(c.name)}">
                <span class="col-dot" style="background:${c.color || "#ff66aa"};"></span>
                <span class="quick-col-opt-name">${esc(c.name)}</span>
                <span class="quick-col-check">${allIn ? "✓" : partial ? "−" : ""}</span>
              </button>`;
          })
          .join("")}</div>`
      : `<div style="padding:6px 10px;font-size:12px;color:var(--text-muted);">暂无收藏夹</div>`;

    $("context-menu").innerHTML = `
      <div class="ctx-header" title="${esc(titleLabel)}">${esc(titleLabel)}</div>
      <button class="ctx-item" type="button" data-ctx-play="${esc(first.id)}">▶ 试听音频</button>
      ${targetIds.length === 1 ? `<button class="ctx-item" type="button" data-ctx-detail="${esc(first.id)}">查看全屏详情</button>` : ""}
      <div class="ctx-divider"></div>
      <div class="ctx-header" style="padding-top:2px;">收藏夹归类</div>
      ${colsHtml}
      ${
        activeCol
          ? `<div class="ctx-divider"></div><button class="ctx-item" type="button" data-ctx-remove-col>从「${esc(activeCol.name)}」移出</button>`
          : ""
      }
      <div class="ctx-divider"></div>
      <button class="ctx-item danger" type="button" data-ctx-del>移入回收站${targetIds.length > 1 ? ` (${targetIds.length})` : ""}</button>`;
  }

  $("context-menu").addEventListener("contextmenu", (e) => e.preventDefault());

  $("context-menu").addEventListener("click", (e) => {
    e.stopPropagation();
    const sideRename = e.target.closest("[data-ctx-side-rename]");
    if (sideRename) {
      const col = state.collections.find((c) => String(c.id) === String(sideRename.dataset.ctxSideRename));
      closeContextMenu();
      if (col) openRenameCollectionModal(col);
      return;
    }
    const sideAdd = e.target.closest("[data-ctx-side-add]");
    if (sideAdd) {
      const col = state.collections.find((c) => String(c.id) === String(sideAdd.dataset.ctxSideAdd));
      closeContextMenu();
      if (col) openAddMapsToCollectionModal(col);
      return;
    }
    const sideDel = e.target.closest("[data-ctx-side-del]");
    if (sideDel) {
      const col = state.collections.find((c) => String(c.id) === String(sideDel.dataset.ctxSideDel));
      closeContextMenu();
      if (col) openDeleteCollectionModal(col);
      return;
    }
    const playBtn = e.target.closest("[data-ctx-play]");
    if (playBtn) {
      const m = state.libraryById.get(playBtn.dataset.ctxPlay);
      closeContextMenu();
      if (m) startPreviewTrack(m, false);
      return;
    }
    const detailBtn = e.target.closest("[data-ctx-detail]");
    if (detailBtn) {
      const id = detailBtn.dataset.ctxDetail;
      closeContextMenu();
      openDetailView(id);
      return;
    }
    const colBtn = e.target.closest("[data-ctx-col]");
    if (colBtn && state.ctxTargetIds.length) {
      toggleCollectionForSets(state.ctxTargetIds, colBtn.dataset.ctxCol);
      renderContextMenu(state.ctxTargetIds);
      return;
    }
    if (e.target.closest("[data-ctx-remove-col]")) {
      const active = getActiveRealCollection();
      const ids = [...state.ctxTargetIds];
      closeContextMenu();
      if (active && ids.length) setCollectionMembership(ids, active.name, false);
      return;
    }
    if (e.target.closest("[data-ctx-del]")) {
      const ids = [...state.ctxTargetIds];
      closeContextMenu();
      if (ids.length) softDeleteMaps(ids, ids.length > 1 ? "右键批量软删除" : "用户手动软删除");
    }
  });

  // ==================== UNIFIED LIBRARY & FILTER POPOVER ====================
  function syncSliderStyle(sliderEl) {
    if (!sliderEl) return;
    const min = Number(sliderEl.min || 0);
    const max = Number(sliderEl.max || 100);
    const val = Number(sliderEl.value || 0);
    const pct = max > min ? ((val - min) / (max - min)) * 100 : 100;
    sliderEl.style.background = `linear-gradient(90deg, var(--pink) 0%, var(--pink) ${pct}%, rgba(255,255,255,0.12) ${pct}%)`;
  }

  function syncFilterPopoverPills() {
    document.querySelectorAll("#library-presets [data-preset]").forEach((b) => {
      b.classList.toggle("active", b.dataset.preset === state.preset);
    });
    document.querySelectorAll("#lib-mode-pills [data-mode]").forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === state.filterMode);
    });

    const sMin = parseFloat($("lib-sr-min").value);
    const sMax = parseFloat($("lib-sr-max").value);
    const srKey = `${Number.isNaN(sMin) ? 0 : sMin}-${Number.isNaN(sMax) ? 10 : sMax}`;
    document.querySelectorAll("#lib-sr-pills [data-sr]").forEach((b) => {
      b.classList.toggle("active", b.dataset.sr === srKey);
    });

    const lnVal = Number($("lib-ln-max").value);
    document.querySelectorAll("#lib-ln-pills [data-ln]").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.ln) === lnVal);
    });
    syncSliderStyle($("lib-ln-max"));
    syncSliderStyle($("disc-ln-max"));
  }

  function getActiveFilterItems() {
    const items = [];
    if (state.preset !== "all") items.push({ key: "preset", label: PRESET_LABELS[state.preset] || state.preset });
    if (state.filterMode !== "all") items.push({ key: "mode", label: `模式: ${state.filterMode}` });
    const srMin = parseFloat($("lib-sr-min").value);
    const srMax = parseFloat($("lib-sr-max").value);
    if ((!Number.isNaN(srMin) && srMin > 0) || (!Number.isNaN(srMax) && srMax < 10)) {
      items.push({
        key: "sr",
        label: `星数: ${Number.isNaN(srMin) ? 0 : srMin}~${Number.isNaN(srMax) ? 10 : srMax}★`,
      });
    }
    const lnMax = parseFloat($("lib-ln-max").value);
    if (!Number.isNaN(lnMax) && lnMax < 100) items.push({ key: "ln", label: `LN ≤ ${lnMax}%` });
    return items;
  }

  function renderActiveFilterPills() {
    const items = getActiveFilterItems();
    const badge = $("lib-filter-badge");
    const toggleBtn = $("lib-filter-toggle");
    const row = $("lib-active-filters");
    if (items.length) {
      badge.textContent = items.length;
      badge.style.display = "inline-flex";
      toggleBtn.classList.add("filter-btn-active");
      row.style.display = "flex";
      row.innerHTML =
        items
          .map(
            (it) =>
              `<span class="active-pill">${esc(it.label)} <button type="button" data-clear-filter="${it.key}">✕</button></span>`
          )
          .join("") + `<button class="btn btn-sm btn-ghost" data-clear-filter="all">清空筛选</button>`;
    } else {
      badge.style.display = "none";
      toggleBtn.classList.remove("filter-btn-active");
      row.style.display = "none";
      row.innerHTML = "";
    }
  }

  function resetLibraryFilters() {
    state.preset = "all";
    state.filterMode = "all";
    $("lib-search").value = "";
    $("lib-sr-min").value = "0";
    $("lib-sr-max").value = "10";
    $("lib-ln-max").value = "100";
    $("lib-ln-max-label").textContent = "不限";
    $("lib-sort").value = "recent";
    syncFilterPopoverPills();
    renderLibrary();
  }

  function libraryRenderKey() {
    return [
      state.dataVersion,
      state.activeCollectionId || "",
      state.layout,
      state.preset,
      state.filterMode,
      $("lib-search").value.trim().toLowerCase(),
      $("lib-sr-min").value,
      $("lib-sr-max").value,
      $("lib-ln-max").value,
      $("lib-sort").value,
    ].join("|");
  }

  function getFilteredLibrary() {
    let basePool = state.library;
    if (isUncategorizedView()) {
      basePool = state.library.filter((m) => m.collections.length === 0);
    } else {
      const activeCol = getActiveRealCollection();
      if (activeCol) basePool = state.library.filter((m) => m.collections.includes(activeCol.name));
    }

    const q = $("lib-search").value.trim().toLowerCase();
    const mode = state.filterMode;
    const srMinRaw = parseFloat($("lib-sr-min").value);
    const srMaxRaw = parseFloat($("lib-sr-max").value);
    const srMin = Number.isNaN(srMinRaw) ? 0 : srMinRaw;
    const srMax = Number.isNaN(srMaxRaw) ? 99 : srMaxRaw;
    const lnMax = parseFloat($("lib-ln-max").value);
    const sort = $("lib-sort").value;

    let titleCounts = null;
    if (state.preset === "duplicate") {
      titleCounts = Object.create(null);
      for (let i = 0; i < basePool.length; i++) {
        const norm = basePool[i]._normTitle;
        if (norm) titleCounts[norm] = (titleCounts[norm] || 0) + 1;
      }
    }

    const list = basePool.filter((m) => {
      if (!matchesSetQuery(m, q)) return false;
      if (mode !== "all" && !(m.modes || []).includes(mode)) return false;
      if (Number(m.starMax || 0) < srMin || Number(m.starMin || 0) > srMax) return false;
      if (!Number.isNaN(lnMax) && Number(m.lnPct || 0) > lnMax) return false;

      if (state.preset === "4k-only" && !(m.modes || []).includes("mania-4k")) return false;
      if (state.preset === "non-4k" && (m.modes || []).includes("mania-4k")) return false;
      if (state.preset === "unplayed-60d" && !(Number(m.playCount || 0) === 0 && Number(m.addedDaysAgo || 0) > 60)) return false;
      if (state.preset === "has-video" && !m.hasVideo) return false;
      if (state.preset === "duplicate" && (titleCounts[m._normTitle] || 0) < 2) return false;
      return true;
    });

    list.sort((a, b) => {
      if (sort === "recent") return Number(a.addedDaysAgo || 0) - Number(b.addedDaysAgo || 0) || Number(b.onlineId || 0) - Number(a.onlineId || 0);
      if (sort === "sr-desc") return Number(b.starMax || 0) - Number(a.starMax || 0);
      if (sort === "plays-desc") return Number(b.playCount || 0) - Number(a.playCount || 0);
      if (sort === "size-desc") return Number(b.sizeMB || 0) - Number(a.sizeMB || 0);
      return 0;
    });

    return { baseTotal: basePool.length, list };
  }

  function renderTopbarHeader(baseTotal, filteredCount) {
    if (state.activeView !== "library") {
      $("topbar-col-dot").style.display = "none";
      $("topbar-col-actions").style.display = "none";
      $("topbar-title").textContent = VIEW_TITLES[state.activeView] || "";
      return;
    }
    if (isUncategorizedView()) {
      $("topbar-col-dot").style.display = "none";
      $("topbar-title").textContent = "未分类";
      $("topbar-col-actions").style.display = "none";
    } else {
      const activeCol = getActiveRealCollection();
      if (activeCol) {
        $("topbar-col-dot").style.display = "inline-block";
        $("topbar-col-dot").style.background = activeCol.color || "#ff66aa";
        $("topbar-title").textContent = activeCol.name;
        $("topbar-col-actions").style.display = "flex";
      } else {
        $("topbar-col-dot").style.display = "none";
        $("topbar-title").textContent = "全部曲库";
        $("topbar-col-actions").style.display = "none";
      }
    }
    $("topbar-meta").textContent =
      filteredCount === baseTotal ? `${baseTotal} 套谱面` : `${filteredCount} / ${baseTotal} 套谱面`;
  }

  const HEART_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>`;
  const REMOVE_COL_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M18 6L6 18M6 6l12 12"/></svg>`;
  const TRASH_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>`;
  const LIB_CHUNK_SIZE = 48;
  let libChunkObserver = null;
  let libRenderCursor = 0;
  let libIdleHandle = 0;
  let libRenderSeq = 0;

  function disconnectLibChunking() {
    libRenderSeq++;
    if (libChunkObserver) {
      libChunkObserver.disconnect();
      libChunkObserver = null;
    }
    if (libIdleHandle) {
      clearTimeout(libIdleHandle);
      libIdleHandle = 0;
    }
  }

  function renderLibraryCardHtml(m, activeCol, playingId) {
    const sel = state.selectedIds.has(m.id);
    const isPlaying = playingId === m.id;
    const idAttr = esc(m.id);
    const acc = Array.isArray(m.accent) && m.accent.length >= 2 ? m.accent : ["#ff66aa", "#8b5cf6"];
    const sCol = starColor(m.starMax);
    const hasAnyCol = m.collections.length > 0;
    return `
      <div class="album-card ${sel ? "selected" : ""} ${isPlaying ? "is-playing" : ""}" data-open-id="${idAttr}" draggable="true">
        <div class="album-cover" style="background:linear-gradient(135deg, ${acc[0]}, ${acc[1]});">
          ${coverImgHtml(m, 380)}
          <input type="checkbox" class="album-check" data-check-id="${idAttr}" ${sel ? "checked" : ""} title="勾选批量操作（支持 Ctrl/Shift 多选）" />
          <div class="card-quick-actions" data-no-open>
            <button type="button" class="quick-act-btn ${hasAnyCol ? "in-any-col" : ""}" data-quick-col="${idAttr}" title="加入/管理收藏夹">${HEART_SVG}</button>
            ${activeCol ? `<button type="button" class="quick-act-btn" data-quick-remove-col="${idAttr}" title="从「${esc(activeCol.name)}」移出">${REMOVE_COL_SVG}</button>` : ""}
            <button type="button" class="quick-act-btn danger" data-quick-del="${idAttr}" title="移入回收站">${TRASH_SVG}</button>
          </div>
          <button class="album-play-btn" data-play-id="${idAttr}" title="试听预览">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" style="margin-left:2px;"><polygon points="6 4 20 12 6 20 6 4"/></svg>
          </button>
        </div>
        <div class="album-info">
          <div class="album-title" title="${esc(m.artist)} - ${esc(m.title)}">${esc(m.title)}</div>
          <div class="album-artist">${esc(m.artist)}</div>
          <div class="album-meta tabular">
            <span>${esc(modeShort(m.modes))}</span>
            <span>·</span>
            <span class="star-dot" style="background:${sCol};"></span>
            <span>${Number(m.starMin || 0).toFixed(1)}~${Number(m.starMax || 0).toFixed(1)}★</span>
            <span>·</span>
            <span>${fmtTime(m.lengthSec)}</span>
          </div>
        </div>
      </div>`;
  }

  function renderLibraryRowHtml(m, activeCol, playingId) {
    const sel = state.selectedIds.has(m.id);
    const isPlaying = playingId === m.id;
    const idAttr = esc(m.id);
    const acc = Array.isArray(m.accent) && m.accent.length >= 2 ? m.accent : ["#ff66aa", "#8b5cf6"];
    const thumbUrl = coverUrlFor(m, 120);
    const hasAnyCol = m.collections.length > 0;
    return `
      <tr class="${sel ? "selected" : ""} ${isPlaying ? "is-playing" : ""}" data-open-id="${idAttr}" draggable="true">
        <td data-no-open><input type="checkbox" data-check-id="${idAttr}" ${sel ? "checked" : ""} style="accent-color:var(--pink);" /></td>
        <td>
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            <div class="row-thumb" style="background:linear-gradient(135deg, ${acc[0]}, ${acc[1]});">
              ${thumbUrl ? `<img draggable="false" loading="lazy" decoding="async" width="42" height="28" src="${esc(thumbUrl)}" alt="" onerror="this.remove()" />` : ""}
              <button class="row-play-mini" data-play-id="${idAttr}" title="试听">▶</button>
            </div>
            <div style="min-width:0;">
              <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(m.title)}</div>
              <div style="font-size:11.5px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(m.artist)}</div>
            </div>
          </div>
        </td>
        <td>${modeBadge(m.modes)}</td>
        <td class="tabular"><span class="star-dot" style="background:${starColor(m.starMax)};margin-right:4px;"></span>${Number(m.starMin || 0).toFixed(1)}~${Number(m.starMax || 0).toFixed(1)}★</td>
        <td class="tabular">${Number(m.bpm || 0)}</td>
        <td class="tabular">${Number(m.playCount || 0) > 0 ? `${m.playCount} 次` : `<span style="color:var(--text-muted);">未游玩</span>`}</td>
        <td class="tabular" style="text-align:right;color:var(--text-muted);">${fmtTime(m.lengthSec)}</td>
        <td data-no-open style="text-align:right;">
          <div class="row-quick-actions">
            <button type="button" class="row-act-btn ${hasAnyCol ? "in-any-col" : ""}" data-quick-col="${idAttr}" title="加入/管理收藏夹">${HEART_SVG}</button>
            ${activeCol ? `<button type="button" class="row-act-btn" data-quick-remove-col="${idAttr}" title="从「${esc(activeCol.name)}」移出">${REMOVE_COL_SVG}</button>` : ""}
            <button type="button" class="row-act-btn danger" data-quick-del="${idAttr}" title="移入回收站">${TRASH_SVG}</button>
          </div>
        </td>
      </tr>`;
  }

  function appendNextLibraryChunk(seq) {
    if (seq !== libRenderSeq) return false;
    const box = $("library-container");
    const target = box.querySelector(state.layout === "grid" ? ".gallery-grid" : "tbody");
    if (!target || libRenderCursor >= state.lastRenderedList.length) {
      disconnectLibChunking();
      const s = $("lib-load-sentinel");
      if (s) s.remove();
      return false;
    }

    const activeCol = getActiveRealCollection();
    const playingId = state.player.track && !state.player.track._online ? String(state.player.track.id) : null;
    const chunk = state.lastRenderedList.slice(libRenderCursor, libRenderCursor + LIB_CHUNK_SIZE);
    libRenderCursor += chunk.length;

    const html =
      state.layout === "grid"
        ? chunk.map((m) => renderLibraryCardHtml(m, activeCol, playingId)).join("")
        : chunk.map((m) => renderLibraryRowHtml(m, activeCol, playingId)).join("");
    target.insertAdjacentHTML("beforeend", html);

    if (libRenderCursor >= state.lastRenderedList.length) {
      disconnectLibChunking();
      const s = $("lib-load-sentinel");
      if (s) s.remove();
      return false;
    }
    return true;
  }

  function scheduleLibraryChunking(seq) {
    const sentinel = $("lib-load-sentinel");
    if (!sentinel) return;
    if (typeof IntersectionObserver !== "undefined") {
      const rootEl = document.querySelector("#view-library .content-scroll") || null;
      libChunkObserver = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            appendNextLibraryChunk(seq);
          }
        },
        { root: rootEl, rootMargin: "600px" }
      );
      libChunkObserver.observe(sentinel);
    }

    function idlePump() {
      if (seq !== libRenderSeq) return;
      if (appendNextLibraryChunk(seq)) {
        libIdleHandle = setTimeout(() => {
          if (seq !== libRenderSeq) return;
          requestAnimationFrame(idlePump);
        }, 24);
      }
    }
    libIdleHandle = setTimeout(() => {
      if (seq === libRenderSeq) requestAnimationFrame(idlePump);
    }, 32);
  }

  function renderLibrary() {
    syncFilterPopoverPills();
    renderActiveFilterPills();

    if (state.loading) {
      disconnectLibChunking();
      state.lastLibraryRenderKey = "";
      renderTopbarHeader(0, 0);
      if (state.activeView === "library") $("topbar-meta").textContent = "正在读取本地数据库...";
      $("library-container").innerHTML = `<div class="empty-state">正在读取本地 osu!(lazer) 数据库...</div>`;
      updateBatchBar();
      return;
    }

    const nextKey = libraryRenderKey();
    const box = $("library-container");
    if (nextKey === state.lastLibraryRenderKey && box.firstElementChild) {
      renderTopbarHeader(state.lastBaseTotal, state.lastRenderedList.length);
      updateBatchBar();
      return;
    }

    disconnectLibChunking();
    const { baseTotal, list } = getFilteredLibrary();
    state.lastLibraryRenderKey = nextKey;
    state.lastBaseTotal = baseTotal;
    state.lastRenderedList = list;
    state.lastVisibleIds = list.map((m) => m.id);
    $("lib-filter-apply").textContent = `查看 ${list.length} 套谱面`;

    const visibleSet = new Set(state.lastVisibleIds);
    for (const sid of [...state.selectedIds]) {
      if (!visibleSet.has(sid)) state.selectedIds.delete(sid);
    }

    renderTopbarHeader(baseTotal, list.length);
    const activeCol = getActiveRealCollection();

    if (!list.length) {
      if (isUncategorizedView() && baseTotal === 0) {
        box.innerHTML = `<div class="empty-state">太棒了，曲库里的所有谱面都已归类整理完毕！</div>`;
      } else if (activeCol && baseTotal === 0) {
        box.innerHTML = `<div class="empty-state">「${esc(activeCol.name)}」中暂无谱面，可点击右上角「+ 添加谱面」，或直接拖拽卡片到左侧该收藏夹。</div>`;
      } else {
        box.innerHTML = `<div class="empty-state">没有匹配的谱面，试试「重置条件」或清空搜索框。</div>`;
      }
      updateBatchBar();
      return;
    }

    const playingId = state.player.track && !state.player.track._online ? String(state.player.track.id) : null;
    const selectingCls = state.selectedIds.size > 0 ? "is-selecting" : "";
    const firstChunk = list.slice(0, LIB_CHUNK_SIZE);
    libRenderCursor = firstChunk.length;
    const hasMore = libRenderCursor < list.length;
    const sentinelHtml = hasMore ? `<div id="lib-load-sentinel" style="height:1px;"></div>` : "";

    if (state.layout === "grid") {
      box.innerHTML = `<div class="gallery-grid ${selectingCls}">${firstChunk
        .map((m) => renderLibraryCardHtml(m, activeCol, playingId))
        .join("")}</div>${sentinelHtml}`;
    } else {
      box.innerHTML = `
        <div class="table-wrap ${selectingCls}">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width:36px;"></th>
                <th>谱面</th>
                <th>模式</th>
                <th>星数</th>
                <th>BPM</th>
                <th>游玩次数</th>
                <th style="text-align:right;">时长</th>
                <th style="text-align:right;width:108px;">快捷操作</th>
              </tr>
            </thead>
            <tbody>
              ${firstChunk.map((m) => renderLibraryRowHtml(m, activeCol, playingId)).join("")}
            </tbody>
          </table>
        </div>${sentinelHtml}`;
    }

    if (hasMore) {
      scheduleLibraryChunking(libRenderSeq);
    }
    updateBatchBar();
  }

  function syncSelectionDOM() {
    const box = $("library-container");
    const hasSelecting = state.selectedIds.size > 0;
    const gridOrTable = box.querySelector(".gallery-grid, .table-wrap");
    if (gridOrTable) gridOrTable.classList.toggle("is-selecting", hasSelecting);

    box.querySelectorAll("[data-open-id]").forEach((el) => {
      const id = el.dataset.openId;
      const sel = state.selectedIds.has(id);
      el.classList.toggle("selected", sel);
      const chk = el.querySelector("[data-check-id]");
      if (chk && chk.checked !== sel) chk.checked = sel;
    });
    updateBatchBar();
  }

  function updateBatchBar() {
    const cnt = state.selectedIds.size;
    $("batch-count").textContent = cnt;
    $("batch-remove-col").style.display = getActiveRealCollection() ? "inline-flex" : "none";
    $("batch-bar").classList.toggle("visible", cnt > 0 && state.activeView === "library");
  }

  $("library-container").addEventListener("dragstart", (e) => {
    const card = e.target.closest("[data-open-id]");
    if (!card) return;
    const sid = String(card.dataset.openId);
    const ids = state.selectedIds.has(sid) ? [...state.selectedIds] : [sid];
    state.dragIds = ids;
    e.dataTransfer.effectAllowed = "copy";
    e.dataTransfer.setData("text/plain", ids.join(","));
  });

  $("library-container").addEventListener("dragend", () => {
    state.dragIds = [];
    document.querySelectorAll(".side-col-item.drag-over").forEach((el) => el.classList.remove("drag-over"));
  });

  // ==================== FULLSCREEN IMMERSIVE BEATMAP DETAIL VIEW ====================
  function openDetailView(mapId) {
    closeAllFloatingMenus();
    state.detailMapId = String(mapId);
    $("detail-back").textContent = `← 返回 ${currentSourceLabel()}`;
    renderDetailView(state.detailMapId);
    $("detail-content").scrollTop = 0;
    $("detail-view").classList.add("open");
  }

  function closeDetailView() {
    state.detailMapId = null;
    $("detail-view").classList.remove("open");
    setTimeout(() => {
      if (!state.detailMapId && $("detail-content")) {
        $("detail-content").innerHTML = "";
      }
    }, 210);
  }

  function renderDetailView(mapId) {
    const m = state.libraryById.get(String(mapId));
    if (!m) {
      closeDetailView();
      return;
    }
    const scrollEl = $("detail-content");
    const prevTop = scrollEl.scrollTop;
    const bgBlurUrl = coverUrlFor(m, 380);
    const coverMainUrl = coverUrlFor(m, 800);
    const acc = Array.isArray(m.accent) && m.accent.length >= 2 ? m.accent : ["#ff66aa", "#8b5cf6"];
    const diffs = [...(m.diffs || [])].sort((a, b) => Number(a.sr || 0) - Number(b.sr || 0));
    const isCurrentlyPlaying =
      state.player.track && !state.player.track._online && String(state.player.track.id) === String(m.id) && state.player.playing;
    const oidLabel = Number(m.onlineId || 0) > 0 ? `BeatmapSet #${m.onlineId}` : "本地自制/未上架";

    scrollEl.innerHTML = `
      <div class="detail-hero" style="background:linear-gradient(135deg, ${acc[0]}, ${acc[1]});">
        ${bgBlurUrl ? `<img class="detail-hero-bg" decoding="async" src="${esc(bgBlurUrl)}" alt="" onerror="this.remove()" />` : ""}
        <div class="detail-hero-scrim"></div>
        <div class="detail-hero-inner">
          <div class="detail-cover-card" style="background:linear-gradient(135deg, ${acc[0]}, ${acc[1]});">
            ${coverMainUrl ? `<img decoding="async" src="${esc(coverMainUrl)}" alt="" onerror="this.remove()" />` : `<span style="font-size:38px;color:rgba(255,255,255,0.5);">♪</span>`}
          </div>
          <div class="detail-hero-info">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span class="detail-status-pill">${esc(m.status || "Ranked")}</span>
              <span style="font-size:12px;color:var(--text-secondary);" class="tabular">${esc(oidLabel)}</span>
              ${m.hasVideo ? `<span class="tag">含背景视频</span>` : ""}
            </div>
            <div class="detail-title">${esc(m.title)}</div>
            <div class="detail-sub">${esc(m.artist)} · 谱师 <strong>${esc(m.creator)}</strong></div>
            <div class="detail-hero-btns">
              <button class="btn btn-primary" id="detail-hero-play">
                ${isCurrentlyPlaying ? "❚❚ 暂停试听" : "▶ 试听音频"}
              </button>
              <span class="tabular" style="font-size:12.5px;color:var(--text-secondary);">
                ${esc(modeShort(m.modes))} · ${diffs.length} 个难度 · ${fmtTime(m.lengthSec)}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div class="detail-main-grid">
        <div class="detail-panel">
          <div class="detail-panel-title">
            <span>全部难度 (${diffs.length})</span>
            <span style="font-size:11.5px;color:var(--text-muted);">按星数从低到高</span>
          </div>
          ${diffs
            .map((d) => {
              const sCol = starColor(d.sr);
              return `
                <div class="diff-row">
                  <span class="diff-sr-badge tabular" style="background:${sCol};">${Number(d.sr || 0).toFixed(2)}★</span>
                  <div style="min-width:0;flex:1;">
                    <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(d.name)}</div>
                  </div>
                  <span style="font-size:11.5px;color:var(--text-muted);">${esc(d.mode)}</span>
                </div>`;
            })
            .join("")}
        </div>

        <div style="display:flex;flex-direction:column;gap:16px;">
          <div class="detail-panel">
            <div class="detail-panel-title">
              <span>所属收藏夹</span>
              <button class="btn btn-sm btn-ghost" id="detail-new-col">+ 新建</button>
            </div>
            <div class="col-toggle-grid" id="detail-col-pills">
              ${
                state.collections.length
                  ? state.collections
                      .map((c) => {
                        const inCol = m.collections.includes(c.name);
                        return `
                          <button class="col-toggle-pill ${inCol ? "in-col" : ""}" data-detail-toggle-col="${esc(c.name)}">
                            <span class="col-dot" style="background:${c.color || "#ff66aa"};"></span>
                            <span>${esc(c.name)}</span>
                            ${inCol ? `<span style="color:var(--pink);">✓</span>` : ""}
                          </button>`;
                      })
                      .join("")
                  : `<span style="font-size:12px;color:var(--text-muted);">暂无收藏夹，点击右上角 + 新建</span>`
              }
            </div>
            <div style="font-size:11.5px;color:var(--text-muted);">点击收藏夹胶囊即可快速加入或移出</div>
          </div>

          <div class="detail-panel">
            <div class="detail-panel-title"><span>谱面信息</span></div>
            <div class="meta-grid tabular">
              <div class="meta-box"><div class="meta-box-label">BPM</div><div class="meta-box-val">${Number(m.bpm || 0)}</div></div>
              <div class="meta-box"><div class="meta-box-label">曲目时长</div><div class="meta-box-val">${fmtTime(m.lengthSec)}</div></div>
              <div class="meta-box"><div class="meta-box-label">占用体积</div><div class="meta-box-val">${Number(m.sizeMB || 0).toFixed(1)} MB</div></div>
              <div class="meta-box"><div class="meta-box-label">游玩次数</div><div class="meta-box-val">${Number(m.playCount || 0)} 次</div></div>
              <div class="meta-box"><div class="meta-box-label">导入日期</div><div class="meta-box-val">${esc(m.dateAdded || "-")}</div></div>
              <div class="meta-box"><div class="meta-box-label">难度数量</div><div class="meta-box-val">${diffs.length} 个</div></div>
            </div>
          </div>
        </div>
      </div>`;

    $("detail-hero-play").addEventListener("click", () => startPreviewTrack(m, false));
    $("detail-new-col").addEventListener("click", () => {
      openCreateCollectionModal(async (nc) => {
        if (nc && nc.name) {
          await setCollectionMembership([m.id], nc.name, true, `已创建「${nc.name}」并加入当前谱面`);
        }
      });
    });

    $("detail-col-pills").querySelectorAll("[data-detail-toggle-col]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const colName = btn.dataset.detailToggleCol;
        const inCol = m.collections.includes(colName);
        setCollectionMembership([m.id], colName, !inCol);
      });
    });

    if (prevTop > 0) scrollEl.scrollTop = prevTop;
  }

  $("detail-back").addEventListener("click", closeDetailView);
  $("detail-delete").addEventListener("click", async () => {
    if (!state.detailMapId) return;
    const delId = state.detailMapId;
    const ok = await softDeleteMaps([delId]);
    if (ok) closeDetailView();
  });

  // ==================== SHARED LIBRARY ACTIONS (OPTIMISTIC + UNDO) ====================
  async function softDeleteMaps(ids, reason = "用户手动软删除") {
    const strIds = ids.map(String).filter((id) => state.libraryById.has(id));
    if (!strIds.length) return false;

    const idSet = new Set(strIds);
    let cnt = 0;
    let freedMB = 0;
    let videoFreedMB = 0;

    state.library = state.library.filter((m) => {
      if (idSet.has(m.id)) {
        cnt++;
        freedMB += m.sizeMB || 0;
        if (m.hasVideo) videoFreedMB += m.sizeMB * 0.7;
        state.selectedIds.delete(m.id);
        state.trash.unshift({
          id: m.id,
          artist: m.artist,
          title: m.title,
          creator: m.creator,
          reason,
          modes: m.modes,
          diffsCount: (m.diffs && m.diffs.length) || 1,
          sizeMB: m.sizeMB,
        });
        return false;
      }
      return true;
    });

    if (!cnt) return false;

    rebuildLibraryIndex();
    if (freedMB > 0 && state.storageBreakdown && Array.isArray(state.storageBreakdown.segments)) {
      const segs = state.storageBreakdown.segments;
      const totalDeltaGB = freedMB / 1024;
      const vidDeltaGB = videoFreedMB / 1024;
      const audDeltaGB = Math.max(0, totalDeltaGB - vidDeltaGB);
      if (segs[0]) segs[0].gb = Math.max(0, Number((segs[0].gb - audDeltaGB).toFixed(2)));
      if (segs[1]) segs[1].gb = Math.max(0, Number((segs[1].gb - vidDeltaGB).toFixed(2)));
      if (segs[4]) segs[4].gb = Number((segs[4].gb + totalDeltaGB).toFixed(2));
    }

    if (state.detailMapId && idSet.has(state.detailMapId)) {
      closeDetailView();
    }

    updateGlobalBadges();
    if (state.activeView === "library") {
      // Remove nodes in-place when other items stay, avoiding full gallery rebuild
      const removedDom = [];
      strIds.forEach((id) => {
        const el = $("library-container").querySelector(`[data-open-id="${CSS.escape(id)}"]`);
        if (el) removedDom.push(el);
      });
      state.lastRenderedList = state.lastRenderedList.filter((m) => !idSet.has(m.id));
      state.lastVisibleIds = state.lastRenderedList.map((m) => m.id);
      if (removedDom.length === strIds.length && state.lastRenderedList.length > 0 && state.lastBaseTotal > cnt) {
        removedDom.forEach((el) => el.remove());
        libRenderCursor = Math.max(0, libRenderCursor - removedDom.length);
        state.lastBaseTotal = Math.max(0, state.lastBaseTotal - cnt);
        state.lastLibraryRenderKey = libraryRenderKey();
        renderTopbarHeader(state.lastBaseTotal, state.lastRenderedList.length);
        syncSelectionDOM();
        if (libRenderCursor === 0) appendNextLibraryChunk(libRenderSeq);
      } else {
        state.lastLibraryRenderKey = "";
        renderLibrary();
      }
    } else {
      renderCurrentView();
    }
    updatePlayerUI();

    toast(`已移入回收站 ${cnt} 套谱面`, "warn", {
      label: "撤销",
      onClick: () => restoreTrashIds(strIds),
    });

    if (IS_API_MODE) {
      try {
        await api("/api/library/soft-delete", { method: "POST", body: { ids: strIds, reason } });
      } catch (err) {
        toast(`软删除同步失败，正在恢复：${err.message}`, "warn");
        await loadBootstrap(true);
        return false;
      }
    }
    return true;
  }

  function openAddToCollectionModal(ids) {
    const strIds = ids.map(String);
    if (!state.collections.length) {
      toast("暂无收藏夹，请先在左侧点 + 新建", "warn");
      return;
    }
    openModal(
      "加入收藏夹",
      `<div style="font-size:12.5px;color:var(--text-secondary);">将选中的 <strong>${strIds.length}</strong> 套谱面添加到：</div>
       <div class="form-row"><select class="select" id="modal-target-col">${state.collections.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join("")}</select></div>`,
      [
        { label: "取消", cls: "btn-ghost", onClick: closeModal },
        {
          label: "确认加入",
          cls: "btn-primary",
          onClick: async () => {
            const colName = $("modal-target-col").value;
            closeModal();
            await setCollectionMembership(strIds, colName, true, `已将 ${strIds.length} 套谱面加入「${colName}」`);
          },
        },
      ]
    );
  }

  // ==================== LIBRARY FILTER & CONTAINER EVENTS ====================
  $("lib-filter-toggle").addEventListener("click", (e) => {
    e.stopPropagation();
    closeColMoreMenu();
    closeQuickColPopover();
    closeContextMenu();
    state.libFilterOpen = !state.libFilterOpen;
    $("lib-filter-popover").classList.toggle("open", state.libFilterOpen);
    if (state.libFilterOpen) alignFilterPopover($("lib-filter-popover"));
  });

  $("lib-filter-apply").addEventListener("click", closeLibFilterPopover);

  $("lib-active-filters").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-clear-filter]");
    if (!btn) return;
    e.stopPropagation();
    const k = btn.dataset.clearFilter;
    if (k === "all") return resetLibraryFilters();
    if (k === "preset") state.preset = "all";
    else if (k === "mode") state.filterMode = "all";
    else if (k === "sr") {
      $("lib-sr-min").value = "0";
      $("lib-sr-max").value = "10";
    } else if (k === "ln") {
      $("lib-ln-max").value = "100";
      $("lib-ln-max-label").textContent = "不限";
    }
    renderLibrary();
  });

  $("library-presets").addEventListener("click", (e) => {
    const b = e.target.closest("[data-preset]");
    if (!b) return;
    state.preset = b.dataset.preset;
    renderLibrary();
  });

  $("lib-mode-pills").addEventListener("click", (e) => {
    const b = e.target.closest("[data-mode]");
    if (!b) return;
    state.filterMode = b.dataset.mode;
    renderLibrary();
  });

  $("lib-sr-pills").addEventListener("click", (e) => {
    const b = e.target.closest("[data-sr]");
    if (!b) return;
    const [mn, mx] = b.dataset.sr.split("-");
    $("lib-sr-min").value = mn;
    $("lib-sr-max").value = mx;
    renderLibrary();
  });

  $("lib-ln-pills").addEventListener("click", (e) => {
    const b = e.target.closest("[data-ln]");
    if (!b) return;
    $("lib-ln-max").value = b.dataset.ln;
    $("lib-ln-max-label").textContent = fmtLnLimit(b.dataset.ln);
    renderLibrary();
  });

  let libComposing = false;
  const debouncedRenderLib = debounce(renderLibrary, 160);
  $("lib-search").addEventListener("compositionstart", () => {
    libComposing = true;
  });
  $("lib-search").addEventListener("compositionend", () => {
    libComposing = false;
    debouncedRenderLib();
  });
  $("lib-search").addEventListener("input", () => {
    if (!libComposing) debouncedRenderLib();
  });
  ["lib-sr-min", "lib-sr-max"].forEach((id) => {
    $(id).addEventListener("input", debouncedRenderLib);
  });
  $("lib-sort").addEventListener("change", renderLibrary);

  let lnThrottleTimer = null;
  $("lib-ln-max").addEventListener("input", () => {
    $("lib-ln-max-label").textContent = fmtLnLimit($("lib-ln-max").value);
    syncSliderStyle($("lib-ln-max"));
    if (!lnThrottleTimer) {
      lnThrottleTimer = setTimeout(() => {
        lnThrottleTimer = null;
        renderLibrary();
      }, 120);
    }
  });
  $("lib-ln-max").addEventListener("change", () => {
    if (lnThrottleTimer) {
      clearTimeout(lnThrottleTimer);
      lnThrottleTimer = null;
    }
    renderLibrary();
  });

  $("lib-reset").addEventListener("click", resetLibraryFilters);

  document.querySelectorAll("[data-layout]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.layout = btn.dataset.layout;
      document.querySelectorAll("[data-layout]").forEach((b) => b.classList.toggle("active", b === btn));
      renderLibrary();
    });
  });

  $("lib-select-all").addEventListener("click", () => {
    const list = state.lastRenderedList.length ? state.lastRenderedList : getFilteredLibrary().list;
    const all = list.length > 0 && list.every((m) => state.selectedIds.has(m.id));
    if (all) list.forEach((m) => state.selectedIds.delete(m.id));
    else list.forEach((m) => state.selectedIds.add(m.id));
    syncSelectionDOM();
  });

  $("library-container").addEventListener("change", (e) => {
    const chk = e.target.closest("[data-check-id]");
    if (!chk) return;
    e.stopPropagation();
    const id = chk.dataset.checkId;
    if (chk.checked) {
      state.selectedIds.add(id);
      state.lastSelectedAnchorId = id;
    } else {
      state.selectedIds.delete(id);
    }
    syncSelectionDOM();
  });

  $("library-container").addEventListener("click", (e) => {
    const quickColBtn = e.target.closest("[data-quick-col]");
    if (quickColBtn) {
      e.stopPropagation();
      const id = quickColBtn.dataset.quickCol;
      const targets = state.selectedIds.has(id) && state.selectedIds.size > 1 ? [...state.selectedIds] : [id];
      openQuickColPopover(targets, quickColBtn, false);
      return;
    }

    const quickRemoveBtn = e.target.closest("[data-quick-remove-col]");
    if (quickRemoveBtn) {
      e.stopPropagation();
      const active = getActiveRealCollection();
      if (active) setCollectionMembership([quickRemoveBtn.dataset.quickRemoveCol], active.name, false);
      return;
    }

    const quickDelBtn = e.target.closest("[data-quick-del]");
    if (quickDelBtn) {
      e.stopPropagation();
      softDeleteMaps([quickDelBtn.dataset.quickDel], "快捷软删除");
      return;
    }

    if (e.target.closest("[data-check-id]") || e.target.closest("[data-no-open]")) return;

    const playBtn = e.target.closest("[data-play-id]");
    if (playBtn) {
      e.stopPropagation();
      closeAllFloatingMenus();
      const m = state.libraryById.get(playBtn.dataset.playId);
      if (m) startPreviewTrack(m, false);
      return;
    }

    const card = e.target.closest("[data-open-id]");
    if (!card) return;
    const id = card.dataset.openId;

    // Desktop-style Shift/Ctrl multi-select without opening detail view
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (state.selectedIds.has(id)) state.selectedIds.delete(id);
      else {
        state.selectedIds.add(id);
        state.lastSelectedAnchorId = id;
      }
      syncSelectionDOM();
      return;
    }
    if (e.shiftKey && state.lastVisibleIds.length) {
      e.preventDefault();
      const aIdx = state.lastSelectedAnchorId ? state.lastVisibleIds.indexOf(state.lastSelectedAnchorId) : 0;
      const bIdx = state.lastVisibleIds.indexOf(id);
      if (bIdx >= 0) {
        const start = Math.min(Math.max(0, aIdx), bIdx);
        const end = Math.max(Math.max(0, aIdx), bIdx);
        for (let i = start; i <= end; i++) state.selectedIds.add(state.lastVisibleIds[i]);
        syncSelectionDOM();
      }
      return;
    }

    openDetailView(id);
  });

  $("library-container").addEventListener("contextmenu", (e) => {
    const card = e.target.closest("[data-open-id]");
    if (!card) return;
    e.preventDefault();
    closeLibFilterPopover();
    closeDiscFilterPopover();
    closeColMoreMenu();
    closeQuickColPopover();

    const sid = String(card.dataset.openId);
    const targets = state.selectedIds.has(sid) && state.selectedIds.size > 0 ? [...state.selectedIds] : [sid];
    state.ctxTargetIds = targets;
    state.ctxColId = null;
    renderContextMenu(targets);
    positionFloatingBox($("context-menu"), e.clientX, e.clientY, false);
  });

  // Batch Action Bar
  $("batch-clear").addEventListener("click", () => {
    state.selectedIds.clear();
    syncSelectionDOM();
  });
  $("batch-add-col").addEventListener("click", () => openAddToCollectionModal([...state.selectedIds]));
  $("batch-remove-col").addEventListener("click", async () => {
    const active = getActiveRealCollection();
    if (!active || !state.selectedIds.size) return;
    const ids = [...state.selectedIds];
    state.selectedIds.clear();
    syncSelectionDOM();
    await setCollectionMembership(ids, active.name, false, `已从「${active.name}」批量移出 ${ids.length} 套谱面`);
  });
  $("batch-delete").addEventListener("click", () => softDeleteMaps([...state.selectedIds], "批量软删除"));

  // ==================== DISCOVER VIEW ====================
  async function fetchDiscoverSearch() {
    if (!IS_API_MODE) {
      renderDiscover();
      return;
    }
    state.discoverLoading = true;
    state.discoverSearched = true;
    renderDiscover();

    const params = new URLSearchParams({
      q: $("disc-search").value.trim(),
      mode: state.settings.defaultMode || "mania-4k",
      sr_min: $("disc-sr-min").value || "0",
      sr_max: $("disc-sr-max").value || "10",
      max_ln: $("disc-ln-max").value || "100",
      hide_installed: $("disc-hide-installed").checked ? "true" : "false",
    });

    try {
      const data = await api(`/api/discover/search?${params.toString()}`);
      state.discoverPool = data.items || [];
    } catch (err) {
      toast(err.message, "warn");
    } finally {
      state.discoverLoading = false;
      renderDiscover();
    }
  }

  function getFilteredDiscover() {
    const q = $("disc-search").value.trim().toLowerCase();
    const srMinRaw = parseFloat($("disc-sr-min").value);
    const srMaxRaw = parseFloat($("disc-sr-max").value);
    const srMin = Number.isNaN(srMinRaw) ? 0 : srMinRaw;
    const srMax = Number.isNaN(srMaxRaw) ? 10 : srMaxRaw;
    const lnMax = parseFloat($("disc-ln-max").value);
    const hideInstalled = $("disc-hide-installed").checked;
    const installedIds = new Set(state.library.map((m) => Number(m.onlineId || m.id)).filter((n) => n > 0));

    return state.discoverPool.filter((d) => {
      if (!IS_API_MODE && q && !`${d.id} ${d.artist} ${d.title} ${d.creator}`.toLowerCase().includes(q)) return false;
      if (Number(d.sr || 0) < srMin || Number(d.sr || 0) > srMax) return false;
      if (!Number.isNaN(lnMax) && Number(d.lnPct || 0) > lnMax) return false;
      if (hideInstalled && installedIds.has(Number(d.id))) return false;
      return true;
    });
  }

  function renderDiscover() {
    syncSliderStyle($("disc-ln-max"));
    const srMinRaw = parseFloat($("disc-sr-min").value);
    const srMaxRaw = parseFloat($("disc-sr-max").value);
    const lnMaxRaw = parseFloat($("disc-ln-max").value);
    const srMin = Number.isNaN(srMinRaw) ? 0 : srMinRaw;
    const srMax = Number.isNaN(srMaxRaw) ? 10 : srMaxRaw;
    const lnMax = Number.isNaN(lnMaxRaw) ? 100 : lnMaxRaw;
    $("disc-ln-max-label").textContent = fmtLnLimit(lnMax);
    const srKey = `${srMin}-${srMax}`;
    document.querySelectorAll("#disc-sr-pills [data-disc-sr]").forEach((b) => {
      b.classList.toggle("active", b.dataset.discSr === srKey);
    });

    const hideTxt = $("disc-hide-installed").checked ? "隐藏已安装" : "含已安装";
    const lnText = lnMax < 100 ? ` · LN ≤ ${lnMax}%` : "";
    $("disc-active-summary").textContent = `当前条件：${state.settings.defaultMode || "mania-4k"} · ${srMin}~${srMax}★${lnText} · ${hideTxt}`;

    if (state.discoverLoading) {
      if (state.activeView === "discover") {
        renderTopbarHeader(0, 0);
        $("topbar-meta").textContent = "搜索在线镜像中...";
      }
      $("discover-container").innerHTML = `<div class="empty-state">正在检索在线谱面...</div>`;
      renderQueue();
      return;
    }

    const list = getFilteredDiscover();
    if (state.activeView === "discover") {
      renderTopbarHeader(list.length, list.length);
      $("topbar-meta").textContent = `${list.length} 套候选`;
    }

    const installedIds = new Set(state.library.map((m) => Number(m.onlineId || m.id)).filter((n) => n > 0));
    const playingOnlineId = state.player.track && state.player.track._online ? Number(state.player.track.id) : null;

    $("discover-container").innerHTML = list.length
      ? `<div class="gallery-grid">${list
          .map((d) => {
            const installed = installedIds.has(Number(d.id));
            const queued = state.queue.some((q) => Number(q.id) === Number(d.id) && !q.done);
            const isPlaying = playingOnlineId === Number(d.id);
            const acc = Array.isArray(d.accent) && d.accent.length >= 2 ? d.accent : ["#ff66aa", "#8b5cf6"];
            const cov = d.coverUrl || `https://assets.ppy.sh/beatmaps/${d.id}/covers/card.jpg`;
            const extraMeta = d.bpm ? `${Number(d.bpm)} BPM` : esc(d.status || "Ranked");
            const durMeta = d.lengthSec ? `<span>·</span><span>${fmtTime(d.lengthSec)}</span>` : "";
            return `
              <div class="album-card ${isPlaying ? "is-playing" : ""}" data-disc-id="${d.id}">
                <div class="album-cover" style="background:linear-gradient(135deg, ${acc[0]}, ${acc[1]});">
                  <img class="cover-img" draggable="false" loading="lazy" decoding="async" src="${esc(cov)}" alt="" onerror="this.remove()" />
                  <button class="album-play-btn" data-disc-play="${d.id}" title="试听在线预览">
                    <svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" style="margin-left:2px;"><polygon points="6 4 20 12 6 20 6 4"/></svg>
                  </button>
                </div>
                <div class="album-info">
                  <div class="album-title" title="${esc(d.artist)} - ${esc(d.title)}">${esc(d.title)}</div>
                  <div class="album-artist">${esc(d.artist)}</div>
                  <div class="album-meta tabular">
                    <span class="star-dot" style="background:${starColor(d.sr)};"></span>
                    <span>${Number(d.sr || 0).toFixed(2)}★</span><span>·</span><span>${extraMeta}</span>${durMeta}
                  </div>
                  <div style="margin-top:6px;">
                    ${
                      installed
                        ? `<span class="tag tag-rice">本机已装</span>`
                        : `<button class="btn btn-sm btn-primary" style="width:100%;" data-disc-install="${d.id}" ${queued ? "disabled" : ""}>${queued ? "队列中" : "下载并导入"}</button>`
                    }
                  </div>
                </div>
              </div>`;
          })
          .join("")}</div>`
      : `<div class="empty-state">没有匹配的在线候选谱面，可打开「条件」调整筛选后点击「搜索」。</div>`;
    renderQueue();
  }

  function renderQueue() {
    const html = state.queue
      .map(
        (q) => `
          <div class="queue-item">
            <div style="flex:1;min-width:0;">
              <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(q.artist)} - ${esc(q.title)}</div>
              <div style="font-size:11.5px;color:var(--text-muted);">${esc(q.stageText)}</div>
            </div>
            <div class="progress-track"><div class="progress-fill" style="width:${Number(q.progress || 0)}%;"></div></div>
            <span class="tabular" style="font-size:12px;min-width:40px;text-align:right;">${Number(q.progress || 0)}%</span>
          </div>`
      )
      .join("");
    [
      ["disc-queue-card", "disc-queue-list"],
      ["sync-queue-card", "sync-queue-list"],
    ].forEach(([cardId, listId]) => {
      const card = $(cardId);
      const list = $(listId);
      if (!card || !list) return;
      if (!state.queue.length) {
        card.style.display = "none";
      } else {
        card.style.display = "block";
        list.innerHTML = html;
      }
    });
  }

  function ensureQueuePolling() {
    if (!IS_API_MODE) return;
    const hasActive = state.queue.some((q) => !q.done);
    if (hasActive && !state.queueTimer) {
      state.queueTimer = setInterval(async () => {
        try {
          const prevActive = state.queue.some((q) => !q.done);
          const data = await api("/api/discover/queue");
          state.queue = data.queue || [];
          renderQueue();
          const nowActive = state.queue.some((q) => !q.done);
          if (prevActive && !nowActive) {
            clearInterval(state.queueTimer);
            state.queueTimer = null;
            renderDiscover();
            setTimeout(async () => {
              await loadBootstrap(true);
              if (state.activeView === "sync" && state.syncChecked) checkSyncStatus(true);
            }, 1500);
          }
        } catch {
          // ignore transient polling error
        }
      }, 1200);
    } else if (!hasActive && state.queueTimer) {
      clearInterval(state.queueTimer);
      state.queueTimer = null;
    }
  }

  async function enqueueInstall(d) {
    if (IS_API_MODE) {
      try {
        const res = await api("/api/discover/install", {
          method: "POST",
          body: {
            id: Number(d.id),
            artist: d.artist || "Unknown",
            title: d.title || "Unknown",
            creator: d.creator || "Unknown",
            sr: Number(d.sr || 0),
            lnPct: Number(d.lnPct || 0),
          },
        });
        state.queue = res.queue || state.queue;
        renderDiscover();
        ensureQueuePolling();
      } catch (err) {
        toast(`加入下载队列失败：${err.message}`, "warn");
      }
      return;
    }

    if (state.queue.some((q) => q.id === d.id)) return;
    const item = {
      id: d.id,
      artist: d.artist,
      title: d.title,
      progress: 15,
      done: false,
      stageText: `正从 Sayobot 下载 (${d.sizeMB || 8.0} MB)...`,
    };
    state.queue.unshift(item);
    renderDiscover();
    setTimeout(() => {
      item.progress = 70;
      item.stageText = "校验 .osz 与 .osu 谱面完整性...";
      renderQueue();
    }, 500);
    setTimeout(() => {
      item.progress = 100;
      item.done = true;
      item.stageText = "已交付 osu!(lazer) 导入！";
      if (!state.library.some((m) => Number(m.onlineId) === d.id)) {
        state.library.unshift({
          id: String(d.id),
          onlineId: d.id,
          artist: d.artist,
          title: d.title,
          creator: d.creator,
          modes: ["mania-4k"],
          keyCount: 4,
          starMin: d.sr,
          starMax: d.sr,
          lnPct: d.lnPct,
          bpm: d.bpm || 170,
          lengthSec: d.lengthSec || 120,
          playCount: 0,
          lastPlayedDays: null,
          dateAdded: "2026-12-02",
          addedDaysAgo: 0,
          sizeMB: d.sizeMB || 8.0,
          hasVideo: false,
          status: d.status || "Ranked",
          collections: [],
          accent: d.accent || ["#ff66aa", "#8b5cf6"],
          diffs: [{ name: d.bestDiff || "[4K] Normal", mode: "mania-4k", sr: d.sr, lnPct: d.lnPct }],
        });
        rebuildLibraryIndex();
      }
      updateGlobalBadges();
      renderDiscover();
      toast(`已安装「${d.title}」（已放入「未分类」）`, "success");
    }, 1200);
  }

  $("disc-filter-toggle").addEventListener("click", (e) => {
    e.stopPropagation();
    closeColMoreMenu();
    closeQuickColPopover();
    closeContextMenu();
    state.discFilterOpen = !state.discFilterOpen;
    $("disc-filter-popover").classList.toggle("open", state.discFilterOpen);
    if (state.discFilterOpen) alignFilterPopover($("disc-filter-popover"));
  });

  $("disc-filter-apply").addEventListener("click", () => {
    closeDiscFilterPopover();
    if (IS_API_MODE) fetchDiscoverSearch();
  });

  $("disc-sr-pills").addEventListener("click", (e) => {
    const b = e.target.closest("[data-disc-sr]");
    if (!b) return;
    const [mn, mx] = b.dataset.discSr.split("-");
    $("disc-sr-min").value = mn;
    $("disc-sr-max").value = mx;
    renderDiscover();
  });

  let discLnTimer = null;
  $("disc-ln-max").addEventListener("input", () => {
    $("disc-ln-max-label").textContent = fmtLnLimit($("disc-ln-max").value);
    syncSliderStyle($("disc-ln-max"));
    if (!discLnTimer) {
      discLnTimer = setTimeout(() => {
        discLnTimer = null;
        renderDiscover();
      }, 120);
    }
  });
  $("disc-ln-max").addEventListener("change", () => {
    if (discLnTimer) {
      clearTimeout(discLnTimer);
      discLnTimer = null;
    }
    renderDiscover();
  });

  ["disc-sr-min", "disc-sr-max", "disc-hide-installed"].forEach((id) => {
    $(id).addEventListener("change", renderDiscover);
  });

  $("disc-search").addEventListener(
    "input",
    debounce(() => {
      if (!IS_API_MODE) renderDiscover();
    }, 160)
  );
  $("disc-search").addEventListener("keydown", (e) => {
    if (e.key === "Enter") fetchDiscoverSearch();
  });
  $("disc-btn-search").addEventListener("click", fetchDiscoverSearch);

  $("disc-clear-done").addEventListener("click", async () => {
    if (IS_API_MODE) {
      try {
        const res = await api("/api/discover/queue/clear-done", { method: "POST" });
        state.queue = res.queue || [];
        renderQueue();
      } catch (err) {
        toast(`清理队列失败：${err.message}`, "warn");
      }
      return;
    }
    state.queue = state.queue.filter((q) => !q.done);
    renderQueue();
  });

  $("disc-batch-install").addEventListener("click", () => {
    const installedIds = new Set(state.library.map((m) => Number(m.onlineId || m.id)).filter((n) => n > 0));
    const list = getFilteredDiscover()
      .filter((d) => !installedIds.has(Number(d.id)) && !state.queue.some((q) => Number(q.id) === Number(d.id) && !q.done))
      .slice(0, 3);
    if (!list.length) {
      toast("当前没有可加入队列的候选谱面", "warn");
      return;
    }
    list.forEach((d) => enqueueInstall(d));
  });

  $("discover-container").addEventListener("click", (e) => {
    const inst = e.target.closest("[data-disc-install]");
    if (inst) {
      e.stopPropagation();
      const d = state.discoverPool.find((x) => Number(x.id) === Number(inst.dataset.discInstall));
      if (d) enqueueInstall(d);
      return;
    }
    const play = e.target.closest("[data-disc-play]");
    if (play) {
      e.stopPropagation();
      const d = state.discoverPool.find((x) => Number(x.id) === Number(play.dataset.discPlay));
      if (d) {
        startPreviewTrack(
          { ...d, _online: true, previewUrl: d.previewUrl || `https://b.ppy.sh/preview/${d.id}.mp3` },
          true
        );
      }
    }
  });

  // ==================== TRASH & BACKUPS ====================
  function renderTrashAndBackups() {
    if (state.activeView === "trash") {
      renderTopbarHeader(0, 0);
      $("topbar-meta").textContent =
        state.trashSubtab === "trash" ? `${state.trash.length} 套待删除` : `${state.backups.length} 份数据库快照`;
    }
    document.querySelectorAll("#trash-subtabs .subtab").forEach((b) => {
      b.classList.toggle("active", b.dataset.subtab === state.trashSubtab);
    });
    const actBar = $("trash-actions-bar");
    const content = $("trash-tab-content");

    if (state.trashSubtab === "trash") {
      actBar.innerHTML = `<button class="btn btn-sm" id="trash-restore-all" ${state.trash.length ? "" : "disabled"}>全部恢复</button>`;
      content.innerHTML = state.trash.length
        ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>谱面</th><th>模式</th><th>难度 / 体积</th><th>原因</th><th>操作</th></tr></thead><tbody>${state.trash
            .map(
              (t) => `
              <tr>
                <td><strong>${esc(t.title)}</strong> <span style="color:var(--text-muted);">- ${esc(t.artist)}</span></td>
                <td>${modeBadge(t.modes)}</td>
                <td class="tabular">${Number(t.diffsCount || 1)} diffs · ${Number(t.sizeMB || 0).toFixed(1)} MB</td>
                <td><span class="tag">${esc(t.reason || "待删除")}</span></td>
                <td><button class="btn btn-sm" data-restore-id="${esc(t.id)}">恢复</button></td>
              </tr>`
            )
            .join("")}</tbody></table></div>`
        : `<div class="empty-state">回收站为空</div>`;
      const restoreAll = $("trash-restore-all");
      if (restoreAll) restoreAll.addEventListener("click", () => restoreTrashIds(state.trash.map((t) => t.id)));
    } else {
      actBar.innerHTML = `
        <input class="input bak-note-input" id="bak-note-input" type="text" maxlength="120" placeholder="可选：备份备注（如 整理前快照）" value="${esc(state.backupDraftNote)}" />
        <button class="btn btn-primary btn-sm" id="bak-create-now">+ 立即备份</button>`;
      const syncBase = (state.settings.syncUrl || "").trim();
      const latestBak = state.backups[0] || null;
      const latestUploading = Boolean(latestBak && state.uploadingBackups.has(latestBak.id));
      const syncBarHtml = `
        <div class="card bak-sync-bar">
          <div style="min-width:0;flex:1;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong style="font-size:13.5px;">云端数据库快照联动</strong>
              <span class="tag">${syncBase ? esc(syncBase) : "未配置同步服务器"}</span>
            </div>
            <div style="font-size:12px;color:var(--text-muted);margin-top:4px;">
              本地 <code>client.realm</code> 快照与云端轻量清单互补：上传 <code>.bak</code> 后可在网页端统一存档与跨机下载恢复。
            </div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
            <button class="btn btn-sm btn-primary" id="bak-upload-latest" ${!latestBak || latestUploading ? "disabled" : ""}>${latestUploading ? "上传中..." : "上传最新快照到云端"}</button>
            <button class="btn btn-sm" id="bak-goto-sync">前往云同步</button>
            <button class="btn btn-sm btn-ghost" id="bak-open-web">打开网页端</button>
          </div>
        </div>`;
      const tableHtml = state.backups.length
        ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>备份文件名</th><th>创建时间</th><th>大小</th><th>说明</th><th style="text-align:right;">操作</th></tr></thead><tbody>${state.backups
            .map((b) => {
              const isUp = state.uploadingBackups.has(b.id);
              return `
              <tr>
                <td style="font-family:Consolas,monospace;color:var(--sky);">${esc(b.filename)}</td>
                <td class="tabular">${esc(b.createdAt)}</td>
                <td class="tabular">${Number(b.sizeMB || 0).toFixed(2)} MB</td>
                <td>${esc(b.note)}</td>
                <td style="text-align:right;">
                  <div class="bak-row-actions">
                    <button class="btn btn-sm" data-bak-upload="${esc(b.id)}" ${isUp ? "disabled" : ""}>${isUp ? "上传中..." : "上传云端"}</button>
                    <button class="btn btn-sm" data-bak-restore="${esc(b.id)}">回滚到此备份</button>
                  </div>
                </td>
              </tr>`;
            })
            .join("")}</tbody></table></div>`
        : `<div class="empty-state">暂无备份快照</div>`;
      content.innerHTML = syncBarHtml + tableHtml;
      const noteInput = $("bak-note-input");
      if (noteInput) {
        noteInput.addEventListener("input", () => {
          state.backupDraftNote = noteInput.value;
        });
        noteInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            createBackupNow();
          }
        });
      }
      $("bak-create-now").addEventListener("click", createBackupNow);
    }
  }

  async function restoreTrashIds(ids) {
    const strIds = ids.map(String);
    if (!strIds.length) return;
    if (IS_API_MODE) {
      try {
        const res = await api("/api/trash/restore", { method: "POST", body: { ids: strIds } });
        toast(`已恢复 ${res.updated} 套谱面到曲库`, "success");
        await loadBootstrap(true);
      } catch (err) {
        toast(`恢复失败：${err.message}`, "warn");
      }
      return;
    }

    const idSet = new Set(strIds);
    let cnt = 0;
    state.trash = state.trash.filter((t) => {
      if (idSet.has(t.id)) {
        cnt++;
        state.library.unshift({
          id: t.id,
          onlineId: Number(t.id) || 0,
          artist: t.artist,
          title: t.title,
          creator: t.creator || "Unknown",
          modes: t.modes || ["mania-4k"],
          keyCount: 4,
          starMin: 3.1,
          starMax: 3.8,
          lnPct: 2.0,
          bpm: 170,
          lengthSec: 130,
          playCount: 0,
          lastPlayedDays: null,
          dateAdded: "2026-12-02",
          addedDaysAgo: 0,
          sizeMB: t.sizeMB || 8.0,
          hasVideo: false,
          status: "Ranked",
          collections: [],
          accent: ["#38bdf8", "#818cf8"],
          diffs: [{ name: "[4K] Normal", mode: (t.modes && t.modes[0]) || "mania-4k", sr: 3.5, lnPct: 2.0 }],
        });
        return false;
      }
      return true;
    });
    rebuildLibraryIndex();
    updateGlobalBadges();
    renderCurrentView();
    if (cnt) toast(`已恢复 ${cnt} 套谱面到曲库`, "success");
  }

  async function createBackupNow() {
    const noteVal = ($("bak-note-input") ? $("bak-note-input").value : state.backupDraftNote || "").trim();
    const finalNote = noteVal || "用户手动创建的快照备份";
    if (IS_API_MODE) {
      try {
        await api("/api/backups", { method: "POST", body: { note: finalNote } });
        state.backupDraftNote = "";
        toast("已创建新的 client.realm 备份快照", "success");
        await loadBootstrap(true);
      } catch (err) {
        toast(`创建备份失败：${err.message}`, "warn");
      }
      return;
    }
    state.backupDraftNote = "";
    state.backups.unshift({
      id: `bak-${Date.now()}`,
      filename: `client.realm.${Date.now()}.bak`,
      createdAt: "刚刚",
      sizeMB: 5.89,
      note: finalNote,
    });
    renderTrashAndBackups();
    toast("已创建新的 client.realm 备份快照", "success");
  }

  async function uploadBackupToCloud(backupId) {
    const b = state.backups.find((x) => x.id === backupId);
    if (!b) return;
    if (!IS_API_MODE) {
      toast("仅桌面应用/HTTP 服务模式下可上传备份到云端", "warn");
      return;
    }
    if (state.uploadingBackups.has(b.id)) return;
    state.uploadingBackups.add(b.id);
    renderTrashAndBackups();
    try {
      const res = await api("/api/sync/upload-backup", {
        method: "POST",
        body: { backupId: b.id, note: b.note || "" },
      });
      const remoteName = (res && (res.filename || (res.item && res.item.filename))) || b.filename;
      toast(`已将快照「${remoteName}」上传至云端备份库`, "success", {
        label: "打开网页端",
        onClick: () => openSyncWebPage(),
      });
    } catch (err) {
      toast(`上传备份失败：${err.message}`, "warn");
    } finally {
      state.uploadingBackups.delete(b.id);
      renderTrashAndBackups();
    }
  }

  $("trash-subtabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-subtab]");
    if (!b) return;
    state.trashSubtab = b.dataset.subtab;
    renderTrashAndBackups();
  });

  $("trash-tab-content").addEventListener("click", (e) => {
    if (e.target.closest("#bak-goto-sync")) {
      switchView("sync", null);
      return;
    }
    if (e.target.closest("#bak-open-web")) {
      openSyncWebPage(state.settings.syncUrl);
      return;
    }
    if (e.target.closest("#bak-upload-latest")) {
      if (state.backups.length) uploadBackupToCloud(state.backups[0].id);
      return;
    }
    const bakUp = e.target.closest("[data-bak-upload]");
    if (bakUp) {
      uploadBackupToCloud(bakUp.dataset.bakUpload);
      return;
    }
    const rest = e.target.closest("[data-restore-id]");
    if (rest) {
      restoreTrashIds([String(rest.dataset.restoreId)]);
      return;
    }
    const bak = e.target.closest("[data-bak-restore]");
    if (bak) {
      const b = state.backups.find((x) => x.id === bak.dataset.bakRestore);
      if (!b) return;
      openModal(
        "确认回滚数据库",
        `<p style="font-size:13px;color:var(--text-secondary);">将使用备份 <code>${esc(b.filename)}</code>（${esc(b.createdAt)}）覆盖当前 <code>client.realm</code>。<br/>回滚前会自动再备份一次当前数据库；请确认 osu!(lazer) 客户端已关闭。</p>`,
        [
          { label: "取消", cls: "btn-ghost", onClick: closeModal },
          {
            label: "确认回滚",
            cls: "btn-primary",
            onClick: async () => {
              closeModal();
              if (IS_API_MODE) {
                try {
                  await api(`/api/backups/${encodeURIComponent(b.id)}/restore`, { method: "POST" });
                  toast(`已回滚至备份「${b.filename}」`, "success");
                  await loadBootstrap(true);
                } catch (err) {
                  toast(`回滚失败：${err.message}`, "warn");
                }
                return;
              }
              toast(`已回滚至备份「${b.filename}」`, "success");
            },
          },
        ]
      );
    }
  });

  // ==================== STORAGE & SKINS ====================
  function renderStorageAndSkins() {
    document.querySelectorAll("#storage-subtabs [data-storage-tab]").forEach((b) => {
      b.classList.toggle("active", b.dataset.storageTab === state.storageSubtab);
    });
    $("storage-pane-space").style.display = state.storageSubtab === "space" ? "flex" : "none";
    $("storage-pane-skins").style.display = state.storageSubtab === "skins" ? "flex" : "none";

    const bd = state.storageBreakdown || { totalGB: 0, segments: [] };
    const totalGB = Number(bd.totalGB || 0);
    if (state.activeView === "storage") {
      renderTopbarHeader(0, 0);
      $("topbar-meta").textContent =
        state.storageSubtab === "space" ? `总占用 ${totalGB.toFixed(2)} GB` : `${state.skins.length} 款皮肤`;
    }

    if (state.storageSubtab === "space") {
      $("storage-total-label").textContent = `${totalGB.toFixed(2)} GB`;
      const tot = totalGB || 1;
      $("storage-bar-lg").innerHTML = (bd.segments || [])
        .map((s) => `<div style="width:${(s.gb / tot) * 100}%;background:${s.color};"></div>`)
        .join("");
      $("storage-legend").innerHTML = (bd.segments || [])
        .map(
          (s) =>
            `<div class="legend-item"><span class="col-dot" style="background:${s.color};"></span><span>${esc(s.label)}</span><strong class="tabular">${Number(s.gb || 0).toFixed(2)} GB</strong></div>`
        )
        .join("");

      const heavy = [...state.library].sort((a, b) => Number(b.sizeMB || 0) - Number(a.sizeMB || 0)).slice(0, 10);
      $("storage-heavy-list").innerHTML = heavy.length
        ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>谱面</th><th>模式</th><th>视频</th><th>体积</th><th style="text-align:right;">操作</th></tr></thead><tbody>${heavy
            .map(
              (m) => `
              <tr>
                <td><strong>${esc(m.title)}</strong> <span style="color:var(--text-muted);">- ${esc(m.artist)}</span></td>
                <td>${modeBadge(m.modes)}</td>
                <td>${m.hasVideo ? `<span class="tag">有</span>` : `<span style="color:var(--text-muted);">无</span>`}</td>
                <td class="tabular"><strong>${Number(m.sizeMB || 0).toFixed(1)} MB</strong></td>
                <td style="text-align:right;"><button class="btn btn-sm btn-danger" data-heavy-del="${esc(m.id)}">软删除</button></td>
              </tr>`
            )
            .join("")}</tbody></table></div>`
        : `<div class="empty-state">暂无谱面体积统计</div>`;
      return;
    }

    $("skins-grid").innerHTML = state.skins.length
      ? state.skins
          .map((sk) => {
            const acc = Array.isArray(sk.accent) && sk.accent.length >= 2 ? sk.accent : ["#ff66aa", "#8b5cf6"];
            return `
              <div class="album-card">
                <div class="album-cover" style="background:linear-gradient(135deg, ${acc[0]}, ${acc[1]});">
                  <span style="font-size:13px;font-weight:700;letter-spacing:1.5px;color:rgba(255,255,255,0.72);">SKIN</span>
                </div>
                <div class="album-info">
                  <div class="album-title" title="${esc(sk.name)}">${esc(sk.name)}</div>
                  <div class="album-artist">${esc(sk.creator)}</div>
                  <div class="album-meta tabular">
                    <span>${Number(sk.filesCount || 0)} 文件</span><span>·</span><span>${Number(sk.sizeMB || 0).toFixed(1)} MB</span>
                    ${sk.deleted ? `<span>·</span><span class="ln-high">待删除</span>` : ""}
                  </div>
                  <div class="skin-card-actions">
                    ${
                      sk.protectedSkin
                        ? `<span style="font-size:11.5px;color:var(--text-muted);">系统默认皮肤</span>`
                        : `<button class="btn btn-sm" style="flex:1;" data-skin-export="${esc(sk.id)}">导出 .osk</button>
                           <button class="btn btn-sm" style="flex:1;" data-skin-upload="${esc(sk.id)}" ${state.uploadingSkins.has(sk.id) ? "disabled" : ""}>${state.uploadingSkins.has(sk.id) ? "上传中..." : "传至云端"}</button>
                           <button class="btn btn-sm btn-ghost" data-skin-toggle="${esc(sk.id)}" style="color:${sk.deleted ? "var(--green)" : "var(--red)"};">${sk.deleted ? "恢复" : "删除"}</button>`
                    }
                  </div>
                </div>
              </div>`;
          })
          .join("")
      : `<div class="empty-state">未检测到皮肤</div>`;
  }

  $("storage-subtabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-storage-tab]");
    if (!b) return;
    state.storageSubtab = b.dataset.storageTab;
    renderStorageAndSkins();
  });

  $("storage-heavy-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-heavy-del]");
    if (btn) softDeleteMaps([btn.dataset.heavyDel], "释放大体积空间");
  });

  $("skins-grid").addEventListener("click", async (e) => {
    const exp = e.target.closest("[data-skin-export]");
    if (exp) {
      const sk = state.skins.find((s) => s.id === exp.dataset.skinExport);
      if (!sk) return;
      if (IS_API_MODE) {
        try {
          const res = await api(`/api/skins/${encodeURIComponent(sk.id)}/export`, { method: "POST" });
          toast(`已打包导出「${sk.name}」（${res.filesPacked} 文件）到 ${res.oskPath}`, "success");
        } catch (err) {
          toast(`导出皮肤失败：${err.message}`, "warn");
        }
        return;
      }
      toast(`已导出「${sk.name}.osk」到 ${state.settings.exportDir}`, "success");
      return;
    }

    const up = e.target.closest("[data-skin-upload]");
    if (up) {
      const sk = state.skins.find((s) => s.id === up.dataset.skinUpload);
      if (!sk) return;
      if (!IS_API_MODE) {
        toast("仅桌面应用/HTTP 服务模式下可上传皮肤到云端", "warn");
        return;
      }
      if (state.uploadingSkins.has(sk.id)) return;
      state.uploadingSkins.add(sk.id);
      renderStorageAndSkins();
      try {
        const res = await api("/api/sync/upload-skin", {
          method: "POST",
          body: { skinId: sk.id },
        });
        const savedName = (res && (res.filename || (res.item && res.item.filename))) || `${sk.name}.osk`;
        toast(`已上传皮肤「${sk.name}」（${savedName}）到云端`, "success", {
          label: "打开网页端",
          onClick: () => openSyncWebPage(),
        });
      } catch (err) {
        toast(`上传皮肤失败：${err.message}`, "warn");
      } finally {
        state.uploadingSkins.delete(sk.id);
        renderStorageAndSkins();
      }
      return;
    }

    const tog = e.target.closest("[data-skin-toggle]");
    if (tog) {
      const sk = state.skins.find((s) => s.id === tog.dataset.skinToggle);
      if (!sk) return;
      const targetDeleted = !sk.deleted;
      sk.deleted = targetDeleted;
      renderStorageAndSkins();
      if (IS_API_MODE) {
        try {
          await api(`/api/skins/${encodeURIComponent(sk.id)}/toggle-delete`, {
            method: "POST",
            body: { deleted: targetDeleted },
          });
          toast(targetDeleted ? `已标记删除皮肤「${sk.name}」` : `已恢复皮肤「${sk.name}」`, targetDeleted ? "warn" : "success");
        } catch (err) {
          toast(`操作失败：${err.message}`, "warn");
          await loadBootstrap(true);
        }
      }
    }
  });

  // ==================== CLOUD SYNC ====================
  function renderSyncView() {
    if (state.activeView === "sync") {
      renderTopbarHeader(0, 0);
      const d = state.syncDiff;
      $("topbar-meta").textContent = d ? `云端 v${d.remoteVersion || 0} · 缺失 ${d.missingLocally ? d.missingLocally.length : 0} 套` : "跨设备元数据同步";
    }

    const statusEl = $("sync-conn-status");
    const statsEl = $("sync-summary-stats");
    const missCountEl = $("sync-missing-count");
    const dlAllBtn = $("sync-btn-dl-all");
    const missBox = $("sync-missing-box");
    const histBox = $("sync-history-box");

    ["sync-btn-check", "sync-btn-push-merge", "sync-btn-push-overwrite", "sync-btn-apply-cols"].forEach((id) => {
      const btn = $(id);
      if (btn) btn.disabled = Boolean(state.syncBusy);
    });

    if (!IS_API_MODE) {
      statusEl.textContent = "仅桌面应用/HTTP 服务模式下可用云同步。";
      statsEl.innerHTML = "";
      missBox.innerHTML = `<div class="empty-state" style="padding:24px;">离线演示模式下不连接服务器</div>`;
      histBox.innerHTML = `<div class="empty-state" style="padding:24px;">离线模式无历史快照</div>`;
      renderQueue();
      return;
    }

    if (state.syncBusy) {
      statusEl.textContent = "正在与同步服务器通信并比对本地数据库...";
    } else if (state.syncError) {
      const noUserTip = !state.settings.syncUser
        ? `（若服务端已开启认证，可前往 <strong style="color:var(--pink);cursor:pointer;" id="sync-goto-settings">偏好设置</strong> 填写账号，或点击「打开云端网页端」使用浏览器 <code>navi_session</code>）`
        : "";
      statusEl.innerHTML = `<span style="color:#ff8593;">同步异常：${esc(state.syncError)}</span>${noUserTip}`;
    } else if (state.syncDiff) {
      const d = state.syncDiff;
      statusEl.textContent = d.remoteVersion > 0
        ? `已连接 ${state.settings.syncUrl} · 云端版本 v${d.remoteVersion} · 最后由「${d.remoteUpdatedBy || "未知设备"}」更新于 ${d.remoteUpdatedAt || "-"}`
        : `已连接 ${state.settings.syncUrl} · 云端暂无数据，点击「上传并合并」创建首个云端清单。`;
    } else if (!state.settings.syncUser) {
      statusEl.innerHTML = `目标服务器：${esc(state.settings.syncUrl || "未配置")} · 未填写账号时仍可直接点击「检查差异」，也可前往 <strong style="color:var(--pink);cursor:pointer;" id="sync-goto-settings">偏好设置</strong> 填写统一登录账号或点击「打开云端网页端」复用浏览器登录态。`;
    } else {
      statusEl.textContent = `目标服务器：${state.settings.syncUrl || "未配置"}（点击「检查差异」开始同步）`;
    }
    const goBtn = $("sync-goto-settings");
    if (goBtn) goBtn.addEventListener("click", () => switchView("settings", null));

    const d = state.syncDiff;
    const localColCount = state.collections.length;
    const localOnlineCount = state.library.filter((m) => Number(m.onlineId || 0) > 0).length;
    if (d) {
      const missLen = (d.missingLocally || []).length;
      statsEl.innerHTML = `
        <div class="sync-stat-chip"><span class="sync-stat-label">本机可同步谱面</span><span class="sync-stat-val tabular">${d.localSetsCount} 套</span></div>
        <div class="sync-stat-chip"><span class="sync-stat-label">云端清单谱面</span><span class="sync-stat-val tabular" style="color:var(--sky);">${d.remoteSetsCount} 套</span></div>
        <div class="sync-stat-chip"><span class="sync-stat-label">本机缺失待下</span><span class="sync-stat-val tabular" style="color:${missLen ? "var(--pink)" : "var(--green)"};">${missLen} 套</span></div>
        <div class="sync-stat-chip"><span class="sync-stat-label">待归位收藏夹</span><span class="sync-stat-val tabular">${d.pendingCollectionsMergeCount || 0} / ${d.remoteCollectionsCount || 0}</span></div>`;
      missCountEl.textContent = missLen ? `(${missLen})` : "(0)";
      dlAllBtn.style.display = missLen ? "inline-flex" : "none";
      missBox.innerHTML = missLen
        ? `<div class="sync-list-scroll">${d.missingLocally
            .map((s) => {
              const oid = Number(s.onlineId);
              const queued = state.queue.some((q) => Number(q.id) === oid && !q.done);
              return `
                <div class="sync-row">
                  <div style="min-width:0;flex:1;">
                    <div style="font-weight:600;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(s.title)}</div>
                    <div style="font-size:11.5px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(s.artist)} · #${oid} · ${Number(s.starMin || 0).toFixed(1)}~${Number(s.starMax || 0).toFixed(1)}★</div>
                  </div>
                  <div style="display:flex;gap:6px;flex-shrink:0;">
                    <a class="btn btn-sm btn-ghost" href="https://osu.ppy.sh/beatmapsets/${oid}" target="_blank" rel="noopener">官网</a>
                    <button class="btn btn-sm btn-primary" data-sync-dl-one="${oid}" ${queued ? "disabled" : ""}>${queued ? "队列中" : "下载"}</button>
                  </div>
                </div>`;
            })
            .join("")}</div>`
        : `<div class="empty-state" style="padding:26px 14px;">云端全部有号谱面在本机均已安装！${d.remoteLocalOnlyCount ? `（另有 ${d.remoteLocalOnlyCount} 套纯本地自制图未上架官网）` : ""}</div>`;
    } else {
      statsEl.innerHTML = `
        <div class="sync-stat-chip"><span class="sync-stat-label">本机可同步谱面</span><span class="sync-stat-val tabular">${localOnlineCount} 套</span></div>
        <div class="sync-stat-chip"><span class="sync-stat-label">本机收藏夹</span><span class="sync-stat-val tabular">${localColCount} 个</span></div>`;
      missCountEl.textContent = "";
      dlAllBtn.style.display = "none";
      missBox.innerHTML = `<div class="empty-state" style="padding:26px 14px;">点击上方「检查差异」查看需要补下的谱面</div>`;
    }

    histBox.innerHTML = state.syncHistory.length
      ? `<div class="sync-list-scroll">${state.syncHistory
          .map(
            (h) => `
              <div class="sync-row">
                <div style="min-width:0;flex:1;">
                  <div style="font-weight:600;font-size:12.5px;" class="tabular">v${Number(h.version || 0)} · ${esc(h.updatedBy || "unknown")}</div>
                  <div style="font-size:11px;color:var(--text-muted);" class="tabular">${esc(h.updatedAt || "-")} · ${Number(h.setsCount || 0)} 谱 / ${Number(h.collectionsCount || 0)} 收藏夹</div>
                </div>
                <button class="btn btn-sm" data-sync-rollback="${esc(h.id)}">恢复此版本</button>
              </div>`
          )
          .join("")}</div>`
      : `<div class="empty-state" style="padding:26px 14px;">暂无历史同步快照</div>`;

    renderQueue();
  }

  async function checkSyncStatus(silent = false) {
    if (!IS_API_MODE) return;
    state.syncBusy = true;
    state.syncError = "";
    state.syncChecked = true;
    if (!silent) renderSyncView();
    try {
      const [diff, hist] = await Promise.all([
        api("/api/sync/status"),
        api("/api/sync/history").catch(() => ({ items: [] })),
      ]);
      state.syncDiff = diff;
      state.syncHistory = (hist && hist.items) || [];
      if (!silent) toast("已拉取云端清单并完成差异对比", "success");
    } catch (err) {
      state.syncError = err.message;
      if (!silent) toast(`检查云同步失败：${err.message}`, "warn");
    } finally {
      state.syncBusy = false;
      renderSyncView();
    }
  }

  async function pushSyncManifest(mode) {
    if (!IS_API_MODE) return;
    state.syncBusy = true;
    state.syncError = "";
    renderSyncView();
    try {
      const baseVersion = state.syncDiff ? state.syncDiff.remoteVersion : null;
      const diff = await api("/api/sync/push", {
        method: "POST",
        body: { mode, baseVersion },
      });
      state.syncDiff = diff;
      state.syncChecked = true;
      const hist = await api("/api/sync/history").catch(() => ({ items: [] }));
      state.syncHistory = (hist && hist.items) || [];
      toast(
        mode === "overwrite"
          ? `已用本机清单覆盖云端（v${diff.remoteVersion}）`
          : `已合并同步到云端（v${diff.remoteVersion}，共 ${diff.remoteSetsCount} 套谱面）`,
        "success"
      );
    } catch (err) {
      state.syncError = err.message;
      toast(`推送云端失败：${err.message}`, "warn");
    } finally {
      state.syncBusy = false;
      renderSyncView();
    }
  }

  async function downloadMissingSyncMaps(onlineIds = []) {
    if (!IS_API_MODE) return;
    try {
      const res = await api("/api/sync/download-missing", {
        method: "POST",
        body: { onlineIds, noVideo: Boolean(state.settings.syncNoVideo ?? true) },
      });
      state.queue = res.queue || state.queue;
      renderSyncView();
      ensureQueuePolling();
      toast(
        res.enqueued > 0 ? `已将 ${res.enqueued} 套缺失谱面加入下载导入队列` : "所选谱面已在队列或已安装",
        res.enqueued > 0 ? "success" : "info"
      );
    } catch (err) {
      toast(`加入下载队列失败：${err.message}`, "warn");
    }
  }

  async function applySyncCollections() {
    if (!IS_API_MODE) return;
    state.syncBusy = true;
    renderSyncView();
    try {
      const res = await api("/api/sync/apply-collections", { method: "POST" });
      toast(
        `收藏夹同步完成：新建 ${res.createdCollections} 个、更新 ${res.updatedCollections} 个（归位 ${res.matchedSets} 套谱面）`,
        "success"
      );
      await loadBootstrap(true);
      await checkSyncStatus(true);
    } catch (err) {
      toast(`同步收藏夹失败：${err.message}`, "warn");
    } finally {
      state.syncBusy = false;
      renderSyncView();
    }
  }

  async function loadSyncHistory(silent = false) {
    if (!IS_API_MODE) return;
    try {
      const hist = await api("/api/sync/history");
      state.syncHistory = (hist && hist.items) || [];
      renderSyncView();
      if (!silent) toast("历史快照已刷新", "success");
    } catch (err) {
      if (!silent) toast(`读取历史失败：${err.message}`, "warn");
    }
  }

  $("sync-btn-check").addEventListener("click", () => checkSyncStatus(false));
  $("sync-btn-push-merge").addEventListener("click", () => pushSyncManifest("merge"));
  $("sync-btn-push-overwrite").addEventListener("click", () => {
    openModal(
      "确认以本机覆盖云端",
      `<p style="font-size:13px;color:var(--text-secondary);">将用本机当前 <code>${state.library.filter((m) => Number(m.onlineId || 0) > 0).length}</code> 套谱面与收藏夹直接替换云端清单（旧云端清单会自动留存在历史快照中可恢复）。</p>`,
      [
        { label: "取消", cls: "btn-ghost", onClick: closeModal },
        {
          label: "确认覆盖",
          cls: "btn-danger",
          onClick: () => {
            closeModal();
            pushSyncManifest("overwrite");
          },
        },
      ]
    );
  });
  $("sync-btn-apply-cols").addEventListener("click", applySyncCollections);
  $("sync-btn-open-web").addEventListener("click", () => openSyncWebPage(state.settings.syncUrl));
  $("sync-btn-dl-all").addEventListener("click", () => downloadMissingSyncMaps([]));
  $("sync-btn-refresh-history").addEventListener("click", () => loadSyncHistory(false));
  $("sync-clear-done").addEventListener("click", async () => {
    if (!IS_API_MODE) return;
    try {
      const res = await api("/api/discover/queue/clear-done", { method: "POST" });
      state.queue = res.queue || [];
      renderQueue();
    } catch (err) {
      toast(`清理队列失败：${err.message}`, "warn");
    }
  });
  $("sync-missing-box").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-sync-dl-one]");
    if (btn) downloadMissingSyncMaps([Number(btn.dataset.syncDlOne)]);
  });
  $("sync-history-box").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-sync-rollback]");
    if (!btn) return;
    const hid = btn.dataset.syncRollback;
    openModal(
      "恢复云端历史版本",
      `<p style="font-size:13px;color:var(--text-secondary);">确定将云端同步清单恢复为 <code>${esc(hid)}</code> 吗？</p>`,
      [
        { label: "取消", cls: "btn-ghost", onClick: closeModal },
        {
          label: "确认恢复",
          cls: "btn-primary",
          onClick: async () => {
            closeModal();
            state.syncBusy = true;
            renderSyncView();
            try {
              const diff = await api("/api/sync/rollback", { method: "POST", body: { historyId: hid } });
              state.syncDiff = diff;
              const hist = await api("/api/sync/history").catch(() => ({ items: [] }));
              state.syncHistory = (hist && hist.items) || [];
              toast(`已将云端清单恢复为 v${diff.remoteVersion}`, "success");
            } catch (err) {
              toast(`恢复云端版本失败：${err.message}`, "warn");
            } finally {
              state.syncBusy = false;
              renderSyncView();
            }
          },
        },
      ]
    );
  });

  // ==================== SETTINGS ====================
  function renderSettings() {
    if (state.activeView === "settings") {
      renderTopbarHeader(0, 0);
      $("topbar-meta").textContent = "";
    }
    $("set-exe-path").value = state.settings.exePath || "";
    $("set-data-path").value = state.settings.dataPath || "";
    $("set-export-dir").value = state.settings.exportDir || "";
    $("set-default-mode").value = state.settings.defaultMode || "mania-4k";
    $("set-sr-min").value = state.settings.defaultStarMin ?? 3.0;
    $("set-sr-max").value = state.settings.defaultStarMax ?? 4.0;
    $("set-ln-max").value = state.settings.defaultMaxLn ?? 10;
    $("set-mirror").value = state.settings.mirrorPriority || "";
    $("set-sync-url").value = state.settings.syncUrl || "http://134.175.67.86/osu-sync";
    $("set-sync-user").value = state.settings.syncUser || "";
    $("set-sync-pass").value = state.settings.syncPass || "";
    $("set-sync-device").value = state.settings.syncDeviceName || "";
    $("set-sync-novideo").checked = state.settings.syncNoVideo !== false;
  }

  $("set-btn-sync-web").addEventListener("click", () => openSyncWebPage($("set-sync-url").value.trim()));

  $("set-btn-sync-test").addEventListener("click", async () => {
    if (!IS_API_MODE) {
      toast("请在桌面应用中测试同步服务器连接", "warn");
      return;
    }
    try {
      const res = await api("/api/sync/ping", {
        method: "POST",
        body: {
          syncUrl: $("set-sync-url").value.trim(),
          syncUser: $("set-sync-user").value.trim(),
          syncPass: $("set-sync-pass").value,
        },
      });
      toast(`连接成功！云端版本 v${res.version || 0}（${res.setsCount || 0} 套谱面 / ${res.collectionsCount || 0} 个收藏夹）`, "success");
    } catch (err) {
      toast(`测试连接失败：${err.message}`, "warn");
    }
  });

  $("set-btn-detect").addEventListener("click", async () => {
    if (IS_API_MODE) {
      try {
        const res = await api("/api/settings/detect", { method: "POST" });
        $("set-exe-path").value = res.exePath || "";
        $("set-data-path").value = res.dataPath || "";
        toast(`已检测到 osu!(lazer)：${res.dataPath}`, "success");
      } catch (err) {
        toast(`自动检测失败：${err.message}`, "warn");
      }
      return;
    }
    toast("已检测到 osu!(lazer)：D:\\ProgramFile\\game\\osu", "success");
  });

  $("set-btn-save").addEventListener("click", async () => {
    const srMin = parseFloat($("set-sr-min").value);
    const srMax = parseFloat($("set-sr-max").value);
    const lnMax = parseInt($("set-ln-max").value, 10);
    const payload = {
      exePath: $("set-exe-path").value.trim(),
      dataPath: $("set-data-path").value.trim(),
      exportDir: $("set-export-dir").value.trim(),
      defaultMode: $("set-default-mode").value,
      defaultStarMin: Number.isNaN(srMin) ? 3.0 : srMin,
      defaultStarMax: Number.isNaN(srMax) ? 4.0 : srMax,
      defaultMaxLn: Number.isNaN(lnMax) ? 100 : lnMax,
      mirrorPriority: $("set-mirror").value.trim(),
      syncUrl: $("set-sync-url").value.trim(),
      syncUser: $("set-sync-user").value.trim(),
      syncPass: $("set-sync-pass").value,
      syncDeviceName: $("set-sync-device").value.trim(),
      syncNoVideo: $("set-sync-novideo").checked,
    };
    $("disc-sr-min").value = String(payload.defaultStarMin);
    $("disc-sr-max").value = String(payload.defaultStarMax);
    $("disc-ln-max").value = String(payload.defaultMaxLn);
    $("disc-ln-max-label").textContent = fmtLnLimit(payload.defaultMaxLn);
    syncSliderStyle($("disc-ln-max"));

    if (IS_API_MODE) {
      const dataChanged = payload.dataPath && payload.dataPath !== state.settings.dataPath;
      try {
        const saved = await api("/api/settings", { method: "PUT", body: payload });
        state.settings = saved;
        toast("偏好设置已保存", "success");
        if (dataChanged) await loadBootstrap(true);
      } catch (err) {
        toast(`保存失败：${err.message}`, "warn");
      }
      return;
    }
    state.settings = payload;
    updateGlobalBadges();
    toast("偏好设置已保存", "success");
  });

  // ==================== ON-DEMAND NETEASE-STYLE PLAYER ====================
  let playReqSeq = 0;

  function updatePlayerProgress() {
    const p = state.player;
    const curSec = Math.max(0, Math.floor(p.elapsed || 0));
    if (curSec !== p.lastCurSec) {
      p.lastCurSec = curSec;
      $("player-cur").textContent = fmtTime(curSec);
    }
    const ratio = p.duration ? Math.min(1, Math.max(0, p.elapsed / p.duration)) : 0;
    $("player-seek").value = Math.round(ratio * 100);
    $("player-top-fill").style.transform = `scaleX(${ratio.toFixed(4)})`;
  }

  function updatePlayerUI() {
    const p = state.player;
    $("player-icon-play").style.display = p.playing ? "none" : "block";
    $("player-icon-pause").style.display = p.playing ? "block" : "none";
    p.lastCurSec = -1;
    $("player-dur").textContent = fmtTime(p.duration);
    updatePlayerProgress();

    $("player-thumb").classList.toggle("spinning", Boolean(p.playing));
    $("player-shuffle").classList.toggle("active", Boolean(p.shuffle));

    const favBtn = $("player-fav-btn");
    if (p.track && !p.track._online) {
      const libItem = state.libraryById.get(String(p.track.id));
      favBtn.style.display = "grid";
      favBtn.classList.toggle("is-fav", Boolean(libItem && libItem.collections.length > 0));
    } else {
      favBtn.style.display = "none";
      favBtn.classList.remove("is-fav");
    }

    const heroPlayBtn = $("detail-hero-play");
    if (heroPlayBtn && state.detailMapId) {
      const isCur = p.track && !p.track._online && String(p.track.id) === String(state.detailMapId) && p.playing;
      heroPlayBtn.textContent = isCur ? "❚❚ 暂停试听" : "▶ 试听音频";
    }
  }

  function refreshPlayingCards() {
    const cur = state.player.track;
    const curId = cur ? String(cur.id) : null;
    const isOnline = Boolean(cur && cur._online);

    const libBox = $("library-container");
    libBox.querySelectorAll(".is-playing").forEach((el) => el.classList.remove("is-playing"));
    if (curId && !isOnline) {
      const target = libBox.querySelector(`[data-open-id="${CSS.escape(curId)}"]`);
      if (target) target.classList.add("is-playing");
    }

    const discBox = $("discover-container");
    discBox.querySelectorAll(".is-playing").forEach((el) => el.classList.remove("is-playing"));
    if (curId && isOnline) {
      const target = discBox.querySelector(`[data-disc-id="${CSS.escape(curId)}"]`);
      if (target) target.classList.add("is-playing");
    }
  }

  function playStep(delta) {
    const cur = state.player.track;
    const isOnl = Boolean(cur && cur._online);
    const pool = isOnl
      ? getFilteredDiscover()
      : state.lastRenderedList.length
      ? state.lastRenderedList
      : getFilteredLibrary().list;
    const list = pool.length ? pool : isOnl ? state.discoverPool : state.library;
    if (!list.length) return;

    let nextItem;
    if (state.player.shuffle && list.length > 1) {
      const candidates = cur ? list.filter((x) => String(x.id) !== String(cur.id)) : list;
      nextItem = candidates[Math.floor(Math.random() * candidates.length)] || list[0];
    } else {
      const idx = cur ? list.findIndex((x) => String(x.id) === String(cur.id)) : -1;
      const nextIdx = idx < 0 ? 0 : (idx + delta + list.length) % list.length;
      nextItem = list[nextIdx];
    }

    startPreviewTrack(
      isOnl
        ? { ...nextItem, _online: true, previewUrl: nextItem.previewUrl || `https://b.ppy.sh/preview/${nextItem.id}.mp3` }
        : nextItem,
      isOnl
    );
    if (!isOnl && state.detailMapId) {
      openDetailView(nextItem.id);
    }
  }

  function startSimulatedFallback(token) {
    if (IS_API_MODE) return;
    if (token !== playReqSeq || !state.player.track) return;
    audio.removeAttribute("src");
    state.player.playing = true;
    if (!state.player.simTimer) {
      state.player.simTimer = setInterval(() => {
        if (!state.player.playing) return;
        state.player.elapsed += 1;
        if (state.player.elapsed >= (state.player.duration || 120)) {
          playStep(1);
          return;
        }
        updatePlayerProgress();
      }, 1000);
    }
    updatePlayerUI();
  }

  function startPreviewTrack(item, isOnline = false) {
    if (
      state.player.track &&
      String(state.player.track.id) === String(item.id) &&
      Boolean(state.player.track._online) === Boolean(isOnline)
    ) {
      if (IS_API_MODE || audio.getAttribute("src")) {
        if (audio.paused) {
          audio.play().catch((err) => {
            state.player.playing = false;
            updatePlayerUI();
            toast(`音频播放失败：${err.message}`, "warn");
          });
        } else {
          audio.pause();
        }
      } else {
        state.player.playing = !state.player.playing;
        updatePlayerUI();
      }
      return;
    }

    const token = ++playReqSeq;
    if (state.player.simTimer) {
      clearInterval(state.player.simTimer);
      state.player.simTimer = null;
    }
    audio.pause();

    state.player.track = { ...item, _online: Boolean(isOnline) };
    state.player.playing = false;
    state.player.elapsed = 0;
    state.player.duration = item.lengthSec || 120;
    $("player-title").textContent = item.title || "Unknown";
    $("player-artist").textContent = `${item.artist || "Unknown"}${item.creator ? ` · ${item.creator}` : ""}`;

    const thumb = $("player-thumb");
    thumb.querySelectorAll("img").forEach((img) => img.remove());
    $("player-thumb-fallback").style.display = "block";
    const cUrl = coverUrlFor(item, 120);
    if (cUrl) {
      const img = document.createElement("img");
      img.decoding = "async";
      img.src = cUrl;
      img.alt = "";
      img.onload = () => {
        $("player-thumb-fallback").style.display = "none";
      };
      img.onerror = () => img.remove();
      thumb.insertBefore(img, thumb.firstChild);
    }

    document.body.classList.add("has-player");
    updatePlayerUI();

    if (IS_API_MODE) {
      let src = "";
      if (isOnline) {
        src = item.previewUrl || (Number(item.onlineId || item.id) > 0 ? `https://b.ppy.sh/preview/${item.onlineId || item.id}.mp3` : "");
      } else if (item.audioHash) {
        src = `/api/file/${encodeURIComponent(item.audioHash)}?ext=${encodeURIComponent(item.audioExt || ".mp3")}`;
      }

      if (!src) {
        audio.removeAttribute("src");
        state.player.playing = false;
        updatePlayerUI();
        toast("该谱面没有可用的音频文件", "warn");
        refreshPlayingCards();
        return;
      }

      audio.src = src;
      audio.currentTime = 0;
      audio.play().catch((err) => {
        state.player.playing = false;
        updatePlayerUI();
        toast(`音频播放受限或加载失败：${err.message}`, "warn");
      });
      refreshPlayingCards();
      return;
    }

    const previewUrl =
      item.previewUrl || (Number(item.onlineId || item.id) > 0 ? `https://b.ppy.sh/preview/${item.onlineId || item.id}.mp3` : "");
    if (previewUrl) {
      audio.src = previewUrl;
      audio.currentTime = 0;
      audio.play().catch(() => startSimulatedFallback(token));
    } else {
      startSimulatedFallback(token);
    }
    refreshPlayingCards();
  }

  function closePlayerBar() {
    playReqSeq++;
    if (state.player.simTimer) {
      clearInterval(state.player.simTimer);
      state.player.simTimer = null;
    }
    audio.pause();
    audio.removeAttribute("src");
    state.player.track = null;
    state.player.playing = false;
    state.player.elapsed = 0;
    state.player.duration = 0;
    document.body.classList.remove("has-player");
    updatePlayerUI();
    refreshPlayingCards();
  }

  audio.addEventListener("loadedmetadata", () => {
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      state.player.duration = audio.duration;
      $("player-dur").textContent = fmtTime(audio.duration);
      updatePlayerProgress();
    }
  });
  audio.addEventListener("timeupdate", () => {
    state.player.elapsed = audio.currentTime || 0;
    if (Number.isFinite(audio.duration) && audio.duration > 0 && state.player.duration !== audio.duration) {
      state.player.duration = audio.duration;
      $("player-dur").textContent = fmtTime(audio.duration);
    }
    updatePlayerProgress();
  });
  audio.addEventListener("play", () => {
    state.player.playing = true;
    updatePlayerUI();
  });
  audio.addEventListener("pause", () => {
    state.player.playing = false;
    updatePlayerUI();
  });
  audio.addEventListener("ended", () => {
    const cur = state.player.track;
    const isOnl = Boolean(cur && cur._online);
    const pool = isOnl ? getFilteredDiscover() : state.lastRenderedList.length ? state.lastRenderedList : getFilteredLibrary().list;
    const list = pool.length ? pool : isOnl ? state.discoverPool : state.library;
    if (list.length > 1) {
      playStep(1);
    } else {
      state.player.playing = false;
      state.player.elapsed = 0;
      updatePlayerUI();
    }
  });
  audio.addEventListener("error", () => {
    if (!audio.getAttribute("src") || !state.player.track) return;
    if (IS_API_MODE) {
      state.player.playing = false;
      updatePlayerUI();
      toast("音频加载失败，请稍后重试", "warn");
      return;
    }
    startSimulatedFallback(playReqSeq);
  });

  $("player-thumb").addEventListener("click", () => {
    const cur = state.player.track;
    if (!cur) return;
    if (cur._online) {
      toast("该谱面尚未安装到本地曲库，请先下载导入", "info");
      return;
    }
    const m = state.libraryById.get(String(cur.id));
    if (!m) {
      toast("未在当前曲库中找到该谱面", "warn");
      return;
    }
    if (state.detailMapId === m.id) closeDetailView();
    else openDetailView(m.id);
  });

  $("player-fav-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const cur = state.player.track;
    if (!cur || cur._online) return;
    openQuickColPopover([String(cur.id)], $("player-fav-btn"), true);
  });

  $("player-shuffle").addEventListener("click", () => {
    state.player.shuffle = !state.player.shuffle;
    updatePlayerUI();
  });

  $("player-prev").addEventListener("click", () => playStep(-1));
  $("player-next").addEventListener("click", () => playStep(1));

  $("player-toggle").addEventListener("click", () => {
    if (!state.player.track) return;
    if (IS_API_MODE || audio.getAttribute("src")) {
      if (audio.paused) {
        audio.play().catch((err) => {
          state.player.playing = false;
          updatePlayerUI();
          toast(`音频播放失败：${err.message}`, "warn");
        });
      } else {
        audio.pause();
      }
    } else {
      state.player.playing = !state.player.playing;
      updatePlayerUI();
    }
  });

  $("player-close").addEventListener("click", closePlayerBar);

  $("player-seek").addEventListener("input", () => {
    if (!state.player.track) return;
    const t = (Number($("player-seek").value) / 100) * (state.player.duration || 0);
    state.player.elapsed = t;
    if (audio.getAttribute("src") && Number.isFinite(audio.duration) && audio.duration > 0) {
      audio.currentTime = t;
    }
    updatePlayerProgress();
  });

  $("player-volume").addEventListener("input", () => {
    audio.volume = Math.max(0, Math.min(1, Number($("player-volume").value) / 100));
  });

  document.querySelectorAll(".content-scroll").forEach((sc) => {
    sc.addEventListener(
      "scroll",
      () => {
        if ($("quick-col-popover").classList.contains("open")) closeQuickColPopover();
        if ($("context-menu").classList.contains("open")) closeContextMenu();
      },
      { passive: true }
    );
  });

  window.addEventListener("resize", () => {
    closeQuickColPopover();
    closeContextMenu();
  });

  document.addEventListener("click", (e) => {
    const link = e.target.closest('a[target="_blank"][href]');
    if (!link) return;
    const rawHref = link.getAttribute("href") || "";
    if (!/^https?:\/\//i.test(rawHref.trim())) return;
    e.preventDefault();
    openExternalUrl(rawHref);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeAllFloatingMenus();
      if ($("modal-backdrop").classList.contains("open")) closeModal();
      else if (state.detailMapId) closeDetailView();
    }
  });

  // ==================== INTEGRATED DESKTOP WINDOW CHROME ====================
  function initDesktopWindowChrome() {
    const syncDesktopFlag = () => {
      const isDesktop =
        new URLSearchParams(location.search).get("desktop") === "1" || Boolean(window.pywebview);
      if (isDesktop) document.body.classList.add("is-desktop");
      return isDesktop;
    };

    window.__setWinMaximized = (flag) => {
      document.body.classList.toggle("is-maximized", Boolean(flag));
    };

    syncDesktopFlag();

    window.addEventListener("pywebviewready", () => {
      syncDesktopFlag();
      const apiObj = window.pywebview && window.pywebview.api;
      if (apiObj && typeof apiObj.is_maximized === "function") {
        apiObj.is_maximized().then((res) => window.__setWinMaximized(res)).catch(() => {});
      }
    });

    const minBtn = $("win-btn-min");
    const maxBtn = $("win-btn-max");
    const closeBtn = $("win-btn-close");
    if (minBtn) {
      minBtn.addEventListener("click", () => {
        window.pywebview?.api?.minimize?.();
      });
    }
    if (maxBtn) {
      maxBtn.addEventListener("click", async () => {
        const toggleFn = window.pywebview?.api?.toggle_maximize;
        if (typeof toggleFn === "function") {
          try {
            const next = await toggleFn();
            window.__setWinMaximized(next);
          } catch (_) {}
        }
      });
    }
    if (closeBtn) {
      closeBtn.addEventListener("click", () => {
        window.pywebview?.api?.close?.();
      });
    }

    const NO_DRAG_SEL =
      "button, a, input, select, textarea, label, [data-no-drag], .dropdown-menu, .filter-popover, #win-controls";

    document.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || !document.body.classList.contains("is-desktop")) return;
      const resizeEl = e.target.closest("[data-win-resize]");
      if (resizeEl) {
        e.preventDefault();
        window.pywebview?.api?.start_resize?.(resizeEl.dataset.winResize);
        return;
      }
      if (e.detail !== 1) return;
      const dragEl = e.target.closest("[data-win-drag]");
      if (dragEl && !e.target.closest(NO_DRAG_SEL)) {
        window.pywebview?.api?.start_drag?.();
      }
    });

    document.addEventListener("dblclick", async (e) => {
      if (!document.body.classList.contains("is-desktop")) return;
      const dragEl = e.target.closest("[data-win-drag]");
      if (dragEl && !e.target.closest(NO_DRAG_SEL)) {
        const toggleFn = window.pywebview?.api?.toggle_maximize;
        if (typeof toggleFn === "function") {
          try {
            const next = await toggleFn();
            window.__setWinMaximized(next);
          } catch (_) {}
        }
      }
    });
  }

  // ==================== ROUTER & INIT ====================
  function renderCurrentView() {
    if (state.activeView === "library") renderLibrary();
    else if (state.activeView === "discover") renderDiscover();
    else if (state.activeView === "trash") renderTrashAndBackups();
    else if (state.activeView === "storage") renderStorageAndSkins();
    else if (state.activeView === "sync") renderSyncView();
    else if (state.activeView === "settings") renderSettings();
  }

  initDesktopWindowChrome();
  updateGlobalBadges();
  renderCurrentView();
  updatePlayerUI();
  if (IS_API_MODE) {
    loadBootstrap(false);
  }
})();
