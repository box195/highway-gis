import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const source = fs.readFileSync(new URL('../data/drive-photos.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const context = { TextDecoder, URL, Math, Date, Map, Set, Number, String, Array, Object, Promise, RegExp };
vm.runInNewContext(source, context);
const DP = context.HighwayDrivePhotos;

test('11 exact categories and legacy key compatibility', () => {
  assert.deepEqual(
    [...DP.CATEGORY_LIST.map(c => c.key)],
    ['미분류', '선로', '맨홀', '함체', '시설물', '선탐', '접속', '진입로', '갓길', '비주대', '기타']
  );
  assert.equal(new Set(DP.CATEGORY_LIST.map(c => c.color)).size, 11);
  assert.equal(DP.normalizeCategory('접속'), '접속');
  assert.equal(DP.normalizeCategory('entry'), '진입로');
  assert.equal(DP.normalizeCategory('shoulder'), '갓길');
  assert.equal(DP.normalizeCategory('emergency_bay'), '비주대');
  assert.equal(DP.normalizeCategory('parking'), '비주대');
  assert.equal(DP.normalizeCategory('facility'), '시설물');
  assert.equal(DP.normalizeCategory('other'), '기타');
  assert.equal(DP.normalizeCategory('unknown_old'), '미분류');
});

test('parseCoordInput validates numeric format and lat/lng bounds strictly', () => {
  assert.deepEqual({ ...DP.parseCoordInput('37.4747027', '127.1281937') }, { ok: true, lat: 37.4747027, lng: 127.1281937 });
  assert.equal(DP.parseCoordInput('', '127.1').ok, false);
  assert.equal(DP.parseCoordInput('37.5abc', '127.1').ok, false);
  assert.equal(DP.parseCoordInput('91', '127.1').ok, false);
  assert.equal(DP.parseCoordInput('37.5', '181').ok, false);
  assert.equal(DP.parseCoordInput('0', '0').ok, false);
});

test('mergeRecordsDocs merges multi-device edits safely without data loss or resurrection', () => {
  const remote = {
    schemaVersion: 1,
    photos: {
      p1: { category: '선로', memo: 'PC 메모', overrideLocation: null, updatedAt: '2026-12-23T01:00:00.000Z' },
      p2: { category: '접속', memo: '모바일 메모', overrideLocation: { lat: 37.5, lng: 127.1 }, updatedAt: '2026-12-23T02:00:00.000Z' }
    },
    manualRecords: [
      { id: 'm1', category: '선탐', lat: 37.5, lng: 127.1, memo: '유지됨', createdAt: '2026-12-23T01:00:00.000Z', updatedAt: '2026-12-23T01:00:00.000Z' },
      { id: 'm2', category: '기타', lat: 37.51, lng: 127.11, memo: '삭제대상', createdAt: '2026-12-23T01:00:00.000Z', updatedAt: '2026-12-23T01:00:00.000Z' }
    ],
    deletedManualIds: {}
  };
  const patch = {
    schemaVersion: 1,
    photos: {
      p1: { category: '함체', memo: '최신 수정', overrideLocation: { lat: 37.52, lng: 127.12 }, updatedAt: '2026-12-23T03:00:00.000Z' },
      p2: { category: '미분류', memo: '오래된 수정', overrideLocation: null, updatedAt: '2026-12-23T01:30:00.000Z' }
    },
    manualRecords: [
      { id: 'm3', category: '진입로', lat: 37.53, lng: 127.13, memo: '신규', createdAt: '2026-12-23T03:00:00.000Z', updatedAt: '2026-12-23T03:00:00.000Z' }
    ],
    deletedManualIds: {
      m2: '2026-12-23T03:00:00.000Z'
    }
  };
  const merged = DP.mergeRecordsDocs(remote, patch);
  assert.equal(merged.schemaVersion, 1);
  assert.equal(merged.photos.p1.category, '함체');
  assert.equal(merged.photos.p1.memo, '최신 수정');
  assert.equal(merged.photos.p2.category, '접속');
  assert.equal(merged.photos.p2.memo, '모바일 메모');
  const ids = [...merged.manualRecords.map(r => r.id)].sort();
  assert.deepEqual(ids, ['m1', 'm3']);
  assert.ok(merged.deletedManualIds.m2);
});

test('filterRecords filters strictly by memo content, date, and category (not filename)', () => {
  const photos = [
    { id: '1', name: '비밀파일명.jpg', date: '2026-03-30', category: '접속', memo: '분기점 확인 완료' },
    { id: '2', name: '접속_001.jpg', date: '2026-04-02', category: '선로', memo: '일반 점검' }
  ];
  assert.equal(DP.filterRecords(photos, { memo: '비밀파일명' }, p => p.date).length, 0);
  assert.equal(DP.filterRecords(photos, { memo: '분기점' }, p => p.date).length, 1);
  assert.equal(DP.filterRecords(photos, { dateFrom: '2026-04-01', dateTo: '2026-04-30' }, p => p.date).length, 1);
  assert.equal(DP.filterRecords(photos, { category: '접속' }, p => p.date).length, 1);
});

test('groupPhotos keeps default same-date 35m grouping and excludes records JSON file', () => {
  const groups = DP.groupPhotos([
    { id: '1', name: 'a.jpg', date: '2026-03-30', time: '10:00:00', lat: 37.5000, lng: 127.1000, category: '선로' },
    { id: '2', name: 'b.jpg', date: '2026-03-30', time: '10:01:00', lat: 37.5001, lng: 127.1000, category: '선로' },
    { id: '3', name: 'c.jpg', date: '2026-03-31', time: '10:00:00', lat: 37.5000, lng: 127.1000, category: '접속' }
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].photos.length, 2);
  assert.equal(groups[0].dominantCategory, '선로');
  assert.equal(DP.isImageDriveFile({ id: 'x', name: 'gis-field-records.json', mimeType: 'application/json' }), false);
});

test('parseDriveDateTime and parseExif work strictly without filename fallback', () => {
  assert.deepEqual({ ...DP.parseDriveDateTime('2026:03:30 10:51:27', '+09:00') }, {
    date: '2026-03-30', time: '10:51:27', raw: '2026-03-30 10:51:27 +09:00', offset: '+09:00'
  });
  assert.equal(DP.parseDriveDateTime('20261223-001.jpg'), null);
  assert.equal(DP.parseExif(new ArrayBuffer(3)).found, false);
});

test('convertLegacyOverridesToPhotos migrates v1/v2 keys losslessly without coords', () => {
  const converted = DP.convertLegacyOverridesToPhotos({
    f1: { category: 'shoulder', note: '갓길 메모', updatedAt: 1700000000000 },
    f2: { category: 'unclassified', note: '' }
  });
  assert.equal(converted.f1.category, '갓길');
  assert.equal(converted.f1.memo, '갓길 메모');
  assert.equal(converted.f1.overrideLocation, null);
  assert.equal(converted.f2, undefined);
});

test('UI simplification, dual-scope auth, and zero secrets/facility-linking invariants', () => {
  assert.ok(html.includes('id="layer-photos"'));
  assert.ok(html.includes('id="btn-photos-manage"'));
  const version=source.match(/const VERSION = '([^']+)'/)[1];
  assert.match(html,new RegExp('./data/drive-photos\\.js\\?v=\\d{8}-'+version.replace(/\./g,'\\.')));

  // Dual scope (read + minimal file write)
  assert.ok(source.includes('https://www.googleapis.com/auth/drive.readonly'));
  assert.ok(source.includes('https://www.googleapis.com/auth/drive.file'));
  assert.ok(!source.includes('https://www.googleapis.com/auth/drive"'));
  assert.ok(!source.includes("auth/drive'"));

  // Removed legacy UI controls & facility linking
  assert.equal(source.includes('showDetailDrawer'), false);
  assert.equal(source.includes('지역 필터'), false);
  assert.equal(source.includes('좌표 검색'), false);
  assert.equal(source.includes('그룹화 반경'), false);
  assert.equal(source.includes('같은 촬영일만 묶기'), false);
  assert.equal(source.includes('현재 지도 범위만'), false);
  assert.equal(source.includes('내보내기'), false);

  // No secrets or private data in public repo
  assert.equal(source.includes('17E4B0JGPsReVYR0QpjyKkoEoVD0J2veH'), false);
  assert.equal(source.includes('37.4747027'), false);
  assert.equal(source.includes('127.1281937'), false);
  assert.equal(source.includes('client_secret'), false);
  assert.equal(source.includes('refresh_token'), false);
});

test('photo list shows newest groups first, with unknown dates last', () => {
  const p = (id,date,time,lat) => ({id,name:id+'.jpg',date,time,lat,lng:1,category:'선로'});
  const groups=DP.groupPhotos([p('old','2026-12-01','13:00:00',1),p('morning','2026-12-24','08:00:00',1),p('noon','2026-12-24','12:00:00',1.001),p('unknownTime','2026-12-24',null,1.001),p('newest','2026-12-29','10:00:00',1),p('unknownDate',null,null,1)]);
  const before=Array.from(groups,g=>g.id);
  assert.deepEqual(Array.from(DP.orderPhotoGroupsNewestFirst(groups),g=>g.id),['grp_newest','grp_noon','grp_morning','grp_old','grp_unknownDate']);
  assert.deepEqual(Array.from(groups,g=>g.id),before);
  assert.match(source,/orderPhotoGroupsNewestFirst\(currentGroups\)\.slice\(0, listLimit\)/);
});
