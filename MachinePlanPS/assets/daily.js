/*
 * PS Fleet — แท็บ "📅 ประจำวัน" (Daily Command Board) · แผน rev3 (23/12/2026)
 * โค้ดของโปรเจกต์เอง ไม่ใช้ไลบรารีภายนอก · อ่านข้อมูลจากชีท "API แจ้งคิว" เท่านั้น (ไม่ใช้ชีท DATA)
 *
 * กติกา (ล็อกโดยเจ้าของ rev3 · เหมือนเว็บ Truck Check):
 *  - รอบวันที่ D = [D-1 15:01:00, D 15:01:00) เวลาไทย (ถึง D 15:00:59.999)
 *  - สถานะรายแถว: ไม่มี detected_in_at = QUEUE (รอชั่ง) · มี in ไม่มี out = WEIGH_IN (อยู่ในห้องชั่ง) · มี out = WEIGH_OUT (ชั่งออกแล้ว)
 *  - เหตุการณ์ในรอบ: แจ้งคิว = queue_date+queue_time · ชั่งเข้า = detected_in_at · ชั่งออก = detected_out_at
 *    (กันเวลาซิงก์ผิดวันแบบเดียวกับ Truck Check: ถ้ามี weight_out_date แต่วันที่ของ detected_out_at ไม่ตรง
 *     ให้ถือว่าชั่งออกในรอบเมื่อ weight_out_date = วันที่ของรอบ และแสดงเวลาเป็น "-" ไม่เดาเวลา)
 *  - แถวพ่วง ".1": นับรวมตามที่ API ส่งมา (ไม่ dedupe) · ถ้าแถวพ่วงไม่มีเวลา detected_* ใช้เวลาของคิวหลัก (เหมือน Truck Check)
 *  - ตันในรอบ = ผลรวม net_weight_tons ของแถวที่ชั่งออกในรอบ
 *  - รถบรรทุก: นับทะเบียน truck_registration ไม่ซ้ำ จากแถวคิวในรอบเท่านั้น
 */
