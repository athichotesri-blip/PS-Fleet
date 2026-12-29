/* =========================================================================
 * PS Fleet — แปลงนอกแผน (Besttech SmartFarm) & ระบบวิเคราะห์ % ตัดจริงจากรอย GPS
 * - โหลดสดจาก GAS_FLEET_URL?action=outplan อัตโนมัติ (Fallback: data/outplan_snapshot.json)
 * - จัดกลุ่ม 3 ระดับเหมือนแท็บประจำวัน: รองผู้จัดการ → หัวหน้าหน่วย → รหัสรถตัด (รวม T1 ใต้ทีม T63)
 * - วิเคราะห์รอย GPS จริง (Swath 1.8m + Morphological Closing 2.0m + ตัดเส้นกระโดดข้าม > 100m)
 * ========================================================================= */
(function () {
  'use strict';

  var CACHE_KEY = 'ps_outplan_cache_v1';
  var MAX_CUT_SEG_M = 100; // ตัดเส้นวิ่งข้ามแปลง / GPS กระโดด > 100 ม. (เช่น เส้นข้ามพื้นที่ว่างตรงกลาง)

  var state = {
    loaded: false,
    loading: false,
    source: '', // 'live' | 'cache' | 'snapshot'
    gasSupportsOutplan: null, // null=unknown, true=live GAS updated, false=old GAS
    updatedAt: '',
    outplan: [],
    jobsByCode: {},
    outplanById: {},
    detailCache: {},
    sampleDetailsLoaded: false,
    sampleDetails: {},
    // modal filter state
    modalOpen: false,
    search: '',
    mgr: '',
    sup: '',
    chip: 'all', // all | cut | uncut | hasCode | custom | mismatch
    collapsed: {},
    // map layer state
    layerVisible: false,
    outplanLayer: null,
    polyById: {},
    // active track overlay state
    trackLayer: null,
    hullLayer: null,
    showHull: false,
    activeTrackInfo: null
  };

  // ---------------- Utilities ----------------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtArea(n) {
    var v = parseFloat(n) || 0;
    return v.toLocaleString('th-TH', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  }
  function fmtInt(n) {
    return (parseInt(n, 10) || 0).toLocaleString('th-TH');
  }
  function compareThai(a, b) {
    return String(a || '').localeCompare(String(b || ''), 'th');
  }
  function compareCode(a, b) {
    var sa = String(a || ''), sb = String(b || '');
    var ma = sa.match(/^([A-Z\s]+?)(\d+)$/i);
    var mb = sb.match(/^([A-Z\s]+?)(\d+)$/i);
    if (ma && mb && ma[1].trim().toUpperCase() === mb[1].trim().toUpperCase()) {
      return parseInt(ma[2], 10) - parseInt(mb[2], 10);
    }
    return sa.localeCompare(sb, 'th');
  }
  function fmtShortTime(isoStr) {
    if (!isoStr) return '';
    var d = new Date(isoStr);
    if (isNaN(d.getTime())) return '';
    try {
      return d.toLocaleString('th-TH', {
        timeZone: 'Asia/Bangkok',
        day: '2-digit', month: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
      });
    } catch (e) {
      return isoStr.slice(0, 16).replace('T', ' ');
    }
  }
  function getGasUrl() {
    if (typeof window.PS_GAS_FLEET_URL === 'string' && window.PS_GAS_FLEET_URL) return window.PS_GAS_FLEET_URL;
    return '';
  }
  function getMap() {
    return window._PS_MAP || null;
  }
  function getCanvasRenderer() {
    return window._PS_CANVAS_RENDERER || undefined;
  }
  function getTeamMap() {
    var m = {};
    (window._TEAM_CONFIG || []).forEach(function (r) {
      var g = String(r.group || '').trim().toUpperCase();
      if (g) m[g] = { manager: String(r.manager || '').trim(), supervisor: String(r.supervisor || '').trim() };
    });
    return m;
  }
  function getTeamForCutter(code) {
    var c = String(code || '').trim().toUpperCase();
    var tmap = getTeamMap();
    if (tmap[c]) return tmap[c];
    var resFor = (typeof window.getReserveFor === 'function') ? window.getReserveFor(c) : '';
    if (resFor && tmap[resFor]) return tmap[resFor];
    return { manager: 'ไม่ระบุสาย / อื่นๆ', supervisor: 'ไม่ระบุหัวหน้าหน่วย' };
  }
  function fetchJsonTimeout(url, ms) {
    var timeoutMs = ms || 20000;
    if (typeof window.fetchWithTimeout === 'function') {
      return window.fetchWithTimeout(url, { cache: 'no-store' }, timeoutMs).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      });
    }
    return fetch(url, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  // ---------------- Data Hydrate & Load ----------------
  function applyDataset(data, sourceName) {
    if (!data || !Array.isArray(data.outplan)) return false;
    state.outplan = data.outplan;
    state.jobsByCode = (data.jobsByCode && typeof data.jobsByCode === 'object') ? data.jobsByCode : {};
    state.outplanById = {};
    for (var i = 0; i < state.outplan.length; i++) {
      var item = state.outplan[i];
      if (item && item.id) state.outplanById[String(item.id)] = item;
    }
    state.source = sourceName || data.source || 'snapshot';
    state.updatedAt = data.updatedAt || '';
    state.loaded = true;
    renderHomeCard();
    updateDrawerToggleLabel();
    if (state.layerVisible) renderMapLayer();
    if (state.modalOpen) {
      populateModalTeamSelects();
      renderModalBody();
    }
    return true;
  }

  function loadCachedDataset() {
    try {
      var raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return false;
      var parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.outplan) && parsed.outplan.length > 0) {
        return applyDataset(parsed, parsed.source === 'live' ? 'cache' : 'snapshot');
      }
      // ล้างแคชว่างที่อาจหลงเหลือจาก session ชนกัน
      localStorage.removeItem(CACHE_KEY);
    } catch (e) {}
    return false;
  }

  function saveCachedDataset(data) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(data));
    } catch (e) {}
  }

  function loadSnapshotFallback() {
    var ver = encodeURIComponent(window.PS_DATA_VERSION || '20261229');
    return fetchJsonTimeout('data/outplan_snapshot.json?v=' + ver, 12000).then(function (snap) {
      if (snap && Array.isArray(snap.outplan)) {
        applyDataset(snap, 'snapshot');
        return true;
      }
      return false;
    }).catch(function () { return false; });
  }

  function loadData(forceRefresh) {
    if (state.loading) return Promise.resolve();
    state.loading = true;
    renderHomeCard();

    var gasUrl = getGasUrl();
    var tryLive = (gasUrl && navigator.onLine !== false);
    var p = Promise.resolve(false);

    if (tryLive) {
      var liveUrl = gasUrl + '?action=outplan' + (forceRefresh ? '&refresh=1' : '') + '&_t=' + Date.now();
      p = fetchJsonTimeout(liveUrl, 25000).then(function (data) {
        // ยอมรับเฉพาะผลลัพธ์ที่มีแปลงจริง (>0) ห้ามเอาอาเรย์ว่างไปทับข้อมูลเดิม!
        if (data && data.ok === true && Array.isArray(data.outplan) && data.outplan.length > 0) {
          state.gasSupportsOutplan = true;
          applyDataset(data, 'live');
          saveCachedDataset(data);
          return true;
        }
        if (data && data.ok === true && data.plots) {
          state.gasSupportsOutplan = false;
        }
        return false;
      }).catch(function () { return false; });
    }

    return p.then(function (gotLive) {
      if (gotLive) return true;
      if (!state.loaded) return loadSnapshotFallback();
      return true;
    }).finally(function () {
      state.loading = false;
      renderHomeCard();
      if (state.modalOpen) renderModalBody();
    });
  }

  // ---------------- Source Badge Helper ----------------
  function sourceBadgeHtml() {
    if (state.loading && !state.loaded) {
      return '<span class="op-src-pill">⏳ กำลังโหลด...</span>';
    }
    var ts = fmtShortTime(state.updatedAt);
    if (state.source === 'live') {
      return '<span class="op-src-pill is-live">🟢 สด Besttech' + (ts ? ' · ' + esc(ts) : '') + '</span>';
    }
    if (state.source === 'cache') {
      return '<span class="op-src-pill is-snap">💾 แคชล่าสุด' + (ts ? ' · ' + esc(ts) : '') + '</span>';
    }
    return '<span class="op-src-pill is-snap">📦 ข้อมูล ' + (ts ? esc(ts) : 'ล่าสุด') + '</span>';
  }

  // ---------------- 1. Home Summary Card ----------------
  function computeSummary(list) {
    var totalPlots = list.length;
    var totalArea = 0;
    var estCutArea = 0;
    var cutPlots = 0;
    var withCode = 0;
    var customPlots = 0;
    var mismatchPlots = 0;
    var cutterSet = {};
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      var a = parseFloat(it.area) || 0;
      var p = parseFloat(it.prog) || 0;
      totalArea += a;
      estCutArea += a * Math.min(100, Math.max(0, p)) / 100;
      if (p > 0) cutPlots++;
      if (it.hasCode) withCode++; else customPlots++;
      if (it.labelCutter) mismatchPlots++;
      if (it.cutter) cutterSet[it.cutter] = true;
    }
    return {
      totalPlots: totalPlots,
      totalArea: totalArea,
      estCutArea: estCutArea,
      cutPlots: cutPlots,
      withCode: withCode,
      customPlots: customPlots,
      mismatchPlots: mismatchPlots,
      cutters: Object.keys(cutterSet).length
    };
  }

  function renderHomeCard() {
    var el = document.getElementById('home-outplan-card');
    if (!el) return;
    if (!state.loaded) {
      el.innerHTML =
        '<div class="op-home-card">' +
          '<div class="op-home-card-head">' +
            '<div class="op-home-title">🟠 แปลงนอกแผน (Besttech)</div>' +
            '<span class="op-src-pill">⏳ กำลังโหลด...</span>' +
          '</div>' +
          '<div style="font-size:12.5px;opacity:0.8">กำลังดึงข้อมูลแปลงนอกแผนและงานตัดจาก Besttech...</div>' +
        '</div>';
      return;
    }
    var s = computeSummary(state.outplan);
    var mismatchHtml = s.mismatchPlots > 0
      ? '<span class="op-mismatch-pill">⚠️ ชื่อแปลงไม่ตรงรถตัดจริง ' + s.mismatchPlots + ' แปลง</span>'
      : '';

    el.innerHTML =
      '<div class="op-home-card">' +
        '<div class="op-home-card-head">' +
          '<div class="op-home-title">🟠 สรุปแปลงนอกแผน (Besttech)</div>' +
          '<div class="op-home-actions">' +
            '<button type="button" class="op-btn-open" onclick="window.PSOutPlan.openModal()">ดูทั้งหมด ▸</button>' +
          '</div>' +
        '</div>' +
        '<div class="op-home-grid">' +
          '<div class="op-home-stat">' +
            '<div class="op-home-stat-lbl">แปลงนอกแผนรวม</div>' +
            '<div class="op-home-stat-val">' + fmtInt(s.totalPlots) + ' แปลง</div>' +
            '<div class="op-home-stat-sub">' + fmtArea(s.totalArea) + ' ไร่</div>' +
          '</div>' +
          '<div class="op-home-stat">' +
            '<div class="op-home-stat-lbl">เข้าตัดแล้ว (&gt;0%)</div>' +
            '<div class="op-home-stat-val">' + fmtInt(s.cutPlots) + ' แปลง</div>' +
            '<div class="op-home-stat-sub">รถตัด ' + fmtInt(s.cutters) + ' คัน</div>' +
          '</div>' +
          '<div class="op-home-stat">' +
            '<div class="op-home-stat-lbl">มีรหัส / วาดเอง</div>' +
            '<div class="op-home-stat-val">' + fmtInt(s.withCode) + ' / ' + fmtInt(s.customPlots) + '</div>' +
            '<div class="op-home-stat-sub">ดูแยกทีม &amp; รอยตัด</div>' +
          '</div>' +
        '</div>' +
        '<div class="op-home-foot">' +
          '<div>' + sourceBadgeHtml() + '</div>' +
          mismatchHtml +
        '</div>' +
      '</div>';
  }

  // ---------------- 2. Out-of-Plan Modal (3-Level Team Grouped) ----------------
  function populateModalTeamSelects() {
    var mgrSel = document.getElementById('op-filter-mgr');
    var supSel = document.getElementById('op-filter-sup');
    if (!mgrSel || !supSel) return;

    var mgrSet = {};
    var supByMgr = {};
    state.outplan.forEach(function (it) {
      var t = getTeamForCutter(it.cutter);
      mgrSet[t.manager] = true;
      if (!supByMgr[t.manager]) supByMgr[t.manager] = {};
      supByMgr[t.manager][t.supervisor] = true;
    });
    var mgrs = Object.keys(mgrSet).sort(compareThai);
    mgrSel.innerHTML = '<option value="">⭐ รองผู้จัดการ: ทั้งหมด</option>' +
      mgrs.map(function (m) {
        return '<option value="' + esc(m) + '"' + (state.mgr === m ? ' selected' : '') + '>⭐ ' + esc(m) + '</option>';
      }).join('');

    var supSet = {};
    if (state.mgr && supByMgr[state.mgr]) {
      supSet = supByMgr[state.mgr];
    } else {
      Object.keys(supByMgr).forEach(function (m) {
        Object.keys(supByMgr[m]).forEach(function (s) { supSet[s] = true; });
      });
    }
    var sups = Object.keys(supSet).sort(compareThai);
    if (state.sup && !supSet[state.sup]) state.sup = '';
    supSel.innerHTML = '<option value="">👤 หัวหน้าหน่วย: ทั้งหมด</option>' +
      sups.map(function (s) {
        return '<option value="' + esc(s) + '"' + (state.sup === s ? ' selected' : '') + '>👤 ' + esc(s) + '</option>';
      }).join('');
  }

  function getFilteredOutplan() {
    var q = (state.search || '').trim().toLowerCase();
    return state.outplan.filter(function (it) {
      var t = getTeamForCutter(it.cutter);
      if (state.mgr && t.manager !== state.mgr) return false;
      if (state.sup && t.supervisor !== state.sup) return false;
      if (state.chip === 'cut' && !(it.prog > 0)) return false;
      if (state.chip === 'uncut' && it.prog > 0) return false;
      if (state.chip === 'hasCode' && !it.hasCode) return false;
      if (state.chip === 'custom' && it.hasCode) return false;
      if (state.chip === 'mismatch' && !it.labelCutter) return false;
      if (q) {
        var hay = (
          (it.no || '') + ' ' +
          (it.code || '') + ' ' +
          (it.cutter || '') + ' ' +
          (it.labelCutter || '') + ' ' +
          (it.farmer || '') + ' ' +
          (it.quota || '') + ' ' +
          (it.addr || '') + ' ' +
          t.manager + ' ' + t.supervisor
        ).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function renderModalBody() {
    var subEl = document.getElementById('op-modal-sub');
    var kpiEl = document.getElementById('op-kpi-strip');
    var bodyEl = document.getElementById('op-modal-list');
    if (!bodyEl) return;

    var filtered = getFilteredOutplan();
    var sum = computeSummary(filtered);
    var allSum = computeSummary(state.outplan);

    if (subEl) {
      subEl.innerHTML = sourceBadgeHtml() +
        (state.source !== 'live'
          ? '<span>อัปเดต GAS เป็นเวอร์ชันใหม่เพื่อดึงข้อมูลสดอัตโนมัติ</span>'
          : '<span>เชื่อม Besttech SmartFarm สด</span>');
    }

    if (kpiEl) {
      kpiEl.innerHTML =
        '<div class="op-kpi-box">' +
          '<div class="op-kpi-box-lbl">แปลงที่แสดง</div>' +
          '<div class="op-kpi-box-val">' + fmtInt(sum.totalPlots) + ' <span style="font-size:11px;font-weight:600;opacity:0.75">/ ' + fmtInt(allSum.totalPlots) + '</span></div>' +
          '<div class="op-kpi-box-sub">' + fmtArea(sum.totalArea) + ' ไร่</div>' +
        '</div>' +
        '<div class="op-kpi-box">' +
          '<div class="op-kpi-box-lbl">เข้าตัดแล้ว (&gt;0%)</div>' +
          '<div class="op-kpi-box-val">' + fmtInt(sum.cutPlots) + ' แปลง</div>' +
          '<div class="op-kpi-box-sub">ยังไม่ตัด ' + fmtInt(sum.totalPlots - sum.cutPlots) + ' แปลง</div>' +
        '</div>' +
        '<div class="op-kpi-box">' +
          '<div class="op-kpi-box-lbl">มีรหัส / วาดเอง</div>' +
          '<div class="op-kpi-box-val">' + fmtInt(sum.withCode) + ' / ' + fmtInt(sum.customPlots) + '</div>' +
          '<div class="op-kpi-box-sub">รถตัด ' + fmtInt(sum.cutters) + ' คัน</div>' +
        '</div>' +
        '<div class="op-kpi-box">' +
          '<div class="op-kpi-box-lbl">ประเมินตาม % Besttech</div>' +
          '<div class="op-kpi-box-val">' + fmtArea(sum.estCutArea) + ' ไร่</div>' +
          '<div class="op-kpi-box-sub">กด "รอยตัด" เช็ก % จริง</div>' +
        '</div>';
    }

    // Update chip active states & counts
    var chipBar = document.getElementById('op-chip-bar');
    if (chipBar) {
      var chips = [
        { k: 'all', lbl: 'ทั้งหมด (' + allSum.totalPlots + ')' },
        { k: 'cut', lbl: 'ตัดแล้ว (' + allSum.cutPlots + ')' },
        { k: 'uncut', lbl: 'ยังไม่ตัด (' + (allSum.totalPlots - allSum.cutPlots) + ')' },
        { k: 'hasCode', lbl: 'มีรหัส (' + allSum.withCode + ')' },
        { k: 'custom', lbl: 'วาดเอง (' + allSum.customPlots + ')' }
      ];
      if (allSum.mismatchPlots > 0) {
        chips.push({ k: 'mismatch', lbl: '⚠️ ป้ายไม่ตรงรถตัด (' + allSum.mismatchPlots + ')' });
      }
      chipBar.innerHTML = chips.map(function (c) {
        return '<button type="button" class="op-chip' + (state.chip === c.k ? ' active' : '') +
          '" onclick="window.PSOutPlan.setChip(\'' + c.k + '\')">' + esc(c.lbl) + '</button>';
      }).join('');
    }

    if (!filtered.length) {
      bodyEl.innerHTML = '<div style="text-align:center;padding:32px 16px;opacity:0.75;font-weight:700">ไม่พบแปลงนอกแผนตามเงื่อนไขที่กรอง</div>';
      return;
    }

    // Build 3-level tree: mgr -> sup -> cutter -> plots[]
    var tree = {};
    filtered.forEach(function (it) {
      var t = getTeamForCutter(it.cutter);
      var m = t.manager;
      var s = t.supervisor;
      var c = it.cutter || 'ไม่ระบุรถ';
      if (!tree[m]) tree[m] = { sups: {}, plots: 0, area: 0, cutters: {} };
      tree[m].plots++;
      tree[m].area += (parseFloat(it.area) || 0);
      tree[m].cutters[c] = true;
      if (!tree[m].sups[s]) tree[m].sups[s] = { cutters: {}, plots: 0, area: 0 };
      tree[m].sups[s].plots++;
      tree[m].sups[s].area += (parseFloat(it.area) || 0);
      if (!tree[m].sups[s].cutters[c]) tree[m].sups[s].cutters[c] = [];
      tree[m].sups[s].cutters[c].push(it);
    });

    var mgrKeys = Object.keys(tree).sort(compareThai);
    var html = [];

    mgrKeys.forEach(function (mgr) {
      var mObj = tree[mgr];
      var mKey = 'm:' + mgr;
      var mCol = !!state.collapsed[mKey];
      var supKeys = Object.keys(mObj.sups).sort(compareThai);

      var supsHtml = supKeys.map(function (sup) {
        var sObj = mObj.sups[sup];
        var sKey = 's:' + mgr + '|' + sup;
        var sCol = !!state.collapsed[sKey];
        var cutterKeys = Object.keys(sObj.cutters).sort(compareCode);

        var cuttersHtml = cutterKeys.map(function (cutter) {
          var plots = sObj.cutters[cutter].slice().sort(function (a, b) {
            return (b.prog - a.prog) || (b.area - a.area);
          });
          var cArea = plots.reduce(function (acc, x) { return acc + (parseFloat(x.area) || 0); }, 0);
          var cCut = plots.filter(function (x) { return x.prog > 0; }).length;
          var resLabel = (typeof window.getReserveLabel === 'function') ? window.getReserveLabel(cutter) : '';

          var plotCardsHtml = plots.map(function (it) {
            var hasJob = Array.isArray(it.jobs) && it.jobs.length > 0;
            var jobIds = hasJob ? it.jobs.map(function (j) { return j.id; }).join(',') : '';
            var lastDate = hasJob ? (it.jobs[0].e || it.jobs[0].s || '') : '';
            var totalDistKm = hasJob
              ? (it.jobs.reduce(function (acc, j) { return acc + (parseFloat(j.d) || 0); }, 0) / 1000).toFixed(1)
              : '';
            var mismatchBadge = it.labelCutter
              ? '<div class="op-mismatch-pill">⚠️ ชื่อแปลงระบุ ' + esc(it.labelCutter) + ' → ตัดจริง ' + esc(it.cutter) + '</div>'
              : '';
            var tagHtml = it.hasCode
              ? '<span class="op-tag op-tag-code">มีรหัส ' + esc(it.code) + '</span>'
              : '<span class="op-tag op-tag-custom">วาดเอง</span>';
            var metaParts = ['📐 <b>' + fmtArea(it.area) + ' ไร่</b>'];
            if (it.farmer) metaParts.push('🌾 ' + esc(it.farmer));
            if (it.addr) metaParts.push('📍 ' + esc(it.addr));
            if (lastDate) metaParts.push('📅 ' + esc(lastDate));
            if (totalDistKm && parseFloat(totalDistKm) > 0) metaParts.push('🛣️ ' + totalDistKm + ' กม.');

            var trackBtn = hasJob
              ? '<button type="button" class="op-act-btn op-act-btn-track" onclick="window.PSOutPlan.inspectOutplan(\'' + esc(it.id) + '\')">🟡 รอยตัด/% จริง</button>'
              : '';
            var navBtn = (it.lat && it.lng)
              ? '<a class="op-act-btn op-act-btn-nav" href="https://www.google.com/maps/dir/?api=1&destination=' + it.lat + ',' + it.lng + '" target="_blank" rel="noopener">🧭 นำทาง</a>'
              : '';

            return '<div class="op-plot-card">' +
              '<div class="op-plot-top">' +
                '<div class="op-plot-name">' + esc(it.no || ('แปลง #' + it.id)) + '</div>' +
                tagHtml +
              '</div>' +
              mismatchBadge +
              '<div class="op-plot-meta">' + metaParts.join(' · ') + '</div>' +
              '<div class="op-prog-wrap">' +
                '<div class="op-prog-bar"><div class="op-prog-fill" style="width:' + Math.min(100, Math.max(0, it.prog || 0)) + '%"></div></div>' +
                '<div class="op-prog-text">Besttech ' + (it.prog || 0) + '%</div>' +
              '</div>' +
              '<div class="op-plot-btns">' +
                '<button type="button" class="op-act-btn op-act-btn-map" onclick="window.PSOutPlan.focusOutplanOnMap(\'' + esc(it.id) + '\')">🗺️ ดูแผนที่</button>' +
                trackBtn +
                navBtn +
              '</div>' +
            '</div>';
          }).join('');

          return '<div class="op-cutter-block">' +
            '<div class="op-cutter-head">' +
              '<div class="op-cutter-code">🚜 ' + esc(cutter) + (resLabel ? ' <span class="op-tag op-tag-custom">' + esc(resLabel) + '</span>' : '') + '</div>' +
              '<div class="op-cutter-stat">' + plots.length + ' แปลง (ตัดแล้ว ' + cCut + ') · ' + fmtArea(cArea) + ' ไร่</div>' +
            '</div>' +
            '<div class="op-plots-grid">' + plotCardsHtml + '</div>' +
          '</div>';
        }).join('');

        return '<div class="op-sup-group">' +
          '<button type="button" class="op-sup-head" onclick="window.PSOutPlan.toggleCollapse(\'' + esc(sKey).replace(/'/g, "\\'") + '\')">' +
            '<div><div class="op-sup-title">👤 ' + esc(sup) + '</div>' +
            '<div class="op-sup-meta">' + cutterKeys.length + ' คัน · ' + sObj.plots + ' แปลง · ' + fmtArea(sObj.area) + ' ไร่</div></div>' +
            '<span class="op-chev">' + (sCol ? '▸' : '▾') + '</span>' +
          '</button>' +
          '<div class="op-sup-body' + (sCol ? ' collapsed' : '') + '">' + cuttersHtml + '</div>' +
        '</div>';
      }).join('');

      html.push(
        '<div class="op-mgr-group">' +
          '<button type="button" class="op-mgr-head" onclick="window.PSOutPlan.toggleCollapse(\'' + esc(mKey).replace(/'/g, "\\'") + '\')">' +
            '<div><div class="op-mgr-title">⭐ ' + esc(mgr) + '</div>' +
            '<div class="op-mgr-meta">' + Object.keys(mObj.cutters).length + ' คัน · ' + mObj.plots + ' แปลง · ' + fmtArea(mObj.area) + ' ไร่</div></div>' +
            '<span class="op-chev">' + (mCol ? '▸' : '▾') + '</span>' +
          '</button>' +
          '<div class="op-mgr-body' + (mCol ? ' collapsed' : '') + '">' + supsHtml + '</div>' +
        '</div>'
      );
    });

    bodyEl.innerHTML = html.join('');
  }

  function openModal() {
    var modal = document.getElementById('outplan-modal');
    if (!modal) return;
    state.modalOpen = true;
    modal.classList.remove('hidden');
    if (!state.loaded && !state.loading) loadData(false);
    populateModalTeamSelects();
    renderModalBody();
  }

  function closeModal() {
    var modal = document.getElementById('outplan-modal');
    if (!modal) return;
    state.modalOpen = false;
    modal.classList.add('hidden');
  }

  function toggleCollapse(key) {
    state.collapsed[key] = !state.collapsed[key];
    renderModalBody();
  }
  function setChip(chip) {
    state.chip = chip || 'all';
    renderModalBody();
  }
  function onSearchInput(val) {
    state.search = val || '';
    renderModalBody();
  }
  function onMgrChange(val) {
    state.mgr = val || '';
    state.sup = '';
    populateModalTeamSelects();
    renderModalBody();
  }
  function onSupChange(val) {
    state.sup = val || '';
    renderModalBody();
  }

  // ---------------- 3. Map Layer for Out-of-Plan Polygons ----------------
  function updateDrawerToggleLabel() {
    var btn = document.getElementById('btn-toggle-outplan-layer');
    if (!btn) return;
    var cnt = state.outplan.length;
    btn.classList.toggle('active', state.layerVisible);
    btn.setAttribute('aria-pressed', state.layerVisible ? 'true' : 'false');
    btn.innerHTML = '<span>🟠 แปลงนอกแผน Besttech (' + fmtInt(cnt) + ')</span><span>' + (state.layerVisible ? 'เปิดอยู่' : 'ปิด') + '</span>';
  }

  function buildOutplanPopupHtml(it) {
    var hasJob = Array.isArray(it.jobs) && it.jobs.length > 0;
    var tag = it.hasCode ? 'มีรหัส ' + esc(it.code) : 'วาดเอง (ไม่มีในระบบ)';
    var mismatch = it.labelCutter
      ? '<div class="op-popup-mismatch">⚠️ ชื่อแปลงระบุ ' + esc(it.labelCutter) + ' แต่ <b>' + esc(it.cutter) + '</b> เข้าตัดจริง</div>'
      : '';
    var totalDistKm = hasJob
      ? (it.jobs.reduce(function (acc, j) { return acc + (parseFloat(j.d) || 0); }, 0) / 1000).toFixed(1)
      : '';
    var btBox =
      '<div class="op-popup-box">' +
        '<div class="op-popup-line">🚜 Besttech: ตัดแล้ว <b>' + (it.prog || 0) + '%</b>' +
        (totalDistKm && parseFloat(totalDistKm) > 0 ? ' · ระยะทาง ' + totalDistKm + ' กม.' : '') + '</div>' +
        (hasJob
          ? '<button type="button" class="op-popup-track-btn" onclick="window.PSOutPlan.inspectOutplan(\'' + esc(it.id) + '\')">🟡 ดูรอยตัด &amp; เช็ก % จริง</button>'
          : '<div style="font-size:11px;opacity:0.8">ยังไม่มีรอบวิ่งตัดใน Besttech</div>') +
      '</div>';
    var navLink = (it.lat && it.lng)
      ? '<a href="https://www.google.com/maps/dir/?api=1&destination=' + it.lat + ',' + it.lng + '" target="_blank" rel="noopener" ' +
        'class="inline-flex items-center gap-1 mt-1 bg-cyan-600 text-white px-2.5 py-1.5 rounded-lg font-bold text-[11px] w-full justify-center">🧭 นำทางไปแปลงนี้</a>'
      : '';

    return '<div class="text-xs space-y-1 min-w-[215px] max-w-[270px]">' +
      '<div class="op-popup-badge">🟠 แปลงนอกแผน · ' + tag + '</div>' +
      '<div style="font-size:14px;font-weight:800">' + esc(it.no) + '</div>' +
      '<div>🚜 รถตัด: <b>' + esc(it.cutter || '-') + '</b></div>' +
      mismatch +
      (it.farmer ? '<div>🌾 ชาวไร่: <b>' + esc(it.farmer) + '</b></div>' : '') +
      (it.addr ? '<div>📍 พื้นที่: ' + esc(it.addr) + '</div>' : '') +
      '<div>📐 เนื้อที่: <b>' + fmtArea(it.area) + ' ไร่</b></div>' +
      btBox +
      navLink +
    '</div>';
  }

  function renderMapLayer() {
    var map = getMap();
    if (!map || typeof L === 'undefined') return;
    if (state.outplanLayer) {
      map.removeLayer(state.outplanLayer);
      state.outplanLayer = null;
    }
    state.polyById = {};
    if (!state.layerVisible || !state.outplan.length) return;

    var grp = L.layerGroup();
    var renderer = getCanvasRenderer();
    state.outplan.forEach(function (it) {
      if (!Array.isArray(it.poly) || it.poly.length < 3) return;
      var poly = L.polygon(it.poly, {
        renderer: renderer,
        color: '#f97316',
        weight: 2.2,
        dashArray: '6 4',
        opacity: 0.95,
        fillColor: it.prog > 0 ? '#fb923c' : '#f97316',
        fillOpacity: it.prog > 0 ? 0.28 : 0.14
      });
      poly.bindPopup(function () { return buildOutplanPopupHtml(it); });
      poly.addTo(grp);
      state.polyById[String(it.id)] = poly;
    });
    grp.addTo(map);
    state.outplanLayer = grp;
  }

  function toggleLayer(forceVal) {
    state.layerVisible = (typeof forceVal === 'boolean') ? forceVal : !state.layerVisible;
    updateDrawerToggleLabel();
    renderMapLayer();
  }

  function focusOutplanOnMap(fid) {
    var it = state.outplanById[String(fid)];
    if (!it) return;
    closeModal();
    if (typeof window.switchTab === 'function') window.switchTab('map');
    if (typeof window.toggleMapDrawer === 'function') {
      try { window.toggleMapDrawer(false); } catch (e) {}
    }
    toggleLayer(true);
    setTimeout(function () {
      var map = getMap();
      var poly = state.polyById[String(fid)];
      if (map && poly) {
        map.fitBounds(poly.getBounds(), { padding: [50, 70], maxZoom: 17 });
        poly.openPopup();
      } else if (map && it.lat && it.lng) {
        map.setView([it.lat, it.lng], 16);
      }
    }, 180);
  }

  // ---------------- 4. In-Plan Popup Hook ----------------
  function getPopupBesttechHtml(plotCode) {
    var code = String(plotCode == null ? '' : plotCode).trim().replace(/\.0+$/, '');
    if (!code || !state.jobsByCode || !state.jobsByCode[code] || !state.jobsByCode[code].length) return '';
    var jobs = state.jobsByCode[code];
    var maxProg = 0;
    var cutters = [];
    var totalDist = 0;
    var ids = [];
    jobs.forEach(function (j) {
      if (j.p > maxProg) maxProg = j.p;
      if (j.c && cutters.indexOf(j.c) === -1) cutters.push(j.c);
      totalDist += (parseFloat(j.d) || 0);
      if (j.id) ids.push(j.id);
    });
    var distKm = (totalDist / 1000).toFixed(1);
    var label = 'แปลง ' + code + (cutters.length ? ' (' + cutters.join(', ') + ')' : '');
    return '<div class="op-popup-box">' +
      '<div class="op-popup-line">🚜 Besttech: ตัดแล้ว <b>' + maxProg + '%</b>' +
        (cutters.length ? ' · ' + esc(cutters.join(', ')) : '') +
        (totalDist > 0 ? ' · ' + distKm + ' กม.' : '') + '</div>' +
      '<button type="button" class="op-popup-track-btn" onclick="window.PSOutPlan.inspectPlotJobs(\'' + esc(code) + '\',\'' + esc(ids.join(',')) + '\',\'' + esc(label).replace(/'/g, "\\'") + '\')">🟡 ดูรอยตัด &amp; เช็ก % จริง</button>' +
    '</div>';
  }

  // ---------------- 5. Real GPS Swath Coverage Engine (Verified Algorithm) ----------------
  function computeRealCutStats(details) {
    if (!details || !details.length) return null;
    // ใช้กรอบแปลงของ job แรกที่มี field polygon
    var fieldRing = null;
    var gpsArea = 0;
    var maxBesttechProg = 0;
    var allPaths = [];
    var totalApiDist = 0;

    details.forEach(function (d) {
      if (!fieldRing && Array.isArray(d.field) && d.field.length >= 3) fieldRing = d.field;
      if (!gpsArea && d.gps_area) gpsArea = parseFloat(d.gps_area) || 0;
      if ((parseFloat(d.progress) || 0) > maxBesttechProg) maxBesttechProg = parseFloat(d.progress) || 0;
      totalApiDist += (parseFloat(d.distance) || 0);
      if (Array.isArray(d.paths) && d.paths.length >= 2) allPaths.push(d.paths);
    });
    if (!fieldRing || !allPaths.length) return null;

    // Project lat/lng -> local meters around centroid
    var lat0 = 0, lng0 = 0;
    for (var i = 0; i < fieldRing.length; i++) {
      lat0 += fieldRing[i][0];
      lng0 += fieldRing[i][1];
    }
    lat0 /= fieldRing.length;
    lng0 /= fieldRing.length;
    var M_LAT = 111132.95;
    var M_LNG = 111320.0 * Math.cos(lat0 * Math.PI / 180);

    var fxy = fieldRing.map(function (pt) {
      return [(pt[1] - lng0) * M_LNG, (pt[0] - lat0) * M_LAT];
    });

    // Compute exact polygon area (fallback if gps_area missing)
    var polyAreaSqm = 0;
    for (var k = 0; k < fxy.length; k++) {
      var a = fxy[k], b = fxy[(k + 1) % fxy.length];
      polyAreaSqm += (a[0] * b[1] - b[0] * a[1]);
    }
    polyAreaSqm = Math.abs(polyAreaSqm) / 2;
    if (!gpsArea && polyAreaSqm > 0) gpsArea = polyAreaSqm / 1600;

    var minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
    for (var j = 0; j < fxy.length; j++) {
      if (fxy[j][0] < minx) minx = fxy[j][0];
      if (fxy[j][0] > maxx) maxx = fxy[j][0];
      if (fxy[j][1] < miny) miny = fxy[j][1];
      if (fxy[j][1] > maxy) maxy = fxy[j][1];
    }
    var w = maxx - minx, h = maxy - miny;
    if (w < 2 || h < 2) return null;

    // Adaptive cell size: 0.6m default, up to 1.2m for huge plots so grid stays super fast on mobile
    var maxDim = Math.max(w, h);
    var CELL = Math.max(0.6, Math.min(1.2, maxDim / 340));
    var nx = Math.ceil(w / CELL) + 2;
    var ny = Math.ceil(h / CELL) + 2;
    var size = nx * ny;

    // 1) Scanline polygon fill for field mask
    var fieldMask = new Uint8Array(size);
    var fieldCells = 0;
    var nVert = fxy.length;
    var inter = [];
    for (var iy = 0; iy < ny; iy++) {
      var y = miny + (iy + 0.5) * CELL;
      inter.length = 0;
      for (var e = 0; e < nVert; e++) {
        var p1 = fxy[e], p2 = fxy[(e + 1) % nVert];
        if ((p1[1] <= y && y < p2[1]) || (p2[1] <= y && y < p1[1])) {
          inter.push(p1[0] + (y - p1[1]) * (p2[0] - p1[0]) / (p2[1] - p1[1]));
        }
      }
      if (inter.length < 2) continue;
      inter.sort(function (u, v) { return u - v; });
      var rowOff = iy * nx;
      for (var m = 0; m + 1 < inter.length; m += 2) {
        var ix0 = Math.max(0, Math.ceil((inter[m] - minx) / CELL - 0.5));
        var ix1 = Math.min(nx - 1, Math.floor((inter[m + 1] - minx) / CELL - 0.5));
        for (var ix = ix0; ix <= ix1; ix++) {
          fieldMask[rowOff + ix] = 1;
          fieldCells++;
        }
      }
    }
    if (fieldCells === 0) return null;

    // 2) Build clean track polylines (splitting at jumps > MAX_CUT_SEG_M) and rasterize swath (r=0.9m)
    var swathR = 0.9;
    var rCells = Math.ceil(swathR / CELL);
    var swathDisk = [];
    for (var dy = -rCells; dy <= rCells; dy++) {
      for (var dx = -rCells; dx <= rCells; dx++) {
        if ((dx * CELL) * (dx * CELL) + (dy * CELL) * (dy * CELL) <= swathR * swathR) {
          swathDisk.push([dx, dy]);
        }
      }
    }

    var cov = new Uint8Array(size);
    var cleanPolylines = [];
    var jumpSegments = [];
    var cleanDistM = 0;

    allPaths.forEach(function (pts) {
      var curLine = [pts[0]];
      for (var idx = 0; idx < pts.length - 1; idx++) {
        var aLL = pts[idx], bLL = pts[idx + 1];
        var x1 = (aLL[1] - lng0) * M_LNG, y1 = (aLL[0] - lat0) * M_LAT;
        var x2 = (bLL[1] - lng0) * M_LNG, y2 = (bLL[0] - lat0) * M_LAT;
        var d = Math.hypot(x2 - x1, y2 - y1);
        if (d > MAX_CUT_SEG_M) {
          jumpSegments.push([aLL, bLL]);
          if (curLine.length >= 2) cleanPolylines.push(curLine);
          curLine = [bLL];
          continue;
        }
        curLine.push(bLL);
        cleanDistM += d;
        var steps = Math.max(1, Math.ceil(d / (CELL * 0.55)));
        for (var s = 0; s <= steps; s++) {
          var t = s / steps;
          var cx = Math.round(((x1 + t * (x2 - x1)) - minx) / CELL - 0.5);
          var cy = Math.round(((y1 + t * (y2 - y1)) - miny) / CELL - 0.5);
          for (var di = 0; di < swathDisk.length; di++) {
            var gx = cx + swathDisk[di][0];
            var gy = cy + swathDisk[di][1];
            if (gx >= 0 && gx < nx && gy >= 0 && gy < ny) {
              var pos = gy * nx + gx;
              if (fieldMask[pos]) cov[pos] = 1;
            }
          }
        }
      }
      if (curLine.length >= 2) cleanPolylines.push(curLine);
    });

    // 3) Morphological closing (closeR = 2.0m): closes small inter-row GPS gaps without inflating outer edge
    var closeR = 2.0;
    var cCells = Math.ceil(closeR / CELL);
    var cDisk = [];
    for (var cdy = -cCells; cdy <= cCells; cdy++) {
      for (var cdx = -cCells; cdx <= cCells; cdx++) {
        if ((cdx * CELL) * (cdx * CELL) + (cdy * CELL) * (cdy * CELL) <= closeR * closeR) {
          cDisk.push([cdx, cdy]);
        }
      }
    }
    var dil = new Uint8Array(size);
    for (var y0 = 0; y0 < ny; y0++) {
      var r0 = y0 * nx;
      for (var x0 = 0; x0 < nx; x0++) {
        if (!cov[r0 + x0]) continue;
        for (var k2 = 0; k2 < cDisk.length; k2++) {
          var xx = x0 + cDisk[k2][0], yy = y0 + cDisk[k2][1];
          if (xx >= 0 && xx < nx && yy >= 0 && yy < ny) dil[yy * nx + xx] = 1;
        }
      }
    }
    var cutCells = 0;
    for (var y1 = 0; y1 < ny; y1++) {
      var r1 = y1 * nx;
      for (var x1 = 0; x1 < nx; x1++) {
        var idx1 = r1 + x1;
        if (!fieldMask[idx1] || !dil[idx1]) continue;
        var ok = true;
        for (var k3 = 0; k3 < cDisk.length; k3++) {
          var ex = x1 + cDisk[k3][0], ey = y1 + cDisk[k3][1];
          if (ex < 0 || ex >= nx || ey < 0 || ey >= ny || !dil[ey * nx + ex]) {
            ok = false;
            break;
          }
        }
        if (ok) cutCells++;
      }
    }

    var actualPct = Math.min(100, Math.round((cutCells / fieldCells) * 1000) / 10);
    var actualRai = Math.round((gpsArea * actualPct / 100) * 100) / 100;
    var remainRai = Math.max(0, Math.round((gpsArea - actualRai) * 100) / 100);
    var diffPct = Math.round((maxBesttechProg - actualPct) * 10) / 10;

    return {
      gpsArea: Math.round(gpsArea * 100) / 100,
      besttechPct: Math.round(maxBesttechProg),
      actualPct: actualPct,
      actualRai: actualRai,
      remainRai: remainRai,
      diffPct: diffPct,
      cleanDistKm: Math.round((cleanDistM / 1000) * 10) / 10,
      apiDistKm: Math.round((totalApiDist / 1000) * 10) / 10,
      jumpCount: jumpSegments.length,
      cleanPolylines: cleanPolylines,
      jumpSegments: jumpSegments,
      fieldRing: fieldRing
    };
  }

  // ---------------- 6. Fetch Harvest Detail & Render Track Overlay ----------------
  function loadSampleDetailsIfNeeded() {
    if (state.sampleDetailsLoaded) return Promise.resolve(state.sampleDetails);
    var ver = encodeURIComponent(window.PS_DATA_VERSION || '20261229');
    return fetchJsonTimeout('data/outplan_detail_samples.json?v=' + ver, 10000).then(function (d) {
      state.sampleDetailsLoaded = true;
      state.sampleDetails = (d && d.details && typeof d.details === 'object') ? d.details : {};
      return state.sampleDetails;
    }).catch(function () {
      state.sampleDetailsLoaded = true;
      state.sampleDetails = {};
      return {};
    });
  }

  function showTrackBannerMessage(title, msgHtml) {
    var el = document.getElementById('harvest-track-banner');
    if (!el) return;
    el.classList.remove('hidden');
    el.innerHTML =
      '<div class="op-tb-head">' +
        '<div><div class="op-tb-title">' + esc(title) + '</div>' +
        '<div class="op-tb-sub">' + msgHtml + '</div></div>' +
        '<button type="button" class="op-tb-close" onclick="window.PSOutPlan.clearTrackOverlay()">✕ ปิด</button>' +
      '</div>';
  }

  function clearTrackOverlay() {
    var map = getMap();
    if (map && state.trackLayer) { map.removeLayer(state.trackLayer); state.trackLayer = null; }
    if (map && state.hullLayer) { map.removeLayer(state.hullLayer); state.hullLayer = null; }
    state.showHull = false;
    state.activeTrackInfo = null;
    var el = document.getElementById('harvest-track-banner');
    if (el) el.classList.add('hidden');
  }

  function toggleHullLayer() {
    var map = getMap();
    if (!map || !state.activeTrackInfo) return;
    state.showHull = !state.showHull;
    if (state.hullLayer) {
      map.removeLayer(state.hullLayer);
      state.hullLayer = null;
    }
    if (state.showHull) {
      var grp = L.layerGroup();
      state.activeTrackInfo.details.forEach(function (d) {
        if (Array.isArray(d.field_working) && d.field_working.length >= 3) {
          L.polygon(d.field_working, {
            color: '#f97316',
            weight: 2.5,
            dashArray: '6 4',
            fillColor: '#fb923c',
            fillOpacity: 0.22
          }).addTo(grp);
        }
      });
      grp.addTo(map);
      state.hullLayer = grp;
    }
    renderTrackBanner();
  }

  function renderTrackBanner() {
    var el = document.getElementById('harvest-track-banner');
    var info = state.activeTrackInfo;
    if (!el || !info) return;
    var st = info.stats;
    var cutters = [];
    var dates = [];
    info.details.forEach(function (d) {
      if (d.code && cutters.indexOf(d.code) === -1) cutters.push(d.code);
      if (d.start_date && dates.indexOf(d.start_date) === -1) dates.push(d.start_date);
    });
    var warnHtml = '';
    if (st.diffPct >= 15) {
      warnHtml = '<div class="op-tb-warn">⚠️ Besttech แจ้งสูงกว่าจริง <b>+' + st.diffPct.toFixed(1) + '%</b> (กรอบส้ม Besttech ครอบพื้นที่ว่างที่รถไม่ได้ตัด' +
        (st.jumpCount > 0 ? ' · พบเส้นวิ่งข้าม ' + st.jumpCount + ' เส้น' : '') + ')</div>';
    } else if (st.diffPct <= -15) {
      warnHtml = '<div class="op-tb-warn">ℹ️ พื้นที่ตามรอย GPS สูงกว่าที่ Besttech รายงาน (' + Math.abs(st.diffPct).toFixed(1) + '%)</div>';
    } else {
      warnHtml = '<div class="op-tb-ok">✅ ค่า % Besttech ใกล้เคียงกับรอยตัด GPS จริง (ต่างกัน ' + Math.abs(st.diffPct).toFixed(1) + '%)</div>';
    }

    var hasHull = info.details.some(function (d) { return Array.isArray(d.field_working) && d.field_working.length >= 3; });
    el.classList.remove('hidden');
    el.innerHTML =
      '<div class="op-tb-head">' +
        '<div style="min-width:0">' +
          '<div class="op-tb-title">🟡 รอยตัด GPS: ' + esc(info.label) + '</div>' +
          '<div class="op-tb-sub">🚜 ' + esc(cutters.join(', ') || '-') +
            ' · 📐 ' + fmtArea(st.gpsArea) + ' ไร่' +
            (dates.length ? ' · 📅 ' + esc(dates.join(', ')) : '') +
            ' · 🛣️ รอยตัด ' + st.cleanDistKm + ' กม.</div>' +
        '</div>' +
        '<button type="button" class="op-tb-close" onclick="window.PSOutPlan.clearTrackOverlay()">✕ ปิดรอยตัด</button>' +
      '</div>' +
      '<div class="op-tb-metrics">' +
        '<div class="op-tb-box is-real">' +
          '<div class="op-tb-box-lbl">ตัดจริง (GPS)</div>' +
          '<div class="op-tb-box-val">' + st.actualPct.toFixed(1) + '%</div>' +
          '<div class="op-tb-box-sub">' + fmtArea(st.actualRai) + ' ไร่</div>' +
        '</div>' +
        '<div class="op-tb-box is-bt">' +
          '<div class="op-tb-box-lbl">Besttech แจ้ง</div>' +
          '<div class="op-tb-box-val">' + st.besttechPct + '%</div>' +
          '<div class="op-tb-box-sub">กรอบนอกสุด</div>' +
        '</div>' +
        '<div class="op-tb-box">' +
          '<div class="op-tb-box-lbl">คงเหลือจริง</div>' +
          '<div class="op-tb-box-val">' + fmtArea(st.remainRai) + ' ไร่</div>' +
          '<div class="op-tb-box-sub">' + Math.max(0, 100 - st.actualPct).toFixed(1) + '%</div>' +
        '</div>' +
      '</div>' +
      warnHtml +
      '<div class="op-tb-foot">' +
        (hasHull
          ? '<button type="button" class="op-tb-toggle' + (state.showHull ? ' active' : '') + '" onclick="window.PSOutPlan.toggleHullLayer()">' +
              (state.showHull ? '🟧 ซ่อนกรอบส้ม Besttech' : '🟧 เทียบกรอบส้ม Besttech') + '</button>'
          : '<span></span>') +
        '<span class="op-src-pill ' + (info.source === 'live' ? 'is-live' : 'is-snap') + '">' +
          (info.source === 'live' ? '🟢 รอยตัดสด Besttech' : '📦 รอยตัดตัวอย่าง (อัปเดต GAS เพื่อดูสดทุกแปลง)') +
        '</span>' +
      '</div>';
  }

  function renderTrackOverlay(details, label, source) {
    var map = getMap();
    if (!map || typeof L === 'undefined') return;
    clearTrackOverlay();

    var stats = computeRealCutStats(details);
    if (!stats) {
      showTrackBannerMessage('⚠️ ไม่พบพิกัดรอยตัด', 'แปลงนี้ยังไม่มีข้อมูลจุด GPS ใน Besttech');
      return;
    }

    var grp = L.layerGroup();
    // 1) ขอบแปลงสีเขียวเข้มชัดเจน
    var fieldPoly = L.polygon(stats.fieldRing, {
      color: '#22c55e',
      weight: 3,
      opacity: 1,
      fillColor: '#10b981',
      fillOpacity: 0.08
    }).addTo(grp);

    // 2) เส้นวิ่งข้ามแปลง (ถ้ามี) วาดเป็นเส้นประเทาอ่อนๆ ไม่นับเข้าพื้นที่ตัด
    stats.jumpSegments.forEach(function (seg) {
      L.polyline(seg, { color: '#94a3b8', weight: 1.5, dashArray: '4 6', opacity: 0.65 }).addTo(grp);
    });

    // 3) รอยตัด GPS จริง (ขอบดำบาง + เส้นเหลืองสด เพื่อเห็นชัดบนภาพดาวเทียม)
    stats.cleanPolylines.forEach(function (line) {
      L.polyline(line, { color: '#0f172a', weight: 4.5, opacity: 0.55 }).addTo(grp);
      L.polyline(line, { color: '#facc15', weight: 2.6, opacity: 0.95 }).addTo(grp);
    });

    grp.addTo(map);
    state.trackLayer = grp;
    state.activeTrackInfo = { details: details, stats: stats, label: label, source: source };
    map.closePopup();
    map.fitBounds(fieldPoly.getBounds(), { paddingTopLeft: [30, 70], paddingBottomRight: [30, 210], maxZoom: 18 });
    renderTrackBanner();
  }

  function inspectPlotJobs(plotCode, idsCsv, label) {
    var ids = String(idsCsv || '').split(',').map(function (s) { return s.replace(/[^\d]/g, ''); }).filter(Boolean);
    if (!ids.length) return;
    closeModal();
    if (typeof window.switchTab === 'function') window.switchTab('map');
    if (typeof window.toggleMapDrawer === 'function') {
      try { window.toggleMapDrawer(false); } catch (e) {}
    }

    var cacheKey = ids.join(',');
    if (state.detailCache[cacheKey]) {
      setTimeout(function () {
        renderTrackOverlay(state.detailCache[cacheKey].details, label, state.detailCache[cacheKey].source);
      }, 150);
      return;
    }

    showTrackBannerMessage('⏳ กำลังดึงรอยตัด GPS...', 'กำลังโหลดพิกัดร่องตัดและคำนวณ % ตัดจริงสำหรับ ' + esc(label));

    var gasUrl = getGasUrl();
    var trySamplesFirst = (state.gasSupportsOutplan === false);

    function fetchLiveDetail(attempt) {
      if (!gasUrl || navigator.onLine === false) return Promise.resolve(null);
      return fetchJsonTimeout(gasUrl + '?action=harvest_detail&ids=' + encodeURIComponent(cacheKey) + '&_t=' + Date.now(), 25000)
        .then(function (data) {
          if (data && data.ok === true && Array.isArray(data.details) && data.details.length) {
            state.gasSupportsOutplan = true;
            return { details: data.details, source: 'live' };
          }
          // ถ้า GAS รองรับอยู่แล้วแต่คืนว่าง (เช่น session ชนกัน) ลองใหม่ 1 ครั้ง
          if (!attempt && data && data.ok === false) {
            return new Promise(function (resolve) {
              setTimeout(function () { resolve(fetchLiveDetail(1)); }, 700);
            });
          }
          return null;
        }).catch(function () { return null; });
    }
    function fetchSampleDetail() {
      return loadSampleDetailsIfNeeded().then(function (samples) {
        var found = [];
        ids.forEach(function (id) { if (samples[id]) found.push(samples[id]); });
        return found.length ? { details: found, source: 'sample' } : null;
      });
    }

    var seqPromise = trySamplesFirst
      ? fetchSampleDetail().then(function (r) { return r || fetchLiveDetail(); })
      : fetchLiveDetail().then(function (r) { return r || fetchSampleDetail(); });

    seqPromise.then(function (res) {
      if (res && res.details && res.details.length) {
        state.detailCache[cacheKey] = res;
        renderTrackOverlay(res.details, label, res.source);
      } else {
        showTrackBannerMessage(
          '⚠️ ต้องอัปเดตโค้ด GAS ก่อนดูรอยตัดสดทุกแปลง',
          'วางไฟล์ <b>google_apps_script_outplan_v2.gs</b> ใน Google Sheet แล้ว Deploy เวอร์ชันใหม่ — ตอนนี้สามารถทดสอบดูรอยตัดตัวอย่างได้ทันทีที่แปลง <b>692478 (J13)</b> และ <b>672311 (T37)</b>'
        );
      }
    });
  }

  function inspectOutplan(fid) {
    var it = state.outplanById[String(fid)];
    if (!it || !Array.isArray(it.jobs) || !it.jobs.length) return;
    var ids = it.jobs.map(function (j) { return j.id; }).join(',');
    inspectPlotJobs(it.code || it.id, ids, it.no || ('แปลง #' + it.id));
  }

  // ---------------- Public API & Boot ----------------
  window.PSOutPlan = {
    loadData: loadData,
    refresh: function () { return loadData(true); },
    openModal: openModal,
    closeModal: closeModal,
    toggleCollapse: toggleCollapse,
    setChip: setChip,
    onSearchInput: onSearchInput,
    onMgrChange: onMgrChange,
    onSupChange: onSupChange,
    toggleLayer: toggleLayer,
    focusOutplanOnMap: focusOutplanOnMap,
    getPopupBesttechHtml: getPopupBesttechHtml,
    inspectPlotJobs: inspectPlotJobs,
    inspectOutplan: inspectOutplan,
    clearTrackOverlay: clearTrackOverlay,
    toggleHullLayer: toggleHullLayer,
    onTeamConfigUpdated: function () {
      if (state.modalOpen) {
        populateModalTeamSelects();
        renderModalBody();
      }
    },
    _state: state
  };

  function boot() {
    var hasCache = loadCachedDataset();
    renderHomeCard();
    updateDrawerToggleLabel();
    // ถ้ายังไม่มีแคชให้โหลด snapshot แสดงทันที (ไม่รอ GAS) แล้วค่อยดึงสดหลัง fleet โหลดเสร็จ 2.5 วิ เพื่อกันล็อกอินชนกัน
    if (!hasCache) loadSnapshotFallback();
    setTimeout(function () { loadData(false); }, 2500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
