const express = require('express');
const cors = require('cors');
const axios = require('axios');
const fs = require('fs').promises;
const path = require('path');
const { exec } = require('child_process');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 48291;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Tenrai API base URL (drop-in successor for Jikan v4)
const TENRAI_API = 'https://api.tenrai.org/v1';

// File paths
const WATCHED_FILE = path.join(__dirname, 'watched.txt');
const PROGRESS_FILE = path.join(__dirname, 'progress.json');
const DATA_DIR = path.join(__dirname, 'data');
const CACHE_FILE = path.join(DATA_DIR, 'anime_cache.json');
const IMAGE_CACHE_FILE = path.join(DATA_DIR, 'image_cache.json');

// In-memory cache storage
let animeCache = [];
const imageCache = {};
let isSavingImageCache = false;

// Keepalive / Heartbeat state
let lastHeartbeat = Date.now();
const serverStartTime = Date.now();
let shutdownTimeout = null;

const STARTUP_GRACE_PERIOD_MS = 20000; // 20s for browser to launch and connect
const HEARTBEAT_TIMEOUT_MS = 8000;     // 8s without heartbeat triggers shutdown
const SHUTDOWN_GRACE_MS = 2500;        // 2.5s grace period on tab close (protects F5 refresh)

// Initialize data files and cache
async function initializeData() {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
  } catch (err) {
    console.error('Error creating data directory:', err.message);
  }

  try {
    await fs.access(WATCHED_FILE);
  } catch {
    await fs.writeFile(WATCHED_FILE, '', 'utf-8');
  }

  try {
    await fs.access(PROGRESS_FILE);
  } catch {
    const initialProgress = {
      coveredAnime: [],
      watchedAnime: [],
      skippedAnime: []
    };
    await fs.writeFile(PROGRESS_FILE, JSON.stringify(initialProgress, null, 2), 'utf-8');
  }

  // Load anime catalog cache from disk
  try {
    const raw = await fs.readFile(CACHE_FILE, 'utf-8');
    animeCache = JSON.parse(raw);
    console.log(`Loaded ${animeCache.length} anime from disk cache.`);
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

// Fetch a single page from Tenrai API with backoff retry
async function fetchTenraiPage(page, maxRetries = 3) {
  let delay = 500;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const response = await axios.get(`${TENRAI_API}/top/anime`, {
        params: { page, limit: 25 },
        timeout: 10000,
        headers: { 'User-Agent': 'AnimeListBrowser/1.0' }
      });
      return response.data.data || [];
    } catch (err) {
      if (err.response && err.response.status === 429) {
        console.warn(`[Tenrai 429] Rate limit hit on page ${page}. Waiting ${delay}ms...`);
        await new Promise(r => setTimeout(r, delay));
        delay = Math.min(delay * 2, 3000);
      } else {
        console.error(`[Tenrai Error] Page ${page}: ${err.message}`);
        if (attempt === maxRetries - 1) return [];
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }
  return [];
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
      headers: { 'User-Agent': 'AnimeListBrowser/1.0' }
    });

    const pictures = response.data.data || [];
    const images = pictures.map(pic =>
      pic.webp?.large_image_url ||
      pic.webp?.image_url ||
      pic.jpg?.large_image_url ||
      pic.jpg?.image_url
    ).filter(Boolean);

    imageCache[malId] = images;
    // Persist to disk asynchronously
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
    const progressRaw = await fs.readFile(PROGRESS_FILE, 'utf-8').catch(() => '{}');
    const progress = JSON.parse(progressRaw);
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
    await fs.writeFile(CACHE_FILE, JSON.stringify(animeCache, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save cache to disk:', err.message);
  }
}