(function () {
  'use strict';

  var TZ_OFFSET = '+07:00';
  var CACHE_KEY = 'ps_daily_cache_v1';
  var REFRESH_MS = 60000;
  var HOUR_MS = 3600000;
  var DAY_MS = 86400000;

  var state = {
    events: [],
    loadedAt: 0,
    fromCache: false,
    loadError: '',
    loading: false,
    inflight: null,
    dateStr: '',
    sort: 'tons',
    filter: 'all',
    search: '',
    mgr: '',
    sup: '',
    facChip: 'open',
    facSearch: '',
    facOpen: {},
    teamCollapsed: {},
    timer: null,
    visible: false,
    activeTab: 'daily',
    sheetCode: null,
    lastSummary: null
  };

  // ---------------- Utilities ----------------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function num(v) { var n = parseFloat(String(v == null ? '' : v).replace(/,/g, '')); return isFinite(n) ? n : 0; }
  function fmtTons(n) { return (Math.round(n * 100) / 100).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function fmtInt(n) { return Number(n || 0).toLocaleString('th-TH'); }

  var bkkFmt = (typeof Intl !== 'undefined') ? new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }) : null;

  function bkkParts(ms) {
    if (bkkFmt && bkkFmt.formatToParts) {
      var o = {};
      bkkFmt.formatToParts(new Date(ms)).forEach(function (p) { o[p.type] = p.value; });
      return { y: +o.year, m: +o.month, d: +o.day, H: (+o.hour) % 24, M: +o.minute, S: +o.second };
    }
    var d = new Date(ms + 7 * HOUR_MS);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), H: d.getUTCHours(), M: d.getUTCMinutes(), S: d.getUTCSeconds() };
  }
  function bkkYmd(ms) { var p = bkkParts(ms); return '' + p.y + pad2(p.m) + pad2(p.d); }
  function fmtDateTh(dateStr) { var a = dateStr.split('-'); return a[2] + '/' + a[1] + '/' + a[0]; }
  function fmtFull(ms) { var p = bkkParts(ms); return pad2(p.d) + '/' + pad2(p.m) + '/' + p.y + ' ' + pad2(p.H) + ':' + pad2(p.M) + ':' + pad2(p.S); }
  function fmtHM(ms) { if (ms == null || isNaN(ms)) return '-'; var p = bkkParts(ms); return pad2(p.H) + ':' + pad2(p.M); }
  function fmtDayHM(ms) { if (ms == null || isNaN(ms)) return '-'; var p = bkkParts(ms); return pad2(p.d) + '/' + pad2(p.m) + ' ' + pad2(p.H) + ':' + pad2(p.M); }

  function addDays(dateStr, n) {
    var a = dateStr.split('-').map(Number);
    var d = new Date(Date.UTC(a[0], a[1] - 1, a[2]) + n * DAY_MS);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }

  // รอบวันที่ D = [D-1 15:01:00, D 15:01:00) เวลาไทย
  function getCycleBounds(dateStr) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')) return null;
    var startMs = Date.parse(addDays(dateStr, -1) + 'T15:01:00' + TZ_OFFSET);
    var endExclusiveMs = Date.parse(dateStr + 'T15:01:00' + TZ_OFFSET);
    return { startMs: startMs, endExclusiveMs: endExclusiveMs, endMs: endExclusiveMs - 1 };
  }
  function inCycle(ms, b) { return ms != null && !isNaN(ms) && ms >= b.startMs && ms < b.endExclusiveMs; }

  // รอบปัจจุบัน: เลย 15:01 แล้ว = รอบของพรุ่งนี้
  function getCurrentCycleDateStr(nowMs) {
    var p = bkkParts(nowMs == null ? Date.now() : nowMs);
    var today = p.y + '-' + pad2(p.m) + '-' + pad2(p.d);
    var after = p.H > 15 || (p.H === 15 && p.M >= 1);
    return after ? addDays(today, 1) : today;
  }

  function parseQueueMs(dateYmd, timeStr) {
    var d = String(dateYmd || '').trim();
    var t = String(timeStr || '').trim();
    if (!/^\d{8}$/.test(d) || !/^\d{1,2}:\d{2}(:\d{2})?$/.test(t)) return null;
    if (t.length <= 5) t += ':00';
    if (t.length === 7) t = '0' + t;
    var ms = Date.parse(d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8) + 'T' + t + TZ_OFFSET);
    return isNaN(ms) ? null : ms;
  }
  function parseIso(v) {
    var s = String(v || '').trim();
    if (!s) return null;
    var ms = Date.parse(s);
    return isNaN(ms) ? null : ms;
  }

  // ---------------- CSV parsing ----------------
  function parseCsv(text) {
    if (typeof window.parseCsvLines === 'function') return window.parseCsvLines(text);
    var rows = [], row = [], field = '', inQ = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (inQ) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
        else field += c;
      } else if (c === '"') inQ = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  function normCid(v) { return String(v == null ? '' : v).trim().replace(/\.0+$/, ''); }
  function normPlate(v) { return String(v == null ? '' : v).trim().replace(/\s+/g, ''); }

  function parseDailySheetCsv(text, idMap) {
    var rows = parseCsv(String(text || ''));
    if (!rows.length) return { events: [], header: [] };
    var header = rows[0].map(function (h) { return String(h || '').trim(); });
    var idx = {};
    header.forEach(function (h, i) { idx[h.toLowerCase()] = i; });
    function col(r, name) { var i = idx[name.toLowerCase()]; return i == null ? '' : String(r[i] == null ? '' : r[i]).trim(); }
    var map = idMap || {};
    var events = [];
    for (var i = 1; i < rows.length; i++) {
      var r = rows[i];
      var qno = col(r, 'queue_no');
      if (!qno && !col(r, 'cutter_id')) continue;
      var isChild = qno.indexOf('.') !== -1 && !/\.0+$/.test(qno);
      var cid = normCid(col(r, 'cutter_id'));
      var mapped = cid && map[cid] ? String(map[cid]).trim().toUpperCase() : '';
      events.push({
        qno: qno,
        base: qno.split('.')[0],
        isChild: isChild,
        qDate: col(r, 'queue_date'),
        qTime: col(r, 'queue_time'),
        qMs: parseQueueMs(col(r, 'queue_date'), col(r, 'queue_time')),
        cid: cid,
        code: mapped,
        cname: col(r, 'cutter_name'),
        plate: normPlate(col(r, 'truck_registration')),
        trailer: normPlate(col(r, 'trailer_registration')),
        ttype: col(r, 'truck_type'),
        carrier: col(r, 'carrier_name'),
        wInDate: col(r, 'weight_in_date'),
        wOutDate: col(r, 'weight_out_date'),
        net: num(col(r, 'net_weight_tons')),
        inIso: col(r, 'detected_in_at'),
        outIso: col(r, 'detected_out_at'),
        inherited: false
      });
    }
    // แถวพ่วง .1 ที่ไม่มีเวลา detected_* ใช้เวลาของคิวหลัก (เหมือน Truck Check)
    var parents = {};
    events.forEach(function (e) { if (!e.isChild) parents[e.base] = e; });
    events.forEach(function (e) {
      if (e.isChild && parents[e.base]) {
        var p = parents[e.base];
        if (!e.inIso && p.inIso) { e.inIso = p.inIso; e.inherited = true; }
        if (!e.outIso && p.outIso) { e.outIso = p.outIso; e.inherited = true; }
      }
      e.inMs = parseIso(e.inIso);
      e.outMs = parseIso(e.outIso);
      e.status = e.outIso ? 'WEIGH_OUT' : (e.inIso ? 'WEIGH_IN' : 'QUEUE');
    });
    return { events: events, header: header };
  }

  // ---------------- Summary ----------------
  function getPlanGroups() {
    try {
      if (typeof PLAN_GROUPS_SET !== 'undefined' && PLAN_GROUPS_SET && PLAN_GROUPS_SET.size) return Array.from(PLAN_GROUPS_SET);
    } catch (e) {}
    var s = {};
    var src = window._PLANS_GROUP_SUMMARY || {};
    Object.keys(src).forEach(function (k) { var g = src[k] && src[k].group; if (g) s[String(g).trim().toUpperCase()] = 1; });
    return Object.keys(s);
  }
  function getTeamMap() {
    var m = {};
    (window._TEAM_CONFIG || []).forEach(function (r) {
      var g = String(r.group || '').trim().toUpperCase();
      if (g) m[g] = { manager: String(r.manager || '').trim(), supervisor: String(r.supervisor || '').trim() };
    });
    return m;
  }
  function codeSortKey(code) {
    var m = /^([A-Z ]*?)\s*(\d+)$/.exec(code);
    return m ? [m[1].trim(), parseInt(m[2], 10)] : [code, 0];
  }
  function compareCode(a, b) {
    var ka = codeSortKey(a), kb = codeSortKey(b);
    if (ka[0] !== kb[0]) return ka[0] < kb[0] ? -1 : 1;
    return ka[1] - kb[1];
  }

  function getReserveMap() {
    return (window.PS_RESERVE_TEAM && typeof window.PS_RESERVE_TEAM === 'object') ? window.PS_RESERVE_TEAM : { T1: 'T63' };
  }
  function getReserveLabelText(code) {
    if (typeof window.getReserveLabel === 'function') return window.getReserveLabel(code);
    var m = (window.PS_RESERVE_LABEL && typeof window.PS_RESERVE_LABEL === 'object') ? window.PS_RESERVE_LABEL : { T1: 'รถสำรอง T63' };
    return m[String(code || '').trim().toUpperCase()] || '';
  }
  function compareThai(a, b) {
    return String(a || '').localeCompare(String(b || ''), 'th');
  }
  function newGroup(code, kind) {
    return { code: code, kind: kind, reserveFor: '', reserveLabel: '', noPlan: false, cids: {}, cnames: {}, rows: [], tons: 0, outCnt: 0, queueCnt: 0, inCnt: 0, plates: {}, factoryPlates: 0, outPlates: 0, cyclePlates: 0, rank: 0 };
  }

  function buildDailySummary(dateStr, eventsArg) {
    var b = getCycleBounds(dateStr);
    var events = eventsArg || state.events;
    var cycleYmd = dateStr.replace(/-/g, '');
    var planGroups = getPlanGroups();
    var planSet = {};
    planGroups.forEach(function (g) { planSet[g] = 1; });
    var reserveMap = getReserveMap();
    var team = getTeamMap();
    var groups = {};
    planGroups.forEach(function (g) { groups[g] = newGroup(g, 'plan'); });
    Object.keys(reserveMap).forEach(function (rc) {
      var resCode = String(rc || '').trim().toUpperCase();
      var targetCode = String(reserveMap[rc] || '').trim().toUpperCase();
      if (!resCode || groups[resCode]) return;
      var rg = newGroup(resCode, 'reserve');
      rg.reserveFor = targetCode;
      rg.reserveLabel = getReserveLabelText(resCode) || (targetCode ? ('รถสำรอง ' + targetCode) : 'รถสำรอง');
      rg.noPlan = true;
      groups[resCode] = rg;
    });
    var extra = {};
    var unknown = newGroup('⚠️ ไม่ระบุรถตัด', 'unknown');
    var hourly = [];
    for (var h = 0; h < 24; h++) hourly.push({ out: 0, tons: 0 });
    var notes = { outNoTime: 0, inNoTime: 0, inherited: 0, childRows: 0, childTonsRows: 0, childTons: 0 };
    var totals = { tons: 0, outCnt: 0, queueCnt: 0, inCnt: 0, rows: 0, qStatus: 0, inStatus: 0, outStatus: 0 };
    var cycleRows = [];

    events.forEach(function (e) {
      var evQueue = inCycle(e.qMs, b);
      var evIn = inCycle(e.inMs, b);
      var evOut = false, outKnown = false;
      if (e.outIso) {
        if (e.wOutDate && e.outMs != null && bkkYmd(e.outMs) !== e.wOutDate) {
          evOut = e.wOutDate === cycleYmd; // เวลาซิงก์ไม่ตรงวันชั่งจริง → ใช้วันที่ชั่งออก ไม่เดาเวลา
        } else if (e.outMs != null) {
          evOut = inCycle(e.outMs, b); outKnown = evOut;
        } else if (e.wOutDate) {
          evOut = e.wOutDate === cycleYmd;
        }
      }
      if (!evQueue && !evIn && !evOut) return;
      var row = { e: e, evQueue: evQueue, evIn: evIn, evOut: evOut, outKnown: outKnown, tons: evOut ? e.net : 0 };
      cycleRows.push(row);
      totals.rows++;
      if (evQueue) totals.queueCnt++;
      if (evIn) totals.inCnt++;
      if (evOut) { totals.outCnt++; totals.tons += e.net; }
      if (e.status === 'QUEUE') totals.qStatus++; else if (e.status === 'WEIGH_IN') totals.inStatus++; else totals.outStatus++;
      if (evOut && !outKnown) notes.outNoTime++;
      if (e.inherited) notes.inherited++;
      if (e.isChild) { notes.childRows++; if (evOut && e.net > 0) { notes.childTonsRows++; notes.childTons += e.net; } }
      if (evOut && outKnown) {
        var hp = bkkParts(e.outMs).H;
        var hi = (hp - 15 + 24) % 24;
        hourly[hi].out++; hourly[hi].tons += e.net;
      }
      var g;
      if (e.code && groups[e.code]) g = groups[e.code];
      else if (e.code) { g = extra[e.code] || (extra[e.code] = newGroup(e.code, 'extra')); }
      else g = unknown;
      row.g = g;
      if (e.cid) g.cids[e.cid] = 1;
      if (e.cname) g.cnames[e.cname] = 1;
      g.rows.push(row);
      if (evOut) { g.tons += e.net; g.outCnt++; }
      if (evQueue) g.queueCnt++;
      if (evIn) g.inCnt++;
    });

    // นับคันตามทะเบียนไม่ซ้ำ: สถานะล่าสุดของทะเบียน (แถวที่แจ้งคิวล่าสุด) กำหนดกลุ่มและสถานะ
    var latest = {};
    cycleRows.forEach(function (r) {
      var p = r.e.plate;
      if (!p) return;
      r.g.plates[p] = 1;
      var cur = latest[p];
      var key = r.e.qMs || 0;
      if (!cur || key > (cur.e.qMs || 0) || (key === (cur.e.qMs || 0) && !r.e.isChild && cur.e.isChild)) latest[p] = r;
    });
    var plateTotals = { cycle: 0, wait: 0, inRoom: 0, out: 0 };
    Object.keys(latest).forEach(function (p) {
      var r = latest[p];
      plateTotals.cycle++;
      if (r.e.status === 'QUEUE') { plateTotals.wait++; r.g.factoryPlates++; r.g.waitPlates = (r.g.waitPlates || 0) + 1; }
      else if (r.e.status === 'WEIGH_IN') { plateTotals.inRoom++; r.g.factoryPlates++; r.g.inRoomPlates = (r.g.inRoomPlates || 0) + 1; }
      else { plateTotals.out++; r.g.outPlates++; }
      r.isLatest = true;
    });

    var all = Object.keys(groups).map(function (k) { return groups[k]; });
    Object.keys(extra).forEach(function (k) { all.push(extra[k]); });
    all.forEach(function (g) { g.cyclePlates = Object.keys(g.plates).length; });
    var ranked = Object.keys(groups).map(function (k) { return groups[k]; })
      .filter(function (g) { return g.tons > 0 || g.outCnt > 0; })
      .sort(function (a, c) { return (c.tons - a.tons) || (c.outCnt - a.outCnt) || compareCode(a.code, c.code); });
    ranked.forEach(function (g, i) { g.rank = i + 1; });
    var maxTons = ranked.length ? ranked[0].tons : 0;

    var planList = Object.keys(groups).map(function (k) {
      var g = groups[k];
      var t = team[k] || (g.reserveFor ? team[g.reserveFor] : null) || {};
      g.manager = t.manager || '';
      g.supervisor = t.supervisor || '';
      return g;
    });

    unknown.cyclePlates = Object.keys(unknown.plates).length;
    return {
      dateStr: dateStr,
      bounds: b,
      totals: totals,
      plates: plateTotals,
      latestPlates: latest,
      groups: planList,
      groupMap: groups,
      extra: Object.keys(extra).map(function (k) { return extra[k]; }).sort(function (a, c) { return compareCode(a.code, c.code); }),
      unknown: unknown,
      ranked: ranked,
      maxTons: maxTons,
      activeCutters: ranked.length,
      hourly: hourly,
      notes: notes,
      cycleRows: cycleRows
    };
  }

  // ---------------- Data loading ----------------
  function getCsvUrl() {
    var cfg = (typeof APP_CONFIG !== 'undefined') ? APP_CONFIG : (window.APP_CONFIG || {});
    return cfg.DAILY_SHEET_CSV_URL || '';
  }
  async function getIdMap() {
    try { if (typeof getCutterIdMap === 'function') return await getCutterIdMap(); } catch (e) {}
    return window._CUTTER_ID_MAP || {};
  }

  function saveCache(text) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ savedAt: Date.now(), csv: text })); } catch (e) {}
  }
  function readCache() {
    try {
      var raw = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (raw && typeof raw.csv === 'string' && raw.csv.length > 20) return raw;
    } catch (e) {}
    return null;
  }

  async function loadFromCacheIfEmpty() {
    if (state.events.length) return;
    var c = readCache();
    if (!c) return;
    var idMap = await getIdMap();
    state.events = parseDailySheetCsv(c.csv, idMap).events;
    state.loadedAt = c.savedAt;
    state.fromCache = true;
  }

  function loadDaily(force) {
    if (state.inflight) return state.inflight;
    if (!force && state.loadedAt && !state.fromCache && Date.now() - state.loadedAt < REFRESH_MS - 1000) return Promise.resolve();
    var url = getCsvUrl();
    state.loading = true;
    render();
    state.inflight = (async function () {
      await loadFromCacheIfEmpty();
      try {
        if (!url) throw new Error('ไม่มี DAILY_SHEET_CSV_URL');
        var fetcher = (typeof fetchWithTimeout === 'function') ? fetchWithTimeout : function (u) { return fetch(u); };
        var res = await fetcher(url + '&_t=' + Date.now(), { cache: 'no-store' }, 15000);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var text = await res.text();
        if (/^\s*</.test(text)) throw new Error('รูปแบบข้อมูลไม่ใช่ CSV');
        var idMap = await getIdMap();
        var parsed = parseDailySheetCsv(text, idMap);
        if (parsed.header.indexOf('detected_in_at') === -1 || parsed.header.indexOf('detected_out_at') === -1) {
          throw new Error('ไม่พบคอลัมน์ detected_in_at/detected_out_at');
        }
        // Anti-Partial-Write Guard: ถ้าจำนวนแถวลดลงผิดปกติ (> 10%) ให้ใช้ข้อมูลดีล่าสุดก่อน
        if (state.events.length > 200 && parsed.events.length < state.events.length * 0.9) {
          state.loadError = 'ข้อมูลชีทลดลงผิดปกติ (' + parsed.events.length + ' แถว) ใช้ข้อมูลดีล่าสุดแทน';
        } else {
          state.events = parsed.events;
          state.loadedAt = Date.now();
          state.fromCache = false;
          state.loadError = '';
          saveCache(text);
        }
      } catch (err) {
        state.loadError = (err && err.message) ? err.message : 'โหลดไม่สำเร็จ';
        if (state.events.length) state.fromCache = true;
      } finally {
        state.loading = false;
        state.inflight = null;
        render();
      }
    })();
    return state.inflight;
  }

  function startTimer() {
    stopTimer();
    state.timer = setInterval(function () {
      if (state.visible && !document.hidden) loadDaily(false);
    }, REFRESH_MS);
  }
  function stopTimer() { if (state.timer) { clearInterval(state.timer); state.timer = null; } }

  // ---------------- Rendering ----------------
  function root() { return document.getElementById('daily-root'); }
  function factoryRoot() { return document.getElementById('factory-root'); }

  function cycleBarHtml(b, ongoing, future, curCycle) {
    return '<div class="dl-cycle-bar">' +
      '<div class="dl-cycle-row">' +
      '<button type="button" class="dl-btn" data-act="prev" aria-label="รอบวันก่อน">◀</button>' +
      '<label class="dl-date-wrap"><span class="dl-cycle-title">รอบวันที่ ' + fmtDateTh(state.dateStr) + '</span>' +
      '<input type="date" class="dl-date" data-act-date="1" value="' + state.dateStr + '" aria-label="เลือกวันที่ของรอบ"></label>' +
      '<button type="button" class="dl-btn" data-act="next" aria-label="รอบวันถัดไป">▶</button>' +
      '</div>' +
      '<div class="dl-cycle-sub">' +
      '<span class="dl-range">' + fmtFull(b.startMs) + ' → ' + fmtFull(b.endMs) + '</span>' +
      (ongoing ? '<span class="dl-badge dl-badge-live">🟢 กำลังดำเนินอยู่</span>' : future ? '<span class="dl-badge dl-badge-future">⏳ ยังไม่เริ่มรอบ</span>' : '<span class="dl-badge dl-badge-done">✅ จบรอบแล้ว</span>') +
      (state.dateStr !== curCycle ? '<button type="button" class="dl-btn dl-btn-sm" data-act="today">รอบปัจจุบัน</button>' : '') +
      '<button type="button" class="dl-btn dl-btn-sm" data-act="refresh" aria-label="รีเฟรชข้อมูลประจำวัน">' + (state.loading ? '⏳' : '🔄') + ' รีเฟรช</button>' +
      '</div>' +
      '<div class="dl-sync">' + syncText() + '</div>' +
      '</div>';
  }

  function deltaHtml(cur, prev, unit, digits) {
    var d = cur - prev;
    if (Math.abs(d) < (digits ? 0.005 : 0.5)) return '<span class="dl-delta dl-flat">= เท่ารอบก่อน</span>';
    var txt = digits ? fmtTons(Math.abs(d)) : fmtInt(Math.abs(d));
    return '<span class="dl-delta ' + (d > 0 ? 'dl-up' : 'dl-down') + '">' + (d > 0 ? '▲ ' : '▼ ') + txt + ' ' + unit + ' จากรอบก่อน</span>';
  }

  function statusLabel(st) {
    return st === 'QUEUE' ? 'รอชั่ง' : st === 'WEIGH_IN' ? 'อยู่ในห้องชั่ง' : 'ชั่งออกแล้ว';
  }
  function statusPill(st) {
    var cls = st === 'QUEUE' ? 'dl-st-q' : st === 'WEIGH_IN' ? 'dl-st-in' : 'dl-st-out';
    return '<span class="dl-st ' + cls + '">' + statusLabel(st) + '</span>';
  }

  function groupTitle(g) { return g.kind === 'unknown' ? g.code : g.code; }
  function cidText(g) { var k = Object.keys(g.cids); return k.length ? k.join(', ') : '-'; }

  function filteredGroups(s) {
    var q = state.search.trim().toUpperCase();
    var list = s.groups.slice();
    if (state.mgr) list = list.filter(function (g) { return g.manager === state.mgr; });
    if (state.sup) list = list.filter(function (g) { return g.supervisor === state.sup; });
    if (state.filter === 'active') list = list.filter(function (g) { return g.outCnt > 0; });
    else if (state.filter === 'idle') list = list.filter(function (g) { return g.outCnt === 0; });
    if (q) list = list.filter(function (g) {
      return (g.code + ' ' + g.manager + ' ' + g.supervisor + ' ' + Object.keys(g.cnames).join(' ') + ' ' + Object.keys(g.cids).join(' ')).toUpperCase().indexOf(q) !== -1;
    });
    var byCode = function (a, b) { return compareCode(a.code, b.code); };
    if (state.sort === 'code') list.sort(byCode);
    else if (state.sort === 'trips') list.sort(function (a, b) { return (b.outCnt - a.outCnt) || (b.tons - a.tons) || byCode(a, b); });
    else if (state.sort === 'idle') list.sort(function (a, b) { return ((a.outCnt > 0) - (b.outCnt > 0)) || byCode(a, b); });
    else list.sort(function (a, b) { return (b.tons - a.tons) || (b.outCnt - a.outCnt) || byCode(a, b); });
    return list;
  }

  function truckLineHtml(g) {
    if (!g.cyclePlates) return '<div class="dl-card-trucks dl-muted">— ไม่มีรถแจ้งคิวในรอบนี้</div>';
    return '<div class="dl-card-trucks">🚛 <b>' + g.cyclePlates + '</b> คันในรอบ · 🏭 <b>' + g.factoryPlates + '</b> อยู่โรงงาน · ✅ <b>' + g.outPlates + '</b> ชั่งออกแล้ว</div>';
  }

  function chip(group, val, label, cur) {
    return '<button type="button" class="dl-chip' + (cur === val ? ' active' : '') + '" data-act="' + group + '" data-val="' + esc(val) + '" aria-pressed="' + (cur === val) + '">' + label + '</button>';
  }

  // แถวยอดวันนี้รายคนในหัวกลุ่ม: รองผู้จัดการ → รายหัวหน้าหน่วย, หัวหน้าหน่วย → รายรถตัด (แสดงสูงสุดไม่ให้รก)
  function mgrPeopleHtml(supList) {
    var sorted = supList.slice().sort(function (a, b) { return (b.tons - a.tons) || compareThai(a.name, b.name); });
    if (!sorted.length) return '';
    var maxShow = 6;
    var out = '<div class="dl-head-people" aria-label="ยอดวันนี้รายหัวหน้าหน่วย">';
    sorted.slice(0, maxShow).forEach(function (x) {
      out += '<span class="dl-person-pill' + (x.tons > 0 ? '' : ' dl-zero') + '">' +
        '<span class="dl-person-name">' + esc(x.name) + '</span>' +
        '<b class="dl-person-tons">' + fmtTons(x.tons) + '</b><span class="dl-person-unit">ตัน</span></span>';
    });
    if (sorted.length > maxShow) out += '<span class="dl-person-more">+อีก ' + (sorted.length - maxShow) + ' คน</span>';
    out += '</div>';
    return out;
  }
  function supPeopleHtml(items) {
    var sorted = items.slice().sort(function (a, b) { return (b.tons - a.tons) || (b.outCnt - a.outCnt) || compareCode(a.code, b.code); });
    if (!sorted.length) return '';
    var maxShow = 5;
    var out = '<div class="dl-head-people" aria-label="ยอดวันนี้รายรถตัด">';
    sorted.slice(0, maxShow).forEach(function (x) {
      out += '<span class="dl-person-pill' + (x.tons > 0 ? '' : ' dl-zero') + '">' +
        '<span class="dl-person-name">' + esc(x.code) + '</span>' +
        '<b class="dl-person-tons">' + fmtTons(x.tons) + '</b><span class="dl-person-unit">ตัน</span></span>';
    });
    if (sorted.length > maxShow) out += '<span class="dl-person-more">+อีก ' + (sorted.length - maxShow) + ' คัน</span>';
    out += '</div>';
    return out;
  }

  function render() {
    var el = root();
    var fel = factoryRoot();
    if (!el && !fel) return;
    if (!state.dateStr) state.dateStr = getCurrentCycleDateStr();
    var s = buildDailySummary(state.dateStr);
    var prev = buildDailySummary(addDays(state.dateStr, -1));
    state.lastSummary = s;
    var b = s.bounds;
    var now = Date.now();
    var ongoing = now >= b.startMs && now < b.endExclusiveMs;
    var future = now < b.startMs;
    var curCycle = getCurrentCycleDateStr();
    var noData = !state.events.length;
    var barHtml = cycleBarHtml(b, ongoing, future, curCycle);

    if (noData && state.loading) {
      var skel = barHtml + '<div class="dl-skel-grid">' + new Array(5).join('<div class="dl-skel"></div>') + '</div>';
      if (el) el.innerHTML = skel;
      if (fel) fel.innerHTML = skel;
      return;
    }
    if (noData && state.loadError) {
      var errHtml = barHtml + '<div class="dl-error"><b>⚠️ โหลดข้อมูลประจำวันไม่สำเร็จ</b><div>' + esc(state.loadError) + '</div>' +
        '<button type="button" class="dl-btn" data-act="refresh">ลองใหม่</button></div>';
      if (el) el.innerHTML = errHtml;
      if (fel) fel.innerHTML = errHtml;
      return;
    }

    // ---- หน้า 1: แท็บ "ประจำวัน" (KPI + Top 3 + ไทม์ไลน์ + รถตัด 80 คัน) ----
    if (el) {
      var html = barHtml;

      // KPI 2×2
      var resLabelList = Object.keys(getReserveMap()).map(function (k) { return k + ' ' + getReserveLabelText(k); }).join(', ');
      html += '<section class="dl-kpis" aria-label="ตัวชี้วัดหลักของรอบ">' +
        '<div class="dl-kpi dl-kpi-tons"><div class="dl-kpi-h">⚖️ ตันสุทธิในรอบ</div><div class="dl-kpi-v" id="daily-kpi-tons">' + fmtTons(s.totals.tons) + '</div><div class="dl-kpi-u">ตัน</div>' + deltaHtml(s.totals.tons, prev.totals.tons, 'ตัน', true) + '</div>' +
        '<div class="dl-kpi dl-kpi-out"><div class="dl-kpi-h">🚛 ตู้ชั่งออกในรอบ</div><div class="dl-kpi-v" id="daily-kpi-out">' + fmtInt(s.totals.outCnt) + '</div><div class="dl-kpi-u">ตู้ (เที่ยว)</div>' + deltaHtml(s.totals.outCnt, prev.totals.outCnt, 'ตู้', false) + '</div>' +
        '<div class="dl-kpi dl-kpi-cut"><div class="dl-kpi-h">🚜 รถตัดที่มีผลงาน</div><div class="dl-kpi-v" id="daily-kpi-active">' + s.activeCutters + '<small> / ' + s.groups.length + '</small></div><div class="dl-kpi-u">คัน' + (resLabelList ? ' · รวม ' + esc(resLabelList) : '') + '</div>' + deltaHtml(s.activeCutters, prev.activeCutters, 'คัน', false) + '</div>' +
        '<div class="dl-kpi dl-kpi-fac" data-act="goto-factory" role="button" tabindex="0"><div class="dl-kpi-h">🏭 รถบรรทุกในโรงงาน</div><div class="dl-kpi-v" id="daily-kpi-factory">' + fmtInt(s.plates.wait + s.plates.inRoom) + '</div><div class="dl-kpi-u">คัน (แตะเพื่อดูรายละเอียด)</div><div class="dl-kpi-sub">แจ้งคิวในรอบ <b id="daily-kpi-plates">' + fmtInt(s.plates.cycle) + '</b> คัน</div></div>' +
        '</section>';

      // Top 3
      var top = s.ranked.slice(0, 3);
      html += '<section class="dl-section"><h3 class="dl-h">🏆 Top 3 รถตัดในรอบนี้</h3>';
      if (!top.length) html += '<div class="dl-empty">ยังไม่มีรถตัดที่มียอดชั่งออกในรอบนี้</div>';
      else {
        html += '<div class="dl-podium">';
        var medals = ['🥇', '🥈', '🥉'];
        top.forEach(function (g, i) {
          html += '<button type="button" class="dl-pod dl-pod-' + (i + 1) + '" data-act="open" data-code="' + esc(g.code) + '">' +
            '<span class="dl-pod-medal">' + medals[i] + '</span><span class="dl-pod-code">' + esc(g.code) + '</span>' +
            (g.reserveLabel ? '<span class="dl-res-badge">' + esc(g.reserveLabel) + '</span>' : '') +
            '<span class="dl-pod-tons">' + fmtTons(g.tons) + ' <small>ตัน</small></span><span class="dl-pod-trips">' + g.outCnt + ' เที่ยว</span></button>';
        });
        html += '</div>';
      }
      html += '</section>';

      // ไทม์ไลน์ชั่งออกรายชั่วโมง
      var maxOut = 0;
      s.hourly.forEach(function (h) { if (h.out > maxOut) maxOut = h.out; });
      html += '<section class="dl-section"><h3 class="dl-h">⏱️ ไทม์ไลน์ชั่งออกรายชั่วโมง</h3><div class="dl-timeline" role="list">';
      s.hourly.forEach(function (h, i) {
        var hour = (15 + i) % 24;
        var hp = maxOut ? Math.round(h.out / maxOut * 100) : 0;
        html += '<div class="dl-tl-col" role="listitem" tabindex="0" title="' + pad2(hour) + ':00 · ' + h.out + ' ตู้ · ' + fmtTons(h.tons) + ' ตัน" aria-label="' + pad2(hour) + ':00 น. ชั่งออก ' + h.out + ' ตู้ ' + fmtTons(h.tons) + ' ตัน">' +
          '<span class="dl-tl-val">' + (h.out || '') + '</span><span class="dl-tl-bar" style="height:' + hp + '%"></span><span class="dl-tl-lbl">' + pad2(hour) + '</span></div>';
      });
      html += '</div></section>';

      // กริดรถตัด 81 คัน (จัดกลุ่มตาม ⭐ รองผู้จัดการ → 👤 หัวหน้าหน่วย → การ์ดรถตัด)
      var mgrs = {}, sups = {};
      s.groups.forEach(function (g) { if (g.manager) mgrs[g.manager] = 1; if (g.supervisor && (!state.mgr || g.manager === state.mgr)) sups[g.supervisor] = 1; });
      var list = filteredGroups(s);
      var forceExpandDaily = !!(state.search.trim() || state.mgr || state.sup || state.filter !== 'all');
      html += '<section class="dl-section" id="daily-grid-section"><div class="dl-h-row"><h3 class="dl-h">🚜 รถตัดทั้ง ' + s.groups.length + ' คัน (แยกสายงาน)</h3><span class="dl-count" id="daily-grid-count">แสดง ' + list.length + ' คัน</span></div>' +
        '<div class="dl-tools">' +
        '<input type="search" id="daily-search" class="dl-input" placeholder="🔍 ค้นหาเบอร์รถ / ชื่อหัวหน้า / รองผู้จัดการ" value="' + esc(state.search) + '" aria-label="ค้นหารถตัด">' +
        '<div class="dl-selects"><select id="daily-mgr" class="dl-input" aria-label="กรองตามรองผู้จัดการ"><option value="">⭐ รองผู้จัดการ: ทั้งหมด</option>' +
        Object.keys(mgrs).sort(compareThai).map(function (m) { return '<option value="' + esc(m) + '"' + (state.mgr === m ? ' selected' : '') + '>' + esc(m) + '</option>'; }).join('') + '</select>' +
        '<select id="daily-sup" class="dl-input" aria-label="กรองตามหัวหน้าหน่วย"><option value="">👤 หัวหน้าหน่วย: ทั้งหมด</option>' +
        Object.keys(sups).sort(compareThai).map(function (m) { return '<option value="' + esc(m) + '"' + (state.sup === m ? ' selected' : '') + '>' + esc(m) + '</option>'; }).join('') + '</select></div>' +
        '<div class="dl-chips" role="group" aria-label="เรียงลำดับ">' + chip('sort', 'tons', 'ตันมากสุด', state.sort) + chip('sort', 'code', 'เบอร์รถ', state.sort) + chip('sort', 'trips', 'เที่ยวมากสุด', state.sort) + chip('sort', 'idle', 'ยังไม่ออกงาน', state.sort) + '</div>' +
        '<div class="dl-chips-row"><div class="dl-chips" role="group" aria-label="ตัวกรอง">' + chip('filter', 'all', 'ทั้งหมด', state.filter) + chip('filter', 'active', 'มีผลงาน', state.filter) + chip('filter', 'idle', 'ยังไม่มีผลงาน', state.filter) + '</div>' +
        '<div class="dl-collapse-btns"><button type="button" class="dl-btn dl-btn-sm" data-act="daily-collapse-all">ยุบทั้งหมด</button><button type="button" class="dl-btn dl-btn-sm" data-act="daily-expand-all">ขยายทั้งหมด</button></div></div>' +
        '</div>';

      if (!list.length) {
        html += '<div class="dl-empty">ไม่พบรถตัดตามเงื่อนไขที่เลือก</div>';
      } else {
        var tree = {};
        list.forEach(function (g) {
          var mName = g.manager || 'ไม่ระบุสายรองผู้จัดการ';
          var sName = g.supervisor || 'ไม่ระบุหัวหน้าหน่วย';
          var mObj = tree[mName] || (tree[mName] = { name: mName, tons: 0, outCnt: 0, active: 0, total: 0, sups: {} });
          var sObj = mObj.sups[sName] || (mObj.sups[sName] = { name: sName, tons: 0, outCnt: 0, active: 0, total: 0, items: [] });
          mObj.tons += g.tons; mObj.outCnt += g.outCnt; mObj.total++; if (g.outCnt > 0) mObj.active++;
          sObj.tons += g.tons; sObj.outCnt += g.outCnt; sObj.total++; if (g.outCnt > 0) sObj.active++;
          sObj.items.push(g);
        });
        var mgrList = Object.keys(tree).map(function (k) { return tree[k]; }).sort(function (a, c) {
          return (c.tons - a.tons) || compareThai(a.name, c.name);
        });
        html += '<div class="dl-team-wrap" id="daily-grid">';
        mgrList.forEach(function (mObj) {
          var mKey = 'dmgr:' + mObj.name;
          var mOpen = forceExpandDaily ? true : !state.teamCollapsed[mKey];
          var supList = Object.keys(mObj.sups).map(function (k) { return mObj.sups[k]; }).sort(function (a, c) {
            return (c.tons - a.tons) || compareThai(a.name, c.name);
          });
          html += '<div class="dl-mgr-group" data-mgr="' + esc(mObj.name) + '">' +
            '<button type="button" class="dl-mgr-head" data-act="team-toggle" data-val="' + esc(mKey) + '" aria-expanded="' + mOpen + '">' +
            '<div class="dl-mgr-info"><div class="dl-mgr-title">⭐ ' + esc(mObj.name) + '</div>' +
            '<div class="dl-mgr-meta">' + mObj.total + ' คัน · ⚖️ <b>' + fmtTons(mObj.tons) + '</b> ตัน · 🚛 <b>' + fmtInt(mObj.outCnt) + '</b> ตู้ · ✅ ' + mObj.active + ' คันมีผลงาน</div>' +
            mgrPeopleHtml(supList) + '</div>' +
            '<span class="dl-chev-btn" aria-hidden="true">' + (mOpen ? '▾' : '▸') + '</span></button>';
          if (mOpen) {
            html += '<div class="dl-mgr-body">';
            supList.forEach(function (sObj) {
              var sKey = 'dsup:' + mObj.name + '|' + sObj.name;
              var sOpen = forceExpandDaily ? true : !state.teamCollapsed[sKey];
              // วางรถสำรอง (เช่น T1) ติดหลังรถหลักเป้าหมาย (T63) เสมอตาม AC-02
              var ordered = [];
              var reservesByTarget = {};
              var attachedRes = {};
              sObj.items.forEach(function (it) {
                if (it.kind === 'reserve' && it.reserveFor) {
                  (reservesByTarget[it.reserveFor] = reservesByTarget[it.reserveFor] || []).push(it);
                }
              });
              sObj.items.forEach(function (it) {
                if (it.kind === 'reserve' && it.reserveFor && sObj.items.some(function (x) { return x.code === it.reserveFor; })) {
                  return;
                }
                ordered.push(it);
                if (reservesByTarget[it.code]) {
                  reservesByTarget[it.code].forEach(function (rItem) {
                    ordered.push(rItem);
                    attachedRes[rItem.code] = 1;
                  });
                }
              });
              sObj.items.forEach(function (it) {
                if (it.kind === 'reserve' && !attachedRes[it.code] && ordered.indexOf(it) === -1) ordered.push(it);
              });

              html += '<div class="dl-sup-group" data-sup="' + esc(sObj.name) + '">' +
                '<button type="button" class="dl-sup-head" data-act="team-toggle" data-val="' + esc(sKey) + '" aria-expanded="' + sOpen + '">' +
                '<div class="dl-sup-info"><div class="dl-sup-title">👤 ' + esc(sObj.name) + '</div>' +
                '<div class="dl-sup-meta">' + sObj.total + ' คัน · ⚖️ <b>' + fmtTons(sObj.tons) + '</b> ตัน · 🚛 <b>' + fmtInt(sObj.outCnt) + '</b> ตู้ · ✅ ' + sObj.active + ' คันมีผลงาน</div>' +
                supPeopleHtml(sObj.items) + '</div>' +
                '<span class="dl-chev-btn" aria-hidden="true">' + (sOpen ? '▾' : '▸') + '</span></button>';
              if (sOpen) {
                html += '<div class="dl-grid">';
                ordered.forEach(function (g) {
                  var pct = s.maxTons > 0 ? Math.max(0, Math.min(100, g.tons / s.maxTons * 100)) : 0;
                  var pg = prev.groupMap[g.code];
                  var badge = '';
                  if (g.outCnt > 0 && pg && pg.outCnt === 0) badge = '<span class="dl-new">NEW</span>';
                  else if (pg && g.tons > pg.tons + 0.005 && g.outCnt > 0) badge = '<span class="dl-up-badge">▲</span>';
                  html += '<article class="dl-card' + (g.outCnt ? '' : ' dl-card-idle') + (g.kind === 'reserve' ? ' dl-card-reserve' : '') + '" data-code="' + esc(g.code) + '">' +
                    '<button type="button" class="dl-card-main" data-act="open" data-code="' + esc(g.code) + '" aria-label="ดูรายละเอียดรถตัด ' + esc(g.code) + '">' +
                    '<div class="dl-card-top"><span class="dl-rank">' + (g.rank ? '#' + g.rank : '—') + '</span><span class="dl-code">' + esc(g.code) + '</span>' + badge + '</div>' +
                    (g.reserveLabel ? '<div class="dl-res-row"><span class="dl-res-badge">🚜 ' + esc(g.reserveLabel) + '</span></div>' : '') +
                    '<div class="dl-card-team">' + esc(g.supervisor || g.manager || 'ไม่ระบุโซน') + '</div>' +
                    (g.outCnt ? '<div class="dl-card-tons">' + fmtTons(g.tons) + ' <small>ตัน</small></div><div class="dl-card-trips">เที่ยว ' + g.outCnt + ' ตู้</div>'
                      : '<div class="dl-card-tons dl-muted">0.00 <small>ตัน</small></div><div class="dl-card-trips dl-muted">— ยังไม่ออกงาน</div>') +
                    '<div class="dl-bar"><span style="width:' + pct.toFixed(1) + '%"></span></div>' +
                    '</button>' +
                    '<button type="button" class="dl-card-foot" data-act="open-trucks" data-code="' + esc(g.code) + '">' + truckLineHtml(g) + '</button>' +
                    '</article>';
                });
                html += '</div>';
              }
              html += '</div>';
            });
            html += '</div>';
          }
          html += '</div>';
        });
        html += '</div>';
      }
      if (s.extra.length || s.unknown.rows.length) {
        html += '<div class="dl-extra">';
        s.extra.forEach(function (g) {
          html += '<button type="button" class="dl-extra-item" data-act="open" data-code="' + esc(g.code) + '">ℹ️ ' + esc(g.code) + ' (นอกกลุ่มหลัก): ' + g.rows.length + ' แถว · ' + fmtTons(g.tons) + ' ตัน</button>';
        });
        if (s.unknown.rows.length) {
          html += '<button type="button" class="dl-extra-item dl-warn" data-act="open" data-code="__unknown">⚠️ ไม่ระบุรถตัด (' + s.unknown.rows.length + ' แถว, ' + fmtTons(s.unknown.tons) + ' ตัน)</button>';
        }
        html += '</div>';
      }
      html += '</section>';

      var sc = document.getElementById('page-daily') || el;
      var y = sc.scrollTop;
      el.innerHTML = html;
      sc.scrollTop = y;
    }

    // ---- หน้า 2: แท็บ "รถโรงงาน" (แผงรถบรรทุกที่โรงงานแยกหน้าชัดเจน) ----
    if (fel) {
      var fsc = document.getElementById('page-factory') || fel;
      var fy = fsc.scrollTop;
      fel.innerHTML = barHtml + renderFactory(s, ongoing, future);
      fsc.scrollTop = fy;
    }

    if (state.sheetCode) renderSheet();
  }

  function syncText() {
    if (state.loading && !state.events.length) return '⏳ กำลังโหลดข้อมูลประจำวัน...';
    var t = state.loadedAt ? fmtHM(state.loadedAt) : '-';
    if (state.fromCache) return '📦 ข้อมูลแคช ล่าสุด ' + t + (state.loadError ? ' · ⚠️ ' + esc(state.loadError) : '');
    if (state.loadError) return '⚠️ ' + esc(state.loadError) + ' · ล่าสุด ' + t;
    return '🟢 อัปเดตล่าสุด ' + t + ' น. (รีเฟรชอัตโนมัติทุก 60 วินาทีขณะเปิดแท็บนี้)';
  }

  function facRowMatch(r) {
    var st = r.e.status;
    if (state.facChip === 'open' && st === 'WEIGH_OUT') return false;
    if (state.facChip === 'QUEUE' && st !== 'QUEUE') return false;
    if (state.facChip === 'WEIGH_OUT' && st !== 'WEIGH_OUT') return false;
    return true;
  }

  function renderFactory(s, ongoing, future) {
    var q = state.facSearch.trim().toUpperCase();
    var done = !ongoing && !future;
    var forceExpandFac = !!(q || state.facChip !== 'open');
    var html = '<section class="dl-section" id="daily-factory"><h3 class="dl-h">🏭 รถบรรทุกที่โรงงาน (ในรอบนี้)</h3>' +
      (done && (s.plates.wait + s.plates.inRoom) ? '<div class="dl-amber">⚠️ รอบนี้จบแล้ว: ตัวเลขรอชั่ง/ห้องชั่ง = <b>ค้างไม่ปิดยอดในรอบนั้น</b> ไม่ใช่รถที่อยู่จริงตอนนี้</div>' : '') +
      '<div class="dl-fac-stats">' +
      '<div class="dl-fac-stat dl-st-q"><b id="daily-fac-wait">' + s.plates.wait + '</b><span>รอชั่งลานนอก</span></div>' +
      '<div class="dl-fac-stat dl-st-in"><b id="daily-fac-in">' + s.plates.inRoom + '</b><span>อยู่ในห้องชั่ง</span></div>' +
      '<div class="dl-fac-stat dl-st-out"><b id="daily-fac-out">' + s.plates.out + '</b><span>ชั่งออกแล้วในรอบ</span></div>' +
      '</div><div class="dl-fac-total">' + (ongoing ? 'ในโรงงานตอนนี้ (ตามคิว)' : 'ยังไม่ปิดขั้นตอน') + ' <b>' + (s.plates.wait + s.plates.inRoom) + '</b> คัน · แจ้งคิวในรอบ ' + s.plates.cycle + ' คัน (นับทะเบียนไม่ซ้ำ)</div>' +
      '<div class="dl-tools"><input type="search" id="daily-fac-search" class="dl-input" placeholder="🔍 ทะเบียน / รหัสรถตัด / ชื่อหัวหน้า / รองผู้จัดการ" value="' + esc(state.facSearch) + '" aria-label="ค้นหาทะเบียน รหัสรถตัด หรือชื่อทีม">' +
      '<div class="dl-chips-row"><div class="dl-chips" role="group" aria-label="กรองสถานะรถบรรทุก">' + chip('fac', 'open', 'ยังอยู่ที่โรงงาน', state.facChip) + chip('fac', 'QUEUE', 'รอชั่ง', state.facChip) + chip('fac', 'WEIGH_OUT', 'ชั่งออกแล้ว', state.facChip) + chip('fac', 'all', 'ทุกคัน', state.facChip) + '</div>' +
      '<div class="dl-collapse-btns"><button type="button" class="dl-btn dl-btn-sm" data-act="fac-collapse-all">ยุบทั้งหมด</button><button type="button" class="dl-btn dl-btn-sm" data-act="fac-expand-all">ขยายทั้งหมด</button></div></div></div>';

    var groups = s.groups.concat(s.extra);
    if (s.unknown.rows.length) groups.push(s.unknown);
    groups = groups.filter(function (g) { return g.rows.length; });

    // นับทะเบียนไม่ซ้ำตามสถานะล่าสุดของแต่ละทะเบียน (ตรงกับ KPI ภาพรวม 100%)
    function countUniquePlates(rowsList, latestMap) {
      var seen = {};
      var fac = 0, out = 0, cyc = 0;
      rowsList.forEach(function (r) {
        var p = r.e.plate;
        if (!p || seen[p]) return;
        seen[p] = 1;
        var ref = (latestMap && latestMap[p]) ? latestMap[p] : r;
        // ถ้าระบุตัวกรองสถานะ ให้ยึดสถานะที่ผ่านตัวกรอง; ถ้าไม่ได้กรอง ให้ยึดเฉพาะเมื่อทะเบียนนี้ล่าสุดอยู่ในกลุ่มนี้
        if (state.facChip === 'all' && !q && latestMap && latestMap[p] && latestMap[p].g !== r.g) return;
        cyc++;
        if (ref.e.status === 'QUEUE' || ref.e.status === 'WEIGH_IN') fac++;
        else out++;
      });
      return { factory: fac, cycle: cyc, out: out };
    }

    var tree = {};
    var shown = 0;
    groups.forEach(function (g) {
      var rows = g.rows.filter(facRowMatch);
      if (q) {
        var teamHay = (g.code + ' ' + cidText(g) + ' ' + (g.manager || '') + ' ' + (g.supervisor || '') + ' ' + (g.reserveLabel || '')).toUpperCase();
        var gMatch = teamHay.indexOf(q) !== -1;
        if (!gMatch) {
          rows = rows.filter(function (r) {
            return (r.e.plate + ' ' + r.e.trailer + ' ' + r.e.qno).toUpperCase().indexOf(q) !== -1;
          });
        }
      }
      if (!rows.length) return;
      shown++;
      var mName = g.kind === 'unknown' ? '⚠️ ไม่ระบุรถตัด' : (g.manager || 'ไม่ระบุสายรองผู้จัดการ');
      var sName = g.kind === 'unknown' ? 'ไม่ระบุหัวหน้าหน่วย' : (g.supervisor || 'ไม่ระบุหัวหน้าหน่วย');
      var mObj = tree[mName] || (tree[mName] = { name: mName, isUnknown: g.kind === 'unknown', rows: [], sups: {} });
      var sObj = mObj.sups[sName] || (mObj.sups[sName] = { name: sName, rows: [], items: [] });
      var gStats = (state.facChip === 'all' && !q)
        ? { factory: g.factoryPlates, cycle: g.cyclePlates, out: g.outPlates }
        : countUniquePlates(rows, s.latestPlates);
      sObj.items.push({ g: g, rows: rows, stats: gStats });
      rows.forEach(function (r) { mObj.rows.push(r); sObj.rows.push(r); });
    });

    if (!shown) {
      html += '<div class="dl-empty">' + (s.totals.rows ? 'ไม่พบรถบรรทุกตามตัวกรอง' : 'ไม่มีข้อมูลในรอบนี้') + '</div>';
      html += '</section>';
      return html;
    }

    // คำนวณยอดทะเบียนไม่ซ้ำระดับสาย/หน่วยจาก latestPlates (ถ้าไม่ได้กรอง) หรือจาก rows ที่ผ่านกรอง
    function calcBranchStats(itemsList, rowsList) {
      if (state.facChip === 'all' && !q) {
        var f = 0, c = 0, o = 0;
        itemsList.forEach(function (it) { f += it.stats.factory; o += it.stats.out; c += (it.stats.factory + it.stats.out); });
        return { factory: f, cycle: c, out: o };
      }
      var seen = {}, f2 = 0, o2 = 0, c2 = 0;
      rowsList.forEach(function (r) {
        var p = r.e.plate;
        if (!p || seen[p]) return;
        seen[p] = 1;
        c2++;
        if (r.e.status === 'QUEUE' || r.e.status === 'WEIGH_IN') f2++;
        else o2++;
      });
      return { factory: f2, cycle: c2, out: o2 };
    }

    var mgrList = Object.keys(tree).map(function (k) {
      var mObj = tree[k];
      var supList = Object.keys(mObj.sups).map(function (sk) {
        var sObj = mObj.sups[sk];
        sObj.items.sort(function (a, b) {
          return (b.stats.factory - a.stats.factory) || (b.stats.cycle - a.stats.cycle) || compareCode(a.g.code, b.g.code);
        });
        sObj.stats = calcBranchStats(sObj.items, sObj.rows);
        return sObj;
      }).sort(function (a, b) {
        return (b.stats.factory - a.stats.factory) || (b.stats.cycle - a.stats.cycle) || compareThai(a.name, b.name);
      });
      var allItems = [];
      supList.forEach(function (sObj) { allItems = allItems.concat(sObj.items); });
      mObj.supList = supList;
      mObj.stats = calcBranchStats(allItems, mObj.rows);
      return mObj;
    }).sort(function (a, b) {
      if (a.isUnknown !== b.isUnknown) return a.isUnknown ? 1 : -1;
      return (b.stats.factory - a.stats.factory) || (b.stats.cycle - a.stats.cycle) || compareThai(a.name, b.name);
    });

    html += '<div class="dl-team-wrap">';
    mgrList.forEach(function (mObj) {
      var mKey = 'fmgr:' + mObj.name;
      var mOpen = forceExpandFac ? true : !state.teamCollapsed[mKey];
      html += '<div class="dl-mgr-group" data-fac-mgr="' + esc(mObj.name) + '">' +
        '<button type="button" class="dl-mgr-head" data-act="team-toggle" data-val="' + esc(mKey) + '" aria-expanded="' + mOpen + '">' +
        '<div class="dl-mgr-info"><div class="dl-mgr-title">' + (mObj.isUnknown ? '' : '⭐ ') + esc(mObj.name) + '</div>' +
        '<div class="dl-mgr-meta">🏭 <b>' + mObj.stats.factory + '</b> อยู่โรงงาน · 🚛 <b>' + mObj.stats.cycle + '</b> ในรอบ · ✅ <b>' + mObj.stats.out + '</b> ชั่งออกแล้ว</div></div>' +
        '<span class="dl-chev-btn" aria-hidden="true">' + (mOpen ? '▾' : '▸') + '</span></button>';
      if (mOpen) {
        html += '<div class="dl-mgr-body">';
        mObj.supList.forEach(function (sObj) {
          var sKey = 'fsup:' + mObj.name + '|' + sObj.name;
          var sOpen = forceExpandFac ? true : !state.teamCollapsed[sKey];
          html += '<div class="dl-sup-group" data-fac-sup="' + esc(sObj.name) + '">' +
            '<button type="button" class="dl-sup-head" data-act="team-toggle" data-val="' + esc(sKey) + '" aria-expanded="' + sOpen + '">' +
            '<div class="dl-sup-info"><div class="dl-sup-title">👤 ' + esc(sObj.name) + '</div>' +
            '<div class="dl-sup-meta">🏭 <b>' + sObj.stats.factory + '</b> อยู่โรงงาน · 🚛 <b>' + sObj.stats.cycle + '</b> ในรอบ · ✅ <b>' + sObj.stats.out + '</b> ชั่งออกแล้ว</div></div>' +
            '<span class="dl-chev-btn" aria-hidden="true">' + (sOpen ? '▾' : '▸') + '</span></button>';
          if (sOpen) {
            html += '<div class="dl-fac-groups-list">';
            sObj.items.forEach(function (it) {
              var g = it.g;
              var rows = it.rows.slice().sort(function (a, b) {
                var oa = a.e.status === 'WEIGH_OUT' ? 1 : 0, ob = b.e.status === 'WEIGH_OUT' ? 1 : 0;
                return (oa - ob) || ((b.e.qMs || 0) - (a.e.qMs || 0));
              });
              var key = g.code;
              var open = state.facOpen[key] != null ? state.facOpen[key] : (it.stats.factory > 0 || !!q);
              html += '<div class="dl-fac-group' + (open ? ' open' : '') + '">' +
                '<button type="button" class="dl-fac-head" data-act="fac-toggle" data-code="' + esc(key) + '" aria-expanded="' + open + '">' +
                '<span class="dl-fac-code">🚜 ' + esc(groupTitle(g)) + ' <small>' + esc(cidText(g)) + '</small>' +
                (g.reserveLabel ? ' <span class="dl-res-badge">' + esc(g.reserveLabel) + '</span>' : '') + '</span>' +
                '<span class="dl-fac-nums">🏭 ' + it.stats.factory + ' อยู่โรงงาน · 🚛 ' + it.stats.cycle + ' ในรอบ · ✅ ' + it.stats.out + ' ชั่งออกแล้ว</span>' +
                '<span class="dl-chev" aria-hidden="true">' + (open ? '▾' : '▸') + '</span></button>';
              if (open) {
                html += '<ul class="dl-fac-list">' + rows.map(function (r) { return truckRowHtml(r, g.kind === 'unknown'); }).join('') + '</ul>';
              }
              html += '</div>';
            });
            html += '</div>';
          }
          html += '</div>';
        });
        html += '</div>';
      }
      html += '</div>';
    });
    html += '</div></section>';
    return html;
  }

  function truckRowHtml(r, showCname) {
    var e = r.e;
    var t = e.status === 'WEIGH_OUT' ? ('ออก ' + (r.evOut && !r.outKnown ? '-' : fmtDayHM(e.outMs)))
      : e.status === 'WEIGH_IN' ? ('เข้า ' + fmtDayHM(e.inMs)) : ('คิว ' + fmtDayHM(e.qMs));
    return '<li class="dl-truck">' +
      '<div class="dl-truck-l"><b>' + esc(e.plate || '-') + '</b>' + (e.trailer ? ' <span class="dl-trailer">พ่วง ' + esc(e.trailer) + '</span>' : '') +
      '<div class="dl-truck-meta">' + esc(e.ttype || '-') + ' · คิว ' + esc(e.qno) + (showCname && e.cname ? ' · ' + esc(e.cname) : '') + '</div></div>' +
      '<div class="dl-truck-r">' + statusPill(e.status) + '<div class="dl-truck-time">' + t + '</div>' + (r.evOut ? '<div class="dl-truck-tons">' + fmtTons(e.net) + ' ตัน</div>' : '') + '</div></li>';
  }

  // ---------------- Bottom Sheet ----------------
  function findGroup(code) {
    var s = state.lastSummary;
    if (!s) return null;
    if (code === '__unknown') return s.unknown;
    return s.groupMap[code] || s.extra.filter(function (g) { return g.code === code; })[0] || null;
  }

  function openSheet(code, focusTrucks) {
    state.sheetCode = code;
    state.sheetFocusTrucks = !!focusTrucks;
    renderSheet();
    var bg = document.getElementById('daily-sheet-bg');
    var sh = document.getElementById('daily-sheet');
    if (bg) bg.classList.remove('hidden');
    if (sh) { sh.classList.remove('hidden'); sh.style.transform = ''; var c = document.getElementById('daily-sheet-close'); if (c) c.focus(); }
  }
  function closeSheet() {
    state.sheetCode = null;
    var bg = document.getElementById('daily-sheet-bg');
    var sh = document.getElementById('daily-sheet');
    if (bg) bg.classList.add('hidden');
    if (sh) sh.classList.add('hidden');
  }

  function renderSheet() {
    var body = document.getElementById('daily-sheet-body');
    if (!body) return;
    var g = findGroup(state.sheetCode);
    var s = state.lastSummary;
    if (!g || !s) { body.innerHTML = '<div class="dl-empty">ไม่พบข้อมูล</div>'; return; }
    var prev = buildDailySummary(addDays(state.dateStr, -1));
    var pg = (g.kind === 'plan' || g.kind === 'reserve') ? prev.groupMap[g.code] : null;
    var dl = function (cur, p, unit, d) { return pg ? deltaHtml(cur, p, unit, d) : ''; };
    var rows = g.rows.slice().sort(function (a, b) {
      var ka = a.evOut ? (a.e.outMs || 0) : (a.e.inMs || a.e.qMs || 0);
      var kb = b.evOut ? (b.e.outMs || 0) : (b.e.inMs || b.e.qMs || 0);
      return kb - ka;
    });
    var plates = {};
    rows.forEach(function (r) {
      var p = r.e.plate || '(ไม่มีทะเบียน)';
      var o = plates[p] || (plates[p] = { plate: p, trailer: r.e.trailer, rows: 0, tons: 0, latest: null });
      o.rows++; o.tons += r.tons;
      if (!o.latest || (r.e.qMs || 0) > (o.latest.e.qMs || 0)) o.latest = r;
      if (!o.trailer && r.e.trailer) o.trailer = r.e.trailer;
    });
    var plateList = Object.keys(plates).map(function (k) { return plates[k]; }).sort(function (a, b) {
      var oa = a.latest.e.status === 'WEIGH_OUT' ? 1 : 0, ob = b.latest.e.status === 'WEIGH_OUT' ? 1 : 0;
      return (oa - ob) || (b.tons - a.tons);
    });
    var title = (g.rank ? '#' + g.rank + ' ' : '') + g.code;
    document.getElementById('daily-sheet-title').textContent = '🚜 ' + title;
    var subText = '';
    if (g.kind === 'reserve') {
      subText = '⭐ ' + (g.manager || '-') + ' › 👤 ' + (g.supervisor || '-') + ' · ' + (g.reserveLabel || 'รถสำรอง') + ' · cutter_id ' + cidText(g);
    } else if (g.kind === 'plan') {
      subText = '⭐ ' + (g.manager || '-') + ' › 👤 ' + (g.supervisor || '-') + ' · cutter_id ' + cidText(g);
    } else if (g.kind === 'unknown') {
      subText = 'แปลงรหัสรถตัดไม่ได้ · cutter_id ' + cidText(g);
    } else {
      subText = 'นอกกลุ่มหลัก · cutter_id ' + cidText(g);
    }
    document.getElementById('daily-sheet-sub').textContent = subText;
    var html = '<div class="dl-sheet-stats">' +
      '<div><span>ตันสุทธิในรอบ</span><b id="daily-sheet-tons">' + fmtTons(g.tons) + '</b>' + dl(g.tons, pg ? pg.tons : 0, 'ตัน', true) + '</div>' +
      '<div><span>ตู้ชั่งออก</span><b id="daily-sheet-out">' + g.outCnt + '</b>' + dl(g.outCnt, pg ? pg.outCnt : 0, 'ตู้', false) + '</div>' +
      '<div><span>แจ้งคิวในรอบ</span><b>' + g.queueCnt + '</b>' + dl(g.queueCnt, pg ? pg.queueCnt : 0, 'แถว', false) + '</div>' +
      '<div><span>ชั่งเข้าในรอบ</span><b>' + g.inCnt + '</b>' + dl(g.inCnt, pg ? pg.inCnt : 0, 'แถว', false) + '</div>' +
      '</div>';
    if (g.kind === 'plan') {
      html += '<div class="dl-sheet-actions"><button type="button" class="dl-btn" data-act="goto-map" data-code="' + esc(g.code) + '">🗺️ ดูตำแหน่งบนแผนที่</button>' +
        '<button type="button" class="dl-btn" data-act="goto-list" data-code="' + esc(g.code) + '">📋 ดูรายการรถ</button></div>';
    }
    html += '<h4 class="dl-h4" id="daily-sheet-trucks">🚛 รถบรรทุกวิ่งร่วม (' + Object.keys(g.plates).length + ' คัน · 🏭 ' + g.factoryPlates + ' อยู่โรงงาน · ✅ ' + g.outPlates + ' ชั่งออกแล้ว)</h4>';
    if (!plateList.length) html += '<div class="dl-empty">— ไม่มีรถแจ้งคิวในรอบนี้</div>';
    else html += '<ul class="dl-fac-list">' + plateList.map(function (p) {
      return '<li class="dl-truck"><div class="dl-truck-l"><b>' + esc(p.plate) + '</b>' + (p.trailer ? ' <span class="dl-trailer">พ่วง ' + esc(p.trailer) + '</span>' : '') +
        '<div class="dl-truck-meta">' + p.rows + ' แถวในรอบ · ' + fmtTons(p.tons) + ' ตัน</div></div><div class="dl-truck-r">' + statusPill(p.latest.e.status) + '</div></li>';
    }).join('') + '</ul>';
    html += '<h4 class="dl-h4">📋 รายการคิว/ตู้ในรอบ (' + rows.length + ')</h4>';
    if (!rows.length) html += '<div class="dl-empty">ไม่มีรายการในรอบนี้</div>';
    else html += '<div class="dl-qtable">' + rows.map(function (r) {
      var e = r.e;
      return '<div class="dl-qrow"><div class="dl-qrow-h"><b>คิว ' + esc(e.qno) + '</b> ' + statusPill(e.status) + (r.evOut ? '<span class="dl-qtons">' + fmtTons(e.net) + ' ตัน</span>' : '') + '</div>' +
        '<div class="dl-qrow-m">' + esc(e.plate || '-') + (e.trailer ? ' / ' + esc(e.trailer) : '') + ' · ' + esc(e.ttype || '-') + '</div>' +
        '<div class="dl-qrow-t">แจ้งคิว ' + fmtDayHM(e.qMs) + ' · ชั่งเข้า ' + fmtDayHM(e.inMs) + ' · ชั่งออก ' + (r.evOut && !r.outKnown ? '-' : fmtDayHM(e.outMs)) + '</div></div>';
    }).join('') + '</div>';
    body.innerHTML = html;
    if (state.sheetFocusTrucks) {
      state.sheetFocusTrucks = false;
      var t = document.getElementById('daily-sheet-trucks');
      if (t && t.scrollIntoView) t.scrollIntoView({ block: 'start' });
    }
  }

  // ---------------- Events ----------------
  function setDate(d) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '')) return;
    state.dateStr = d;
    state.facOpen = {};
    render();
  }

  function onClick(ev) {
    var t = ev.target.closest ? ev.target.closest('[data-act]') : null;
    if (!t) return;
    var act = t.getAttribute('data-act');
    var val = t.getAttribute('data-val');
    var code = t.getAttribute('data-code');
    if (act === 'prev') setDate(addDays(state.dateStr, -1));
    else if (act === 'next') setDate(addDays(state.dateStr, 1));
    else if (act === 'today') setDate(getCurrentCycleDateStr());
    else if (act === 'refresh') loadDaily(true);
    else if (act === 'sort') { state.sort = val; render(); }
    else if (act === 'filter') { state.filter = val; render(); }
    else if (act === 'fac') { state.facChip = val; render(); }
    else if (act === 'fac-toggle') {
      var cur = t.getAttribute('aria-expanded') === 'true';
      state.facOpen[code] = !cur; render();
    }
    else if (act === 'team-toggle') {
      state.teamCollapsed[val] = !state.teamCollapsed[val];
      render();
    }
    else if (act === 'daily-collapse-all' || act === 'daily-expand-all') {
      var collapse = (act === 'daily-collapse-all');
      var sCur = state.lastSummary;
      if (sCur) {
        sCur.groups.forEach(function (g) {
          var m = g.manager || 'ไม่ระบุสายรองผู้จัดการ';
          var sp = g.supervisor || 'ไม่ระบุหัวหน้าหน่วย';
          state.teamCollapsed['dmgr:' + m] = collapse;
          state.teamCollapsed['dsup:' + m + '|' + sp] = collapse;
        });
      }
      render();
    }
    else if (act === 'fac-collapse-all' || act === 'fac-expand-all') {
      var fCollapse = (act === 'fac-collapse-all');
      var sCur2 = state.lastSummary;
      if (sCur2) {
        sCur2.groups.concat(sCur2.extra).forEach(function (g) {
          var m = g.manager || 'ไม่ระบุสายรองผู้จัดการ';
          var sp = g.supervisor || 'ไม่ระบุหัวหน้าหน่วย';
          state.teamCollapsed['fmgr:' + m] = fCollapse;
          state.teamCollapsed['fsup:' + m + '|' + sp] = fCollapse;
        });
        state.teamCollapsed['fmgr:⚠️ ไม่ระบุรถตัด'] = fCollapse;
      }
      render();
    }
    else if (act === 'open') openSheet(code, false);
    else if (act === 'open-trucks') openSheet(code, true);
    else if (act === 'close-sheet') closeSheet();
    else if (act === 'goto-factory') { if (typeof switchTab === 'function') switchTab('factory'); }
    else if (act === 'goto-map') {
      closeSheet();
      if (typeof switchTab === 'function') switchTab('map');
      setTimeout(function () { try { var sel = document.getElementById('select-harvester'); if (sel) sel.value = code; if (typeof onSelectHarvester === 'function') onSelectHarvester(code); } catch (e) {} }, 200);
    }
    else if (act === 'goto-list') {
      closeSheet();
      if (typeof switchTab === 'function') switchTab('list');
      setTimeout(function () { var i = document.getElementById('vehicle-search'); if (i) { i.value = code; i.dispatchEvent(new Event('input', { bubbles: true })); } }, 150);
    }
  }

  var searchTimer = null;
  function onInput(ev) {
    var id = ev.target.id;
    if (id === 'daily-search' || id === 'daily-fac-search') {
      var v = ev.target.value;
      if (id === 'daily-search') state.search = v; else state.facSearch = v;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        render();
        var el = document.getElementById(id);
        if (el) { el.focus(); try { el.setSelectionRange(v.length, v.length); } catch (e) {} }
      }, 250);
    }
  }
  function onChange(ev) {
    var id = ev.target.id;
    if (id === 'daily-date' || (ev.target.getAttribute && ev.target.getAttribute('data-act-date'))) setDate(ev.target.value);
    else if (id === 'daily-mgr') { state.mgr = ev.target.value; state.sup = ''; render(); }
    else if (id === 'daily-sup') { state.sup = ev.target.value; render(); }
  }
  function onKey(ev) {
    if (ev.key === 'Escape' && state.sheetCode) closeSheet();
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target && ev.target.getAttribute && ev.target.getAttribute('data-act') === 'goto-factory') { ev.preventDefault(); onClick(ev); }
  }

  function bindSwipe() {
    var sh = document.getElementById('daily-sheet');
    var handle = document.getElementById('daily-sheet-handle');
    if (!sh || !handle) return;
    var y0 = null, dy = 0;
    function start(e) { y0 = (e.touches ? e.touches[0].clientY : e.clientY); dy = 0; sh.style.transition = 'none'; }
    function move(e) { if (y0 == null) return; dy = Math.max(0, (e.touches ? e.touches[0].clientY : e.clientY) - y0); sh.style.transform = 'translateY(' + dy + 'px)'; }
    function end() { if (y0 == null) return; sh.style.transition = ''; if (dy > 90) closeSheet(); sh.style.transform = ''; y0 = null; }
    handle.addEventListener('touchstart', start, { passive: true });
    handle.addEventListener('touchmove', move, { passive: true });
    handle.addEventListener('touchend', end);
    handle.addEventListener('pointerdown', function (e) { if (e.pointerType === 'mouse') { start(e); window.addEventListener('pointermove', move); window.addEventListener('pointerup', function up() { end(); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); }); } });
  }

  // เรียกจาก switchTab() ของ index.html (รองรับทั้งแท็บ 'daily' และ 'factory')
  function onTabChange(tab) {
    var vis = (tab === 'daily' || tab === 'factory');
    if (vis) state.activeTab = tab;
    if (vis === state.visible) { if (vis) loadDaily(false); return; }
    state.visible = vis;
    if (vis) {
      if (!state.dateStr) state.dateStr = getCurrentCycleDateStr();
      loadFromCacheIfEmpty().then(function () { render(); loadDaily(false); });
      startTimer();
    } else {
      stopTimer();
      closeSheet();
    }
  }

  function init() {
    ['page-daily', 'page-factory'].forEach(function (pid) {
      var pg = document.getElementById(pid);
      if (!pg) return;
      pg.addEventListener('click', onClick);
      pg.addEventListener('input', onInput);
      pg.addEventListener('change', onChange);
    });
    document.addEventListener('keydown', onKey);
    var sheetWrap = document.getElementById('daily-sheet-wrap');
    if (sheetWrap) sheetWrap.addEventListener('click', onClick);
    bindSwipe();
    document.addEventListener('visibilitychange', function () { if (!document.hidden && state.visible) loadDaily(false); });
    var cur = document.body && document.body.dataset.tab;
    if (cur === 'daily' || cur === 'factory') onTabChange(cur);
  }

  window.PSDaily = {
    onTabChange: onTabChange,
    getCycleBounds: getCycleBounds,
    getCurrentCycleDateStr: getCurrentCycleDateStr,
    parseDailySheetCsv: parseDailySheetCsv,
    buildDailySummary: buildDailySummary,
    inCycle: inCycle,
    setDate: setDate,
    loadDaily: loadDaily,
    render: render,
    openSheet: openSheet,
    closeSheet: closeSheet,
    _state: state
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
