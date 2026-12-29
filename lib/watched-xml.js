const fs = require('fs').promises;
const path = require('path');

const DEFAULT_MYINFO_FIELDS = [
  'user_id',
  'user_name',
  'user_export_type',
  'user_total_anime',
  'user_total_watching',
  'user_total_completed',
  'user_total_onhold',
  'user_total_dropped',
  'user_total_plantowatch'
];

const DEFAULT_ANIME_FIELDS = [
  'series_animedb_id',
  'series_title',
  'series_type',
  'series_episodes',
  'my_id',
  'my_watched_episodes',
  'my_start_date',
  'my_finish_date',
  'my_rated',
  'my_score',
  'my_storage',
  'my_storage_value',
  'my_status',
  'my_comments',
  'my_times_watched',
  'my_rewatch_value',
  'my_priority',
  'my_tags',
  'my_rewatching',
  'my_rewatching_ep',
  'my_discuss',
  'my_sns',
  'update_on_import'
];

const CDATA_FIELDS = new Set(['series_title', 'my_comments', 'my_tags']);

const STATUS_COUNT_MAP = {
  watching: 'user_total_watching',
  completed: 'user_total_completed',
  'on-hold': 'user_total_onhold',
  onhold: 'user_total_onhold',
  dropped: 'user_total_dropped',
  'plan to watch': 'user_total_plantowatch',
  plantowatch: 'user_total_plantowatch'
};

function decodeXmlEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (match, entity) => {
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'amp') return '&';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x')) {
      const code = parseInt(entity.slice(2), 16);
      return Number.isNaN(code) ? match : String.fromCodePoint(code);
    }
    if (entity.startsWith('#')) {
      const code = parseInt(entity.slice(1), 10);
      return Number.isNaN(code) ? match : String.fromCodePoint(code);
    }
    return match;
  });
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatCdata(value) {
  const safe = String(value ?? '').replace(/]]>/g, ']]]]><![CDATA[>');
  return `<![CDATA[${safe}]]>`;
}

/**
 * Deterministic scanner/parser for MyAnimeList XML export files.
 * Properly handles XML declarations, comments, CDATA sections, and nested elements.
 */
function parseXmlTree(xmlText) {
  const input = xmlText.replace(/^\uFEFF/, '');
  const len = input.length;
  let pos = 0;

  const rootContainer = { tag: '#document', children: [], text: '' };
  const stack = [rootContainer];

  while (pos < len) {
    const ltIndex = input.indexOf('<', pos);
    if (ltIndex === -1) {
      const trailing = input.slice(pos);
      if (trailing && stack.length > 1) {
        stack[stack.length - 1].text += decodeXmlEntities(trailing);
      }
      break;
    }

    if (ltIndex > pos) {
      const textChunk = input.slice(pos, ltIndex);
      if (stack.length > 1) {
        stack[stack.length - 1].text += decodeXmlEntities(textChunk);
      }
    }

    if (input.startsWith('<!--', ltIndex)) {
      const endComment = input.indexOf('-->', ltIndex + 4);
      if (endComment === -1) {
        throw new Error('Malformed XML: unclosed comment');
      }
      pos = endComment + 3;
      continue;
    }

    if (input.startsWith('<![CDATA[', ltIndex)) {
      const endCdata = input.indexOf(']]>', ltIndex + 9);
      if (endCdata === -1) {
        throw new Error('Malformed XML: unclosed CDATA section');
      }
      const cdataContent = input.slice(ltIndex + 9, endCdata);
      if (stack.length > 1) {
        stack[stack.length - 1].text += cdataContent;
      }
      pos = endCdata + 3;
      continue;
    }

    if (input.startsWith('<?', ltIndex)) {
      const endPi = input.indexOf('?>', ltIndex + 2);
      if (endPi === -1) {
        throw new Error('Malformed XML: unclosed processing instruction');
      }
      pos = endPi + 2;
      continue;
    }

    if (input.startsWith('<!', ltIndex)) {
      const endDecl = input.indexOf('>', ltIndex + 2);
      if (endDecl === -1) {
        throw new Error('Malformed XML: unclosed declaration');
      }
      pos = endDecl + 1;
      continue;
    }

    const gtIndex = input.indexOf('>', ltIndex + 1);
    if (gtIndex === -1) {
      throw new Error('Malformed XML: unclosed tag');
    }

    const rawTag = input.slice(ltIndex + 1, gtIndex).trim();
    pos = gtIndex + 1;

    if (!rawTag) {
      throw new Error('Malformed XML: empty tag');
    }

    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim();
      const top = stack.pop();
      if (!top || top.tag !== closeName) {
        throw new Error(`Malformed XML: unexpected closing tag </${closeName}>`);
      }
      continue;
    }

    const selfClosing = rawTag.endsWith('/');
    const tagHeader = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const tagMatch = /^([^\s/>]+)/.exec(tagHeader);
    if (!tagMatch) {
      throw new Error(`Malformed XML: invalid tag <${rawTag}>`);
    }

    const node = {
      tag: tagMatch[1],
      children: [],
      text: ''
    };
    stack[stack.length - 1].children.push(node);

    if (!selfClosing) {
      stack.push(node);
    }
  }

  if (stack.length !== 1) {
    throw new Error(`Malformed XML: unclosed tag <${stack[stack.length - 1].tag}>`);
  }

  return rootContainer;
}

