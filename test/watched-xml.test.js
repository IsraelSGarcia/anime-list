const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  parseWatchedXml,
  serializeWatchedXml,
  createEmptyMalDocument,
  upsertWatchedAnime,
  removeWatchedAnime,
  syncProgressWithWatchedXml
} = require('../lib/watched-xml');

const {
  normalizeAnimeEntry,
  isPopularityCacheValid,
  sortByPopularity
} = require('../lib/tenrai-api');

describe('watched-xml', () => {
  it('creates valid empty MAL XML document', () => {
    const doc = createEmptyMalDocument();
    const xml = serializeWatchedXml(doc);
    const parsed = parseWatchedXml(xml);
    assert.equal(parsed.animes.length, 0);
    assert.equal(parsed.myinfo.user_total_anime, '0');
    assert.equal(parsed.myinfo.user_total_completed, '0');
  });

  it('parses and round-trips real watched.xml preserving all entries and myinfo', () => {
    const xmlPath = path.join(__dirname, '..', 'watched.xml');
    const raw = fs.readFileSync(xmlPath, 'utf-8');
    const doc = parseWatchedXml(raw);

    assert.equal(doc.myinfo.user_id, '20867416');
    assert.equal(doc.myinfo.user_name, 'IzzySangar');
    assert.equal(doc.animes.length, 353);
    assert.equal(doc.myinfo.user_total_anime, '353');
    assert.equal(doc.myinfo.user_total_completed, '352');
    assert.equal(doc.myinfo.user_total_onhold, '1');
    assert.equal(doc.animes[0].series_title, '[Oshi no Ko]');

    const reserialized = serializeWatchedXml(doc);
    const reparsed = parseWatchedXml(reserialized);
    assert.equal(reparsed.animes.length, 353);
    assert.equal(reparsed.myinfo.user_total_completed, '352');
    assert.equal(reparsed.myinfo.user_total_onhold, '1');

    // Validate output XML syntax with Python ElementTree
    execFileSync(
      'python',
      ['-c', 'import sys, xml.etree.ElementTree as ET; root = ET.fromstring(sys.stdin.read()); assert len(root.findall("anime")) == 353'],
      { input: reserialized, encoding: 'utf-8' }
    );
  });

  it('adds, deduplicates, updates non-completed, and removes anime cleanly', () => {
    const doc = createEmptyMalDocument();
    doc.myinfo.user_id = '42';
    doc.myinfo.user_name = 'Tester';

    const added1 = upsertWatchedAnime(doc, {
      mal_id: 10620,
      title: 'Mirai Nikki (TV) & Specials ]]> Check',
      type: 'TV',
      episodes: 26
    });
    assert.equal(added1, true);
    assert.equal(doc.animes.length, 1);
    assert.equal(doc.myinfo.user_total_anime, '1');
    assert.equal(doc.myinfo.user_total_completed, '1');
    assert.equal(doc.animes[0].update_on_import, '1');
    assert.equal(doc.animes[0].my_watched_episodes, '26');

    // Duplicate Completed should not re-add
    const addedDup = upsertWatchedAnime(doc, {
      mal_id: 10620,
      title: 'Mirai Nikki (TV)',
      type: 'TV',
      episodes: 26
    });
    assert.equal(addedDup, false);
    assert.equal(doc.animes.length, 1);

    // Non-completed entry transitions to Completed and updates counts
    doc.animes.push({
      series_animedb_id: '59708',
      series_title: 'Test On-Hold',
      series_type: 'TV',
      series_episodes: '12',
      my_status: 'On-Hold',
      update_on_import: '0'
    });
    const updatedOnHold = upsertWatchedAnime(doc, { mal_id: 59708, episodes: 12 });
    assert.equal(updatedOnHold, true);
    assert.equal(doc.myinfo.user_total_anime, '2');
    assert.equal(doc.myinfo.user_total_completed, '2');
    assert.equal(doc.myinfo.user_total_onhold, '0');

    // Removing entry updates counts and serializes valid XML
    const removed = removeWatchedAnime(doc, 10620);
    assert.equal(removed, true);
    assert.equal(doc.animes.length, 1);
    assert.equal(doc.myinfo.user_total_anime, '1');
    assert.equal(doc.myinfo.user_total_completed, '1');

    const xml = serializeWatchedXml(doc);
    const reparsed = parseWatchedXml(xml);
    assert.equal(reparsed.animes.length, 1);
    assert.equal(reparsed.animes[0].series_animedb_id, '59708');
  });

  it('syncs progress.json with watched.xml accurately', () => {
    const doc = createEmptyMalDocument();
    doc.animes.push(
      { series_animedb_id: '11757', series_title: 'SAO', my_status: 'Completed' },
      { series_animedb_id: '5081', series_title: 'Bakemonogatari', my_status: 'Completed' },
      { series_animedb_id: '59708', series_title: 'COTE 4', my_status: 'On-Hold' }
    );

    const rawProgress = {
      coveredAnime: [52198, 5081, 99999],
      watchedAnime: [52198],
      skippedAnime: [5081, 99999]
    };

    const { changed, progress } = syncProgressWithWatchedXml(rawProgress, doc);
    assert.equal(changed, true);
    // 52198 removed from watched & covered since missing from XML and not skipped
    assert.equal(progress.watchedAnime.includes(52198), false);
    assert.equal(progress.coveredAnime.includes(52198), false);
    // 5081 moved from skipped to watched
    assert.equal(progress.watchedAnime.includes(5081), true);
    assert.equal(progress.skippedAnime.includes(5081), false);
    // 11757 added to watched & prepended to covered
    assert.equal(progress.watchedAnime.includes(11757), true);
    assert.equal(progress.coveredAnime[0], 11757);
    // 59708 On-Hold stays covered & skipped (not watched)
    assert.equal(progress.coveredAnime.includes(59708), true);
    assert.equal(progress.skippedAnime.includes(59708), true);
    assert.equal(progress.watchedAnime.includes(59708), false);
    // 99999 skipped stays covered & skipped
    assert.equal(progress.coveredAnime.includes(99999), true);
    assert.equal(progress.skippedAnime.includes(99999), true);
  });
});

describe('tenrai-api', () => {
  it('normalizes, validates, and sorts entries by popularity', () => {
    const legacy = [{ mal_id: 1, title: 'Cowboy Bebop', rank: 46, score: 8.75 }];
    assert.equal(isPopularityCacheValid(legacy), false);

    const a = normalizeAnimeEntry({ mal_id: 1535, title: 'Death Note', popularity: 2, rank: 103, score: 8.62, type: 'TV', episodes: 37 });
    const b = normalizeAnimeEntry({ mal_id: 16498, title: 'Shingeki no Kyojin', popularity: 1, rank: 128, score: 8.58, type: 'TV', episodes: 25 });

    const list = [a, b];
    assert.equal(isPopularityCacheValid(list), true);
    sortByPopularity(list);
    assert.equal(list[0].mal_id, 16498);
    assert.equal(list[1].mal_id, 1535);
  });
});
