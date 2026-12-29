// HIGHWAY-GIS FIELD PHOTOS & COORDINATE RECORDS MODULE (v3.9.1)
// Independent coordinate-based layer backed by Google Drive API v3:
// - READ_SCOPE  (drive.readonly): lists & reads existing field photos (originals never modified/deleted).
// - WRITE_SCOPE (drive.file):     creates new photo files and app-managed gis-field-records.json; never modifies existing photos.
// - Never stores OAuth tokens, refresh tokens, client secrets, photo binaries, or real coordinates in repo code.
// - Never substitutes filename or Drive created/modified time for actual capture timestamp.
// - Zero facility linking: completely independent from manholes/handholes/other GIS layers.
(function (root) {
  'use strict';

  const VERSION = 'v3.9.2-drive-inbox';
  const CLIENT_ID = '580980978883-famlfm07johm3pui3tfe3u88ohfjpe0p.apps.googleusercontent.com';
  const TARGET_FOLDER_NAME = 'GIS_현장기록';
  const RECORDS_FILENAME = 'gis-field-records.json';
  const SCHEMA_VERSION = 1;
  const READ_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
  const WRITE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const FULL_SCOPE = READ_SCOPE + ' ' + WRITE_SCOPE;

  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
  const LIST_FIELDS = 'nextPageToken,files(id,name,size,mimeType,createdTime,modifiedTime,imageMediaMetadata(time,location,width,height,rotation),thumbnailLink)';

  const AUTH_HINT_KEY = 'highway_gis_drive_auth_hint_v2';
  const CACHE_KEY = 'highway_gis_field_records_cache_v3'; // Temporary recovery/cache buffer only (cleared on disconnect).
  const LEGACY_V2_KEY = 'highway_gis_drive_photo_overrides_v2';
  const LEGACY_V1_KEY = 'highway_gis_drive_photo_overrides_v1';

  const MAX_FULL_CACHE = 20;
  const MAX_THUMB_CACHE = 160;
  const EXIF_CONCURRENCY = 3;
  const THUMB_CONCURRENCY = 3;
  const GROUP_RADIUS_METERS = 35;

  // Ordered 11 field record categories with high-contrast colors for map visibility.
  const CATEGORY_LIST = Object.freeze([
    Object.freeze({ key: '미분류', color: '#64748b' }),
    Object.freeze({ key: '선로', color: '#2563eb' }),
    Object.freeze({ key: '맨홀', color: '#7c3aed' }),
    Object.freeze({ key: '함체', color: '#a21caf' }),
    Object.freeze({ key: '시설물', color: '#0d9488' }),
    Object.freeze({ key: '선탐', color: '#ec4899' }),
    Object.freeze({ key: '접속', color: '#dc2626' }),
    Object.freeze({ key: '진입로', color: '#16a34a' }),
    Object.freeze({ key: '갓길', color: '#f59e0b' }),
    Object.freeze({ key: '비주대', color: '#0ea5e9' }),
    Object.freeze({ key: '기타', color: '#c2410c' })
  ]);

  const CATEGORY_MAP = Object.freeze(
    CATEGORY_LIST.reduce((acc, item) => { acc[item.key] = item; return acc; }, {})
  );

  const LEGACY_CATEGORY_MAP = Object.freeze({
    unclassified: '미분류',
    entry: '진입로',
    parking: '비주대',
    shoulder: '갓길',
    emergency_bay: '비주대',
    facility: '시설물',
    other: '기타'
  });

  // ---------------- Pure helpers & domain logic ----------------

  function normalizeCategory(raw) {
    const s = String(raw || '').trim();
    if (!s) return '미분류';
    if (CATEGORY_MAP[s]) return s;
    if (LEGACY_CATEGORY_MAP[s]) return LEGACY_CATEGORY_MAP[s];
    return '미분류';
  }

  function categoryColor(cat) {
    return (CATEGORY_MAP[normalizeCategory(cat)] || CATEGORY_MAP['미분류']).color;
  }

  function extractFolderId(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const m = s.match(/\/folders\/([A-Za-z0-9_-]+)/);
    if (m) return m[1];
    const q = s.match(/[?&]id=([A-Za-z0-9_-]+)/);
    if (q) return q[1];
    return /^[A-Za-z0-9_-]{10,}$/.test(s) ? s : '';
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

  function parseCoordInput(latRaw, lngRaw) {
    const ls = String(latRaw == null ? '' : latRaw).trim();
    const gs = String(lngRaw == null ? '' : lngRaw).trim();
    if (!ls || !gs) return { ok: false, error: '위도와 경도를 모두 입력하세요.' };
    if (!/^-?\d+(?:\.\d+)?$/.test(ls) || !/^-?\d+(?:\.\d+)?$/.test(gs)) {
      return { ok: false, error: '좌표는 숫자 형식으로 입력하세요 (예: 37.474703).' };
    }
    const lat = Number(ls);
    const lng = Number(gs);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      return { ok: false, error: '위도는 -90 ~ 90 범위여야 합니다.' };
    }
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
      return { ok: false, error: '경도는 -180 ~ 180 범위여야 합니다.' };
    }
    if (lat === 0 && lng === 0) {
      return { ok: false, error: '(0, 0) 좌표는 사용할 수 없습니다.' };
    }
    return { ok: true, lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)) };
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

  // Strict capture timestamp parser ("YYYY:MM:DD HH:MM:SS"). Never infers from filename or Drive times.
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

  function isoToLocalDate(iso) {
    if (!iso) return null;
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return null;
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  function isoToLocalDisplay(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return String(iso);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return y + '-' + m + '-' + day + ' ' + hh + ':' + mm + ':' + ss;
  }

  function makeUuid() {
    try {
      if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    } catch {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
      const r = Math.random() * 16 | 0;
      return (ch === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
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
        // Android media privacy redaction retains GPS entries but zeroes both rational numbers
        // and direction references. Distinguish this from a photo never containing GPS.
        const zeroRationals = entry => entry && entry.type === 5 && entry.num === 3 &&
          [0,1,2].every(i => u32(entry.valOff+i*8)===0 && u32(entry.valOff+i*8+4)===0);
        if(!out.gps && !latRef && !lngRef && zeroRationals(gpsIfd.get(2)) && zeroRationals(gpsIfd.get(4)))
          out.gpsRedacted=true;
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


  // JPEG compression preserves the original EXIF TIFF data (including exact GPS rationals,
  // capture timestamps, offsets, altitude and camera tags). Only display geometry is changed.
  function jpegExifSegment(buffer) {
    const b = new Uint8Array(buffer);
    if (b.length < 4 || b[0] !== 255 || b[1] !== 216) return null;
    let p = 2, found = null, unsafe = false, xmp = [];
    while (p + 4 <= b.length && b[p] === 255) {
      while (p < b.length && b[p] === 255) p++;
      const marker = b[p++];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const len = b[p] * 256 + b[p + 1];
      if (len < 2 || p + len > b.length) throw new Error('JPEG 메타데이터 손상');
      if (marker === 0xe1) {
        const exif = b[p+2] === 69 && b[p+3] === 120 && b[p+4] === 105 && b[p+5] === 102 && b[p+6] === 0 && b[p+7] === 0;
        if (exif && !found) found = b.slice(p-2, p+len);
        else if (exif) {
          const duplicate=b.subarray(p-2,p+len);
          if(duplicate.length!==found.length || duplicate.some((v,i)=>v!==found[i])) unsafe=true;
        } else {
          const extra = new TextDecoder().decode(b.subarray(p+2,p+len));
          if (extra.includes('ns.adobe.com/xap/1.0/') || extra.includes('ns.adobe.com/xmp/extension/')) xmp.push(extra);
        }
      }
      // MPF/HDR/motion-photo auxiliary data is intentionally not carried into the resized
      // still image. This is independent of the primary EXIF GPS and capture metadata.
      p += len;
    }
    return { segment: found, unsafe, xmp };
  }

  const XMP_CAPTURE_TAGS=['GPSLatitude','GPSLongitude','GPSAltitude','GPSAltitudeRef','GPSDateStamp','GPSTimeStamp','GPSMapDatum','GPSImgDirection','GPSImgDirectionRef','DateTimeOriginal','DateTimeDigitized','OffsetTimeOriginal','CreateDate'];
  function xmpCaptureFields(packets) {
    const fields={};
    for(const packet of packets||[]) {
      for(const key of XMP_CAPTURE_TAGS) {
        const match=packet.match(new RegExp('(?:exif|exifEX|xmp):'+key+'\\s*=\\s*["\\x27]([^"\\x27]*)["\\x27]','i')) ||
          packet.match(new RegExp('<(?:exif|exifEX|xmp):'+key+'(?:\\s[^>]*)?>([^<]*)<\\/(?:exif|exifEX|xmp):'+key+'>','i'));
        if(match && !fields[key]) fields[key]=match[1].trim();
      }
    }
    return fields;
  }

  function xmpCaptureSegment(fields) {
    const pairs=Object.entries(fields);
    if(!pairs.length)return null;
    const esc=x=>String(x).replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/gi,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    const payload='http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:exifEX="http://cipa.jp/exif/1.0/" '+pairs.map(([k,v])=>(k==='CreateDate'?'xmp:':k==='OffsetTimeOriginal'?'exifEX:':'exif:')+k+'="'+esc(v)+'"').join(' ')+'/></rdf:RDF></x:xmpmeta>';
    const bytes=new TextEncoder().encode(payload),len=bytes.length+2;
    if(len>65535)throw new Error('XMP 크기 오류');
    const segment=new Uint8Array(bytes.length+4);segment.set([255,225,len>>8,len&255]);segment.set(bytes,4);
    return segment;
  }

  function xmpCoordinate(value) {
    const s=String(value||'').trim(),m=s.match(/^([+-]?\d+(?:\.\d+)?)(?:[,\s]+(\d+(?:\.\d+)?))?(?:[,\s]+(\d+(?:\.\d+)?))?\s*([NSEW])?$/i);
    if(!m)return NaN;
    const v=Math.abs(Number(m[1]))+Number(m[2]||0)/60+Number(m[3]||0)/3600;
    return (/[SW]/i.test(m[4]||'') || Number(m[1])<0 ? -1:1)*v;
  }

  function captureMetadata(buffer) {
    const exif=parseExif(buffer);
    try {
      const jpeg=jpegExifSegment(buffer), fields=xmpCaptureFields(jpeg?.xmp);
      if(!exif.gps && fields.GPSLatitude && fields.GPSLongitude) {
        const lat=xmpCoordinate(fields.GPSLatitude),lng=xmpCoordinate(fields.GPSLongitude);
        if(isValidPos({lat,lng})){
          exif.gps={lat:Number(lat.toFixed(7)),lng:Number(lng.toFixed(7))};
          const raw=String(fields.GPSAltitude||'').split('/'), alt=Number(raw[0])/(Number(raw[1])||1);
          if(fields.GPSAltitude&&Number.isFinite(alt))exif.gps.alt=Number(((fields.GPSAltitudeRef==='1'?-1:1)*alt).toFixed(2));
        }
      }
      if(!exif.dateTimeOriginal && (fields.DateTimeOriginal||fields.CreateDate)){
        const raw=fields.DateTimeOriginal||fields.CreateDate;
        const m=raw.match(/^(\d{4})[-:](\d{2})[-:](\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?/);
        if(m){exif.dateTimeOriginal=m[1]+':'+m[2]+':'+m[3]+' '+m[4];exif.offsetTimeOriginal=fields.OffsetTimeOriginal||m[5]||null;}
      }
      return {exif,fields,jpeg};
    }catch{return {exif,fields:{},jpeg:null};}
  }

  function updateExifGeometry(segment, width, height) {
    const out = segment.slice(), v = new DataView(out.buffer);
    const t = 10;
    const endian = v.getUint16(t), le = endian === 0x4949;
    if ((!le && endian !== 0x4d4d) || v.getUint16(t+2, le) !== 42) throw new Error('EXIF 형식 오류');
    const bounds = (off, n) => {
      if (!Number.isInteger(off) || off < t || off+n > out.length) throw new Error('EXIF 범위 오류');
    };
    const u16 = off => { bounds(off,2); return v.getUint16(off,le); };
    const u32 = off => { bounds(off,4); return v.getUint32(off,le); };
    const walk = (rel, isExif) => {
      if (!rel) throw new Error('EXIF 주소 오류');
      const start=t+rel, count=u16(start);
      if (count>1024) throw new Error('EXIF 항목 오류');
      bounds(start+2, count*12+4);
      let exifPtr=0;
      for(let i=0;i<count;i++) {
        const o=start+2+i*12, tag=u16(o), type=u16(o+2), n=u32(o+4);
        if (!isExif && tag===0x8769 && type===4 && n===1) exifPtr=u32(o+8);
        const value = !isExif && tag===0x0112 ? 1 :
          ((!isExif && tag===0x0100) || (isExif && tag===0xa002)) ? width :
          ((!isExif && tag===0x0101) || (isExif && tag===0xa003)) ? height : null;
        if (value!==null) {
          if(n!==1 || (type!==3 && type!==4)) throw new Error('EXIF 방향/크기 형식 오류');
          if(type===3) v.setUint16(o+8,value,le);
          else v.setUint32(o+8,value,le);
        }
      }
      // Remove the obsolete embedded preview from the visible IFD chain (not GPS/EXIF).
      if(!isExif) v.setUint32(start+2+count*12,0,le);
      if(!isExif && exifPtr) walk(exifPtr,true);
    };
    walk(u32(t+4),false);
    return out;
  }

  function insertExif(jpeg, segment) {
    const bytes = new Uint8Array(jpeg);
    if (bytes[0]!==255 || bytes[1]!==216) throw new Error('JPEG 압축 실패');
    const output = new Uint8Array(bytes.length+segment.length);
    output.set(bytes.subarray(0,2));
    output.set(segment,2);
    output.set(bytes.subarray(2),segment.length+2);
    return output;
  }

  function sameCaptureExif(a,b) {
    return ['dateTimeOriginal','offsetTimeOriginal','dateTimeDigitized','dateTime'].every(k=>a[k]===b[k]) &&
      JSON.stringify(a.gps || null)===JSON.stringify(b.gps || null);
  }

  async function compressFieldPhoto(file) {
    const mime = file.type || (/\.jpe?g$/i.test(file.name) ? 'image/jpeg' :
      /\.heic$/i.test(file.name) ? 'image/heic' : /\.heif$/i.test(file.name) ? 'image/heif' :
      /\.png$/i.test(file.name) ? 'image/png' : /\.webp$/i.test(file.name) ? 'image/webp' :
      /\.gif$/i.test(file.name) ? 'image/gif' : /\.bmp$/i.test(file.name) ? 'image/bmp' : '');
    if (!/^image\//i.test(mime)) throw new Error('사진 파일만 업로드할 수 있습니다.');
    const original = (reason, exif) => ({blob:file, name:file.name, mime, reason, exif});
    if (mime !== 'image/jpeg' && mime !== 'image/jpg') return original('원본 형식 유지 (메타데이터 보호)',null);
    let bitmap, imageUrl, canvas;
    try {
      const source=await file.arrayBuffer();
      const capture=captureMetadata(source), info=capture.jpeg, exif=capture.exif;
      const xmpSegment=xmpCaptureSegment(capture.fields);
      if (!info || info.unsafe || exif.notes.length || (info.segment && !exif.found)) return original('EXIF 안전 확인 불가로 원본 유지',exif);
      if (typeof root.createImageBitmap==='function') {
        try { bitmap=await root.createImageBitmap(file,{imageOrientation:'from-image'}); } catch {}
      }
      if (!bitmap) {
        imageUrl=URL.createObjectURL(file);
        bitmap=await new Promise((resolve,reject)=>{
          const img=new Image(); img.onload=()=>resolve(img); img.onerror=reject; img.src=imageUrl;
        });
      }
      const w=bitmap.naturalWidth || bitmap.width, h=bitmap.naturalHeight || bitmap.height;
      if(!w || !h) throw new Error('사진 해상도 확인 실패');
      // Target includes the complete EXIF segment, not just encoded image bytes.
      const target=100*1024, overhead=(info.segment?.length || 0)+(xmpSegment?.length || 0);
      if(file.size<=target) return original('이미 100KB 이하로 원본 유지',exif);
      const budget=Math.max(1000,target-overhead);
      let longest=Math.min(1600,Math.max(w,h)), best=null, width=0,height=0;
      canvas=document.createElement('canvas');
      const encode=quality=>new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('JPEG 변환 실패')),'image/jpeg',quality));
      for(let pass=0;pass<8;pass++){
        const scale=Math.min(1,longest/Math.max(w,h));
        width=Math.max(1,Math.round(w*scale));height=Math.max(1,Math.round(h*scale));
        canvas.width=width;canvas.height=height;
        const ctx=canvas.getContext('2d');if(!ctx)throw new Error('압축 미지원');
        ctx.drawImage(bitmap,0,0,width,height);
        const high=await encode(0.78);
        if(high.size<=budget){best={blob:high,width,height};break;}
        const minQuality=longest<=480?0.25:0.48;
        const low=await encode(minQuality);
        if(low.size<=budget){
          // Choose the highest tested quality fitting this resolution and size budget.
          let lo=minQuality,hi=0.78,fit=low;
          for(let j=0;j<4;j++){
            const q=(lo+hi)/2,b=await encode(q);
            if(b.size<=budget){lo=q;fit=b;}else hi=q;
          }
          best={blob:fit,width,height};break;
        }
        if(!best || low.size<best.blob.size)best={blob:low,width,height};
        if(longest<=320)break;
        longest=Math.max(320,Math.floor(longest*Math.max(0.55,Math.min(0.85,Math.sqrt(budget/low.size)*0.92))));
      }
      if(!best)throw new Error('JPEG 변환 실패');
      let blob=best.blob;
      if(info.segment || xmpSegment) {
        let output=new Uint8Array(await blob.arrayBuffer());
        if(xmpSegment) output=insertExif(output.buffer,xmpSegment);
        if(info.segment) output=insertExif(output.buffer,updateExifGeometry(info.segment,best.width,best.height));
        const verified=captureMetadata(output.buffer),check=verified.exif;
        if((info.segment && !check.found) || check.notes.length || !sameCaptureExif(exif,check) ||
          JSON.stringify(capture.fields)!==JSON.stringify(verified.fields)) return original('GPS/촬영정보 검증 실패로 원본 유지',exif);
        blob=new Blob([output],{type:'image/jpeg'});
      }
      if(blob.size>=file.size) return original('기존 파일이 이미 작아 원본 유지',exif);
      return {blob,name:file.name,mime:'image/jpeg',reason:blob.size<=target?'100KB 목표 압축 완료':'EXIF 보존 우선 압축 (100KB 초과)',exif};
    } catch {
      return original('압축 미지원 또는 메타데이터 오류로 원본 유지',null);
    } finally {
      if(bitmap && typeof bitmap.close==='function') bitmap.close();
      if(imageUrl) URL.revokeObjectURL(imageUrl);
      if(canvas) {canvas.width=1; canvas.height=1;}
    }
  }


  // Import user-selected original ZIPs locally; never unpack paths to disk or send archives
  // to another service. Only images are supported; bounds, CRC and byte budgets are checked.
  const ZIP_FILE_LIMIT=250,ZIP_IMAGE_LIMIT=32*1024*1024,ZIP_TOTAL_LIMIT=400*1024*1024;
  const ZIP_MIME={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',heic:'image/heic',heif:'image/heif',gif:'image/gif',bmp:'image/bmp',tif:'image/tiff',tiff:'image/tiff',avif:'image/avif'};
  const ZIP_CRC_TABLE=(()=>{const t=new Uint32Array(256);for(let n=0;n<256;n++){let c=n;for(let i=0;i<8;i++)c=(c&1)?0xedb88320^(c>>>1):c>>>1;t[n]=c>>>0;}return t;})();
  function crc32(bytes){let c=0xffffffff;for(const b of bytes)c=ZIP_CRC_TABLE[(c^b)&255]^(c>>>8);return (c^0xffffffff)>>>0;}
  async function inflateZipEntry(blob,method,size){
    if(method===0){if(blob.size!==size)throw Error('ZIP 저장 크기 오류');return new Uint8Array(await blob.arrayBuffer());}
    if(method!==8)throw Error('지원하지 않는 ZIP 압축 방식');
    if(!root.DecompressionStream)throw Error('이 브라우저에서 ZIP 압축 해제를 지원하지 않습니다.');
    const reader=blob.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader(),parts=[];
    let count=0;
    try{while(true){const r=await reader.read();if(r.done)break;count+=r.value.length;if(count>size||count>ZIP_IMAGE_LIMIT)throw Error('ZIP 압축 해제 용량 오류');parts.push(r.value);}}
    finally{try{await reader.cancel();}catch{}}
    if(count!==size)throw Error('ZIP 압축 해제 크기 불일치');
    const out=new Uint8Array(count);let pos=0;for(const part of parts){out.set(part,pos);pos+=part.length;}return out;
  }
  async function unzipFieldPhotos(file){
    if(file.size<22||file.size>ZIP_TOTAL_LIMIT)throw Error('ZIP 파일은 400MB 이하만 지원합니다.');
    const tailSize=Math.min(file.size,65557),tail=new Uint8Array(await file.slice(file.size-tailSize).arrayBuffer()),tv=new DataView(tail.buffer);
    let e=-1;for(let i=tail.length-22;i>=0;i--){if(tv.getUint32(i,true)===0x06054b50&&i+22+tv.getUint16(i+20,true)===tail.length){e=i;break;}}
    if(e<0)throw Error('올바른 ZIP 파일이 아닙니다.');
    const total=tv.getUint16(e+10,true),cdSize=tv.getUint32(e+12,true),cdOffset=tv.getUint32(e+16,true);
    if(tv.getUint16(e+4,true)||tv.getUint16(e+6,true)||tv.getUint16(e+8,true)!==total||total===65535||cdSize>8*1024*1024||cdOffset+cdSize>file.size-tailSize+e)throw Error('분할/ZIP64 압축은 지원하지 않습니다.');
    const central=new Uint8Array(await file.slice(cdOffset,cdOffset+cdSize).arrayBuffer()),cv=new DataView(central.buffer),decode=new TextDecoder('utf-8',{fatal:false});
    const items=[];let at=0,allBytes=0;
    for(let k=0;k<total;k++){
      if(at+46>central.length||cv.getUint32(at,true)!==0x02014b50)throw Error('ZIP 목록 손상');
      const flags=cv.getUint16(at+8,true),method=cv.getUint16(at+10,true),crc=cv.getUint32(at+16,true),packed=cv.getUint32(at+20,true),size=cv.getUint32(at+24,true),
        nameLen=cv.getUint16(at+28,true),extraLen=cv.getUint16(at+30,true),commentLen=cv.getUint16(at+32,true),disk=cv.getUint16(at+34,true),offset=cv.getUint32(at+42,true);
      const next=at+46+nameLen+extraLen+commentLen;
      if(next>central.length)throw Error('ZIP 파일명 손상');
      const rawName=decode.decode(central.subarray(at+46,at+46+nameLen));at=next;
      if(rawName.endsWith('/')||rawName.startsWith('__MACOSX/'))continue;
      const name=rawName.split(/[\\/]/).pop(),ext=name?.split('.').pop()?.toLowerCase(),mime=ZIP_MIME[ext];
      if(!mime||!name||name.startsWith('.'))continue;
      if(disk||flags&1||packed===0xffffffff||size===0xffffffff||offset===0xffffffff)throw Error('암호화/ZIP64 사진은 지원하지 않습니다.');
      if(!size||size>ZIP_IMAGE_LIMIT||packed>ZIP_IMAGE_LIMIT||items.length>=ZIP_FILE_LIMIT||(allBytes+=size)>ZIP_TOTAL_LIMIT)throw Error('ZIP 사진은 250장/개별 32MB/총 400MB 이하로 선택해 주세요.');
      if(offset+30>cdOffset)throw Error('ZIP 파일 위치 오류');
      const local=new DataView(await file.slice(offset,offset+30).arrayBuffer());
      if(local.getUint32(0,true)!==0x04034b50)throw Error('ZIP 항목 시작 오류');
      const start=offset+30+local.getUint16(26,true)+local.getUint16(28,true);
      if(start+packed>cdOffset)throw Error('ZIP 파일 범위 오류');
      items.push({name,mime,method,crc,packed,size,start});
    }
    if(!items.length)throw Error('ZIP 안에 지원되는 사진이 없습니다.');
    const files=[];
    for(const i of items){
      const bytes=await inflateZipEntry(file.slice(i.start,i.start+i.packed),i.method,i.size);
      if(crc32(bytes)!==i.crc)throw Error('ZIP 사진 무결성 확인 실패: '+i.name);
      files.push(new File([bytes],i.name,{type:i.mime}));
    }
    return files;
  }
  async function inspectUploadGps(file){
    if(!/jpe?g$/i.test(file.type||'')&&!/\.jpe?g$/i.test(file.name||''))return {kind:'unknown',label:'GPS 미확인 (원본 형식 유지)'};
    try{
      const e=captureMetadata(await file.arrayBuffer()).exif;
      if(e.gps)return {kind:'ok',label:'원본 GPS 확인됨'};
      if(e.gpsRedacted)return {kind:'redacted',label:'선택 단계 GPS 제거됨'};
      return {kind:'none',label:'선택 파일 GPS 없음'};
    }catch{return {kind:'unknown',label:'GPS 확인 실패'};}
  }

  // ---------------- Shared records schema normalization & conflict-safe merge ----------------

  function emptyRecordsDoc() {
    return { schemaVersion: SCHEMA_VERSION, photos: {}, manualRecords: [], deletedManualIds: {} };
  }

  function toMillis(iso) {
    if (!iso) return 0;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : 0;
  }

  function normalizeOverrideLocation(loc) {
    if (!loc || typeof loc !== 'object') return null;
    if (!isValidPos(loc)) return null;
    return { lat: Number(Number(loc.lat).toFixed(7)), lng: Number(Number(loc.lng).toFixed(7)) };
  }

  function normalizePhotoMeta(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const cat = normalizeCategory(entry.category);
    const memo = typeof entry.memo === 'string'
      ? entry.memo.trim().slice(0, 1000)
      : (typeof entry.note === 'string' ? entry.note.trim().slice(0, 1000) : '');
    const overrideLocation = normalizeOverrideLocation(entry.overrideLocation);
    const updatedAt = typeof entry.updatedAt === 'string' && toMillis(entry.updatedAt) > 0
      ? entry.updatedAt
      : (typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
        ? new Date(entry.updatedAt).toISOString()
        : '');
    return { category: cat, memo, overrideLocation, updatedAt };
  }

  function normalizeManualRecord(rec) {
    if (!rec || typeof rec !== 'object' || typeof rec.id !== 'string' || !rec.id.trim()) return null;
    if (!isValidPos(rec)) return null;
    const now = new Date().toISOString();
    const createdAt = typeof rec.createdAt === 'string' && toMillis(rec.createdAt) > 0 ? rec.createdAt : now;
    const updatedAt = typeof rec.updatedAt === 'string' && toMillis(rec.updatedAt) > 0 ? rec.updatedAt : createdAt;
    return {
      id: rec.id.trim(),
      category: normalizeCategory(rec.category),
      lat: Number(Number(rec.lat).toFixed(7)),
      lng: Number(Number(rec.lng).toFixed(7)),
      memo: typeof rec.memo === 'string' ? rec.memo.trim().slice(0, 1000) : '',
      createdAt,
      updatedAt
    };
  }

  function normalizeRecordsDoc(raw) {
    const doc = emptyRecordsDoc();
    if (!raw || typeof raw !== 'object') return doc;
    if (raw.photos && typeof raw.photos === 'object') {
      for (const [id, entry] of Object.entries(raw.photos)) {
        if (!id) continue;
        const clean = normalizePhotoMeta(entry);
        if (clean) doc.photos[id] = clean;
      }
    }
    const seenManual = new Map();
    if (Array.isArray(raw.manualRecords)) {
      for (const item of raw.manualRecords) {
        const clean = normalizeManualRecord(item);
        if (!clean) continue;
        const prev = seenManual.get(clean.id);
        if (!prev || toMillis(clean.updatedAt) >= toMillis(prev.updatedAt)) {
          seenManual.set(clean.id, clean);
        }
      }
    }
    doc.manualRecords = [...seenManual.values()];
    if (raw.deletedManualIds && typeof raw.deletedManualIds === 'object') {
      for (const [id, ts] of Object.entries(raw.deletedManualIds)) {
        if (id && typeof ts === 'string' && toMillis(ts) > 0) {
          doc.deletedManualIds[id] = ts;
        }
      }
    }
    return doc;
  }

  // Conflict-safe LWW merge with tombstone support for deleted manual records.
  function mergeRecordsDocs(baseRaw, incomingRaw) {
    const base = normalizeRecordsDoc(baseRaw);
    const inc = normalizeRecordsDoc(incomingRaw);
    const out = emptyRecordsDoc();

    const photoIds = new Set([...Object.keys(base.photos), ...Object.keys(inc.photos)]);
    for (const id of photoIds) {
      const a = base.photos[id];
      const b = inc.photos[id];
      if (a && !b) out.photos[id] = a;
      else if (!a && b) out.photos[id] = b;
      else {
        out.photos[id] = toMillis(b.updatedAt) >= toMillis(a.updatedAt) ? b : a;
      }
    }

    const tombIds = new Set([...Object.keys(base.deletedManualIds), ...Object.keys(inc.deletedManualIds)]);
    for (const id of tombIds) {
      const ta = toMillis(base.deletedManualIds[id]);
      const tb = toMillis(inc.deletedManualIds[id]);
      if (ta || tb) out.deletedManualIds[id] = tb >= ta ? inc.deletedManualIds[id] : base.deletedManualIds[id];
    }

    const manualMap = new Map();
    for (const rec of base.manualRecords) manualMap.set(rec.id, rec);
    for (const rec of inc.manualRecords) {
      const prev = manualMap.get(rec.id);
      if (!prev || toMillis(rec.updatedAt) >= toMillis(prev.updatedAt)) {
        manualMap.set(rec.id, rec);
      }
    }
    for (const [id, rec] of manualMap.entries()) {
      const deletedMs = toMillis(out.deletedManualIds[id]);
      if (deletedMs && deletedMs >= toMillis(rec.updatedAt)) continue;
      out.manualRecords.push(rec);
    }
    out.manualRecords.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
    return out;
  }

  function detectDuplicates(photos) {
    const seen = new Map();
    const dupIds = new Set();
    for (const p of photos) {
      if (!p.date || !p.time || !isValidPos(p) || !p.size) continue;
      const sig = [p.date, p.time, p.lat.toFixed(5), p.lng.toFixed(5), String(p.size)].join('|');
      if (seen.has(sig)) { dupIds.add(seen.get(sig)); dupIds.add(p.id); }
      else seen.set(sig, p.id);
    }
    return dupIds;
  }

  function groupPhotos(photos) {
    const sorted = [...photos].sort((a, b) => {
      const ka = (a.date || '9999-99-99') + ' ' + (a.time || '99:99:99') + ' ' + (a.name || '');
      const kb = (b.date || '9999-99-99') + ' ' + (b.time || '99:99:99') + ' ' + (b.name || '');
      return ka.localeCompare(kb);
    });
    const groups = [];
    for (const p of sorted) {
      if (!isValidPos(p)) continue;
      let target = null;
      let bestDist = Infinity;
      for (const g of groups) {
        if (g.date !== (p.date || null)) continue;
        const d = distanceMeters(p, g);
        if (d <= GROUP_RADIUS_METERS && d < bestDist) {
          bestDist = d;
          target = g;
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
      let dominant = '미분류';
      let best = 0;
      for (const p of g.photos) {
        const c = normalizeCategory(p.category);
        counts[c] = (counts[c] || 0) + 1;
        if (counts[c] > best || (counts[c] === best && dominant === '미분류' && c !== '미분류')) {
          best = counts[c];
          dominant = c;
        }
      }
      g.dominantCategory = dominant;
      g.hasDuplicate = g.photos.some(x => x.isDuplicate);
    }
    return groups;
  }

  // Sort only the list; preserve chronological clustering and map marker order.
  function orderPhotoGroupsNewestFirst(groups) {
    const latestTime = g => g.photos.reduce((max, p) => (p.time || '') > max ? p.time : max, '');
    return [...groups].sort((a, b) => (b.date || '').localeCompare(a.date || '') || latestTime(b).localeCompare(latestTime(a)));
  }

  // Simplified search filter: memo content ONLY, capture/created date range, category.
  function filterRecords(items, criteria, getDateFn) {
    const c = criteria || {};
    const q = String(c.memo || '').trim().toLowerCase();
    const dateFrom = c.dateFrom || '';
    const dateTo = c.dateTo || '';
    const category = c.category || '';
    return items.filter(item => {
      const dt = getDateFn(item);
      if (dateFrom && (!dt || dt < dateFrom)) return false;
      if (dateTo && (!dt || dt > dateTo)) return false;
      if (category && normalizeCategory(item.category) !== category) return false;
      if (q && !String(item.memo || '').toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function isImageDriveFile(f) {
    if (!f || !f.id) return false;
    if (f.name === RECORDS_FILENAME) return false;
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

  function convertLegacyOverridesToPhotos(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [fileId, entry] of Object.entries(raw)) {
      if (!fileId || !entry || typeof entry !== 'object') continue;
      const cat = normalizeCategory(entry.category);
      const memo = typeof entry.memo === 'string' ? entry.memo.trim() : (typeof entry.note === 'string' ? entry.note.trim() : '');
      if (cat === '미분류' && !memo) continue;
      out[fileId] = {
        category: cat,
        memo,
        overrideLocation: null,
        updatedAt: Number.isFinite(Number(entry.updatedAt))
          ? new Date(Number(entry.updatedAt)).toISOString()
          : new Date().toISOString()
      };
    }
    return out;
  }

  const publicApi = {
    version: VERSION,
    SCHEMA_VERSION,
    RECORDS_FILENAME,
    CATEGORY_LIST,
    CATEGORY_MAP,
    normalizeCategory,
    categoryColor,
    extractFolderId,
    isValidPos,
    parseCoordInput,
    distanceMeters,
    parseDriveDateTime,
    isoToLocalDate,
    parseExif,
    emptyRecordsDoc,
    normalizeRecordsDoc,
    mergeRecordsDocs,
    convertLegacyOverridesToPhotos,
    detectDuplicates,
    groupPhotos,
    orderPhotoGroupsNewestFirst,
    filterRecords,
    isImageDriveFile,
    jpegExifSegment, updateExifGeometry, insertExif, sameCaptureExif, captureMetadata, xmpCaptureFields, xmpCaptureSegment, compressFieldPhoto, unzipFieldPhotos, inspectUploadGps
  };

  if (!root.document) {
    root.HighwayDrivePhotos = Object.freeze(publicApi);
    return;
  }

  // ---------------- Runtime state (tokens & photo binaries strictly in memory) ----------------

  let token = '';
  let grantedScopeStr = '';
  let expiresAt = 0;
  let tokenClient = null;
  let sdkLoading = null;
  let authPending = false;
  let silentTried = false;
  let refreshTimer = null;
  let syncing = false;
  let saving = false;
  let syncAbort = 0;
  let resolvedFolderId = '';
  let recordsFileId = '';
  let hashFolderOverride = readHashFolder();
  let lastStatusMsg = '현장사진 레이어를 체크하면 Google Drive에서 사진과 기록을 불러옵니다.';
  let needsUserApproval = false;
  let pendingWriteAction = null;

  const photoMap = new Map();
  let recordsDoc = loadCachedDoc();
  let pendingPatch = emptyRecordsDoc();
  let hasDirtyPending = false;
  let legacyMigrationData = loadLegacyMigration();

  let derivedPhotos = [];
  let currentGroups = [];
  let activeFilters = { memo: '', dateFrom: '', dateTo: '', category: '' };

  const fullBlobCache = new Map();
  const thumbBlobCache = new Map();
  const thumbInFlight = new Map();
  let thumbActiveCount = 0;
  const thumbQueue = [];

  let mapRef = null;
  let photoLayer = null;
  let layerVisible = false;
  let layerCheckbox = null;
  let countEl = null;
  let manageBtn = null;
  let ui = null;
  let viewMode = 'list'; // 'list' | 'photo' | 'group' | 'manual-edit'
  let activeGroup = null;
  let activePhotoId = null;
  let activeManualDraft = null;
  let cancelMapPick = null;
  let lightboxState = null;
  let listLimit = 80;
  let thumbObserver = null;


  // Persistent session support is enabled only when the owner's Apps Script deployment
  // is configured. Browser keeps a folder-scoped device key, never a Google refresh token.
  const SESSION_CONFIG='./data/drive-session-config.json';
  const SESSION_KEY='highway_gis_photo_device_session_v1';
  let sessionEndpoint='',sessionKey='',sessionReady=false,sessionInit=null,sessionRestore=null;
  function loadSessionKey(){try{const k=localStorage.getItem(SESSION_KEY)||'';return /^[0-9a-f]{64}$/.test(k)?k:'';}catch{return '';}}
  function saveSessionKey(k){try{if(k)localStorage.setItem(SESSION_KEY,k);else localStorage.removeItem(SESSION_KEY);}catch{}}
  function newSessionKey(){return Array.from(root.crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');}
  function isSessionEndpoint(v){return /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(String(v||''));}
  async function sessionConfig(){
    if(sessionInit)return sessionInit;
    sessionInit=(async()=>{
      try{
        const r=await fetch(SESSION_CONFIG,{cache:'no-store'});
        if(r.ok){const c=await r.json();if(isSessionEndpoint(c.endpoint))sessionEndpoint=c.endpoint;}
      }catch{}
      return sessionEndpoint;
    })();
    return sessionInit;
  }
  async function sessionRpc(action,args={},key=sessionKey,signal=undefined){
    if(!sessionEndpoint)throw new Error('세션 서버 미연결');
    const r=await fetch(sessionEndpoint,{method:'POST',headers:{'Content-Type':'text/plain;charset=UTF-8'},credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal,body:JSON.stringify({...args,action,key})});
    if(!r.ok){const e=new Error('세션 서버 접속 실패 (HTTP '+r.status+')');e.status=r.status;throw e;}
    const data=await r.json();
    if(!data.ok){
      const e=new Error(data.error?.message||'세션 요청 실패');e.status=data.status||500;throw e;
    }
    return data.data;
  }
  function isGisAndroid(){return /(?:^|\s)HighwayGISAndroid\/[0-9]/.test(root.navigator?.userAgent||'');}
  async function pairingRpc(action,args,key){
    const controller=new AbortController(),timer=root.setTimeout(()=>controller.abort(),45000);
    try{return await sessionRpc(action,args,key,controller.signal);}
    catch(e){if(e?.name==='AbortError')throw new Error('기기 연결 서버의 응답이 늦습니다. 잠시 뒤 다시 시도해 주세요.');throw e;}
    finally{root.clearTimeout(timer);}
  }
  // Explicitly opt-in UI. Temporary code is neither persisted nor put in a URL.
  function makePairingPanel(parent){
    const card=el('details',{className:'gp-card'},parent);
    el('summary',{text:'앱 연결'},card);
    const hint=el('div',{className:'gp-meta'},card);
    const create=el('button',{type:'button',className:'gp-btn',text:'앱 연결 코드 만들기',hidden:true},card);
    const share=el('input',{type:'text',className:'gp-input',readonly:true,hidden:true,autocomplete:'off','aria-label':'5분간 유효한 일회용 연결 코드'},card);
    const paste=el('input',{type:'password',className:'gp-input',placeholder:'기존 브라우저에서 만든 코드',autocomplete:'off',spellcheck:'false','aria-label':'연결 코드'},card);
    const enter=el('button',{type:'button',className:'gp-btn',text:'연결 코드 입력'},card);
    const status=el('div',{className:'gp-meta',role:'status','aria-live':'polite'},card);
    let timer=0,busy=false,epoch=0;
    function clear(){++epoch;root.clearTimeout(timer);share.value='';share.hidden=true;paste.value='';status.textContent='';}
    function refresh(){
      create.hidden=!sessionReady||isGisAndroid();enter.hidden=paste.hidden=connected();
      hint.textContent=sessionReady?(isGisAndroid()?'이 기기가 연결되어 있습니다.':'본인 기기에만 코드를 입력하세요. 누구에게도 코드를 보내지 마세요. 연결 해제는 현재 기기에만 적용됩니다.'):
        '먼저 평소 쓰는 브라우저의 GIS 현장사진에서 앱 연결 → 앱 연결 코드 만들기를 누르세요. 여기 입력하면 같은 사진 폴더에 연결됩니다.';
      if(!sessionReady&&!share.hidden)clear();
    }
    card.addEventListener('toggle',()=>{if(!card.open)clear();});
    root.addEventListener('pagehide',clear);
    share.onclick=()=>share.select();
    create.onclick=async()=>{
      if(busy||!sessionReady||isGisAndroid())return;
      clear();const start=epoch;busy=true;create.disabled=true;
      try{
        const code=newSessionKey().slice(0,32);
        const result=await pairingRpc('pairCreate',{code});
        if(epoch!==start||!sessionReady||!card.open)return;
        if(!Number.isFinite(result?.expiresAt))throw new Error('세션 서버를 업데이트해 주세요.');
        share.hidden=false;share.value=code.match(/.{4}/g).join('-');share.select();
        status.textContent='코드를 복사한 뒤 본인 기기의 GIS에 입력하세요. 5분 뒤 만료되며 한 번만 쓸 수 있습니다.';
        timer=root.setTimeout(clear,300000);
      }catch(e){if(epoch===start)status.textContent=e?.message||'코드를 만들지 못했습니다.';}
      finally{busy=false;create.disabled=false;}
    };
    enter.onclick=async()=>{
      if(busy||connected())return;
      const code=paste.value.trim().replace(/-/g,'').toLowerCase();
      if(!/^[0-9a-f]{32}$/.test(code)){status.textContent='기존 브라우저에서 만든 연결 코드 전체를 붙여넣으세요.';return;}
      busy=true;enter.disabled=true;paste.value='';
      try{
        if(sessionRestore)await sessionRestore;
        if(connected()){status.textContent='이 기기는 이미 연결되어 있습니다.';return;}
        if(!await sessionConfig())throw new Error('세션 서버 미연결');
        const key=newSessionKey();
        try{await pairingRpc('pairRedeem',{code},key);}
        catch(e){if(e?.status)throw e;try{await pairingRpc('check',{},key);}catch{throw e;}}
        setSessionConnected(key);clear();refresh();status.textContent='이 기기를 연결했습니다.';
        setStatus('Google Drive 연결됨 · 이 기기에서 다음부터 자동 로그인','ok');
        if(layerVisible)void syncAll();
      }catch(e){status.textContent=e?.message||'기기 연결 실패';}
      finally{busy=false;enter.disabled=false;}
    };
    refresh();
    return {refresh,open:()=>{card.open=true;refresh();if(!connected())paste.focus();}};
  }
  function clearPersistentSession(){
    sessionReady=false;sessionKey='';saveSessionKey('');
  }

  // Owner-pinned Drive inbox avoids the Android photo picker entirely. No original
  // is renamed, overwritten or deleted. Only a verified compressed result is published.
  const INBOX_LIMIT=100*1024,INBOX_SOURCE_LIMIT=16*1024*1024;
  let inboxBusy=false,inboxLastCheck=0,inboxState='삼성 내 파일에서 복사한 JPEG를 자동 처리합니다.';
  let inboxStatusEl=null,inboxRunEl=null,inboxBrowserEl=null,inboxBrowserNeeded=false;
  function setInboxState(message){
    inboxState=message;
    if(inboxStatusEl)inboxStatusEl.textContent=message;
    if(inboxRunEl)inboxRunEl.disabled=inboxBusy;
    if(inboxBrowserEl){inboxBrowserEl.disabled=inboxBusy;inboxBrowserEl.hidden=!inboxBrowserNeeded;}
  }
  async function inboxHash(buffer){
    const raw=await root.crypto.subtle.digest('SHA-256',buffer);
    return Array.from(new Uint8Array(raw),v=>v.toString(16).padStart(2,'0')).join('');
  }
  async function decodeInboxMedia(value,max){
    if(value?.mime!=='image/jpeg'||typeof value.base64!=='string'||value.base64.length>Math.ceil(max*4/3)+4||
      !Number.isSafeInteger(value.size)||value.size<4||value.size>max||!/^[0-9a-f]{64}$/.test(value.sha||''))throw Error('사진 응답 확인 실패');
    const raw=atob(value.base64),bytes=new Uint8Array(raw.length);
    for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
    if(bytes.length!==value.size||await inboxHash(bytes.buffer)!==value.sha)throw Error('다운로드 원본/결과의 내용 확인 실패');
    return bytes;
  }
  function requireInboxCapture(buffer){
    const c=captureMetadata(buffer);
    if(!c.jpeg||c.jpeg.unsafe||c.exif.notes?.length||!isValidPos(c.exif.gps)||!c.exif.dateTimeOriginal)throw Error('GPS·촬영일 원본 확인 불가');
    return c;
  }
  function validateInboxResult(source,result){
    const c=requireInboxCapture(result);
    if(!sameCaptureExif(source.exif,c.exif)||JSON.stringify(source.fields)!==JSON.stringify(c.fields))throw Error('GPS·촬영 시각/고도 검증 실패');
  }
  async function processInboxPhoto(entry,key){
    const args={id:entry.id,md5:entry.md5,version:entry.version};
    const call=(action,extra={})=>{
      if(!sessionReady||key!==sessionKey)throw Error('Drive 연결 종료');
      return sessionRpc(action,{...args,...extra},key);
    };
    const raw=await call('inboxMedia');
    const bytes=await decodeInboxMedia(raw,INBOX_SOURCE_LIMIT);
    if(Number(entry.size)!==bytes.length)throw Error('원본 사진 크기 변경');
    const source=requireInboxCapture(bytes.buffer);
    const sourceSha=raw.sha;
    let result;
    if(!entry.done){
      const file=new File([bytes],entry.name,{type:'image/jpeg'});
      const prepared=await compressFieldPhoto(file);
      if(prepared.mime!=='image/jpeg'||prepared.blob.size>INBOX_LIMIT||prepared.blob.size<4)throw Error('원본 유지: 100KB 목표로 안전한 압축 불가');
      let blob=prepared.blob;
      // Only the owner backend's validated static SEF trailer may be restored to
      // a bare JPEG from the browser compressor. Never append arbitrary suffix bytes.
      if(raw.trailer){
        if(typeof raw.trailer!=='string'||raw.trailer.length>Math.ceil(INBOX_LIMIT*4/3)+4)throw Error('삼성 촬영정보 추가데이터 확인 실패');
        const trailer=Uint8Array.from(atob(raw.trailer),c=>c.charCodeAt(0));
        const data=new Uint8Array(await blob.arrayBuffer());
        const hasTrailer=data.length>=trailer.length&&trailer.every((b,i)=>b===data[data.length-trailer.length+i]);
        if(!hasTrailer){
          if(data[data.length-2]!==255||data[data.length-1]!==217||data.length+trailer.length>INBOX_LIMIT)throw Error('삼성 촬영정보 보존 후 100KB 목표 초과 · 원본 보존');
          blob=new Blob([data,trailer],{type:'image/jpeg'});
        }
      }
      validateInboxResult(source,await blob.arrayBuffer());
      result=await call('inboxPut',{sourceSha,base64:await blobBase64(blob)});
    }
    const downloaded=await call('inboxResult',{sourceSha});
    const verified=await decodeInboxMedia(downloaded,INBOX_LIMIT);
    if(result&&(downloaded.sha!==result.sha||verified.length!==result.size))throw Error('저장 결과 확인 실패');
    // The downloaded bytes, not just local canvas output or Drive's indexed fields, must match.
    validateInboxResult(source,verified.buffer);
    const published=await call('inboxPublish',{sourceSha,sha:downloaded.sha});
    if(published.verified!==true||published.size!==verified.length)throw Error('GIS 적용 확인 실패');
    return published;
  }
  async function inboxSafeRead(action,args,key){
    for(let i=0;;i++){
      try{return await sessionRpc(action,args,key);}
      catch(e){if(i>=2||(e.status&&e.status!==429&&e.status<500))throw e;await new Promise(r=>root.setTimeout(r,1000*(i+1)));}
    }
  }
  function maybeRunInbox(){
    if(!sessionReady||inboxBusy||document.visibilityState!=='visible'||Date.now()-inboxLastCheck<5000)return;
    void runInbox();
  }
  async function runInbox(manual=false,mode='auto'){
    const serverOnly=mode!=='browser';
    if(inboxBusy||(!manual&&!sessionReady))return;
    inboxBusy=true;inboxLastCheck=Date.now();setInboxState(serverOnly?'Drive 서버에서 원본접수 확인 중...':'브라우저에서 원본접수 확인 중...');
    let verified=0,already=0,failed=0,skipped=0,seen=0,more=false,pages=0,reason='',trashed=0,cleanupRetained=0,hdrReduced=0,fallbackCount=0;
    try{
      if(!sessionReady&&!await restorePersistentSession())throw Error('Google 승인/로그인 유지가 필요합니다.');
      const key=sessionKey;let pageToken='';
      do {
        if(!sessionReady||key!==sessionKey)throw Error('Drive 연결 종료');
        const page=await inboxSafeRead('inboxList',{pageToken},key);pages++;
        const entries=[];
        for(const e of page.files||[]){
          if(!e.eligible){skipped++;continue;}
          if(e.done&&!e.cleanupPending){already++;continue;}
          if(seen>=30){more=true;break;}
          seen++;entries.push(e);
        }
        const process=async e=>{
          setInboxState('원본접수 '+seen+'장 · GPS·촬영일 검증 완료 '+verified+'장');
          // Server uses deterministic reservation, so transient transport failures can retry safely.
          try {const r=serverOnly?await inboxSafeRead('inboxProcess',{id:e.id,md5:e.md5,version:e.version},key):await processInboxPhoto(e,key);if(r.verified!==true)throw Error('처리 결과 확인 실패');if(e.done)already++;else verified++;if(r.hdrReduced===true)hdrReduced++;if(r.cleanup==='trashed')trashed++;else if(r.cleanup==='retained')cleanupRetained++;}
          catch(err){failed++;if(serverOnly&&err?.status===422)fallbackCount++;reason=err?.message||'확인 실패';}
        };
        await runPool(entries,serverOnly?2:1,process);
        pageToken=page.nextPageToken||'';
        if(more||pages>=30)break;
      }while(pageToken);
      more=more||!!pageToken;
      if(serverOnly)inboxBrowserNeeded=fallbackCount>0;
      else if(!failed&&!more)inboxBrowserNeeded=false;
      const summary=[];
      if(verified)summary.push('등록 '+verified+'장');
      if(trashed)summary.push('접수 사본 정리 '+trashed+'장');
      if(already)summary.push('이전 처리 '+already+'장');
      if(hdrReduced)summary.push('일반 JPEG 변환 '+hdrReduced+'장');
      if(failed+skipped)summary.push('원본 보존 '+(failed+skipped)+'장'+(failed&&reason?' ('+reason+')':''));
      if(cleanupRetained)summary.push('정리 대기 '+cleanupRetained+'장');
      if(serverOnly&&fallbackCount)summary.push('필요한 경우 브라우저 압축 선택');
      if(more)summary.push('남은 사진은 지금 처리');
      setInboxState(summary.length?'원본접수: '+summary.join(' · '):'대기 사진 없음 · 자동 확인');
      if((verified||failed)&&(layerVisible||(ui&&!ui.panel.hidden)))void syncAll();
    }catch(e){setInboxState('원본접수 확인 안 됨: '+(e?.message||'오류')+' · 원본 보존');}
    finally {inboxBusy=false;setInboxState(inboxState);}
  }

  function setSessionConnected(key){
    sessionKey=key;sessionReady=true;saveSessionKey(key);
    grantedScopeStr=FULL_SCOPE;expiresAt=0;needsUserApproval=false;setAuthHint(true);clearRefreshTimer();
    if(ui)updatePanelHeader();
    maybeRunInbox();
  }
  function restorePersistentSession(){
    if(sessionRestore)return sessionRestore;
    sessionRestore=restoreSessionOnce().then(ok=>{if(!ok)sessionRestore=null;return ok;});return sessionRestore;
  }
  async function restoreSessionOnce(){
    if(!await sessionConfig())return false;
    const key=loadSessionKey();if(!key)return false;
    try{await sessionRpc('check',{},key);if(loadSessionKey()!==key)return false;setSessionConnected(key);setStatus('Google Drive 로그인 유지됨 · 동기화 준비','ok');return true;}
    catch(e){if(loadSessionKey()!==key)return false;if(e.status===401)clearPersistentSession();else setStatus('저장된 Drive 세션 확인 실패 · 다시 시도해 주세요','warn');return false;}
  }
  async function establishPersistentSession(accessToken){
    if(!accessToken||sessionReady||!await sessionConfig())return false;
    try{
      const key=newSessionKey();await sessionRpc('open',{googleAccessToken:accessToken},key);
      setSessionConnected(key);setStatus('Google Drive 연결됨 · 다음 접속부터 자동 로그인','ok');return true;
    }catch(e){setStatus('Google Drive 연결됨 · 로그인 유지 서버 연결 실패: '+(e?.message||'오류'),'warn');return false;}
  }
  async function rpcResponse(action,args={}){
    try{
      const val=await (['folder','list','meta','media'].includes(action)?inboxSafeRead(action,args,sessionKey):sessionRpc(action,args));
      if(val?.base64 && val.mime){
        const s=atob(val.base64),b=new Uint8Array(s.length);for(let i=0;i<s.length;i++)b[i]=s.charCodeAt(i);
        return new Response(b,{status:200,headers:{'Content-Type':val.mime}});
      }
      return new Response(JSON.stringify(val),{status:200,headers:{'Content-Type':'application/json'}});
    }catch(e){
      if(e.status===401){clearPersistentSession();token='';expiresAt=0;grantedScopeStr='';needsUserApproval=true;setStatus('로그인 유지 기간 만료 · Google 승인을 다시 해 주세요.','warn');if(ui)updatePanelHeader();}
      return new Response(JSON.stringify({error:{message:e?.message||'세션 연결 실패'}}),{status:e.status>=400&&e.status<=599?e.status:503,headers:{'Content-Type':'application/json'}});
    }
  }
  function persistentGet(url,options){
    const u=new URL(url),method=options?.method||'GET';
    if(u.origin!=='https://www.googleapis.com'||method!=='GET')throw new Error('지원하지 않는 Drive 세션 작업');
    if(u.pathname==='/drive/v3/files/generateIds')return rpcResponse('generate');
    if(u.pathname==='/drive/v3/files'){
      const q=u.searchParams.get('q')||'';
      if(q.includes("mimeType = 'application/vnd.google-apps.folder'"))return rpcResponse('folder');
      return rpcResponse('list',{kind:q.includes(RECORDS_FILENAME)?'records':'photos',pageToken:u.searchParams.get('pageToken')||''});
    }
    const m=u.pathname.match(/^\/drive\/v3\/files\/([A-Za-z0-9_-]+)$/);
    if(m)return rpcResponse(u.searchParams.get('alt')==='media'?'media':'meta',{id:m[1]});
    throw new Error('지원하지 않는 Drive 세션 작업');
  }
  async function blobBase64(blob){
    return await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=reject;reader.readAsDataURL(blob);});
  }

  function readHashFolder() {
    try {
      const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
      return extractFolderId(hash.get('driveFolder') || hash.get('folder') || '');
    } catch { return ''; }
  }

  function hasAuthHint() {
    try { return localStorage.getItem(AUTH_HINT_KEY) === '1'; } catch { return false; }
  }
  function setAuthHint(val) {
    try {
      if (val) localStorage.setItem(AUTH_HINT_KEY, '1');
      else localStorage.removeItem(AUTH_HINT_KEY);
    } catch {}
  }

  function loadCachedDoc() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return emptyRecordsDoc();
      return normalizeRecordsDoc(JSON.parse(raw));
    } catch { return emptyRecordsDoc(); }
  }
  function saveCachedDoc() {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(recordsDoc)); } catch {}
  }

  function loadLegacyMigration() {
    try {
      const raw = localStorage.getItem(LEGACY_V2_KEY) || localStorage.getItem(LEGACY_V1_KEY);
      if (!raw) return null;
      const converted = convertLegacyOverridesToPhotos(JSON.parse(raw));
      return Object.keys(converted).length ? converted : null;
    } catch { return null; }
  }
  function clearLegacyMigration() {
    legacyMigrationData = null;
    try {
      localStorage.removeItem(LEGACY_V2_KEY);
      localStorage.removeItem(LEGACY_V1_KEY);
    } catch {}
  }

  function hasReadScope() {
    if (!connected()) return false;
    return grantedScopeStr.includes(READ_SCOPE);
  }
  function hasWriteScope() {
    if (!connected()) return false;
    return grantedScopeStr.includes(WRITE_SCOPE);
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

  function clearRefreshTimer() {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  }

  function scheduleProactiveRefresh() {
    clearRefreshTimer();
    if(sessionReady) return;
    const waitMs = Math.max(30000, expiresAt - Date.now() - 120000);
    refreshTimer = setTimeout(() => {
      if (!layerVisible || document.visibilityState !== 'visible') return;
      if (connected() && Date.now() < expiresAt - 180000) return;
      requestAuth(true, false);
    }, waitMs);
  }

  function setStatus(msg, tone) {
    lastStatusMsg = msg;
    if (ui) {
      ui.status.textContent = msg;
      ui.status.style.color = tone === 'ok' ? '#4ade80' : (tone === 'err' ? '#f87171' : (tone === 'warn' ? '#fbbf24' : '#94a3b8'));
    }
  }

  function connected() {
    return sessionReady || (!!token && Date.now() < expiresAt - 15000);
  }

  function updateCountBadge() {
    if (countEl) countEl.textContent = String(derivedPhotos.length + recordsDoc.manualRecords.length);
  }

  function disconnect(reason, keepHint) {
    const prevToken = token;
    if(sessionReady || sessionKey){
      const key=sessionKey;
      void pairingRpc('close',{},key).catch(async first=>{
        if(first?.status===401)return;
        try{await pairingRpc('close',{},key);}catch(last){
          if(last?.status!==401&&!connected())setStatus('이 기기에서는 로그아웃했습니다. 서버의 세션 해제는 확인하지 못했습니다.','warn');
        }
      });
      clearPersistentSession();
    }
    clearRefreshTimer();
    cancelPickMode();
    syncAbort++;
    syncing = false;
    authPending = false;
    needsUserApproval = false;
    pendingWriteAction = null;
    token = '';
    grantedScopeStr = '';
    expiresAt = 0;
    resolvedFolderId = '';
    recordsFileId = '';
    if (!keepHint) setAuthHint(false);
    revokeAllCaches();
    if (prevToken && root.google?.accounts?.oauth2) {
      try { root.google.accounts.oauth2.revoke(prevToken, () => {}); } catch {}
    }
    setStatus(reason || 'Google Drive 연결 해제됨');
    if (ui) updatePanelHeader();
  }

  function loadSdk() {
    if (root.google?.accounts?.oauth2) return Promise.resolve();
    if (!sdkLoading) {
      sdkLoading = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://accounts.google.com/gsi/client';
        s.async = true;
        const timer = setTimeout(() => { s.remove(); sdkLoading = null; reject(new Error('Google 로그인 SDK 로드 시간 초과')); }, 20000);
        s.onload = () => {
          clearTimeout(timer);
          if (root.google?.accounts?.oauth2) resolve();
          else { sdkLoading = null; reject(new Error('Google 로그인 SDK 초기화 실패')); }
        };
        s.onerror = () => { clearTimeout(timer); s.remove(); sdkLoading = null; reject(new Error('Google 로그인 SDK를 불러올 수 없습니다.')); };
        document.head.appendChild(s);
      });
    }
    return sdkLoading;
  }

  function ensureTokenClient() {
    if (tokenClient) return tokenClient;
    tokenClient = root.google.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: FULL_SCOPE,
      include_granted_scopes: true,
      callback: resp => {
        authPending = false;
        if (resp.error) {
          needsUserApproval = true;
          const isSilentMiss = resp.error === 'consent_required' || resp.error === 'interaction_required' || resp.error === 'login_required';
          setStatus(isSilentMiss ? 'Google 계정 승인이 필요합니다. [Google 승인] 버튼을 눌러 주세요.' : ('Google 승인 실패: ' + resp.error), 'warn');
          openPanel();
          if (ui) updatePanelHeader();
          return;
        }
        const readOk = root.google.accounts.oauth2.hasGrantedAllScopes(resp, READ_SCOPE);
        const writeOk = root.google.accounts.oauth2.hasGrantedAllScopes(resp, WRITE_SCOPE);
        if (!readOk) {
          needsUserApproval = true;
          disconnect('Drive 읽기 권한(drive.readonly)을 허용해야 사진을 조회할 수 있습니다.', true);
          openPanel();
          return;
        }
        token = resp.access_token || '';
        grantedScopeStr = (readOk ? READ_SCOPE : '') + (writeOk ? ' ' + WRITE_SCOPE : '');
        expiresAt = Date.now() + Number(resp.expires_in || 3600) * 1000;
        needsUserApproval = !writeOk;
        setAuthHint(true);
        scheduleProactiveRefresh();
        if(writeOk) void establishPersistentSession(token);
        if (ui) updatePanelHeader();

        if (pendingWriteAction && writeOk) {
          const fn = pendingWriteAction;
          pendingWriteAction = null;
          void fn();
          return;
        }
        if (writeOk) setStatus('Google Drive 연결됨 · 사진 및 관리 기록 동기화 중...', 'ok');
        else setStatus('읽기 권한 연결됨 (저장 시 drive.file 추가 승인 필요)', 'warn');
        if (layerVisible || photoMap.size === 0) void syncAll();
      },
      error_callback: err => {
        authPending = false;
        needsUserApproval = true;
        const type = err?.type || 'unknown';
        if (type === 'popup_failed_to_open') {
          setStatus('자동 로그인 창이 차단되었습니다. [Google 승인] 버튼을 눌러 주세요.', 'warn');
          openPanel();
        } else if (type === 'popup_closed') {
          setStatus('로그인 창이 닫혔습니다.', 'warn');
        } else {
          setStatus('로그인 오류: ' + type, 'err');
        }
        if (ui) updatePanelHeader();
      }
    });
    return tokenClient;
  }

  function requestAuth(silentPreferred, forceConsent) {
    if(isGisAndroid()){if(!silentPreferred){openPanel();ui?.pairing?.open();setStatus('앱 연결 코드를 입력해 주세요.','warn');}return;}
    if (authPending) return;
    authPending = true;
    setStatus(silentPreferred ? 'Google 인증 확인 중...' : 'Google 계정 승인 대기 중...');
    if (ui) updatePanelHeader();

    const invoke = () => {
      try {
        const client = ensureTokenClient();
        const prompt = forceConsent ? 'consent' : (silentPreferred ? '' : 'select_account');
        client.requestAccessToken({ prompt, scope: FULL_SCOPE });
      } catch (err) {
        authPending = false;
        needsUserApproval = true;
        setStatus(err && err.message ? err.message : 'OAuth 초기화 실패', 'err');
        if (ui) updatePanelHeader();
      }
    };

    if (root.google?.accounts?.oauth2) { invoke(); return; }
    loadSdk().then(invoke).catch(err => {
      authPending = false;
      needsUserApproval = true;
      setStatus(err && err.message ? err.message : 'OAuth 초기화 실패', 'err');
      if (ui) updatePanelHeader();
    });
  }

  async function driveFetch(url, options) {
    if (sessionReady) return persistentGet(url,options);
    if (!connected()) {
      needsUserApproval = true;
      setStatus('인증이 만료되었습니다. [Google 승인] 버튼으로 다시 연결하세요.', 'warn');
      if (ui) updatePanelHeader();
      throw new Error('인증 만료 또는 미연결');
    }
    const opts = options || {};
    const headers = Object.assign({ Authorization: 'Bearer ' + token }, opts.headers || {});
    const resp = await fetch(url, {
      method: opts.method || 'GET',
      headers,
      body: opts.body,
      cache: 'no-store',
      credentials: 'omit'
    });
    if (resp.status === 401) {
      token = '';
      expiresAt = 0;
      clearRefreshTimer();
      needsUserApproval = true;
      setStatus('Google 인증이 만료되었습니다(401). 다시 승인하세요.', 'warn');
      if (ui) updatePanelHeader();
      throw new Error('Drive API 401 Unauthorized');
    }
    return resp;
  }

  async function resolveTargetFolder() {
    if (hashFolderOverride && !sessionReady) return hashFolderOverride;
    if (resolvedFolderId) return resolvedFolderId;
    const escaped = TARGET_FOLDER_NAME.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = "mimeType = 'application/vnd.google-apps.folder' and name = '" + escaped + "' and trashed = false";
    const params = new URLSearchParams({
      q, pageSize: '10', orderBy: 'modifiedTime desc',
      fields: 'files(id,name,modifiedTime)',
      includeItemsFromAllDrives: 'true', supportsAllDrives: 'true'
    });
    const resp = await driveFetch(API + '/files?' + params.toString());
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error('폴더 검색 실패 (HTTP ' + resp.status + ')');
    const folders = Array.isArray(json.files) ? json.files : [];
    if (!folders.length) throw new Error("Drive에서 '" + TARGET_FOLDER_NAME + "' 폴더를 찾을 수 없습니다.");
    resolvedFolderId = folders[0].id;
    return resolvedFolderId;
  }

  async function findRecordsFile(folderId) {
    const escapedName = RECORDS_FILENAME.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const escapedFolder = folderId.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = "'" + escapedFolder + "' in parents and name = '" + escapedName + "' and trashed = false";
    const params = new URLSearchParams({
      q, pageSize: '5', orderBy: 'modifiedTime desc',
      fields: 'files(id,name,modifiedTime,size)',
      includeItemsFromAllDrives: 'true', supportsAllDrives: 'true'
    });
    const resp = await driveFetch(API + '/files?' + params.toString());
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error('관리 파일 검색 실패 (HTTP ' + resp.status + ')');
    const files = Array.isArray(json.files) ? json.files : [];
    return files[0] || null;
  }

  async function fetchRemoteRecordsDoc(folderId) {
    const file = await findRecordsFile(folderId);
    if (!file) { recordsFileId = ''; return emptyRecordsDoc(); }
    recordsFileId = file.id;
    const resp = await driveFetch(API + '/files/' + encodeURIComponent(file.id) + '?alt=media&supportsAllDrives=true');
    if (!resp.ok) throw new Error('관리 파일 읽기 실패 (HTTP ' + resp.status + ')');
    const text = await resp.text();
    if (!text.trim()) return emptyRecordsDoc();
    return normalizeRecordsDoc(JSON.parse(text));
  }

  async function uploadRecordsDoc(folderId, doc) {
    if(sessionReady){
      const result=await sessionRpc('records',{doc});
      if(result?.id)recordsFileId=result.id;
      return result;
    }
    const jsonText = JSON.stringify(doc, null, 2);
    if (!recordsFileId) {
      const existing = await findRecordsFile(folderId);
      if (existing) recordsFileId = existing.id;
    }

    if (recordsFileId) {
      const resp = await driveFetch(
        UPLOAD_API + '/' + encodeURIComponent(recordsFileId) + '?uploadType=media&supportsAllDrives=true&fields=id,modifiedTime',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json; charset=UTF-8' },
          body: jsonText
        }
      );
      if (resp.status === 403 || resp.status === 404) {
        const err = await resp.json().catch(() => ({}));
        throw new Error(
          resp.status === 403
            ? '저장 권한 없음(HTTP 403): drive.file 범위로는 이 앱이 생성한 관리 파일만 수정할 수 있습니다. (' + (err.error?.message || '권한 확인 필요') + ')'
            : '관리 파일을 찾을 수 없습니다(HTTP 404).'
        );
      }
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        throw new Error('Drive 저장 실패 (HTTP ' + resp.status + '): ' + (err.error?.message || resp.statusText));
      }
      return await resp.json().catch(() => ({ id: recordsFileId }));
    }

    const boundary = 'gis_' + makeUuid();
    const meta = { name: RECORDS_FILENAME, parents: [folderId], mimeType: 'application/json' };
    const body =
      '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(meta) +
      '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
      jsonText +
      '\r\n--' + boundary + '--\r\n';
    const resp = await driveFetch(
      UPLOAD_API + '?uploadType=multipart&supportsAllDrives=true&fields=id,modifiedTime',
      {
        method: 'POST',
        headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
        body
      }
    );
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error('관리 파일 생성 실패 (HTTP ' + resp.status + '): ' + (err.error?.message || resp.statusText));
    }
    const created = await resp.json().catch(() => ({}));
    if (created.id) recordsFileId = created.id;
    return created;
  }

  // Persists a patch via read-merge-write so concurrent PC/mobile edits never overwrite each other.
  async function persistPatch(patchRaw, onStatus) {
    const patch = normalizeRecordsDoc(patchRaw);
    pendingPatch = mergeRecordsDocs(pendingPatch, patch);
    recordsDoc = mergeRecordsDocs(recordsDoc, patch);
    hasDirtyPending = true;
    saveCachedDoc();
    recompute();

    if (!connected()) {
      onStatus && onStatus('미연결: 변경 내용은 임시 보관되었습니다. 승인 후 다시 적용하세요.', 'warn');
      pendingWriteAction = () => persistPatch(emptyRecordsDoc(), onStatus);
      requestAuth(false, false);
      return false;
    }
    if (!hasWriteScope()) {
      onStatus && onStatus('저장 권한(drive.file) 추가 승인이 필요합니다. 승인 창을 확인하세요.', 'warn');
      pendingWriteAction = () => persistPatch(emptyRecordsDoc(), onStatus);
      requestAuth(false, true);
      return false;
    }
    if (saving) {
      onStatus && onStatus('이전 저장 작업 진행 중...', 'warn');
      return false;
    }

    saving = true;
    onStatus && onStatus('Drive에 저장 중...', '');
    setStatus('gis-field-records.json 저장 중...');
    if (ui) updatePanelHeader();

    try {
      const folderId = await resolveTargetFolder();
      const remote = await fetchRemoteRecordsDoc(folderId);
      const merged = mergeRecordsDocs(remote, pendingPatch);
      await uploadRecordsDoc(folderId, merged);
      recordsDoc = merged;
      pendingPatch = emptyRecordsDoc();
      hasDirtyPending = false;
      saveCachedDoc();
      recompute();
      onStatus && onStatus('Drive 저장 완료 (' + isoToLocalDisplay(new Date().toISOString()) + ')', 'ok');
      setStatus('저장 완료 · ' + RECORDS_FILENAME + ' 반영됨', 'ok');
      return true;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      onStatus && onStatus('저장 실패 (입력 내용 유지됨 · 재시도 가능): ' + msg, 'err');
      setStatus('저장 실패: ' + msg, 'err');
      return false;
    } finally {
      saving = false;
      if (ui) updatePanelHeader();
    }
  }

  function buildDerivedPhoto(base) {
    const meta = recordsDoc.photos[base.id] || null;
    const category = meta ? normalizeCategory(meta.category) : '미분류';
    const memo = meta ? (meta.memo || '') : '';
    const override = meta && isValidPos(meta.overrideLocation) ? meta.overrideLocation : null;
    const originalValid = isValidPos({ lat: base.origLat, lng: base.origLng });
    const lat = override ? override.lat : (originalValid ? base.origLat : null);
    const lng = override ? override.lng : (originalValid ? base.origLng : null);
    return {
      ...base,
      category,
      memo,
      overrideLocation: override,
      lat,
      lng,
      updatedAt: meta ? meta.updatedAt : '',
      isDuplicate: false
    };
  }

  function recompute() {
    const list = [];
    for (const base of photoMap.values()) list.push(buildDerivedPhoto(base));
    const dups = detectDuplicates(list);
    for (const p of list) p.isDuplicate = dups.has(p.id);
    list.sort((a, b) => ((b.date || '') + ' ' + (b.time || '')).localeCompare((a.date || '') + ' ' + (a.time || '')));
    derivedPhotos = list;
    updateCountBadge();
    renderLayer();
    if (ui && !ui.panel.hidden) {
      updatePanelHeader();
      if (viewMode === 'list') renderList();
    }
  }

  function ingestDriveFile(f, existing) {
    const imm = f.imageMediaMetadata || {};
    const loc = imm.location;
    const apiPos = loc && isValidPos({ lat: loc.latitude, lng: loc.longitude })
      ? { lat: Number(loc.latitude), lng: Number(loc.longitude), alt: loc.altitude != null ? Number(loc.altitude) : null }
      : null;
    const apiTime = parseDriveDateTime(imm.time);
    const unchanged = existing && existing.modifiedTime === f.modifiedTime && existing.size === Number(f.size || 0);
    const prevExif = unchanged ? existing.exifDone : false;

    return {
      id: f.id,
      name: f.name || f.id,
      mimeType: f.mimeType || 'image/jpeg',
      size: Number(f.size || 0),
      createdTime: f.createdTime || null,
      modifiedTime: f.modifiedTime || null,
      width: imm.width ? Number(imm.width) : null,
      height: imm.height ? Number(imm.height) : null,
      thumbnailLink: f.thumbnailLink || '',
      origLat: apiPos ? apiPos.lat : (unchanged ? existing.origLat : null),
      origLng: apiPos ? apiPos.lng : (unchanged ? existing.origLng : null),
      alt: apiPos ? apiPos.alt : (unchanged ? existing.alt : null),
      gpsSource: apiPos ? 'API' : (unchanged && existing.gpsSource === 'EXIF' ? 'EXIF' : '미확인'),
      date: apiTime ? apiTime.date : (unchanged ? existing.date : null),
      time: apiTime ? apiTime.time : (unchanged ? existing.time : null),
      offset: apiTime ? apiTime.offset : (unchanged ? existing.offset : null),
      dateSource: apiTime ? 'API' : (unchanged && existing.dateSource === 'EXIF' ? 'EXIF' : '미확인'),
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

  async function syncAll() {
    if (!connected() && loadSessionKey()) {
      await restorePersistentSession();
      if(!connected() && loadSessionKey()){setStatus('로그인 유지 서버 확인 실패 · 새로고침으로 재시도','warn');return;}
    }
    if (!connected() || !hasReadScope()) {
      requestAuth(hasAuthHint() && !silentTried, false);
      silentTried = true;
      return;
    }
    if (syncing) return;
    syncing = true;
    const myRun = ++syncAbort;
    if (ui) updatePanelHeader();
    setStatus('Google Drive 사진 폴더 및 관리 파일 조회 중...');

    try {
      const folderId = await resolveTargetFolder();
      if (myRun !== syncAbort) return;

      // Load shared management JSON in parallel with listing photos.
      const recordsPromise = fetchRemoteRecordsDoc(folderId).catch(err => {
        setStatus('관리 파일 조회 경고: ' + (err?.message || '오류'), 'warn');
        return null;
      });

      const q = "'" + folderId.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "' in parents and trashed = false";
      const fetched = [];
      let pageToken = '';
      let pageCount = 0;
      do {
        const params = new URLSearchParams({
          q, pageSize: '100', orderBy: 'name',
          fields: LIST_FIELDS,
          includeItemsFromAllDrives: 'true', supportsAllDrives: 'true'
        });
        if (pageToken) params.set('pageToken', pageToken);
        const resp = await driveFetch(API + '/files?' + params.toString());
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error('Drive ' + resp.status + ' · ' + (json.error?.message || resp.statusText));
        if (myRun !== syncAbort) return;
        for (const f of (json.files || [])) {
          if (isImageDriveFile(f)) fetched.push(f);
        }
        pageToken = json.nextPageToken || '';
        pageCount++;
        setStatus('사진 목록 조회 중... (' + fetched.length + '장)');
      } while (pageToken && pageCount < 50);

      const remoteDoc = await recordsPromise;
      if (myRun !== syncAbort) return;
      if (remoteDoc) {
        recordsDoc = hasDirtyPending ? mergeRecordsDocs(remoteDoc, pendingPatch) : remoteDoc;
        saveCachedDoc();
      }

      const prevIds = new Set(photoMap.keys());
      const nextIds = new Set();
      let added = 0;
      for (const f of fetched) {
        if (nextIds.has(f.id)) continue;
        nextIds.add(f.id);
        const existing = photoMap.get(f.id);
        if (!existing) added++;
        photoMap.set(f.id, ingestDriveFile(f, existing));
      }
      for (const id of prevIds) {
        if (!nextIds.has(id)) photoMap.delete(id);
      }

      recompute();

      // Selective EXIF fallback ONLY for JPEGs missing original GPS or capture date.
      const needExif = [];
      for (const p of photoMap.values()) {
        const isJpeg = /jpe?g/i.test(p.mimeType) || /\.jpe?g$/i.test(p.name);
        if (isJpeg && !p.exifDone && (!isValidPos({ lat: p.origLat, lng: p.origLng }) || !p.date)) {
          needExif.push(p);
        }
      }
      let exifFixed = 0;
      if (needExif.length > 0) {
        let done = 0;
        await runPool(needExif, EXIF_CONCURRENCY, async item => {
          if (myRun !== syncAbort) return;
          try {
            const resp = await driveFetch(API + '/files/' + encodeURIComponent(item.id) + '?alt=media&supportsAllDrives=true');
            if (resp.ok) {
              const buf = await resp.arrayBuffer();
              if (myRun !== syncAbort) return;
              const exif = captureMetadata(buf).exif;
              let changed = false;
              if (!isValidPos({ lat: item.origLat, lng: item.origLng }) && exif.gps && isValidPos(exif.gps)) {
                item.origLat = exif.gps.lat;
                item.origLng = exif.gps.lng;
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
          if (myRun === syncAbort) setStatus('누락 EXIF 보완 중 (' + done + '/' + needExif.length + ')...');
        });
        if (myRun === syncAbort) recompute();
      }

      const summary = '동기화 완료 · 사진 ' + derivedPhotos.length + '장' +
        (added && prevIds.size > 0 ? ' (신규 ' + added + ')' : '') +
        ' · 직접기록 ' + recordsDoc.manualRecords.length + '건' +
        (exifFixed ? ' · EXIF보완 ' + exifFixed + '장' : '') +
        (recordsFileId ? '' : ' · 관리파일 최초 저장 시 생성');
      setStatus(summary, 'ok');
    } catch (err) {
      if (myRun === syncAbort) {
        setStatus('동기화 실패: ' + (err && err.message ? err.message : String(err)), 'err');
        openPanel();
      }
    } finally {
      if (myRun === syncAbort) syncing = false;
      if (ui) updatePanelHeader();
    }
  }


  // Uploads are explicit, sequential and limited to new files in the existing photo folder.
  let uploadQueue = [], uploading = false, uploadFolderId = '', checkingUploads=false;
  function gpsNeedsApproval(){return uploadQueue.some(x=>!x.done && x.gps?.kind!=='ok');}
  function uploadBlocked(){return uploading||checkingUploads||!uploadQueue.some(x=>!x.done)||authPending||(gpsNeedsApproval()&&!ui?.allowMissingGps?.checked);}
  async function setUploadFiles(files){
    if(!isGisAndroid()||uploading||checkingUploads||!files.length)return;
    checkingUploads=true;uploadQueue=files.map(file=>({file,status:'GPS 확인 중...',done:false,id:null,gps:null}));uploadFolderId='';if(ui)ui.allowMissingGps.checked=false;
    renderUploadQueue('원본 사진 GPS 확인 중...');
    try{for(const e of uploadQueue){e.gps=await inspectUploadGps(e.file);e.status=e.gps.label+' · '+formatBytes(e.file.size);renderUploadQueue('원본 사진 GPS 확인 중...');}}
    finally{checkingUploads=false;renderUploadQueue(gpsNeedsApproval()?'GPS 누락/미확인 사진이 있습니다. 원본을 다시 선택하거나 다른 선택 방법을 사용하세요.':'GPS 확인 완료 · '+uploadQueue.length+'장');}
  }
  function renderUploadQueue(message) {
    if(!ui?.uploadStatus) return;
    ui.uploadStatus.textContent = message || (uploadQueue.length ? uploadQueue.length+'장 선택됨' : '사진을 선택하면 이 폴더에만 저장합니다.');
    ui.uploadList.replaceChildren();
    for(const entry of uploadQueue) {
      el('div',{className:'gp-meta',text:entry.file.name+' · '+(entry.status || formatBytes(entry.file.size))},ui.uploadList);
    }
    ui.uploadGo.disabled=uploadBlocked();
    ui.gpsWarning.hidden=!gpsNeedsApproval()||checkingUploads;
    ui.uploadPick.disabled=uploading||checkingUploads;
    if(ui.documentPick)ui.documentPick.disabled=uploading||checkingUploads;
    ui.galleryPick.disabled=uploading||checkingUploads;
    if(ui.cameraPick)ui.cameraPick.disabled=uploading||checkingUploads;
    ui.zipPick.disabled=uploading||checkingUploads;
    ui.uploadClear.disabled=uploading||checkingUploads;
    ui.btnDisconnect.disabled=uploading;
    ui.btnSync.disabled=uploading || syncing || authPending || !connected();
  }

  async function checkedUploadFolder() {
    const id = await resolveTargetFolder();
    const resp=await driveFetch(API+'/files/'+encodeURIComponent(id)+'?supportsAllDrives=true&fields=id,name,mimeType,trashed,capabilities(canAddChildren)');
    const info=await resp.json().catch(()=>({}));
    if(!resp.ok || info.trashed || info.name!==TARGET_FOLDER_NAME || info.mimeType!=='application/vnd.google-apps.folder')
      throw new Error('기존 '+TARGET_FOLDER_NAME+' 폴더를 확인할 수 없습니다.');
    if(info.capabilities?.canAddChildren===false) throw new Error('현재 Google 계정에 사진 추가 권한이 없습니다.');
    return id;
  }

  async function getCreatedPhoto(id,folderId) {
    const res=await driveFetch(API+'/files/'+encodeURIComponent(id)+'?supportsAllDrives=true&fields=id,name,parents,size');
    if(res.status===404) return null;
    if(!res.ok) throw new Error('업로드 확인 실패 (HTTP '+res.status+')');
    const data=await res.json();
    if(!data.parents?.includes(folderId)) throw new Error('저장 위치 확인 실패');
    return data;
  }

  async function createFieldPhoto(entry, prepared, folderId) {
    // A pre-generated file ID makes retries safe even if a mobile connection drops.
    if(!entry.id) {
      const generated=await driveFetch(API+'/files/generateIds?count=1&space=drive&type=files');
      const json=await generated.json().catch(()=>({}));
      if(!generated.ok || !json.ids?.[0]) throw new Error('파일 ID 생성 실패 (HTTP '+generated.status+')');
      entry.id=json.ids[0]; entry.folderId=folderId;
    } else {
      if(entry.folderId!==folderId) throw new Error('선택한 저장 폴더가 변경되었습니다. 다시 선택하세요.');
      const existing=await getCreatedPhoto(entry.id,folderId);
      if(existing) {
        if(Number(existing.size)!==prepared.blob.size) throw new Error('기존 업로드 용량 확인 실패');
        return existing;
      }
    }
    const meta={id:entry.id,name:prepared.name,parents:[folderId],mimeType:prepared.mime};
    if(sessionReady){
      if(prepared.blob.size>16*1024*1024)throw new Error('사진이 16MB를 초과합니다.');
      const result=await sessionRpc('photo',{id:entry.id,name:prepared.name,mime:prepared.mime,base64:await blobBase64(prepared.blob)});
      if(result?.id!==entry.id||!result.parents?.includes(folderId)||Number(result.size)!==prepared.blob.size)throw new Error('업로드 결과 확인 실패. 재시도하여 확인하세요.');
      return result;
    }
    let response;
    if(prepared.blob.size<=5*1024*1024) {
      const boundary='gis_photo_'+makeUuid();
      const body=new Blob([
        '--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(meta),
        '\r\n--'+boundary+'\r\nContent-Type: '+prepared.mime+'\r\n\r\n',
        prepared.blob,'\r\n--'+boundary+'--\r\n'
      ]);
      response=await driveFetch(UPLOAD_API+'?uploadType=multipart&supportsAllDrives=true&fields=id,name,parents,size',{
        method:'POST',headers:{'Content-Type':'multipart/related; boundary='+boundary},body
      });
    } else {
      const session=await driveFetch(UPLOAD_API+'?uploadType=resumable&supportsAllDrives=true&fields=id,name,parents,size',{
        method:'POST',headers:{'Content-Type':'application/json; charset=UTF-8','X-Upload-Content-Type':prepared.mime,'X-Upload-Content-Length':String(prepared.blob.size)},body:JSON.stringify(meta)
      });
      const location=session.headers.get('Location');
      if(!session.ok || !location) throw new Error('대용량 업로드 준비 실패 (HTTP '+session.status+')');
      const url=new URL(location);
      if(url.origin!=='https://www.googleapis.com' || !url.pathname.startsWith('/upload/drive/')) throw new Error('Drive 업로드 주소 확인 실패');
      response=await driveFetch(url.href,{method:'PUT',headers:{'Content-Type':prepared.mime},body:prepared.blob});
    }
    if(response.status===409) {
      const existing=await getCreatedPhoto(entry.id,folderId);
      if(existing && Number(existing.size)===prepared.blob.size) return existing;
      throw new Error('중복 업로드 확인 필요');
    }
    const data=await response.json().catch(()=>({}));
    if(!response.ok) throw new Error('Drive 업로드 실패 (HTTP '+response.status+'): '+(data.error?.message || response.statusText));
    if(data.id!==entry.id || !data.parents?.includes(folderId) || Number(data.size)!==prepared.blob.size) throw new Error('업로드 결과 확인 실패. 재시도하여 확인하세요.');
    return data;
  }

  async function uploadSelectedPhotos() {
    if(!isGisAndroid()||uploadBlocked()) return;
    if(!connected() && loadSessionKey()){
      await restorePersistentSession();
      if(!connected() && loadSessionKey()){renderUploadQueue('로그인 유지 서버 연결 실패 · 다시 시도해 주세요.');return;}
    }
    if(!connected() || !hasWriteScope()) {
      renderUploadQueue('Google 승인 후 [Drive 업로드]를 다시 눌러 주세요.');
      requestAuth(false,connected() && !hasWriteScope());
      return;
    }
    uploading=true;
    renderUploadQueue('기존 '+TARGET_FOLDER_NAME+' 폴더 확인 중...');
    let done=0, originalTotal=0, uploadedTotal=0;
    try {
      const folderId=await checkedUploadFolder();
      if(uploadFolderId && uploadFolderId!==folderId) throw new Error('저장 폴더가 달라졌습니다. 사진을 다시 선택해 주세요.');
      uploadFolderId=folderId;
      for(const entry of uploadQueue) {
        if(entry.done) continue;
        entry.status='압축 중...'; renderUploadQueue('사진 처리 중...');
        try {
          const prepared=await compressFieldPhoto(entry.file);
          entry.status=prepared.reason+' · '+formatBytes(entry.file.size)+' → '+formatBytes(prepared.blob.size)+' · 업로드 중';
          renderUploadQueue('Google Drive에 업로드 중...');
          await createFieldPhoto(entry,prepared,folderId);
          entry.done=true;
          done++; originalTotal+=entry.file.size; uploadedTotal+=prepared.blob.size;
          const metadata=prepared.exif ? (prepared.exif.gps?'GPS 유지':prepared.exif.gpsRedacted?'선택 단계 GPS 제거됨':'선택 파일 GPS 없음')+' · '+((prepared.exif.dateTimeOriginal || prepared.exif.dateTimeDigitized || prepared.exif.dateTime)?'촬영일 유지':'촬영일 없음') : '원본 메타데이터 유지/미확인';
          entry.status='완료 · '+formatBytes(entry.file.size)+' → '+formatBytes(prepared.blob.size)+' · '+prepared.reason+' · '+metadata;
        } catch(err) {
          entry.status='실패 · '+(err?.message || String(err));
          if(!connected()) break;
        }
      }
      const remaining=uploadQueue.filter(e=>!e.done).length;
      renderUploadQueue('업로드 '+done+'장 완료'+(done?' · '+formatBytes(originalTotal)+' → '+formatBytes(uploadedTotal):'')+(remaining?' · 미완료 '+remaining+'장 (다시 시도 가능)':''));
      if(done) {
        layerVisible=true;
        if(layerCheckbox) layerCheckbox.checked=true;
        renderLayer();
        // Existing sync may still be loading; wait for it before refreshing the list.
        for(let i=0;syncing && i<100;i++) await new Promise(r=>setTimeout(r,200));
        if(!syncing && connected()) await syncAll();
      }
    } catch(err) {
      renderUploadQueue('업로드 중단: '+(err?.message || String(err)));
    } finally {
      uploading=false;
      if(ui) { renderUploadQueue(ui.uploadStatus.textContent); ui.btnDisconnect.disabled=false; updatePanelHeader(); }
    }
  }

  // ---------------- Lazy image loading ----------------

  function pumpThumbQueue() {
    while (thumbActiveCount < THUMB_CONCURRENCY && thumbQueue.length > 0) {
      const task = thumbQueue.shift();
      thumbActiveCount++;
      task().finally(() => { thumbActiveCount--; pumpThumbQueue(); });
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
    if (fullBlobCache.has(fileId)) return Promise.resolve(fullBlobCache.get(fileId));
    const key = (isThumb ? 't:' : 'f:') + fileId;
    if (thumbInFlight.has(key)) return thumbInFlight.get(key);

    const promise = new Promise((resolve, reject) => {
      const run = async () => {
        try {
          if (!connected()) throw new Error('Google Drive 인증이 필요합니다.');
          const resp = await driveFetch(API + '/files/' + encodeURIComponent(fileId) + '?alt=media&supportsAllDrives=true');
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          const blob = await resp.blob();
          const objUrl = URL.createObjectURL(blob);
          cacheSet(cache, fileId, objUrl, isThumb ? MAX_THUMB_CACHE : MAX_FULL_CACHE);
          resolve(objUrl);
        } catch (err) { reject(err); }
        finally { thumbInFlight.delete(key); }
      };
      if (isThumb) { thumbQueue.push(run); pumpThumbQueue(); }
      else void run();
    });
    thumbInFlight.set(key, promise);
    return promise;
  }

  function attachThumb(img, photo, eager) {
    img.alt = photo.name;
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    if (fullBlobCache.has(photo.id)) { img.src = fullBlobCache.get(photo.id); return; }
    if (thumbBlobCache.has(photo.id)) { img.src = thumbBlobCache.get(photo.id); return; }

    let triedAuth = false;
    const loadAuth = () => {
      if (triedAuth) return;
      triedAuth = true;
      fetchBlobUrl(photo.id, true).then(u => { if (img.isConnected) img.src = u; })
        .catch(() => img.classList.add('gp-thumb-error'));
    };
    img.onerror = loadAuth;

    const trigger = () => {
      if (photo.thumbnailLink) img.src = photo.thumbnailLink;
      else loadAuth();
    };
    if (eager || typeof IntersectionObserver !== 'function') { trigger(); return; }
    if (!thumbObserver) {
      thumbObserver = new IntersectionObserver(entries => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const target = e.target;
          thumbObserver.unobserve(target);
          if (typeof target._gpLoad === 'function') {
            const fn = target._gpLoad; target._gpLoad = null; fn();
          }
        }
      }, { rootMargin: '180px' });
    }
    img._gpLoad = trigger;
    thumbObserver.observe(img);
  }

  // ---------------- Filtered datasets & Leaflet map layer ----------------

  function getFilteredPhotos() {
    return filterRecords(derivedPhotos, activeFilters, p => p.date);
  }

  function getFilteredManuals() {
    return filterRecords(recordsDoc.manualRecords, activeFilters, r => isoToLocalDate(r.createdAt));
  }

  function ensureMapLayer() {
    const map = root.HighwayApp?.map;
    const L = root.L;
    if (!map || !L) return null;
    if (mapRef !== map) {
      if (photoLayer) photoLayer.remove();
      photoLayer = L.layerGroup().addTo(map);
      mapRef = map;
    }
    return photoLayer;
  }

  function renderLayer() {
    const layer = ensureMapLayer();
    const L = root.L;
    if (!layer || !L) return;
    layer.clearLayers();
    const fPhotos = getFilteredPhotos();
    const fManuals = getFilteredManuals();
    currentGroups = groupPhotos(fPhotos);
    if (!layerVisible) return;

    // 1. Photo GPS markers (circles; count badge when grouped by same date + 35m)
    for (const g of currentGroups) {
      const n = g.photos.length;
      const color = categoryColor(g.dominantCategory);
      const size = n > 1 ? (n >= 10 ? 34 : 30) : 24;
      const label = n > 1 ? String(n) : '📷';
      const icon = L.divIcon({
        className: 'gp-photo-marker',
        html: '<span style="display:grid;place-items:center;width:' + size + 'px;height:' + size + 'px;border-radius:9999px;border:2px solid #fff;background:' + color + ';color:#fff;font-size:' + (n > 1 ? 12 : 11) + 'px;font-weight:800;box-shadow:0 2px 6px rgba(0,0,0,.55)">' + label + '</span>',
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2]
      });
      const marker = L.marker([g.lat, g.lng], {
        icon, zIndexOffset: 500, keyboard: true,
        title: (g.date || '촬영일 미확인') + ' · 사진 ' + n + '장 · ' + g.dominantCategory
      });
      marker.on('click', () => {
        if (n === 1) openPhotoDetail(g.photos[0].id);
        else openGroupDetail(g);
      });
      marker.addTo(layer);
    }

    // 2. Manual coordinate pins (distinct rotated diamond shape)
    for (const rec of fManuals) {
      const color = categoryColor(rec.category);
      const icon = L.divIcon({
        className: 'gp-manual-marker',
        html: '<span style="display:grid;place-items:center;width:22px;height:22px;transform:rotate(45deg);border:2px solid #fff;border-radius:4px;background:' + color + ';box-shadow:0 2px 6px rgba(0,0,0,.6)"><span style="transform:rotate(-45deg);color:#fff;font-size:10px;font-weight:900">✦</span></span>',
        iconSize: [22, 22],
        iconAnchor: [11, 11]
      });
      const marker = L.marker([rec.lat, rec.lng], {
        icon, zIndexOffset: 540, keyboard: true,
        title: '직접기록 · ' + rec.category + (rec.memo ? ' · ' + rec.memo : '')
      });
      marker.on('click', () => openManualDetail(rec));
      marker.addTo(layer);
    }
  }

  // ---------------- Map coordinate picker ----------------

  function cancelPickMode() {
    if (cancelMapPick) {
      const fn = cancelMapPick;
      cancelMapPick = null;
      fn();
    }
  }

  function startMapPick(onPicked) {
    const map = root.HighwayApp?.map;
    if (!map) { setStatus('지도가 아직 준비되지 않았습니다.', 'warn'); return; }
    cancelPickMode();
    if (ui) ui.panel.hidden = true;
    const banner = el('div', { className: 'gp-pick-bar' }, document.body);
    el('span', { text: '지도에서 위치를 클릭하세요.' }, banner);
    el('button', { type: 'button', className: 'gp-btn', text: '취소', onclick: () => finish(null) }, banner);

    let done = false;
    function clickHandler(e) { finish(e.latlng); }
    function finish(latlng) {
      if (done) return;
      done = true;
      cancelMapPick = null;
      map.off('click', clickHandler);
      banner.remove();
      if (ui) ui.panel.hidden = false;
      if (latlng && onPicked) onPicked(Number(latlng.lat.toFixed(7)), Number(latlng.lng.toFixed(7)));
    }
    map.on('click', clickHandler);
    cancelMapPick = () => finish(null);
  }

  // ---------------- UI helpers ----------------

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
      #gp-panel[hidden], #gp-lightbox[hidden], #gp-panel [hidden] { display: none !important; }
      #gp-panel {
        position: fixed; right: 12px; top: 64px; bottom: 12px;
        width: min(460px, calc(100vw - 24px)); z-index: 100120;
        background: #0f172a; color: #f1f5f9; border: 1px solid #334155;
        border-radius: 12px; box-shadow: 0 12px 42px rgba(0,0,0,.65);
        display: flex; flex-direction: column; font: 12.5px/1.45 system-ui, -apple-system, sans-serif;
        overflow: hidden;
      }
      @media (max-width: 767px) {
        #gp-panel { left: 6px; right: 6px; top: 8px; bottom: 58px; width: auto; }
      }
      .gp-head {
        display: flex; align-items: center; justify-content: space-between; gap: 6px;
        padding: 10px 12px; border-bottom: 1px solid #1e293b; background: #0b1220;
      }
      .gp-head h2 { margin: 0; font-size: 14px; font-weight: 800; color: #e2e8f0; }
      .gp-body { flex: 1; overflow: auto; padding: 10px 12px; display: grid; gap: 10px; align-content: start; }
      .gp-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
      .gp-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
      .gp-field { display: grid; gap: 3px; }
      .gp-label { font-size: 11px; color: #94a3b8; font-weight: 600; }
      .gp-input, .gp-select, .gp-textarea {
        width: 100%; min-height: 36px; padding: 6px 8px; border-radius: 6px;
        border: 1px solid #334155; background: #020617; color: #f1f5f9; font-size: 12.5px;
      }
      .gp-textarea { min-height: 76px; resize: vertical; }
      .gp-btn {
        min-height: 34px; padding: 6px 10px; border-radius: 6px;
        border: 1px solid #475569; background: #1e293b; color: #f8fafc;
        font-size: 12px; cursor: pointer; white-space: nowrap;
      }
      .gp-btn:hover { background: #334155; }
      .gp-btn.primary { background: #0369a1; border-color: #0284c7; font-weight: 700; }
      .gp-btn.apply { background: #16a34a; border-color: #22c55e; font-weight: 700; width: 100%; min-height: 40px; font-size: 13px; }
      .gp-btn.danger { background: #7f1d1d; border-color: #b91c1c; }
      .gp-btn:disabled { opacity: .45; cursor: not-allowed; }
      .gp-card {
        border: 1px solid #1e293b; border-radius: 8px; background: #111c2e;
        padding: 10px; display: grid; gap: 8px;
      }
      .gp-badge {
        display: inline-block; padding: 2px 7px; border-radius: 9999px;
        font-size: 10.5px; font-weight: 700; color: #fff;
      }
      .gp-meta { font-size: 11px; color: #94a3b8; overflow-wrap: anywhere; }
      .gp-cat-grid { display: flex; flex-wrap: wrap; gap: 5px; }
      .gp-cat-btn {
        display: inline-flex; align-items: center; gap: 4px;
        padding: 6px 9px; border-radius: 9999px; font-size: 11.5px; font-weight: 700;
        border: 2px solid transparent; color: #fff; cursor: pointer; opacity: 0.78;
        transition: transform .08s ease, opacity .1s ease, border-color .1s ease;
      }
      .gp-cat-btn:hover { opacity: 1; }
      .gp-cat-btn.selected {
        opacity: 1; border-color: #fff;
        box-shadow: 0 0 0 2px rgba(255,255,255,.35);
      }
      .gp-preview-box {
        width: 100%; background: #020617; border: 1px solid #334155;
        border-radius: 8px; overflow: hidden; cursor: zoom-in;
        display: grid; place-items: center; min-height: 160px; max-height: 280px;
      }
      .gp-preview-box img { width: 100%; max-height: 280px; object-fit: contain; display: block; }
      .gp-thumb-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(96px, 1fr)); gap: 6px; }
      .gp-thumb-box {
        border: 2px solid #334155; border-radius: 6px; overflow: hidden;
        background: #020617; cursor: pointer;
      }
      .gp-thumb-box.active { border-color: #38bdf8; }
      .gp-thumb-box img { width: 100%; height: 74px; object-fit: cover; display: block; }
      .gp-thumb-box img.gp-thumb-error { opacity: .35; }
      .gp-thumb-cap { padding: 3px 4px; font-size: 10px; color: #cbd5e1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .gp-list-row {
        display: grid; grid-template-columns: 1fr auto; gap: 6px; align-items: center;
        padding: 8px; border: 1px solid #1e293b; border-radius: 7px; background: #0b1220; cursor: pointer;
      }
      .gp-list-row:hover { border-color: #38bdf8; }
      .gp-pick-bar {
        position: fixed; top: 64px; left: 50%; transform: translateX(-50%); z-index: 100220;
        background: #0f172a; color: #fff; border: 2px solid #38bdf8; border-radius: 10px;
        padding: 8px 12px; display: flex; align-items: center; gap: 10px; box-shadow: 0 8px 28px rgba(0,0,0,.6);
      }
      #gp-lightbox {
        position: fixed; inset: 0; z-index: 100250; background: rgba(2,6,23,.95);
        display: flex; flex-direction: column; color: #f8fafc;
      }
      .gp-lb-top, .gp-lb-bot {
        display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
        padding: 10px 14px; font-size: 12px;
      }
      .gp-lb-top { border-bottom: 1px solid #1e293b; }
      .gp-lb-bot { border-top: 1px solid #1e293b; }
      .gp-lb-stage {
        flex: 1; overflow: auto; display: grid; place-items: center; padding: 10px;
        touch-action: pan-x pan-y pinch-zoom; -webkit-overflow-scrolling: touch;
      }
      .gp-lb-stage img { max-width: 100%; max-height: 100%; object-fit: contain; cursor: zoom-in; }
      .gp-lb-stage img.zoomed { max-width: none; max-height: none; width: 180%; cursor: zoom-out; }
    `;
  }

  function buildCategorySelector(initialKey, onChange) {
    let selected = normalizeCategory(initialKey);
    const wrap = el('div', { className: 'gp-cat-grid', role: 'radiogroup', 'aria-label': '분류 선택' });
    const btns = [];
    const render = () => {
      for (const { item, btn } of btns) {
        const isSel = item.key === selected;
        btn.classList.toggle('selected', isSel);
        btn.setAttribute('aria-checked', isSel ? 'true' : 'false');
        btn.textContent = (isSel ? '✓ ' : '') + item.key;
      }
    };
    for (const item of CATEGORY_LIST) {
      const btn = el('button', {
        type: 'button',
        className: 'gp-cat-btn',
        style: 'background:' + item.color,
        role: 'radio',
        onclick: () => {
          selected = item.key;
          render();
          if (onChange) onChange(selected);
        }
      }, wrap);
      btns.push({ item, btn });
    }
    render();
    return { el: wrap, getValue: () => selected };
  }

  // ---------------- Lightbox ----------------

  function openLightbox(photos, index) {
    if (!photos.length) return;
    if (!ui) installPanel();
    lightboxState = { photos, index: Math.max(0, Math.min(index, photos.length - 1)), zoomed: false, reqToken: 0 };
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
      p.date ? ('촬영: ' + p.date + (p.time ? ' ' + p.time : '')) : '촬영일 미확인',
      isValidPos(p) ? (p.lat.toFixed(6) + ', ' + p.lng.toFixed(6)) : 'GPS 없음',
      p.category,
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

  // ---------------- Detail Views ----------------

  function openPhotoDetail(photoId) {
    installPanel();
    ui.panel.hidden = false;
    activePhotoId = photoId;
    activeGroup = null;
    viewMode = 'photo';
    updatePanelHeader();
    renderPhotoEditorCard(derivedPhotos.find(p => p.id === photoId), null);
  }

  function openGroupDetail(group) {
    installPanel();
    ui.panel.hidden = false;
    activeGroup = group;
    activePhotoId = group.photos[0]?.id || null;
    viewMode = 'group';
    updatePanelHeader();
    renderGroupView(group);
  }

  function openManualDetail(existing) {
    installPanel();
    ui.panel.hidden = false;
    activeGroup = null;
    activePhotoId = null;
    const isNew = !existing;
    const center = root.HighwayApp?.map?.getCenter();
    activeManualDraft = existing
      ? { ...existing, isNew: false }
      : {
          id: makeUuid(),
          category: '미분류',
          lat: center ? Number(center.lat.toFixed(7)) : '',
          lng: center ? Number(center.lng.toFixed(7)) : '',
          memo: '',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          isNew: true
        };
    viewMode = 'manual-edit';
    updatePanelHeader();
    renderManualEditorCard(activeManualDraft);
  }

  function showListView() {
    viewMode = 'list';
    activeGroup = null;
    activePhotoId = null;
    activeManualDraft = null;
    if (ui) {
      ui.detail.replaceChildren();
      ui.searchSection.hidden = false;
      ui.list.hidden = false;
      renderList();
      updatePanelHeader();
    }
  }

  // Renders individual photo detail in the EXACT requested order:
  // 1) Preview/Zoom, 2) Filename, 3) Capture time, 4) Lat input, 5) Lng input, 6) Category color buttons, 7) Memo, 8) Apply button
  function renderPhotoEditorCard(photo, groupPhotosList) {
    if (!ui || !photo) return;
    ui.searchSection.hidden = true;
    ui.list.hidden = true;
    if (!groupPhotosList) ui.detail.replaceChildren();

    const card = el('div', { className: 'gp-card' }, ui.detail);
    const navRow = el('div', { className: 'gp-row', style: 'justify-content:space-between' }, card);
    el('strong', { text: '사진 상세정보', style: 'font-size:13px' }, navRow);
    el('button', { type: 'button', className: 'gp-btn', text: '← 목록', onclick: showListView }, navRow);

    // 1. 사진 미리보기 및 원본 확대
    const listForLb = groupPhotosList || [photo];
    const lbIdx = Math.max(0, listForLb.findIndex(x => x.id === photo.id));
    const previewWrap = el('div', { className: 'gp-preview-box', title: '클릭하여 원본 확대', onclick: () => openLightbox(listForLb, lbIdx) }, card);
    const img = el('img', {}, previewWrap);
    attachThumb(img, photo, true);
    const zoomRow = el('div', { className: 'gp-row', style: 'justify-content:space-between' }, card);
    el('span', { className: 'gp-meta', text: '미리보기 클릭 시 원본 확대 (' + formatBytes(photo.size) + (photo.width && photo.height ? ', ' + photo.width + '×' + photo.height : '') + ')' }, zoomRow);
    el('button', { type: 'button', className: 'gp-btn', text: '원본 확대', onclick: () => openLightbox(listForLb, lbIdx) }, zoomRow);

    // 2. 파일명
    const nameField = el('div', { className: 'gp-field' }, card);
    el('span', { className: 'gp-label', text: '파일명' }, nameField);
    el('div', { text: photo.name, style: 'font-weight:700;overflow-wrap:anywhere' }, nameField);

    // 3. 실제 촬영일시
    const dateField = el('div', { className: 'gp-field' }, card);
    el('span', { className: 'gp-label', text: '실제 촬영일시' }, dateField);
    el('div', {
      text: photo.date ? (photo.date + (photo.time ? ' ' + photo.time : '') + (photo.offset ? ' ' + photo.offset : '') + ' [' + photo.dateSource + ']') : '촬영일시 미확인'
    }, dateField);

    // 4. 위도 입력칸 & 5. 경도 입력칸
    const latField = el('div', { className: 'gp-field' }, card);
    el('label', { className: 'gp-label', for: 'gp-ed-lat', text: '위도 (표시 좌표)' }, latField);
    const latInput = el('input', {
      id: 'gp-ed-lat', type: 'text', inputmode: 'decimal', className: 'gp-input',
      value: photo.lat != null ? String(photo.lat) : ''
    }, latField);

    const lngField = el('div', { className: 'gp-field' }, card);
    el('label', { className: 'gp-label', for: 'gp-ed-lng', text: '경도 (표시 좌표)' }, lngField);
    const lngInput = el('input', {
      id: 'gp-ed-lng', type: 'text', inputmode: 'decimal', className: 'gp-input',
      value: photo.lng != null ? String(photo.lng) : ''
    }, lngField);

    const hasOrig = isValidPos({ lat: photo.origLat, lng: photo.origLng });
    const coordHelp = el('div', { className: 'gp-row', style: 'justify-content:space-between' }, card);
    el('span', {
      className: 'gp-meta',
      text: hasOrig
        ? ('원본 EXIF/API 좌표: ' + photo.origLat.toFixed(6) + ', ' + photo.origLng.toFixed(6) + (photo.overrideLocation ? ' (수정됨)' : ''))
        : '원본 GPS 좌표 없음 (직접 입력 가능)'
    }, coordHelp);
    el('button', {
      type: 'button', className: 'gp-btn', text: '지도에서 선택',
      onclick: () => startMapPick((lat, lng) => { latInput.value = String(lat); lngInput.value = String(lng); })
    }, coordHelp);
    if (hasOrig && photo.overrideLocation) {
      el('button', {
        type: 'button', className: 'gp-btn', text: '원본 복원',
        onclick: () => { latInput.value = String(photo.origLat); lngInput.value = String(photo.origLng); }
      }, coordHelp);
    }

    // 6. 색상별 분류 선택 버튼 (click stages draft only; saved on Apply)
    const catField = el('div', { className: 'gp-field' }, card);
    el('span', { className: 'gp-label', text: '분류 선택 (적용 버튼 클릭 시 저장)' }, catField);
    const catSelector = buildCategorySelector(photo.category);
    catField.appendChild(catSelector.el);

    // 7. 메모 입력칸
    const memoField = el('div', { className: 'gp-field' }, card);
    el('label', { className: 'gp-label', for: 'gp-ed-memo', text: '메모' }, memoField);
    const memoInput = el('textarea', {
      id: 'gp-ed-memo', className: 'gp-textarea', placeholder: '현장 확인 내용 입력'
    }, memoField);
    memoInput.value = photo.memo || '';

    // 8. 적용 버튼 + save status
    const saveStatus = el('div', { className: 'gp-meta', role: 'status', text: '' }, card);
    const applyBtn = el('button', { type: 'button', className: 'gp-btn apply', text: '적용' }, card);
    applyBtn.onclick = async () => {
      const latTrim = latInput.value.trim();
      const lngTrim = lngInput.value.trim();
      let overrideLocation = null;

      if (latTrim || lngTrim) {
        const parsed = parseCoordInput(latTrim, lngTrim);
        if (!parsed.ok) {
          saveStatus.textContent = parsed.error;
          saveStatus.style.color = '#f87171';
          return;
        }
        if (hasOrig && Math.abs(parsed.lat - photo.origLat) < 1e-7 && Math.abs(parsed.lng - photo.origLng) < 1e-7) {
          overrideLocation = null;
        } else {
          overrideLocation = { lat: parsed.lat, lng: parsed.lng };
        }
      }

      const patch = emptyRecordsDoc();
      patch.photos[photo.id] = {
        category: catSelector.getValue(),
        memo: memoInput.value.trim(),
        overrideLocation,
        updatedAt: new Date().toISOString()
      };

      applyBtn.disabled = true;
      const ok = await persistPatch(patch, (msg, tone) => {
        saveStatus.textContent = msg;
        saveStatus.style.color = tone === 'ok' ? '#4ade80' : (tone === 'err' ? '#f87171' : '#fbbf24');
      });
      applyBtn.disabled = false;
      if (ok && overrideLocation && root.HighwayApp?.map) {
        root.HighwayApp.map.panTo([overrideLocation.lat, overrideLocation.lng]);
      }
    };
  }

  function renderGroupView(group) {
    if (!ui || !group) return;
    ui.searchSection.hidden = true;
    ui.list.hidden = true;
    ui.detail.replaceChildren();

    const stripCard = el('div', { className: 'gp-card' }, ui.detail);
    const top = el('div', { className: 'gp-row', style: 'justify-content:space-between' }, stripCard);
    el('strong', { text: (group.date || '촬영일 미확인') + ' · 그룹 사진 ' + group.photos.length + '장' }, top);
    el('button', { type: 'button', className: 'gp-btn', text: '← 목록', onclick: showListView }, top);

    const grid = el('div', { className: 'gp-thumb-grid' }, stripCard);
    for (const p of group.photos) {
      const latest = derivedPhotos.find(x => x.id === p.id) || p;
      const box = el('div', {
        className: 'gp-thumb-box' + (latest.id === activePhotoId ? ' active' : ''),
        style: 'border-top: 4px solid ' + categoryColor(latest.category),
        onclick: () => {
          activePhotoId = latest.id;
          renderGroupView({ ...group, photos: group.photos.map(x => derivedPhotos.find(y => y.id === x.id) || x) });
        }
      }, grid);
      const img = el('img', {}, box);
      attachThumb(img, latest, true);
      el('div', { className: 'gp-thumb-cap', text: latest.time || latest.name }, box);
    }

    const active = derivedPhotos.find(x => x.id === activePhotoId) || group.photos[0];
    if (active) renderPhotoEditorCard(active, group.photos.map(x => derivedPhotos.find(y => y.id === x.id) || x));
  }

  function renderManualEditorCard(draft) {
    if (!ui || !draft) return;
    ui.searchSection.hidden = true;
    ui.list.hidden = true;
    ui.detail.replaceChildren();

    const card = el('div', { className: 'gp-card' }, ui.detail);
    const top = el('div', { className: 'gp-row', style: 'justify-content:space-between' }, card);
    el('strong', { text: draft.isNew ? '좌표 직접 등록' : '직접 등록 기록 수정' }, top);
    el('button', { type: 'button', className: 'gp-btn', text: '← 목록', onclick: showListView }, top);

    if (!draft.isNew) {
      el('div', {
        className: 'gp-meta',
        text: '등록: ' + isoToLocalDisplay(draft.createdAt) + ' · 수정: ' + isoToLocalDisplay(draft.updatedAt)
      }, card);
    }

    const latField = el('div', { className: 'gp-field' }, card);
    el('label', { className: 'gp-label', for: 'gp-man-lat', text: '위도' }, latField);
    const latInput = el('input', {
      id: 'gp-man-lat', type: 'text', inputmode: 'decimal', className: 'gp-input',
      placeholder: '예: 37.470000', value: draft.lat !== '' ? String(draft.lat) : ''
    }, latField);

    const lngField = el('div', { className: 'gp-field' }, card);
    el('label', { className: 'gp-label', for: 'gp-man-lng', text: '경도' }, lngField);
    const lngInput = el('input', {
      id: 'gp-man-lng', type: 'text', inputmode: 'decimal', className: 'gp-input',
      placeholder: '예: 127.120000', value: draft.lng !== '' ? String(draft.lng) : ''
    }, lngField);

    const pickRow = el('div', { className: 'gp-row' }, card);
    el('button', {
      type: 'button', className: 'gp-btn', text: '📍 지도에서 위치 선택',
      onclick: () => {
        draft.lat = latInput.value;
        draft.lng = lngInput.value;
        startMapPick((lat, lng) => {
          draft.lat = lat; draft.lng = lng;
          latInput.value = String(lat);
          lngInput.value = String(lng);
        });
      }
    }, pickRow);

    const catField = el('div', { className: 'gp-field' }, card);
    el('span', { className: 'gp-label', text: '분류 선택' }, catField);
    const catSelector = buildCategorySelector(draft.category);
    catField.appendChild(catSelector.el);

    const memoField = el('div', { className: 'gp-field' }, card);
    el('label', { className: 'gp-label', for: 'gp-man-memo', text: '메모' }, memoField);
    const memoInput = el('textarea', {
      id: 'gp-man-memo', className: 'gp-textarea', placeholder: '현장 기록 내용 입력'
    }, memoField);
    memoInput.value = draft.memo || '';

    const saveStatus = el('div', { className: 'gp-meta', role: 'status', text: '' }, card);
    const applyBtn = el('button', { type: 'button', className: 'gp-btn apply', text: '적용' }, card);
    applyBtn.onclick = async () => {
      const parsed = parseCoordInput(latInput.value, lngInput.value);
      if (!parsed.ok) {
        saveStatus.textContent = parsed.error;
        saveStatus.style.color = '#f87171';
        return;
      }
      const now = new Date().toISOString();
      const record = {
        id: draft.id,
        category: catSelector.getValue(),
        lat: parsed.lat,
        lng: parsed.lng,
        memo: memoInput.value.trim(),
        createdAt: draft.createdAt || now,
        updatedAt: now
      };
      const patch = emptyRecordsDoc();
      patch.manualRecords = [record];

      applyBtn.disabled = true;
      const ok = await persistPatch(patch, (msg, tone) => {
        saveStatus.textContent = msg;
        saveStatus.style.color = tone === 'ok' ? '#4ade80' : (tone === 'err' ? '#f87171' : '#fbbf24');
      });
      applyBtn.disabled = false;
      if (ok) {
        draft.isNew = false;
        draft.createdAt = record.createdAt;
        draft.updatedAt = record.updatedAt;
        if (root.HighwayApp?.map) root.HighwayApp.map.panTo([record.lat, record.lng]);
      }
    };

    if (!draft.isNew) {
      el('button', {
        type: 'button', className: 'gp-btn danger', text: '이 기록 삭제',
        onclick: async () => {
          if (!root.confirm('직접 등록한 좌표 기록을 삭제할까요?')) return;
          const patch = emptyRecordsDoc();
          patch.deletedManualIds[draft.id] = new Date().toISOString();
          const ok = await persistPatch(patch, (msg, tone) => {
            saveStatus.textContent = msg;
            saveStatus.style.color = tone === 'ok' ? '#4ade80' : (tone === 'err' ? '#f87171' : '#fbbf24');
          });
          if (ok) showListView();
        }
      }, card);
    }
  }

  // ---------------- List View ----------------

  function renderList() {
    if (!ui) return;
    ui.list.replaceChildren();
    const fPhotos = getFilteredPhotos();
    const fManuals = getFilteredManuals();

    // Legacy localStorage migration banner (shown only if old unmigrated records exist)
    if (legacyMigrationData) {
      const count = Object.keys(legacyMigrationData).length;
      const mig = el('div', { className: 'gp-card', style: 'border-color:#f59e0b' }, ui.list);
      el('div', { className: 'gp-meta', style: 'color:#fde68a', text: '기존 브라우저에 저장된 분류·메모 ' + count + '건이 있습니다. Drive 공통 파일로 이전할 수 있습니다.' }, mig);
      const row = el('div', { className: 'gp-row' }, mig);
      el('button', {
        type: 'button', className: 'gp-btn primary', text: 'Drive로 이전',
        onclick: async () => {
          const patch = emptyRecordsDoc();
          patch.photos = legacyMigrationData;
          const ok = await persistPatch(patch);
          if (ok) { clearLegacyMigration(); renderList(); }
        }
      }, row);
      el('button', {
        type: 'button', className: 'gp-btn', text: '무시',
        onclick: () => { clearLegacyMigration(); renderList(); }
      }, row);
    }

    if (!fPhotos.length && !fManuals.length) {
      el('div', {
        className: 'gp-meta',
        text: (derivedPhotos.length || recordsDoc.manualRecords.length)
          ? '검색 조건에 맞는 기록이 없습니다.'
          : (connected() ? '표시할 현장 기록이 없습니다.' : '현장사진 레이어 체크 또는 [Google 승인] 후 조회됩니다.')
      }, ui.list);
      return;
    }

    // Manual coordinate records section
    if (fManuals.length) {
      el('div', { className: 'gp-label', text: '직접 등록 기록 (' + fManuals.length + '건)' }, ui.list);
      for (const rec of fManuals) {
        const row = el('div', {
          className: 'gp-list-row',
          onclick: () => {
            root.HighwayApp?.map?.setView([rec.lat, rec.lng], Math.max(root.HighwayApp.map.getZoom(), 16));
            openManualDetail(rec);
          }
        }, ui.list);
        const left = el('div', {}, row);
        el('div', { text: '✦ ' + (isoToLocalDate(rec.createdAt) || '') + ' · ' + (rec.memo || '메모 없음'), style: 'font-weight:700;font-size:12px' }, left);
        el('div', { className: 'gp-meta', text: rec.lat.toFixed(5) + ', ' + rec.lng.toFixed(5) }, left);
        el('span', { className: 'gp-badge', style: 'background:' + categoryColor(rec.category), text: rec.category }, row);
      }
    }

    // Photo groups section
    if (fPhotos.length) {
      el('div', { className: 'gp-label', style: 'margin-top:4px', text: '사진 기록 (' + fPhotos.length + '장 · ' + currentGroups.length + '그룹)' }, ui.list);
      for (const g of orderPhotoGroupsNewestFirst(currentGroups).slice(0, listLimit)) {
        const row = el('div', {
          className: 'gp-list-row',
          onclick: () => {
            root.HighwayApp?.map?.setView([g.lat, g.lng], Math.max(root.HighwayApp.map.getZoom(), 16));
            if (g.photos.length === 1) openPhotoDetail(g.photos[0].id);
            else openGroupDetail(g);
          }
        }, ui.list);
        const left = el('div', {}, row);
        el('div', { text: '📷 ' + (g.date || '촬영일 미확인') + ' · ' + g.photos.length + '장', style: 'font-weight:700;font-size:12px' }, left);
        const firstMemo = g.photos.find(x => x.memo)?.memo || '';
        el('div', {
          className: 'gp-meta',
          text: [firstMemo || (g.lat.toFixed(5) + ', ' + g.lng.toFixed(5)), g.hasDuplicate ? '중복 의심' : ''].filter(Boolean).join(' · ')
        }, left);
        el('span', { className: 'gp-badge', style: 'background:' + categoryColor(g.dominantCategory), text: g.dominantCategory }, row);
      }
      if (currentGroups.length > listLimit) {
        el('button', {
          type: 'button', className: 'gp-btn', text: '더 보기 (' + (currentGroups.length - listLimit) + '개 그룹)',
          onclick: () => { listLimit += 80; renderList(); }
        }, ui.list);
      }

      const noGps = fPhotos.filter(p => !isValidPos(p));
      if (noGps.length) {
        el('div', { className: 'gp-label', style: 'margin-top:4px', text: 'GPS 없는 사진 (' + noGps.length + '장 — 클릭하여 좌표 입력)' }, ui.list);
        for (const p of noGps.slice(0, 30)) {
          const row = el('div', { className: 'gp-list-row', onclick: () => openPhotoDetail(p.id) }, ui.list);
          const left = el('div', {}, row);
          el('div', { text: p.name, style: 'font-weight:600;font-size:12px;overflow-wrap:anywhere' }, left);
          el('div', { className: 'gp-meta', text: p.date || '촬영일 미확인' }, left);
          el('span', { className: 'gp-badge', style: 'background:' + categoryColor(p.category), text: p.category }, row);
        }
      }
    }
  }

  function updatePanelHeader() {
    if (!ui) return;
    const isConn = connected();
    const needWrite = isConn && !hasWriteScope();
    ui.btnAuth.hidden = isGisAndroid() || (isConn && !needsUserApproval && !needWrite);
    ui.pairing?.refresh();
    ui.btnAuth.textContent = needWrite ? '저장 권한 승인' : (isConn ? '계정 변경' : 'Google 승인');
    ui.btnSync.disabled = uploading || syncing || authPending || !isConn;
    if(ui.uploadGo) ui.uploadGo.disabled = uploadBlocked();
    ui.btnAdd.disabled = saving;
    ui.btnDisconnect.hidden = !isConn;
    ui.stats.textContent = '사진 ' + getFilteredPhotos().length + '장 · 직접기록 ' + getFilteredManuals().length + '건' +
      (hasDirtyPending ? ' · 미저장 변경 있음' : '') + (sessionReady ? ' · 로그인 유지' : '');
  }

  function installPanel() {
    if (ui) return;
    injectStyles();
    const panel = el('aside', { id: 'gp-panel', hidden: true, 'aria-label': '현장사진 및 좌표 기록' }, document.body);
    const head = el('div', { className: 'gp-head' }, panel);
    el('h2', { text: '현장사진 · 좌표 기록' }, head);
    el('button', { type: 'button', className: 'gp-btn', text: '닫기', onclick: () => { cancelPickMode(); panel.hidden = true; } }, head);

    const body = el('div', { className: 'gp-body' }, panel);
    const status = el('div', { className: 'gp-meta', role: 'status', text: lastStatusMsg }, body);

    const topBar = el('div', { className: 'gp-row' }, body);
    const btnAdd = el('button', { type: 'button', className: 'gp-btn primary', text: '+ 기록 추가', onclick: () => openManualDetail(null) }, topBar);
    const btnSync = el('button', { type: 'button', className: 'gp-btn', text: '새로고침', onclick: () => void syncAll() }, topBar);
    const btnAuth = el('button', {
      type: 'button', className: 'gp-btn primary', text: 'Google 승인',
      onclick: () => requestAuth(false, connected() && !hasWriteScope())
    }, topBar);
    const btnDisconnect = el('button', { type: 'button', className: 'gp-btn danger', text: '연결 해제', onclick: () => disconnect() }, topBar);

    const pairing=isGisAndroid()?makePairingPanel(body):null;

    // Mobile-friendly multi-select; upload starts only on the explicit Drive upload button.
    const uploadCard = el('div', {className:'gp-card'}, body);
    const webApp=!isGisAndroid();
    if(!webApp){
      el('strong', {text:'📷 현장사진 업로드'}, uploadCard);
      el('div', {className:'gp-meta',text:'저장 폴더: GIS_현장기록 · JPEG 약 100KB 목표 자동 압축 · GPS/촬영일 보존'},uploadCard);
    }
    el('strong', {text:webApp?'📷 현장사진 원본접수':'Drive 원본접수'}, uploadCard);
    el('div',{className:'gp-meta',text:'삼성 내 파일 → DCIM/Camera → 복사 → Google Drive → GIS_현장기록/원본접수. GIS를 열면 서버에서 GPS·촬영일을 보존하며 100KB 이하로 자동 등록합니다.'},uploadCard);
    inboxRunEl=el('button',{type:'button',className:webApp?'gp-btn primary':'gp-btn',text:'지금 처리',onclick:()=>void runInbox(true)},uploadCard);
    inboxStatusEl=el('div',{className:'gp-meta',role:'status','aria-live':'polite'},uploadCard);
    inboxBrowserEl=el('button',{type:'button',className:'gp-btn',text:'브라우저 압축 (원본 다운로드)',hidden:true,onclick:()=>void runInbox(true,'browser')},uploadCard);
    setInboxState(inboxState);

    // Native APK compatibility only. Ordinary web pages never create picker controls.
    let legacy={};
    if(!webApp){
      const legacyUploadCard=uploadCard;
    // Both images and ZIPs are supported here; standard mixed file selection also lets
    // Android offer its general Documents/Recent UI instead of the image-only picker.
    const canChooseDocument=!isGisAndroid() && root.isSecureContext===true && typeof root.showOpenFilePicker==='function';
    const uploadInput=el('input',{type:'file',accept:isGisAndroid()?'image/*,.heic,.heif':'image/*,application/zip,application/x-zip-compressed,.zip,.heic,.heif',multiple:true,hidden:true,'aria-label':'원본 파일 선택'},legacyUploadCard);
    const galleryInput=el('input',{type:'file',accept:'image/*,.heic,.heif',multiple:true,hidden:true,'aria-label':'갤러리 사진 선택'},legacyUploadCard);
    el('div',{className:'gp-meta',text:isGisAndroid()?'현장 GIS 앱: 원본 파일 선택 → 사진 및 미디어 위치 접근 허용 → GPS 원본 사진 선택. 사진 GPS 확인 후 압축·업로드합니다.':(canChooseDocument?'기존 사진: 기기 파일 열기 → 내장 저장공간 → DCIM → Camera에서 선택하세요. 최근 항목 대신 실제 사진 폴더를 여세요. 위치 포함 여부를 업로드 전에 확인합니다.':'브라우저가 기기 문서 선택을 지원하지 않습니다. 파일 또는 갤러리로 선택하면 업로드 전에 GPS를 확인합니다.')},legacyUploadCard);
    const zipInput=el('input',{type:'file',accept:'.zip,application/zip,application/x-zip-compressed',hidden:true,'aria-label':'원본 ZIP 파일 선택'},legacyUploadCard);
    const cameraInput=el('input',{type:'file',accept:'image/*',capture:'environment',hidden:true,'aria-label':'현장 즉시 촬영 파일'},legacyUploadCard);
    const uploadRow=el('div',{className:'gp-row'},legacyUploadCard);
    const documentPick=el('button',{type:'button',className:'gp-btn primary',text:'기기 파일 열기',hidden:!canChooseDocument,onclick:()=>void chooseDeviceDocuments()},uploadRow);
    const uploadPick=el('button',{type:'button',className:canChooseDocument?'gp-btn':'gp-btn primary',text:canChooseDocument?'기존 파일 선택':'원본 파일 선택',onclick:()=>uploadInput.click()},uploadRow);
    const galleryPick=el('button',{type:'button',className:'gp-btn',text:'갤러리 선택',hidden:isGisAndroid(),onclick:()=>galleryInput.click()},uploadRow);
    const cameraPick=el('button',{type:'button',className:'gp-btn',text:'현장에서 촬영',hidden:isGisAndroid(),onclick:()=>cameraInput.click()},uploadRow);
    const zipPick=el('button',{type:'button',className:'gp-btn',text:'원본 ZIP 선택',onclick:()=>zipInput.click()},uploadRow);
    const uploadGo=el('button',{type:'button',className:'gp-btn primary',text:'Drive 업로드',disabled:true,onclick:()=>void uploadSelectedPhotos()},uploadRow);
    const uploadClear=el('button',{type:'button',className:'gp-btn',text:'선택 초기화',onclick:()=>{uploadQueue=[];uploadFolderId='';uploadInput.value='';galleryInput.value='';zipInput.value='';cameraInput.value='';if(ui)ui.allowMissingGps.checked=false;renderUploadQueue();}},uploadRow);
    const gpsWarning=el('div',{className:'gp-card',hidden:true},legacyUploadCard);
    el('div',{className:'gp-meta',text:'선택된 파일에서 촬영 위치를 확인할 수 없습니다. 기기 파일 열기가 보이면 내장 저장공간 → DCIM → Camera에서 같은 사진을 선택해 보세요. 같은 사진의 GPS가 계속 없으면 웹 공유 또는 위치가 포함된 원본 ZIP을 사용할 수 있습니다. 촬영 위치를 임의로 만들지 않습니다.'},gpsWarning);
    const missingLabel=el('label',{className:'gp-row'},gpsWarning);
    const allowMissingGps=el('input',{type:'checkbox','aria-label':'GPS 누락 사진도 업로드 허용'},missingLabel);
    el('span',{text:'GPS 누락 사진도 업로드 허용'},missingLabel);
    allowMissingGps.addEventListener('change',()=>{if(ui)ui.uploadGo.disabled=uploadBlocked();});
    const uploadStatus=el('div',{className:'gp-meta',role:'status','aria-live':'polite',text:'사진 여러 장을 한 번에 선택할 수 있습니다.'},legacyUploadCard);
    const uploadList=el('div',{style:'display:grid;gap:4px;max-height:140px;overflow:auto'},legacyUploadCard);
    async function chooseDeviceDocuments() {
      if(uploading||checkingUploads||!canChooseDocument)return;
      // Called on the initiating click: no preliminary await or automatic fallback chooser.
      // No directory permission, saved handles, write access or location requests.
      checkingUploads=true;let files, message='';
      try{
        const selection=root.showOpenFilePicker({multiple:true,id:'gis-field-photos',startIn:'pictures'});
        renderUploadQueue('기기 파일에서 사진을 선택하세요.');
        const handles=await selection;
        if(handles.length>250)throw new RangeError();
        files=[];
        for(const handle of handles)files.push(await handle.getFile());
      }catch(e){
        message=e?.name==='AbortError'?'파일 선택을 취소했습니다.':e instanceof RangeError?'한 번에 사진 250장 이하로 선택해 주세요.':'이 브라우저 또는 파일 공급자가 열지 못했습니다. 기존 파일 선택을 사용하세요.';
      }finally{checkingUploads=false;}
      if(files?.length&&!message)await chooseOriginalInputs(files);
      else renderUploadQueue(message||'선택한 파일이 없습니다.');
    }
    async function chooseOriginalInputs(files) {
      if(uploading||checkingUploads||!files.length)return;
      checkingUploads=true;renderUploadQueue('원본 파일 확인 중...');
      try{
        const images=[];
        for(const file of files){
          if(/\.zip$/i.test(file.name)||/^(?:application\/zip|application\/x-zip-compressed)$/i.test(file.type))images.push(...await unzipFieldPhotos(file));
          else if(/^image\//i.test(file.type)||/\.(jpe?g|png|webp|heic|heif|gif|bmp|tiff?|avif)$/i.test(file.name)) images.push(file);
          else throw Error('사진 또는 ZIP 파일만 선택해 주세요.');
          if(images.length>250)throw Error('한 번에 사진 250장 이하로 선택해 주세요.');
        }
        checkingUploads=false;await setUploadFiles(images);
      }catch(e){checkingUploads=false;renderUploadQueue('원본 파일 선택 실패: '+(e?.message||String(e)));}
    }
    uploadInput.addEventListener('change',()=>{
      const files=Array.from(uploadInput.files||[]);uploadInput.value='';
      void chooseOriginalInputs(files);
    });
    galleryInput.addEventListener('change',()=>{
      const files=Array.from(galleryInput.files||[]);galleryInput.value='';
      if(files.length)void setUploadFiles(files);
    });
    cameraInput.addEventListener('change',()=>{
      const files=Array.from(cameraInput.files||[]);cameraInput.value='';if(files.length)void setUploadFiles(files);
    });
    zipInput.addEventListener('change',async()=>{
      if(uploading||checkingUploads)return;
      const archive=zipInput.files?.[0];zipInput.value='';if(!archive)return;
      checkingUploads=true;renderUploadQueue('원본 ZIP 읽는 중 (기기 내부에서만 처리)...');
      try{const files=await unzipFieldPhotos(archive);checkingUploads=false;await setUploadFiles(files);}
      catch(e){checkingUploads=false;renderUploadQueue('ZIP 읽기 실패: '+(e?.message||String(e)));}
    });

      legacy={uploadInput,uploadPick,documentPick,galleryInput,galleryPick,cameraInput,cameraPick,zipPick,uploadGo,uploadClear,uploadStatus,uploadList,gpsWarning,allowMissingGps};
    }

    // Simplified Search UI ONLY: memo, dateFrom, dateTo, category, search button, reset button.
    const searchSection = el('div', { className: 'gp-card' }, body);
    const memoSearch = el('input', { type: 'search', className: 'gp-input', placeholder: '메모 내용 검색', 'aria-label': '메모 내용 검색' }, searchSection);
    const dateGrid = el('div', { className: 'gp-grid2' }, searchSection);
    const dateFrom = el('input', { type: 'date', className: 'gp-input', 'aria-label': '시작 날짜' }, dateGrid);
    const dateTo = el('input', { type: 'date', className: 'gp-input', 'aria-label': '종료 날짜' }, dateGrid);
    const catSelect = el('select', { className: 'gp-select', 'aria-label': '분류 선택' }, searchSection);
    el('option', { value: '', text: '전체 분류' }, catSelect);
    for (const item of CATEGORY_LIST) el('option', { value: item.key, text: item.key }, catSelect);

    const btnGrid = el('div', { className: 'gp-grid2' }, searchSection);
    const applySearch = () => {
      activeFilters = {
        memo: memoSearch.value.trim(),
        dateFrom: dateFrom.value,
        dateTo: dateTo.value,
        category: catSelect.value
      };
      listLimit = 80;
      renderLayer();
      updatePanelHeader();
      renderList();
    };
    el('button', { type: 'button', className: 'gp-btn primary', text: '검색', onclick: applySearch }, btnGrid);
    el('button', {
      type: 'button', className: 'gp-btn', text: '초기화',
      onclick: () => {
        memoSearch.value = ''; dateFrom.value = ''; dateTo.value = ''; catSelect.value = '';
        applySearch();
      }
    }, btnGrid);
    memoSearch.addEventListener('keydown', e => { if (e.key === 'Enter') applySearch(); });

    const stats = el('div', { className: 'gp-meta', style: 'color:#7dd3fc;font-weight:700', text: '사진 0장 · 직접기록 0건' }, body);
    const detail = el('div', {}, body);
    const list = el('div', { style: 'display:grid;gap:6px' }, body);

    // Lightbox
    const lightbox = el('div', { id: 'gp-lightbox', hidden: true, role: 'dialog', 'aria-modal': 'true', 'aria-label': '원본 사진 확대 보기' }, document.body);
    const lbTop = el('div', { className: 'gp-lb-top' }, lightbox);
    const lbTitle = el('strong', { text: '' }, lbTop);
    const lbTopBtns = el('div', { className: 'gp-row' }, lbTop);
    const lbStatus = el('span', { className: 'gp-meta', text: '' }, lbTopBtns);
    el('button', { type: 'button', className: 'gp-btn', text: '닫기 (Esc)', onclick: closeLightbox }, lbTopBtns);
    const lbStage = el('div', { className: 'gp-lb-stage' }, lightbox);
    const lbImg = el('img', { alt: '현장사진 원본' }, lbStage);
    lbImg.onclick = () => { if (lightboxState) { lightboxState.zoomed = !lightboxState.zoomed; lbImg.classList.toggle('zoomed', lightboxState.zoomed); } };
    const lbBot = el('div', { className: 'gp-lb-bot' }, lightbox);
    const lbMeta = el('div', { className: 'gp-meta', style: 'flex:1' }, lbBot);
    const lbNav = el('div', { className: 'gp-row' }, lbBot);
    const lbPrev = el('button', { type: 'button', className: 'gp-btn', text: '◀ 이전', onclick: () => { if (lightboxState && lightboxState.index > 0) { lightboxState.index--; lightboxState.zoomed = false; renderLightbox(); } } }, lbNav);
    const lbNext = el('button', { type: 'button', className: 'gp-btn', text: '다음 ▶', onclick: () => { if (lightboxState && lightboxState.index < lightboxState.photos.length - 1) { lightboxState.index++; lightboxState.zoomed = false; renderLightbox(); } } }, lbNav);

    root.addEventListener('keydown', e => {
      if (!lightboxState || lightbox.hidden) return;
      if (e.key === 'Escape') closeLightbox();
      else if (e.key === 'ArrowLeft' && lightboxState.index > 0) { lightboxState.index--; lightboxState.zoomed = false; renderLightbox(); }
      else if (e.key === 'ArrowRight' && lightboxState.index < lightboxState.photos.length - 1) { lightboxState.index++; lightboxState.zoomed = false; renderLightbox(); }
    });

    ui = {
      panel, status, btnAdd, btnSync, btnAuth, btnDisconnect, pairing,
      searchSection, stats, detail, list,
      ...legacy,
      lightbox, lbTitle, lbStatus, lbImg, lbMeta, lbPrev, lbNext
    };
    updatePanelHeader();
    renderUploadQueue();
    renderList();
  }

  function openPanel() {
    installPanel();
    ui.panel.hidden = false;
    if (viewMode === 'list') showListView();
    else updatePanelHeader();
    maybeRunInbox();
  }

  function onLayerToggle(checked) {
    layerVisible = !!checked;
    if (!layerVisible) { renderLayer(); return; }
    if ((derivedPhotos.length > 0 || recordsDoc.manualRecords.length > 0) && connected()) {
      renderLayer();
      return;
    }
    if (connected()) void syncAll();
    else if(loadSessionKey()) { void syncAll(); }
    else {
      const useSilent = hasAuthHint() && !silentTried;
      silentTried = true;
      requestAuth(useSilent, false);
    }
  }

  function installLayerControl() {
    injectStyles();
    layerCheckbox = document.getElementById('layer-photos');
    countEl = document.getElementById('count-photos');
    manageBtn = document.getElementById('btn-photos-manage');
    const uploadBtn = document.getElementById('btn-photos-upload');
    if (uploadBtn) uploadBtn.addEventListener('click', e => {
      e.preventDefault(); e.stopPropagation(); viewMode = 'list'; openPanel();
      if (!isGisAndroid()) return; // Web upload opens the inbox instructions, not a legacy picker.
      if (!uploading && !checkingUploads) (ui.documentPick && !ui.documentPick.hidden ? ui.documentPick : ui.uploadPick).click();
    });
    updateCountBadge();

    if (layerCheckbox) {
      layerCheckbox.checked = false;
      layerCheckbox.addEventListener('change', () => onLayerToggle(layerCheckbox.checked));
    }
    if (manageBtn) {
      manageBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        viewMode = 'list';
        openPanel();
      });
    }

    // Restore the owner-scoped device session without any Google popup.
    void restorePersistentSession().then(restored=>{if(restored && layerVisible)void syncAll();});
    // Quietly preload GIS SDK (no popup, no auth) so checkbox click triggers OAuth synchronously.
    if(!isGisAndroid())loadSdk().then(() => { try { ensureTokenClient(); } catch {} }).catch(() => {});

    document.addEventListener('visibilitychange', () => {
      // Returning from Samsung My Files to an already-open mobile page is also an open.
      maybeRunInbox();
      if (document.visibilityState === 'visible' && layerVisible && !connected() && hasAuthHint() && !authPending) {
        requestAuth(true, false);
      }
    });

    root.addEventListener('pageshow',e=>{if(e.persisted)maybeRunInbox();});
    root.addEventListener('pagehide', () => {
      clearRefreshTimer();
      cancelPickMode();
      revokeAllCaches();
      token = '';
      if(!sessionReady) grantedScopeStr = '';
      expiresAt = 0;
    });
  }

  root.HighwayDrivePhotos = Object.freeze({
    ...publicApi,
    connected,
    disconnect,
    sync: () => syncAll(),
    openPanel,
    // Existing native caller compatibility; web share intake has been retired.
    queueSharedFiles: async files => {
      if (!isGisAndroid()) return false;
      if (uploading || checkingUploads || uploadQueue.some(x=>!x.done)) return false;
      if (!Array.isArray(files) || !files.length || files.length>250 ||
          files.some(f=>!(f instanceof File)) ||
          files.reduce((n,f)=>n+f.size,0)>100*1024*1024) return false;
      viewMode='list'; openPanel();
      await setUploadFiles(files);
      return true;
    },

    getPhotos: () => [...derivedPhotos],
    getManualRecords: () => [...recordsDoc.manualRecords]
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', installLayerControl, { once: true });
  } else {
    installLayerControl();
  }
})(globalThis);
