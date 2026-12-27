(() => {
  "use strict";

  const HOUR_MS = 3600 * 1000;
  const DAY_MS = 24 * HOUR_MS;
  const SAFE_ARCHIVE_FILE_RE = /^[A-Za-z0-9._-]+\.geojson$/;

  const TIME_WINDOW_LABELS = {
    all: "全部時窗",
    active_now: "生效中",
    next_24h: "24小時內",
    next_7d: "7天內",
  };

  const CATEGORY_LABELS = {
    ALL: "全部類別",
    ROCKET_SPACE: "火箭/太空",
    MILITARY_EXERCISE: "軍事演習",
    AIRWAY_CLOSURE: "航路關閉",
    KINMEN_CALIBRATION: "金廈校飛",
    RESTRICTED_AIRSPACE: "禁限航區",
  };

  const GEOM_LABELS = {
    all: "全部幾何",
    polygon: "警告多邊形",
    airway: "關閉航路",
    none: "純文字",
  };

  const state = {
    dataset: "active",
    meta: null,
    datasetMetadata: null,
    features: [],
    archiveIndex: [],
    events: [],
    launches: [],
    launchSites: [],
    filters: {
      query: "",
      fir: "ALL",
      timeWindow: "all",
      threat: "ALL",
      category: "ALL",
      geom: "all",
    },
    selectedFeatureId: null,
    selectedEventId: null,
  };

  let searchTimer = null;
  let lastFilteredFeatures = [];

  const $ = (id) => document.getElementById(id);

  function getMapApi() {
    return window.NotamMap && typeof window.NotamMap === "object" ? window.NotamMap : null;
  }

  function callMap(method, ...args) {
    const api = getMapApi();
    if (api && typeof api[method] === "function") {
      return api[method](...args);
    }
    return undefined;
  }

  function escapeHtml(raw) {
    if (raw === null || raw === undefined) return "";
    return String(raw)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function sanitizeUrl(raw) {
    if (!raw || typeof raw !== "string") return "";
    try {
      const parsed = new URL(raw, window.location.href);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.href;
      }
    } catch {
      return "";
    }
    return "";
  }

  function formatTwTime(isoStr, includeYear = false) {
    if (!isoStr) return "--";
    const dt = new Date(isoStr);
    if (Number.isNaN(dt.getTime())) return String(isoStr);
    const opts = {
      timeZone: "Asia/Taipei",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    };
    if (includeYear) opts.year = "numeric";
    return new Intl.DateTimeFormat("zh-TW", opts).format(dt);
  }

  function parseTimestamp(isoStr) {
    if (!isoStr) return null;
    const ms = Date.parse(isoStr);
    return Number.isNaN(ms) ? null : ms;
  }

  function isCancelledOrReplaced(props) {
    if (!props) return false;
    return (
      props.status_code === "NOTAMC" ||
      props.archived_reason === "cancelled" ||
      props.archived_reason === "replaced"
    );
  }

  function matchesTimeWindow(props, windowKey, now) {
    if (!windowKey || windowKey === "all") return true;

    const cancelled = isCancelledOrReplaced(props);
    if (cancelled) return false;

    const start = parseTimestamp(props.start_time_utc);
    const end = parseTimestamp(props.end_time_utc);
    const isPerm = Boolean(props.is_perm);
    const notExpired = isPerm || end === null || end >= now;

    if (windowKey === "active_now") {
      return (start === null || start <= now) && notExpired;
    }
    if (windowKey === "next_24h") {
      return (start === null || start <= now + DAY_MS) && notExpired;
    }
    if (windowKey === "next_7d") {
      return (start === null || start <= now + 7 * DAY_MS) && notExpired;
    }
    return true;
  }

  function computeTimeStatus(props, now = Date.now()) {
    const start = parseTimestamp(props.start_time_utc);
    const end = parseTimestamp(props.end_time_utc);

    if (props.archived_reason === "cancelled" || props.status_code === "NOTAMC") {
      return { key: "expired", label: "已撤銷" };
    }
    if (props.archived_reason === "replaced") {
      return { key: "expired", label: "已取代" };
    }
    if (!props.is_perm && end !== null && now > end) {
      return { key: "expired", label: "已結束" };
    }
    if (start !== null && now < start) {
      const hrs = Math.max(0, Math.round((start - now) / HOUR_MS));
      return {
        key: "upcoming",
        label: hrs >= 24 ? `${Math.round(hrs / 24)}天後生效` : `${hrs}h後生效`,
      };
    }
    if (props.is_perm) {
      return { key: "active", label: "常態生效中" };
    }
    if (end !== null) {
      const remH = Math.max(0, (end - now) / HOUR_MS);
      const label =
        remH < 1
          ? `剩 ${Math.max(1, Math.round(remH * 60))} 分`
          : remH >= 48
            ? `剩 ${Math.round(remH / 24)} 天`
            : `剩 ${Math.round(remH)} 小時`;
      return { key: "active", label: `生效中 · ${label}` };
    }
    return { key: "active", label: "生效中" };
  }

  function threatBadgeClass(level) {
    const lv = String(level || "P4").toLowerCase();
    if (lv === "p1" || lv === "p2" || lv === "p3" || lv === "p4") {
      return `badge-${lv}`;
    }
    return "badge-p4";
  }

  function cleanCategoryLabel(props) {
    const raw = props.eval_category_label || CATEGORY_LABELS[props.eval_category] || props.eval_category || "";
    return String(raw).replace(/^[^\u4e00-\u9fffA-Za-z0-9]+\s*/, "").trim();
  }

  function buildSearchHaystack(props) {
    const airwayNames = Array.isArray(props.airway_names) ? props.airway_names : [];
    const closureTokens = [];
    if (Array.isArray(props.airway_closures)) {
      for (const seg of props.airway_closures) {
        if (!seg || typeof seg !== "object") continue;
        if (seg.airway) closureTokens.push(seg.airway);
        if (seg.from_fix) closureTokens.push(seg.from_fix);
        if (seg.to_fix) closureTokens.push(seg.to_fix);
        if (Array.isArray(seg.waypoints)) {
          for (const wp of seg.waypoints) {
            if (wp) closureTokens.push(wp);
          }
        }
        if (Array.isArray(seg.waypoint_coords)) {
          for (const wp of seg.waypoint_coords) {
            if (wp && wp.ident) closureTokens.push(wp.ident);
          }
        }
      }
    }

    return [
      props.notam_id,
      props.location,
      props.region_name,
      props.q_code,
      airwayNames.join(" "),
      closureTokens.join(" "),
      props.intel_summary,
      props.description,
      props.raw_text,
    ]
      .filter((v) => v !== null && v !== undefined && v !== "")
      .join(" ")
      .toLowerCase();
  }

  function getFilteredFeatures() {
    const { query, fir, timeWindow, threat, category, geom } = state.filters;
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const now = Date.now();

    const matched = state.features.filter((feat) => {
      if (!feat || typeof feat !== "object") return false;
      const p = feat.properties || {};

      if (fir !== "ALL" && String(p.location || "").toUpperCase() !== fir) return false;
      if (threat !== "ALL" && p.threat_level !== threat) return false;
      if (category !== "ALL" && p.eval_category !== category) return false;

      const gType = feat.geometry && feat.geometry.type ? feat.geometry.type : null;
      if (geom === "polygon") {
        if (gType !== "Polygon" && gType !== "MultiPolygon") return false;
      } else if (geom === "airway") {
        const isLine = gType === "LineString" || gType === "MultiLineString";
        const hasAirway =
          p.eval_category === "AIRWAY_CLOSURE" ||
          (Array.isArray(p.airway_closures) && p.airway_closures.length > 0);
        if (!isLine && !hasAirway) return false;
      } else if (geom === "none") {
        if (feat.geometry !== null && feat.geometry !== undefined) return false;
      }

      if (!matchesTimeWindow(p, timeWindow, now)) return false;

      if (tokens.length > 0) {
        const hay = buildSearchHaystack(p);
        for (const tok of tokens) {
          if (!hay.includes(tok)) return false;
        }
      }

      return true;
    });

    return matched.sort((a, b) => {
      const pa = a.properties || {};
      const pb = b.properties || {};
      const scoreDiff = (Number(pb.eval_score) || 0) - (Number(pa.eval_score) || 0);
      if (scoreDiff !== 0) return scoreDiff;
      const ta = parseTimestamp(pa.start_time_utc) ?? 0;
      const tb = parseTimestamp(pb.start_time_utc) ?? 0;
      return tb - ta;
    });
  }

  function normalizeArchiveList(rawList) {
    if (!Array.isArray(rawList)) return [];
    const seen = new Set();
    const out = [];

    for (const entry of rawList) {
      let month = "";
      let file = "";
      let count = null;

      if (typeof entry === "string") {
        const trimmed = entry.trim();
        if (!trimmed) continue;
        if (trimmed.endsWith(".geojson")) {
          file = trimmed;
          month = trimmed.replace(/\.geojson$/, "");
        } else {
          month = trimmed;
          file = `${trimmed}.geojson`;
        }
      } else if (entry && typeof entry === "object") {
        file = typeof entry.file === "string" ? entry.file.trim() : "";
        month = typeof entry.month === "string" ? entry.month.trim() : "";
        if (!file && month) file = `${month}.geojson`;
        if (!month && file) month = file.replace(/\.geojson$/, "");
        if (typeof entry.count === "number" && Number.isFinite(entry.count)) {
          count = entry.count;
        }
      }

      if (!file || !SAFE_ARCHIVE_FILE_RE.test(file) || seen.has(file)) continue;
      seen.add(file);
      out.push({ month: month || file.replace(/\.geojson$/, ""), file, count });
    }

    return out;
  }

  async function fetchJson(url) {
    const res = await fetch(url, { cache: "no-cache" });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.json();
  }

  function getFirsCatalog() {
    if (state.meta && state.meta.firs_catalog && typeof state.meta.firs_catalog === "object") {
      return state.meta.firs_catalog;
    }
    return {};
  }

  function populateFirSelect() {
    const sel = $("fir-select");
    if (!sel) return;

    const catalog = getFirsCatalog();
    const counts = new Map();
    for (const feat of state.features) {
      const loc = String(feat?.properties?.location || "").trim().toUpperCase();
      if (!loc) continue;
      counts.set(loc, (counts.get(loc) || 0) + 1);
    }

    const activeSet = new Set();
    const metaActive = Array.isArray(state.meta?.active_firs) ? state.meta.active_firs : [];
    const dsActive = Array.isArray(state.datasetMetadata?.active_firs) ? state.datasetMetadata.active_firs : [];
    for (const code of [...metaActive, ...dsActive, ...counts.keys()]) {
      const norm = String(code || "").trim().toUpperCase();
      if (norm) activeSet.add(norm);
    }

    const activeList = Array.from(activeSet).sort((a, b) => {
      const diff = (counts.get(b) || 0) - (counts.get(a) || 0);
      return diff !== 0 ? diff : a.localeCompare(b);
    });

    const otherList = Object.keys(catalog)
      .map((c) => String(c || "").trim().toUpperCase())
      .filter((c) => c && !activeSet.has(c))
      .sort((a, b) => a.localeCompare(b));

    const validValues = new Set(["ALL", ...activeList, ...otherList]);
    if (!validValues.has(state.filters.fir)) {
      state.filters.fir = "ALL";
    }

    sel.innerHTML = "";

    const allOpt = document.createElement("option");
    allOpt.value = "ALL";
    allOpt.textContent = `全部情報區 (${state.features.length})`;
    sel.appendChild(allOpt);

    const makeOption = (code) => {
      const opt = document.createElement("option");
      opt.value = code;
      const label = catalog[code] ? ` · ${catalog[code]}` : "";
      const cnt = counts.get(code) || 0;
      opt.textContent = `${code}${label} (${cnt})`;
      return opt;
    };

    if (activeList.length > 0 && otherList.length > 0) {
      const grpActive = document.createElement("optgroup");
      grpActive.label = "活躍 / 本期通告";
      for (const code of activeList) grpActive.appendChild(makeOption(code));
      sel.appendChild(grpActive);

      const grpOther = document.createElement("optgroup");
      grpOther.label = "其他情報區目錄";
      for (const code of otherList) grpOther.appendChild(makeOption(code));
      sel.appendChild(grpOther);
    } else {
      for (const code of [...activeList, ...otherList]) {
        sel.appendChild(makeOption(code));
      }
    }

    sel.value = state.filters.fir;
  }

  function populateDatasetSelect() {
    const sel = $("dataset-select");
    if (!sel) return;

    const current = state.dataset || "active";
    sel.innerHTML = "";

    const activeOpt = document.createElement("option");
    activeOpt.value = "active";
    activeOpt.textContent = "即時活躍 (Active)";
    sel.appendChild(activeOpt);

    for (const item of state.archiveIndex) {
      const opt = document.createElement("option");
      opt.value = item.file;
      opt.textContent =
        item.count !== null ? `歸檔 ${item.month} (${item.count}筆)` : `歸檔 ${item.month}`;
      sel.appendChild(opt);
    }

    const hasCurrent = Array.from(sel.options).some((opt) => opt.value === current);
    sel.value = hasCurrent ? current : "active";
  }

  function updateMetrics() {
    const total = state.features.length;
    const zones = state.features.filter(
      (f) => f?.geometry && (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon")
    ).length;
    const airways = state.features.filter((f) => {
      const gType = f?.geometry?.type;
      const p = f?.properties || {};
      return (
        gType === "LineString" ||
        gType === "MultiLineString" ||
        p.eval_category === "AIRWAY_CLOSURE" ||
        (Array.isArray(p.airway_closures) && p.airway_closures.length > 0)
      );
    }).length;
    const eventsCount = state.events.length;

    const setText = (id, val) => {
      const el = $(id);
      if (el) el.textContent = String(val);
    };

    setText("metric-total", total);
    setText("metric-zones", zones);
    setText("metric-airways", airways);
    setText("metric-events", eventsCount);
    setText("tab-notams-count", total);
    setText("tab-events-count", eventsCount);

    const updatedEl = $("metric-updated");
    if (updatedEl) {
      const ts =
        state.dataset === "active"
          ? state.meta?.last_checked_at ||
            state.meta?.generated_at ||
            state.datasetMetadata?.generated_at
          : state.datasetMetadata?.generated_at ||
            state.meta?.last_checked_at ||
            state.meta?.generated_at;
      updatedEl.textContent = ts ? formatTwTime(ts) : "--";
    }
  }

  function getActiveFilterEntries() {
    const entries = [];
    const catalog = getFirsCatalog();
    const { query, fir, timeWindow, threat, category, geom } = state.filters;

    if (query.trim() !== "") {
      entries.push({ key: "query", label: `關鍵字: ${query.trim()}` });
    }
    if (fir !== "ALL") {
      const zh = catalog[fir] ? ` ${catalog[fir]}` : "";
      entries.push({ key: "fir", label: `情報區: ${fir}${zh}` });
    }
    if (timeWindow !== "all") {
      entries.push({
        key: "timeWindow",
        label: `時窗: ${TIME_WINDOW_LABELS[timeWindow] || timeWindow}`,
      });
    }
    if (threat !== "ALL") {
      entries.push({ key: "threat", label: `等級: ${threat}` });
    }
    if (category !== "ALL") {
      entries.push({
        key: "category",
        label: `類別: ${CATEGORY_LABELS[category] || category}`,
      });
    }
    if (geom !== "all") {
      entries.push({ key: "geom", label: `幾何: ${GEOM_LABELS[geom] || geom}` });
    }

    return entries;
  }

  function syncChipGroup(containerId, dataAttr, activeValue) {
    const group = $(containerId);
    if (!group) return;
    group.querySelectorAll("button").forEach((btn) => {
      const val = btn.dataset[dataAttr];
      if (val === undefined) return;
      const isActive = val === activeValue;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-pressed", String(isActive));
    });
  }

  function syncFilterControls() {
    const searchInput = $("search-input");
    if (searchInput && searchInput.value !== state.filters.query) {
      searchInput.value = state.filters.query;
    }
    const firSelect = $("fir-select");
    if (firSelect && firSelect.value !== state.filters.fir) {
      firSelect.value = state.filters.fir;
    }
    syncChipGroup("time-window-chips", "window", state.filters.timeWindow);
    syncChipGroup("threat-chips", "threat", state.filters.threat);
    syncChipGroup("category-chips", "cat", state.filters.category);
    syncChipGroup("geom-chips", "geom", state.filters.geom);
  }

  function clearSingleFilter(key) {
    if (key === "query") {
      clearTimeout(searchTimer);
      state.filters.query = "";
    } else if (key === "fir") {
      state.filters.fir = "ALL";
    } else if (key === "timeWindow") {
      state.filters.timeWindow = "all";
    } else if (key === "threat") {
      state.filters.threat = "ALL";
    } else if (key === "category") {
      state.filters.category = "ALL";
    } else if (key === "geom") {
      state.filters.geom = "all";
    }
    syncFilterControls();
    renderAll();
  }

  function resetAllFilters() {
    clearTimeout(searchTimer);
    state.filters.query = "";
    state.filters.fir = "ALL";
    state.filters.timeWindow = "all";
    state.filters.threat = "ALL";
    state.filters.category = "ALL";
    state.filters.geom = "all";
    syncFilterControls();
    renderAll();
  }

  function renderActiveFilterTags(entries) {
    const container = $("active-filter-tags");
    if (!container) return;

    container.innerHTML = "";
    const isEmpty = entries.length === 0;
    container.hidden = isEmpty;
    container.classList.toggle("hidden", isEmpty);

    for (const entry of entries) {
      const tag = document.createElement("span");
      tag.className = "filter-tag";

      const text = document.createElement("span");
      text.textContent = entry.label;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "filter-tag-remove";
      btn.dataset.filterKey = entry.key;
      btn.setAttribute("aria-label", `移除篩選：${entry.label}`);
      btn.textContent = "×";
      btn.addEventListener("click", () => clearSingleFilter(entry.key));

      tag.appendChild(text);
      tag.appendChild(btn);
      container.appendChild(tag);
    }
  }

  function highlightNotamCard(featureId, shouldScroll = false) {
    const container = $("notam-list");
    if (!container) return;
    let targetCard = null;

    container.querySelectorAll(".notam-card").forEach((card) => {
      const isMatch = Boolean(featureId) && card.dataset.fid === featureId;
      card.classList.toggle("selected", isMatch);
      if (isMatch) targetCard = card;
    });

    if (shouldScroll && targetCard) {
      targetCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  function highlightEventCard(eventId, shouldScroll = false) {
    const container = $("event-list");
    if (!container) return;
    let targetCard = null;

    container.querySelectorAll(".event-card").forEach((card) => {
      const isMatch = Boolean(eventId) && card.dataset.eventId === eventId;
      card.classList.toggle("selected", isMatch);
      if (isMatch) targetCard = card;
    });

    if (shouldScroll && targetCard) {
      targetCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  function invalidateMapAfterSidebarTransition() {
    const sidebar = $("sidebar");
    let called = false;
    const trigger = () => {
      if (called) return;
      called = true;
      callMap("invalidateSize");
    };

    if (sidebar) {
      sidebar.addEventListener(
        "transitionend",
        (e) => {
          if (e.target === sidebar) trigger();
        },
        { once: true }
      );
    }
    setTimeout(trigger, 320);
  }

  function selectFeatureFromList(feat) {
    if (!feat) return;
    state.selectedFeatureId = feat.id;
    highlightNotamCard(feat.id, false);
    callMap("focusFeature", feat, true);

    if (window.matchMedia && window.matchMedia("(max-width: 900px)").matches) {
      const sidebar = $("sidebar");
      if (sidebar && !sidebar.classList.contains("collapsed")) {
        sidebar.classList.add("collapsed");
        const toggleBtn = $("sidebar-toggle");
        if (toggleBtn) toggleBtn.setAttribute("aria-expanded", "false");
        invalidateMapAfterSidebarTransition();
      }
    }
  }

  function renderNotamList(features) {
    const container = $("notam-list");
    if (!container) return;

    container.innerHTML = "";

    if (features.length === 0) {
      const div = document.createElement("div");
      div.className = "empty-state";
      if (state.features.length > 0) {
        div.innerHTML =
          `<div class="empty-state-title">找不到符合條件的通告</div>` +
          `<p class="empty-state-desc">目前篩選條件下無匹配結果，請移除上方篩選標籤或重設條件。</p>`;
      } else if (state.dataset !== "active") {
        div.innerHTML =
          `<div class="empty-state-title">此歸檔月份尚無通告紀錄</div>` +
          `<p class="empty-state-desc">請切換至即時活躍資料或其他歸檔月份檢視。</p>`;
      } else {
        div.innerHTML =
          `<div class="empty-state-title">目前尚無活躍高價值通告</div>` +
          `<p class="empty-state-desc">排程更新後將自動載入最新東亞空域情報，已到期通告會歸檔至歷史月份。</p>`;
      }
      container.appendChild(div);
      return;
    }

    const now = Date.now();
    const frag = document.createDocumentFragment();

    for (const feat of features) {
      const p = feat.properties || {};
      const ts = computeTimeStatus(p, now);
      const gType = feat.geometry && feat.geometry.type ? feat.geometry.type : null;
      const isLine = gType === "LineString" || gType === "MultiLineString";
      const isUnmapped = !feat.geometry;
      const awyNames = Array.isArray(p.airway_names) ? p.airway_names : [];

      const card = document.createElement("article");
      card.className = "notam-card" + (feat.id === state.selectedFeatureId ? " selected" : "");
      card.setAttribute("role", "listitem");
      card.dataset.fid = String(feat.id || "");
      card.tabIndex = 0;

      const awyBadges = awyNames
        .slice(0, 3)
        .map((a) => `<span class="badge badge-airway mono">${escapeHtml(a)}</span>`)
        .join("");
      const moreAwyBadge =
        awyNames.length > 3
          ? `<span class="badge badge-neutral mono">+${awyNames.length - 3}</span>`
          : "";

      const extraBadges = [
        p.is_taiwan_risk ? `<span class="badge badge-p1">台海風險</span>` : "",
        awyBadges,
        moreAwyBadge,
        isUnmapped ? `<span class="badge badge-neutral">純文字</span>` : "",
        !isUnmapped && isLine ? `<span class="badge badge-airway">走廊線</span>` : "",
        p.event_cluster_id
          ? `<span class="badge badge-site mono">${escapeHtml(p.event_cluster_id)}</span>`
          : "",
      ]
        .filter(Boolean)
        .join("");

      const catLabel = cleanCategoryLabel(p);
      const scoreText =
        p.eval_score !== null && p.eval_score !== undefined ? ` · ${p.eval_score}` : "";
      const summary = p.intel_summary || p.description || "無摘要";
      const locLine = p.region_name ? `${p.location || "--"} · ${p.region_name}` : p.location || "--";
      const endLabel = p.is_perm ? "PERM" : formatTwTime(p.end_time_utc);

      card.innerHTML = `
        <div class="card-top">
          <div class="badge-row">
            <span class="badge ${threatBadgeClass(p.threat_level)} mono">${escapeHtml(p.threat_level || "P4")}${escapeHtml(scoreText)}</span>
            ${catLabel ? `<span class="badge badge-neutral">${escapeHtml(catLabel)}</span>` : ""}
            ${extraBadges}
          </div>
          <span class="time-pill ${escapeHtml(ts.key)}">${escapeHtml(ts.label)}</span>
        </div>
        <div class="card-title-row">
          <span class="card-id mono">${escapeHtml(p.notam_id || feat.id || "--")}</span>
          <span class="card-loc">${escapeHtml(locLine)}</span>
        </div>
        <p class="card-summary">${escapeHtml(summary)}</p>
        <div class="card-meta-footer">
          <span class="mono">${escapeHtml(p.lower_limit || "SFC")} – ${escapeHtml(p.upper_limit || "UNL")}</span>
          <span>${escapeHtml(formatTwTime(p.start_time_utc))} → ${escapeHtml(endLabel)}</span>
        </div>
      `;

      card.addEventListener("click", () => selectFeatureFromList(feat));
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          selectFeatureFromList(feat);
        }
      });

      frag.appendChild(card);
    }

    container.appendChild(frag);
  }

  function renderEventsPanel() {
    const evContainer = $("event-list");
    if (evContainer) {
      evContainer.innerHTML = "";

      if (state.events.length === 0) {
        evContainer.innerHTML =
          `<div class="empty-state">` +
          `<div class="empty-state-title">暫無關聯事件群集</div>` +
          `<p class="empty-state-desc">當同一時段出現多條關閉航路、火箭殘骸落區或軍事管制區時，系統會自動聚類並比對 Launch Library 2 任務。</p>` +
          `</div>`;
      } else {
        const frag = document.createDocumentFragment();
        for (const ev of state.events) {
          if (!ev || typeof ev !== "object") continue;
          const card = document.createElement("article");
          card.className = "event-card" + (ev.event_id === state.selectedEventId ? " selected" : "");
          card.setAttribute("role", "listitem");
          card.dataset.eventId = String(ev.event_id || "");
          card.tabIndex = 0;

          const conf = String(ev.confidence || "low").toLowerCase();
          const confClass = conf === "high" ? "badge-p1" : conf === "medium" ? "badge-p2" : "badge-neutral";
          const awyBadges = (Array.isArray(ev.airways_affected) ? ev.airways_affected : [])
            .map((a) => `<span class="badge badge-airway mono">${escapeHtml(a)}</span>`)
            .join("");

          const siteName = ev.candidate_launch_site?.name_zh || ev.candidate_launch_site?.name || "未定發射場";
          const azText = ev.inferred_azimuth_deg != null ? ` · ${ev.inferred_azimuth_deg}°` : "";
          const timeRange =
            ev.window_start_utc || ev.window_end_utc
              ? `${formatTwTime(ev.window_start_utc)} → ${formatTwTime(ev.window_end_utc)}`
              : "";
          const matchedLaunchName = ev.matched_launch?.name || "";

          card.innerHTML = `
            <div class="card-top">
              <div class="badge-row">
                <span class="badge ${confClass}">信心 ${escapeHtml(conf.toUpperCase())}</span>
                <span class="badge badge-neutral mono">${escapeHtml(ev.event_id || "--")}</span>
                ${awyBadges}
              </div>
            </div>
            <div class="card-title-row">
              <span class="card-id">${escapeHtml(ev.inferred_type_label || ev.inferred_type || "關聯事件")}</span>
            </div>
            ${matchedLaunchName ? `<div class="card-loc" style="margin-bottom:4px">關聯發射：${escapeHtml(matchedLaunchName)}</div>` : ""}
            <p class="card-summary">${escapeHtml(ev.summary_zh || "")}</p>
            ${timeRange ? `<div class="card-loc mono" style="font-size:11px;margin-top:4px">${escapeHtml(timeRange)}</div>` : ""}
            <div class="card-meta-footer">
              <span>${escapeHtml(siteName)}${escapeHtml(azText)}</span>
              <span class="mono">${escapeHtml(ev.notam_count ?? (ev.feature_ids || []).length)} NOTAM</span>
            </div>
          `;

          const onSelect = () => {
            state.selectedEventId = ev.event_id || null;
            highlightEventCard(state.selectedEventId, false);
            callMap("focusEvent", ev);
          };
          card.addEventListener("click", onSelect);
          card.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onSelect();
            }
          });

          frag.appendChild(card);
        }
        evContainer.appendChild(frag);
      }
    }

    const launchesCountEl = $("launches-count");
    if (launchesCountEl) launchesCountEl.textContent = String(state.launches.length);

    const launchList = $("launch-list");
    if (launchList) {
      launchList.innerHTML = "";
      if (state.launches.length === 0) {
        const empty = document.createElement("div");
        empty.className = "launch-item";
        empty.style.color = "var(--text-muted)";
        empty.textContent = "尚無快取的公開發射任務（將於下次排程同步 Launch Library 2）。";
        launchList.appendChild(empty);
      } else {
        const frag = document.createDocumentFragment();
        for (const ln of state.launches.slice(0, 15)) {
          if (!ln || typeof ln !== "object") continue;
          const div = document.createElement("div");
          div.className = "launch-item";

          const safeHref = sanitizeUrl(ln.url);
          const titleHtml = safeHref
            ? `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(ln.name || "未命名任務")}</a>`
            : escapeHtml(ln.name || "未命名任務");
          const metaLeft = [ln.status, ln.location_name || ln.pad_name || ln.provider]
            .filter(Boolean)
            .join(" · ");

          div.innerHTML = `
            <div class="launch-item-title">${titleHtml}</div>
            <div class="launch-item-meta">
              <span>${escapeHtml(metaLeft)}</span>
              <span class="mono">${escapeHtml(formatTwTime(ln.net))}</span>
            </div>
          `;
          frag.appendChild(div);
        }
        launchList.appendChild(frag);
      }
    }
  }

  function renderAll() {
    const filtered = getFilteredFeatures();
    lastFilteredFeatures = filtered;

    const activeEntries = getActiveFilterEntries();

    const countLabel = $("result-count-label");
    if (countLabel) {
      countLabel.textContent = `顯示 ${filtered.length} / ${state.features.length} 筆通告`;
    }

    const resetBtn = $("reset-filters-btn");
    if (resetBtn) {
      const noFilters = activeEntries.length === 0;
      resetBtn.hidden = noFilters;
      resetBtn.classList.toggle("hidden", noFilters);
    }

    renderActiveFilterTags(activeEntries);
    renderNotamList(filtered);
    callMap("renderFeatures", filtered, state.selectedFeatureId);
  }

  function switchTab(tab) {
    const isNotams = tab === "notams";
    const tabNotams = $("tab-notams");
    const tabEvents = $("tab-events");
    const panelNotams = $("panel-notams");
    const panelEvents = $("panel-events");

    if (tabNotams) {
      tabNotams.classList.toggle("active", isNotams);
      tabNotams.setAttribute("aria-selected", String(isNotams));
    }
    if (tabEvents) {
      tabEvents.classList.toggle("active", !isNotams);
      tabEvents.setAttribute("aria-selected", String(!isNotams));
    }
    if (panelNotams) {
      panelNotams.hidden = !isNotams;
      panelNotams.classList.toggle("active", isNotams);
    }
    if (panelEvents) {
      panelEvents.hidden = isNotams;
      panelEvents.classList.toggle("active", !isNotams);
    }
  }

  async function switchDataset(value) {
    const target = value === "active" ? "active" : String(value || "").trim();
    if (target !== "active" && !SAFE_ARCHIVE_FILE_RE.test(target)) {
      callMap("showToast", "無效的資料集名稱");
      populateDatasetSelect();
      return;
    }

    const url =
      target === "active"
        ? "./data/notams.geojson"
        : `./data/archive/${encodeURIComponent(target)}`;

    try {
      const data = await fetchJson(url);
      state.dataset = target;
      state.selectedFeatureId = null;
      state.selectedEventId = null;
      state.datasetMetadata = data && data.metadata ? data.metadata : null;
      state.features = data && Array.isArray(data.features) ? data.features : [];

      callMap("closeDetail");
      callMap("clearEventOverlay");
      highlightEventCard(null, false);

      populateFirSelect();
      updateMetrics();
      renderAll();
      callMap("fitIfOutOfView", lastFilteredFeatures);
      callMap(
        "showToast",
        target === "active" ? "已切換至即時活躍資料" : `已載入歸檔資料 (${target})`
      );
    } catch (err) {
      console.error("Failed switching dataset:", err);
      const sel = $("dataset-select");
      if (sel) sel.value = state.dataset;
      callMap("showToast", "載入資料集失敗");
    }
  }

  async function loadInitialData() {
    const [notamsRes, metaRes, archiveRes, eventsRes, launchesRes, sitesRes] =
      await Promise.allSettled([
        fetchJson("./data/notams.geojson"),
        fetchJson("./data/meta.json"),
        fetchJson("./data/archive/index.json"),
        fetchJson("./data/events.json"),
        fetchJson("./data/launches.json"),
        fetchJson("./data/launch_sites.json"),
      ]);

    if (notamsRes.status === "fulfilled" && notamsRes.value) {
      state.datasetMetadata = notamsRes.value.metadata || null;
      state.features = Array.isArray(notamsRes.value.features) ? notamsRes.value.features : [];
    } else {
      console.warn("Failed loading notams.geojson:", notamsRes.reason);
      state.features = [];
    }

    if (metaRes.status === "fulfilled" && metaRes.value && typeof metaRes.value === "object") {
      state.meta = metaRes.value;
    } else if (metaRes.status === "rejected") {
      console.warn("meta.json unavailable, falling back to GeoJSON metadata:", metaRes.reason);
    }

    let archiveMonths = [];
    if (archiveRes.status === "fulfilled" && archiveRes.value) {
      archiveMonths = normalizeArchiveList(archiveRes.value.months);
    }
    if (archiveMonths.length === 0 && state.meta && Array.isArray(state.meta.archive_months)) {
      archiveMonths = normalizeArchiveList(state.meta.archive_months);
    }
    state.archiveIndex = archiveMonths;

    if (eventsRes.status === "fulfilled" && eventsRes.value) {
      state.events = Array.isArray(eventsRes.value.events) ? eventsRes.value.events : [];
    } else {
      state.events = [];
    }

    if (launchesRes.status === "fulfilled" && launchesRes.value) {
      state.launches = Array.isArray(launchesRes.value.launches) ? launchesRes.value.launches : [];
    } else {
      state.launches = [];
    }

    if (sitesRes.status === "fulfilled" && sitesRes.value) {
      state.launchSites = Array.isArray(sitesRes.value.sites) ? sitesRes.value.sites : [];
      callMap("renderSpaceports", state.launchSites);
    } else {
      state.launchSites = [];
    }

    populateDatasetSelect();
    populateFirSelect();
    syncFilterControls();
    updateMetrics();
    renderEventsPanel();
    renderAll();
    callMap("fitIfOutOfView", lastFilteredFeatures);
  }

  function bindChipGroup(containerId, dataAttr, stateKey) {
    const group = $(containerId);
    if (!group) return;
    group.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn || !group.contains(btn)) return;
      const val = btn.dataset[dataAttr];
      if (val === undefined) return;
      state.filters[stateKey] = val;
      syncChipGroup(containerId, dataAttr, val);
      renderAll();
    });
  }

  function bindEvents() {
    const sidebarToggle = $("sidebar-toggle");
    if (sidebarToggle) {
      sidebarToggle.addEventListener("click", () => {
        const sidebar = $("sidebar");
        if (!sidebar) return;
        const collapsed = sidebar.classList.toggle("collapsed");
        sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
        invalidateMapAfterSidebarTransition();
      });
    }

    const tabNotams = $("tab-notams");
    if (tabNotams) tabNotams.addEventListener("click", () => switchTab("notams"));

    const tabEvents = $("tab-events");
    if (tabEvents) tabEvents.addEventListener("click", () => switchTab("events"));

    const searchInput = $("search-input");
    if (searchInput) {
      searchInput.addEventListener("input", (e) => {
        const val = e.target.value || "";
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          state.filters.query = val;
          renderAll();
        }, 90);
      });
    }

    const firSelect = $("fir-select");
    if (firSelect) {
      firSelect.addEventListener("change", (e) => {
        state.filters.fir = e.target.value || "ALL";
        renderAll();
        if (state.filters.fir !== "ALL") {
          callMap("fitToFeatures", lastFilteredFeatures, true);
        }
      });
    }

    const datasetSelect = $("dataset-select");
    if (datasetSelect) {
      datasetSelect.addEventListener("change", (e) => switchDataset(e.target.value));
    }

    bindChipGroup("time-window-chips", "window", "timeWindow");
    bindChipGroup("threat-chips", "threat", "threat");
    bindChipGroup("category-chips", "cat", "category");
    bindChipGroup("geom-chips", "geom", "geom");

    const resetBtn = $("reset-filters-btn");
    if (resetBtn) {
      resetBtn.addEventListener("click", resetAllFilters);
    }

    const clearEventBtn = $("clear-event-btn");
    if (clearEventBtn) {
      clearEventBtn.addEventListener("click", () => {
        state.selectedEventId = null;
        highlightEventCard(null, false);
      });
    }

    callMap("onFeatureSelect", (featureId) => {
      state.selectedFeatureId = featureId || null;
      highlightNotamCard(state.selectedFeatureId, Boolean(state.selectedFeatureId));
    });

    callMap("onJumpToEvent", (eventId) => {
      switchTab("events");
      const ev = state.events.find((item) => item && item.event_id === eventId);
      if (ev) {
        state.selectedEventId = ev.event_id;
        highlightEventCard(ev.event_id, true);
        callMap("focusEvent", ev);
      } else {
        callMap("showToast", eventId ? `找不到關聯事件 ${eventId}` : "找不到關聯事件");
      }
    });
  }

  function boot() {
    bindEvents();
    loadInitialData();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }

  // Optional debug inspection hook (read-only copy)
  window.NotamFilter = {
    getFilteredCount: () => lastFilteredFeatures.length,
    resetFilters: resetAllFilters,
  };
})();
