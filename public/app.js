// API Configuration - Relative path so it works seamlessly on any port
const API_BASE = '/api';

// State
let animeList = [];
let currentProgress = {
    coveredAnime: [],  // Track by MAL ID
    watchedAnime: [],
    skippedAnime: []
};
let currentImageIndex = 0;
let currentAnime = null;
let currentAnimeIndex = 0;   // Current position in list
let isLoadingMore = false;    // Flag to prevent multiple simultaneous loads
let totalPagesLoaded = 4;     // Track how many pages we've loaded
let isActionPending = false;  // Debounce flag for rapid keypresses/clicks

// In-browser preloaded image cache
const preloadedImageUrls = new Set();

// DOM Elements
const loadingScreen = document.getElementById('loading-screen');
const loadingStatus = document.getElementById('loading-status');
const appContainer = document.getElementById('app');
const errorScreen = document.getElementById('error-screen');
const errorMessage = document.getElementById('error-message');

const mainThumbnailContainer = document.getElementById('main-thumbnail-container');
const gallerySection = document.getElementById('gallery-section');
const completionView = document.getElementById('completion-view');
const mainThumbnail = document.getElementById('main-thumbnail');
const animeTitle = document.getElementById('anime-title');
const animeTitleAlt = document.getElementById('anime-title-alt');
const animeScore = document.getElementById('anime-score');
const animeRank = document.getElementById('anime-rank');
const rankBadge = document.getElementById('rank-badge');
const malLink = document.getElementById('mal-link');
const progressFill = document.getElementById('progress-fill');
const progressText = document.getElementById('progress-text');
const watchedCounter = document.getElementById('watched-counter');
const galleryGrid = document.getElementById('gallery-grid');

const btnWatched = document.getElementById('btn-watched');
const btnWatching = document.getElementById('btn-watching');
const btnOnHold = document.getElementById('btn-onhold');
const btnDropped = document.getElementById('btn-dropped');
const btnPlan = document.getElementById('btn-plan');
const btnSkip = document.getElementById('btn-skip');
const btnUndo = document.getElementById('btn-undo');
const btnHistory = document.getElementById('btn-history');
const btnCloseHistory = document.getElementById('btn-close-history');
const historyPanel = document.getElementById('history-panel');
const historyOverlay = document.getElementById('history-overlay');
const historyContent = document.getElementById('history-content');
const historyFilters = document.getElementById('history-filters');
let currentHistoryFilter = 'all';
const btnRerank = document.getElementById('btn-rerank');
const btnSearch = document.getElementById('btn-search');
const searchModal = document.getElementById('search-modal');
const searchModalOverlay = document.getElementById('search-modal-overlay');
const btnCloseSearch = document.getElementById('btn-close-search');
const searchInput = document.getElementById('search-input');
const btnClearSearch = document.getElementById('btn-clear-search');
const searchResults = document.getElementById('search-results');

let searchDebounceTimer = null;
let lastSearchResults = [];
let watchedMetaById = new Map();
const imageModal = document.getElementById('image-modal');
const imageModalOverlay = document.getElementById('image-modal-overlay');
const imageModalClose = document.getElementById('image-modal-close');
const imageModalImg = document.getElementById('image-modal-img');

// Preload image directly into browser memory/disk cache
function preloadImageIntoBrowser(url) {
    if (!url || preloadedImageUrls.has(url)) return;
    preloadedImageUrls.add(url);
    const img = new Image();
    img.src = url;
}

// Heartbeat & Auto-Shutdown connection management
function setupHeartbeat() {
    const sendHeartbeat = () => {
        fetch(`${API_BASE}/heartbeat`, { method: 'POST' }).catch(() => {});
    };

    // Immediate initial heartbeat
    sendHeartbeat();

    // Send heartbeat every 2.5 seconds
    setInterval(sendHeartbeat, 2500);

    // Tell server tab is closing
    const notifyShutdown = () => {
        if (navigator.sendBeacon) {
            navigator.sendBeacon(`${API_BASE}/shutdown`);
        } else {
            fetch(`${API_BASE}/shutdown`, { method: 'POST', keepalive: true }).catch(() => {});
        }
    };

    window.addEventListener('beforeunload', notifyShutdown);
    window.addEventListener('pagehide', notifyShutdown);
}

// Initialize App
async function init() {
    try {
        setupHeartbeat();

        // Load progress (synced with watched.xml on server)
        await loadProgress();

        // Load anime data ordered by popularity rank
        await loadAnimeData();

        // Display current anime
        displayCurrentAnime();

        // Hide loading, show app
        loadingScreen.classList.add('hidden');
        appContainer.classList.remove('hidden');

        // Setup event listeners
        setupEventListeners();

        // Sync Re-rank button immediately if startup predictor refresh is running
        syncPredictorButtonStatus();
    } catch (error) {
        console.error('Initialization error:', error);
        showError('Failed to load anime data. Please check your connection and try again.');
    }
}