function createEmptyMalDocument() {
  return {
    myinfo: {
      user_id: '',
      user_name: '',
      user_export_type: '1',
      user_total_anime: '0',
      user_total_watching: '0',
      user_total_completed: '0',
      user_total_onhold: '0',
      user_total_dropped: '0',
      user_total_plantowatch: '0'
    },
    animes: []
  };
}

function parseWatchedXml(xmlContent) {
  if (!xmlContent || !xmlContent.trim()) {
    return createEmptyMalDocument();
  }

  const tree = parseXmlTree(xmlContent);
  const root = tree.children.find(child => child.tag === 'myanimelist');
  if (!root) {
    throw new Error('Invalid MAL XML: missing <myanimelist> root element');
  }

  const doc = createEmptyMalDocument();
  const myinfoNode = root.children.find(child => child.tag === 'myinfo');
  if (myinfoNode) {
    for (const field of myinfoNode.children) {
      doc.myinfo[field.tag] = field.text;
    }
  }

  for (const child of root.children) {
    if (child.tag !== 'anime') continue;
    const entry = {};
    for (const field of child.children) {
      entry[field.tag] = field.text;
    }
    if (entry.series_animedb_id) {
      doc.animes.push(entry);
    }
  }

  recomputeMyInfoCounts(doc);
  return doc;
}

function recomputeMyInfoCounts(doc) {
  const counts = {
    user_total_watching: 0,
    user_total_completed: 0,
    user_total_onhold: 0,
    user_total_dropped: 0,
    user_total_plantowatch: 0
  };

  for (const anime of doc.animes) {
    const normalized = String(anime.my_status || '').trim().toLowerCase();
    const countKey = STATUS_COUNT_MAP[normalized];
    if (countKey) {
      counts[countKey]++;
    }
  }

  doc.myinfo.user_export_type = doc.myinfo.user_export_type || '1';
  doc.myinfo.user_total_anime = String(doc.animes.length);
  for (const [key, count] of Object.entries(counts)) {
    doc.myinfo[key] = String(count);
  }
}

function serializeWatchedXml(doc) {
  recomputeMyInfoCounts(doc);

  const lines = [
    '<?xml version="1.0" encoding="UTF-8" ?>',
    '<!--',
    ' Created by XML Export feature at MyAnimeList.net',
    ' Version 1.1.0',
    '-->',
    '',
    '<myanimelist>',
    '',
    '\t<myinfo>'
  ];

  const myinfoKeys = [...DEFAULT_MYINFO_FIELDS];
  for (const key of Object.keys(doc.myinfo)) {
    if (!myinfoKeys.includes(key)) {
      myinfoKeys.push(key);
    }
  }

  for (const key of myinfoKeys) {
    const val = doc.myinfo[key] ?? '';
    lines.push(`\t\t<${key}>${escapeXml(val)}</${key}>`);
  }

  lines.push('\t</myinfo>');

  for (const anime of doc.animes) {
    lines.push('');
    lines.push('\t<anime>');

    const keys = [...DEFAULT_ANIME_FIELDS];
    for (const key of Object.keys(anime)) {
      if (!keys.includes(key)) {
        keys.push(key);
      }
    }

    for (const key of keys) {
      if (!(key in anime) && !DEFAULT_ANIME_FIELDS.includes(key)) continue;
      const val = anime[key] ?? '';
      const formatted = CDATA_FIELDS.has(key) ? formatCdata(val) : escapeXml(val);
      lines.push(`\t\t<${key}>${formatted}</${key}>`);
    }

    lines.push('\t</anime>');
  }

  lines.push('');
  lines.push('</myanimelist>');
  lines.push('');

  return lines.join('\n');
}

