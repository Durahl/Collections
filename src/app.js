import { captureTab, dataUrlToBlob, fetchImageBlob, resizeImageBlob } from "./capture.js";
import {
  deleteCollection,
  deleteItem,
  deleteThumbnailBlob,
  ensureDefaultCollection,
  getAllThumbnailEntries,
  getCollections,
  getItems,
  getThumbnailBlob,
  saveCollection,
  saveItem,
  saveThumbnailBlob,
  uid
} from "./db.js";
import {
  exportJsonFile,
  getSyncFolderInfo,
  importJsonFile,
  loadAndMergeFromSyncFolder,
  pickSyncFolder,
  reconnectSyncFolder,
  saveToSyncFolder
} from "./sync.js";

const state = {
  collections: [],
  items: [],
  // null = root Collections tiles view; string = inside that collection
  activeCollectionId: null,
  search: "",
  openMenuId: null,
  syncInfo: { connected: false, name: "", needsPermission: false, lastSyncAt: 0 },
  thumbObjectUrls: new Map(),
  draggingItemId: null,
  draggingCollectionId: null,
  sortAsc: true,
  isSidePanel: document.body.classList.contains("view-sidepanel")
};

let toastTimer = null;
const appEl = document.getElementById("app");

function showToast(msg, ms = 2200) {
  let el = document.querySelector(".toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), ms);
}

function getDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return url || "";
  }
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, v);
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child == null) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

async function resolveThumbSrc(item) {
  if (!item) return "";
  const cached = state.thumbObjectUrls.get(item.id);
  if (cached) return cached;
  const blob = await getThumbnailBlob(item.id);
  if (blob) {
    const objUrl = URL.createObjectURL(blob);
    state.thumbObjectUrls.set(item.id, objUrl);
    return objUrl;
  }
  return item.thumbnailUrl || "";
}

function revokeThumbUrl(itemId) {
  const old = state.thumbObjectUrls.get(itemId);
  if (old) {
    URL.revokeObjectURL(old);
    state.thumbObjectUrls.delete(itemId);
  }
}

function notifyOtherViews(revokeId = null) {
  chrome.runtime.sendMessage({ type: "GMC_DATA_CHANGED", revokeId }).catch(() => {});
}

async function reloadData() {
  await ensureDefaultCollection();
  state.collections = await getCollections();
  if (state.activeCollectionId && !state.collections.some((c) => c.id === state.activeCollectionId)) {
    state.activeCollectionId = null;
  }
  state.items = await getItems();
  state.syncInfo = await getSyncFolderInfo();
  render();
}

async function autoSaveToFolder() {
  if (!state.syncInfo.connected || state.syncInfo.needsPermission) return;
  try {
    // Always merge remote changes & tombstones BEFORE writing back so an idle PC
    // never clobbers newer changes made on another device.
    const res = await loadAndMergeFromSyncFolder(false);
    if (res.ok) {
      state.syncInfo.lastSyncAt = res.savedAt;
      if ((res.mergedCols || 0) > 0 || (res.mergedItems || 0) > 0) {
        state.collections = await getCollections();
        state.items = await getItems();
        render();
      } else {
        renderSyncBarOnly();
      }
    }
  } catch (err) {
    console.warn("Auto-save skipped:", err);
  }
}

function formatTimeAgo(ts) {
  if (!ts) return "never";
  const sec = Math.floor((Date.now() - ts) / 1000);
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return new Date(ts).toLocaleDateString();
}

// -------------------- Actions --------------------

function normalizeUrlForCheck(raw) {
  try {
    const u = new URL(raw);
    return (u.origin + u.pathname + u.search).replace(/\/+$/, "").toLowerCase();
  } catch {
    return String(raw || "").trim().replace(/\/+$/, "").toLowerCase();
  }
}

async function addCurrentPage() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) {
      showToast("No active tab found");
      return;
    }

    const colId = state.activeCollectionId || (await ensureDefaultCollection()).id;
    const normalizedTarget = normalizeUrlForCheck(tab.url);
    const dupes = state.items.filter((i) => normalizeUrlForCheck(i.url) === normalizedTarget);
    if (dupes.length > 0) {
      const colNames = [...new Set(dupes.map((d) => state.collections.find((c) => c.id === d.collectionId)?.name || "Unknown"))];
      const inSameCol = dupes.some((d) => d.collectionId === colId);
      const ok = await openConfirmModal({
        title: "Already saved",
        message: inSameCol
          ? `This page is already in this collection (also found in: ${colNames.join(", ")}). Add a duplicate anyway?`
          : `This page is already saved in ${colNames.join(", ")}. Add it to this collection as well?`,
        confirmText: "Add anyway",
        danger: false
      });
      if (!ok) return;
    }

    const captured = await captureTab(tab);

    const colItems = state.items.filter((i) => i.collectionId === colId);
    const minOrder = colItems.reduce((min, i) => Math.min(min, i.order ?? 0), 0);

    const item = {
      id: uid("item"),
      collectionId: colId,
      title: captured.title || tab.title || tab.url,
      url: captured.url || tab.url,
      note: "",
      favicon: captured.favicon || tab.favIconUrl || "",
      thumbnailUrl: captured.thumbnailUrl || "",
      candidateImages: captured.candidateImages || [],
      order: minOrder - 1,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    if (captured.thumbnailDataUrl) {
      const snapBlob = await dataUrlToBlob(captured.thumbnailDataUrl);
      if (snapBlob) {
        const resized = await resizeImageBlob(snapBlob);
        await saveThumbnailBlob(item.id, resized);
        item.hasLocalThumbnail = true;
      }
    }
    if (!item.hasLocalThumbnail && item.thumbnailUrl) {
      const blob = await fetchImageBlob(item.thumbnailUrl, item.url);
      if (blob) {
        const resized = await resizeImageBlob(blob);
        await saveThumbnailBlob(item.id, resized);
        item.hasLocalThumbnail = true;
      }
    }

    await saveItem(item);
    await reloadData();
    await autoSaveToFolder();
    notifyOtherViews(item.id);
    showToast("Added to collection");
  } catch (err) {
    console.error(err);
    showToast("Could not add page");
  }
}