// Load anime data from API
async function loadAnimeData() {
    try {
        loadingStatus.textContent = 'Loading anime list sorted by watched likelihood...';

        const response = await fetch(`${API_BASE}/anime/top`);
        if (!response.ok) throw new Error('Failed to fetch anime data');

        const data = await response.json();
        animeList = (data.data || []).slice();

        if (animeList.length === 0) {
            throw new Error('No anime data received');
        }

        totalPagesLoaded = Math.max(4, Math.ceil(animeList.length / 25));
        console.log(`Loaded ${animeList.length} anime initially (${totalPagesLoaded} pages)`);

        // Load more pages if all initial anime are already covered
        if (findNextUncoveredAnime() === -1) {
            console.log('All initial anime already covered, loading more...');
            loadingStatus.textContent = 'Loading more anime to catch up with your progress...';

            let attempts = 0;
            const MAX_CATCHUP_ATTEMPTS = 50;

            while (findNextUncoveredAnime() === -1 && attempts < MAX_CATCHUP_ATTEMPTS) {
                loadingStatus.textContent = `Loaded ${animeList.length} anime, loading more...`;
                const loaded = await loadMoreAnime();
                if (!loaded) break;
                attempts++;
                await new Promise(resolve => setTimeout(resolve, 350));
            }
        }

        console.log(`Ready with ${animeList.length} anime total`);
    } catch (error) {
        console.error('Error loading anime:', error);
        throw error;
    }
}

// Load more anime progressively
async function loadMoreAnime() {
    if (isLoadingMore) return false;

    isLoadingMore = true;
    const pagesToLoad = 2;
    console.log(`Loading more anime from page ${totalPagesLoaded + 1}...`);

    try {
        const response = await fetch(`${API_BASE}/anime/load-more?startPage=${totalPagesLoaded + 1}&pages=${pagesToLoad}`);
        if (!response.ok) throw new Error('Failed to load more anime');

        const data = await response.json();
        const newAnime = data.data;

        if (newAnime && newAnime.length > 0) {
            const existingIds = new Set(animeList.map(a => a.mal_id));
            const uniqueNew = newAnime.filter(a => !existingIds.has(a.mal_id));
            animeList.push(...uniqueNew);
            animeList.sort((a, b) => (a.popularity ?? Infinity) - (b.popularity ?? Infinity));
            totalPagesLoaded += pagesToLoad;
            console.log(`Loaded ${uniqueNew.length} more anime. Total: ${animeList.length}`);
            return uniqueNew.length > 0;
        }
        return false;
    } catch (error) {
        console.error('Error loading more anime:', error);
        return false;
    } finally {
        isLoadingMore = false;
    }
}

// Check if we need to load more anime (when getting close to the end)
function checkAndLoadMore() {
    const coveredSet = new Set(currentProgress.coveredAnime);
    let remainingUncoveredCount = 0;
    for (let i = currentAnimeIndex; i < animeList.length; i++) {
        if (!coveredSet.has(animeList[i].mal_id)) {
            remainingUncoveredCount++;
        }
    }

    if (remainingUncoveredCount < 25 && !isLoadingMore) {
        console.log(`Only ${remainingUncoveredCount} uncovered anime remaining, loading more...`);
        loadMoreAnime();
    }
}

// Get the actual upcoming uncovered anime entries
function getUpcomingUncoveredAnime(count = 8) {
    const coveredSet = new Set(currentProgress.coveredAnime);
    const upcoming = [];
    for (let i = 0; i < animeList.length; i++) {
        const anime = animeList[i];
        if (!coveredSet.has(anime.mal_id)) {
            if (currentAnime && anime.mal_id === currentAnime.mal_id) continue;
            upcoming.push(anime);
            if (upcoming.length >= count) break;
        }
    }
    return upcoming;
}

// Smart Preloader: Pre-decodes main covers and fetches upcoming galleries
async function preloadUpcomingImages() {
    const upcoming = getUpcomingUncoveredAnime(8);
    if (upcoming.length === 0) return;

    // 1. Immediately pre-decode all upcoming main cover images into browser cache
    upcoming.forEach(anime => {
        if (anime.images?.main) {
            preloadImageIntoBrowser(anime.images.main);
        }
    });

    // 2. Pre-fetch galleries for the closest 4 upcoming anime
    for (const anime of upcoming.slice(0, 4)) {
        if (anime.images.gallery && anime.images.gallery.length > 0) {
            anime.images.gallery.forEach(preloadImageIntoBrowser);
            continue;
        }

        try {
            const res = await fetch(`${API_BASE}/anime/${anime.mal_id}/images`, {
                signal: AbortSignal.timeout(6000)
            });
            if (res.ok) {
                const data = await res.json();
                const additionalImages = data.images || [];
                const allImages = [anime.images.main, ...additionalImages].filter((url, idx, self) =>
                    url && self.indexOf(url) === idx
                );
                anime.images.gallery = allImages;
                allImages.forEach(preloadImageIntoBrowser);
            }
        } catch {
            // Non-critical background prefetch
        }
    }
}

