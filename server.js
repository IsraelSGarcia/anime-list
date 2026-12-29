const express = require('express');
const cors = require('cors');
const axios = require('axios');
const fs = require('fs').promises;
const path = require('path');
const { exec, spawn } = require('child_process');

const {
  TENRAI_API,
  USER_AGENT,
  fetchTopByPopularityPage,
  fetchAnimeById,
  searchAnime,
  normalizeAnimeEntry,
  isPopularityCacheValid,
  sortByPopularity
} = require('./lib/tenrai-api');

const {
  ensureWatchedXmlFile,
  readWatchedXmlFile,
  writeWatchedXmlFile,
  normalizeMalStatus,
  upsertAnimeWithStatus,
  upsertWatchedAnime,
  removeWatchedAnime,
  syncProgressWithWatchedXml,
  writeFileAtomic,
  recomputeMyInfoCounts
} = require('./lib/watched-xml');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 48291;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// File paths
const BASE_DIR = process.env.ANIME_LIST_DATA_ROOT ? path.resolve(process.env.ANIME_LIST_DATA_ROOT) : __dirname;
const WATCHED_FILE = path.join(BASE_DIR, 'animelist.xml');
const PROGRESS_FILE = path.join(BASE_DIR, 'progress.json');
const DATA_DIR = path.join(BASE_DIR, 'data');
const CACHE_FILE = path.join(DATA_DIR, 'anime_cache.json');
const IMAGE_CACHE_FILE = path.join(DATA_DIR, 'image_cache.json');
const PREDICTIONS_FILE = path.join(DATA_DIR, 'unskipped_predictions.json');

// In-memory cache storage
let animeCache = [];
let watchedPredictions = {};
const imageCache = {};
let isSavingImageCache = false;
// Unskipped Predictor refresh state
const predictorState = {
  status: 'idle', // 'idle' | 'running' | 'done' | 'error'
  lastCompletedAt: null,
  lastError: null
};
// Only actions performed during the current app session can be undone.
// Session-only undo stack storing snapshots of prior XML and progress state so
// undoing restores pre-existing animelist.xml entries instead of deleting them.
const sessionUndoStack = [];

function createUndoSnapshot(watchedDoc, current, malId) {
  const targetId = String(malId);
  const existing = watchedDoc.animes.find(a => String(a.series_animedb_id).trim() === targetId);
  return {
    malId,
    prevXmlEntry: existing ? { ...existing } : null,
    wasCovered: current.coveredAnime.includes(malId),
    wasWatched: current.watchedAnime.includes(malId),
    wasSkipped: current.skippedAnime.includes(malId)
  };
}

function sortByWatchedLikelihood(list) {
  return list.sort((a, b) => {
    const probA = typeof a.watched_prob === 'number' ? a.watched_prob : -1;
    const probB = typeof b.watched_prob === 'number' ? b.watched_prob : -1;
    if (probA !== probB) return probB - probA;
    return (a.popularity ?? Infinity) - (b.popularity ?? Infinity);
  });
}

function applyWatchedPredictions(list) {
  for (const anime of list) {
    const prob = watchedPredictions[anime.mal_id];
    if (typeof prob === 'number') {
      anime.watched_prob = prob;
    }
  }
  return sortByWatchedLikelihood(list);
}

// Serialized queue for progress.json and watched.xml mutations
let stateQueue = Promise.resolve();
function enqueueStateOperation(fn) {
  const run = stateQueue.then(fn, fn);
  stateQueue = run.catch(() => {});
  return run;
}

// Keepalive / Heartbeat state
let lastHeartbeat = Date.now();
const serverStartTime = Date.now();
let shutdownTimeout = null;

const STARTUP_GRACE_PERIOD_MS = 20000; // 20s for browser to launch and connect
const HEARTBEAT_TIMEOUT_MS = 300000;   // 5m without heartbeat triggers fallback shutdown (normal tab close uses /api/shutdown)
const SHUTDOWN_GRACE_MS = 2500;        // 2.5s grace period on tab close (protects F5 refresh)