function openTextModal({ title, label, placeholder = "", initialValue = "", confirmText = "Save" }) {
  return new Promise((resolve) => {
    const input = el("input", { type: "text", value: initialValue, placeholder });
    const close = (val) => {
      backdrop.remove();
      resolve(val);
    };
    const submit = () => {
      const val = input.value.trim();
      close(val || null);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      } else if (e.key === "Escape") {
        close(null);
      }
    });
    const backdrop = el("div", {
      class: "modal-backdrop",
      onclick: (e) => {
        if (e.target === backdrop) close(null);
      }
    });
    backdrop.appendChild(
      el("div", { class: "modal", style: "max-width:360px;" }, [
        el("h3", { text: title }),
        el("div", { class: "field" }, [el("label", { text: label }), input]),
        el("div", { class: "modal-actions" }, [
          el("button", { type: "button", class: "secondary", text: "Cancel", onclick: () => close(null) }),
          el("button", { type: "button", class: "primary", text: confirmText, onclick: submit })
        ])
      ])
    );
    document.body.appendChild(backdrop);
    input.focus();
    input.select();
  });
}

function openConfirmModal({ title, message, confirmText = "Delete", danger = true }) {
  return new Promise((resolve) => {
    const close = (val) => {
      backdrop.remove();
      resolve(val);
    };
    const backdrop = el("div", {
      class: "modal-backdrop",
      onclick: (e) => {
        if (e.target === backdrop) close(false);
      }
    });
    const confirmBtn = el("button", {
      type: "button",
      class: danger ? "primary" : "primary",
      style: danger ? "background:var(--danger);color:#fff;" : "",
      text: confirmText,
      onclick: () => close(true)
    });
    backdrop.appendChild(
      el("div", { class: "modal", style: "max-width:360px;" }, [
        el("h3", { text: title }),
        el("div", { style: "color:var(--text-muted);font-size:13px;", text: message }),
        el("div", { class: "modal-actions" }, [
          el("button", { type: "button", class: "secondary", text: "Cancel", onclick: () => close(false) }),
          confirmBtn
        ])
      ])
    );
    document.body.appendChild(backdrop);
    confirmBtn.focus();
  });
}

function openMoveModal(item) {
  const targets = state.collections.filter((c) => c.id !== item.collectionId);
  if (!targets.length) {
    showToast("Create another collection first");
    return;
  }

  const close = () => backdrop.remove();
  const backdrop = el("div", {
    class: "modal-backdrop",
    onclick: (e) => {
      if (e.target === backdrop) close();
    }
  });

  const list = el(
    "div",
    { style: "display:flex;flex-direction:column;gap:5px;" },
    targets.map((col) =>
      el("button", {
        type: "button",
        class: "secondary",
        style: "text-align:left;padding:8px 10px;",
        text: col.name,
        onclick: async () => {
          item.collectionId = col.id;
          item.updatedAt = Date.now();
          await saveItem(item);
          close();
          await reloadData();
          await autoSaveToFolder();
          notifyOtherViews(item.id);
          showToast(`Moved to "${col.name}"`);
        }
      })
    )
  );

  backdrop.appendChild(
    el("div", { class: "modal", style: "max-width:340px;" }, [
      el("h3", { text: "Move to…" }),
      list,
      el("div", { class: "modal-actions" }, [
        el("button", { type: "button", class: "secondary", text: "Cancel", onclick: close })
      ])
    ])
  );
  document.body.appendChild(backdrop);
}