// Load progress from server
async function loadProgress() {
    try {
        const [progressResponse, metadataResponse] = await Promise.all([
            fetch(`${API_BASE}/progress`),
            fetch(`${API_BASE}/watched/metadata`).catch(() => null)
        ]);
        if (!progressResponse.ok) throw new Error('Failed to load progress');

        currentProgress = await progressResponse.json();

        if (!currentProgress.coveredAnime) currentProgress.coveredAnime = [];
        if (!currentProgress.watchedAnime) currentProgress.watchedAnime = [];
        if (!currentProgress.skippedAnime) currentProgress.skippedAnime = [];

        if (metadataResponse && metadataResponse.ok) {
            const metaData = await metadataResponse.json();
            watchedMetaById = new Map(
                (metaData.entries || []).map(entry => [entry.mal_id, entry])
            );
        }

        console.log(`Progress loaded: ${currentProgress.coveredAnime.length} covered, ${currentProgress.watchedAnime.length} watched`);
    } catch (error) {
        console.error('Error loading progress:', error);
        throw error;
    }
}

// Find the first uncovered anime (by MAL ID)
function findNextUncoveredAnime() {
    const coveredSet = new Set(currentProgress.coveredAnime);
    for (let i = 0; i < animeList.length; i++) {
        if (!coveredSet.has(animeList[i].mal_id)) {
            return i;
        }
    }
    return -1;
}

// Render gallery thumbnails into the right-hand grid
function renderGallery(images) {
    galleryGrid.innerHTML = '';

    if (!images || images.length <= 1) {
        galleryGrid.innerHTML = '<div style="grid-column: 1/-1; text-align: center; padding: 40px; color: var(--text-secondary);">Only cover image available</div>';
        return;
    }

    const galleryImages = images.slice(1, 13);

    galleryImages.forEach((imageUrl, index) => {
        const galleryItem = document.createElement('div');
        galleryItem.className = 'gallery-item';

        const img = document.createElement('img');
        img.src = imageUrl;
        img.alt = `${currentAnime ? currentAnime.title : 'Anime'} image ${index + 2}`;
        img.loading = 'eager';

        img.onerror = () => {
            galleryItem.style.display = 'none';
        };

        galleryItem.appendChild(img);
        galleryItem.onclick = () => showImageModal(imageUrl);

        galleryGrid.appendChild(galleryItem);
    });
}

// Setup images - Instantly sets main cover, then loads gallery non-blockingly
function setupImages() {
    const targetAnime = currentAnime;
    const mainImage = targetAnime.images.main;

    // 1. INSTANT: Swap main cover immediately (0ms, no waiting for network)
    mainThumbnail.src = mainImage;
    mainThumbnail.onclick = () => showImageModal(mainImage);

    // 2. If gallery images are already in memory, render immediately (0ms)
    if (targetAnime.images.gallery && targetAnime.images.gallery.length > 0) {
        renderGallery(targetAnime.images.gallery);
        return;
    }

    // 3. Otherwise show sleek loading spinner and fetch in background
    galleryGrid.innerHTML = `
        <div class="gallery-loading">
            <div class="loader-small"></div>
            <span>Loading gallery...</span>
        </div>
    `;

    fetch(`${API_BASE}/anime/${targetAnime.mal_id}/images`, {
        signal: AbortSignal.timeout(8000)
    })
    .then(res => res.ok ? res.json() : { images: [] })
    .then(data => {
        const additionalImages = data.images || [];
        const allImages = [mainImage, ...additionalImages].filter((url, index, self) =>
            url && self.indexOf(url) === index
        );
        targetAnime.images.gallery = allImages;

        allImages.forEach(preloadImageIntoBrowser);

        if (currentAnime && currentAnime.mal_id === targetAnime.mal_id) {
            renderGallery(allImages);
        }
    })
    .catch(error => {
        console.warn(`Gallery fetch fallback for ${targetAnime.title}:`, error.message);
        targetAnime.images.gallery = [mainImage];
        if (currentAnime && currentAnime.mal_id === targetAnime.mal_id) {
            renderGallery([mainImage]);
        }
    });
}