// Graceful shutdown helper
function gracefulShutdown(reason) {
  console.log(`[Auto-Close] ${reason} - Shutting down server...`);
  server.close(() => {
    process.exit(0);
  });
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
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    port: PORT,
    uptime: Math.round(process.uptime()),
    cacheCount: animeCache.length,
    galleryCacheCount: Object.keys(imageCache).length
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

// Get Top Anime List
app.get('/api/anime/top', async (req, res) => {
  try {
    if (animeCache.length > 0) {
      return res.json({ data: animeCache });
    }

    console.log('Cache empty. Fetching initial pages from Tenrai API...');
    const seenIds = new Set();
    const initialPages = 4;

    for (let page = 1; page <= initialPages; page++) {
      const pageData = await fetchTenraiPage(page);
      for (const anime of pageData) {
        if (anime.rank && !seenIds.has(anime.mal_id)) {
          seenIds.add(anime.mal_id);
          const mainImage = anime.images?.webp?.large_image_url ||
                            anime.images?.webp?.image_url ||
                            anime.images?.jpg?.large_image_url ||
                            anime.images?.jpg?.image_url ||
                            'https://via.placeholder.com/225x350?text=No+Image';

          animeCache.push({
            mal_id: anime.mal_id,
            title: anime.title,
            title_english: anime.title_english || null,
            rank: anime.rank,
            score: anime.score || 0,
            url: anime.url || `https://myanimelist.net/anime/${anime.mal_id}`,
            images: {
              main: mainImage,
              gallery: null
            }
          });
        }
      }
      await new Promise(r => setTimeout(r, 350));
    }

    animeCache.sort((a, b) => a.rank - b.rank);
    await saveCacheToDisk();
    res.json({ data: animeCache });
  } catch (error) {
    console.error('Error fetching top anime:', error.message);
    res.status(500).json({ error: 'Failed to fetch anime data', message: error.message });
  }
});

// Load more anime progressively
app.get('/api/anime/load-more', async (req, res) => {
  try {
    const startPage = parseInt(req.query.startPage, 10) || 1;
    const pagesToLoad = parseInt(req.query.pages, 10) || 2;

    const newAnime = [];
    const seenIds = new Set(animeCache.map(a => a.mal_id));

    for (let page = startPage; page < startPage + pagesToLoad; page++) {
      const pageData = await fetchTenraiPage(page);
      if (pageData.length === 0) break;

      for (const anime of pageData) {
        if (anime.rank && !seenIds.has(anime.mal_id)) {
          seenIds.add(anime.mal_id);
          const mainImage = anime.images?.webp?.large_image_url ||
                            anime.images?.webp?.image_url ||
                            anime.images?.jpg?.large_image_url ||
                            anime.images?.jpg?.image_url ||
                            'https://via.placeholder.com/225x350?text=No+Image';

          const entry = {
            mal_id: anime.mal_id,
            title: anime.title,
            title_english: anime.title_english || null,
            rank: anime.rank,
            score: anime.score || 0,
            url: anime.url || `https://myanimelist.net/anime/${anime.mal_id}`,
            images: {
              main: mainImage,
              gallery: null
            }
          };

          newAnime.push(entry);
          animeCache.push(entry);
        }
      }

      if (page < startPage + pagesToLoad - 1) {
        await new Promise(r => setTimeout(r, 350));
      }
    }

    if (newAnime.length > 0) {
      animeCache.sort((a, b) => a.rank - b.rank);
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
    if (!malId || isNaN(malId)) {
      return res.status(400).json({ error: 'Invalid MAL ID' });
    }

    const images = await fetchAnimeImages(malId);
    res.json({ malId, images });
  } catch (error) {
    console.error('Error in images endpoint:', error.message);
    res.status(500).json({ error: 'Failed to fetch images', images: [] });
  }
});

// Read progress
app.get('/api/progress', async (req, res) => {
  try {
    const data = await fs.readFile(PROGRESS_FILE, 'utf-8');
    const progress = JSON.parse(data);
    res.json(progress);
  } catch (error) {
    console.error('Error reading progress:', error.message);
    res.status(500).json({ error: 'Failed to read progress' });
  }
});

// Update progress
app.post('/api/progress', async (req, res) => {
  try {
    const progress = req.body;
    await fs.writeFile(PROGRESS_FILE, JSON.stringify(progress, null, 2), 'utf-8');
    res.json({ success: true });
  } catch (error) {
    console.error('Error saving progress:', error.message);
    res.status(500).json({ error: 'Failed to save progress' });
  }
});

// Mark anime as watched
app.post('/api/watched', async (req, res) => {
  try {
    const { title, rank, url, mal_id } = req.body;

    const entry = `#${rank} - ${title}\nMAL ID: ${mal_id}\nLink: ${url}\n\n`;
    await fs.appendFile(WATCHED_FILE, entry, 'utf-8');

    const progressData = await fs.readFile(PROGRESS_FILE, 'utf-8');
    const progress = JSON.parse(progressData);

    if (!Array.isArray(progress.coveredAnime)) progress.coveredAnime = [];
    if (!Array.isArray(progress.watchedAnime)) progress.watchedAnime = [];
    if (!Array.isArray(progress.skippedAnime)) progress.skippedAnime = [];

    if (!progress.coveredAnime.includes(mal_id)) {
      progress.coveredAnime.push(mal_id);
    }
    if (!progress.watchedAnime.includes(mal_id)) {
      progress.watchedAnime.push(mal_id);
    }

    await fs.writeFile(PROGRESS_FILE, JSON.stringify(progress, null, 2), 'utf-8');
    res.json({ success: true, progress });
  } catch (error) {
    console.error('Error marking as watched:', error.message);
    res.status(500).json({ error: 'Failed to mark as watched' });
  }
});

// Skip anime
app.post('/api/skip', async (req, res) => {
  try {
    const { mal_id } = req.body;

    const progressData = await fs.readFile(PROGRESS_FILE, 'utf-8');
    const progress = JSON.parse(progressData);

    if (!Array.isArray(progress.coveredAnime)) progress.coveredAnime = [];
    if (!Array.isArray(progress.watchedAnime)) progress.watchedAnime = [];
    if (!Array.isArray(progress.skippedAnime)) progress.skippedAnime = [];

    if (!progress.coveredAnime.includes(mal_id)) {
      progress.coveredAnime.push(mal_id);
    }
    if (!progress.skippedAnime.includes(mal_id)) {
      progress.skippedAnime.push(mal_id);
    }

    await fs.writeFile(PROGRESS_FILE, JSON.stringify(progress, null, 2), 'utf-8');
    res.json({ success: true, progress });
  } catch (error) {
    console.error('Error skipping anime:', error.message);
    res.status(500).json({ error: 'Failed to skip anime' });
  }
});

// Undo last action
app.post('/api/undo', async (req, res) => {
  try {
    const progressData = await fs.readFile(PROGRESS_FILE, 'utf-8');
    const progress = JSON.parse(progressData);

    if (!Array.isArray(progress.coveredAnime)) progress.coveredAnime = [];
    if (!Array.isArray(progress.watchedAnime)) progress.watchedAnime = [];
    if (!Array.isArray(progress.skippedAnime)) progress.skippedAnime = [];

    const lastMalId = progress.coveredAnime.pop();

    if (lastMalId) {
      progress.watchedAnime = progress.watchedAnime.filter(id => id !== lastMalId);
      progress.skippedAnime = progress.skippedAnime.filter(id => id !== lastMalId);

      const watchedContent = await fs.readFile(WATCHED_FILE, 'utf-8');
      const entries = watchedContent.split('\n\n').filter(e => e.trim());

      if (entries.length > 0) {
        const lastEntry = entries[entries.length - 1];
        if (lastEntry.includes(`MAL ID: ${lastMalId}`)) {
          entries.pop();
          await fs.writeFile(
            WATCHED_FILE,
            entries.length > 0 ? entries.join('\n\n') + '\n\n' : '',
            'utf-8'
          );
        }
      }
    }

    await fs.writeFile(PROGRESS_FILE, JSON.stringify(progress, null, 2), 'utf-8');
    res.json({ success: true, progress, undone: lastMalId });
  } catch (error) {
    console.error('Error undoing action:', error.message);
    res.status(500).json({ error: 'Failed to undo' });
  }
});

// Update status of any anime (from history panel)
app.post('/api/anime/:malId/status', async (req, res) => {
  try {
    const malId = parseInt(req.params.malId, 10);
    const { status } = req.body;

    const progressData = await fs.readFile(PROGRESS_FILE, 'utf-8');
    const progress = JSON.parse(progressData);

    if (!Array.isArray(progress.coveredAnime)) progress.coveredAnime = [];
    if (!Array.isArray(progress.watchedAnime)) progress.watchedAnime = [];
    if (!Array.isArray(progress.skippedAnime)) progress.skippedAnime = [];

    progress.coveredAnime = progress.coveredAnime.filter(id => id !== malId);
    progress.watchedAnime = progress.watchedAnime.filter(id => id !== malId);
    progress.skippedAnime = progress.skippedAnime.filter(id => id !== malId);

    if (status === 'watched') {
      progress.coveredAnime.push(malId);
      progress.watchedAnime.push(malId);
    } else if (status === 'skipped') {
      progress.coveredAnime.push(malId);
      progress.skippedAnime.push(malId);
    }

    await fs.writeFile(PROGRESS_FILE, JSON.stringify(progress, null, 2), 'utf-8');
    res.json({ success: true, progress });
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
    // Pre-cache galleries in the background after startup
    prefetchUpcomingGalleries(25).catch(() => {});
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
