// HIGHWAY-GIS GOOGLE DRIVE PHOTOS MODULE (v1.0)
// Reads existing field photos directly from a private Google Drive folder using OAuth drive.readonly.
// - Uses Drive API imageMediaMetadata first; downloads original bytes ONLY for EXIF fallback or on-demand viewing.
// - Never stores OAuth tokens, real photo binaries, or GPS coordinates in the repository or persistent storage.
// - Never substitutes filename or Drive created/modified time for actual capture timestamp.
(function (root) {
  'use strict';

  const VERSION = 'v1.0-drive-photos';
  const DEFAULT_CLIENT_ID = '580980978883-famlfm07johm3pui3tfe3u88ohfjpe0p.apps.googleusercontent.com';
  const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
  const API = 'https://www.googleapis.com/drive/v3';
  const LIST_FIELDS = 'nextPageToken,files(id,name,size,mimeType,createdTime,modifiedTime,description,imageMediaMetadata(time,location,width,height,rotation),thumbnailLink)';
  const FOLDER_PREF_KEY = 'highway_gis_drive_folder_id';
  const OVERRIDES_KEY = 'highway_gis_drive_photo_overrides_v1'; // Stores only {category,facilityId,facilityName,note} by Drive file ID (no coords/tokens).
  const MAX_FULL_CACHE = 20;
  const MAX_THUMB_CACHE = 160;
  const EXIF_CONCURRENCY = 3;
  const THUMB_CONCURRENCY = 3;
  const DEFAULT_GROUP_METERS = 35;
  const DEFAULT_FACILITY_METERS = 100;

  const CATEGORIES = Object.freeze({
    unclassified: { label: '미분류', color: '#64748b', short: '?' },
    entry: { label: '진입로', color: '#7c3aed', short: '진' },
    parking: { label: '정차 위치', color: '#15803d', short: 'P' },
    shoulder: { label: '갓길', color: '#d97706', short: '갓' },
    emergency_bay: { label: '비상주차대', color: '#0891b2', short: '비' },
    facility: { label: '맨홀/수공', color: '#ea580c', short: '설' }
  });

  const CATEGORY_RULES = [
    { key: 'emergency_bay', re: /(비상\s*주차대|비상주차|비상정차|evb|emergency[\s_-]*bay|emergency[\s_-]*stop)/i },
    { key: 'shoulder', re: /(갓길|길어깨|road[\s_-]*shoulder|\bshoulder\b)/i },
    { key: 'entry', re: /(진입로|진입|출입구|출입로|접근로|입구|통로|entry|access[\s_-]*road|\bramp\b|\bgate\b)/i },
    { key: 'parking', re: /(정차\s*위치|정차|주차\s*위치|주차|parking|\bpark\b)/i },
    { key: 'facility', re: /(맨홀|수공|커버|내부|manhole|handhole|(?<![a-z0-9])(mh|hh)[-_ ]?\d+)/i }
  ];

  // ---------------- Pure utility & domain functions ----------------

  function extractFolderId(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const m = s.match(/\/folders\/([A-Za-z0-9_-]+)/);
    if (m) return m[1];
    const q = s.match(/[?&]id=([A-Za-z0-9_-]+)/);
    if (q) return q[1];
    return /^[A-Za-z0-9_-]{10,}$/.test(s) ? s : s;
  }

  function isValidPos(p) {
    if (!p) return false;
    const lat = Number(p.lat);
    const lng = Number(p.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
    if (lat === 0 && lng === 0) return false;
    return true;
  }

  function distanceMeters(a, b) {
    if (!isValidPos(a) || !isValidPos(b)) return Infinity;
    const rad = Math.PI / 180;
    const lat1 = Number(a.lat) * rad;
    const lat2 = Number(b.lat) * rad;
    const dp = lat2 - lat1;
    const dl = (Number(b.lng) - Number(a.lng)) * rad;
    const h = Math.sin(dp / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dl / 2) ** 2;
    return 6371000 * 2 * Math.asin(Math.sqrt(Math.max(0, Math.min(1, h))));
  }

  function validYmd(ymd) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
    const [y, m, d] = ymd.split('-').map(Number);
    if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }

  // Parses EXIF/Drive imageMediaMetadata timestamp ("YYYY:MM:DD HH:MM:SS") strictly.
  // Never infers from filename or Drive createdTime/modifiedTime.
  function parseDriveDateTime(raw, offset) {
    const s = String(raw || '').trim();
    const m = s.match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
    if (!m) return null;
    const date = m[1] + '-' + m[2] + '-' + m[3];
    if (!validYmd(date)) return null;
    const time = m[4] + ':' + m[5] + ':' + m[6];
    const cleanOffset = typeof offset === 'string' && /^[+-]\d{2}:\d{2}$/.test(offset.trim()) ? offset.trim() : '';
    return {
      date,
      time,
      raw: date + ' ' + time + (cleanOffset ? ' ' + cleanOffset : ''),
      offset: cleanOffset || null
    };
  }

  // Bounds-checked JPEG APP1 EXIF parser (reused from verified drive-api-test.html).
  function parseExif(buffer) {
    const out = { found: false, notes: [] };
    try {
      const bytes = new Uint8Array(buffer);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const dec = new TextDecoder('ascii');
      if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) {
        out.notes.push('Not JPEG');
        return out;
      }
      let p = 2;
      while (p + 4 <= bytes.length) {
        if (bytes[p] !== 0xff) break;
        while (p < bytes.length && bytes[p] === 0xff) p++;
        if (p >= bytes.length) break;
        const marker = bytes[p++];
        if (marker === 0xda || marker === 0xd9) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (p + 2 > bytes.length) break;
        const segLen = view.getUint16(p);
        if (segLen < 2 || p + segLen > bytes.length) break;
        const segStart = p + 2;
        const segEnd = p + segLen;
        p = segEnd;

        if (marker !== 0xe1 || segEnd - segStart < 14) continue;
        if (dec.decode(bytes.subarray(segStart, segStart + 6)) !== 'Exif\0\0') continue;

        const tiff = segStart + 6;
        const endian = view.getUint16(tiff);
        const le = endian === 0x4949;
        if (!le && endian !== 0x4d4d) continue;
        const ok = (off, n) => Number.isInteger(off) && off >= tiff && n >= 0 && off + n <= segEnd;
        const u16 = off => { if (!ok(off, 2)) throw new Error('OOB u16'); return view.getUint16(off, le); };
        const u32 = off => { if (!ok(off, 4)) throw new Error('OOB u32'); return view.getUint32(off, le); };
        const s32 = off => { if (!ok(off, 4)) throw new Error('OOB s32'); return view.getInt32(off, le); };
        if (u16(tiff + 2) !== 42) continue;

        out.found = true;
        const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
        const readIfd = relOff => {
          const map = new Map();
          if (!relOff) return map;
          const base = tiff + relOff;
          const count = u16(base);
          if (count > 512 || !ok(base + 2, count * 12)) throw new Error('IFD overflow');
          for (let i = 0; i < count; i++) {
            const e = base + 2 + i * 12;
            const tag = u16(e), type = u16(e + 2), num = u32(e + 4), sz = TYPE_SIZE[type];
            if (!sz || num > 4096) continue;
            const len = sz * num;
            const valOff = len <= 4 ? e + 8 : tiff + u32(e + 8);
            if (ok(valOff, len)) map.set(tag, { type, num, valOff, len });
          }
          return map;
        };
        const readAscii = entry => entry && entry.type === 2
          ? dec.decode(bytes.subarray(entry.valOff, entry.valOff + entry.len)).split('\0')[0].trim()
          : '';
        const readPtr = entry => entry && entry.type === 4 && entry.num === 1 ? u32(entry.valOff) : 0;
        const readRational = (entry, idx, signed) => {
          if (!entry || idx >= entry.num) return NaN;
          const off = entry.valOff + idx * 8;
          const num = signed ? s32(off) : u32(off);
          const den = signed ? s32(off + 4) : u32(off + 4);
          return den ? num / den : NaN;
        };
        const readDms = entry => {
          if (!entry || entry.type !== 5 || entry.num !== 3) return NaN;
          const d = readRational(entry, 0, false);
          const m = readRational(entry, 1, false);
          const s = readRational(entry, 2, false);
          if (!Number.isFinite(d) || !Number.isFinite(m) || !Number.isFinite(s)) return NaN;
          if (m >= 60 || s >= 60) return NaN;
          return d + m / 60 + s / 3600;
        };

        const ifd0 = readIfd(u32(tiff + 4));
        const exifIfd = ifd0.has(0x8769) ? readIfd(readPtr(ifd0.get(0x8769))) : new Map();
        const gpsIfd = ifd0.has(0x8825) ? readIfd(readPtr(ifd0.get(0x8825))) : new Map();

        out.dateTimeOriginal = readAscii(exifIfd.get(0x9003)) || null;
        out.offsetTimeOriginal = readAscii(exifIfd.get(0x9011)) || null;
        out.dateTimeDigitized = readAscii(exifIfd.get(0x9004)) || null;
        out.dateTime = readAscii(ifd0.get(0x0132)) || null;

        const latRef = readAscii(gpsIfd.get(1));
        const lngRef = readAscii(gpsIfd.get(3));
        const latVal = readDms(gpsIfd.get(2));
        const lngVal = readDms(gpsIfd.get(4));
        if (/^[NS]$/.test(latRef) && /^[EW]$/.test(lngRef) && Number.isFinite(latVal) && Number.isFinite(lngVal)) {
          const lat = latVal * (latRef === 'S' ? -1 : 1);
          const lng = lngVal * (lngRef === 'W' ? -1 : 1);
          if (isValidPos({ lat, lng })) {
            out.gps = { lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)) };
          }
        }
        const altEntry = gpsIfd.get(6);
        if (altEntry && (altEntry.type === 5 || altEntry.type === 10)) {
          const alt = readRational(altEntry, 0, altEntry.type === 10);
          const altRefEntry = gpsIfd.get(5);
          const altRef = altRefEntry ? bytes[altRefEntry.valOff] : 0;
          if (Number.isFinite(alt) && out.gps) {
            out.gps.alt = Number((altRef === 1 ? -alt : alt).toFixed(2));
          }
        }
        return out;
      }
    } catch (err) {
      out.notes.push(err && err.message ? err.message : 'EXIF error');
    }
    return out;
  }

  // Conservative rule-based classifier: uncertain photos stay 'unclassified'.
  function classifyPhoto(meta, manualCategory) {
    if (manualCategory && CATEGORIES[manualCategory]) {
      return { key: manualCategory, source: 'manual' };
    }
    const text = [meta && meta.name, meta && meta.description].filter(Boolean).join(' ');
    for (const rule of CATEGORY_RULES) {
      if (rule.re.test(text)) {
        return { key: rule.key, source: 'auto' };
      }
    }
    return { key: 'unclassified', source: 'none' };
  }

  function facilityKind(m) {
    if (!m) return '맨홀';
    if (m.category === '수공' || (m.name && m.name.includes('H'))) return '수공';
    return '맨홀';
  }

  function normalizeFacilityList(source) {
    if (!Array.isArray(source)) return [];
    const out = [];
    for (const m of source) {
      if (!m || !isValidPos(m)) continue;
      out.push({
        id: String(m.id || m.name || ''),
        name: String(m.name || m.id || '맨홀'),
        kind: facilityKind(m),
        branch: String(m.branch_name || m.branch_code || m.branch || ''),
        route: String(m.route || m.line || m.highway || ''),
        location: String(m.location || m.addr || ''),
        lat: Number(m.lat),
        lng: Number(m.lng),
        raw: m
      });
    }
    return out;
  }

  function linkNearestFacility(pos, facilities, maxMeters) {
    const limit = Number.isFinite(maxMeters) ? maxMeters : DEFAULT_FACILITY_METERS;
    if (!isValidPos(pos) || !Array.isArray(facilities) || !facilities.length) {
      return { primary: null, candidates: [] };
    }
    const hits = [];
    for (const f of facilities) {
      if (!isValidPos(f)) continue;
      const d = distanceMeters(pos, f);
      if (d <= limit) {
        hits.push({
          id: f.id,
          name: f.name,
          kind: f.kind || facilityKind(f),
          branch: f.branch || '',
          route: f.route || '',
          meters: Math.round(d)
        });
      }
    }
    hits.sort((a, b) => a.meters - b.meters);
    return { primary: hits[0] || null, candidates: hits.slice(0, 3) };
  }

  // Marks likely duplicate photos by (capture date+time, rounded coords, byte size).
  // Exact Drive file IDs are deduplicated during ingestion; suspected duplicates remain visible with a badge.
  function detectDuplicates(photos) {
    const seen = new Map();
    const dupIds = new Set();
    for (const p of photos) {
      if (!p.date || !p.time || !isValidPos(p) || !p.size) continue;
      const sig = [
        p.date, p.time,
        p.lat.toFixed(5), p.lng.toFixed(5),
        String(p.size)
      ].join('|');
      if (seen.has(sig)) {
        dupIds.add(seen.get(sig));
        dupIds.add(p.id);
      } else {
        seen.set(sig, p.id);
      }
    }
    return dupIds;
  }

  function groupPhotos(photos, options) {
    const opts = options || {};
    const radius = opts.maxDistanceMeters == null ? DEFAULT_GROUP_METERS : Number(opts.maxDistanceMeters);
    const sameDate = opts.sameDateOnly !== false;
    const sorted = [...photos].sort((a, b) => {
      const ka = (a.date || '9999-99-99') + ' ' + (a.time || '99:99:99') + ' ' + (a.name || '');
      const kb = (b.date || '9999-99-99') + ' ' + (b.time || '99:99:99') + ' ' + (b.name || '');
      return ka.localeCompare(kb);
    });

    const groups = [];
    for (const p of sorted) {
      if (!isValidPos(p)) continue; // GPS-less photos stay in their own list, never placed on map.
      let target = null;
      if (radius > 0) {
        let bestDist = Infinity;
        for (const g of groups) {
          if (sameDate && g.date !== (p.date || null)) continue;
          const d = distanceMeters(p, g);
          if (d <= radius && d < bestDist) {
            bestDist = d;
            target = g;
          }
        }
      }
      if (!target) {
        target = {
          id: 'grp_' + p.id,
          date: p.date || null,
          lat: p.lat,
          lng: p.lng,
          _sumLat: p.lat,
          _sumLng: p.lng,
          photos: [p]
        };
        groups.push(target);
      } else {
        target.photos.push(p);
        target._sumLat += p.lat;
        target._sumLng += p.lng;
        target.lat = target._sumLat / target.photos.length;
        target.lng = target._sumLng / target.photos.length;
      }
    }

    for (const g of groups) {
      delete g._sumLat;
      delete g._sumLng;
      const counts = {};
      let dominant = 'unclassified';
      let best = 0;
      for (const p of g.photos) {
        const c = p.category || 'unclassified';
        counts[c] = (counts[c] || 0) + 1;
        if (counts[c] > best || (counts[c] === best && dominant === 'unclassified' && c !== 'unclassified')) {
          best = counts[c];
          dominant = c;
        }
      }
      g.categoryCounts = counts;
      g.dominantCategory = dominant;
      g.facility = g.photos.find(x => x.facility)?.facility || null;
      g.region = g.photos.find(x => x.region)?.region || '';
      g.hasDuplicate = g.photos.some(x => x.isDuplicate);
    }
    return groups;
  }

  function filterPhotos(photos, criteria) {
    const c = criteria || {};
    const q = String(c.query || '').trim().toLowerCase();
    const dateFrom = c.dateFrom || '';
    const dateTo = c.dateTo || '';
    const category = c.category || '';
    const region = c.region || '';
    const linkFilter = c.linkFilter || ''; // '', 'linked', 'unlinked', 'no_gps', 'duplicate', 'no_date'
    const near = c.near && isValidPos(c.near) && Number(c.near.radius) > 0 ? c.near : null;
    const bounds = c.bounds || null;

    return photos.filter(p => {
      if (linkFilter === 'no_gps' && isValidPos(p)) return false;
      if (linkFilter === 'no_date' && p.date) return false;
      if (linkFilter === 'linked' && !p.facility) return false;
      if (linkFilter === 'unlinked' && p.facility) return false;
      if (linkFilter === 'duplicate' && !p.isDuplicate) return false;

      if (c.hideNoGps && !isValidPos(p)) return false;
      if (dateFrom && (!p.date || p.date < dateFrom)) return false;
      if (dateTo && (!p.date || p.date > dateTo)) return false;
      if (category && p.category !== category) return false;
      if (region === '__none__' && p.region) return false;
      if (region && region !== '__none__' && p.region !== region) return false;

      if (near) {
        if (!isValidPos(p) || distanceMeters(near, p) > Number(near.radius)) return false;
      }
      if (bounds && isValidPos(p)) {
        if (typeof bounds.contains === 'function' && !bounds.contains([p.lat, p.lng])) return false;
      }
      if (q) {
        const hay = [
          p.name, p.description, p.note, p.date, p.region,
          CATEGORIES[p.category]?.label,
          p.facility?.name, p.facility?.id, p.facility?.kind, p.facility?.branch
        ].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function isImageDriveFile(f) {
    if (!f || !f.id) return false;
    if (String(f.mimeType || '').startsWith('image/')) return true;
    return /\.(jpe?g|png|webp|heic|heif|bmp|gif)$/i.test(String(f.name || ''));
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '-';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  // Export pure helpers immediately for unit testing in Node or browser.
  const publicApi = {
    version: VERSION,
    CATEGORIES,
    extractFolderId,
    isValidPos,
    distanceMeters,
    parseDriveDateTime,
    parseExif,
    classifyPhoto,
    normalizeFacilityList,
    linkNearestFacility,
    detectDuplicates,
    groupPhotos,
    filterPhotos,
    isImageDriveFile
  };

  if (!root.document) {
    root.HighwayDrivePhotos = Object.freeze(publicApi);
    return;
  }

  // ---------------- Runtime state (tokens & photo data strictly in memory) ----------------

  let token = '';
  let expiresAt = 0;
  let tokenClient = null;
  let sdkLoading = null;
  let syncing = false;
  let syncAbort = 0;
  let activeFolderId = '';

  const photoMap = new Map();       // Drive file.id -> normalized photo record
  let derivedPhotos = [];           // With facility link, category, region, duplicate flags
  let currentGroups = [];
  let cachedFacilities = [];
  let overrides = loadOverrides();  // { [fileId]: { category?, facilityId?, facilityName?, note? } }

  // Bounded LRU Blob caches (revoked on eviction, disconnect, or pagehide)
  const fullBlobCache = new Map();
  const thumbBlobCache = new Map();
  const thumbInFlight = new Map();
  let thumbActiveCount = 0;
  const thumbQueue = [];

  // Map & UI references
  let mapRef = null;
  let photoLayer = null;
  let layerVisible = false;
  let layerCheckbox = null;
  let panelStatus = () => {};
  let refreshControlUI = () => {};
  let ui = null;
  let activeGroup = null;
  let lightboxState = null; // { photos: [], index: 0, zoomed: false, reqToken: 0 }
  let listLimit = 80;
  let coordFilter = null; // { lat, lng, radius, label }
  let facilityDrawerHooked = false;
  let thumbObserver = null;

  function loadFolderPref() {
    try {
      const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
      const fromHash = extractFolderId(hash.get('driveFolder') || hash.get('folder') || '');
      if (fromHash) return fromHash;
      return extractFolderId(localStorage.getItem(FOLDER_PREF_KEY) || '');
    } catch { return ''; }
  }

  function saveFolderPref(id) {
    try {
      if (id) localStorage.setItem(FOLDER_PREF_KEY, id);
      else localStorage.removeItem(FOLDER_PREF_KEY);
    } catch {}
  }

  function loadOverrides() {
    try {
      const raw = localStorage.getItem(OVERRIDES_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch { return {}; }
  }

  function saveOverrides() {
    try {
      localStorage.setItem(OVERRIDES_KEY, JSON.stringify(overrides));
    } catch {}
  }

  function setOverride(fileId, patch) {
    const prev = overrides[fileId] || {};
    const next = { ...prev, ...patch };
    for (const k of Object.keys(next)) {
      if (next[k] === undefined || next[k] === '') delete next[k];
    }
    if (Object.keys(next).length) overrides[fileId] = next;
    else delete overrides[fileId];
    saveOverrides();
  }

  function cacheSet(map, key, url, max) {
    if (map.has(key)) {
      const old = map.get(key);
      map.delete(key);
      if (old && old !== url) URL.revokeObjectURL(old);
    }
    map.set(key, url);
    while (map.size > max) {
      const oldestKey = map.keys().next().value;
      const oldestUrl = map.get(oldestKey);
      map.delete(oldestKey);
      if (oldestUrl) URL.revokeObjectURL(oldestUrl);
    }
  }

  function revokeAllCaches() {
    for (const u of fullBlobCache.values()) URL.revokeObjectURL(u);
    fullBlobCache.clear();
    for (const u of thumbBlobCache.values()) URL.revokeObjectURL(u);
    thumbBlobCache.clear();
    thumbInFlight.clear();
    thumbQueue.length = 0;
  }

  function connected() {
    return !!token && Date.now() < expiresAt - 15000;
  }

  function disconnect(reason) {
    const prevToken = token;
    syncAbort++;
    syncing = false;
    token = '';
    expiresAt = 0;
    revokeAllCaches();
    if (prevToken && root.google?.accounts?.oauth2) {
      try { root.google.accounts.oauth2.revoke(prevToken, () => {}); } catch {}
    }
    panelStatus(reason || 'Google Drive 연결 해제됨 (메모리 토큰 및 캐시 삭제 완료)');
    refreshControlUI();
    if (ui) updatePanelHeader();
  }

  function loadSdk() {
    if (root.google?.accounts?.oauth2) return Promise.resolve();
    if (!sdkLoading) {
      sdkLoading = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://accounts.google.com/gsi/client';
        s.async = true;
        const timer = setTimeout(() => {
          s.remove(); sdkLoading = null;
          reject(new Error('Google 로그인 SDK 로드 시간 초과'));
        }, 20000);
        s.onload = () => {
          clearTimeout(timer);
          if (root.google?.accounts?.oauth2) resolve();
          else { sdkLoading = null; reject(new Error('Google 로그인 SDK 초기화 실패')); }
        };
        s.onerror = () => {
          clearTimeout(timer); s.remove(); sdkLoading = null;
          reject(new Error('Google 로그인 SDK를 불러올 수 없습니다.'));
        };
        document.head.appendChild(s);
      });
    }
    return sdkLoading;
  }

  async function driveFetch(url) {
    if (!connected()) {
      disconnect('인증이 만료되었습니다. Google Drive에 다시 연결하세요.');
      throw new Error('인증 만료 또는 미연결');
    }
    const resp = await fetch(url, {
      headers: { Authorization: 'Bearer ' + token },
      cache: 'no-store',
      credentials: 'omit'
    });
    if (resp.status === 401) {
      disconnect('Google 인증이 만료되었습니다(401). 다시 연결하세요.');
      throw new Error('Drive API 401 Unauthorized');
    }
    return resp;
  }

  function getFacilitiesFromApp() {
    const app = root.HighwayApp;
    const raw = (app?.navigationData?.manholes && app.navigationData.manholes.length)
      ? app.navigationData.manholes
      : (app?.data?.manholes || []);
    return normalizeFacilityList(raw);
  }

  function buildDerivedPhoto(base, facilities) {
    const ov = overrides[base.id] || {};
    const cls = classifyPhoto(base, ov.category);
    const linked = linkNearestFacility(base, facilities, DEFAULT_FACILITY_METERS);

    let facility = linked.primary;
    let facilitySource = facility ? 'auto' : 'none';
    if (ov.facilityId === '__none__') {
      facility = null;
      facilitySource = 'manual_none';
    } else if (ov.facilityId) {
      const match = facilities.find(f => f.id === ov.facilityId || f.name === ov.facilityName);
      if (match) {
        facility = {
          id: match.id, name: match.name, kind: match.kind,
          branch: match.branch, route: match.route,
          meters: isValidPos(base) ? Math.round(distanceMeters(base, match)) : null
        };
        facilitySource = 'manual';
      } else if (ov.facilityName) {
        facility = { id: ov.facilityId, name: ov.facilityName, kind: '맨홀', branch: '', route: '', meters: null };
        facilitySource = 'manual';
      }
    }

    return {
      ...base,
      category: cls.key,
      categorySource: cls.source,
      facility,
      facilitySource,
      facilityCandidates: linked.candidates,
      region: (facility && facility.branch) ? facility.branch : '',
      note: ov.note || '',
      isDuplicate: false
    };
  }

  function recompute() {
    cachedFacilities = getFacilitiesFromApp();
    const list = [];
    for (const base of photoMap.values()) {
      list.push(buildDerivedPhoto(base, cachedFacilities));
    }
    const dups = detectDuplicates(list);
    for (const p of list) p.isDuplicate = dups.has(p.id);
    list.sort((a, b) => ((b.date || '') + ' ' + (b.time || '')).localeCompare((a.date || '') + ' ' + (a.time || '')));
    derivedPhotos = list;
    refreshRegionOptions();
    renderLayer();
    if (ui && !ui.panel.hidden) {
      updatePanelHeader();
      renderFilteredList();
      if (activeGroup) {
        const refreshed = currentGroups.find(g => g.photos.some(p => activeGroup.photos.some(ap => ap.id === p.id)));
        if (refreshed) renderGroupDetail(refreshed);
      }
    }
    refreshControlUI();
  }

  function ingestDriveFile(f, existing) {
    const imm = f.imageMediaMetadata || {};
    const loc = imm.location;
    const apiPos = loc && isValidPos({ lat: loc.latitude, lng: loc.longitude })
      ? { lat: Number(loc.latitude), lng: Number(loc.longitude), alt: loc.altitude != null ? Number(loc.altitude) : null }
      : null;
    const apiTime = parseDriveDateTime(imm.time);

    // Preserve previous EXIF fallback results if file is unchanged.
    const unchanged = existing && existing.modifiedTime === f.modifiedTime && existing.size === Number(f.size || 0);
    const prevExif = unchanged ? existing.exifDone : false;

    const lat = apiPos ? apiPos.lat : (unchanged ? existing.lat : null);
    const lng = apiPos ? apiPos.lng : (unchanged ? existing.lng : null);
    const gpsSource = apiPos ? 'API' : (unchanged && existing.gpsSource === 'EXIF' ? 'EXIF' : '미확인');
    const date = apiTime ? apiTime.date : (unchanged ? existing.date : null);
    const time = apiTime ? apiTime.time : (unchanged ? existing.time : null);
    const offset = apiTime ? apiTime.offset : (unchanged ? existing.offset : null);
    const dateSource = apiTime ? 'API' : (unchanged && existing.dateSource === 'EXIF' ? 'EXIF' : '미확인');

    return {
      id: f.id,
      name: f.name || f.id,
      mimeType: f.mimeType || 'image/jpeg',
      size: Number(f.size || 0),
      description: f.description || '',
      createdTime: f.createdTime || null,
      modifiedTime: f.modifiedTime || null,
      width: imm.width ? Number(imm.width) : null,
      height: imm.height ? Number(imm.height) : null,
      thumbnailLink: f.thumbnailLink || '',
      lat,
      lng,
      alt: apiPos ? apiPos.alt : (unchanged ? existing.alt : null),
      gpsSource,
      date,
      time,
      offset,
      dateSource,
      exifDone: prevExif
    };
  }

  async function runPool(items, concurrency, fn) {
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (;;) {
        const i = idx++;
        if (i >= items.length) return;
        await fn(items[i], i);
      }
    });
    await Promise.all(workers);
  }

  async function syncFolder(folderIdInput) {
    const folderId = extractFolderId(folderIdInput || activeFolderId);
    if (!folderId) {
      panelStatus('Drive 폴더 ID(또는 폴더 URL)를 입력하세요.');
      return;
    }
    if (!connected()) {
      panelStatus('먼저 Google Drive에 연결하세요.');
      return;
    }
    if (syncing) return;

    activeFolderId = folderId;
    saveFolderPref(folderId);
    syncing = true;
    const myRun = ++syncAbort;
    refreshControlUI();
    panelStatus('Google Drive 폴더 목록 조회 중...');

    try {
      const q = "'" + folderId.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "' in parents and trashed = false";
      const fetched = [];
      let pageToken = '';
      let pageCount = 0;
      do {
        const params = new URLSearchParams({
          q,
          pageSize: '100',
          orderBy: 'name',
          fields: LIST_FIELDS,
          includeItemsFromAllDrives: 'true',
          supportsAllDrives: 'true'
        });
        if (pageToken) params.set('pageToken', pageToken);
        const resp = await driveFetch(API + '/files?' + params.toString());
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          throw new Error('Drive ' + resp.status + ' · ' + (json.error?.message || resp.statusText));
        }
        if (myRun !== syncAbort) return;
        for (const f of (json.files || [])) {
          if (isImageDriveFile(f)) fetched.push(f);
        }
        pageToken = json.nextPageToken || '';
        pageCount++;
        panelStatus('목록 조회 중... (' + fetched.length + '장, ' + pageCount + '페이지)');
      } while (pageToken && pageCount < 50);

      // Incremental merge (deduplicates by Drive file ID).
      const prevIds = new Set(photoMap.keys());
      const nextIds = new Set();
      let added = 0;
      let updated = 0;
      for (const f of fetched) {
        if (nextIds.has(f.id)) continue;
        nextIds.add(f.id);
        const existing = photoMap.get(f.id);
        if (!existing) added++;
        else if (existing.modifiedTime !== f.modifiedTime || existing.size !== Number(f.size || 0)) updated++;
        photoMap.set(f.id, ingestDriveFile(f, existing));
      }
      let removed = 0;
      for (const id of prevIds) {
        if (!nextIds.has(id)) {
          photoMap.delete(id);
          removed++;
        }
      }

      layerVisible = true;
      if (layerCheckbox) layerCheckbox.checked = true;
      recompute();

      // Selective EXIF fallback ONLY for JPEG photos missing GPS or capture date from Drive API metadata.
      const needExif = [];
      for (const p of photoMap.values()) {
        const isJpeg = /jpe?g/i.test(p.mimeType) || /\.jpe?g$/i.test(p.name);
        if (isJpeg && !p.exifDone && (!isValidPos(p) || !p.date)) {
          needExif.push(p);
        }
      }

      let exifFixed = 0;
      if (needExif.length > 0) {
        let done = 0;
        panelStatus('목록 ' + photoMap.size + '장 완료 · 누락 EXIF 보완 중 (0/' + needExif.length + ')...');
        await runPool(needExif, EXIF_CONCURRENCY, async item => {
          if (myRun !== syncAbort) return;
          try {
            const resp = await driveFetch(API + '/files/' + encodeURIComponent(item.id) + '?alt=media&supportsAllDrives=true');
            if (resp.ok) {
              const buf = await resp.arrayBuffer();
              if (myRun !== syncAbort) return;
              const exif = parseExif(buf);
              let changed = false;
              if (!isValidPos(item) && exif.gps && isValidPos(exif.gps)) {
                item.lat = exif.gps.lat;
                item.lng = exif.gps.lng;
                item.alt = exif.gps.alt != null ? exif.gps.alt : null;
                item.gpsSource = 'EXIF';
                changed = true;
              }
              if (!item.date) {
                const rawDt = exif.dateTimeOriginal || exif.dateTimeDigitized || exif.dateTime;
                const parsed = parseDriveDateTime(rawDt, exif.dateTimeOriginal ? exif.offsetTimeOriginal : null);
                if (parsed) {
                  item.date = parsed.date;
                  item.time = parsed.time;
                  item.offset = parsed.offset;
                  item.dateSource = 'EXIF';
                  changed = true;
                }
              }
              if (changed) exifFixed++;
            }
          } catch {}
          item.exifDone = true;
          done++;
          if (myRun === syncAbort) {
            panelStatus('누락 EXIF 보완 중 (' + done + '/' + needExif.length + ')...');
          }
        });
        if (myRun === syncAbort) recompute();
      }

      const gpsCount = derivedPhotos.filter(isValidPos).length;
      const noGps = derivedPhotos.length - gpsCount;
      const noDate = derivedPhotos.filter(p => !p.date).length;
      const summary = '동기화 완료: 총 ' + derivedPhotos.length + '장 (신규 ' + added + ' · 변경 ' + updated + ' · 삭제 ' + removed + ') · GPS ' + gpsCount + '장' +
        (noGps ? ' · GPS없음 ' + noGps + '장' : '') +
        (noDate ? ' · 촬영일미확인 ' + noDate + '장' : '') +
        (exifFixed ? ' · EXIF보완 ' + exifFixed + '장' : '');
      panelStatus(summary);
      if (ui && !ui.panel.hidden) ui.status.textContent = summary;

      // Fit map bounds once on initial load if we have GPS photos.
      if (added > 0 && prevIds.size === 0 && gpsCount > 0) fitFilteredBounds();
    } catch (err) {
      if (myRun === syncAbort) {
        const msg = err && err.message ? err.message : String(err);
        panelStatus('동기화 실패: ' + msg);
        if (ui) ui.status.textContent = '동기화 실패: ' + msg;
      }
    } finally {
      if (myRun === syncAbort) syncing = false;
      refreshControlUI();
    }
  }

  function startAuth(autoSyncFolderId) {
    const targetFolder = extractFolderId(autoSyncFolderId || activeFolderId);
    if (targetFolder) {
      activeFolderId = targetFolder;
      saveFolderPref(targetFolder);
    }
    panelStatus('Google 로그인 준비 중...');
    loadSdk().then(() => {
      if (!tokenClient) {
        tokenClient = root.google.accounts.oauth2.initTokenClient({
          client_id: DEFAULT_CLIENT_ID,
          scope: SCOPE,
          include_granted_scopes: false,
          callback: resp => {
            if (resp.error) {
              disconnect('Google 승인 실패: ' + resp.error);
              return;
            }
            if (!root.google.accounts.oauth2.hasGrantedAllScopes(resp, SCOPE)) {
              disconnect('Drive 읽기 권한(drive.readonly)을 허용해야 사진을 조회할 수 있습니다.');
              return;
            }
            token = resp.access_token || '';
            expiresAt = Date.now() + Number(resp.expires_in || 3600) * 1000;
            panelStatus('Google Drive 연결 성공 · 사진 동기화 시작...');
            refreshControlUI();
            if (activeFolderId) void syncFolder(activeFolderId);
            else {
              panelStatus('연결됨 · Drive 폴더 ID를 입력하고 [사진 동기화]를 눌러주세요.');
              if (ui) openPanel();
            }
          },
          error_callback: err => {
            panelStatus('로그인 팝업 오류: ' + (err?.type || '실패') + ' (팝업 차단 확인)');
            refreshControlUI();
          }
        });
      }
      panelStatus('Google 계정 승인 대기 중...');
      tokenClient.requestAccessToken({ prompt: 'select_account' });
    }).catch(err => {
      panelStatus(err && err.message ? err.message : 'OAuth 초기화 실패');
      refreshControlUI();
    });
  }

  // ---------------- Lazy image loading (zero upfront binary downloads) ----------------

  function pumpThumbQueue() {
    while (thumbActiveCount < THUMB_CONCURRENCY && thumbQueue.length > 0) {
      const task = thumbQueue.shift();
      thumbActiveCount++;
      task().finally(() => {
        thumbActiveCount--;
        pumpThumbQueue();
      });
    }
  }

  function fetchBlobUrl(fileId, isThumb) {
    const cache = isThumb ? thumbBlobCache : fullBlobCache;
    if (cache.has(fileId)) {
      const url = cache.get(fileId);
      cache.delete(fileId);
      cache.set(fileId, url);
      return Promise.resolve(url);
    }
    if (!isThumb && fullBlobCache.has(fileId)) return Promise.resolve(fullBlobCache.get(fileId));
    if (isThumb && fullBlobCache.has(fileId)) return Promise.resolve(fullBlobCache.get(fileId));

    const key = (isThumb ? 't:' : 'f:') + fileId;
    if (thumbInFlight.has(key)) return thumbInFlight.get(key);

    const promise = new Promise((resolve, reject) => {
      const run = async () => {
        try {
          if (!connected()) throw new Error('Drive 미연결');
          const url = API + '/files/' + encodeURIComponent(fileId) + '?alt=media&supportsAllDrives=true';
          const resp = await driveFetch(url);
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          const blob = await resp.blob();
          const objUrl = URL.createObjectURL(blob);
          cacheSet(cache, fileId, objUrl, isThumb ? MAX_THUMB_CACHE : MAX_FULL_CACHE);
          resolve(objUrl);
        } catch (err) {
          reject(err);
        } finally {
          thumbInFlight.delete(key);
        }
      };
      if (isThumb) {
        thumbQueue.push(run);
        pumpThumbQueue();
      } else {
        void run();
      }
    });
    thumbInFlight.set(key, promise);
    return promise;
  }

  function attachLazyThumb(img, photo) {
    img.alt = photo.name;
    img.decoding = 'async';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    if (fullBlobCache.has(photo.id)) {
      img.src = fullBlobCache.get(photo.id);
      return;
    }
    if (thumbBlobCache.has(photo.id)) {
      img.src = thumbBlobCache.get(photo.id);
      return;
    }
    // Use Drive thumbnailLink first if present, gracefully falling back to authorized alt=media on error.
    let triedAuth = false;
    const loadAuthThumb = () => {
      if (triedAuth) return;
      triedAuth = true;
      fetchBlobUrl(photo.id, true).then(u => {
        if (img.isConnected) img.src = u;
      }).catch(() => {
        img.classList.add('gp-thumb-error');
      });
    };
    img.onerror = loadAuthThumb;

    const trigger = () => {
      if (photo.thumbnailLink) img.src = photo.thumbnailLink;
      else loadAuthThumb();
    };

    if (typeof IntersectionObserver === 'function') {
      if (!thumbObserver) {
        thumbObserver = new IntersectionObserver(entries => {
          for (const e of entries) {
            if (!e.isIntersecting) continue;
            const el = e.target;
            thumbObserver.unobserve(el);
            if (typeof el._gpLoad === 'function') {
              const fn = el._gpLoad;
              el._gpLoad = null;
              fn();
            }
          }
        }, { rootMargin: '180px' });
      }
      img._gpLoad = trigger;
      thumbObserver.observe(img);
    } else {
      trigger();
    }
  }

  // ---------------- Filtering, grouping & Leaflet map layer ----------------

  function getCriteria() {
    if (!ui) return { hideNoGps: false };
    const map = root.HighwayApp?.map;
    return {
      query: ui.search.value,
      dateFrom: ui.dateFrom.value,
      dateTo: ui.dateTo.value,
      category: ui.catFilter.value,
      region: ui.regionFilter.value,
      linkFilter: ui.linkFilter.value,
      bounds: ui.viewportOnly.checked && map ? map.getBounds() : null,
      near: coordFilter
    };
  }

  function getFilteredPhotos() {
    return filterPhotos(derivedPhotos, getCriteria());
  }

  function ensureMapLayer() {
    const map = root.HighwayApp?.map;
    const L = root.L;
    if (!map || !L) return null;
    if (mapRef !== map) {
      if (photoLayer) photoLayer.remove();
      photoLayer = L.layerGroup().addTo(map);
      mapRef = map;
      map.on('moveend zoomend', () => {
        if (ui && ui.viewportOnly.checked && !ui.panel.hidden) {
          renderFilteredList();
          renderLayer();
        }
      });
    }
    return photoLayer;
  }

  function getGroupOptions() {
    const val = ui ? ui.groupMode.value : String(DEFAULT_GROUP_METERS);
    return {
      maxDistanceMeters: Number(val),
      sameDateOnly: ui ? ui.sameDateOnly.checked : true
    };
  }

  function renderLayer() {
    const layer = ensureMapLayer();
    const L = root.L;
    if (!layer || !L) return;
    layer.clearLayers();
    const filtered = getFilteredPhotos();
    currentGroups = groupPhotos(filtered, getGroupOptions());
    if (!layerVisible) return;

    for (const g of currentGroups) {
      const n = g.photos.length;
      const cat = CATEGORIES[g.dominantCategory] || CATEGORIES.unclassified;
      const bg = g.hasDuplicate ? '#b91c1c' : cat.color;
      const label = n > 1 ? String(n) : (g.dominantCategory === 'unclassified' ? '📷' : cat.short);
      const size = n > 1 ? (n >= 10 ? 34 : 30) : 26;
      const icon = L.divIcon({
        className: 'gp-map-marker',
        html: '<span style="display:grid;place-items:center;width:' + size + 'px;height:' + size + 'px;border-radius:9999px;border:2px solid #fff;background:' + bg + ';color:#fff;font-size:' + (n > 1 ? 12 : 11) + 'px;font-weight:700;box-shadow:0 2px 6px rgba(0,0,0,.55)">' + label + '</span>',
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2]
      });
      const title = [
        g.date || '촬영일 미확인',
        n + '장',
        cat.label,
        g.facility ? g.facility.name + ' (' + g.facility.meters + 'm)' : ''
      ].filter(Boolean).join(' · ');
      const marker = L.marker([g.lat, g.lng], { icon, zIndexOffset: 500, title, keyboard: true });
      marker.on('click', () => {
        activeGroup = g;
        openPanel();
        renderGroupDetail(g);
      });
      marker.addTo(layer);
    }
  }

  function fitFilteredBounds() {
    const map = root.HighwayApp?.map;
    const L = root.L;
    if (!map || !L) return;
    const pts = getFilteredPhotos().filter(isValidPos).map(p => [p.lat, p.lng]);
    if (!pts.length) return;
    if (pts.length === 1) map.setView(pts[0], Math.max(map.getZoom(), 16));
    else map.fitBounds(L.latLngBounds(pts).pad(0.15), { maxZoom: 17 });
  }

  // ---------------- UI construction (PC + Mobile responsive) ----------------

  function el(tag, attrs, parent) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'text') node.textContent = v;
        else if (k === 'className') node.className = v;
        else if (k === 'style') node.style.cssText = v;
        else if (k === 'onclick') node.onclick = v;
        else if (v != null && v !== false) node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    if (parent) parent.appendChild(node);
    return node;
  }

  function injectStyles() {
    if (document.getElementById('gp-styles')) return;
    const style = el('style', { id: 'gp-styles' }, document.head);
    style.textContent = `
      #gp-panel[hidden], #gp-lightbox[hidden] { display: none !important; }
      #gp-panel {
        position: fixed; right: 12px; top: 64px; bottom: 12px;
        width: min(470px, calc(100vw - 24px)); z-index: 100120;
        background: #0f172a; color: #f1f5f9; border: 1px solid #334155;
        border-radius: 12px; box-shadow: 0 12px 42px rgba(0,0,0,.65);
        display: flex; flex-direction: column; font: 12.5px/1.45 system-ui, -apple-system, sans-serif;
        overflow: hidden;
      }
      @media (max-width: 767px) {
        #gp-panel { left: 6px; right: 6px; top: 8px; bottom: 58px; width: auto; }
      }
      .gp-head {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 10px 12px; border-bottom: 1px solid #1e293b; background: #0b1220;
      }
      .gp-head h2 { margin: 0; font-size: 14px; font-weight: 800; color: #e2e8f0; }
      .gp-body { flex: 1; overflow: auto; padding: 10px 12px; display: grid; gap: 10px; align-content: start; }
      .gp-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
      .gp-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
      .gp-input, .gp-select, .gp-textarea {
        width: 100%; min-height: 36px; padding: 6px 8px; border-radius: 6px;
        border: 1px solid #334155; background: #020617; color: #f1f5f9; font-size: 12px;
      }
      .gp-btn {
        min-height: 36px; padding: 6px 10px; border-radius: 6px;
        border: 1px solid #475569; background: #1e293b; color: #f8fafc;
        font-size: 12px; cursor: pointer; white-space: nowrap;
      }
      .gp-btn:hover { background: #334155; }
      .gp-btn.primary { background: #0369a1; border-color: #0284c7; font-weight: 600; }
      .gp-btn.danger { background: #7f1d1d; border-color: #991b1b; }
      .gp-btn:disabled { opacity: .45; cursor: not-allowed; }
      .gp-card {
        border: 1px solid #1e293b; border-radius: 8px; background: #111c2e;
        padding: 9px; display: grid; gap: 6px;
      }
      .gp-badge {
        display: inline-block; padding: 2px 6px; border-radius: 9999px;
        font-size: 10.5px; font-weight: 700; color: #fff;
      }
      .gp-meta { font-size: 11px; color: #94a3b8; overflow-wrap: anywhere; }
      .gp-thumb-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)); gap: 6px; }
      .gp-thumb-box {
        border: 1px solid #334155; border-radius: 6px; overflow: hidden;
        background: #020617; cursor: pointer; display: flex; flex-direction: column;
      }
      .gp-thumb-box img { width: 100%; height: 92px; object-fit: cover; display: block; background: #0f172a; }
      .gp-thumb-box img.gp-thumb-error { opacity: .35; }
      .gp-thumb-cap { padding: 4px 5px; font-size: 10px; color: #cbd5e1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .gp-group-row {
        display: grid; grid-template-columns: 1fr auto; gap: 6px; align-items: center;
        padding: 7px 8px; border: 1px solid #1e293b; border-radius: 7px; background: #0b1220; cursor: pointer;
      }
      .gp-group-row:hover { border-color: #38bdf8; }
      #gp-lightbox {
        position: fixed; inset: 0; z-index: 100250; background: rgba(2,6,23,.95);
        display: flex; flex-direction: column; color: #f8fafc;
      }
      .gp-lb-top {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 10px 14px; border-bottom: 1px solid #1e293b; font-size: 12px;
      }
      .gp-lb-stage {
        flex: 1; overflow: auto; display: grid; place-items: center; padding: 10px;
        touch-action: pan-x pan-y pinch-zoom; -webkit-overflow-scrolling: touch;
      }
      .gp-lb-stage img {
        max-width: 100%; max-height: 100%; object-fit: contain; cursor: zoom-in; transition: transform .15s ease;
      }
      .gp-lb-stage img.zoomed { max-width: none; max-height: none; width: 180%; cursor: zoom-out; }
      .gp-lb-bot {
        display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
        padding: 10px 14px; border-top: 1px solid #1e293b; font-size: 12px;
      }
    `;
  }

  function refreshRegionOptions() {
    if (!ui) return;
    const prev = ui.regionFilter.value;
    const regions = new Set();
    let hasEmpty = false;
    for (const p of derivedPhotos) {
      if (p.region) regions.add(p.region);
      else hasEmpty = true;
    }
    ui.regionFilter.replaceChildren();
    el('option', { value: '', text: '전체 지역/지사' }, ui.regionFilter);
    for (const r of [...regions].sort()) {
      el('option', { value: r, text: r }, ui.regionFilter);
    }
    if (hasEmpty) el('option', { value: '__none__', text: '지역/시설 미연결' }, ui.regionFilter);
    if ([...ui.regionFilter.options].some(o => o.value === prev)) ui.regionFilter.value = prev;
  }

  function updatePanelHeader() {
    if (!ui) return;
    const total = derivedPhotos.length;
    const noGps = derivedPhotos.filter(p => !isValidPos(p)).length;
    const dup = derivedPhotos.filter(p => p.isDuplicate).length;
    const filtered = getFilteredPhotos();
    ui.stats.textContent = '표시 ' + filtered.length + '장 (' + currentGroups.length + '그룹) / 전체 ' + total + '장' +
      (noGps ? ' · GPS없음 ' + noGps + '장' : '') +
      (dup ? ' · 중복의심 ' + dup + '장' : '');
    ui.btnSync.disabled = syncing || !connected();
    ui.btnDisconnect.disabled = !connected();
    ui.btnFit.disabled = filtered.filter(isValidPos).length === 0;
  }

  function openLightbox(photos, index) {
    if (!photos.length) return;
    if (!ui) installPanel();
    lightboxState = {
      photos,
      index: Math.max(0, Math.min(index, photos.length - 1)),
      zoomed: false,
      reqToken: 0
    };
    ui.lightbox.hidden = false;
    renderLightbox();
  }

  function closeLightbox() {
    if (!ui) return;
    ui.lightbox.hidden = true;
    ui.lbImg.removeAttribute('src');
    ui.lbImg.classList.remove('zoomed');
    lightboxState = null;
  }

  function renderLightbox() {
    if (!lightboxState || !ui) return;
    const p = lightboxState.photos[lightboxState.index];
    const myToken = ++lightboxState.reqToken;
    ui.lbTitle.textContent = (lightboxState.index + 1) + '/' + lightboxState.photos.length + ' · ' + p.name;
    ui.lbImg.classList.toggle('zoomed', lightboxState.zoomed);
    ui.lbMeta.textContent = [
      p.date ? ('촬영: ' + p.date + (p.time ? ' ' + p.time : '') + ' [' + p.dateSource + ']') : '촬영일 미확인',
      isValidPos(p) ? (p.lat.toFixed(6) + ', ' + p.lng.toFixed(6) + ' [' + p.gpsSource + ']') : 'GPS 없음',
      CATEGORIES[p.category]?.label,
      p.facility ? (p.facility.name + (p.facility.meters != null ? ' (' + p.facility.meters + 'm)' : '')) : '연결 시설 없음',
      formatBytes(p.size)
    ].filter(Boolean).join(' · ');
    ui.lbPrev.disabled = lightboxState.index <= 0;
    ui.lbNext.disabled = lightboxState.index >= lightboxState.photos.length - 1;
    ui.lbStatus.textContent = '원본 불러오는 중...';

    fetchBlobUrl(p.id, false).then(url => {
      if (!lightboxState || lightboxState.reqToken !== myToken) return;
      ui.lbImg.src = url;
      ui.lbStatus.textContent = (p.width && p.height ? p.width + '×' + p.height + ' · ' : '') + '클릭하여 확대/축소';
    }).catch(err => {
      if (!lightboxState || lightboxState.reqToken !== myToken) return;
      ui.lbStatus.textContent = '원본 조회 실패: ' + (err?.message || '오류');
    });
  }

  function renderGroupDetail(group) {
    if (!ui) return;
    ui.detail.replaceChildren();
    if (!group) return;
    const card = el('div', { className: 'gp-card' }, ui.detail);
    const top = el('div', { className: 'gp-row', style: 'justify-content:space-between' }, card);
    const cat = CATEGORIES[group.dominantCategory] || CATEGORIES.unclassified;
    el('strong', { text: (group.date || '촬영일 미확인') + ' · ' + group.photos.length + '장 (' + cat.label + ')' }, top);
    const closeBtn = el('button', { type: 'button', className: 'gp-btn', text: '목록으로', onclick: () => { activeGroup = null; ui.detail.replaceChildren(); } }, top);
    closeBtn.style.minHeight = '30px';

    el('div', {
      className: 'gp-meta',
      text: '중심 좌표: ' + group.lat.toFixed(6) + ', ' + group.lng.toFixed(6) +
        (group.facility ? ' · 인근 시설: ' + group.facility.name + ' (' + group.facility.kind + (group.facility.meters != null ? ', ' + group.facility.meters + 'm' : '') + ')' : ' · 100m 내 시설 없음')
    }, card);

    const actions = el('div', { className: 'gp-row' }, card);
    el('button', {
      type: 'button', className: 'gp-btn', text: '지도 이동',
      onclick: () => root.HighwayApp?.map?.setView([group.lat, group.lng], Math.max(root.HighwayApp.map.getZoom(), 17))
    }, actions);

    // Batch category override for the entire group
    const batchSel = el('select', { className: 'gp-select', style: 'width:auto;min-width:120px', 'aria-label': '그룹 일괄 분류' }, actions);
    el('option', { value: '', text: '그룹 일괄 분류...' }, batchSel);
    for (const [k, v] of Object.entries(CATEGORIES)) el('option', { value: k, text: v.label }, batchSel);
    batchSel.onchange = () => {
      if (!batchSel.value) return;
      for (const p of group.photos) setOverride(p.id, { category: batchSel.value });
      batchSel.value = '';
      recompute();
    };

    // Thumbnail strip
    const grid = el('div', { className: 'gp-thumb-grid' }, card);
    group.photos.forEach((p, idx) => {
      const box = el('div', { className: 'gp-thumb-box', onclick: () => openLightbox(group.photos, idx) }, grid);
      const img = el('img', {}, box);
      attachLazyThumb(img, p);
      el('div', { className: 'gp-thumb-cap', text: (p.time || p.name) + (p.isDuplicate ? ' [중복의심]' : '') }, box);
    });

    // Per-photo controls (category, facility link, note, full view)
    for (const p of group.photos) {
      const row = el('div', { className: 'gp-card', style: 'background:#0b1220;padding:8px' }, card);
      const head = el('div', { className: 'gp-row', style: 'justify-content:space-between' }, row);
      el('strong', { text: p.name, style: 'font-size:12px;overflow-wrap:anywhere' }, head);
      el('span', {
        className: 'gp-badge',
        style: 'background:' + (CATEGORIES[p.category]?.color || '#64748b'),
        text: (CATEGORIES[p.category]?.label || '미분류') + (p.categorySource === 'auto' ? ' (자동)' : p.categorySource === 'manual' ? ' (수동)' : '')
      }, head);
      if (p.isDuplicate) el('span', { className: 'gp-badge', style: 'background:#b91c1c', text: '중복 의심' }, head);

      el('div', {
        className: 'gp-meta',
        text: (p.date ? '촬영: ' + p.date + (p.time ? ' ' + p.time : '') + ' [' + p.dateSource + ']' : '촬영일 미확인') +
          ' · ' + formatBytes(p.size) +
          (p.width && p.height ? ' · ' + p.width + '×' + p.height : '') +
          ' · GPS: ' + p.lat.toFixed(6) + ', ' + p.lng.toFixed(6) + ' [' + p.gpsSource + ']'
      }, row);

      const editGrid = el('div', { className: 'gp-grid2' }, row);
      const catSel = el('select', { className: 'gp-select', 'aria-label': '사진 분류' }, editGrid);
      for (const [k, v] of Object.entries(CATEGORIES)) el('option', { value: k, text: v.label }, catSel);
      catSel.value = p.category;
      catSel.onchange = () => { setOverride(p.id, { category: catSel.value }); recompute(); };

      const facSel = el('select', { className: 'gp-select', 'aria-label': '연결 시설물' }, editGrid);
      el('option', { value: '', text: '자동 연결(100m 내)' }, facSel);
      el('option', { value: '__none__', text: '연결 해제' }, facSel);
      const seenFac = new Set();
      for (const cand of p.facilityCandidates || []) {
        seenFac.add(cand.id);
        el('option', { value: cand.id, text: cand.name + ' (' + cand.kind + ', ' + cand.meters + 'm)' }, facSel);
      }
      if (p.facility && !seenFac.has(p.facility.id) && p.facilitySource === 'manual') {
        el('option', { value: p.facility.id, text: p.facility.name + ' (수동)' }, facSel);
      }
      facSel.value = p.facilitySource === 'manual_none' ? '__none__' : (p.facilitySource === 'manual' && p.facility ? p.facility.id : '');
      facSel.onchange = () => {
        const val = facSel.value;
        if (!val) setOverride(p.id, { facilityId: '', facilityName: '' });
        else if (val === '__none__') setOverride(p.id, { facilityId: '__none__', facilityName: '' });
        else {
          const hit = cachedFacilities.find(f => f.id === val);
          setOverride(p.id, { facilityId: val, facilityName: hit ? hit.name : val });
        }
        recompute();
      };

      const noteInput = el('input', { type: 'text', className: 'gp-input', placeholder: '현장 메모 (로컬 저장, 좌표 미저장)', value: p.note || '' }, row);
      noteInput.onchange = () => setOverride(p.id, { note: noteInput.value.trim() });

      const btns = el('div', { className: 'gp-row' }, row);
      el('button', { type: 'button', className: 'gp-btn primary', text: '원본 확대 보기', onclick: () => openLightbox(group.photos, group.photos.indexOf(p)) }, btns);
      if (p.facility) {
        el('button', {
          type: 'button', className: 'gp-btn', text: '시설 상세 (' + p.facility.name + ')',
          onclick: () => {
            const match = cachedFacilities.find(f => f.id === p.facility.id || f.name === p.facility.name);
            if (match?.raw && typeof root.showDetailDrawer === 'function') {
              root.showDetailDrawer('manhole', match.raw);
            }
          }
        }, btns);
      }
    }
    card.scrollIntoView({ block: 'nearest' });
  }

  function renderFilteredList() {
    if (!ui) return;
    ui.list.replaceChildren();
    const filtered = getFilteredPhotos();
    const noGpsPhotos = filtered.filter(p => !isValidPos(p));

    if (!filtered.length) {
      el('div', { className: 'gp-meta', text: derivedPhotos.length ? '필터 조건에 맞는 사진이 없습니다.' : 'Drive 연결 후 사진을 동기화하세요.' }, ui.list);
      return;
    }

    const showGroups = currentGroups.slice(0, listLimit);
    for (const g of showGroups) {
      const cat = CATEGORIES[g.dominantCategory] || CATEGORIES.unclassified;
      const row = el('div', {
        className: 'gp-group-row',
        onclick: () => {
          activeGroup = g;
          root.HighwayApp?.map?.setView([g.lat, g.lng], Math.max(root.HighwayApp.map.getZoom(), 16));
          renderGroupDetail(g);
        }
      }, ui.list);
      const left = el('div', {}, row);
      const title = (g.date || '촬영일 미확인') + ' · ' + g.photos.length + '장' + (g.facility ? ' · ' + g.facility.name : '');
      el('div', { text: title, style: 'font-weight:600;font-size:12px' }, left);
      el('div', {
        className: 'gp-meta',
        text: [g.region || '지역 미연결', g.lat.toFixed(5) + ', ' + g.lng.toFixed(5), g.hasDuplicate ? '중복 의심 포함' : ''].filter(Boolean).join(' · ')
      }, left);
      el('span', { className: 'gp-badge', style: 'background:' + cat.color, text: cat.label }, row);
    }

    if (currentGroups.length > listLimit) {
      el('button', {
        type: 'button', className: 'gp-btn', text: '더 보기 (' + (currentGroups.length - listLimit) + '개 그룹)',
        onclick: () => { listLimit += 80; renderFilteredList(); }
      }, ui.list);
    }

    if (noGpsPhotos.length) {
      const card = el('div', { className: 'gp-card', style: 'margin-top:6px' }, ui.list);
      el('strong', { text: 'GPS 없음 (' + noGpsPhotos.length + '장 — 지도 미표시)' }, card);
      const grid = el('div', { className: 'gp-thumb-grid' }, card);
      noGpsPhotos.slice(0, 24).forEach((p, idx) => {
        const box = el('div', { className: 'gp-thumb-box', onclick: () => openLightbox(noGpsPhotos, idx) }, grid);
        const img = el('img', {}, box);
        attachLazyThumb(img, p);
        el('div', { className: 'gp-thumb-cap', text: p.name }, box);
      });
    }
  }

  function installPanel() {
    if (ui) return;
    injectStyles();
    const panel = el('aside', { id: 'gp-panel', hidden: true, 'aria-label': 'Google Drive 현장사진 관리' }, document.body);
    const head = el('div', { className: 'gp-head' }, panel);
    el('h2', { text: '현장사진 (Google Drive)' }, head);
    const headActions = el('div', { className: 'gp-row' }, head);
    el('button', { type: 'button', className: 'gp-btn', text: '닫기', onclick: () => { panel.hidden = true; } }, headActions);

    const body = el('div', { className: 'gp-body' }, panel);
    const status = el('div', { className: 'gp-meta', role: 'status', text: connected() ? '연결됨' : 'Google Drive 미연결' }, body);

    // Folder & Sync box
    const connCard = el('div', { className: 'gp-card' }, body);
    const folderInput = el('input', {
      type: 'text', className: 'gp-input',
      placeholder: 'Google Drive 폴더 URL 또는 폴더 ID 입력',
      value: activeFolderId
    }, connCard);
    const connBtns = el('div', { className: 'gp-row' }, connCard);
    const btnConnect = el('button', {
      type: 'button', className: 'gp-btn primary', text: 'Google 연결',
      onclick: () => startAuth(folderInput.value)
    }, connBtns);
    const btnSync = el('button', {
      type: 'button', className: 'gp-btn primary', text: '동기화 / 새로고침',
      onclick: () => void syncFolder(folderInput.value)
    }, connBtns);
    const btnFit = el('button', { type: 'button', className: 'gp-btn', text: '지도 맞추기', onclick: fitFilteredBounds }, connBtns);
    const btnDisconnect = el('button', {
      type: 'button', className: 'gp-btn danger', text: '연결 해제',
      onclick: () => disconnect()
    }, connBtns);

    // Filter box
    const filterCard = el('div', { className: 'gp-card' }, body);
    const search = el('input', { type: 'search', className: 'gp-input', placeholder: '파일명·시설명·지역·메모 검색' }, filterCard);
    const dateGrid = el('div', { className: 'gp-grid2' }, filterCard);
    const dateFrom = el('input', { type: 'date', className: 'gp-input', 'aria-label': '시작 날짜' }, dateGrid);
    const dateTo = el('input', { type: 'date', className: 'gp-input', 'aria-label': '종료 날짜' }, dateGrid);

    const selGrid = el('div', { className: 'gp-grid2' }, filterCard);
    const catFilter = el('select', { className: 'gp-select', 'aria-label': '분류 필터' }, selGrid);
    el('option', { value: '', text: '전체 분류' }, catFilter);
    for (const [k, v] of Object.entries(CATEGORIES)) el('option', { value: k, text: v.label }, catFilter);

    const regionFilter = el('select', { className: 'gp-select', 'aria-label': '지역/지사 필터' }, selGrid);
    el('option', { value: '', text: '전체 지역/지사' }, regionFilter);

    const selGrid2 = el('div', { className: 'gp-grid2' }, filterCard);
    const linkFilter = el('select', { className: 'gp-select', 'aria-label': '상태 필터' }, selGrid2);
    [
      ['', '전체 상태'],
      ['linked', '시설 연결됨'],
      ['unlinked', '시설 미연결'],
      ['duplicate', '중복 의심'],
      ['no_gps', 'GPS 없음'],
      ['no_date', '촬영일 미확인']
    ].forEach(([v, t]) => el('option', { value: v, text: t }, linkFilter));

    const groupMode = el('select', { className: 'gp-select', 'aria-label': '그룹화 반경' }, selGrid2);
    [
      ['35', '그룹화: 35m'],
      ['15', '그룹화: 15m'],
      ['50', '그룹화: 50m'],
      ['100', '그룹화: 100m'],
      ['0', '그룹화 끄기']
    ].forEach(([v, t]) => el('option', { value: v, text: t }, groupMode));

    const optRow = el('div', { className: 'gp-row' }, filterCard);
    const sameLabel = el('label', { className: 'gp-meta', style: 'display:flex;align-items:center;gap:4px' }, optRow);
    const sameDateOnly = el('input', { type: 'checkbox', checked: true }, sameLabel);
    sameLabel.appendChild(document.createTextNode('같은 촬영일만 묶기'));

    const vpLabel = el('label', { className: 'gp-meta', style: 'display:flex;align-items:center;gap:4px' }, optRow);
    const viewportOnly = el('input', { type: 'checkbox' }, vpLabel);
    vpLabel.appendChild(document.createTextNode('현재 지도 범위만'));

    const coordRow = el('div', { className: 'gp-row' }, filterCard);
    const coordInput = el('input', { type: 'text', className: 'gp-input', style: 'flex:1', placeholder: '좌표 검색 (예: 37.47, 127.12)' }, coordRow);
    const radiusInput = el('input', { type: 'number', className: 'gp-input', style: 'width:76px', value: '150', min: '10', max: '50000', 'aria-label': '검색 반경(m)' }, coordRow);
    el('button', {
      type: 'button', className: 'gp-btn', text: '적용',
      onclick: () => {
        const parts = coordInput.value.split(/[,\s]+/).map(Number).filter(Number.isFinite);
        if (parts.length >= 2 && isValidPos({ lat: parts[0], lng: parts[1] })) {
          coordFilter = { lat: parts[0], lng: parts[1], radius: Math.max(10, Number(radiusInput.value) || 150) };
          root.HighwayApp?.map?.setView([coordFilter.lat, coordFilter.lng], 16);
        } else coordFilter = null;
        applyFilters();
      }
    }, coordRow);
    el('button', {
      type: 'button', className: 'gp-btn', text: '초기화',
      onclick: () => {
        search.value = ''; dateFrom.value = ''; dateTo.value = '';
        catFilter.value = ''; regionFilter.value = ''; linkFilter.value = '';
        coordInput.value = ''; coordFilter = null; viewportOnly.checked = false;
        applyFilters();
      }
    }, coordRow);

    const stats = el('div', { className: 'gp-meta', style: 'color:#7dd3fc;font-weight:600', text: '사진 0장' }, body);
    const detail = el('div', {}, body);
    const list = el('div', { style: 'display:grid;gap:5px' }, body);

    // Fullscreen lightbox
    const lightbox = el('div', { id: 'gp-lightbox', hidden: true, role: 'dialog', 'aria-modal': 'true', 'aria-label': '원본 사진 확대 보기' }, document.body);
    const lbTop = el('div', { className: 'gp-lb-top' }, lightbox);
    const lbTitle = el('strong', { text: '' }, lbTop);
    const lbTopBtns = el('div', { className: 'gp-row' }, lbTop);
    const lbStatus = el('span', { className: 'gp-meta', text: '' }, lbTopBtns);
    el('button', { type: 'button', className: 'gp-btn', text: '닫기 (Esc)', onclick: closeLightbox }, lbTopBtns);

    const lbStage = el('div', { className: 'gp-lb-stage' }, lightbox);
    const lbImg = el('img', { alt: '현장사진 원본' }, lbStage);
    lbImg.onclick = () => {
      if (!lightboxState) return;
      lightboxState.zoomed = !lightboxState.zoomed;
      lbImg.classList.toggle('zoomed', lightboxState.zoomed);
    };

    const lbBot = el('div', { className: 'gp-lb-bot' }, lightbox);
    const lbMeta = el('div', { className: 'gp-meta', style: 'flex:1' }, lbBot);
    const lbNav = el('div', { className: 'gp-row' }, lbBot);
    const lbPrev = el('button', {
      type: 'button', className: 'gp-btn', text: '◀ 이전',
      onclick: () => { if (lightboxState && lightboxState.index > 0) { lightboxState.index--; lightboxState.zoomed = false; renderLightbox(); } }
    }, lbNav);
    const lbNext = el('button', {
      type: 'button', className: 'gp-btn', text: '다음 ▶',
      onclick: () => { if (lightboxState && lightboxState.index < lightboxState.photos.length - 1) { lightboxState.index++; lightboxState.zoomed = false; renderLightbox(); } }
    }, lbNav);

    root.addEventListener('keydown', e => {
      if (!lightboxState || lightbox.hidden) return;
      if (e.key === 'Escape') closeLightbox();
      else if (e.key === 'ArrowLeft' && lightboxState.index > 0) { lightboxState.index--; lightboxState.zoomed = false; renderLightbox(); }
      else if (e.key === 'ArrowRight' && lightboxState.index < lightboxState.photos.length - 1) { lightboxState.index++; lightboxState.zoomed = false; renderLightbox(); }
    });

    ui = {
      panel, status, folderInput, btnConnect, btnSync, btnFit, btnDisconnect,
      search, dateFrom, dateTo, catFilter, regionFilter, linkFilter, groupMode, sameDateOnly, viewportOnly,
      coordInput, radiusInput, stats, detail, list,
      lightbox, lbTitle, lbStatus, lbImg, lbMeta, lbPrev, lbNext
    };

    const applyFilters = () => {
      listLimit = 80;
      renderLayer();
      updatePanelHeader();
      renderFilteredList();
    };
    search.oninput = applyFilters;
    dateFrom.onchange = dateTo.onchange = catFilter.onchange = regionFilter.onchange = linkFilter.onchange = groupMode.onchange = sameDateOnly.onchange = viewportOnly.onchange = applyFilters;
    refreshRegionOptions();
    applyFilters();
  }

  function openPanel(nearFacility) {
    installPanel();
    ui.panel.hidden = false;
    if (nearFacility && isValidPos(nearFacility)) {
      coordFilter = { lat: Number(nearFacility.lat), lng: Number(nearFacility.lng), radius: DEFAULT_FACILITY_METERS };
      ui.coordInput.value = nearFacility.lat.toFixed(6) + ', ' + nearFacility.lng.toFixed(6);
      ui.radiusInput.value = String(DEFAULT_FACILITY_METERS);
      renderLayer();
    }
    updatePanelHeader();
    renderFilteredList();
  }

  function hookFacilityDrawer() {
    if (facilityDrawerHooked || typeof root.showDetailDrawer !== 'function') return;
    facilityDrawerHooked = true;
    const orig = root.showDetailDrawer;
    root.showDetailDrawer = function (type, item) {
      const result = orig.apply(this, arguments);
      try {
        if (!item || !isValidPos(item) || !derivedPhotos.length) return result;
        const body = document.getElementById('drawer-body');
        if (!body) return result;
        const near = derivedPhotos.filter(p => isValidPos(p) && distanceMeters(item, p) <= DEFAULT_FACILITY_METERS);
        if (!near.length) return result;
        const btn = el('button', {
          type: 'button',
          className: 'gp-btn primary',
          style: 'width:100%;margin-top:8px',
          text: '인근 현장사진 ' + near.length + '장 보기 (100m)',
          onclick: () => openPanel(item)
        });
        body.appendChild(btn);
      } catch {}
      return result;
    };
  }

  function installControlCard() {
    const host = document.getElementById('tab-layers');
    if (!host || document.getElementById('gis-drive-panel')) return;
    injectStyles();
    activeFolderId = loadFolderPref();

    const card = el('section', {
      id: 'gis-drive-panel',
      style: 'background:#0f172a;border:1px solid #334155;border-radius:10px;padding:12px;color:#e2e8f0;font-size:12px;display:grid;gap:8px'
    });
    el('strong', { text: '현장사진 (Google Drive)', style: 'font-size:13px;color:#f1f5f9' }, card);
    const indicator = el('div', {
      role: 'status', text: 'Google Drive 미연결 · 폴더 연결 후 사진 조회',
      style: 'line-height:1.45;overflow-wrap:anywhere;color:#94a3b8;font-size:11.5px'
    }, card);
    panelStatus = msg => {
      indicator.textContent = msg;
      if (ui) ui.status.textContent = msg;
    };

    const folderInput = el('input', {
      type: 'text', className: 'gp-input',
      placeholder: 'Drive 폴더 URL 또는 ID (비공개, 로컬만 기억)',
      value: activeFolderId,
      'aria-label': 'Google Drive 사진 폴더 ID'
    }, card);
    folderInput.oninput = () => {
      activeFolderId = extractFolderId(folderInput.value);
    };

    const actions = el('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, card);
    const btnConn = el('button', {
      type: 'button', className: 'gp-btn primary', text: 'Drive 연결',
      onclick: () => startAuth(folderInput.value)
    }, actions);
    const btnSync = el('button', {
      type: 'button', className: 'gp-btn', text: '새로고침',
      onclick: () => void syncFolder(folderInput.value)
    }, actions);
    const btnOpen = el('button', {
      type: 'button', className: 'gp-btn', text: '사진 관리 · 필터',
      onclick: () => {
        activeFolderId = extractFolderId(folderInput.value || activeFolderId);
        openPanel();
        if (ui) ui.folderInput.value = activeFolderId;
      }
    }, actions);
    const btnOff = el('button', {
      type: 'button', className: 'gp-btn', text: '해제',
      onclick: () => disconnect()
    }, actions);

    const row = el('label', { style: 'display:flex;align-items:center;gap:7px;cursor:pointer;color:#e2e8f0' }, card);
    layerCheckbox = el('input', { type: 'checkbox', 'aria-label': '현장사진 레이어 표시' }, row);
    row.appendChild(document.createTextNode('현장사진 레이어 표시'));
    layerCheckbox.onchange = () => {
      layerVisible = layerCheckbox.checked;
      renderLayer();
    };

    // Compact legend
    const legend = el('div', { style: 'display:flex;flex-wrap:wrap;gap:5px' }, card);
    for (const v of Object.values(CATEGORIES)) {
      el('span', { className: 'gp-badge', style: 'background:' + v.color + ';font-size:10px', text: v.label }, legend);
    }

    refreshControlUI = () => {
      btnConn.textContent = connected() ? '계정 변경' : 'Drive 연결';
      btnConn.disabled = syncing;
      btnSync.disabled = syncing || !connected();
      btnOff.disabled = !connected();
      if (folderInput.value !== activeFolderId && activeFolderId && !folderInput.matches(':focus')) {
        folderInput.value = activeFolderId;
      }
      if (ui && ui.folderInput.value !== activeFolderId && activeFolderId && !ui.folderInput.matches(':focus')) {
        ui.folderInput.value = activeFolderId;
      }
    };

    host.prepend(card);
    refreshControlUI();
    hookFacilityDrawer();

    // Auto-recompute when new data packs finish loading into HighwayApp.
    root.addEventListener('highway:datachange', () => {
      if (photoMap.size > 0) recompute();
    });
    root.addEventListener('pagehide', () => {
      revokeAllCaches();
      token = '';
      expiresAt = 0;
    });
  }

  root.HighwayDrivePhotos = Object.freeze({
    ...publicApi,
    connected,
    disconnect,
    sync: folderId => syncFolder(folderId),
    openPanel,
    getPhotos: () => [...derivedPhotos]
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', installControlCard, { once: true });
  } else {
    installControlCard();
  }
})(globalThis);
