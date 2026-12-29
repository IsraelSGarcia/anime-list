const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const axios = require('axios');

const {
  createEmptyMalDocument,
  serializeWatchedXml,
  parseWatchedXml
} = require('../lib/watched-xml');

async function waitForHealth(baseUrl, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await axios.get(`${baseUrl}/api/health`, { timeout: 1000 });
      if (res.status === 200) return res.data;
    } catch {
      await new Promise(r => setTimeout(r, 150));
    }
  }
  throw new Error('Server failed to become healthy within timeout');
}

describe('server integration', () => {
  let tempDir;
  let serverProc;
  const port = 49321;
  const baseUrl = `http://127.0.0.1:${port}`;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anime-list-test-'));
    const dataDir = path.join(tempDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    // Seed popularity-ordered cache
    const seedCache = [
      {
        mal_id: 16498,
        title: 'Shingeki no Kyojin',
        title_english: 'Attack on Titan',
        popularity: 1,
        rank: 128,
        score: 8.58,
        type: 'TV',
        episodes: 25,
        url: 'https://myanimelist.net/anime/16498',
        images: { main: 'https://example.com/16498.jpg', gallery: null }
      },
      {
        mal_id: 10620,
        title: 'Mirai Nikki (TV)',
        title_english: 'The Future Diary',
        popularity: 39,
        rank: 2844,
        score: 7.39,
        type: 'TV',
        episodes: 26,
        url: 'https://myanimelist.net/anime/10620',
        images: { main: 'https://example.com/10620.jpg', gallery: null }
      },
      {
        mal_id: 9919,
        title: 'Ao no Exorcist',
        title_english: 'Blue Exorcist',
        popularity: 43,
        rank: 2387,
        score: 7.47,
        type: 'TV',
        episodes: 25,
        url: 'https://myanimelist.net/anime/9919',
        images: { main: 'https://example.com/9919.jpg', gallery: null }
      },
      {
        mal_id: 11111,
        title: 'Another',
        title_english: 'Another',
        popularity: 64,
        rank: 2386,
        score: 7.47,
        type: 'TV',
        episodes: 12,
        url: 'https://myanimelist.net/anime/11111',
        images: { main: 'https://example.com/11111.jpg', gallery: null }
      }
    ];
    fs.writeFileSync(path.join(dataDir, 'anime_cache.json'), JSON.stringify(seedCache, null, 2));

    // Seed watched.xml with 16498 (in cache) and 53672 (outside cache)
    const doc = createEmptyMalDocument();
    doc.myinfo.user_id = '999';
    doc.myinfo.user_name = 'IntegrationUser';
    doc.animes.push(
      {
        series_animedb_id: '16498',
        series_title: 'Shingeki no Kyojin',
        series_type: 'TV',
        series_episodes: '25',
        my_status: 'Completed',
        update_on_import: '0'
      },
      {
        series_animedb_id: '53672',
        series_title: 'Violet Evergarden: Recollections',
        series_type: 'TV Special',
        series_episodes: '1',
        my_status: 'Completed',
        update_on_import: '0'
      }
    );
    fs.writeFileSync(path.join(tempDir, 'watched.xml'), serializeWatchedXml(doc), 'utf-8');

    // Start progress.json empty so startup sync proves watched.xml populates progress
    fs.writeFileSync(
      path.join(tempDir, 'progress.json'),
      JSON.stringify({ coveredAnime: [], watchedAnime: [], skippedAnime: [] }, null, 2),
      'utf-8'
    );

    serverProc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: {
        ...process.env,
        PORT: String(port),
        AUTO_OPEN: 'false',
        DISABLE_REMOTE_SEARCH: 'true',
        ANIME_LIST_DATA_ROOT: tempDir
      },
      stdio: 'ignore'
    });

    await waitForHealth(baseUrl);
  });

  after(() => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('syncs watched.xml on startup and serves popularity-ordered catalog', async () => {
    const progressRes = await axios.get(`${baseUrl}/api/progress`);
    assert.deepEqual(progressRes.data.watchedAnime, [16498, 53672]);
    assert.deepEqual(progressRes.data.coveredAnime, [16498, 53672]);

    const metaRes = await axios.get(`${baseUrl}/api/watched/metadata`);
    assert.equal(metaRes.data.entries.some(e => e.mal_id === 53672 && e.title === 'Violet Evergarden: Recollections'), true);

    const topRes = await axios.get(`${baseUrl}/api/anime/top`);
    const pops = topRes.data.data.map(a => a.popularity);
    assert.deepEqual(pops, [1, 39, 43, 64]);
  });

  it('adds, undoes, skips, and edits statuses directly in watched.xml', async () => {
    // 1. Mark 10620 as watched
    const watchRes = await axios.post(`${baseUrl}/api/watched`, {
      mal_id: 10620,
      title: 'Mirai Nikki (TV)',
      type: 'TV',
      episodes: 26,
      popularity: 39
    });
    assert.equal(watchRes.data.success, true);
    assert.equal(watchRes.data.progress.watchedAnime.includes(10620), true);

    let xmlText = fs.readFileSync(path.join(tempDir, 'watched.xml'), 'utf-8');
    let parsed = parseWatchedXml(xmlText);
    assert.equal(parsed.animes.length, 3);
    assert.equal(parsed.myinfo.user_total_anime, '3');
    assert.equal(parsed.myinfo.user_total_completed, '3');
    assert.equal(parsed.myinfo.user_id, '999');
    const addedEntry = parsed.animes.find(a => a.series_animedb_id === '10620');
    assert.ok(addedEntry);
    assert.equal(addedEntry.update_on_import, '1');
    assert.equal(addedEntry.series_episodes, '26');

    // Validate XML with Python standard parser
    execFileSync(
      'python',
      ['-c', 'import sys, xml.etree.ElementTree as ET; ET.fromstring(sys.stdin.read())'],
      { input: xmlText, encoding: 'utf-8' }
    );

    // 2. Undo removes 10620 from watched.xml and progress.json
    const undoRes = await axios.post(`${baseUrl}/api/undo`);
    assert.equal(undoRes.data.undone, 10620);
    assert.equal(undoRes.data.progress.watchedAnime.includes(10620), false);

    xmlText = fs.readFileSync(path.join(tempDir, 'watched.xml'), 'utf-8');
    parsed = parseWatchedXml(xmlText);
    assert.equal(parsed.animes.length, 2);
    assert.equal(parsed.myinfo.user_total_completed, '2');

    // 3. Skip 10620 does not add to watched.xml
    const skipRes = await axios.post(`${baseUrl}/api/skip`, { mal_id: 10620 });
    assert.equal(skipRes.data.progress.skippedAnime.includes(10620), true);
    parsed = parseWatchedXml(fs.readFileSync(path.join(tempDir, 'watched.xml'), 'utf-8'));
    assert.equal(parsed.animes.length, 2);

    // 4. History status change: 10620 -> watched -> adds to watched.xml
    const statusWatch = await axios.post(`${baseUrl}/api/anime/10620/status`, { status: 'watched' });
    assert.equal(statusWatch.data.progress.watchedAnime.includes(10620), true);
    assert.equal(statusWatch.data.progress.skippedAnime.includes(10620), false);
    parsed = parseWatchedXml(fs.readFileSync(path.join(tempDir, 'watched.xml'), 'utf-8'));
    assert.equal(parsed.animes.length, 3);

    // 5. History status change: 10620 -> uncovered -> removes from watched.xml & progress
    const statusReset = await axios.post(`${baseUrl}/api/anime/10620/status`, { status: 'uncovered' });
    assert.equal(statusReset.data.progress.coveredAnime.includes(10620), false);
    parsed = parseWatchedXml(fs.readFileSync(path.join(tempDir, 'watched.xml'), 'utf-8'));
    assert.equal(parsed.animes.length, 2);

    // 6. Concurrent watched requests serialize cleanly without losing either entry
    await Promise.all([
      axios.post(`${baseUrl}/api/watched`, { mal_id: 9919, title: 'Ao no Exorcist', type: 'TV', episodes: 25 }),
      axios.post(`${baseUrl}/api/watched`, { mal_id: 11111, title: 'Another', type: 'TV', episodes: 12 })
    ]);
    parsed = parseWatchedXml(fs.readFileSync(path.join(tempDir, 'watched.xml'), 'utf-8'));
    assert.equal(parsed.animes.length, 4);
    assert.equal(parsed.myinfo.user_total_completed, '4');

    // 7. Search endpoint finds anime in cache (with thumbnail), watched.xml outside cache, and reflects status edits
    const searchByTitle = await axios.get(`${baseUrl}/api/anime/search?q=Exorcist`);
    assert.equal(searchByTitle.status, 200);
    const exorcist = searchByTitle.data.results.find(r => r.mal_id === 9919);
    assert.equal(exorcist?.status, 'watched');
    assert.equal(exorcist?.image_url, 'https://example.com/9919.jpg');

    const searchXmlOnly = await axios.get(`${baseUrl}/api/anime/search?q=Recollections`);
    assert.equal(searchXmlOnly.status, 200);
    assert.equal(
      searchXmlOnly.data.results.some(r => r.mal_id === 53672 && r.status === 'watched'),
      true
    );

    const searchById = await axios.get(`${baseUrl}/api/anime/search?q=10620`);
    assert.equal(searchById.status, 200);
    assert.equal(searchById.data.results.some(r => r.mal_id === 10620 && r.status === 'uncovered'), true);

    await axios.post(`${baseUrl}/api/anime/10620/status`, { status: 'skipped' });
    const searchAfterEdit = await axios.get(`${baseUrl}/api/anime/search?q=10620`);
    assert.equal(searchAfterEdit.data.results.find(r => r.mal_id === 10620)?.status, 'skipped');
  });
});