const MAL_STATUS_CANONICAL = {
  watching: 'Watching',
  completed: 'Completed',
  watched: 'Completed',
  'on-hold': 'On-Hold',
  onhold: 'On-Hold',
  'on hold': 'On-Hold',
  dropped: 'Dropped',
  'plan to watch': 'Plan to Watch',
  plantowatch: 'Plan to Watch',
  'plan-to-watch': 'Plan to Watch'
};

function normalizeMalStatus(status) {
  const key = String(status || '').trim().toLowerCase();
  return MAL_STATUS_CANONICAL[key] || null;
}

function buildAnimeXmlEntry({ mal_id, title, type, episodes }, status = 'Completed') {
  const canonicalStatus = normalizeMalStatus(status) || 'Completed';
  const episodeCount = String(Number(episodes) > 0 ? Number(episodes) : 0);
  const watchedEpisodes = canonicalStatus === 'Completed' ? episodeCount : '0';
  return {
    series_animedb_id: String(mal_id),
    series_title: String(title || `Anime #${mal_id}`),
    series_type: String(type || 'TV'),
    series_episodes: episodeCount,
    my_id: '0',
    my_watched_episodes: watchedEpisodes,
    my_start_date: '0000-00-00',
    my_finish_date: '0000-00-00',
    my_rated: '',
    my_score: '0',
    my_storage: '',
    my_storage_value: '0.00',
    my_status: canonicalStatus,
    my_comments: '',
    my_times_watched: '0',
    my_rewatch_value: '',
    my_priority: 'LOW',
    my_tags: '',
    my_rewatching: '0',
    my_rewatching_ep: '0',
    my_discuss: '1',
    my_sns: 'default',
    update_on_import: '1'
  };
}

function upsertAnimeWithStatus(doc, animeMeta, status = 'Completed') {
  const canonicalStatus = normalizeMalStatus(status) || 'Completed';
  const targetId = String(animeMeta.mal_id);
  const existing = doc.animes.find(a => String(a.series_animedb_id).trim() === targetId);

  if (existing) {
    const isAlreadySame = String(existing.my_status || '').trim().toLowerCase() === canonicalStatus.toLowerCase();
    if (isAlreadySame) {
      return false;
    }
    existing.my_status = canonicalStatus;
    existing.update_on_import = '1';
    if (animeMeta.title && !existing.series_title) {
      existing.series_title = animeMeta.title;
    }
    if (canonicalStatus === 'Completed' && Number(animeMeta.episodes) > 0 && (!existing.my_watched_episodes || existing.my_watched_episodes === '0')) {
      existing.my_watched_episodes = String(animeMeta.episodes);
    }
    recomputeMyInfoCounts(doc);
    return true;
  }

  doc.animes.push(buildAnimeXmlEntry(animeMeta, canonicalStatus));
  recomputeMyInfoCounts(doc);
  return true;
}

function upsertWatchedAnime(doc, animeMeta) {
  return upsertAnimeWithStatus(doc, animeMeta, 'Completed');
}

function removeWatchedAnime(doc, malId) {
  const targetId = String(malId);
  const beforeLen = doc.animes.length;
  doc.animes = doc.animes.filter(a => String(a.series_animedb_id).trim() !== targetId);
  if (doc.animes.length !== beforeLen) {
    recomputeMyInfoCounts(doc);
    return true;
  }
  return false;
}

