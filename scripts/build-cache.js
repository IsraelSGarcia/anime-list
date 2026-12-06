const axios = require('axios');
const fs = require('fs').promises;
const path = require('path');

const CACHE_FILE = path.join(__dirname, '..', 'data', 'anime_cache.json');
const TENRAI_API = 'https://api.tenrai.org/v1';

async function fetchPageWithRetry(page, maxRetries = 4) {
  let delay = 600;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const response = await axios.get(`${TENRAI_API}/top/anime`, {
        params: { page, limit: 25 },
        timeout: 10000,
        headers: {
          'User-Agent': 'AnimeListBrowser/1.0'
        }
      });
      return response.data.data || [];
    } catch (err) {
      if (err.response && err.response.status === 429) {
        console.log(`[RateLimit] Page ${page}: waiting ${delay}ms before retry (attempt ${attempt + 1}/${maxRetries})...`);
        await new Promise(r => setTimeout(r, delay));
        delay = Math.min(delay * 2, 4000);
      } else {
        console.error(`[Error] Page ${page}: ${err.message}`);
        if (attempt === maxRetries - 1) return [];
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }
  return [];
}

async function buildCache(targetPages = 80) {
  console.log(`Starting cache build for pages 1 to ${targetPages}...`);
  const animeList = [];
  const seenIds = new Set();

  for (let page = 1; page <= targetPages; page++) {
    const rawItems = await fetchPageWithRetry(page);
    let addedCount = 0;

    for (const anime of rawItems) {
      if (anime.rank && !seenIds.has(anime.mal_id)) {
        seenIds.add(anime.mal_id);
        const mainImage = anime.images?.webp?.large_image_url ||
                          anime.images?.webp?.image_url ||
                          anime.images?.jpg?.large_image_url ||
                          anime.images?.jpg?.image_url ||
                          'https://via.placeholder.com/225x350?text=No+Image';

        animeList.push({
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
        addedCount++;
      }
    }

    if (page % 10 === 0 || page === targetPages) {
      console.log(`Progress: Page ${page}/${targetPages} completed (${animeList.length} anime indexed).`);
    }

    // Rate limiting: wait 350ms between requests
    await new Promise(r => setTimeout(r, 350));
  }

  // Sort by rank ascending
  animeList.sort((a, b) => a.rank - b.rank);

  await fs.writeFile(CACHE_FILE, JSON.stringify(animeList, null, 2), 'utf-8');
  console.log(`Cache successfully built with ${animeList.length} ranked anime saved to ${CACHE_FILE}`);
}

if (require.main === module) {
  buildCache(80).catch(err => {
    console.error('Fatal error building cache:', err);
    process.exit(1);
  });
}

module.exports = { buildCache, fetchPageWithRetry };
