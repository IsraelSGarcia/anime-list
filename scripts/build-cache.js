const fs = require('fs').promises;
const path = require('path');
const {
  fetchTopByPopularityPage,
  normalizeAnimeEntry,
  sortByPopularity
} = require('../lib/tenrai-api');
const { writeFileAtomic } = require('../lib/watched-xml');

const CACHE_FILE = path.join(__dirname, '..', 'data', 'anime_cache.json');

async function buildCache(targetPages = 80) {
  console.log(`Starting popularity cache build for pages 1 to ${targetPages}...`);
  const animeList = [];
  const seenIds = new Set();

  for (let page = 1; page <= targetPages; page++) {
    const rawItems = await fetchTopByPopularityPage(page, {
      maxRetries: 4,
      initialDelayMs: 600,
      maxDelayMs: 4000
    });

    for (const anime of rawItems) {
      if (anime.popularity && !seenIds.has(anime.mal_id)) {
        seenIds.add(anime.mal_id);
        animeList.push(normalizeAnimeEntry(anime));
      }
    }

    if (page % 10 === 0 || page === targetPages) {
      console.log(`Progress: Page ${page}/${targetPages} completed (${animeList.length} anime indexed).`);
    }

    // Rate limiting: wait 350ms between requests
    await new Promise(r => setTimeout(r, 350));
  }

  sortByPopularity(animeList);

  await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
  await writeFileAtomic(CACHE_FILE, JSON.stringify(animeList, null, 2));
  console.log(`Cache successfully built with ${animeList.length} popularity-ranked anime saved to ${CACHE_FILE}`);
}

if (require.main === module) {
  buildCache(80).catch(err => {
    console.error('Fatal error building cache:', err);
    process.exit(1);
  });
}

module.exports = { buildCache };
