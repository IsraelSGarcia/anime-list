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
let totalPagesLoaded = 2;     // Track how many pages we've loaded
let isActionPending = false;  // Debounce flag for rapid keypresses/clicks

// In-browser preloaded image cache
const preloadedImageUrls = new Set();

// DOM Elements
const loadingScreen = document.getElementById('loading-screen');
const loadingStatus = document.getElementById('loading-status');
const appContainer = document.getElementById('app');
const errorScreen = document.getElementById('error-screen');
const errorMessage = document.getElementById('error-message');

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
const btnSkip = document.getElementById('btn-skip');
const btnUndo = document.getElementById('btn-undo');
const btnHistory = document.getElementById('btn-history');
const btnCloseHistory = document.getElementById('btn-close-history');
const historyPanel = document.getElementById('history-panel');
const historyOverlay = document.getElementById('history-overlay');
const historyContent = document.getElementById('history-content');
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

        // Load progress
        await loadProgress();
        
        // Load anime data
        await loadAnimeData();
        
        // Display current anime
        displayCurrentAnime();
        
        // Hide loading, show app
        loadingScreen.classList.add('hidden');
        appContainer.classList.remove('hidden');
        
        // Setup event listeners
        setupEventListeners();
    } catch (error) {
        console.error('Initialization error:', error);
        showError('Failed to load anime data. Please check your connection and try again.');
    }
}