// Shared renderer for an anime entry at a valid list index
function renderAnimeAtIndex(index) {
    if (index < 0 || index >= animeList.length) {
        console.error('Invalid anime index:', index);
        return;
    }

    completionView.classList.add('hidden');
    mainThumbnailContainer.classList.remove('hidden');
    gallerySection.classList.remove('hidden');
    [btnWatched, btnWatching, btnOnHold, btnDropped, btnPlan, btnSkip].forEach(b => { if (b) b.disabled = false; });

    currentAnimeIndex = index;
    currentAnime = animeList[currentAnimeIndex];
    currentImageIndex = 0;

    const englishTitle = currentAnime.title_english;
    const japaneseTitle = currentAnime.title;

    if (englishTitle && englishTitle !== japaneseTitle) {
        animeTitle.textContent = englishTitle;
        animeTitleAlt.textContent = japaneseTitle;
        animeTitleAlt.style.display = 'block';
    } else {
        animeTitle.textContent = japaneseTitle;
        animeTitleAlt.style.display = 'none';
    }

    const popularityRank = currentAnime.popularity ?? currentAnime.rank;
    const likelihoodText = typeof currentAnime.watched_prob === 'number'
        ? ` • ${(currentAnime.watched_prob * 100).toFixed(1)}% likely`
        : '';
    animeScore.textContent = `★ ${currentAnime.score || 'N/A'}`;
    animeRank.textContent = (currentAnime.popularity
        ? `Popularity #${currentAnime.popularity}`
        : `Rank #${currentAnime.rank ?? 'N/A'}`) + likelihoodText;
    rankBadge.textContent = typeof currentAnime.watched_prob === 'number'
        ? `${(currentAnime.watched_prob * 100).toFixed(0)}%`
        : (popularityRank ? `#${popularityRank}` : '#—');
    malLink.href = currentAnime.url;

    const totalAnime = animeList.length;
    const totalCovered = currentProgress.coveredAnime.length;
    const totalWatched = currentProgress.watchedAnime.length;
    const progress = totalAnime > 0 ? Math.min(100, (totalCovered / totalAnime) * 100) : 0;
    progressFill.style.width = `${progress}%`;
    progressText.textContent = `${totalCovered} of ${animeList.length}+ reviewed`;
    watchedCounter.textContent = `✅ ${totalWatched} watched`;

    setupImages();
    btnUndo.disabled = !currentProgress.canUndo;
    checkAndLoadMore();
    preloadUpcomingImages();
}

// Display a specific anime by index
function displaySpecificAnime(index) {
    renderAnimeAtIndex(index);
}

// Display current uncovered anime
function displayCurrentAnime() {
    const nextIndex = findNextUncoveredAnime();
    if (nextIndex === -1) {
        currentAnimeIndex = -1;
        currentAnime = null;
        showCompletion();
        return;
    }
    renderAnimeAtIndex(nextIndex);
}

// Display specific image in gallery
function displayImage(index) {
    const images = currentAnime?.images?.gallery || [currentAnime?.images?.main];
    if (index >= 0 && index < images.length) {
        currentImageIndex = index;
        mainThumbnail.src = images[currentImageIndex];
    }
}

// Show image in full-size modal
function showImageModal(imageUrl) {
    imageModalImg.src = imageUrl;
    imageModal.classList.add('active');
}

// Hide image modal
function hideImageModal() {
    imageModal.classList.remove('active');
    imageModalImg.src = '';
}

// Categorize current anime with any MAL status (Optimistic UI: zero-latency transition)
function setCurrentAnimeStatus(status) {
    if (isActionPending || !currentAnime) return;
    isActionPending = true;
    setTimeout(() => { isActionPending = false; }, 100);

    const targetAnime = currentAnime;
    const malId = targetAnime.mal_id;
    const isCompleted = String(status).toLowerCase() === 'completed' || String(status).toLowerCase() === 'watched';

    // Optimistically update local progress immediately
    currentProgress.skippedAnime = currentProgress.skippedAnime.filter(id => id !== malId);
    currentProgress.watchedAnime = currentProgress.watchedAnime.filter(id => id !== malId);
    if (!currentProgress.coveredAnime.includes(malId)) {
        currentProgress.coveredAnime.push(malId);
    }
    if (isCompleted) {
        currentProgress.watchedAnime.push(malId);
    }
    if (!currentProgress.statusById) currentProgress.statusById = {};
    currentProgress.statusById[malId] = status;
    currentProgress.canUndo = true;

    // Instantly advance to the next anime (0ms)
    displayCurrentAnime();

    // Persist to animelist.xml and progress.json on server
    fetch(`${API_BASE}/anime/${malId}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            status,
            title: targetAnime.title,
            type: targetAnime.type,
            episodes: targetAnime.episodes
        })
    }).then(res => {
        if (!res.ok) throw new Error(`Failed to set status ${status}`);
        return res.json();
    }).then(data => {
        if (data.progress) currentProgress = data.progress;
    }).catch(err => {
        console.error('Error saving status:', err);
        loadProgress().then(displayCurrentAnime).catch(() => {});
    });
}

// Mark anime as Completed (Optimistic UI)
function markAsWatched() {
    setCurrentAnimeStatus('Completed');
}

// Skip anime (Optimistic UI: zero-latency transition)
function skipAnime() {
    if (isActionPending || !currentAnime) return;
    isActionPending = true;
    setTimeout(() => { isActionPending = false; }, 100);

    const targetAnime = currentAnime;
    const malId = targetAnime.mal_id;

    // Optimistically update local progress immediately
    currentProgress.watchedAnime = currentProgress.watchedAnime.filter(id => id !== malId);
    if (!currentProgress.coveredAnime.includes(malId)) {
        currentProgress.coveredAnime.push(malId);
    }
    if (!currentProgress.skippedAnime.includes(malId)) {
        currentProgress.skippedAnime.push(malId);
    }
    currentProgress.canUndo = true;

    // Instantly advance to the next anime (0ms)
    displayCurrentAnime();

    // Persist to server in background
    fetch(`${API_BASE}/skip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mal_id: malId })
    }).then(res => {
        if (!res.ok) throw new Error('Failed to skip anime');
        return res.json();
    }).then(data => {
        if (data.progress) currentProgress = data.progress;
    }).catch(err => {
        console.error('Error saving skip status:', err);
        loadProgress().then(displayCurrentAnime).catch(() => {});
    });
}