function createEmptyProgress() {
  return {
    coveredAnime: [],
    watchedAnime: [],
    skippedAnime: []
  };
}

async function readProgressRaw() {
  try {
    const raw = await fs.readFile(PROGRESS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      coveredAnime: Array.isArray(parsed.coveredAnime) ? parsed.coveredAnime : [],
      watchedAnime: Array.isArray(parsed.watchedAnime) ? parsed.watchedAnime : [],
      skippedAnime: Array.isArray(parsed.skippedAnime) ? parsed.skippedAnime : []
    };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return createEmptyProgress();
    }
    throw err;
  }
}

async function writeProgressFile(progress) {
  await writeFileAtomic(PROGRESS_FILE, JSON.stringify(progress, null, 2));
}

async function loadSyncedState() {
  const [watchedDoc, rawProgress] = await Promise.all([
    ensureWatchedXmlFile(WATCHED_FILE),
    readProgressRaw()
  ]);

  const { changed, progress, statusById } = syncProgressWithWatchedXml(rawProgress, watchedDoc);
  if (changed) {
    await writeProgressFile(progress);
  }
  return { watchedDoc, progress, statusById };
}

async function resolveAnimeMetadata(malId, provided = {}) {
  const cached = animeCache.find(a => a.mal_id === malId) || {};
  let title = provided.title || cached.title;
  let type = provided.type || cached.type;
  let episodes = provided.episodes ?? cached.episodes;

  if (!title) {
    const fetched = await fetchAnimeById(malId);
    if (fetched) {
      title = fetched.title || fetched.title_english;
      type = type || fetched.type;
      episodes = episodes ?? fetched.episodes;
    }
  }

  return {
    mal_id: malId,
    title: title || `Anime #${malId}`,
    type: type || 'TV',
    episodes: episodes || 0
  };
}

// Initialize data files and cache
async function initializeData() {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
  } catch (err) {
    console.error('Error creating data directory:', err.message);
  }

  // Ensure watched.xml and progress.json exist and are synchronized
  await enqueueStateOperation(async () => {
    const { watchedDoc, progress } = await loadSyncedState();
    try {
      await fs.access(PROGRESS_FILE);
    } catch {
      await writeProgressFile(progress);
    }
    console.log(
      `Synced watched.xml (${watchedDoc.animes.length} entries) with progress.json (${progress.coveredAnime.length} covered, ${progress.watchedAnime.length} watched).`
    );
  });

  // Load Unskipped Predictor scores from disk immediately so startup is instant
  try {
    const rawPred = await fs.readFile(PREDICTIONS_FILE, 'utf-8');
    const parsedPred = JSON.parse(rawPred);
    if (parsedPred && typeof parsedPred === 'object') {
      watchedPredictions = parsedPred;
      console.log(`Loaded ${Object.keys(watchedPredictions).length} watched likelihood predictions.`);
    }
  } catch {
    watchedPredictions = {};
    console.log('No unskipped_predictions.json found; falling back to popularity order.');
  }

  // Load anime catalog cache from disk (must be popularity-ranked)
  try {
    const raw = await fs.readFile(CACHE_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (isPopularityCacheValid(parsed)) {
      const seenIds = new Set();
      animeCache = applyWatchedPredictions(
        parsed.filter(item => {
          if (seenIds.has(item.mal_id)) return false;
          seenIds.add(item.mal_id);
          return true;
        })
      );
      console.log(`Loaded ${animeCache.length} anime sorted by watched likelihood from disk cache.`);
    } else {
      animeCache = [];
      console.log('Existing catalog disk cache is missing popularity rank metadata; will fetch popularity catalog.');
    }
  } catch {
    animeCache = [];
    console.log('No existing catalog disk cache found; will fetch on demand.');
  }

  // Load image gallery cache from disk
  try {
    const rawImages = await fs.readFile(IMAGE_CACHE_FILE, 'utf-8');
    const parsedImages = JSON.parse(rawImages);
    Object.assign(imageCache, parsedImages);
    console.log(`Loaded ${Object.keys(imageCache).length} anime picture galleries from disk cache.`);
  } catch {
    console.log('No existing image gallery cache found; will cache as fetched.');
  }
}

