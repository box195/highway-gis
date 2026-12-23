import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const source = fs.readFileSync(new URL('../data/drive-photos.js', import.meta.url), 'utf8');
const context = { TextDecoder, URL, Math, Date, Map, Set, Number, String, Array, Object, Promise, RegExp };
vm.runInNewContext(source, context);
const DP = context.HighwayDrivePhotos;

test('extractFolderId handles URLs, query params, and raw IDs', () => {
  assert.equal(DP.extractFolderId('https://drive.google.com/drive/u/1/folders/abc123XYZ_456'), 'abc123XYZ_456');
  assert.equal(DP.extractFolderId('https://drive.google.com/open?id=abc123XYZ_456&usp=drive'), 'abc123XYZ_456');
  assert.equal(DP.extractFolderId('  abc123XYZ_456  '), 'abc123XYZ_456');
  assert.equal(DP.extractFolderId(''), '');
});

test('parseDriveDateTime parses EXIF/API timestamps strictly without filename fallback', () => {
  const ok = DP.parseDriveDateTime('2026:03:30 10:51:27', '+09:00');
  assert.deepEqual({ ...ok }, { date: '2026-03-30', time: '10:51:27', raw: '2026-03-30 10:51:27 +09:00', offset: '+09:00' });
  assert.equal(DP.parseDriveDateTime('20261223-001.jpg'), null);
  assert.equal(DP.parseDriveDateTime('2026:13:45 99:00:00'), null);
  assert.equal(DP.parseDriveDateTime(''), null);
});