async function createCollectionPrompt() {
  const name = await openTextModal({
    title: "Create new collection",
    label: "Name",
    placeholder: "e.g. Food, Shopping, Manga I",
    confirmText: "Create"
  });
  if (!name) return;
  const col = {
    id: uid("col"),
    name,
    order: state.collections.length,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  await saveCollection(col);
  await reloadData();
  await autoSaveToFolder();
  notifyOtherViews();
  showToast(`Created "${col.name}"`);
}

async function renameCollection(col) {
  const name = await openTextModal({
    title: "Rename collection",
    label: "Name",
    initialValue: col.name,
    confirmText: "Rename"
  });
  if (!name || name === col.name) return;
  col.name = name;
  col.updatedAt = Date.now();
  await saveCollection(col);
  await reloadData();
  await autoSaveToFolder();
}

async function removeCollection(col) {
  if (state.collections.length <= 1) {
    showToast("Keep at least one collection");
    return;
  }
  const count = state.items.filter((i) => i.collectionId === col.id).length;
  const ok = await openConfirmModal({
    title: `Delete "${col.name}"?`,
    message: count
      ? `This will remove "${col.name}" and its ${count} saved item(s).`
      : `This empty collection will be removed.`
  });
  if (!ok) return;
  await deleteCollection(col.id);
  if (state.activeCollectionId === col.id) state.activeCollectionId = null;
  await reloadData();
  await autoSaveToFolder();
  notifyOtherViews(col.id);
  showToast("Collection deleted");
}

async function sortActiveAlphabetically() {
  const asc = state.sortAsc;
  state.sortAsc = !state.sortAsc;
  const cmp = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }) * (asc ? 1 : -1);

  if (state.activeCollectionId) {
    const colItems = state.items.filter((i) => i.collectionId === state.activeCollectionId);
    colItems.sort((a, b) => cmp(a.title || a.url || "", b.title || b.url || ""));
    for (let i = 0; i < colItems.length; i++) {
      colItems[i].order = i;
      colItems[i].updatedAt = Date.now();
      await saveItem(colItems[i]);
    }
    showToast(`Sorted items ${asc ? "A–Z" : "Z–A"}`);
  } else {
    const cols = state.collections.slice();
    cols.sort((a, b) => cmp(a.name || "", b.name || ""));
    for (let i = 0; i < cols.length; i++) {
      cols[i].order = i;
      cols[i].updatedAt = Date.now();
      await saveCollection(cols[i]);
    }
    showToast(`Sorted collections ${asc ? "A–Z" : "Z–A"}`);
  }

  await reloadData();
  await autoSaveToFolder();
  notifyOtherViews();
}

function openGallerySettings() {
  if (state.isSidePanel) {
    chrome.tabs.create({ url: chrome.runtime.getURL("gallery.html") });
  } else {
    showToast("You're already in Gallery / Settings");
  }
}

// -------------------- Folder sync actions --------------------

async function handlePickFolder() {
  try {
    await pickSyncFolder();
    const res = await loadAndMergeFromSyncFolder(false);
    await reloadData();
    if (res.ok) showToast("Connected & synced with folder");
  } catch (err) {
    if (err && err.name === "AbortError") return;
    showToast(err.message || "Could not connect folder");
  }
}

async function handleReconnectFolder() {
  try {
    await reconnectSyncFolder();
    const res = await loadAndMergeFromSyncFolder(false);
    await reloadData();
    if (res.ok) showToast("Folder reconnected & synced");
  } catch (err) {
    showToast(err.message || "Reconnect failed");
  }
}

async function handleManualSync() {
  try {
    const res = await loadAndMergeFromSyncFolder(true);
    await reloadData();
    if (res.ok) showToast(`Synced (${res.mergedCols || 0} cols, ${res.mergedItems || 0} items updated)`);
  } catch (err) {
    showToast(err.message || "Sync failed");
  }
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

async function optimizeAllThumbnails() {
  try {
    showToast("Optimizing thumbnails…", 4000);
    const colsById = new Map(state.collections.map((c) => [c.id, c]));
    const itemsById = new Map(state.items.map((i) => [i.id, i]));
    const thumbs = await getAllThumbnailEntries();

    let optimized = 0;
    let pruned = 0;
    let savedBytes = 0;
    const now = Date.now();

    for (const t of thumbs) {
      if (!t || !t.blob) continue;
      const col = colsById.get(t.id);
      const item = itemsById.get(t.id);
      if (!col && !item) {
        await deleteThumbnailBlob(t.id);
        revokeThumbUrl(t.id);
        pruned++;
        continue;
      }

      const origSize = t.blob.size || 0;
      const resized = await resizeImageBlob(t.blob, 480, 0.85);
      if (resized && resized.size < origSize) {
        await saveThumbnailBlob(t.id, resized);
        revokeThumbUrl(t.id);
        savedBytes += origSize - resized.size;
        optimized++;
        if (col) {
          col.updatedAt = now;
          await saveCollection(col);
        } else if (item) {
          item.updatedAt = now;
          await saveItem(item);
        }
      }
    }

    await reloadData();
    await autoSaveToFolder();
    notifyOtherViews();

    if (optimized > 0 || pruned > 0) {
      const parts = [];
      if (optimized > 0) parts.push(`Optimized ${optimized} thumbnail${optimized === 1 ? "" : "s"} (saved ${formatBytes(savedBytes)})`);
      if (pruned > 0) parts.push(`removed ${pruned} unused`);
      showToast(parts.join(" · "), 4000);
    } else {
      showToast("All thumbnails are already optimized");
    }
  } catch (err) {
    console.error("Optimize failed:", err);
    showToast("Could not optimize thumbnails");
  }
}

function handleImportJson() {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "application/json,.json";
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const res = await importJsonFile(file);
      await reloadData();
      await autoSaveToFolder();
      showToast(`Imported ${res.collections} collections, ${res.items} items`);
    } catch {
      showToast("Invalid JSON file");
    }
  });
  input.click();
}

// -------------------- Edit Item Modal --------------------

