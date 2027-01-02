# Privacy Policy — reCollections

**Last updated:** 2027-01-02

reCollections is a local-first browser extension for Microsoft Edge and Google Chrome.

## Data Collection
reCollections does **not** collect, transmit, sell, or share any personal data, browsing history, analytics, or telemetry with the developer or any third party.

## Where Your Data Is Stored
- All collections, saved links, notes, and cached thumbnails are stored **locally on your device** inside the browser's IndexedDB storage.
- If you choose to connect a folder (such as a OneDrive-synced folder), the extension reads and writes `collections.json` and image files in `thumbnails/` **only inside the folder you explicitly selected** via the browser's File System Access API.
- The extension never connects to any cloud API or external server operated by the developer.

## Network Requests
Network requests are made **only** when you explicitly save a page or image, solely to fetch the thumbnail image you selected directly from its original website.

## Permissions Used
- `sidePanel` — displays the Collections side panel.
- `tabs` / `activeTab` / `scripting` — reads the title, URL, favicon, and candidate thumbnail images of the active tab only when you click to add a page.
- `contextMenus` — adds right-click *Add page / image to Collections* shortcuts.
- `storage` — stores extension metadata locally.
- `host_permissions` (`<all_urls>`) — allows capturing thumbnail images from the websites you choose to save.

## Contact & Source Code
If you have questions about this privacy policy, please open an issue on this project's GitHub repository.