test('parseExif extracts DateTimeOriginal and GPS DMS from valid JPEG APP1 (little endian)', () => {
  // Build minimal valid JPEG + APP1 Exif TIFF (LE) with IFD0 -> ExifIFD + GPSIFD
  const buf = new ArrayBuffer(512);
  const b = new Uint8Array(buf);
  const v = new DataView(buf);
  let p = 0;
  b[p++] = 0xff; b[p++] = 0xd8; // SOI
  b[p++] = 0xff; b[p++] = 0xe1; // APP1
  const lenPos = p; p += 2;
  const segStart = p;
  for (const ch of 'Exif\0\0') b[p++] = ch.charCodeAt(0);
  const tiff = p;
  b[p++] = 0x49; b[p++] = 0x49; // II (LE)
  v.setUint16(p, 42, true); p += 2;
  v.setUint32(p, 8, true); p += 4; // IFD0 offset = 8

  const ifd0 = tiff + 8;
  v.setUint16(ifd0, 2, true);
  const exifIfdOff = 8 + 2 + 24 + 4;
  const gpsIfdOff = exifIfdOff + 2 + 12 + 4;
  // IFD0 tag 0x8769 (ExifIFD)
  v.setUint16(ifd0 + 2, 0x8769, true); v.setUint16(ifd0 + 4, 4, true); v.setUint32(ifd0 + 6, 1, true); v.setUint32(ifd0 + 10, exifIfdOff, true);
  // IFD0 tag 0x8825 (GPSIFD)
  v.setUint16(ifd0 + 14, 0x8825, true); v.setUint16(ifd0 + 16, 4, true); v.setUint32(ifd0 + 18, 1, true); v.setUint32(ifd0 + 22, gpsIfdOff, true);
  v.setUint32(ifd0 + 26, 0, true);

  // ExifIFD: tag 0x9003 DateTimeOriginal
  const dataOff = gpsIfdOff + 2 + 48 + 4;
  const dtStr = '2026:05:10 09:30:15\0';
  v.setUint16(tiff + exifIfdOff, 1, true);
  v.setUint16(tiff + exifIfdOff + 2, 0x9003, true);
  v.setUint16(tiff + exifIfdOff + 4, 2, true);
  v.setUint32(tiff + exifIfdOff + 6, dtStr.length, true);
  v.setUint32(tiff + exifIfdOff + 10, dataOff, true);
  v.setUint32(tiff + exifIfdOff + 14, 0, true);
  for (let i = 0; i < dtStr.length; i++) b[tiff + dataOff + i] = dtStr.charCodeAt(i);

  // GPSIFD: N, 37 deg 30 min 0 sec, E, 127 deg 15 min 0 sec
  const latOff = dataOff + 24;
  const lngOff = latOff + 24;
  v.setUint16(tiff + gpsIfdOff, 4, true);
  // 1: GPSLatitudeRef 'N\0'
  v.setUint16(tiff + gpsIfdOff + 2, 1, true); v.setUint16(tiff + gpsIfdOff + 4, 2, true); v.setUint32(tiff + gpsIfdOff + 6, 2, true); b[tiff + gpsIfdOff + 10] = 0x4e; b[tiff + gpsIfdOff + 11] = 0;
  // 2: GPSLatitude
  v.setUint16(tiff + gpsIfdOff + 14, 2, true); v.setUint16(tiff + gpsIfdOff + 16, 5, true); v.setUint32(tiff + gpsIfdOff + 18, 3, true); v.setUint32(tiff + gpsIfdOff + 22, latOff, true);
  // 3: GPSLongitudeRef 'E\0'
  v.setUint16(tiff + gpsIfdOff + 26, 3, true); v.setUint16(tiff + gpsIfdOff + 28, 2, true); v.setUint32(tiff + gpsIfdOff + 30, 2, true); b[tiff + gpsIfdOff + 34] = 0x45; b[tiff + gpsIfdOff + 35] = 0;
  // 4: GPSLongitude
  v.setUint16(tiff + gpsIfdOff + 38, 4, true); v.setUint16(tiff + gpsIfdOff + 40, 5, true); v.setUint32(tiff + gpsIfdOff + 42, 3, true); v.setUint32(tiff + gpsIfdOff + 46, lngOff, true);
  v.setUint32(tiff + gpsIfdOff + 50, 0, true);

  v.setUint32(tiff + latOff, 37, true); v.setUint32(tiff + latOff + 4, 1, true);
  v.setUint32(tiff + latOff + 8, 30, true); v.setUint32(tiff + latOff + 12, 1, true);
  v.setUint32(tiff + latOff + 16, 0, true); v.setUint32(tiff + latOff + 20, 1, true);
  v.setUint32(tiff + lngOff, 127, true); v.setUint32(tiff + lngOff + 4, 1, true);
  v.setUint32(tiff + lngOff + 8, 15, true); v.setUint32(tiff + lngOff + 12, 1, true);
  v.setUint32(tiff + lngOff + 16, 0, true); v.setUint32(tiff + lngOff + 20, 1, true);

  const end = tiff + lngOff + 24;
  v.setUint16(lenPos, end - segStart + 2, false);
  b[end] = 0xff; b[end + 1] = 0xd9; // EOI

  const exif = DP.parseExif(buf.slice(0, end + 2));
  assert.equal(exif.found, true);
  assert.equal(exif.dateTimeOriginal, '2026:05:10 09:30:15');
  assert.equal(exif.gps.lat, 37.5);
  assert.equal(exif.gps.lng, 127.25);

  // Malformed buffer never throws
  assert.equal(DP.parseExif(new ArrayBuffer(3)).found, false);
});

test('classifyPhoto stays conservative and respects manual overrides', () => {
  assert.deepEqual({ ...DP.classifyPhoto({ name: '20261223-001.jpg' }) }, { key: 'unclassified', source: 'none' });
  assert.deepEqual({ ...DP.classifyPhoto({ name: '비상주차대_전경.jpg' }) }, { key: 'emergency_bay', source: 'auto' });
  assert.deepEqual({ ...DP.classifyPhoto({ name: '갓길_접근.jpg' }) }, { key: 'shoulder', source: 'auto' });
  assert.deepEqual({ ...DP.classifyPhoto({ name: '진입로_01.jpg' }) }, { key: 'entry', source: 'auto' });
  assert.deepEqual({ ...DP.classifyPhoto({ name: '정차위치_02.jpg' }) }, { key: 'parking', source: 'auto' });
  assert.deepEqual({ ...DP.classifyPhoto({ name: 'MH-102_내부.jpg' }) }, { key: 'facility', source: 'auto' });
  assert.deepEqual({ ...DP.classifyPhoto({ name: '20261223-001.jpg' }, 'parking') }, { key: 'parking', source: 'manual' });
});