// Undo last action
async function undoLastAction() {
    try {
        btnWatched.disabled = true;
        btnSkip.disabled = true;
        btnUndo.disabled = true;

        const response = await fetch(`${API_BASE}/undo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        });

        if (!response.ok) throw new Error('Failed to undo');

        const data = await response.json();
        const undoneId = data.undone;
        currentProgress = data.progress;

        if (undoneId) {
            const animeIndex = animeList.findIndex(anime => anime.mal_id === undoneId);
            if (animeIndex !== -1) {
                displaySpecificAnime(animeIndex);
            } else {
                displayCurrentAnime();
            }
        } else {
            displayCurrentAnime();
        }
    } catch (error) {
        console.error('Error undoing:', error);
        alert('Failed to undo. Please try again.');
    } finally {
        if (currentAnime) {
            btnWatched.disabled = false;
            btnSkip.disabled = false;
        }
        btnUndo.disabled = !currentProgress.canUndo;
    }
}

// Show completion message without destroying main viewport DOM nodes
function showCompletion() {
    mainThumbnailContainer.classList.add('hidden');
    gallerySection.classList.add('hidden');
    completionView.classList.remove('hidden');
    completionView.innerHTML = `
        <h2 style="font-size: 72px; margin-bottom: 30px;">🎉</h2>
        <h2 style="font-size: 36px; margin-bottom: 30px;">Congratulations!</h2>
        <p style="font-size: 20px; color: var(--text-secondary); margin-bottom: 40px;">
            You've reviewed all ${animeList.length} loaded anime!
        </p>
        <div style="font-size: 18px; color: var(--text-secondary); margin-bottom: 40px; display: flex; gap: 40px;">
            <div>
                <div style="font-size: 48px; color: var(--success-color); margin-bottom: 10px;">✅</div>
                <div><strong>${currentProgress.watchedAnime.length}</strong> Watched</div>
            </div>
            <div>
                <div style="font-size: 48px; color: var(--text-secondary); margin-bottom: 10px;">⏭️</div>
                <div><strong>${currentProgress.skippedAnime.length}</strong> Skipped</div>
            </div>
        </div>
    `;
    btnWatched.disabled = true;
    btnSkip.disabled = true;
    btnUndo.disabled = currentProgress.coveredAnime.length === 0;
}

// Show error screen
function showError(message) {
    loadingScreen.classList.add('hidden');
    errorMessage.textContent = message;
    errorScreen.classList.remove('hidden');
}

// Show history panel
function showHistory() {
    historyPanel.classList.add('active');
    historyOverlay.classList.add('active');
    populateHistory();
}

// Hide history panel
function hideHistory() {
    historyPanel.classList.remove('active');
    historyOverlay.classList.remove('active');
}

// Populate history with all covered anime
function populateHistory() {
    if (currentProgress.coveredAnime.length === 0) {
        historyContent.innerHTML = '<p class="history-empty">No anime reviewed yet</p>';
        return;
    }

    const animeById = new Map(animeList.map(a => [a.mal_id, a]));
    const watchedSet = new Set(currentProgress.watchedAnime);
    const skippedSet = new Set(currentProgress.skippedAnime);
    const statusById = currentProgress.statusById || {};

    // Count items per status for filter tabs
    const counts = { all: 0, Watching: 0, Completed: 0, 'On-Hold': 0, Dropped: 0, 'Plan to Watch': 0, skipped: 0 };
    const coveredIds = [...currentProgress.coveredAnime].reverse();
    coveredIds.forEach(malId => {
        if (!animeById.get(malId) && !watchedMetaById.get(malId)) return;
        counts.all++;
        if (skippedSet.has(malId)) {
            counts.skipped++;
        } else {
            const st = statusById[malId] || (watchedSet.has(malId) ? 'Completed' : null);
            if (st && st in counts) counts[st]++;
        }
    });

    if (historyFilters) {
        historyFilters.querySelectorAll('.history-filter-btn').forEach(btn => {
            const f = btn.dataset.filter;
            const label = f === 'all' ? 'All' : (f === 'skipped' ? 'Skipped' : f);
            btn.textContent = `${label} (${counts[f] || 0})`;
            btn.classList.toggle('active', f === currentHistoryFilter);
        });
    }

    historyContent.innerHTML = '';
    const fragment = document.createDocumentFragment();
    let renderedCount = 0;

    coveredIds.forEach(malId => {
        const anime = animeById.get(malId) || watchedMetaById.get(malId);
        if (!anime) return;

        const isWatched = watchedSet.has(malId);
        const isSkipped = skippedSet.has(malId);
        const malStatus = statusById[malId] || (isWatched ? 'Completed' : null);
        const effectiveStatus = isSkipped ? 'skipped' : malStatus;

        if (currentHistoryFilter !== 'all' && effectiveStatus !== currentHistoryFilter) return;
        renderedCount++;
        const displayRank = anime.popularity ?? anime.rank;

        const item = document.createElement('div');
        item.className = 'history-item';

        const header = document.createElement('div');
        header.className = 'history-item-header';

        const imgUrl = anime.images?.main || anime.image_url || '';
        if (imgUrl) {
            const thumb = document.createElement('img');
            thumb.className = 'history-item-thumb';
            thumb.src = imgUrl;
            thumb.alt = anime.title_english || anime.title || 'Anime cover';
            thumb.loading = 'lazy';
            header.appendChild(thumb);
        }

        const rankDiv = document.createElement('div');
        rankDiv.className = 'history-item-rank';
        rankDiv.textContent = displayRank ? `#${displayRank}` : `ID ${malId}`;

        const titleDiv = document.createElement('div');
        titleDiv.className = 'history-item-title';
        titleDiv.textContent = anime.title_english || anime.title;

        header.appendChild(rankDiv);
        header.appendChild(titleDiv);

        const actions = document.createElement('div');
        actions.className = 'history-item-actions';

        const buttons = [
            { status: 'Watching', className: `watching ${malStatus === 'Watching' ? 'active' : ''}`, label: '▶️ Watching' },
            { status: 'Completed', className: `watched ${malStatus === 'Completed' ? 'active' : ''}`, label: '✅ Completed' },
            { status: 'On-Hold', className: `onhold ${malStatus === 'On-Hold' ? 'active' : ''}`, label: '⏸️ On-Hold' },
            { status: 'Dropped', className: `dropped ${malStatus === 'Dropped' ? 'active' : ''}`, label: '🗑️ Dropped' },
            { status: 'Plan to Watch', className: `plan ${malStatus === 'Plan to Watch' ? 'active' : ''}`, label: '📌 Plan' },
            { status: 'skipped', className: `skipped ${isSkipped ? 'active' : ''}`, label: '⏭️ Skip' },
            { status: 'uncovered', className: `uncovered ${!malStatus && !isSkipped ? 'active' : ''}`, label: '↶ Reset' }
        ];

        buttons.forEach(def => {
            const btn = document.createElement('button');
            btn.className = `history-item-btn ${def.className}`;
            btn.textContent = def.label;
            btn.addEventListener('click', () => updateAnimeStatus(malId, def.status));
            actions.appendChild(btn);
        });

        item.appendChild(header);
        item.appendChild(actions);
        fragment.appendChild(item);
    });

    if (renderedCount === 0) {
        historyContent.innerHTML = '<p class="history-empty">No anime with this status</p>';
        return;
    }

    historyContent.appendChild(fragment);
}