// Save image gallery cache to disk
async function saveImageCacheToDisk() {
  if (isSavingImageCache) return;
  isSavingImageCache = true;
  try {
    await fs.writeFile(IMAGE_CACHE_FILE, JSON.stringify(imageCache, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save image cache to disk:', err.message);
  } finally {
    isSavingImageCache = false;
  }
}

// Fetch anime pictures (cached in memory & persisted to disk)
async function fetchAnimeImages(malId) {
  if (imageCache[malId] && Array.isArray(imageCache[malId])) {
    return imageCache[malId];
  }

  try {
    const response = await axios.get(`${TENRAI_API}/anime/${malId}/pictures`, {
      timeout: 10000,
      headers: { 'User-Agent': USER_AGENT }
    });

    const pictures = response.data.data || [];
    const images = pictures.map(pic =>
      pic.webp?.large_image_url ||
      pic.webp?.image_url ||
      pic.jpg?.large_image_url ||
      pic.jpg?.image_url
    ).filter(Boolean);

    imageCache[malId] = images;
    saveImageCacheToDisk().catch(() => {});
    return images;
  } catch (error) {
    if (error.response && error.response.status === 429) {
      console.warn(`[Tenrai 429] Rate limited on pictures for anime ${malId}`);
      return [];
    }
    console.error(`Error fetching images for anime ${malId}:`, error.message);
    imageCache[malId] = [];
    return [];
  }
}

// Background prefetcher: pre-caches picture galleries for upcoming uncovered anime
async function prefetchUpcomingGalleries(count = 20) {
  try {
    const progress = await readProgressRaw();
    const covered = new Set(progress.coveredAnime || []);

    const upcoming = animeCache.filter(a => !covered.has(a.mal_id)).slice(0, count);
    if (upcoming.length === 0) return;

    let prefetchedCount = 0;
    for (const anime of upcoming) {
      if (!imageCache[anime.mal_id] || imageCache[anime.mal_id].length === 0) {
        await fetchAnimeImages(anime.mal_id);
        prefetchedCount++;
        await new Promise(r => setTimeout(r, 350));
      }
    }

    if (prefetchedCount > 0) {
      await saveImageCacheToDisk();
      console.log(`[Preload] Prefetched ${prefetchedCount} upcoming anime galleries to disk.`);
    }
  } catch (err) {
    console.warn('[Preload] Background prefetch error:', err.message);
  }
}

// Save anime catalog cache to disk
async function saveCacheToDisk() {
  try {
    await writeFileAtomic(CACHE_FILE, JSON.stringify(animeCache, null, 2));
  } catch (err) {
    console.error('Failed to save cache to disk:', err.message);
  }
}

// Graceful shutdown helper
function gracefulShutdown(reason) {
  console.log(`[Auto-Close] ${reason} - Shutting down server...`);
  if (server) {
    server.close(() => {
      process.exit(0);
    });
  }
  setTimeout(() => process.exit(0), 1500).unref();
}

// Watchdog timer: checks for absent heartbeats
setInterval(() => {
  const uptime = Date.now() - serverStartTime;
  if (uptime > STARTUP_GRACE_PERIOD_MS) {
    const timeSinceLastHeartbeat = Date.now() - lastHeartbeat;
    if (timeSinceLastHeartbeat > HEARTBEAT_TIMEOUT_MS) {
      gracefulShutdown(`No client heartbeat for ${Math.round(timeSinceLastHeartbeat / 1000)}s`);
    }
  }
}, 2000).unref();

// Open browser automatically
function openBrowser() {
  if (process.env.AUTO_OPEN === 'false' || process.argv.includes('--no-open')) {
    return;
  }
  const url = `http://localhost:${PORT}`;
  console.log(`Opening browser tab at ${url}...`);
  const cmd = process.platform === 'win32'
    ? `start "" "${url}"`
    : process.platform === 'darwin'
    ? `open "${url}"`
    : `xdg-open "${url}"`;

  exec(cmd, (err) => {
    if (err) {
      console.error('Failed to open browser tab automatically:', err.message);
    }
  });
}

// ======================= API ENDPOINTS =======================

// Health Check
app.get('/api/health', async (req, res) => {
  let watchedCount = 0;
  try {
    const doc = await readWatchedXmlFile(WATCHED_FILE);
    watchedCount = doc.animes.length;
  } catch {
    watchedCount = 0;
  }

  res.json({
    status: 'ok',
    port: PORT,
    uptime: Math.round(process.uptime()),
    cacheCount: animeCache.length,
    galleryCacheCount: Object.keys(imageCache).length,
    watchedCount
  });
});

// Heartbeat endpoint (called every 2.5s by active frontend)
app.post('/api/heartbeat', (req, res) => {
  lastHeartbeat = Date.now();
  if (shutdownTimeout) {
    clearTimeout(shutdownTimeout);
    shutdownTimeout = null;
  }
  res.json({ ok: true, timestamp: lastHeartbeat });
});

// Shutdown beacon endpoint (called by frontend onbeforeunload / pagehide)
app.post('/api/shutdown', (req, res) => {
  res.json({ ok: true, shuttingDown: true });

  if (!shutdownTimeout) {
    shutdownTimeout = setTimeout(() => {
      gracefulShutdown('Tab closed (beacon received and grace period expired)');
    }, SHUTDOWN_GRACE_MS);
  }
});

// Helper: reload unskipped_predictions.json into memory and re-sort animeCache
async function reloadPredictionsAndResort() {
  const rawPred = await fs.readFile(PREDICTIONS_FILE, 'utf-8');
  const parsedPred = JSON.parse(rawPred);
  if (parsedPred && typeof parsedPred === 'object') {
    watchedPredictions = parsedPred;
    applyWatchedPredictions(animeCache);
    console.log(`Reloaded ${Object.keys(watchedPredictions).length} Unskipped Predictor scores and re-sorted catalog.`);
  }
}

function runPredictorRefresh() {
  if (predictorState.status === 'running') {
    return false;
  }
  const scriptPath = path.join(__dirname, 'scripts', 'refresh_unskipped_predictions.py');
  predictorState.status = 'running';
  predictorState.lastError = null;

  const child = spawn('python', [scriptPath], { cwd: __dirname, stdio: 'inherit' });
  child.on('error', (err) => {
    predictorState.status = 'error';
    predictorState.lastError = err.message;
  });
  child.on('close', async (code) => {
    if (code === 0) {
      try {
        await reloadPredictionsAndResort();
        predictorState.status = 'done';
        predictorState.lastCompletedAt = Date.now();
      } catch (err) {
        predictorState.status = 'error';
        predictorState.lastError = err.message;
      }
    } else {
      predictorState.status = 'error';
      predictorState.lastError = `Predictor exited with code ${code}`;
    }
  });
  return true;
}

// Get predictor status
app.get('/api/predictor/status', (req, res) => {
  res.json({
    ...predictorState,
    predictionCount: Object.keys(watchedPredictions).length
  });
});

// Manually trigger Unskipped Predictor refresh and re-sort
app.post('/api/predictor/refresh', (req, res) => {
  const started = runPredictorRefresh();
  res.json({ ok: true, started, status: predictorState.status });
});

// Get Top Anime List ordered by Popularity Rank
app.get('/api/anime/top', async (req, res) => {
  try {
    if (animeCache.length > 0) {
      return res.json({ data: animeCache });
    }

    console.log('Cache empty. Fetching initial popularity pages from Tenrai API...');
    const seenIds = new Set();
    const initialPages = 4;

    for (let page = 1; page <= initialPages; page++) {
      const pageData = await fetchTopByPopularityPage(page);
      for (const anime of pageData) {
        if (anime.popularity && !seenIds.has(anime.mal_id)) {
          seenIds.add(anime.mal_id);
          animeCache.push(normalizeAnimeEntry(anime));
        }
      }
      await new Promise(r => setTimeout(r, 350));
    }

    sortByPopularity(animeCache);
    await saveCacheToDisk();
    res.json({ data: animeCache });
  } catch (error) {
    console.error('Error fetching top anime by popularity:', error.message);
    res.status(500).json({ error: 'Failed to fetch anime data', message: error.message });
  }
});

// Load more popularity-ranked anime progressively
app.get('/api/anime/load-more', async (req, res) => {
  try {
    const startPage = parseInt(req.query.startPage, 10) || 1;
    const pagesToLoad = parseInt(req.query.pages, 10) || 2;

    const newAnime = [];
    const seenIds = new Set(animeCache.map(a => a.mal_id));

    for (let page = startPage; page < startPage + pagesToLoad; page++) {
      const pageData = await fetchTopByPopularityPage(page);
      if (pageData.length === 0) break;

      for (const anime of pageData) {
        if (anime.popularity && !seenIds.has(anime.mal_id)) {
          seenIds.add(anime.mal_id);
          const entry = normalizeAnimeEntry(anime);
          newAnime.push(entry);
          animeCache.push(entry);
        }
      }

      if (page < startPage + pagesToLoad - 1) {
        await new Promise(r => setTimeout(r, 350));
      }
    }

    if (newAnime.length > 0) {
      sortByPopularity(animeCache);
      sortByPopularity(newAnime);
      saveCacheToDisk().catch(() => {});
    }

    res.json({ data: newAnime });
  } catch (error) {
    console.error('Error in load-more:', error.message);
    res.status(500).json({ error: 'Failed to load more anime' });
  }
});

// Get additional images for specific anime (returns in <1ms when cached)
app.get('/api/anime/:malId/images', async (req, res) => {
  try {
    const malId = parseInt(req.params.malId, 10);
    if (!malId || Number.isNaN(malId)) {
      return res.status(400).json({ error: 'Invalid MAL ID' });
    }

    const images = await fetchAnimeImages(malId);
    res.json({ malId, images });
  } catch (error) {
    console.error('Error in images endpoint:', error.message);
    res.status(500).json({ error: 'Failed to fetch images', images: [] });
  }
});

// Read progress (synced with animelist.xml)
app.get('/api/progress', async (req, res) => {
  try {
    const result = await enqueueStateOperation(async () => {
      const { progress: synced, statusById } = await loadSyncedState();
      return { ...synced, statusById, canUndo: sessionUndoStack.length > 0 };
    });
    res.json(result);
  } catch (error) {
    console.error('Error reading progress:', error.message);
    res.status(500).json({ error: 'Failed to read progress' });
  }
});

// Read lightweight metadata for entries in watched.xml (covers entries outside anime_cache.json)
app.get('/api/watched/metadata', async (req, res) => {
  try {
    const { watchedDoc } = await enqueueStateOperation(() => loadSyncedState());
    const entries = (watchedDoc.animes || [])
      .map(entry => ({
        mal_id: parseInt(entry.series_animedb_id, 10),
        title: String(entry.series_title || ''),
        type: entry.series_type || 'TV',
        episodes: parseInt(entry.series_episodes, 10) || 0,
        status: entry.my_status || 'Completed'
      }))
      .filter(entry => Number.isInteger(entry.mal_id) && entry.mal_id > 0);
    res.json({ entries });
  } catch (error) {
    console.error('Error reading watched metadata:', error.message);
    res.status(500).json({ error: 'Failed to read watched metadata' });
  }
});

// Update progress
app.post('/api/progress', async (req, res) => {
  try {
    const result = await enqueueStateOperation(async () => {
      const watchedDoc = await ensureWatchedXmlFile(WATCHED_FILE);
      const { progress: synced } = syncProgressWithWatchedXml(req.body, watchedDoc);
      await writeProgressFile(synced);
      return synced;
    });
    res.json({ success: true, progress: result });
  } catch (error) {
    console.error('Error saving progress:', error.message);
    res.status(500).json({ error: 'Failed to save progress' });
  }
});

// Mark anime as watched (persists to watched.xml and progress.json)
app.post('/api/watched', async (req, res) => {
  try {
    const malId = parseInt(req.body?.mal_id, 10);
    if (!Number.isInteger(malId) || malId <= 0) {
      return res.status(400).json({ error: 'Invalid MAL ID' });
    }

    const animeMeta = await resolveAnimeMetadata(malId, req.body);

    const progress = await enqueueStateOperation(async () => {
      const { watchedDoc, progress: current } = await loadSyncedState();

      const snapshot = createUndoSnapshot(watchedDoc, current, malId);
      if (upsertWatchedAnime(watchedDoc, animeMeta)) {
        await writeWatchedXmlFile(WATCHED_FILE, watchedDoc);
      }

      sessionUndoStack.push(snapshot);
      current.skippedAnime = current.skippedAnime.filter(id => id !== malId);
      if (!current.coveredAnime.includes(malId)) {
        current.coveredAnime.push(malId);
      }
      if (!current.watchedAnime.includes(malId)) {
        current.watchedAnime.push(malId);
      }

      await writeProgressFile(current);
      return current;
    });

    res.json({ success: true, progress });
  } catch (error) {
    console.error('Error marking as watched:', error.message);
    res.status(500).json({ error: 'Failed to mark as watched' });
  }
});

// Skip anime
app.post('/api/skip', async (req, res) => {
  try {
    const malId = parseInt(req.body?.mal_id, 10);
    if (!Number.isInteger(malId) || malId <= 0) {
      return res.status(400).json({ error: 'Invalid MAL ID' });
    }

    const progress = await enqueueStateOperation(async () => {
      const { watchedDoc, progress: current } = await loadSyncedState();

      const snapshot = createUndoSnapshot(watchedDoc, current, malId);
      if (removeWatchedAnime(watchedDoc, malId)) {
        await writeWatchedXmlFile(WATCHED_FILE, watchedDoc);
      }

      sessionUndoStack.push(snapshot);
      current.watchedAnime = current.watchedAnime.filter(id => id !== malId);
      if (!current.coveredAnime.includes(malId)) {
        current.coveredAnime.push(malId);
      }
      if (!current.skippedAnime.includes(malId)) {
        current.skippedAnime.push(malId);
      }

      await writeProgressFile(current);
      return current;
    });

    res.json({ success: true, progress });
  } catch (error) {
    console.error('Error skipping anime:', error.message);
    res.status(500).json({ error: 'Failed to skip anime' });
  }
});

// Undo last action taken during this session (restores prior animelist.xml entry if one existed)
app.post('/api/undo', async (req, res) => {
  try {
    const result = await enqueueStateOperation(async () => {
      const { watchedDoc, progress: current } = await loadSyncedState();

      const lastAction = sessionUndoStack.pop();
      let undoneMalId = null;
      if (lastAction) {
        const { malId, prevXmlEntry, wasCovered, wasWatched, wasSkipped } = lastAction;
        undoneMalId = malId;
        const targetId = String(malId);

        current.coveredAnime = current.coveredAnime.filter(id => id !== malId);
        current.watchedAnime = current.watchedAnime.filter(id => id !== malId);
        current.skippedAnime = current.skippedAnime.filter(id => id !== malId);
        if (wasCovered) current.coveredAnime.push(malId);
        if (wasWatched) current.watchedAnime.push(malId);
        if (wasSkipped) current.skippedAnime.push(malId);

        const existingIdx = watchedDoc.animes.findIndex(a => String(a.series_animedb_id).trim() === targetId);
        if (prevXmlEntry) {
          if (existingIdx >= 0) {
            watchedDoc.animes[existingIdx] = { ...prevXmlEntry };
          } else {
            watchedDoc.animes.push({ ...prevXmlEntry });
          }
          recomputeMyInfoCounts(watchedDoc);
          await writeWatchedXmlFile(WATCHED_FILE, watchedDoc);
        } else if (existingIdx >= 0 && removeWatchedAnime(watchedDoc, malId)) {
          await writeWatchedXmlFile(WATCHED_FILE, watchedDoc);
        }
        await writeProgressFile(current);
      }

      const { statusById } = syncProgressWithWatchedXml(current, watchedDoc);
      return {
        progress: { ...current, statusById, canUndo: sessionUndoStack.length > 0 },
        undone: undoneMalId
      };
    });

    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Error undoing action:', error.message);
    res.status(500).json({ error: 'Failed to undo' });
  }
});

function extractSearchImageUrl(anime) {
  return (
    anime?.images?.main ||
    anime?.image_url ||
    anime?.images?.webp?.large_image_url ||
    anime?.images?.webp?.image_url ||
    anime?.images?.jpg?.large_image_url ||
    anime?.images?.jpg?.image_url ||
    ''
  );
}

// Search anime across catalog, watched.xml, and Tenrai API
app.get('/api/anime/search', async (req, res) => {
  try {
    const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!rawQuery) {
      return res.json({ results: [] });
    }

    const queryLower = rawQuery.toLowerCase();
    const numericQuery = /^\d+$/.test(rawQuery) ? parseInt(rawQuery, 10) : null;
    const { watchedDoc, progress, statusById } = await loadSyncedState();

    const watchedSet = new Set(progress.watchedAnime);
    const skippedSet = new Set(progress.skippedAnime);
    const getStatus = (malId) => {
      if (statusById && statusById[malId]) return statusById[malId];
      if (watchedSet.has(malId)) return 'Completed';
      if (skippedSet.has(malId)) return 'skipped';
      return 'uncovered';
    };

    const matchesById = new Map();

    const upsertMatch = (anime, sourceRank = 1) => {
      const malId = Number(anime.mal_id);
      if (!Number.isInteger(malId) || malId <= 0) return;

      const existing = matchesById.get(malId);
      const nextImage = extractSearchImageUrl(anime);

      if (existing) {
        if (!existing.title_english && anime.title_english) {
          existing.title_english = anime.title_english;
        }
        if (!existing.title_japanese && anime.title_japanese) {
          existing.title_japanese = anime.title_japanese;
        }
        if (!existing.image_url && nextImage) {
          existing.image_url = nextImage;
        }
        if (!existing.score && anime.score) {
          existing.score = anime.score;
        }
        if (!existing.popularity && anime.popularity) {
          existing.popularity = anime.popularity;
        }
        if ((!existing.episodes || existing.episodes === 0) && anime.episodes) {
          existing.episodes = anime.episodes;
        }
        return;
      }

      matchesById.set(malId, {
        mal_id: malId,
        title: anime.title || `Anime #${malId}`,
        title_english: anime.title_english || null,
        title_japanese: anime.title_japanese || null,
        score: anime.score || 0,
        popularity: anime.popularity || null,
        type: anime.type || 'TV',
        episodes: anime.episodes || 0,
        image_url: nextImage,
        url: anime.url || `https://myanimelist.net/anime/${malId}`,
        status: getStatus(malId),
        _sourceRank: sourceRank
      });
    };

    for (const anime of animeCache) {
      const titleMatch = anime.title && anime.title.toLowerCase().includes(queryLower);
      const englishMatch = anime.title_english && anime.title_english.toLowerCase().includes(queryLower);
      const japaneseMatch = anime.title_japanese && anime.title_japanese.toLowerCase().includes(queryLower);
      const idMatch = numericQuery !== null && anime.mal_id === numericQuery;

      if (titleMatch || englishMatch || japaneseMatch || idMatch) {
        upsertMatch(anime, 1);
      }
    }

    // Also search entries in watched.xml that may not be in animeCache
    const xmlEntries = Array.isArray(watchedDoc?.animes) ? watchedDoc.animes : [];

    for (const entry of xmlEntries) {
      const malId = parseInt(entry.series_animedb_id, 10);
      if (!Number.isInteger(malId) || malId <= 0) continue;
      const title = String(entry.series_title || '');
      const titleMatch = title.toLowerCase().includes(queryLower);
      const idMatch = numericQuery !== null && malId === numericQuery;

      if (titleMatch || idMatch) {
        upsertMatch({
          mal_id: malId,
          title,
          type: entry.series_type || 'TV',
          episodes: parseInt(entry.series_episodes, 10) || 0
        }, 0);
      }
    }

    // Supplement with live Tenrai API search so users can find any anime on MAL
    // (including entries outside the top-N popularity cache or matched by English title)
    if (process.env.DISABLE_REMOTE_SEARCH !== 'true') {
      if (numericQuery !== null) {
        const fetched = await fetchAnimeById(numericQuery);
        if (fetched) {
          upsertMatch(fetched, 2);
        }
      } else if (rawQuery.length >= 2) {
        const remoteResults = await searchAnime(rawQuery, 25);
        for (const anime of remoteResults) {
          upsertMatch(anime, 2);
        }
      }
    }

    const results = Array.from(matchesById.values())
      .sort((a, b) => (a.popularity || 999999) - (b.popularity || 999999))
      .slice(0, 50)
      .map(({ _sourceRank, ...rest }) => rest);

    res.json({ results });
  } catch (error) {
    console.error('Error searching anime:', error.message);
    res.status(500).json({ error: 'Failed to search anime' });
  }
});

// Update status of any anime (from main buttons, history panel, or search)
app.post('/api/anime/:malId/status', async (req, res) => {
  try {
    const malId = parseInt(req.params.malId, 10);
    const { status } = req.body || {};

    if (!Number.isInteger(malId) || malId <= 0) {
      return res.status(400).json({ error: 'Invalid MAL ID' });
    }

    const rawStatus = String(status || '').trim().toLowerCase();
    const canonicalMalStatus = normalizeMalStatus(rawStatus);
    const isSpecialStatus = rawStatus === 'skipped' || rawStatus === 'uncovered';

    if (!canonicalMalStatus && !isSpecialStatus) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const animeMeta = canonicalMalStatus
      ? await resolveAnimeMetadata(malId, req.body)
      : null;

    const result = await enqueueStateOperation(async () => {
      const { watchedDoc, progress: current } = await loadSyncedState();

      const snapshot = createUndoSnapshot(watchedDoc, current, malId);
      current.coveredAnime = current.coveredAnime.filter(id => id !== malId);
      current.watchedAnime = current.watchedAnime.filter(id => id !== malId);
      current.skippedAnime = current.skippedAnime.filter(id => id !== malId);

      if (canonicalMalStatus) {
        sessionUndoStack.push(snapshot);
        current.coveredAnime.push(malId);
        if (canonicalMalStatus === 'Completed') {
          current.watchedAnime.push(malId);
        }
        if (upsertAnimeWithStatus(watchedDoc, animeMeta, canonicalMalStatus)) {
          await writeWatchedXmlFile(WATCHED_FILE, watchedDoc);
        }
      } else {
        if (removeWatchedAnime(watchedDoc, malId)) {
          await writeWatchedXmlFile(WATCHED_FILE, watchedDoc);
        }
        if (rawStatus === 'skipped') {
          sessionUndoStack.push(snapshot);
          current.coveredAnime.push(malId);
          current.skippedAnime.push(malId);
        }
      }

      await writeProgressFile(current);
      const { statusById } = syncProgressWithWatchedXml(current, watchedDoc);
      return { ...current, statusById, canUndo: sessionUndoStack.length > 0 };
    });

    res.json({ success: true, progress: result });
  } catch (error) {
    console.error('Error updating anime status:', error.message);
    res.status(500).json({ error: 'Failed to update status' });
  }
});

// Start server
let server;

initializeData().then(() => {
  server = app.listen(PORT, () => {
    console.log(`Anime List Browser running at http://localhost:${PORT}`);
    openBrowser();
    prefetchUpcomingGalleries(25).catch(() => {});
    if (process.env.DISABLE_PREDICTOR_REFRESH !== 'true') {
      console.log('Starting Unskipped Predictor refresh in background...');
      runPredictorRefresh();
    }
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`Port ${PORT} is already active. Opening browser tab...`);
      openBrowser();
      setTimeout(() => process.exit(0), 1000);
    } else {
      console.error('Server error:', err);
      process.exit(1);
    }
  });
}).catch(err => {
  console.error('Failed to initialize server:', err);
  process.exit(1);
});