async function openEditModal(item) {
  const currentThumbSrc = await resolveThumbSrc(item);
  let selectedThumbUrl = item.thumbnailUrl || "";
  let uploadedBlob = null;
  let clearThumb = false;

  const titleInput = el("input", { type: "text", value: item.title || "" });
  const urlInput = el("input", { type: "url", value: item.url || "" });
  const noteInput = el("textarea", { rows: "2" }, item.note || "");
  const colSelect = el(
    "select",
    {},
    state.collections.map((c) => {
      const opt = el("option", { value: c.id, text: c.name });
      if (c.id === item.collectionId) opt.selected = true;
      return opt;
    })
  );
  const thumbUrlInput = el("input", {
    type: "url",
    placeholder: "Paste image URL (https://...)",
    value: item.thumbnailUrl || ""
  });

  const previewImg = el("img", {
    class: `thumb-preview${currentThumbSrc ? "" : " hidden"}`,
    src: currentThumbSrc || "",
    referrerpolicy: "no-referrer"
  });

  const setPreview = (src) => {
    if (src) {
      previewImg.src = src;
      previewImg.classList.remove("hidden");
    } else {
      previewImg.classList.add("hidden");
    }
  };

  thumbUrlInput.addEventListener("input", () => {
    uploadedBlob = null;
    clearThumb = false;
    selectedThumbUrl = thumbUrlInput.value.trim();
    setPreview(selectedThumbUrl);
  });

  const fileInput = el("input", { type: "file", accept: "image/*" });
  fileInput.addEventListener("change", () => {
    const f = fileInput.files?.[0];
    if (!f) return;
    uploadedBlob = f;
    clearThumb = false;
    thumbUrlInput.value = "";
    selectedThumbUrl = "";
    setPreview(URL.createObjectURL(f));
  });

  const candidates = Array.isArray(item.candidateImages) ? item.candidateImages : [];
  const candidateGrid = candidates.length
    ? el(
        "div",
        { class: "thumb-candidates" },
        candidates.map((cUrl) => {
          const cImg = el("img", { src: cUrl, loading: "lazy", referrerpolicy: "no-referrer" });
          let retried = false;
          cImg.addEventListener("error", async () => {
            if (retried) return;
            retried = true;
            const blob = await fetchImageBlob(cUrl, item.url);
            if (blob) {
              cImg.src = URL.createObjectURL(blob);
            }
          });
          const btn = el(
            "button",
            {
              type: "button",
              class: `thumb-candidate${cUrl === item.thumbnailUrl ? " selected" : ""}`,
              onclick: async () => {
                uploadedBlob = null;
                clearThumb = false;
                selectedThumbUrl = cUrl;
                thumbUrlInput.value = cUrl;
                setPreview(cImg.src || cUrl);
                candidateGrid.querySelectorAll(".thumb-candidate").forEach((b) => b.classList.remove("selected"));
                btn.classList.add("selected");
              }
            },
            cImg
          );
          return btn;
        })
      )
    : null;

  const close = () => backdrop.remove();
  const backdrop = el("div", {
    class: "modal-backdrop",
    onclick: (e) => {
      if (e.target === backdrop) close();
    }
  });

  const modal = el("div", { class: "modal" }, [
    el("h3", { text: "Edit item" }),
    el("div", { class: "field" }, [el("label", { text: "Title" }), titleInput]),
    el("div", { class: "field" }, [el("label", { text: "URL" }), urlInput]),
    el("div", { class: "field" }, [el("label", { text: "Collection" }), colSelect]),
    el("div", { class: "field" }, [el("label", { text: "Note" }), noteInput]),
    el("div", { class: "field" }, [
      el("label", { text: "Thumbnail" }),
      previewImg,
      thumbUrlInput,
      el("div", { style: "display:flex;gap:8px;align-items:center;margin-top:4px;flex-wrap:wrap;" }, [
        fileInput,
        el("button", {
          type: "button",
          class: "secondary",
          text: "Remove",
          onclick: () => {
            uploadedBlob = null;
            selectedThumbUrl = "";
            thumbUrlInput.value = "";
            clearThumb = true;
            setPreview("");
          }
        })
      ]),
      candidateGrid ? el("label", { text: "Images found on page", style: "margin-top:6px;" }) : null,
      candidateGrid
    ]),
    el("div", { class: "modal-actions" }, [
      el("button", { type: "button", class: "secondary", text: "Cancel", onclick: close }),
      el("button", {
        type: "button",
        class: "primary",
        text: "Save",
        onclick: async () => {
          item.title = titleInput.value.trim() || item.url;
          item.url = urlInput.value.trim() || item.url;
          item.collectionId = colSelect.value;
          item.note = noteInput.value.trim();
          item.updatedAt = Date.now();

          if (clearThumb) {
            item.thumbnailUrl = "";
            item.hasLocalThumbnail = false;
            revokeThumbUrl(item.id);
            await deleteThumbnailBlob(item.id);
          } else if (uploadedBlob) {
            item.thumbnailUrl = "";
            item.hasLocalThumbnail = true;
            revokeThumbUrl(item.id);
            const resized = await resizeImageBlob(uploadedBlob);
            await saveThumbnailBlob(item.id, resized);
          } else if (selectedThumbUrl !== (item.thumbnailUrl || "")) {
            item.thumbnailUrl = selectedThumbUrl;
            revokeThumbUrl(item.id);
            const blob = await fetchImageBlob(selectedThumbUrl, item.url);
            if (blob) {
              const resized = await resizeImageBlob(blob);
              await saveThumbnailBlob(item.id, resized);
              item.hasLocalThumbnail = true;
            } else {
              await deleteThumbnailBlob(item.id);
              item.hasLocalThumbnail = false;
            }
          }

          await saveItem(item);
          close();
          await reloadData();
          await autoSaveToFolder();
          notifyOtherViews(item.id);
          showToast("Saved");
        }
      })
    ])
  ]);

  backdrop.appendChild(modal);
  document.body.appendChild(backdrop);
}

