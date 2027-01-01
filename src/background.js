import { captureTab } from "./capture.js";
import { ensureDefaultCollection, getCollections, saveItem, saveThumbnailBlob, uid } from "./db.js";

const MENU_ADD_PAGE = "gmcollections-add-page";
const MENU_ADD_IMAGE = "gmcollections-add-image";

chrome.runtime.onInstalled.addListener(async () => {
  try {
    await ensureDefaultCollection();
  } catch (err) {
    console.error("GMCollections init error:", err);
  }

  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (err) {
    // Older Chromium versions may ignore setPanelBehavior.
  }

  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ADD_PAGE,
      title: "Add page to Collections",
      contexts: ["page", "link"]
    });
    chrome.contextMenus.create({
      id: MENU_ADD_IMAGE,
      title: "Add image to Collections",
      contexts: ["image"]
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab || !tab.id) return;

  try {
    const collections = await getCollections();
    const targetCollection = collections[0] || (await ensureDefaultCollection());

    const captured = await captureTab(tab);
    const url = info.linkUrl || captured.url || tab.url || "";
    const imageUrl = info.menuItemId === MENU_ADD_IMAGE ? info.srcUrl || captured.thumbnailUrl : captured.thumbnailUrl;

    const item = {
      id: uid("item"),
      collectionId: targetCollection.id,
      title: captured.title || tab.title || url,
      url,
      note: "",
      favicon: captured.favicon || tab.favIconUrl || "",
      thumbnailUrl: imageUrl || "",
      candidateImages: captured.candidateImages || [],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    if (info.menuItemId !== MENU_ADD_IMAGE && captured.thumbnailDataUrl) {
      try {
        const res = await fetch(captured.thumbnailDataUrl);
        const blob = await res.blob();
        if (blob && blob.type.startsWith("image/")) {
          await saveThumbnailBlob(item.id, blob);
          item.hasLocalThumbnail = true;
        }
      } catch {
        // Fallback to URL fetch below.
      }
    }
    if (!item.hasLocalThumbnail && imageUrl) {
      try {
        const res = await fetch(imageUrl, { referrerPolicy: "no-referrer" });
        if (res.ok) {
          const blob = await res.blob();
          if (blob.type.startsWith("image/") && blob.size > 0 && blob.size < 8 * 1024 * 1024) {
            await saveThumbnailBlob(item.id, blob);
            item.hasLocalThumbnail = true;
          }
        }
      } catch (err) {
        // Keep remote URL fallback when image server blocks CORS/fetch.
      }
    }

    await saveItem(item);
    chrome.runtime.sendMessage({ type: "GMC_DATA_CHANGED", reason: "contextMenuAdd", itemId: item.id }).catch(() => {});
  } catch (err) {
    console.error("Context menu add failed:", err);
  }
});
