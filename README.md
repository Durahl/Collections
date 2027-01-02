# reCollections

A lightweight Manifest V3 browser extension for **Microsoft Edge** and **Google Chrome** that brings back the spirit of Edge Collections—categorizable, thumbnailable favourites with local/OneDrive folder backup and sync.

No build step, no `npm install`, no OAuth or cloud API keys required.

![reCollections screenshot](screenshot-v2.png)

## Features
- **Two-Level Tile UI** — Collections as compact preview cards at the root; click into any collection to browse or add website cards
- **Side Panel + Full-Page Gallery** — Click **`⚙`** to open the spacious Gallery & Sync Settings tab for browsing recipe or shopping grids
- **Smart Auto-Thumbnails** — Extracts `og:image`, `twitter:image`, JSON-LD (`Recipe` / `Product` schema) images, and large visible page images; caches thumbnails offline in IndexedDB when allowed
- **Manual Thumbnail Picker** — Replace any card's image via URL, local image upload, or choosing from images captured off the page
- **Right-Click Context Menus** — *Add page to reCollections* or *Add image to reCollections* with a live submenu to pick any collection directly
- **Drag-and-Drop Reordering** — Rearrange cards within any collection
- **Instant Search** — Filters across all collections by title, URL, or note
- **Local / OneDrive Folder Sync** — Connect any synced folder once (e.g. `OneDrive\Documents\Collections`). Saves `collections.json` + local image files under `thumbnails/`, with **merge-before-save** and **deletion tombstones** so multiple PCs stay in sync cleanly
- **JSON Export / Import** — Simple single-file backup fallback
- **Keyboard Shortcut** — Press **`Ctrl+Shift+Y`** to open the side panel (customizable at `edge://extensions/shortcuts` or `chrome://extensions/shortcuts`)
- **Auto Dark / Light Mode** — Matches your browser theme

## Installation (Edge or Chrome)
1. Download the latest **`Collections-v*.zip`** from the [Releases](../../releases) page and extract it to a permanent folder on your computer.
2. Open **`edge://extensions`** (or **`chrome://extensions`**).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the extracted folder (the one containing `manifest.json`).
5. Pin the **Collections** toolbar icon or press **`Ctrl+Shift+Y`** to open the Side Panel.

## Setting Up OneDrive (or Any Folder) Sync
1. Create an empty folder inside your synced cloud drive (e.g. `OneDrive\Documents\Collections`, Google Drive, Dropbox, or any local backup folder).
2. Click **Connect folder** in the bottom sync bar *(or via **`⚙`** Gallery)* and select that folder.
3. Changes auto-save to `collections.json` and `thumbnails/` inside it, and your cloud drive syncs them across devices automatically.
4. On another PC, load the extension and connect the same folder—changes merge cleanly by timestamp, and deletions stay deleted across devices.

> **Note:** After a full browser restart, Edge/Chrome may show a **Reconnect** button in the sync bar. One click re-grants folder access (a built-in Chromium security rule).

## Privacy & License
- **Privacy:** Zero telemetry, zero external servers—see [PRIVACY.md](PRIVACY.md).
- **License:** [MIT](LICENSE)