// Update status of any anime
async function updateAnimeStatus(malId, newStatus, animeMeta = null) {
    try {
        const anime = animeMeta || animeList.find(a => a.mal_id === malId) || watchedMetaById.get(malId) || lastSearchResults.find(a => a.mal_id === malId);
        const response = await fetch(`${API_BASE}/anime/${malId}/status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                status: newStatus,
                title: anime?.title,
                type: anime?.type,
                episodes: anime?.episodes
            })
        });

        if (!response.ok) throw new Error('Failed to update status');

        const data = await response.json();
        currentProgress = data.progress;
        if (newStatus === 'watched' && anime) {
            watchedMetaById.set(malId, {
                mal_id: malId,
                title: anime.title,
                type: anime.type || 'TV',
                episodes: anime.episodes || 0
            });
        } else if (newStatus === 'uncovered') {
            watchedMetaById.delete(malId);
        }
        populateHistory();
        displayCurrentAnime();
        if (searchModal.classList.contains('active')) {
            lastSearchResults = lastSearchResults.map(item =>
                item.mal_id === malId ? { ...item, status: newStatus } : item
            );
            renderSearchResults(lastSearchResults);
        }
    } catch (error) {
        console.error('Error updating status:', error);
        alert('Failed to update status. Please try again.');
    }
}

function openSearchModal() {
    searchModal.classList.add('active');
    searchModal.setAttribute('aria-hidden', 'false');
    setTimeout(() => searchInput.focus(), 0);
}

function closeSearchModal() {
    searchModal.classList.remove('active');
    searchModal.setAttribute('aria-hidden', 'true');
}

async function performSearch(query) {
    const trimmed = query.trim();
    btnClearSearch.classList.toggle('hidden', trimmed.length === 0);

    if (!trimmed) {
        lastSearchResults = [];
        searchResults.innerHTML = '<p class="search-placeholder">Type to search across all loaded anime and your watched list.</p>';
        return;
    }

    searchResults.innerHTML = '<p class="search-placeholder">Searching...</p>';
    try {
        const response = await fetch(`${API_BASE}/anime/search?q=${encodeURIComponent(trimmed)}`);
        if (!response.ok) throw new Error('Search failed');
        const data = await response.json();
        lastSearchResults = Array.isArray(data.results) ? data.results : [];
        renderSearchResults(lastSearchResults);
    } catch (error) {
        console.error('Error searching anime:', error);
        searchResults.innerHTML = '<p class="search-placeholder">Failed to search anime. Please try again.</p>';
    }
}

function renderSearchResults(results) {
    if (!results.length) {
        searchResults.innerHTML = '<p class="search-placeholder">No matching anime found.</p>';
        return;
    }

    searchResults.innerHTML = '';
    for (const anime of results) {
        const item = document.createElement('div');
        item.className = 'search-result-item';

        const thumb = document.createElement('img');
        thumb.className = 'search-result-thumb';
        thumb.src = anime.image_url || 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="48" height="68"></svg>';
        thumb.alt = anime.title || 'Anime cover';

        const info = document.createElement('div');
        info.className = 'search-result-info';

        const titleEl = document.createElement('div');
        titleEl.className = 'search-result-title';
        titleEl.textContent = anime.title || `MAL #${anime.mal_id}`;
        titleEl.title = anime.title || '';

        info.appendChild(titleEl);
        if (anime.title_english && anime.title_english !== anime.title) {
            const subEl = document.createElement('div');
            subEl.className = 'search-result-subtitle';
            subEl.textContent = anime.title_english;
            subEl.title = anime.title_english;
            info.appendChild(subEl);
        }

        const metaEl = document.createElement('div');
        metaEl.className = 'search-result-meta';
        const statusBadge = document.createElement('span');
        statusBadge.className = `search-status-badge ${anime.status}`;
        statusBadge.textContent = anime.status;

        const details = document.createElement('span');
        const parts = [`ID: ${anime.mal_id}`];
        if (anime.popularity) parts.push(`Pop #${anime.popularity}`);
        if (anime.score) parts.push(`★ ${Number(anime.score).toFixed(2)}`);
        details.textContent = parts.join(' • ');

        metaEl.appendChild(statusBadge);
        metaEl.appendChild(details);
        info.appendChild(metaEl);

        const actions = document.createElement('div');
        actions.className = 'search-result-actions';

        const statuses = [
            { key: 'Watching', label: '▶️ Watching' },
            { key: 'Completed', label: '✅ Completed' },
            { key: 'On-Hold', label: '⏸️ On-Hold' },
            { key: 'Dropped', label: '🗑️ Dropped' },
            { key: 'Plan to Watch', label: '📌 Plan' },
            { key: 'skipped', label: '⏭️ Skip' },
            { key: 'uncovered', label: '↺ Reset' }
        ];

        for (const s of statuses) {
            const btn = document.createElement('button');
            btn.className = `btn-search-action${anime.status === s.key ? ' active' : ''}`;
            btn.textContent = s.label;
            btn.disabled = anime.status === s.key;
            btn.addEventListener('click', () => updateAnimeStatus(anime.mal_id, s.key, anime));
            actions.appendChild(btn);
        }

        item.appendChild(thumb);
        item.appendChild(info);
        item.appendChild(actions);
        searchResults.appendChild(item);
    }
}

// Setup event listeners
async function pollPredictorUntilDone() {
    if (!btnRerank) return;
    btnRerank.disabled = true;
    btnRerank.textContent = '⏳ Ranking...';

    const onErr = (err) => {
        console.error('Re-rank error:', err);
        btnRerank.textContent = '⚠️ Failed';
        setTimeout(() => {
            btnRerank.textContent = '🔄 Re-rank';
            btnRerank.disabled = false;
        }, 2500);
    };

    const poll = async () => {
        const res = await fetch(`${API_BASE}/predictor/status`);
        if (!res.ok) throw new Error('Failed to check predictor status');
        const st = await res.json();

        if (st.status === 'running') {
            setTimeout(() => { poll().catch(onErr); }, 1000);
            return;
        }
        if (st.status === 'done') {
            await loadAnimeData();
            displayCurrentAnime();
            btnRerank.textContent = '✅ Ranked!';
            setTimeout(() => {
                btnRerank.textContent = '🔄 Re-rank';
                btnRerank.disabled = false;
            }, 2500);
            return;
        }
        throw new Error(st.lastError || 'Predictor failed');
    };

    await poll().catch(onErr);
}

async function syncPredictorButtonStatus() {
    if (!btnRerank) return;
    try {
        const res = await fetch(`${API_BASE}/predictor/status`);
        if (!res.ok) return;
        const st = await res.json();
        if (st.status === 'running') {
            await pollPredictorUntilDone();
        }
    } catch {
        // Non-fatal
    }
}

async function rerunPredictor() {
    if (!btnRerank || btnRerank.disabled) return;
    btnRerank.disabled = true;
    btnRerank.textContent = '⏳ Ranking...';

    try {
        const startRes = await fetch(`${API_BASE}/predictor/refresh`, { method: 'POST' });
        if (!startRes.ok) throw new Error('Failed to start predictor');
        await pollPredictorUntilDone();
    } catch (err) {
        console.error('Re-rank error:', err);
        btnRerank.textContent = '⚠️ Failed';
        setTimeout(() => {
            btnRerank.textContent = '🔄 Re-rank';
            btnRerank.disabled = false;
        }, 2500);
    }
}

function setupEventListeners() {
    if (btnRerank) btnRerank.addEventListener('click', rerunPredictor);
    btnWatched.addEventListener('click', () => setCurrentAnimeStatus('Completed'));
    if (btnWatching) btnWatching.addEventListener('click', () => setCurrentAnimeStatus('Watching'));
    if (btnOnHold) btnOnHold.addEventListener('click', () => setCurrentAnimeStatus('On-Hold'));
    if (btnDropped) btnDropped.addEventListener('click', () => setCurrentAnimeStatus('Dropped'));
    if (btnPlan) btnPlan.addEventListener('click', () => setCurrentAnimeStatus('Plan to Watch'));
    btnSkip.addEventListener('click', skipAnime);
    btnUndo.addEventListener('click', undoLastAction);
    btnHistory.addEventListener('click', showHistory);
    btnCloseHistory.addEventListener('click', hideHistory);
    historyOverlay.addEventListener('click', hideHistory);
    if (historyFilters) {
        historyFilters.addEventListener('click', (e) => {
            const btn = e.target.closest('.history-filter-btn');
            if (!btn) return;
            currentHistoryFilter = btn.dataset.filter;
            populateHistory();
        });
    }
    btnSearch.addEventListener('click', openSearchModal);
    btnCloseSearch.addEventListener('click', closeSearchModal);
    searchModalOverlay.addEventListener('click', closeSearchModal);
    btnClearSearch.addEventListener('click', () => {
        searchInput.value = '';
        performSearch('');
        searchInput.focus();
    });
    searchInput.addEventListener('input', (e) => {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => {
            performSearch(e.target.value);
        }, 200);
    });
    imageModalClose.addEventListener('click', hideImageModal);
    imageModalOverlay.addEventListener('click', hideImageModal);

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
        const isHistoryOpen = historyPanel.classList.contains('active');
        const isSearchOpen = searchModal.classList.contains('active');
        const isTyping = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || document.activeElement?.isContentEditable;

        if ((e.key === 'k' && (e.ctrlKey || e.metaKey)) || (e.key === '/' && !isTyping)) {
            e.preventDefault();
            openSearchModal();
            return;
        }

        if (e.key === 'Escape') {
            if (isSearchOpen) {
                closeSearchModal();
                return;
            }
            if (imageModal.classList.contains('active')) {
                hideImageModal();
                return;
            }
            if (isHistoryOpen) {
                hideHistory();
                return;
            }
        }

        if (isHistoryOpen || isSearchOpen || isTyping) return;

        const hasModifier = e.ctrlKey || e.metaKey || e.altKey;

        if ((e.key === 'z' || e.key === 'Z') && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            if (!btnUndo.disabled) undoLastAction();
            return;
        }

        if (hasModifier) return;

        if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
            e.preventDefault();
            const newIndex = currentImageIndex > 0 ? currentImageIndex - 1 : 0;
            displayImage(newIndex);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
            e.preventDefault();
            const images = currentAnime?.images?.gallery || [currentAnime?.images?.main];
            const newIndex = currentImageIndex < images.length - 1 ? currentImageIndex + 1 : images.length - 1;
            displayImage(newIndex);
        } else if (e.key === '1' || e.key === 'w' || e.key === 'W') {
            e.preventDefault();
            setCurrentAnimeStatus('Watching');
        } else if (e.key === '2' || e.key === 'c' || e.key === 'C') {
            e.preventDefault();
            setCurrentAnimeStatus('Completed');
        } else if (e.key === '3' || e.key === 'o' || e.key === 'O') {
            e.preventDefault();
            setCurrentAnimeStatus('On-Hold');
        } else if (e.key === '4' || e.key === 'd' || e.key === 'D') {
            e.preventDefault();
            setCurrentAnimeStatus('Dropped');
        } else if (e.key === '5' || e.key === 'p' || e.key === 'P') {
            e.preventDefault();
            setCurrentAnimeStatus('Plan to Watch');
        } else if (e.key === 's' || e.key === 'S' || e.key === 'n' || e.key === 'N') {
            e.preventDefault();
            skipAnime();
        } else if ((e.key === 'z' || e.key === 'Z') && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            if (!btnUndo.disabled) undoLastAction();
        } else if (e.key === 'u' || e.key === 'U') {
            e.preventDefault();
            if (!btnUndo.disabled) undoLastAction();
        } else if (e.key === 'h' || e.key === 'H') {
            e.preventDefault();
            showHistory();
        }
    });
}

// Start app
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