// -------------------- Rendering --------------------

function buildSyncBar() {
  const { connected, name, needsPermission, lastSyncAt } = state.syncInfo;
  let dotClass = "dot";
  let statusText = "Local only";
  let titleText = "";
  if (connected && needsPermission) {
    dotClass = "dot warn";
    statusText = "Folder needs reconnect";
    titleText = name;
  } else if (connected) {
    dotClass = "dot ok";
    statusText = `Collections synced ${formatTimeAgo(lastSyncAt)}`;
    titleText = `Synced folder: ${name}`;
  }

  const actions = [];
  if (!connected) {
    actions.push(el("button", { class: "secondary", text: "Connect folder", onclick: handlePickFolder }));
  } else if (needsPermission) {
    actions.push(el("button", { class: "primary", text: "Reconnect", onclick: handleReconnectFolder }));
  } else {
    actions.push(el("button", { class: "secondary", text: "Sync", onclick: handleManualSync }));
  }
  if (!state.isSidePanel) {
    actions.push(el("button", { text: "Optimize", title: "Resize oversized thumbnails & clean up unused files", onclick: optimizeAllThumbnails }));
    actions.push(el("button", { class: "secondary", text: "Change folder", onclick: handlePickFolder }));
    actions.push(el("button", { text: "Export", onclick: exportJsonFile }));
    actions.push(el("button", { text: "Import", onclick: handleImportJson }));
  }

  return el("div", { class: "sync-bar", id: "sync-bar" }, [
    el("div", { class: "sync-status", title: `${titleText ? titleText + " · " : ""}Open panel shortcut: Ctrl+Shift+Y` }, [
      el("span", { class: dotClass }),
      el("span", { text: statusText }),
      !state.isSidePanel
        ? el("span", { style: "margin-left:8px;opacity:0.7;", text: "· Ctrl+Shift+Y" })
        : null
    ]),
    el("div", { class: "sync-actions" }, actions)
  ]);
}

function renderSyncBarOnly() {
  const old = document.getElementById("sync-bar");
  if (old) old.replaceWith(buildSyncBar());
}

function buildMenuButton(menuId, menuItems) {
  const btn = el("button", {
    type: "button",
    class: "tile-menu-btn",
    title: "More options",
    text: "⋯",
    onclick: (e) => {
      e.stopPropagation();
      e.preventDefault();
      state.openMenuId = state.openMenuId === menuId ? null : menuId;
      render();
    }
  });

  if (state.openMenuId !== menuId) return [btn];

  const menu = el(
    "div",
    {
      class: "tile-menu",
      onclick: (e) => e.stopPropagation()
    },
    menuItems.map((mi) =>
      el("button", {
        type: "button",
        class: mi.danger ? "danger" : "",
        text: mi.label,
        onclick: () => {
          state.openMenuId = null;
          mi.onClick();
        }
      })
    )
  );

  return [btn, menu];
}

function buildAddTile(label, sub, onClick) {
  const isDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const logoSrc = isDark ? "icons/gm-logo-white.png" : "icons/gm-logo-black.png";
  return el(
    "div",
    {
      class: "tile tile-add",
      onclick: onClick
    },
    [
      el("div", { class: "tile-add-thumb" }, [
        el("img", { class: "tile-add-logo", src: logoSrc, alt: "" }),
        el("span", { class: "tile-add-plus", text: "+" })
      ]),
      el("div", { class: "tile-add-label" }, [
        el("span", { text: label }),
        sub ? el("span", { class: "tile-add-sub", text: sub }) : null
      ])
    ]
  );
}