function deduplicatePositiveIds(list) {
  const seen = new Set();
  const result = [];
  for (const item of Array.isArray(list) ? list : []) {
    const num = Number(item);
    if (Number.isInteger(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      result.push(num);
    }
  }
  return result;
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Synchronizes progress.json arrays with the entries present in watched.xml.
 * watched.xml is the source of truth for watched entries:
 *  - Entries in watched.xml with my_status === "Completed" are ensured in watchedAnime & coveredAnime.
 *  - Other entries in watched.xml (e.g., On-Hold) are ensured in coveredAnime so they are not re-asked.
 *  - Entries in watchedAnime that are no longer in watched.xml are removed from watchedAnime
 *    (and from coveredAnime unless they are skipped).
 * Newly discovered IDs from watched.xml are prepended to coveredAnime so recent in-app order is preserved.
 */
function syncProgressWithWatchedXml(rawProgress, doc) {
  const progress = {
    coveredAnime: deduplicatePositiveIds(rawProgress?.coveredAnime),
    watchedAnime: deduplicatePositiveIds(rawProgress?.watchedAnime),
    skippedAnime: deduplicatePositiveIds(rawProgress?.skippedAnime)
  };

  const xmlAllIds = new Set();
  const xmlCompletedIds = new Set();
  const xmlOtherIds = new Set();
  const statusById = {};

  for (const entry of doc.animes) {
    const id = parseInt(entry.series_animedb_id, 10);
    if (!Number.isInteger(id) || id <= 0) continue;
    xmlAllIds.add(id);
    const normalized = normalizeMalStatus(entry.my_status) || 'Completed';
    statusById[id] = normalized;
    if (normalized === 'Completed') {
      xmlCompletedIds.add(id);
    } else {
      xmlOtherIds.add(id);
    }
  }

  const nextSkipped = progress.skippedAnime.filter(id => !xmlAllIds.has(id));
  const skippedSet = new Set(nextSkipped);

  const nextWatched = progress.watchedAnime.filter(id => xmlCompletedIds.has(id));
  const watchedSet = new Set(nextWatched);
  for (const id of xmlCompletedIds) {
    if (!watchedSet.has(id)) {
      watchedSet.add(id);
      nextWatched.push(id);
    }
  }

  const retainedCovered = progress.coveredAnime.filter(
    id => xmlAllIds.has(id) || skippedSet.has(id)
  );
  const retainedCoveredSet = new Set(retainedCovered);

  const newlyDiscovered = [];
  for (const id of xmlAllIds) {
    if (!retainedCoveredSet.has(id)) {
      retainedCoveredSet.add(id);
      newlyDiscovered.push(id);
    }
  }

  const nextCovered = [...newlyDiscovered, ...retainedCovered];

  const changed =
    !arraysEqual(progress.coveredAnime, nextCovered) ||
    !arraysEqual(progress.watchedAnime, nextWatched) ||
    !arraysEqual(progress.skippedAnime, nextSkipped);

  return {
    changed,
    statusById,
    progress: {
      coveredAnime: nextCovered,
      watchedAnime: nextWatched,
      skippedAnime: nextSkipped
    }
  };
}

async function writeFileAtomic(filePath, content) {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, content, 'utf-8');
  await fs.rename(tempPath, filePath);
}

async function ensureWatchedXmlFile(filePath) {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    return parseWatchedXml(content);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const doc = createEmptyMalDocument();
      await writeFileAtomic(filePath, serializeWatchedXml(doc));
      return doc;
    }
    throw err;
  }
}

async function readWatchedXmlFile(filePath) {
  const content = await fs.readFile(filePath, 'utf-8');
  return parseWatchedXml(content);
}

async function writeWatchedXmlFile(filePath, doc) {
  const xml = serializeWatchedXml(doc);
  await writeFileAtomic(filePath, xml);
}

module.exports = {
  parseWatchedXml,
  serializeWatchedXml,
  createEmptyMalDocument,
  buildAnimeXmlEntry,
  normalizeMalStatus,
  upsertAnimeWithStatus,
  upsertWatchedAnime,
  removeWatchedAnime,
  syncProgressWithWatchedXml,
  ensureWatchedXmlFile,
  readWatchedXmlFile,
  writeWatchedXmlFile,
  writeFileAtomic,
  recomputeMyInfoCounts
};
