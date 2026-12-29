const axios = require('axios');

const TENRAI_API = 'https://api.tenrai.org/v1';
const USER_AGENT = 'AnimeListBrowser/1.0';
const PLACEHOLDER_IMAGE = 'https://via.placeholder.com/225x350?text=No+Image';

/**
 * Fetches one page of Top Anime ordered by popularity rank from Tenrai API.
 */
async function fetchTopByPopularityPage(page, { maxRetries = 3, initialDelayMs = 500, maxDelayMs = 3000 } = {}) {
  let delay = initialDelayMs;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const response = await axios.get(`${TENRAI_API}/top/anime`, {
        params: { page, limit: 25, filter: 'bypopularity' },
        timeout: 10000,
        headers: { 'User-Agent': USER_AGENT }
      });
      return response.data.data || [];
    } catch (err) {
      if (err.response && err.response.status === 429) {
        console.warn(`[Tenrai 429] Rate limit hit on popularity page ${page}. Waiting ${delay}ms...`);
        await new Promise(r => setTimeout(r, delay));
        delay = Math.min(delay * 2, maxDelayMs);
      } else {
        console.error(`[Tenrai Error] Popularity page ${page}: ${err.message}`);
        if (attempt === maxRetries - 1) return [];
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }
  return [];
}

/**
 * Searches anime on Tenrai API by query string.
 */
async function searchAnime(query, limit = 25) {
  try {
    const response = await axios.get(`${TENRAI_API}/anime`, {
      params: { q: query, limit },
      timeout: 8000,
      headers: { 'User-Agent': USER_AGENT }
    });
    return Array.isArray(response.data?.data) ? response.data.data : [];
  } catch (err) {
    console.warn(`[Tenrai] Search failed for "${query}": ${err.message}`);
    return [];
  }
}

/**
 * Fetches full anime metadata by MAL ID as a fallback when not present in memory cache.
 */
async function fetchAnimeById(malId) {
  try {
    const response = await axios.get(`${TENRAI_API}/anime/${malId}`, {
      timeout: 10000,
      headers: { 'User-Agent': USER_AGENT }
    });
    return response.data?.data || null;
  } catch (err) {
    console.warn(`[Tenrai] Failed to fetch metadata for MAL ID ${malId}: ${err.message}`);
    return null;
  }
}

function extractMainImage(anime) {
  return (
    anime.images?.webp?.large_image_url ||
    anime.images?.webp?.image_url ||
    anime.images?.jpg?.large_image_url ||
    anime.images?.jpg?.image_url ||
    PLACEHOLDER_IMAGE
  );
}

function normalizeAnimeEntry(anime) {
  return {
    mal_id: anime.mal_id,
    title: anime.title,
    title_english: anime.title_english || null,
    popularity: anime.popularity,
    rank: anime.rank || null,
    score: anime.score || 0,
    type: anime.type || 'TV',
    episodes: anime.episodes || 0,
    url: anime.url || `https://myanimelist.net/anime/${anime.mal_id}`,
    images: {
      main: extractMainImage(anime),
      gallery: null
    }
  };
}

function isPopularityCacheValid(entries) {
  return (
    Array.isArray(entries) &&
    entries.length > 0 &&
    entries.every(item => item && typeof item.mal_id === 'number' && typeof item.popularity === 'number')
  );
}

function sortByPopularity(entries) {
  return entries.sort((a, b) => a.popularity - b.popularity);
}

module.exports = {
  TENRAI_API,
  USER_AGENT,
  fetchTopByPopularityPage,
  fetchAnimeById,
  searchAnime,
  normalizeAnimeEntry,
  isPopularityCacheValid,
  sortByPopularity
};