async function openEditCollectionModal(col) {
  const currentThumbSrc = await resolveThumbSrc(col);
  let selectedThumbUrl = col.thumbnailUrl || "";
  let selectedItemThumbId = null;
  let uploadedBlob = null;
  let clearThumb = false;

  const nameInput = el("input", { type: "text", value: col.name || "" });
  const thumbUrlInput = el("input", {
    type: "url",
    placeholder: "Paste image URL (https://...)",
    value: col.thumbnailUrl || ""
  });

  const previewImg = el("img", {
    class: `thumb-preview${currentThumbSrc ? "" : " hidden"}`,
    src: currentThumbSrc || "",
    referrerpolicy: "no-referrer"
  });

  const setPreview = (src) => {
    if (src) {
      previewImg.src = src;
      previewImg.classList.remove("hidden");
    } else {
      previewImg.classList.add("hidden");
    }
  };

  thumbUrlInput.addEventListener("input", () => {
    uploadedBlob = null;
    selectedItemThumbId = null;
    clearThumb = false;
    selectedThumbUrl = thumbUrlInput.value.trim();
    setPreview(selectedThumbUrl);
  });

  const fileInput = el("input", { type: "file", accept: "image/*" });
  fileInput.addEventListener("change", () => {
    const f = fileInput.files?.[0];
    if (!f) return;
    uploadedBlob = f;
    selectedItemThumbId = null;
    clearThumb = false;
    thumbUrlInput.value = "";
    selectedThumbUrl = "";
    setPreview(URL.createObjectURL(f));
  });

  // Let the user pick any existing item thumbnail inside this collection
  const colItems = state.items.filter((i) => i.collectionId === col.id && (i.hasLocalThumbnail || i.thumbnailUrl));
  const candidateEntries = [];
  for (const it of colItems.slice(0, 12)) {
    const src = await resolveThumbSrc(it);
    if (src) candidateEntries.push({ item: it, src });
  }

  const candidateGrid = candidateEntries.length
    ? el(
        "div",
        { class: "thumb-candidates" },
        candidateEntries.map(({ item: it, src }) => {
          const btn = el(
            "button",
            {
              type: "button",
              class: "thumb-candidate",
              title: it.title || it.url,
              onclick: () => {
                uploadedBlob = null;
                clearThumb = false;
                selectedItemThumbId = it.id;
                selectedThumbUrl = it.thumbnailUrl || "";
                thumbUrlInput.value = selectedThumbUrl;
                setPreview(src);
                candidateGrid.querySelectorAll(".thumb-candidate").forEach((b) => b.classList.remove("selected"));
                btn.classList.add("selected");
              }
            },
            el("img", { src, loading: "lazy" })
          );
          return btn;
        })
      )
    : null;

  const close = () => backdrop.remove();
  const backdrop = el("div", {
    class: "modal-backdrop",
    onclick: (e) => {
      if (e.target === backdrop) close();
    }
  });

  const modal = el("div", { class: "modal" }, [
    el("h3", { text: "Edit collection" }),
    el("div", { class: "field" }, [el("label", { text: "Name" }), nameInput]),
    el("div", { class: "field" }, [
      el("label", { text: "Cover thumbnail" }),
      previewImg,
      thumbUrlInput,
      el("div", { style: "display:flex;gap:8px;align-items:center;margin-top:4px;flex-wrap:wrap;" }, [
        fileInput,
        el("button", {
          type: "button",
          class: "secondary",
          text: "Reset to auto",
          onclick: () => {
            uploadedBlob = null;
            selectedItemThumbId = null;
            selectedThumbUrl = "";
            thumbUrlInput.value = "";
            clearThumb = true;
            setPreview("");
          }
        })
      ]),
      candidateGrid ? el("label", { text: "Pick from items in this collection", style: "margin-top:6px;" }) : null,
      candidateGrid
    ]),
    el("div", { class: "modal-actions" }, [
      el("button", { type: "button", class: "secondary", text: "Cancel", onclick: close }),
      el("button", {
        type: "button",
        class: "primary",
        text: "Save",
        onclick: async () => {
          col.name = nameInput.value.trim() || col.name;
          col.updatedAt = Date.now();

          if (clearThumb) {
            col.thumbnailUrl = "";
            col.thumbnailFile = "";
            col.hasLocalThumbnail = false;
            revokeThumbUrl(col.id);
            await deleteThumbnailBlob(col.id);
          } else if (uploadedBlob) {
            col.thumbnailUrl = "";
            col.hasLocalThumbnail = true;
            revokeThumbUrl(col.id);
            const resized = await resizeImageBlob(uploadedBlob);
            await saveThumbnailBlob(col.id, resized);
          } else if (selectedItemThumbId) {
            const blob = await getThumbnailBlob(selectedItemThumbId);
            revokeThumbUrl(col.id);
            if (blob) {
              await saveThumbnailBlob(col.id, blob);
              col.hasLocalThumbnail = true;
              col.thumbnailUrl = selectedThumbUrl || "";
            } else {
              await deleteThumbnailBlob(col.id);
              col.hasLocalThumbnail = false;
              col.thumbnailUrl = selectedThumbUrl || "";
            }
          } else if (selectedThumbUrl !== (col.thumbnailUrl || "")) {
            col.thumbnailUrl = selectedThumbUrl;
            revokeThumbUrl(col.id);
            const blob = await fetchImageBlob(selectedThumbUrl);
            if (blob) {
              const resized = await resizeImageBlob(blob);
              await saveThumbnailBlob(col.id, resized);
              col.hasLocalThumbnail = true;
            } else {
              await deleteThumbnailBlob(col.id);
              col.hasLocalThumbnail = false;
            }
          }

          await saveCollection(col);
          close();
          await reloadData();
          await autoSaveToFolder();
          notifyOtherViews(col.id);
          showToast("Collection updated");
        }
      })
    ])
  ]);

  backdrop.appendChild(modal);
  document.body.appendChild(backdrop);
  nameInput.focus();
}

