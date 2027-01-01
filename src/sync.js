import {
  deleteThumbnailBlob,
  getAllThumbnailEntries,
  getCollections,
  getItems,
  getMeta,
  getTombstones,
  removeCollectionRaw,
  removeItemRaw,
  saveCollection,
  saveItem,
  saveThumbnailBlob,
  saveTombstones,
  setMeta
} from "./db.js";

const HANDLE_KEY = "syncDirHandle";
const LAST_SYNC_KEY = "lastSyncAt";
const DATA_FILE_NAME = "collections.json";
const THUMB_DIR_NAME = "thumbnails";

function extFromMime(mime) {
  const m = String(mime || "").toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("webp")) return "webp";
  if (m.includes("gif")) return "gif";
  if (m.includes("avif")) return "avif";
  return "jpg";
}

function mimeFromName(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".avif")) return "image/avif";
  return "image/jpeg";
}

export async function getSyncFolderInfo() {
  const handle = await getMeta(HANDLE_KEY);
  const lastSyncAt = (await getMeta(LAST_SYNC_KEY)) || 0;
  if (!handle) return { connected: false, name: "", needsPermission: false, lastSyncAt };
  let perm = "prompt";
  try {
    perm = await handle.queryPermission({ mode: "readwrite" });
  } catch {
    perm = "prompt";
  }
  return {
    connected: true,
    name: handle.name || "Folder",
    needsPermission: perm !== "granted",
    lastSyncAt
  };
}

export async function pickSyncFolder() {
  if (typeof window.showDirectoryPicker !== "function") {
    throw new Error("File System Access API is not supported in this browser.");
  }
  const handle = await window.showDirectoryPicker({
    id: "gmcollections-sync",
    mode: "readwrite"
  });
  await setMeta(HANDLE_KEY, handle);
  return handle;
}

export async function reconnectSyncFolder() {
  const handle = await getMeta(HANDLE_KEY);
  if (!handle) return null;
  const perm = await handle.requestPermission({ mode: "readwrite" });
  if (perm !== "granted") {
    throw new Error("Folder permission was declined.");
  }
  return handle;
}

async function getAuthorizedHandle(allowPrompt = false) {
  const handle = await getMeta(HANDLE_KEY);
  if (!handle) return null;
  let perm = await handle.queryPermission({ mode: "readwrite" });
  if (perm !== "granted" && allowPrompt) {
    perm = await handle.requestPermission({ mode: "readwrite" });
  }
  return perm === "granted" ? handle : null;
}

export async function saveToSyncFolder(allowPrompt = false) {
  const dirHandle = await getAuthorizedHandle(allowPrompt);
  if (!dirHandle) return { ok: false, reason: "no-permission" };

  const collections = await getCollections();
  const items = await getItems();
  const activeIds = new Set([...collections.map((c) => c.id), ...items.map((i) => i.id)]);
  const thumbs = await getAllThumbnailEntries();
  const thumbMap = new Map();
  const activeFileNames = new Set();

  // Save active thumbnails into <folder>/thumbnails/ and prune orphaned DB entries
  const thumbDir = await dirHandle.getDirectoryHandle(THUMB_DIR_NAME, { create: true });
  for (const t of thumbs) {
    if (!t || !t.blob) continue;
    if (!activeIds.has(t.id)) {
      await deleteThumbnailBlob(t.id);
      continue;
    }
    const ext = extFromMime(t.type || t.blob.type);
    const fileName = `${t.id}.${ext}`;
    activeFileNames.add(fileName);
    const fileHandle = await thumbDir.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(t.blob);
    await writable.close();
    thumbMap.set(t.id, `${THUMB_DIR_NAME}/${fileName}`);
  }

  // Prune orphaned thumbnail files from the OneDrive/local sync folder
  try {
    for await (const [name, entry] of thumbDir.entries()) {
      if (entry.kind === "file" && !activeFileNames.has(name)) {
        await thumbDir.removeEntry(name).catch(() => {});
      }
    }
  } catch {
    // Some browsers/environments may restrict directory iteration.
  }

  const tombstones = await saveTombstones(await getTombstones());

  const payload = {
    schema: "gmcollections-v1",
    exportedAt: Date.now(),
    tombstones,
    collections: collections.map((col) => ({
      ...col,
      thumbnailFile: thumbMap.get(col.id) || col.thumbnailFile || ""
    })),
    items: items.map((item) => ({
      ...item,
      thumbnailFile: thumbMap.get(item.id) || item.thumbnailFile || ""
    }))
  };

  const dataFile = await dirHandle.getFileHandle(DATA_FILE_NAME, { create: true });
  const writable = await dataFile.createWritable();
  await writable.write(JSON.stringify(payload, null, 2));
  await writable.close();

  const now = Date.now();
  await setMeta(LAST_SYNC_KEY, now);
  return { ok: true, savedAt: now, collections: collections.length, items: items.length };
}

