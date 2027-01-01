import { captureTab } from "./capture.js";
import { ensureDefaultCollection, getCollections, saveItem, saveThumbnailBlob, uid } from "./db.js";

const MENU_ADD_PAGE = "gmcollections-add-page";
const MENU_ADD_IMAGE = "gmcollections-add-image";
let nextRuleId = 9001;

async function blobToDataUrl(blob) {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return `data:${blob.type || "image/jpeg"};base64,${btoa(bin)}`;
}

async function fetchImageBlobWithReferer(imageUrl, pageUrl) {
  if (!imageUrl || !/^https?:/i.test(imageUrl)) return null;

  // 1. Try direct fetch first (works on non-hotlink-protected sites)
  try {
    const direct = await fetch(imageUrl, { credentials: "omit", referrerPolicy: "no-referrer" });
    if (direct.ok) {
      const blob = await direct.blob();
      if (blob.type.startsWith("image/") && blob.size > 0 && blob.size < 8 * 1024 * 1024) {
        return blob;
      }
    }
  } catch {
    // Fall through to Referer-aware session rule fetch.
  }

  // 2. Retry with the original page's Referer via a temporary declarativeNetRequest session rule.
  let origin = "";
  let imageHost = "";
  try {
    if (pageUrl) origin = new URL(pageUrl).origin;
    imageHost = new URL(imageUrl).hostname;
  } catch {
    return null;
  }
  if (!origin || !imageHost || !chrome.declarativeNetRequest) return null;

  const ruleId = nextRuleId++;
  if (nextRuleId > 60000) nextRuleId = 9001;

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [
        {
          id: ruleId,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              { header: "Referer", operation: "set", value: `${origin}/` }
            ]
          },
          condition: {
            urlFilter: `||${imageHost}/`,
            tabIds: [-1],
            resourceTypes: ["xmlhttprequest", "other", "image"]
          }
        }
      ],
      removeRuleIds: [ruleId]
    });

    const res = await fetch(imageUrl, { credentials: "omit" });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.type.startsWith("image/") || blob.size === 0 || blob.size > 8 * 1024 * 1024) {
      return null;
    }
    return blob;
  } catch {
    return null;
  } finally {
    chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== "GMC_FETCH_IMAGE") return;
  fetchImageBlobWithReferer(msg.imageUrl, msg.pageUrl)
    .then(async (blob) => {
      if (!blob) return sendResponse({ ok: false });
      const dataUrl = await blobToDataUrl(blob);
      sendResponse({ ok: true, dataUrl });
    })
    .catch(() => sendResponse({ ok: false }));
  return true;
});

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
        const blob = await fetchImageBlobWithReferer(imageUrl, url);
        if (blob) {
          await saveThumbnailBlob(item.id, blob);
          item.hasLocalThumbnail = true;
        }
      } catch {
        // Keep remote URL fallback.
      }
    }

    await saveItem(item);
    chrome.runtime.sendMessage({ type: "GMC_DATA_CHANGED", reason: "contextMenuAdd", itemId: item.id }).catch(() => {});
  } catch (err) {
    console.error("Context menu add failed:", err);
  }
});