function buildCollectionTile(col) {
  const colItems = state.items.filter((i) => i.collectionId === col.id);
  const firstWithThumb = colItems.find((i) => i.hasLocalThumbnail || i.thumbnailUrl) || colItems[0];
  const thumbSource = col.hasLocalThumbnail || col.thumbnailUrl ? col : firstWithThumb;

  const thumbWrap = el("div", { class: "tile-thumb-wrap" });
  const fallback = el("div", { class: "tile-thumb-fallback", text: "▦" });
  thumbWrap.appendChild(fallback);

  if (thumbSource) {
    resolveThumbSrc(thumbSource).then((src) => {
      if (!src) return;
      const img = el("img", { class: "tile-thumb", src, alt: "", loading: "lazy" });
      img.addEventListener("error", () => {
        thumbWrap.innerHTML = "";
        thumbWrap.appendChild(fallback);
      });
      thumbWrap.innerHTML = "";
      thumbWrap.appendChild(img);
    });
  }

  const countText = `${colItems.length} ${colItems.length === 1 ? "item" : "items"}`;

  const card = el(
    "article",
    {
      class: "tile",
      draggable: "true",
      ondragstart: () => {
        state.draggingCollectionId = col.id;
        card.classList.add("dragging");
      },
      ondragend: () => {
        state.draggingCollectionId = null;
        card.classList.remove("dragging");
      },
      ondragover: (e) => e.preventDefault(),
      ondrop: async (e) => {
        e.preventDefault();
        const draggedId = state.draggingCollectionId;
        if (!draggedId || draggedId === col.id) return;
        const ordered = state.collections.slice();
        const fromIdx = ordered.findIndex((c) => c.id === draggedId);
        const toIdx = ordered.findIndex((c) => c.id === col.id);
        if (fromIdx < 0 || toIdx < 0) return;
        const [moved] = ordered.splice(fromIdx, 1);
        ordered.splice(toIdx, 0, moved);
        for (let i = 0; i < ordered.length; i++) {
          ordered[i].order = i;
          ordered[i].updatedAt = Date.now();
          await saveCollection(ordered[i]);
        }
        await reloadData();
        await autoSaveToFolder();
        notifyOtherViews();
      },
      onclick: () => {
        state.openMenuId = null;
        state.activeCollectionId = col.id;
        state.search = "";
        render();
      }
    },
    [
      thumbWrap,
      el("div", { class: "tile-body" }, [
        el("div", { class: "tile-title", text: col.name }),
        el("div", { class: "tile-meta", text: countText })
      ]),
      ...buildMenuButton(`col:${col.id}`, [
        { label: "Edit", onClick: () => openEditCollectionModal(col) },
        { label: "Delete", danger: true, onClick: () => removeCollection(col) }
      ])
    ]
  );
  return card;
}

function buildItemTile(item) {
  const domain = getDomain(item.url);

  const noteTooltip = item.note && item.note.trim() ? item.note.trim() : "";

  const thumbWrap = el("a", {
    class: "tile-thumb-wrap",
    href: item.url,
    target: "_blank",
    rel: "noopener noreferrer",
    title: noteTooltip || item.url,
    onclick: (e) => e.stopPropagation()
  });

  const fallback = el("div", { class: "tile-thumb-fallback" }, [
    item.favicon ? el("img", { src: item.favicon }) : el("span", { text: "◈" })
  ]);
  thumbWrap.appendChild(fallback);

  resolveThumbSrc(item).then((src) => {
    if (!src) return;
    const img = el("img", { class: "tile-thumb", src, alt: item.title || "", loading: "lazy" });
    let retried = false;
    img.addEventListener("error", async () => {
      if (!retried && item.thumbnailUrl) {
        retried = true;
        const blob = await fetchImageBlob(item.thumbnailUrl, item.url);
        if (blob) {
          await saveThumbnailBlob(item.id, blob);
          item.hasLocalThumbnail = true;
          const objUrl = URL.createObjectURL(blob);
          state.thumbObjectUrls.set(item.id, objUrl);
          img.src = objUrl;
          return;
        }
      }
      thumbWrap.innerHTML = "";
      thumbWrap.appendChild(fallback);
    });
    thumbWrap.innerHTML = "";
    thumbWrap.appendChild(img);
  });

  const card = el(
    "article",
    {
      class: "tile",
      title: noteTooltip || undefined,
      draggable: "true",
      onclick: (e) => {
        if (e.target.closest("a, button, .tile-menu")) return;
        chrome.tabs.create({ url: item.url });
      },
      ondragstart: () => {
        state.draggingItemId = item.id;
        card.classList.add("dragging");
      },
      ondragend: () => {
        state.draggingItemId = null;
        card.classList.remove("dragging");
      },
      ondragover: (e) => e.preventDefault(),
      ondrop: async (e) => {
        e.preventDefault();
        const draggedId = state.draggingItemId;
        if (!draggedId || draggedId === item.id) return;
        const colItems = state.items.filter((i) => i.collectionId === item.collectionId);
        const fromIdx = colItems.findIndex((i) => i.id === draggedId);
        const toIdx = colItems.findIndex((i) => i.id === item.id);
        if (fromIdx < 0 || toIdx < 0) return;
        const [moved] = colItems.splice(fromIdx, 1);
        colItems.splice(toIdx, 0, moved);
        for (let i = 0; i < colItems.length; i++) {
          colItems[i].order = i;
          colItems[i].updatedAt = Date.now();
          await saveItem(colItems[i]);
        }
        await reloadData();
        await autoSaveToFolder();
      }
    },
    [
      thumbWrap,
      el("div", { class: "tile-body" }, [
        el("a", {
          class: "tile-title",
          href: item.url,
          target: "_blank",
          rel: "noopener noreferrer",
          title: item.title || item.url,
          text: item.title || item.url
        }),
        el("div", { class: "tile-meta" }, [
          item.favicon ? el("img", { src: item.favicon }) : null,
          el("a", {
            href: item.url,
            target: "_blank",
            rel: "noopener noreferrer",
            title: item.url,
            text: domain
          })
        ])
      ]),
      ...buildMenuButton(`item:${item.id}`, [
        { label: "Edit", onClick: () => openEditModal(item) },
        { label: "Move to…", onClick: () => openMoveModal(item) },
        {
          label: "Delete",
          danger: true,
          onClick: async () => {
            revokeThumbUrl(item.id);
            await deleteItem(item.id);
            await reloadData();
            await autoSaveToFolder();
            notifyOtherViews(item.id);
            showToast("Item removed");
          }
        }
      ])
    ]
  );

  return card;
}