test('linkNearestFacility distinguishes manholes vs handholes and respects radius', () => {
  const facilities = DP.normalizeFacilityList([
    { id: 'M1', name: 'M-101', branch_name: '동서울지사', lat: 37.5000, lng: 127.1000 },
    { id: 'H1', name: 'H-102', category: '수공', branch_name: '동서울지사', lat: 37.5002, lng: 127.1000 },
    { id: 'FAR', name: 'M-999', branch_name: '경기광주지사', lat: 37.6000, lng: 127.2000 }
  ]);
  const res = DP.linkNearestFacility({ lat: 37.50019, lng: 127.1000 }, facilities, 100);
  assert.equal(res.primary.id, 'H1');
  assert.equal(res.primary.kind, '수공');
  assert.equal(res.candidates.length, 2);
  assert.equal(DP.linkNearestFacility({ lat: 38.0, lng: 128.0 }, facilities, 100).primary, null);
});

test('groupPhotos separates by date and proximity and excludes GPS-less photos', () => {
  const photos = [
    { id: '1', name: 'a.jpg', date: '2026-03-30', time: '10:00:00', lat: 37.5000, lng: 127.1000, category: 'entry' },
    { id: '2', name: 'b.jpg', date: '2026-03-30', time: '10:01:00', lat: 37.5001, lng: 127.1000, category: 'entry' },
    { id: '3', name: 'c.jpg', date: '2026-03-31', time: '10:00:00', lat: 37.5000, lng: 127.1000, category: 'parking' },
    { id: '4', name: 'd.jpg', date: '2026-03-30', time: '10:02:00', lat: null, lng: null, category: 'unclassified' }
  ];
  const groups = DP.groupPhotos(photos, { maxDistanceMeters: 35, sameDateOnly: true });
  assert.equal(groups.length, 2);
  assert.equal(groups[0].photos.length, 2);
  assert.equal(groups[0].dominantCategory, 'entry');
  assert.equal(groups[1].photos.length, 1);
  assert.equal(groups[1].date, '2026-03-31');
});

test('detectDuplicates flags matching capture timestamp, rounded coords, and size', () => {
  const dups = DP.detectDuplicates([
    { id: 'a', date: '2026-03-30', time: '10:00:00', lat: 37.500001, lng: 127.100001, size: 12345 },
    { id: 'b', date: '2026-03-30', time: '10:00:00', lat: 37.500002, lng: 127.100002, size: 12345 },
    { id: 'c', date: '2026-03-30', time: '10:00:05', lat: 37.500001, lng: 127.100001, size: 12345 }
  ]);
  assert.equal(dups.has('a'), true);
  assert.equal(dups.has('b'), true);
  assert.equal(dups.has('c'), false);
});

test('filterPhotos supports date, category, region, radius, link status, and query', () => {
  const items = [
    { id: '1', name: '진입_01.jpg', date: '2026-03-30', lat: 37.5, lng: 127.1, category: 'entry', region: '동서울지사', facility: { id: 'M1', name: 'M-101' }, isDuplicate: false },
    { id: '2', name: 'nogps.jpg', date: null, lat: null, lng: null, category: 'unclassified', region: '', facility: null, isDuplicate: false }
  ];
  assert.equal(DP.filterPhotos(items, { dateFrom: '2026-03-01', dateTo: '2026-03-31' }).length, 1);
  assert.equal(DP.filterPhotos(items, { category: 'entry', region: '동서울지사' }).length, 1);
  assert.equal(DP.filterPhotos(items, { linkFilter: 'no_gps' }).length, 1);
  assert.equal(DP.filterPhotos(items, { linkFilter: 'linked' }).length, 1);
  assert.equal(DP.filterPhotos(items, { near: { lat: 37.5005, lng: 127.1, radius: 100 } }).length, 1);
  assert.equal(DP.filterPhotos(items, { query: 'm-101' }).length, 1);
});

test('no private Drive folder ID, tokens, or real photo coordinates exist in drive-photos.js', () => {
  assert.equal(source.includes('17E4B0JGPsReVYR0QpjyKkoEoVD0J2veH'), false);
  assert.equal(source.includes('37.4747027'), false);
  assert.equal(source.includes('127.1281937'), false);
  assert.equal(source.includes('localStorage.setItem(TOKEN'), false);
});
