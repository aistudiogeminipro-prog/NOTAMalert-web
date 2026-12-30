/* NOTAMalert — Interactive Aviation Map, Collision-Free Label Engine & 5Ws/1H Detail Drawer */
(function () {
  "use strict";

  const DEFAULT_CENTER = [25.2, 120.5];
  const DEFAULT_ZOOM = 6;
  const THEME_STORAGE_KEY = "notamalert-theme";

  const THREAT_COLORS = {
    P1: { fill: "#DC2626", stroke: "#991B1B", airway: "#DC2626", label: "P1 極高威脅" },
    P2: { fill: "#EA580C", stroke: "#9A3412", airway: "#0284C7", label: "P2 高威脅" },
    P3: { fill: "#EAB308", stroke: "#A16207", airway: "#0284C7", label: "P3 中等威脅" },
    P4: { fill: "#64748B", stroke: "#334155", airway: "#64748B", label: "P4 低威脅" },
  };

  const THREAT_RANK = { P1: 4, P2: 3, P3: 2, P4: 1 };

  const GEOM_SOURCE_LABELS = {
    e_polygon: "電報多邊形座標 (E項)",
    q_circle: "Q項半徑圓域",
    e_airway_coords: "電報航路座標",
    navdata_airway_segment: "航路資料庫區段",
    navdata_waypoint_line: "航點連線解析",
    navdata_offset_line: "航點方位距離推算",
    navdata_airway_full: "完整航路幾何",
    none: "無空間幾何",
  };

  const SITE_TYPE_LABELS = {
    spaceport: "陸基航太發射場",
    sea_launch: "海上發射場／母港",
    test_range: "飛彈／航太測評靶場",
  };

  const SITE_STATUS_META = {
    operational: { label: "營運中", markerClass: "", badgeClass: "site-popup-status-op", zIndexOffset: 20 },
    under_construction: { label: "建設中", markerClass: "is-building", badgeClass: "site-popup-status-building", zIndexOffset: 10 },
    planned: { label: "規劃評估中", markerClass: "is-planned", badgeClass: "site-popup-status-planned", zIndexOffset: 0 },
  };

  /* ------------------------------------------------------------------ */
  /* State                                                              */
  /* ------------------------------------------------------------------ */
  const state = {
    map: null,
    tileLayer: null,
    featureLayerGroup: null,
    waypointLayerGroup: null,
    spaceportLayerGroup: null,
    eventLayerGroup: null,
    leaderLayerGroup: null,
    labelLayerGroup: null,
    leaderRenderer: null,
    renderedFeatures: [],
    renderedById: new Map(),
    layerById: new Map(),
    selectedFeatureId: null,
    selectedFeature: null,
    stackedFeatures: [],
    stackedIndex: 0,
    drawerTab: "brief",
    showSpaceports: true,
    showLabels: true,
    cachedSites: [],
    activeEvent: null,
    labelRafId: null,
    toastTimer: null,
    featureSelectCbs: [],
    jumpToEventCbs: [],
  };

  /* ------------------------------------------------------------------ */
  /* Utility & Security Helpers                                         */
  /* ------------------------------------------------------------------ */
  function escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatInlineMarkdownSafe(value) {
    const escaped = escapeHtml(value);
    return escaped
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\*([^*\n]+)\*/g, "<strong>$1</strong>");
  }

  function isLineGeometry(geom) {
    return Boolean(geom && (geom.type === "LineString" || geom.type === "MultiLineString"));
  }

  function isPolygonGeometry(geom) {
    return Boolean(geom && (geom.type === "Polygon" || geom.type === "MultiPolygon"));
  }

  function getThreatPalette(props) {
    const level = (props && props.threat_level) || "P4";
    return THREAT_COLORS[level] || THREAT_COLORS.P4;
  }

  function getThreatScore(props) {
    const s = Number(props && props.eval_score);
    return Number.isFinite(s) ? s : 0;
  }

  function getFeatureId(feature) {
    if (!feature) return "";
    return String(feature.id || (feature.properties && feature.properties.feature_id) || "");
  }

  function formatNumber(n, digits) {
    const num = Number(n);
    if (!Number.isFinite(num)) return "";
    return num.toLocaleString("en-US", {
      minimumFractionDigits: digits || 0,
      maximumFractionDigits: digits || 0,
    });
  }

  function formatTimeStatus(props) {
    const code = String((props && props.status_code) || "").toUpperCase();
    const archivedReason = (props && props.archived_reason) || "";
    if (code === "NOTAMC" || archivedReason === "cancelled") {
      return { text: "已取消", cls: "status-cancelled" };
    }
    if (archivedReason === "replaced") {
      return { text: "已被取代", cls: "status-muted" };
    }
    const now = Date.now();
    const startMs = props && props.start_time_utc ? Date.parse(props.start_time_utc) : NaN;
    const endMs = props && props.end_time_utc ? Date.parse(props.end_time_utc) : NaN;
    const hasStart = Number.isFinite(startMs);
    const hasEnd = Number.isFinite(endMs);
    const isPerm = Boolean(props && props.is_perm);

    if (isPerm && (!hasStart || startMs <= now)) {
      return { text: "永久生效", cls: "status-perm" };
    }
    if (hasEnd && endMs < now) {
      return { text: "已結束", cls: "status-ended" };
    }
    if (hasStart && startMs > now) {
      return { text: "即將生效", cls: "status-upcoming" };
    }
    if (hasStart || hasEnd) {
      return { text: "生效中", cls: "status-active" };
    }
    return { text: props && props.status_label ? props.status_label : "狀態未明", cls: "status-muted" };
  }

  function getApproxAreaMetric(feature) {
    const props = (feature && feature.properties) || {};
    const area = props.spatial_metrics && Number(props.spatial_metrics.area_km2);
    if (Number.isFinite(area) && area > 0) return area;
    const bbox = feature && feature.bbox;
    if (Array.isArray(bbox) && bbox.length === 4) {
      const dx = Math.abs(bbox[2] - bbox[0]);
      const dy = Math.abs(bbox[3] - bbox[1]);
      return dx * dy * 10000;
    }
    return Number.MAX_SAFE_INTEGER;
  }

  /* ------------------------------------------------------------------ */
  /* Geometry Helpers (Hit Testing, Anchors, Distance)                  */
  /* ------------------------------------------------------------------ */
  function pointInRing(lon, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0];
      const yi = ring[i][1];
      const xj = ring[j][0];
      const yj = ring[j][1];
      const intersect =
        yi > lat !== yj > lat &&
        lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function pointInPolygonCoords(lon, lat, polyCoords) {
    if (!Array.isArray(polyCoords) || polyCoords.length === 0) return false;
    if (!pointInRing(lon, lat, polyCoords[0])) return false;
    for (let h = 1; h < polyCoords.length; h++) {
      if (pointInRing(lon, lat, polyCoords[h])) return false;
    }
    return true;
  }

  function pointInFeatureGeometry(latlng, feature) {
    const geom = feature && feature.geometry;
    if (!geom || !isPolygonGeometry(geom)) return false;
    const lon = latlng.lng;
    const lat = latlng.lat;
    const bbox = feature.bbox;
    if (Array.isArray(bbox) && bbox.length === 4) {
      const pad = 0.01;
      if (lon < bbox[0] - pad || lon > bbox[2] + pad || lat < bbox[1] - pad || lat > bbox[3] + pad) {
        return false;
      }
    }
    if (geom.type === "Polygon") {
      return pointInPolygonCoords(lon, lat, geom.coordinates);
    }
    if (geom.type === "MultiPolygon") {
      return geom.coordinates.some((poly) => pointInPolygonCoords(lon, lat, poly));
    }
    return false;
  }

  function distPointToSegmentPx(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(px - x1, py - y1);
    let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  function lineDistancePx(clickPt, feature) {
    const geom = feature && feature.geometry;
    if (!geom || !isLineGeometry(geom) || !state.map) return Infinity;
    const lines = geom.type === "LineString" ? [geom.coordinates] : geom.coordinates;
    let best = Infinity;
    for (const line of lines) {
      if (!Array.isArray(line) || line.length < 2) continue;
      for (let i = 0; i < line.length - 1; i++) {
        const p1 = state.map.latLngToContainerPoint([line[i][1], line[i][0]]);
        const p2 = state.map.latLngToContainerPoint([line[i + 1][1], line[i + 1][0]]);
        const d = distPointToSegmentPx(clickPt.x, clickPt.y, p1.x, p1.y, p2.x, p2.y);
        if (d < best) best = d;
      }
    }
    return best;
  }

  function findFeaturesAtLatLng(latlng) {
    if (!state.map || !latlng) return [];
    const clickPt = state.map.latLngToContainerPoint(latlng);
    const hits = [];
    for (const feat of state.renderedFeatures) {
      const geom = feat && feat.geometry;
      if (!geom) continue;
      if (isPolygonGeometry(geom)) {
        if (pointInFeatureGeometry(latlng, feat)) {
          hits.push({ feat, kind: "polygon" });
        }
      } else if (isLineGeometry(geom)) {
        if (lineDistancePx(clickPt, feat) <= 12) {
          hits.push({ feat, kind: "line" });
        }
      }
    }
    hits.sort((a, b) => {
      const pa = a.feat.properties || {};
      const pb = b.feat.properties || {};
      const scoreDiff = getThreatScore(pb) - getThreatScore(pa);
      if (scoreDiff !== 0) return scoreDiff;
      const rankDiff = (THREAT_RANK[pb.threat_level] || 0) - (THREAT_RANK[pa.threat_level] || 0);
      if (rankDiff !== 0) return rankDiff;
      if (a.kind === "line" && b.kind === "polygon") return -1;
      if (a.kind === "polygon" && b.kind === "line") return 1;
      return getApproxAreaMetric(a.feat) - getApproxAreaMetric(b.feat);
    });
    return hits.map((h) => h.feat);
  }

  function extractOuterVertices(geom) {
    const pts = [];
    if (!geom) return pts;
    if (geom.type === "Polygon") {
      if (Array.isArray(geom.coordinates[0])) {
        for (const c of geom.coordinates[0]) pts.push(c);
      }
    } else if (geom.type === "MultiPolygon") {
      for (const poly of geom.coordinates) {
        if (Array.isArray(poly[0])) {
          for (const c of poly[0]) pts.push(c);
        }
      }
    }
    return pts;
  }

  function extractLineArrays(geom) {
    if (!geom) return [];
    if (geom.type === "LineString") return [geom.coordinates];
    if (geom.type === "MultiLineString") return geom.coordinates;
    return [];
  }

  function getFeatureLatLngBounds(feature) {
    const geom = feature && feature.geometry;
    if (!geom) return null;
    if (Array.isArray(feature.bbox) && feature.bbox.length === 4) {
      const [minLon, minLat, maxLon, maxLat] = feature.bbox;
      return L.latLngBounds([minLat, minLon], [maxLat, maxLon]);
    }
    try {
      return L.geoJSON(geom).getBounds();
    } catch (_) {
      return null;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 2D Pixel Bounding-Box Collision-Free Label Engine                  */
  /* ------------------------------------------------------------------ */
  function estimateTextWidthPx(text, isCompact) {
    const str = String(text || "");
    const asciiW = isCompact ? 6.2 : 6.8;
    const cjkW = isCompact ? 10.5 : 11.8;
    let w = 0;
    for (let i = 0; i < str.length; i++) {
      w += str.charCodeAt(i) > 127 ? cjkW : asciiW;
    }
    return Math.ceil(w);
  }

  function estimatePillSize(text, variant) {
    if (variant === "waypoint") {
      return { w: Math.max(36, estimateTextWidthPx(text, true) + 12), h: 17 };
    }
    if (variant === "airway") {
      return { w: Math.max(42, estimateTextWidthPx(text, false) + 18), h: 20 };
    }
    // polygon callout pill
    return { w: Math.max(58, estimateTextWidthPx(text, false) + 18), h: 22 };
  }

  function rectsOverlap(a, b, pad) {
    const p = pad || 0;
    return !(
      a.x2 + p <= b.x1 ||
      b.x2 + p <= a.x1 ||
      a.y2 + p <= b.y1 ||
      b.y2 + p <= a.y1
    );
  }

  function isInsideViewport(r, vw, vh, margin) {
    const m = margin === undefined ? 6 : margin;
    return r.x1 >= m && r.y1 >= m && r.x2 <= vw - m && r.y2 <= vh - m;
  }

  function nearestPointOnRectToPoint(rect, px, py) {
    const cx = Math.max(rect.x1, Math.min(rect.x2, px));
    const cy = Math.max(rect.y1, Math.min(rect.y2, py));
    return { x: cx, y: cy };
  }

  function getPolygonScreenMetrics(feature) {
    const verts = extractOuterVertices(feature.geometry);
    if (!verts.length) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const screenVerts = [];
    for (const c of verts) {
      const pt = state.map.latLngToContainerPoint([c[1], c[0]]);
      screenVerts.push({ x: pt.x, y: pt.y, lon: c[0], lat: c[1] });
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
    return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY, screenVerts };
  }

  function getAirwayMidAnchor(feature) {
    const lines = extractLineArrays(feature.geometry);
    let bestSeg = null;
    let bestLen = -1;
    for (const line of lines) {
      if (!Array.isArray(line) || line.length < 2) continue;
      for (let i = 0; i < line.length - 1; i++) {
        const p1 = state.map.latLngToContainerPoint([line[i][1], line[i][0]]);
        const p2 = state.map.latLngToContainerPoint([line[i + 1][1], line[i + 1][0]]);
        const len = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        if (len > bestLen) {
          bestLen = len;
          bestSeg = { p1, p2, c1: line[i], c2: line[i + 1] };
        }
      }
    }
    if (!bestSeg) return null;
    const midPt = {
      x: (bestSeg.p1.x + bestSeg.p2.x) * 0.5,
      y: (bestSeg.p1.y + bestSeg.p2.y) * 0.5,
    };
    const midLatLng = state.map.containerPointToLatLng([midPt.x, midPt.y]);
    const dx = bestSeg.p2.x - bestSeg.p1.x;
    const dy = bestSeg.p2.y - bestSeg.p1.y;
    const len = Math.hypot(dx, dy) || 1;
    return { midPt, midLatLng, nx: -dy / len, ny: dx / len };
  }

  function buildPolygonLabelText(props) {
    const lvl = (props && props.threat_level) || "P4";
    const nid = (props && props.notam_id) || "";
    return `${lvl} ${nid}`.trim();
  }

  function buildAirwayLabelText(props) {
    const names = Array.isArray(props && props.airway_names)
      ? props.airway_names.filter(Boolean)
      : [];
    if (names.length > 0) {
      if (names.length <= 2) return names.join(", ");
      return `${names.slice(0, 2).join(", ")} +${names.length - 2}`;
    }
    const closures = Array.isArray(props && props.airway_closures) ? props.airway_closures : [];
    const fromClosures = [...new Set(closures.map((c) => c && c.airway).filter(Boolean))];
    if (fromClosures.length > 0) {
      return fromClosures.length <= 2
        ? fromClosures.join(", ")
        : `${fromClosures.slice(0, 2).join(", ")} +${fromClosures.length - 2}`;
    }
    return `${props.threat_level || "P3"} ${props.notam_id || ""}`.trim();
  }

  function collectUniqueWaypoints(features, selectedId) {
    const byKey = new Map();
    for (const feat of features) {
      const props = feat.properties || {};
      const closures = Array.isArray(props.airway_closures) ? props.airway_closures : [];
      const fid = getFeatureId(feat);
      const isSelected = Boolean(selectedId && fid === selectedId);
      const score = getThreatScore(props);
      const palette = getThreatPalette(props);
      for (const seg of closures) {
        if (!seg) continue;
        const endpoints = new Set(
          [seg.from_fix, seg.to_fix].filter(Boolean).map((s) => String(s).toUpperCase())
        );
        const coords = Array.isArray(seg.waypoint_coords) ? seg.waypoint_coords : [];
        for (const wp of coords) {
          if (!wp || !wp.ident || !Number.isFinite(Number(wp.lat)) || !Number.isFinite(Number(wp.lon))) {
            continue;
          }
          const ident = String(wp.ident).toUpperCase();
          const lat = Number(wp.lat);
          const lon = Number(wp.lon);
          const key = `${ident}_${lat.toFixed(3)}_${lon.toFixed(3)}`;
          const isEndpoint = endpoints.has(ident);
          const existing = byKey.get(key);
          if (!existing) {
            byKey.set(key, {
              ident,
              lat,
              lon,
              color: palette.airway,
              score,
              isSelected,
              isEndpoint,
              feature: feat,
            });
          } else {
            existing.isSelected = existing.isSelected || isSelected;
            existing.isEndpoint = existing.isEndpoint || isEndpoint;
            if (score > existing.score) {
              existing.score = score;
              existing.color = palette.airway;
              existing.feature = feat;
            }
          }
        }
      }
    }
    return Array.from(byKey.values());
  }

  function placeNonOverlappingLabels(features, selectedId) {
    if (!state.map || !state.labelLayerGroup || !state.leaderLayerGroup) return;
    state.labelLayerGroup.clearLayers();
    state.leaderLayerGroup.clearLayers();

    if (!state.showLabels || !Array.isArray(features) || features.length === 0) return;

    const size = state.map.getSize();
    const vw = size.x;
    const vh = size.y;
    if (vw <= 0 || vh <= 0) return;

    const placedRects = [];
    const corePolyBoxes = [];
    const polyMetricsMap = new Map();

    // Reserve visible floating UI overlays (#detail-drawer, #map-legend, .map-controls)
    const mapContainer = state.map.getContainer();
    const mapRect = mapContainer && mapContainer.getBoundingClientRect ? mapContainer.getBoundingClientRect() : null;
    if (mapRect) {
      const overlaySpecs = [
        { selector: "#detail-drawer", pad: 8 },
        { selector: "#map-legend", pad: 6 },
        { selector: ".map-controls", pad: 6 },
      ];
      for (const spec of overlaySpecs) {
        const el = document.querySelector(spec.selector);
        if (!el || el.hidden || el.classList.contains("hidden")) continue;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        placedRects.push({
          x1: r.left - mapRect.left - spec.pad,
          y1: r.top - mapRect.top - spec.pad,
          x2: r.right - mapRect.left + spec.pad,
          y2: r.bottom - mapRect.top + spec.pad,
          kind: "ui-overlay",
        });
      }
    }

    // Reserve core bounding boxes for non-giant polygons so labels do not occlude neighboring zones
    for (const feat of features) {
      if (!isPolygonGeometry(feat.geometry)) continue;
      const fid = getFeatureId(feat);
      const m = getPolygonScreenMetrics(feat);
      if (!m) continue;
      polyMetricsMap.set(fid, m);
      if (m.maxX < -20 || m.minX > vw + 20 || m.maxY < -20 || m.minY > vh + 20) continue;
      const isGiant = m.w > vw * 0.45 && m.h > vh * 0.45;
      if (!isGiant) {
        corePolyBoxes.push({
          fid,
          rect: { x1: m.minX, y1: m.minY, x2: m.maxX, y2: m.maxY },
        });
      }
    }

    // Reserve small boxes around visible waypoint dots so text badges don't sit on neighbor dots
    const uniqueWps = collectUniqueWaypoints(features, selectedId);
    const wpScreenList = [];
    for (const wp of uniqueWps) {
      const pt = state.map.latLngToContainerPoint([wp.lat, wp.lon]);
      if (pt.x < -10 || pt.x > vw + 10 || pt.y < -10 || pt.y > vh + 10) continue;
      wpScreenList.push({ wp, pt });
      placedRects.push({
        x1: pt.x - 5,
        y1: pt.y - 5,
        x2: pt.x + 5,
        y2: pt.y + 5,
        kind: "wp-dot",
      });
    }

    const collidesWithOtherPolys = (cand, ownFid) => {
      for (const box of corePolyBoxes) {
        if (box.fid === ownFid) continue;
        if (rectsOverlap(cand, box.rect, 3)) return true;
      }
      return false;
    };

    const collidesWithLabels = (cand, pad) => {
      for (const r of placedRects) {
        if (rectsOverlap(cand, r, pad)) return true;
      }
      return false;
    };

    // Sort polygon & airway features: selected first, then threat score desc, then smaller area first
    const sortedFeatures = features.slice().sort((a, b) => {
      const aSel = selectedId && getFeatureId(a) === selectedId ? 1 : 0;
      const bSel = selectedId && getFeatureId(b) === selectedId ? 1 : 0;
      if (aSel !== bSel) return bSel - aSel;
      const pa = a.properties || {};
      const pb = b.properties || {};
      const scoreDiff = getThreatScore(pb) - getThreatScore(pa);
      if (scoreDiff !== 0) return scoreDiff;
      const rankDiff = (THREAT_RANK[pb.threat_level] || 0) - (THREAT_RANK[pa.threat_level] || 0);
      if (rankDiff !== 0) return rankDiff;
      const twDiff = (pb.is_taiwan_risk ? 1 : 0) - (pa.is_taiwan_risk ? 1 : 0);
      if (twDiff !== 0) return twDiff;
      return getApproxAreaMetric(a) - getApproxAreaMetric(b);
    });

    const addLeaderLine = (anchorLatLng, labelEdgePt, color, isSelected) => {
      const edgeLatLng = state.map.containerPointToLatLng([labelEdgePt.x, labelEdgePt.y]);
      L.polyline([anchorLatLng, edgeLatLng], {
        pane: "leaderPane",
        renderer: state.leaderRenderer,
        color: color,
        weight: isSelected ? 1.8 : 1.15,
        opacity: isSelected ? 0.92 : 0.72,
        dashArray: isSelected ? null : "2 2",
        interactive: false,
      }).addTo(state.leaderLayerGroup);
    };

    // Step 1: Place Polygon & Airway Callout Pills
    for (const feat of sortedFeatures) {
      const geom = feat.geometry;
      if (!geom) continue;
      const fid = getFeatureId(feat);
      const props = feat.properties || {};
      const isSelected = Boolean(selectedId && fid === selectedId);
      const palette = getThreatPalette(props);
      const lvl = props.threat_level || "P4";

      if (isPolygonGeometry(geom)) {
        const m = polyMetricsMap.get(fid);
        if (!m) continue;
        if (m.maxX < 0 || m.minX > vw || m.maxY < 0 || m.minY > vh) continue;

        const text = buildPolygonLabelText(props);
        const { w, h } = estimatePillSize(text, "polygon");
        const cx = (m.minX + m.maxX) * 0.5;
        const cy = (m.minY + m.maxY) * 0.5;

        const candidates = [];
        const rings = isSelected || lvl === "P1" || lvl === "P2" ? [10, 28] : [10, 22];
        for (const off of rings) {
          candidates.push(
            { x1: m.maxX + off, y1: m.minY - h - off * 0.7 }, // top-right
            { x1: cx - w / 2, y1: m.minY - h - off }, // top-center
            { x1: m.maxX + off, y1: cy - h / 2 }, // right
            { x1: cx - w / 2, y1: m.maxY + off }, // bottom-center
            { x1: m.minX - w - off, y1: cy - h / 2 }, // left
            { x1: m.minX - w - off, y1: m.maxY + off * 0.7 }, // bottom-left
            { x1: m.maxX + off, y1: m.maxY + off * 0.7 }, // bottom-right
            { x1: m.minX - w - off, y1: m.minY - h - off * 0.7 } // top-left
          );
        }

        let chosen = null;
        for (const c of candidates) {
          const rect = { x1: c.x1, y1: c.y1, x2: c.x1 + w, y2: c.y1 + h };
          if (!isInsideViewport(rect, vw, vh, 8)) continue;
          if (collidesWithLabels(rect, 4)) continue;
          if (collidesWithOtherPolys(rect, fid)) continue;
          chosen = rect;
          break;
        }

        // If polygon fills almost the entire viewport, keep selected badge anchored near top-center inside view
        if (!chosen && isSelected && m.w > vw * 0.6 && m.h > vh * 0.6) {
          const fallbackRect = { x1: vw / 2 - w / 2, y1: 68, x2: vw / 2 + w / 2, y2: 68 + h };
          if (isInsideViewport(fallbackRect, vw, vh, 8) && !collidesWithLabels(fallbackRect, 2)) {
            chosen = fallbackRect;
          }
        }

        if (!chosen) continue;
        placedRects.push(chosen);

        // Anchor leader line to the nearest actual polygon vertex to the label center
        const lcx = (chosen.x1 + chosen.x2) * 0.5;
        const lcy = (chosen.y1 + chosen.y2) * 0.5;
        let bestVert = m.screenVerts[0];
        let bestDist = Infinity;
        for (const v of m.screenVerts) {
          const d = Math.hypot(v.x - lcx, v.y - lcy);
          if (d < bestDist) {
            bestDist = d;
            bestVert = v;
          }
        }
        const edgePt = nearestPointOnRectToPoint(chosen, bestVert.x, bestVert.y);
        addLeaderLine([bestVert.lat, bestVert.lon], edgePt, palette.stroke, isSelected);

        const topLeftLatLng = state.map.containerPointToLatLng([chosen.x1, chosen.y1]);
        const icon = L.divIcon({
          className: "map-label-icon",
          iconSize: [w, h],
          iconAnchor: [0, 0],
          html: `<div class="map-pill map-pill-${escapeHtml(lvl.toLowerCase())}${isSelected ? " is-selected" : ""}" style="--pill-accent:${escapeHtml(palette.fill)};">${escapeHtml(text)}</div>`,
        });
        const marker = L.marker(topLeftLatLng, {
          pane: "labelPane",
          icon,
          zIndexOffset: isSelected ? 500 : getThreatScore(props) * 10,
        });
        marker.on("click", (ev) => {
          L.DomEvent.stopPropagation(ev);
          handleSelectFromMap(feat, null, false);
        });
        marker.addTo(state.labelLayerGroup);
      } else if (isLineGeometry(geom)) {
        const anchor = getAirwayMidAnchor(feat);
        if (!anchor) continue;
        const { midPt, midLatLng, nx, ny } = anchor;
        if (midPt.x < -10 || midPt.x > vw + 10 || midPt.y < -10 || midPt.y > vh + 10) continue;

        const text = buildAirwayLabelText(props);
        const { w, h } = estimatePillSize(text, "airway");
        const cands = [
          { x1: midPt.x + nx * 22 - w / 2, y1: midPt.y + ny * 22 - h / 2 },
          { x1: midPt.x - nx * 22 - w / 2, y1: midPt.y - ny * 22 - h / 2 },
          { x1: midPt.x + nx * 38 - w / 2, y1: midPt.y + ny * 38 - h / 2 },
          { x1: midPt.x - nx * 38 - w / 2, y1: midPt.y - ny * 38 - h / 2 },
          { x1: midPt.x - w / 2, y1: midPt.y - h - 14 },
          { x1: midPt.x - w / 2, y1: midPt.y + 14 },
          { x1: midPt.x + 14, y1: midPt.y - h / 2 },
          { x1: midPt.x - w - 14, y1: midPt.y - h / 2 },
        ];

        let chosen = null;
        for (const c of cands) {
          const rect = { x1: c.x1, y1: c.y1, x2: c.x1 + w, y2: c.y1 + h };
          if (!isInsideViewport(rect, vw, vh, 8)) continue;
          if (collidesWithLabels(rect, 4)) continue;
          if (collidesWithOtherPolys(rect, fid)) continue;
          chosen = rect;
          break;
        }
        if (!chosen) continue;
        placedRects.push(chosen);

        const edgePt = nearestPointOnRectToPoint(chosen, midPt.x, midPt.y);
        addLeaderLine(midLatLng, edgePt, palette.airway, isSelected);

        const topLeftLatLng = state.map.containerPointToLatLng([chosen.x1, chosen.y1]);
        const icon = L.divIcon({
          className: "map-label-icon",
          iconSize: [w, h],
          iconAnchor: [0, 0],
          html: `<div class="map-pill map-pill-airway${lvl === "P1" ? " is-p1" : ""}${isSelected ? " is-selected" : ""}" style="--pill-accent:${escapeHtml(palette.airway)};">${escapeHtml(text)}</div>`,
        });
        const marker = L.marker(topLeftLatLng, {
          pane: "labelPane",
          icon,
          zIndexOffset: isSelected ? 480 : 120 + getThreatScore(props) * 5,
        });
        marker.on("click", (ev) => {
          L.DomEvent.stopPropagation(ev);
          handleSelectFromMap(feat, null, false);
        });
        marker.addTo(state.labelLayerGroup);
      }
    }

    // Step 2: Place Waypoint Ident Badges through the exact same collision solver
    wpScreenList.sort((a, b) => {
      if (a.wp.isSelected !== b.wp.isSelected) return b.wp.isSelected ? 1 : -1;
      if (a.wp.isEndpoint !== b.wp.isEndpoint) return b.wp.isEndpoint ? 1 : -1;
      return b.wp.score - a.wp.score;
    });

    for (const item of wpScreenList) {
      const { wp, pt } = item;
      const { w, h } = estimatePillSize(wp.ident, "waypoint");
      const gap = 8;
      const cands = [
        { x1: pt.x + gap, y1: pt.y - h / 2 }, // right
        { x1: pt.x + gap, y1: pt.y - h - gap * 0.6 }, // top-right
        { x1: pt.x + gap, y1: pt.y + gap * 0.6 }, // bottom-right
        { x1: pt.x - w - gap, y1: pt.y - h / 2 }, // left
        { x1: pt.x - w - gap, y1: pt.y - h - gap * 0.6 }, // top-left
        { x1: pt.x - w - gap, y1: pt.y + gap * 0.6 }, // bottom-left
        { x1: pt.x - w / 2, y1: pt.y - h - gap }, // top
        { x1: pt.x - w / 2, y1: pt.y + gap }, // bottom
      ];

      let chosen = null;
      for (const c of cands) {
        const rect = { x1: c.x1, y1: c.y1, x2: c.x1 + w, y2: c.y1 + h };
        if (!isInsideViewport(rect, vw, vh, 6)) continue;
        if (collidesWithLabels(rect, 3)) continue;
        if (!wp.isSelected && collidesWithOtherPolys(rect, null)) continue;
        chosen = rect;
        break;
      }
      if (!chosen) continue;
      placedRects.push(chosen);

      const topLeftLatLng = state.map.containerPointToLatLng([chosen.x1, chosen.y1]);
      const icon = L.divIcon({
        className: "map-label-icon",
        iconSize: [w, h],
        iconAnchor: [0, 0],
        html: `<div class="map-wp-badge" style="--wp-color:${escapeHtml(wp.color)};">${escapeHtml(wp.ident)}</div>`,
      });
      const marker = L.marker(topLeftLatLng, {
        pane: "labelPane",
        icon,
        interactive: false,
      });
      marker.addTo(state.labelLayerGroup);
    }
  }

  function scheduleLabelLayout() {
    if (state.labelRafId !== null) return;
    state.labelRafId = window.requestAnimationFrame(() => {
      state.labelRafId = null;
      placeNonOverlappingLabels(state.renderedFeatures, state.selectedFeatureId);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Map Rendering                                                      */
  /* ------------------------------------------------------------------ */
  function renderFeatures(filteredFeatures, selectedFeatureId) {
    if (!state.map) return;
    const features = Array.isArray(filteredFeatures) ? filteredFeatures : [];
    state.renderedFeatures = features;
    state.renderedById = new Map();
    state.layerById = new Map();
    if (selectedFeatureId !== undefined) {
      state.selectedFeatureId = selectedFeatureId || null;
    }

    state.featureLayerGroup.clearLayers();
    state.waypointLayerGroup.clearLayers();

    const seenWaypointDots = new Set();

    for (const feat of features) {
      const fid = getFeatureId(feat);
      if (fid) state.renderedById.set(fid, feat);
      const geom = feat && feat.geometry;
      if (!geom) continue;
      const props = feat.properties || {};
      const palette = getThreatPalette(props);
      const isSelected = Boolean(state.selectedFeatureId && fid === state.selectedFeatureId);

      if (isPolygonGeometry(geom)) {
        const layer = L.geoJSON(geom, {
          pane: "overlayPane",
          style: () => ({
            color: isSelected ? "#0F172A" : palette.stroke,
            weight: isSelected ? 3.2 : 2,
            opacity: isSelected ? 1 : 0.9,
            fillColor: palette.fill,
            fillOpacity: isSelected ? 0.34 : 0.2,
            dashArray: props.is_est ? "6 4" : null,
          }),
        });

        layer.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          const stacked = findFeaturesAtLatLng(e.latlng);
          const list = stacked.length > 0 ? stacked : [feat];
          handleSelectFromMap(list[0], list, false);
        });
        layer.on("mouseover", () => {
          if (state.selectedFeatureId !== fid) {
            layer.setStyle({ weight: 2.8, fillOpacity: 0.3 });
          }
        });
        layer.on("mouseout", () => {
          if (state.selectedFeatureId !== fid) {
            layer.setStyle({ weight: 2, fillOpacity: 0.2 });
          }
        });

        layer.addTo(state.featureLayerGroup);
        state.layerById.set(fid, { type: "polygon", layers: [layer] });
      } else if (isLineGeometry(geom)) {
        const color = palette.airway;
        const halo = L.geoJSON(geom, {
          pane: "airwayHaloPane",
          interactive: false,
          style: () => ({
            color,
            weight: isSelected ? 15 : 11,
            opacity: isSelected ? 0.34 : 0.2,
            lineCap: "round",
            lineJoin: "round",
          }),
        });
        const center = L.geoJSON(geom, {
          pane: "airwayPane",
          interactive: false,
          style: () => ({
            color,
            weight: isSelected ? 4.4 : 3.4,
            opacity: 0.96,
            dashArray: "10 7",
            lineCap: "round",
            lineJoin: "round",
          }),
        });
        const hitTarget = L.geoJSON(geom, {
          pane: "airwayPane",
          style: () => ({
            color,
            weight: 18,
            opacity: 0.001,
          }),
        });

        hitTarget.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          const stacked = findFeaturesAtLatLng(e.latlng);
          const list = stacked.length > 0 ? stacked : [feat];
          handleSelectFromMap(list[0], list, false);
        });

        halo.addTo(state.featureLayerGroup);
        center.addTo(state.featureLayerGroup);
        hitTarget.addTo(state.featureLayerGroup);
        state.layerById.set(fid, { type: "airway", layers: [halo, center, hitTarget], color });

        // Crisp white-centered circular waypoint markers
        const closures = Array.isArray(props.airway_closures) ? props.airway_closures : [];
        for (const seg of closures) {
          const coords = Array.isArray(seg && seg.waypoint_coords) ? seg.waypoint_coords : [];
          for (const wp of coords) {
            const lat = Number(wp && wp.lat);
            const lon = Number(wp && wp.lon);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
            const key = `${lat.toFixed(4)}_${lon.toFixed(4)}`;
            if (seenWaypointDots.has(key)) continue;
            seenWaypointDots.add(key);

            const dot = L.circleMarker([lat, lon], {
              pane: "waypointPane",
              radius: isSelected ? 5.2 : 4.4,
              fillColor: "#FFFFFF",
              fillOpacity: 1,
              color,
              weight: 2.2,
            });
            dot.bindTooltip(
              `<strong>${escapeHtml(wp.ident || "WPT")}</strong><br>${escapeHtml(seg.airway || "")}`,
              { direction: "top", offset: [0, -6], className: "map-tooltip" }
            );
            dot.on("click", (e) => {
              L.DomEvent.stopPropagation(e);
              const stacked = findFeaturesAtLatLng(e.latlng);
              const list = stacked.length > 0 ? stacked : [feat];
              handleSelectFromMap(list[0], list, false);
            });
            dot.addTo(state.waypointLayerGroup);
          }
        }
      }
    }

    scheduleLabelLayout();
  }

  function applySelectionStyles(newSelectedId) {
    const prevId = state.selectedFeatureId;
    state.selectedFeatureId = newSelectedId || null;

    const resetOrHighlight = (fid, isSelected) => {
      const entry = state.layerById.get(fid);
      const feat = state.renderedById.get(fid);
      if (!entry || !feat) return;
      const props = feat.properties || {};
      const palette = getThreatPalette(props);
      if (entry.type === "polygon") {
        const isDark = document.documentElement.getAttribute("data-theme") === "dark";
        entry.layers[0].setStyle({
          color: isSelected ? (isDark ? "#F8FAFC" : "#0F172A") : palette.stroke,
          weight: isSelected ? 3.2 : 2,
          opacity: isSelected ? 1 : 0.9,
          fillColor: palette.fill,
          fillOpacity: isSelected ? 0.34 : 0.2,
        });
        if (isSelected && entry.layers[0].bringToFront) {
          entry.layers[0].bringToFront();
        }
      } else if (entry.type === "airway") {
        entry.layers[0].setStyle({
          weight: isSelected ? 15 : 11,
          opacity: isSelected ? 0.34 : 0.2,
        });
        entry.layers[1].setStyle({
          weight: isSelected ? 4.4 : 3.4,
        });
      }
    };

    if (prevId && prevId !== state.selectedFeatureId) {
      resetOrHighlight(prevId, false);
    }
    if (state.selectedFeatureId) {
      resetOrHighlight(state.selectedFeatureId, true);
    }
    scheduleLabelLayout();
  }

  function renderSpaceports(sites) {
    if (!state.map) return;
    if (Array.isArray(sites)) {
      state.cachedSites = sites;
    }
    state.spaceportLayerGroup.clearLayers();
    if (!state.showSpaceports || !state.cachedSites.length) return;

    for (const site of state.cachedSites) {
      const lat = Number(site && site.lat);
      const lon = Number(site && site.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const statusKey = (site && site.status) || "operational";
      const statusMeta = SITE_STATUS_META[statusKey] || SITE_STATUS_META.operational;
      const siteTitle = site.name_zh || site.name || "";
      const icon = L.divIcon({
        className: "spaceport-marker-wrap",
        iconSize: [16, 16],
        iconAnchor: [8, 8],
        html: `<span class="spaceport-diamond ${statusMeta.markerClass}" title="${escapeHtml(`${siteTitle}（${statusMeta.label}）`)}"></span>`,
      });
      const marker = L.marker([lat, lon], {
        pane: "spaceportPane",
        icon,
        zIndexOffset: statusMeta.zIndexOffset,
      });
      const typeLabel = SITE_TYPE_LABELS[site.type] || site.type || "發射場";
      const az = Array.isArray(site.typical_azimuths_deg)
        ? `${site.typical_azimuths_deg[0]}° – ${site.typical_azimuths_deg[1]}°`
        : "—";
      const padsHtml = Array.isArray(site.pads) && site.pads.length
        ? `<div class="site-popup-section">
             <div class="site-popup-label">發射工位／平台</div>
             <div class="site-popup-chips">${site.pads.map((p) => `<span class="site-popup-chip">${escapeHtml(p)}</span>`).join("")}</div>
           </div>`
        : "";
      const vehiclesHtml = Array.isArray(site.vehicles) && site.vehicles.length
        ? `<div class="site-popup-section">
             <div class="site-popup-label">主力／規劃火箭</div>
             <div class="site-popup-chips">${site.vehicles.map((v) => `<span class="site-popup-chip site-popup-chip-rocket">${escapeHtml(v)}</span>`).join("")}</div>
           </div>`
        : "";
      const verifiedHtml = site.verified_at
        ? `<div class="site-popup-verified">查核基準：${escapeHtml(site.verified_at)}</div>`
        : "";
      const popupHtml = `
        <div class="site-popup">
          <div class="site-popup-badges">
            <span class="site-popup-badge">${escapeHtml(typeLabel)} · ${escapeHtml(site.country || "")}</span>
            <span class="site-popup-status ${statusMeta.badgeClass}">${escapeHtml(statusMeta.label)}</span>
          </div>
          <div class="site-popup-title">${escapeHtml(siteTitle)}</div>
          <div class="site-popup-sub">${escapeHtml(site.name || "")}</div>
          <div class="site-popup-meta">
            <span>座標：${lat.toFixed(4)}°N, ${lon.toFixed(4)}°E</span>
            <span>常見方位角：${escapeHtml(az)}</span>
          </div>
          ${padsHtml}
          ${vehiclesHtml}
          ${site.notes ? `<div class="site-popup-notes">${escapeHtml(site.notes)}</div>` : ""}
          ${verifiedHtml}
        </div>`;
      marker.bindPopup(popupHtml, { maxWidth: 320 });
      marker.addTo(state.spaceportLayerGroup);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Event Trajectory Overlay                                           */
  /* ------------------------------------------------------------------ */
  function focusEvent(eventObj) {
    if (!state.map || !eventObj) return;
    state.activeEvent = eventObj;
    state.eventLayerGroup.clearLayers();

    const clearBtn = document.getElementById("clear-event-btn");
    if (clearBtn) clearBtn.hidden = false;

    const boundsPoints = [];
    const traj = eventObj.trajectory_line;
    if (traj && traj.type === "LineString" && Array.isArray(traj.coordinates) && traj.coordinates.length >= 2) {
      const latlngs = traj.coordinates
        .filter((c) => Array.isArray(c) && c.length >= 2)
        .map((c) => [Number(c[1]), Number(c[0])]);
      if (latlngs.length >= 2) {
        latlngs.forEach((p) => boundsPoints.push(p));
        L.polyline(latlngs, {
          pane: "eventPane",
          color: "#DC2626",
          weight: 9,
          opacity: 0.16,
          lineCap: "round",
          interactive: false,
        }).addTo(state.eventLayerGroup);
        L.polyline(latlngs, {
          pane: "eventPane",
          color: "#DC2626",
          weight: 3,
          opacity: 0.95,
          dashArray: "9 7",
          lineCap: "round",
          interactive: false,
        }).addTo(state.eventLayerGroup);
      }
    }

    const site = eventObj.candidate_launch_site;
    if (site && Number.isFinite(Number(site.lat)) && Number.isFinite(Number(site.lon))) {
      const slat = Number(site.lat);
      const slon = Number(site.lon);
      boundsPoints.push([slat, slon]);
      const launchIcon = L.divIcon({
        className: "launch-pulse-wrap",
        iconSize: [34, 34],
        iconAnchor: [17, 17],
        html: `<span class="launch-pulse-ring"></span><span class="launch-pulse-core"></span>`,
      });
      const marker = L.marker([slat, slon], { pane: "eventPane", icon: launchIcon });
      const title = site.name_zh || site.name || "推估發射場";
      const azText =
        eventObj.inferred_azimuth_deg !== null && eventObj.inferred_azimuth_deg !== undefined
          ? `推估方位角：${Math.round(Number(eventObj.inferred_azimuth_deg))}°`
          : "";
      marker.bindPopup(
        `<div class="site-popup">
          <div class="site-popup-badge site-popup-badge-event">${escapeHtml(eventObj.event_id || "事件")}</div>
          <div class="site-popup-title">${escapeHtml(title)}</div>
          <div class="site-popup-sub">${escapeHtml(eventObj.inferred_type_label || eventObj.inferred_type || "")}</div>
          ${azText ? `<div class="site-popup-meta"><span>${escapeHtml(azText)}</span></div>` : ""}
          ${eventObj.summary_zh ? `<div class="site-popup-notes">${escapeHtml(eventObj.summary_zh)}</div>` : ""}
        </div>`,
        { maxWidth: 290 }
      );
      marker.addTo(state.eventLayerGroup);
    }

    // Include member feature geometries in bounds fit
    if (Array.isArray(eventObj.feature_ids)) {
      for (const fid of eventObj.feature_ids) {
        const feat = state.renderedById.get(String(fid));
        if (!feat) continue;
        const b = getFeatureLatLngBounds(feat);
        if (b && b.isValid()) {
          boundsPoints.push(b.getSouthWest(), b.getNorthEast());
        }
      }
    }

    if (boundsPoints.length > 0) {
      const b = L.latLngBounds(boundsPoints);
      if (b.isValid()) {
        state.map.fitBounds(b, { padding: [56, 56], maxZoom: 8 });
      }
    }

    collapseSidebarOnMobile();
    const label = eventObj.event_id ? `已疊加事件彈道：${eventObj.event_id}` : "已疊加推估彈道";
    showToast(label);
  }

  function clearEventOverlay() {
    state.activeEvent = null;
    if (state.eventLayerGroup) state.eventLayerGroup.clearLayers();
    const clearBtn = document.getElementById("clear-event-btn");
    if (clearBtn) clearBtn.hidden = true;
  }

  /* ------------------------------------------------------------------ */
  /* 5Ws/1H Parser & Detail Drawer                                      */
  /* ------------------------------------------------------------------ */
  function parseIntelBrief(props) {
    const raw = String((props && props.intel_brief) || "").trim();
    const result = {
      summary: String((props && props.intel_summary) || "").trim(),
      who: "",
      what: "",
      when: "",
      where: "",
      impact: "",
    };
    if (!raw) return result;

    // Extract summary between 極速研判速覽 and first bullet
    const sumMatch = raw.match(/極速研判速覽[】*\s：:]*\n*([\s\S]*?)(?:\n\s*(?:[•\-\*]\s|👤|📌|⏰|📍|🛡️)|\n{2,}|$)/);
    if (sumMatch && sumMatch[1]) {
      const cleaned = sumMatch[1].replace(/\s+/g, " ").trim();
      if (cleaned.length > 0) result.summary = cleaned;
    }

    const lines = raw.split(/\r?\n/);
    let currentKey = null;
    const keyMatchers = [
      { key: "who", re: /【\s*人(?:\s|\(|（|】|$)/ },
      { key: "what", re: /【\s*事(?:\s|\(|（|】|$)/ },
      { key: "when", re: /【\s*時(?:\s|\(|（|】|$)/ },
      { key: "where", re: /【\s*地(?:\s|\(|（|】|$)/ },
      { key: "impact", re: /【\s*物(?:\s|\/|／|\(|（|】|$)|防務與航務影響|影響研判/ },
    ];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let matchedKey = null;
      for (const km of keyMatchers) {
        if (km.re.test(trimmed)) {
          matchedKey = km.key;
          break;
        }
      }
      if (matchedKey) {
        currentKey = matchedKey;
        // Strip everything up through the closing bracket + colon
        const value = trimmed
          .replace(/^.*?】\*?\s*[：:]\s*/, "")
          .replace(/^.*?【[^】]*】\*?\s*/, "")
          .trim();
        result[currentKey] = value;
      } else if (currentKey && !/^[•\-\*]\s*[👤📌⏰📍🛡️]/.test(trimmed)) {
        result[currentKey] = result[currentKey]
          ? `${result[currentKey]}\n${trimmed}`
          : trimmed;
      }
    }
    return result;
  }

  function buildFallback5W1H(props) {
    const loc = props.location || "未知";
    const region = props.region_name || "未分類區域";
    const who = `${loc} (${region}) — ${props.status_label || props.status_code || "NOTAM"}`;

    const what = `${props.eval_category_label || props.eval_category || "航行通告"}：${props.description || "無 E 項內文"}`;

    const timeParts = [];
    if (props.start_time_tw || props.end_time_tw) {
      timeParts.push(`台灣時間：${props.start_time_tw || "未明"} ～ ${props.is_perm ? "永久 (PERM)" : props.end_time_tw || "未明"}`);
    } else if (props.start_time_utc || props.end_time_utc) {
      timeParts.push(`UTC：${props.start_time_utc || "未明"} ～ ${props.is_perm ? "PERM" : props.end_time_utc || "未明"}`);
    }
    if (props.schedule) timeParts.push(`時段：${props.schedule}`);
    if (props.duration_hours !== null && props.duration_hours !== undefined) {
      const h = Number(props.duration_hours);
      if (Number.isFinite(h) && h > 0) {
        timeParts.push(h >= 48 ? `持續約 ${(h / 24).toFixed(1)} 天` : `持續約 ${h.toFixed(1)} 小時`);
      }
    }
    if (props.is_est) timeParts.push("註記：預計時間 (EST)");
    const when = timeParts.length > 0 ? timeParts.join("；") : "生效時程請參閱原始電報";

    const whereParts = [`空域位置：${region}`];
    if (props.lower_limit || props.upper_limit) {
      whereParts.push(`高度：${props.lower_limit || "SFC"} – ${props.upper_limit || "UNL"}`);
    }
    const sm = props.spatial_metrics || {};
    if (sm.area_km2 !== null && sm.area_km2 !== undefined && Number(sm.area_km2) > 0) {
      whereParts.push(`面積：約 ${formatNumber(sm.area_km2, 0)} km²`);
    }
    if (sm.length_km !== null && sm.length_km !== undefined && Number(sm.length_km) > 0) {
      whereParts.push(`長度：約 ${formatNumber(sm.length_km, 1)} km`);
    }
    if (sm.bearing_deg !== null && sm.bearing_deg !== undefined) {
      whereParts.push(`主軸方位：${Math.round(Number(sm.bearing_deg))}°`);
    }
    whereParts.push(`幾何來源：${GEOM_SOURCE_LABELS[props.geometry_source] || props.geometry_source || "無"}`);
    const where = whereParts.join("；");

    const impactParts = [
      `威脅等級 ${props.threat_level || "P4"}（評分 ${props.eval_score || "--"}/10）`,
    ];
    if (props.is_taiwan_risk) impactParts.push("具台海／防空識別區警戒關聯");
    if (props.is_kinmen) impactParts.push("涉金門／廈門空域校飛程序");
    if (Array.isArray(props.airway_names) && props.airway_names.length > 0) {
      impactParts.push(`影響航路：${props.airway_names.join(", ")}`);
    }
    const impact = impactParts.join("；");

    return { who, what, when, where, impact };
  }

  function renderDrawerBriefHtml(feature) {
    const props = feature.properties || {};
    const parsed = parseIntelBrief(props);
    const fb = buildFallback5W1H(props);

    const summaryText = parsed.summary || props.description || "暫無自動研判摘要，請檢視下方結構化資訊與原始電報。";
    const cards = [
      { code: "人", sub: "WHO", label: "發布 / 執行主體", text: parsed.who || fb.who, cls: "w-who" },
      { code: "事", sub: "WHAT", label: "通告本質與內容", text: parsed.what || fb.what, cls: "w-what" },
      { code: "時", sub: "WHEN", label: "生效時程 (UTC+8)", text: parsed.when || fb.when, cls: "w-when" },
      { code: "地", sub: "WHERE", label: "地理空域與高度", text: parsed.where || fb.where, cls: "w-where" },
      { code: "物", sub: "IMPACT", label: "航務與防務影響", text: parsed.impact || fb.impact, cls: "w-impact" },
    ];

    const cardsHtml = cards
      .map(
        (c) => `
      <div class="intel-card ${c.cls}">
        <div class="intel-card-head">
          <span class="intel-tag">${c.code}</span>
          <span class="intel-card-label">${escapeHtml(c.label)}</span>
          <span class="intel-card-sub">${c.sub}</span>
        </div>
        <div class="intel-card-body">${formatInlineMarkdownSafe(c.text).replace(/\n/g, "<br>")}</div>
      </div>`
      )
      .join("");

    // Airway closures & waypoint chain pills
    const closures = Array.isArray(props.airway_closures) ? props.airway_closures : [];
    const airwayNames = Array.isArray(props.airway_names) ? props.airway_names : [];
    let airwaySectionHtml = "";
    if (closures.length > 0 || airwayNames.length > 0) {
      const segsHtml = closures
        .map((seg) => {
          const rangeText =
            seg.from_fix && seg.to_fix && seg.from_fix !== seg.to_fix
              ? `${seg.from_fix} → ${seg.to_fix}`
              : seg.from_fix || "";
          const lenText =
            seg.length_km !== null && seg.length_km !== undefined
              ? `${formatNumber(seg.length_km, 1)} km`
              : "";
          const statusCls = seg.resolved ? "seg-resolved" : "seg-unresolved";
          const statusText = seg.resolved ? "已定位" : "未定位";

          const wpCoordsMap = new Map();
          if (Array.isArray(seg.waypoint_coords)) {
            for (const wp of seg.waypoint_coords) {
              if (wp && wp.ident) wpCoordsMap.set(String(wp.ident).toUpperCase(), wp);
            }
          }
          const wpList = Array.isArray(seg.waypoints) && seg.waypoints.length > 0
            ? seg.waypoints
            : Array.isArray(seg.waypoint_coords)
            ? seg.waypoint_coords.map((w) => w.ident)
            : [];

          const chainHtml = wpList
            .map((ident) => {
              const up = String(ident || "").toUpperCase();
              const coord = wpCoordsMap.get(up);
              if (coord && Number.isFinite(Number(coord.lat)) && Number.isFinite(Number(coord.lon))) {
                return `<button type="button" class="wp-pill wp-pill-btn" data-wp-lat="${Number(coord.lat)}" data-wp-lon="${Number(coord.lon)}" data-wp-ident="${escapeHtml(up)}" title="移動地圖至航點 ${escapeHtml(up)}">${escapeHtml(up)}</button>`;
              }
              return `<span class="wp-pill">${escapeHtml(up)}</span>`;
            })
            .join(`<span class="wp-arrow" aria-hidden="true">›</span>`);

          return `
          <div class="airway-seg-card">
            <div class="airway-seg-head">
              <span class="airway-seg-name">${escapeHtml(seg.airway || "ATS")}</span>
              ${rangeText ? `<span class="airway-seg-range">${escapeHtml(rangeText)}</span>` : ""}
              ${lenText ? `<span class="airway-seg-len">${escapeHtml(lenText)}</span>` : ""}
              <span class="airway-seg-status ${statusCls}">${statusText}</span>
            </div>
            ${chainHtml ? `<div class="wp-chain">${chainHtml}</div>` : ""}
          </div>`;
        })
        .join("");

      const fallbackNamesHtml =
        closures.length === 0 && airwayNames.length > 0
          ? `<div class="wp-chain">${airwayNames.map((n) => `<span class="airway-seg-name">${escapeHtml(n)}</span>`).join("")}</div>`
          : "";

      airwaySectionHtml = `
      <div class="drawer-section">
        <div class="drawer-section-title">受影響航路區段與航點鏈</div>
        ${segsHtml}${fallbackNamesHtml}
      </div>`;
    }

    // Correlated Event Jump Button
    let eventJumpHtml = "";
    if (props.event_cluster_id) {
      eventJumpHtml = `
      <div class="drawer-section">
        <button type="button" class="event-jump-btn" data-jump-event="${escapeHtml(props.event_cluster_id)}">
          <span>查看關聯事件集群 <strong>${escapeHtml(props.event_cluster_id)}</strong></span>
          <span aria-hidden="true">→</span>
        </button>
      </div>`;
    }

    // Quick spatial specs
    const sm = props.spatial_metrics || {};
    const specs = [
      { k: "高度下限", v: props.lower_limit || "—" },
      { k: "高度上限", v: props.upper_limit || "—" },
      {
        k: sm.length_km ? "航路長度" : "區域面積",
        v: sm.length_km
          ? `${formatNumber(sm.length_km, 1)} km`
          : sm.area_km2
          ? `${formatNumber(sm.area_km2, 0)} km²`
          : "—",
      },
      { k: "幾何來源", v: GEOM_SOURCE_LABELS[props.geometry_source] || props.geometry_source || "無" },
    ];
    const specsHtml = specs
      .map(
        (s) => `
      <div class="spec-item">
        <span class="spec-k">${escapeHtml(s.k)}</span>
        <span class="spec-v">${escapeHtml(s.v)}</span>
      </div>`
      )
      .join("");

    return `
      <div class="brief-summary-card">
        <div class="brief-summary-label">3 秒研判速覽</div>
        <div class="brief-summary-text">${formatInlineMarkdownSafe(summaryText)}</div>
      </div>
      <div class="spec-grid">${specsHtml}</div>
      <div class="intel-grid">${cardsHtml}</div>
      ${airwaySectionHtml}
      ${eventJumpHtml}
    `;
  }

  function renderDrawerRawHtml(feature) {
    const props = feature.properties || {};
    const rawText = props.raw_text || props.description || "無原始電報內容";
    const metaRows = [
      { k: "NOTAM 狀態", v: `${props.status_code || "UNKNOWN"}${props.status_label ? ` (${props.status_label})` : ""}` },
      { k: "Q 項行 (Q-Line)", v: props.q_line || "—" },
    ];
    if (props.replaces_id) metaRows.push({ k: "取代編號", v: props.replaces_id });
    if (props.replaced_by_id) metaRows.push({ k: "已被取代為", v: props.replaced_by_id });
    if (props.archived_reason) metaRows.push({ k: "封存原因", v: props.archived_reason });
    if (props.issue_time_tw || props.issue_time_utc) {
      metaRows.push({ k: "發布時間", v: props.issue_time_tw || props.issue_time_utc });
    }

    const metaHtml = metaRows
      .map(
        (r) => `
      <div class="raw-meta-row">
        <span class="raw-meta-k">${escapeHtml(r.k)}</span>
        <span class="raw-meta-v mono">${escapeHtml(r.v)}</span>
      </div>`
      )
      .join("");

    return `
      <div class="raw-meta-card">${metaHtml}</div>
      <div class="raw-block-wrap">
        <div class="raw-block-head">
          <span>完整電報原文 (Full NOTAM)</span>
          <button type="button" class="copy-btn" data-copy-raw="1">複製原始電報</button>
        </div>
        <pre class="raw-pre mono">${escapeHtml(rawText)}</pre>
      </div>
    `;
  }

  function copyTextToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => showToast("已複製原始 NOTAM 電報"))
        .catch(() => fallbackCopy(text));
    } else {
      fallbackCopy(text);
    }
  }

  function fallbackCopy(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      showToast("已複製原始 NOTAM 電報");
    } catch (_) {
      showToast("無法自動複製，請手動選取電報文字");
    }
    document.body.removeChild(ta);
  }

  function renderOverlapPager() {
    const pager = document.getElementById("overlap-pager");
    if (!pager) return;
    if (!state.stackedFeatures || state.stackedFeatures.length <= 1) {
      pager.hidden = true;
      pager.innerHTML = "";
      return;
    }
    const total = state.stackedFeatures.length;
    const cur = state.stackedIndex + 1;
    pager.hidden = false;
    pager.innerHTML = `
      <button type="button" class="pager-btn" data-pager="-1" aria-label="上一個重疊項目">‹</button>
      <span class="pager-label">重疊圖形 ${cur} / ${total}</span>
      <button type="button" class="pager-btn" data-pager="1" aria-label="下一個重疊項目">›</button>
    `;
    pager.querySelectorAll("[data-pager]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const step = Number(btn.getAttribute("data-pager"));
        const nextIdx = (state.stackedIndex + step + total) % total;
        state.stackedIndex = nextIdx;
        const nextFeat = state.stackedFeatures[nextIdx];
        if (nextFeat) {
          focusFeature(nextFeat, false, state.stackedFeatures);
          emitFeatureSelect(getFeatureId(nextFeat));
        }
      });
    });
  }

  function renderDrawerContent() {
    const drawer = document.getElementById("detail-drawer");
    const badgesEl = document.getElementById("drawer-badges");
    const titleEl = document.getElementById("drawer-title");
    const regionEl = document.getElementById("drawer-region");
    const bodyEl = document.getElementById("drawer-body");
    if (!drawer || !badgesEl || !titleEl || !regionEl || !bodyEl || !state.selectedFeature) return;

    const feat = state.selectedFeature;
    const props = feat.properties || {};
    const lvl = props.threat_level || "P4";
    const status = formatTimeStatus(props);

    const badges = [
      `<span class="badge badge-${escapeHtml(lvl.toLowerCase())}">${escapeHtml(lvl)} · ${escapeHtml(props.eval_score ?? "--")}/10</span>`,
      `<span class="badge badge-cat">${escapeHtml(props.eval_category_label || props.eval_category || "通告")}</span>`,
      `<span class="badge badge-status ${status.cls}">${escapeHtml(status.text)}</span>`,
    ];
    if (props.is_taiwan_risk) {
      badges.push(`<span class="badge badge-tw">台海/防空風險</span>`);
    }
    badgesEl.innerHTML = badges.join("");

    const locText = props.location ? ` · ${props.location}` : "";
    titleEl.textContent = `${props.notam_id || getFeatureId(feat)}${locText}`;
    const srcLabel = props.eval_source === "jev" ? "AI 研判" : props.eval_source === "heuristic" ? "規則評分" : "";
    regionEl.textContent = [props.region_name || "未分類地區", srcLabel].filter(Boolean).join(" · ");

    renderOverlapPager();

    const activeBrief = state.drawerTab !== "raw";
    bodyEl.innerHTML = `
      <div class="drawer-tabs" role="tablist" aria-label="詳情檢視">
        <button type="button" class="drawer-tab${activeBrief ? " active" : ""}" data-drawer-tab="brief" role="tab" aria-selected="${activeBrief}">簡易研判 (5Ws/1H)</button>
        <button type="button" class="drawer-tab${!activeBrief ? " active" : ""}" data-drawer-tab="raw" role="tab" aria-selected="${!activeBrief}">原始電報 (Full NOTAM)</button>
      </div>
      <div class="drawer-tab-panel">
        ${activeBrief ? renderDrawerBriefHtml(feat) : renderDrawerRawHtml(feat)}
      </div>
    `;

    bodyEl.querySelectorAll("[data-drawer-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.drawerTab = btn.getAttribute("data-drawer-tab") || "brief";
        renderDrawerContent();
      });
    });

    bodyEl.querySelectorAll("[data-wp-lat][data-wp-lon]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const lat = Number(btn.getAttribute("data-wp-lat"));
        const lon = Number(btn.getAttribute("data-wp-lon"));
        const ident = btn.getAttribute("data-wp-ident") || "";
        if (state.map && Number.isFinite(lat) && Number.isFinite(lon)) {
          state.map.flyTo([lat, lon], Math.max(state.map.getZoom(), 8), { duration: 0.45 });
          showToast(`已定位航點：${ident}`);
        }
      });
    });

    const jumpBtn = bodyEl.querySelector("[data-jump-event]");
    if (jumpBtn) {
      jumpBtn.addEventListener("click", () => {
        const eventId = jumpBtn.getAttribute("data-jump-event");
        if (eventId) {
          state.jumpToEventCbs.forEach((cb) => {
            try {
              cb(eventId);
            } catch (err) {
              console.error("onJumpToEvent callback error:", err);
            }
          });
        }
      });
    }

    const copyBtn = bodyEl.querySelector("[data-copy-raw]");
    if (copyBtn) {
      copyBtn.addEventListener("click", () => {
        copyTextToClipboard(String(props.raw_text || props.description || ""));
      });
    }

    drawer.hidden = false;
    drawer.setAttribute("aria-hidden", "false");
    drawer.classList.add("is-open");
  }

  function emitFeatureSelect(featureId) {
    state.featureSelectCbs.forEach((cb) => {
      try {
        cb(featureId);
      } catch (err) {
        console.error("onFeatureSelect callback error:", err);
      }
    });
  }

  function handleSelectFromMap(feature, stackedFeatures, zoomTo) {
    focusFeature(feature, zoomTo, stackedFeatures);
    emitFeatureSelect(getFeatureId(feature));
  }

  function focusFeature(feature, zoomTo, stackedFeatures) {
    if (!feature) return;
    const shouldZoom = zoomTo === undefined ? true : Boolean(zoomTo);
    const fid = getFeatureId(feature);
    const isFreshOpen = !state.selectedFeature || getFeatureId(state.selectedFeature) !== fid;

    state.selectedFeature = feature;
    if (Array.isArray(stackedFeatures) && stackedFeatures.length > 0) {
      state.stackedFeatures = stackedFeatures;
      const idx = stackedFeatures.findIndex((f) => getFeatureId(f) === fid);
      state.stackedIndex = idx >= 0 ? idx : 0;
    } else if (isFreshOpen) {
      state.stackedFeatures = [feature];
      state.stackedIndex = 0;
    }

    if (isFreshOpen && (!stackedFeatures || stackedFeatures.length <= 1)) {
      state.drawerTab = "brief";
    }

    renderDrawerContent();
    collapseSidebarOnMobile();
    applySelectionStyles(fid);

    if (shouldZoom && state.map && feature.geometry) {
      const b = getFeatureLatLngBounds(feature);
      if (b && b.isValid()) {
        const isSmallDrawer = window.innerWidth <= 900;
        state.map.fitBounds(b, {
          paddingTopLeft: [48, 48],
          paddingBottomRight: isSmallDrawer ? [48, 220] : [400, 48],
          maxZoom: 10,
        });
      }
    } else if (shouldZoom && !feature.geometry) {
      showToast("此通告無空間座標，僅顯示文字研判");
    }
  }

  function getFeaturesLatLngBounds(features) {
    if (!Array.isArray(features) || features.length === 0) return null;
    let combined = null;
    for (const f of features) {
      const b = getFeatureLatLngBounds(f);
      if (!b || !b.isValid()) continue;
      combined = combined ? combined.extend(b) : L.latLngBounds(b.getSouthWest(), b.getNorthEast());
    }
    return combined;
  }

  function fitToFeatures(features, silent) {
    if (!state.map) return false;
    const target = Array.isArray(features) ? features : state.renderedFeatures;
    const b = getFeaturesLatLngBounds(target);
    if (!b || !b.isValid()) {
      if (!silent) showToast("目前篩選結果沒有可定位的空間座標");
      return false;
    }
    const isSmall = window.innerWidth <= 900;
    state.map.fitBounds(b, {
      paddingTopLeft: [48, 48],
      paddingBottomRight: isSmall ? [48, 120] : [64, 64],
      maxZoom: 9,
    });
    return true;
  }

  function fitIfOutOfView(features) {
    if (!state.map) return false;
    const target = Array.isArray(features) ? features : state.renderedFeatures;
    const viewBounds = state.map.getBounds();
    const anyVisible = target.some((f) => {
      const fb = getFeatureLatLngBounds(f);
      return fb && fb.isValid() && viewBounds.intersects(fb);
    });
    if (anyVisible) return false;
    return fitToFeatures(target, true);
  }

  function closeDetail() {
    const drawer = document.getElementById("detail-drawer");
    if (drawer) {
      drawer.classList.remove("is-open");
      drawer.setAttribute("aria-hidden", "true");
      drawer.hidden = true;
    }
    state.selectedFeature = null;
    state.stackedFeatures = [];
    state.stackedIndex = 0;
    applySelectionStyles(null);
  }

  /* ------------------------------------------------------------------ */
  /* UI Controls & Toast                                                */
  /* ------------------------------------------------------------------ */
  function showToast(msg) {
    const toast = document.getElementById("toast");
    if (!toast || !msg) return;
    toast.textContent = String(msg);
    toast.hidden = false;
    toast.classList.add("is-visible");
    if (state.toastTimer) window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => {
      toast.classList.remove("is-visible");
      toast.hidden = true;
      state.toastTimer = null;
    }, 2600);
  }

  function applyTheme(theme) {
    const next = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", next);
    const btn = document.getElementById("toggle-theme");
    const label = document.getElementById("theme-btn-label");
    if (btn) {
      btn.setAttribute("aria-pressed", String(next === "dark"));
      btn.classList.toggle("is-active", next === "dark");
    }
    if (label) {
      label.textContent = next === "dark" ? "亮色" : "暗色";
    }
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch (_) {
      /* ignore storage errors */
    }
    if (state.selectedFeatureId) {
      applySelectionStyles(state.selectedFeatureId);
    }
  }

  function collapseSidebarOnMobile() {
    if (window.innerWidth > 900) return;
    const sidebar = document.getElementById("sidebar");
    const toggle = document.getElementById("sidebar-toggle");
    if (sidebar && !sidebar.classList.contains("collapsed")) {
      sidebar.classList.add("collapsed");
      if (toggle) toggle.setAttribute("aria-expanded", "false");
    }
  }

  function syncSidebarBackdrop() {
    const sidebar = document.getElementById("sidebar");
    const backdrop = document.getElementById("sidebar-backdrop");
    const toggle = document.getElementById("sidebar-toggle");
    if (!sidebar) return;
    const isOpen = !sidebar.classList.contains("collapsed");
    if (toggle) toggle.setAttribute("aria-expanded", String(isOpen));
    if (backdrop) {
      backdrop.classList.toggle("is-visible", isOpen && window.innerWidth <= 900);
    }
  }

  function bindInternalControls() {
    // Theme toggle
    let savedTheme = "light";
    try {
      const s = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (s === "dark" || s === "light") savedTheme = s;
    } catch (_) {
      /* ignore */
    }
    applyTheme(savedTheme);

    const themeBtn = document.getElementById("toggle-theme");
    if (themeBtn) {
      themeBtn.addEventListener("click", () => {
        const cur = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
        applyTheme(cur === "dark" ? "light" : "dark");
      });
    }

    // Spaceports toggle
    const spBtn = document.getElementById("toggle-spaceports");
    if (spBtn) {
      spBtn.addEventListener("click", () => {
        state.showSpaceports = !state.showSpaceports;
        spBtn.classList.toggle("is-active", state.showSpaceports);
        spBtn.setAttribute("aria-pressed", String(state.showSpaceports));
        renderSpaceports();
        showToast(state.showSpaceports ? "已顯示航太發射場" : "已隱藏航太發射場");
      });
    }

    // Labels toggle
    const lblBtn = document.getElementById("toggle-labels");
    if (lblBtn) {
      lblBtn.addEventListener("click", () => {
        state.showLabels = !state.showLabels;
        lblBtn.classList.toggle("is-active", state.showLabels);
        lblBtn.setAttribute("aria-pressed", String(state.showLabels));
        scheduleLabelLayout();
        showToast(state.showLabels ? "已顯示地圖標註" : "已隱藏地圖標註");
      });
    }

    // Fit All button
    const fitAllBtn = document.getElementById("fit-all-btn");
    if (fitAllBtn) {
      fitAllBtn.addEventListener("click", () => {
        if (fitToFeatures(state.renderedFeatures, false)) {
          showToast("已縮放至目前所有篩選通告");
        }
      });
    }

    // Reset View button
    const resetViewBtn = document.getElementById("reset-view-btn");
    if (resetViewBtn) {
      resetViewBtn.addEventListener("click", () => {
        if (state.map) {
          state.map.flyTo(DEFAULT_CENTER, DEFAULT_ZOOM, { duration: 0.45 });
          showToast("已重設至台海與東亞預設視角");
        }
      });
    }

    // Clear Event overlay button
    const clearEventBtn = document.getElementById("clear-event-btn");
    if (clearEventBtn) {
      clearEventBtn.addEventListener("click", () => {
        clearEventOverlay();
        showToast("已清除事件彈道覆蓋層");
      });
    }

    // Detail drawer close
    const drawerClose = document.getElementById("drawer-close");
    if (drawerClose) {
      drawerClose.addEventListener("click", closeDetail);
    }

    // Mobile legend toggle (start collapsed on very narrow screens)
    const legend = document.getElementById("map-legend");
    const legendToggle = document.getElementById("legend-toggle");
    if (legend && legendToggle) {
      if (window.innerWidth <= 640) {
        legend.classList.add("is-collapsed");
        legendToggle.setAttribute("aria-expanded", "false");
      }
      legendToggle.addEventListener("click", () => {
        const collapsed = legend.classList.toggle("is-collapsed");
        legendToggle.setAttribute("aria-expanded", String(!collapsed));
        scheduleLabelLayout();
      });
    }

    // Initial mobile sidebar state (collapsed so map is immediately usable on 390x844)
    const sidebar = document.getElementById("sidebar");
    if (sidebar && window.innerWidth <= 900) {
      sidebar.classList.add("collapsed");
    }
    syncSidebarBackdrop();

    // Observe class changes on #sidebar so backdrop & aria stay synced with @filter toggle
    if (sidebar && typeof MutationObserver !== "undefined") {
      const obs = new MutationObserver(syncSidebarBackdrop);
      obs.observe(sidebar, { attributes: true, attributeFilter: ["class"] });
    }
    const backdrop = document.getElementById("sidebar-backdrop");
    if (backdrop) {
      backdrop.addEventListener("click", collapseSidebarOnMobile);
    }

    // Keyboard Escape closes detail drawer
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        const drawer = document.getElementById("detail-drawer");
        if (drawer && !drawer.hidden) {
          closeDetail();
        }
      }
    });

    window.addEventListener("resize", () => {
      syncSidebarBackdrop();
      if (state.map) state.map.invalidateSize({ animate: false });
      scheduleLabelLayout();
    });
  }

  /* ------------------------------------------------------------------ */
  /* Map Initialization                                                 */
  /* ------------------------------------------------------------------ */
  function initMap() {
    const mapEl = document.getElementById("map");
    if (!mapEl || typeof L === "undefined") {
      console.error("NOTAMalert map.js: Leaflet or #map container missing.");
      return;
    }

    const map = L.map(mapEl, {
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
      minZoom: 3,
      maxZoom: 15,
      zoomControl: false,
      worldCopyJump: true,
    });
    state.map = map;

    // Position zoom control cleanly bottom-right (away from top-right action buttons & detail drawer)
    L.control.zoom({ position: "bottomright" }).addTo(map);

    // OpenStreetMap default basemap (inverted smoothly via CSS in dark mode)
    state.tileLayer = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap contributors",
      maxZoom: 19,
    }).addTo(map);

    // Dedicated panes for clean visual layering & collision-free labels
    const airwayHaloPane = map.createPane("airwayHaloPane");
    airwayHaloPane.style.zIndex = 410;
    const airwayPane = map.createPane("airwayPane");
    airwayPane.style.zIndex = 420;
    const waypointPane = map.createPane("waypointPane");
    waypointPane.style.zIndex = 460;
    const spaceportPane = map.createPane("spaceportPane");
    spaceportPane.style.zIndex = 470;
    const eventPane = map.createPane("eventPane");
    eventPane.style.zIndex = 520;
    const leaderPane = map.createPane("leaderPane");
    leaderPane.style.zIndex = 640;
    leaderPane.style.pointerEvents = "none";
    const labelPane = map.createPane("labelPane");
    labelPane.style.zIndex = 650;

    state.leaderRenderer = L.svg({ pane: "leaderPane", padding: 0.25 });

    state.featureLayerGroup = L.layerGroup().addTo(map);
    state.waypointLayerGroup = L.layerGroup().addTo(map);
    state.spaceportLayerGroup = L.layerGroup().addTo(map);
    state.eventLayerGroup = L.layerGroup().addTo(map);
    state.leaderLayerGroup = L.layerGroup().addTo(map);
    state.labelLayerGroup = L.layerGroup().addTo(map);

    map.on("zoomend moveend", scheduleLabelLayout);
    map.on("zoomstart movestart", () => {
      if (state.labelLayerGroup) state.labelLayerGroup.clearLayers();
      if (state.leaderLayerGroup) state.leaderLayerGroup.clearLayers();
    });

    bindInternalControls();
  }

  /* ------------------------------------------------------------------ */
  /* Public API                                                         */
  /* ------------------------------------------------------------------ */
  window.NotamMap = {
    renderFeatures,
    renderSpaceports,
    focusFeature,
    fitToFeatures,
    fitIfOutOfView,
    closeDetail,
    focusEvent,
    clearEventOverlay,
    showToast,
    onFeatureSelect(cb) {
      if (typeof cb === "function") state.featureSelectCbs.push(cb);
    },
    onJumpToEvent(cb) {
      if (typeof cb === "function") state.jumpToEventCbs.push(cb);
    },
    invalidateSize() {
      if (state.map) {
        state.map.invalidateSize({ animate: false });
        scheduleLabelLayout();
      }
    },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initMap);
  } else {
    initMap();
  }
})();
