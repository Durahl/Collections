# Collections (GMCollections)

A lightweight Manifest V3 browser extension for **Microsoft Edge** and **Google Chrome** that brings back the spirit of Edge Collections—categorizable, thumbnailable favourites with local/OneDrive folder backup and sync.

No build step, no `npm install`, no OAuth/cloud keys required.

## Features
- **Side Panel + Full-Page Gallery** (`Gallery ↗` opens a spacious card grid tab for recipe & shopping browsing)
- **Smart Auto-Thumbnails** — extracts `og:image`, `twitter:image`, JSON-LD (`Recipe` / `Product` schema) images, and large visible page images; caches thumbnails offline in IndexedDB when allowed
- **Manual Thumbnail Picker** — replace any card's image via URL, local image upload, or choosing from images captured off the page
- **Right-Click Context Menus** — *Add page to Collections* or *Add image to Collections*
- **Drag-and-Drop Reordering** — rearrange cards within any collection
- **Instant Search** — filters across all collections by title, URL, or note
- **Local / OneDrive Folder Sync** — connect any synced folder once (e.g. `E:\OneDrive\Documents\GMCollections`). Saves `collections.json` + local image files under `thumbnails/`.
- **JSON Export / Import** — simple single-file backup fallback
- **Auto Dark / Light Mode** — follows your system/browser theme

## Installation (Edge or Chrome)
1. Open **`edge://extensions`** (or **`chrome://extensions`**).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select:
   ```
   E:\Antigravity\Collections
   ```
4. Click the **Collections** toolbar icon to open the Side Panel *(pin it for 1-click access)*.

## Setting Up OneDrive Folder Sync
1. Create an empty folder inside OneDrive, e.g.:
   ```
   E:\OneDrive\Documents\GMCollections
   ```
2. In the extension's sync bar, click **Connect folder** and select that folder.
3. Changes auto-save to `collections.json` and `thumbnails/` inside it, and OneDrive syncs them across your devices automatically.
4. On a second PC, load the same extension and connect the same OneDrive folder—it will merge items cleanly by timestamp.

> **Note:** After a full browser restart, Edge/Chrome may show a **Reconnect** button in the sync bar. One click re-grants folder access (a built-in Chromium security rule).
