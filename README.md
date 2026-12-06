# Anime List Browser 🎌

A visual-first web app to browse through MyAnimeList Top Anime, one at a time, with high-resolution image galleries and smart progress tracking.

---

## ✨ Features

- 🎨 **Visual-First Layout** — High-resolution cover artwork alongside a Google Images-style gallery grid.
- ⚡ **Instant Launch** — Cached catalog (1,900+ ranked anime) loads in milliseconds on port `48291`.
- 🚀 **One-Click Silent Startup** — Double-click `start.bat` to launch the server and open the browser tab with **zero visible terminal windows**.
- 🔌 **Auto-Close on Exit** — When you close the browser tab, the server detects absence of active sessions and automatically shuts down.
- 📍 **Smart Progress Tracking** — Tracks anime by unique MAL ID so you never repeat titles even when rankings shift.
- 📋 **Interactive History Panel** — Inspect past reviews and change statuses between Watched, Skipped, or Uncovered at any time.
- ↶ **Undo Support** — Undo actions with `U` or `Ctrl+Z`.
- ⌨️ **Full Keyboard Navigation** — Browse and review without touching your mouse.

---

## 🚀 Getting Started

### Method 1: One-Click Launch (Recommended)
Simply double-click **`start.bat`** in the project folder.
- Starts the background server silently (no black terminal window stays open).
- Automatically opens `http://localhost:48291` in your default browser.
- Automatically stops the server when you close the tab.

### Method 2: Command Line (Developers)
```bash
# Start server
npm start

# Development mode with auto-reload
npm run dev

# Re-index top anime cache
npm run build:cache
```

---

## 🎮 Keyboard Controls

| Key | Action |
|-----|--------|
| `W` | Mark current anime as **Watched** |
| `S` or `N` | **Skip** to next anime |
| `U` or `Ctrl+Z` | **Undo** last action |
| `H` | Toggle **History Panel** |
| `Esc` | Close History Panel or Fullscreen Image Modal |
| `↑` `↓` `←` `→` | Switch between cover and gallery thumbnails |

---

## 📁 Project Structure

```
anime-list/
├── data/
│   └── anime_cache.json    # Local indexed catalog of top anime
├── public/
│   ├── app.js              # Client application & heartbeat manager
│   ├── index.html          # Clean viewport interface
│   └── styles.css          # Dark-theme stylesheet
├── scripts/
│   ├── build-cache.js      # Script to index/refresh top anime pages
│   └── launch.vbs          # Silent background launcher
├── .gitignore
├── package.json
├── progress.json           # Your reviewed, watched, and skipped MAL IDs
├── README.md
├── server.js               # Express API, auto-close watchdog & Tenrai proxy
├── start.bat               # Windows double-click launcher
└── watched.txt             # Text log of all marked-watched anime
```

---

## 💾 Data Files

- **`watched.txt`**: Append-only log of watched titles with ranks and MAL links.
- **`progress.json`**: JSON record tracking `coveredAnime`, `watchedAnime`, and `skippedAnime` by MAL ID.
- **`data/anime_cache.json`**: Local disk cache of ranked anime data.
