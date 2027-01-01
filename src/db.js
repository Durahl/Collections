const DB_NAME = "gmcollections_db";
const DB_VERSION = 1;

const STORE_COLLECTIONS = "collections";
const STORE_ITEMS = "items";
const STORE_THUMBS = "thumbnails";
const STORE_META = "meta";

let dbPromise = null;

export function uid(prefix = "id") {
  const rand = Math.random().toString(36).slice(2, 9);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_COLLECTIONS)) {
        db.createObjectStore(STORE_COLLECTIONS, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(STORE_ITEMS)) {
        const s = db.createObjectStore(STORE_ITEMS, { keyPath: "id" });
        s.createIndex("collectionId", "collectionId", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_THUMBS)) {
        db.createObjectStore(STORE_THUMBS, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// -------------------- Collections --------------------

export async function getCollections() {
  const db = await openDb();
  const tx = db.transaction(STORE_COLLECTIONS, "readonly");
  const all = await reqPromise(tx.objectStore(STORE_COLLECTIONS).getAll());
  return all.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

export async function ensureDefaultCollection() {
  const existing = await getCollections();
  if (existing.length > 0) return existing[0];
  const col = {
    id: "col_general",
    name: "General",
    order: 0,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  await saveCollection(col);
  return col;
}

export async function saveCollection(col) {
  const db = await openDb();
  const tx = db.transaction(STORE_COLLECTIONS, "readwrite");
  tx.objectStore(STORE_COLLECTIONS).put(col);
  await txDone(tx);
  return col;
}

export async function deleteCollection(collectionId) {
  const db = await openDb();
  const tx = db.transaction([STORE_COLLECTIONS, STORE_ITEMS, STORE_THUMBS], "readwrite");
  tx.objectStore(STORE_COLLECTIONS).delete(collectionId);

  const itemStore = tx.objectStore(STORE_ITEMS);
  const thumbStore = tx.objectStore(STORE_THUMBS);
  const allItems = await reqPromise(itemStore.getAll());
  const deletedItemIds = [];
  for (const item of allItems) {
    if (item.collectionId === collectionId) {
      itemStore.delete(item.id);
      thumbStore.delete(item.id);
      deletedItemIds.push(item.id);
    }
  }
  await txDone(tx);

  const now = Date.now();
  await recordTombstone("collections", collectionId, now);
  for (const id of deletedItemIds) {
    await recordTombstone("items", id, now);
  }
}

// -------------------- Items --------------------

export async function getItems(collectionId = null) {
  const db = await openDb();
  const tx = db.transaction(STORE_ITEMS, "readonly");
  const all = await reqPromise(tx.objectStore(STORE_ITEMS).getAll());
  const filtered = collectionId ? all.filter((i) => i.collectionId === collectionId) : all;
  return filtered.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

export async function saveItem(item) {
  const db = await openDb();
  const tx = db.transaction(STORE_ITEMS, "readwrite");
  tx.objectStore(STORE_ITEMS).put(item);
  await txDone(tx);
  return item;
}

export async function deleteItem(itemId) {
  const db = await openDb();
  const tx = db.transaction([STORE_ITEMS, STORE_THUMBS], "readwrite");
  tx.objectStore(STORE_ITEMS).delete(itemId);
  tx.objectStore(STORE_THUMBS).delete(itemId);
  await txDone(tx);
  await recordTombstone("items", itemId, Date.now());
}

// -------------------- Thumbnails --------------------

export async function saveThumbnailBlob(itemId, blob) {
  const db = await openDb();
  const tx = db.transaction(STORE_THUMBS, "readwrite");
  tx.objectStore(STORE_THUMBS).put({
    id: itemId,
    blob,
    type: blob.type || "image/jpeg",
    updatedAt: Date.now()
  });
  await txDone(tx);
}

export async function getThumbnailBlob(itemId) {
  const db = await openDb();
  const tx = db.transaction(STORE_THUMBS, "readonly");
  const record = await reqPromise(tx.objectStore(STORE_THUMBS).get(itemId));
  return record ? record.blob : null;
}

export async function getAllThumbnailEntries() {
  const db = await openDb();
  const tx = db.transaction(STORE_THUMBS, "readonly");
  return reqPromise(tx.objectStore(STORE_THUMBS).getAll());
}

export async function deleteThumbnailBlob(itemId) {
  const db = await openDb();
  const tx = db.transaction(STORE_THUMBS, "readwrite");
  tx.objectStore(STORE_THUMBS).delete(itemId);
  await txDone(tx);
}

// -------------------- Meta (folder handle, sync timestamps) --------------------

export async function getMeta(key) {
  const db = await openDb();
  const tx = db.transaction(STORE_META, "readonly");
  const rec = await reqPromise(tx.objectStore(STORE_META).get(key));
  return rec ? rec.value : null;
}

export async function setMeta(key, value) {
  const db = await openDb();
  const tx = db.transaction(STORE_META, "readwrite");
  tx.objectStore(STORE_META).put({ key, value });
  await txDone(tx);
}

// -------------------- Deletion Tombstones --------------------

const TOMBSTONES_KEY = "tombstones";
const TOMBSTONE_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000; // 180 days

export async function getTombstones() {
  const raw = await getMeta(TOMBSTONES_KEY);
  return {
    collections: (raw && raw.collections) || {},
    items: (raw && raw.items) || {}
  };
}

export async function recordTombstone(kind, id, ts = Date.now()) {
  if (!id || (kind !== "collections" && kind !== "items")) return;
  const t = await getTombstones();
  t[kind][id] = Math.max(t[kind][id] || 0, ts);
  await setMeta(TOMBSTONES_KEY, t);
}

export async function saveTombstones(tombstones) {
  const cutoff = Date.now() - TOMBSTONE_MAX_AGE_MS;
  const prune = (map) => {
    const out = {};
    for (const [id, ts] of Object.entries(map || {})) {
      if (typeof ts === "number" && ts >= cutoff) out[id] = ts;
    }
    return out;
  };
  const cleaned = {
    collections: prune(tombstones && tombstones.collections),
    items: prune(tombstones && tombstones.items)
  };
  await setMeta(TOMBSTONES_KEY, cleaned);
  return cleaned;
}

export async function removeCollectionRaw(collectionId) {
  const db = await openDb();
  const tx = db.transaction([STORE_COLLECTIONS], "readwrite");
  tx.objectStore(STORE_COLLECTIONS).delete(collectionId);
  await txDone(tx);
}

export async function removeItemRaw(itemId) {
  const db = await openDb();
  const tx = db.transaction([STORE_ITEMS, STORE_THUMBS], "readwrite");
  tx.objectStore(STORE_ITEMS).delete(itemId);
  tx.objectStore(STORE_THUMBS).delete(itemId);
  await txDone(tx);
}