// Load anime data from API
async function loadAnimeData() {
    try {
        loadingStatus.textContent = 'Loading anime list...';
        
        const response = await fetch(`${API_BASE}/anime/top`);
        if (!response.ok) throw new Error('Failed to fetch anime data');
        
        const data = await response.json();
        animeList = data.data;
        
        if (!animeList || animeList.length === 0) {
            throw new Error('No anime data received');
        }
        
        totalPagesLoaded = Math.max(2, Math.ceil(animeList.length / 25));
        console.log(`Loaded ${animeList.length} anime initially (${totalPagesLoaded} pages)`);
        
        // Load more pages if all initial anime are already covered
        const uncoveredIndex = findNextUncoveredAnime();
        if (uncoveredIndex === -1) {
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
            animeList.push(...newAnime);
            totalPagesLoaded += pagesToLoad;
            console.log(`Loaded ${newAnime.length} more anime. Total: ${animeList.length}`);
            return true;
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
    let remainingUncoveredCount = 0;
    for (let i = currentAnimeIndex; i < animeList.length; i++) {
        if (!currentProgress.coveredAnime.includes(animeList[i].mal_id)) {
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
    const upcoming = [];
    for (let i = 0; i < animeList.length; i++) {
        const anime = animeList[i];
        if (!currentProgress.coveredAnime.includes(anime.mal_id)) {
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
                // Pre-decode all gallery images into browser cache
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
        const response = await fetch(`${API_BASE}/progress`);
        if (!response.ok) throw new Error('Failed to load progress');
        
        currentProgress = await response.json();
        
        if (!currentProgress.coveredAnime) currentProgress.coveredAnime = [];
        if (!currentProgress.watchedAnime) currentProgress.watchedAnime = [];
        if (!currentProgress.skippedAnime) currentProgress.skippedAnime = [];
        
        console.log(`Progress loaded: ${currentProgress.coveredAnime.length} covered, ${currentProgress.watchedAnime.length} watched`);
    } catch (error) {
        console.error('Error loading progress:', error);
        throw error;
    }
}

// Find the first uncovered anime (by MAL ID)
function findNextUncoveredAnime() {
    for (let i = 0; i < animeList.length; i++) {
        const anime = animeList[i];
        if (!currentProgress.coveredAnime.includes(anime.mal_id)) {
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
        
        // Pre-decode all into browser cache
        allImages.forEach(preloadImageIntoBrowser);
        
        // Render only if user hasn't already advanced to another anime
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

// Display a specific anime by index
function displaySpecificAnime(index) {
    if (index < 0 || index >= animeList.length) {
        console.error('Invalid anime index:', index);
        return;
    }
    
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
    
    animeScore.textContent = `★ ${currentAnime.score || 'N/A'}`;
    animeRank.textContent = `Rank #${currentAnime.rank}`;
    rankBadge.textContent = `#${currentAnime.rank}`;
    malLink.href = currentAnime.url;
    
    const totalAnime = animeList.length;
    const totalCovered = currentProgress.coveredAnime.length;
    const totalWatched = currentProgress.watchedAnime.length;
    const progress = totalAnime > 0 ? (totalCovered / totalAnime) * 100 : 0;
    progressFill.style.width = `${progress}%`;
    progressText.textContent = `${totalCovered} of ${animeList.length}+ reviewed`;
    watchedCounter.textContent = `✅ ${totalWatched} watched`;
    
    setupImages();
    btnUndo.disabled = currentProgress.coveredAnime.length === 0;
    checkAndLoadMore();
    preloadUpcomingImages();
}

// Display current anime
function displayCurrentAnime() {
    currentAnimeIndex = findNextUncoveredAnime();
    
    if (currentAnimeIndex === -1) {
        showCompletion();
        return;
    }
    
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
    
    animeScore.textContent = `★ ${currentAnime.score || 'N/A'}`;
    animeRank.textContent = `Rank #${currentAnime.rank}`;
    rankBadge.textContent = `#${currentAnime.rank}`;
    malLink.href = currentAnime.url;
    
    const totalAnime = animeList.length;
    const totalCovered = currentProgress.coveredAnime.length;
    const totalWatched = currentProgress.watchedAnime.length;
    const progress = totalAnime > 0 ? (totalCovered / totalAnime) * 100 : 0;
    progressFill.style.width = `${progress}%`;
    progressText.textContent = `${totalCovered} of ${animeList.length}+ reviewed`;
    watchedCounter.textContent = `✅ ${totalWatched} watched`;
    
    setupImages();
    btnUndo.disabled = currentProgress.coveredAnime.length === 0;
    checkAndLoadMore();
    preloadUpcomingImages();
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

// Mark anime as watched (Optimistic UI: zero-latency transition)
function markAsWatched() {
    if (isActionPending || !currentAnime) return;
    isActionPending = true;
    setTimeout(() => { isActionPending = false; }, 100);

    const targetAnime = currentAnime;
    const malId = targetAnime.mal_id;

    // Optimistically update local progress immediately
    if (!currentProgress.coveredAnime.includes(malId)) {
        currentProgress.coveredAnime.push(malId);
    }
    if (!currentProgress.watchedAnime.includes(malId)) {
        currentProgress.watchedAnime.push(malId);
    }

    // Instantly advance to the next anime (0ms)
    displayCurrentAnime();

    // Persist to server in background
    fetch(`${API_BASE}/watched`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            title: targetAnime.title,
            rank: targetAnime.rank,
            url: targetAnime.url,
            mal_id: malId
        })
    }).then(res => {
        if (!res.ok) throw new Error('Failed to mark as watched');
        return res.json();
    }).then(data => {
        if (data.progress) currentProgress = data.progress;
    }).catch(err => {
        console.error('Error saving watched status:', err);
    });
}

// Skip anime (Optimistic UI: zero-latency transition)
function skipAnime() {
    if (isActionPending || !currentAnime) return;
    isActionPending = true;
    setTimeout(() => { isActionPending = false; }, 100);

    const targetAnime = currentAnime;
    const malId = targetAnime.mal_id;

    // Optimistically update local progress immediately
    if (!currentProgress.coveredAnime.includes(malId)) {
        currentProgress.coveredAnime.push(malId);
    }
    if (!currentProgress.skippedAnime.includes(malId)) {
        currentProgress.skippedAnime.push(malId);
    }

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
        btnWatched.disabled = false;
        btnSkip.disabled = false;
        btnUndo.disabled = currentProgress.coveredAnime.length === 0;
    }
}

// Show completion message
function showCompletion() {
    const mainViewport = document.querySelector('.main-viewport');
    mainViewport.innerHTML = `
        <div style="display: flex; flex-direction: column; justify-content: center; align-items: center; width: 100%; padding: 60px; text-align: center; background: var(--bg-medium);">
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
        </div>
    `;
    btnWatched.disabled = true;
    btnSkip.disabled = true;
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
    
    historyContent.innerHTML = '';
    const coveredIds = [...currentProgress.coveredAnime].reverse();
    
    coveredIds.forEach(malId => {
        const anime = animeList.find(a => a.mal_id === malId);
        if (!anime) return;
        
        const isWatched = currentProgress.watchedAnime.includes(malId);
        const isSkipped = currentProgress.skippedAnime.includes(malId);
        
        const item = document.createElement('div');
        item.className = 'history-item';
        item.innerHTML = `
            <div class="history-item-header">
                <div class="history-item-rank">#${anime.rank}</div>
                <div class="history-item-title">${anime.title_english || anime.title}</div>
            </div>
            <div class="history-item-actions">
                <button class="history-item-btn watched ${isWatched ? 'active' : ''}" data-mal-id="${malId}" data-status="watched">
                    ✅ Watched
                </button>
                <button class="history-item-btn skipped ${isSkipped ? 'active' : ''}" data-mal-id="${malId}" data-status="skipped">
                    ⏭️ Skipped
                </button>
                <button class="history-item-btn uncovered ${!isWatched && !isSkipped ? 'active' : ''}" data-mal-id="${malId}" data-status="uncovered">
                    ↶ Reset
                </button>
            </div>
        `;
        
        item.querySelectorAll('.history-item-btn').forEach(btn => {
            btn.addEventListener('click', () => updateAnimeStatus(
                parseInt(btn.dataset.malId, 10),
                btn.dataset.status
            ));
        });
        
        historyContent.appendChild(item);
    });
}

// Update status of any anime
async function updateAnimeStatus(malId, newStatus) {
    try {
        const response = await fetch(`${API_BASE}/anime/${malId}/status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: newStatus })
        });
        
        if (!response.ok) throw new Error('Failed to update status');
        
        const data = await response.json();
        currentProgress = data.progress;
        populateHistory();
        displayCurrentAnime();
    } catch (error) {
        console.error('Error updating status:', error);
        alert('Failed to update status. Please try again.');
    }
}

// Setup event listeners
function setupEventListeners() {
    btnWatched.addEventListener('click', markAsWatched);
    btnSkip.addEventListener('click', skipAnime);
    btnUndo.addEventListener('click', undoLastAction);
    btnHistory.addEventListener('click', showHistory);
    btnCloseHistory.addEventListener('click', hideHistory);
    historyOverlay.addEventListener('click', hideHistory);
    imageModalClose.addEventListener('click', hideImageModal);
    imageModalOverlay.addEventListener('click', hideImageModal);
    
    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
        const isHistoryOpen = historyPanel.classList.contains('active');
        
        if (e.key === 'Escape') {
            if (imageModal.classList.contains('active')) {
                hideImageModal();
                return;
            }
            if (isHistoryOpen) {
                hideHistory();
                return;
            }
        }
        
        if (isHistoryOpen) return;
        
        if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
            e.preventDefault();
            const newIndex = currentImageIndex > 0 ? currentImageIndex - 1 : 0;
            displayImage(newIndex);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
            e.preventDefault();
            const images = currentAnime?.images?.gallery || [currentAnime?.images?.main];
            const newIndex = currentImageIndex < images.length - 1 ? currentImageIndex + 1 : images.length - 1;
            displayImage(newIndex);
        } else if (e.key === 'w' || e.key === 'W') {
            e.preventDefault();
            markAsWatched();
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