function render() {
  const activeCol = state.collections.find((c) => c.id === state.activeCollectionId) || null;
  const query = state.search.trim().toLowerCase();
  const viewKey = `${activeCol ? activeCol.id : "__root__"}|${query}`;
  const prevContent = appEl.querySelector(".content");
  const savedScrollTop =
    prevContent && state.lastRenderedViewKey === viewKey ? prevContent.scrollTop : 0;
  state.lastRenderedViewKey = viewKey;

  const searchInput = el("input", {
    type: "search",
    class: "search-input",
    placeholder: activeCol ? `Search ${activeCol.name} or all… (Ctrl+F)` : "Search all collections… (Ctrl+F)",
    value: state.search
  });
  searchInput.addEventListener("input", () => {
    state.search = searchInput.value;
    state.openMenuId = null;
    const caret = searchInput.selectionStart;
    render();
    const next = document.querySelector(".search-input");
    if (next) {
      next.focus();
      next.setSelectionRange(caret, caret);
    }
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && state.search.trim()) {
      const firstLink = appEl.querySelector(".cards .tile-title[href]");
      if (firstLink) {
        e.preventDefault();
        chrome.tabs.create({ url: firstLink.getAttribute("href") });
      }
    }
  });

  // At root (or searching from root): show Search bar + ⚙ directly (no duplicate "Collections" title).
  // Inside a collection: show "← <Collection Name>" + ⚙, with Search bar below.
  const showInlineSearch = !activeCol;
  const headerBar = el("header", { class: "header-bar" }, [
    el("div", { class: "header-left" }, showInlineSearch
      ? [searchInput]
      : [
          el("button", {
            class: "icon-btn",
            title: "Back to Collections",
            text: "←",
            onclick: () => {
              state.openMenuId = null;
              state.activeCollectionId = null;
              state.search = "";
              render();
            }
          }),
          el("h1", {
            class: "header-title",
            text: activeCol.name
          })
        ]
    ),
    el("div", { class: "header-actions" }, [
      !state.isSidePanel && !query
        ? el("button", {
            class: "secondary",
            style: "font-size:11px;padding:4px 8px;",
            title: activeCol ? "Sort items alphabetically" : "Sort collections alphabetically",
            text: state.sortAsc ? "Sort A–Z" : "Sort Z–A",
            onclick: sortActiveAlphabetically
          })
        : null,
      el("button", {
        class: "icon-btn",
        title: "Open Gallery & Sync Settings",
        text: "⚙",
        onclick: openGallerySettings
      })
    ])
  ]);

  let tiles = [];
  if (query) {
    const matches = state.items.filter(
      (i) =>
        (i.title || "").toLowerCase().includes(query) ||
        (i.url || "").toLowerCase().includes(query) ||
        (i.note || "").toLowerCase().includes(query)
    );
    tiles = matches.map(buildItemTile);
  } else if (!activeCol) {
    // Root view: first tile is "+ New collection", followed by Collection tiles
    tiles = [
      buildAddTile("Create new collection", "Organize recipes, shopping & more", createCollectionPrompt),
      ...state.collections.map(buildCollectionTile)
    ];
  } else {
    // Inside a collection: first tile is "+ Add page", followed by Website tiles
    const colItems = state.items.filter((i) => i.collectionId === activeCol.id);
    tiles = [
      buildAddTile("Add current page", `Save to ${activeCol.name}`, addCurrentPage),
      ...colItems.map(buildItemTile)
    ];
  }

  const content = el("main", { class: "content" }, [
    showInlineSearch ? null : searchInput,
    el("div", { class: "cards" }, tiles)
  ]);

  appEl.innerHTML = "";
  appEl.appendChild(headerBar);
  appEl.appendChild(content);
  appEl.appendChild(buildSyncBar());
  content.scrollTop = savedScrollTop;
}

// Close open [ ... ] menus on outside click or Escape
document.addEventListener("click", () => {
  if (state.openMenuId !== null) {
    state.openMenuId = null;
    render();
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.openMenuId !== null) {
    state.openMenuId = null;
    render();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    const input = document.querySelector(".search-input");
    if (input) {
      e.preventDefault();
      input.focus();
      input.select();
    }
  }
});

// Listen for updates from background context-menu or another open Collections view (Side Panel ↔ Gallery)
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "GMC_DATA_CHANGED") {
    if (msg.revokeId) revokeThumbUrl(msg.revokeId);
    reloadData().then(() => {
      if (msg.reason === "contextMenuAdd") autoSaveToFolder();
    });
  }
});

reloadData();