export async function loadAndMergeFromSyncFolder(allowPrompt = true) {
  const dirHandle = await getAuthorizedHandle(allowPrompt);
  if (!dirHandle) return { ok: false, reason: "no-permission" };

  let dataFile;
  try {
    dataFile = await dirHandle.getFileHandle(DATA_FILE_NAME, { create: false });
  } catch {
    // Folder is empty / first sync — save current local data out instead.
    return saveToSyncFolder(false);
  }

  const file = await dataFile.getFile();
  const remote = JSON.parse(await file.text());

  // 1. Merge deletion tombstones (latest deletedAt wins per ID)
  const localTombs = await getTombstones();
  const remoteTombs = remote.tombstones || {};
  const mergedTombs = {
    collections: Object.assign({}, localTombs.collections),
    items: Object.assign({}, localTombs.items)
  };
  for (const [id, ts] of Object.entries(remoteTombs.collections || {})) {
    if (typeof ts === "number" && ts > (mergedTombs.collections[id] || 0)) {
      mergedTombs.collections[id] = ts;
    }
  }
  for (const [id, ts] of Object.entries(remoteTombs.items || {})) {
    if (typeof ts === "number" && ts > (mergedTombs.items[id] || 0)) {
      mergedTombs.items[id] = ts;
    }
  }
  await saveTombstones(mergedTombs);

  const localCols = new Map((await getCollections()).map((c) => [c.id, c]));
  const localItems = new Map((await getItems()).map((i) => [i.id, i]));

  // 2. Apply tombstones to local records first so deleted items don't resurrect
  for (const [id, lc] of localCols.entries()) {
    const delAt = mergedTombs.collections[id] || 0;
    if (delAt && delAt >= (lc.updatedAt ?? 0)) {
      await removeCollectionRaw(id);
      localCols.delete(id);
    }
  }
  for (const [id, li] of localItems.entries()) {
    const delAt = mergedTombs.items[id] || 0;
    if (delAt && delAt >= (li.updatedAt ?? 0)) {
      await removeItemRaw(id);
      localItems.delete(id);
    }
  }

  let thumbDir = null;
  try {
    thumbDir = await dirHandle.getDirectoryHandle(THUMB_DIR_NAME, { create: false });
  } catch {
    thumbDir = null;
  }

  // 3. Merge remote collections (skipping any covered by a tombstone)
  let mergedCols = 0;
  for (const rc of Array.isArray(remote.collections) ? remote.collections : []) {
    if (!rc || !rc.id) continue;
    const delAt = mergedTombs.collections[rc.id] || 0;
    if (delAt && delAt >= (rc.updatedAt ?? 0)) continue;
    const lc = localCols.get(rc.id);
    if (!lc || (rc.updatedAt ?? 0) > (lc.updatedAt ?? 0)) {
      await saveCollection(rc);
      mergedCols++;
      if (thumbDir && rc.thumbnailFile) {
        const baseName = rc.thumbnailFile.split("/").pop();
        try {
          const tf = await thumbDir.getFileHandle(baseName, { create: false });
          const blob = await tf.getFile();
          const typed = blob.type ? blob : new Blob([blob], { type: mimeFromName(baseName) });
          await saveThumbnailBlob(rc.id, typed);
        } catch {
          // Thumbnail missing in folder; fallback to URL/first item.
        }
      }
    }
  }

  // 4. Merge remote items (skipping any covered by a tombstone)
  let mergedItems = 0;
  for (const ri of Array.isArray(remote.items) ? remote.items : []) {
    if (!ri || !ri.id) continue;
    const delAt = mergedTombs.items[ri.id] || 0;
    if (delAt && delAt >= (ri.updatedAt ?? 0)) continue;
    const li = localItems.get(ri.id);
    if (!li || (ri.updatedAt ?? 0) > (li.updatedAt ?? 0)) {
      await saveItem(ri);
      mergedItems++;
      if (thumbDir && ri.thumbnailFile) {
        const baseName = ri.thumbnailFile.split("/").pop();
        try {
          const tf = await thumbDir.getFileHandle(baseName, { create: false });
          const blob = await tf.getFile();
          const typed = blob.type ? blob : new Blob([blob], { type: mimeFromName(baseName) });
          await saveThumbnailBlob(ri.id, typed);
        } catch {
          // Thumbnail missing in folder; fallback to URL/favicon.
        }
      }
    }
  }

  // 5. Write unified merged state back to folder so both sides match.
  await saveToSyncFolder(false);
  return { ok: true, mergedCols, mergedItems, savedAt: Date.now() };
}

export async function exportJsonFile() {
  const collections = await getCollections();
  const items = await getItems();
  const payload = {
    schema: "gmcollections-v1",
    exportedAt: Date.now(),
    collections,
    items
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `gmcollections-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

export async function importJsonFile(file) {
  const data = JSON.parse(await file.text());
  for (const c of Array.isArray(data.collections) ? data.collections : []) {
    if (c && c.id) await saveCollection(c);
  }
  for (const i of Array.isArray(data.items) ? data.items : []) {
    if (i && i.id) await saveItem(i);
  }
  return {
    collections: (data.collections || []).length,
    items: (data.items || []).length
  };
}
