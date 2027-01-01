/**
 * Extracts title, favicon, and best thumbnail candidates from a browser tab.
 * Checks og:image, twitter:image, JSON-LD Recipe/Product images, and large visible <img> elements.
 */
export async function captureTab(tab) {
  const fallback = {
    url: tab.url || "",
    title: tab.title || tab.url || "Untitled",
    favicon: tab.favIconUrl || "",
    thumbnailUrl: "",
    candidateImages: []
  };

  if (!tab.id || !/^https?:/i.test(tab.url || "")) {
    return fallback;
  }

  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const resolveUrl = (raw) => {
          if (!raw || typeof raw !== "string") return "";
          if (raw.startsWith("data:")) return "";
          try {
            return new URL(raw, location.href).href;
          } catch {
            return "";
          }
        };

        const seen = new Set();
        const candidates = [];
        const pushImg = (raw, priority = 0) => {
          const url = resolveUrl(raw);
          if (!url || seen.has(url)) return;
          seen.add(url);
          candidates.push({ url, priority });
        };

        // 1. Open Graph / Twitter meta tags (best for recipes & store pages)
        const metaSelectors = [
          ['meta[property="og:image:secure_url"]', 100],
          ['meta[property="og:image"]', 98],
          ['meta[name="twitter:image:src"]', 92],
          ['meta[name="twitter:image"]', 90],
          ['link[rel="image_src"]', 80]
        ];
        for (const [sel, score] of metaSelectors) {
          document.querySelectorAll(sel).forEach((el) => {
            pushImg(el.getAttribute("content") || el.getAttribute("href"), score);
          });
        }

        // 2. JSON-LD schema.org images (Recipe, Product, Article, etc.)
        const collectLdImages = (node) => {
          if (!node) return;
          if (Array.isArray(node)) {
            node.forEach(collectLdImages);
            return;
          }
          if (typeof node === "object") {
            if (node.image) {
              if (typeof node.image === "string") pushImg(node.image, 95);
              else if (Array.isArray(node.image)) {
                node.image.forEach((img) => {
                  pushImg(typeof img === "string" ? img : img && img.url, 94);
                });
              } else if (node.image.url) {
                pushImg(node.image.url, 94);
              }
            }
            if (node["@graph"]) collectLdImages(node["@graph"]);
          }
        };
        document.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
          try {
            collectLdImages(JSON.parse(s.textContent));
          } catch {
            // Ignore invalid JSON-LD blocks.
          }
        });

        // 3. Large visible page images as fallback & manual picker choices
        const imgs = Array.from(document.querySelectorAll("img"))
          .map((img) => {
            const rect = img.getBoundingClientRect();
            const w = Math.max(img.naturalWidth || 0, rect.width || 0);
            const h = Math.max(img.naturalHeight || 0, rect.height || 0);
            const area = w * h;
            return {
              src: img.currentSrc || img.getAttribute("src") || img.getAttribute("data-src") || "",
              w,
              h,
              area
            };
          })
          .filter((x) => x.src && x.w >= 160 && x.h >= 120)
          .sort((a, b) => b.area - a.area)
          .slice(0, 12);

        for (const img of imgs) {
          pushImg(img.src, 50 + Math.min(30, img.area / 20000));
        }

        candidates.sort((a, b) => b.priority - a.priority);
        const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute("content");
        const iconHref =
          document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href") ||
          document.querySelector('link[rel*="icon"]')?.getAttribute("href") ||
          "/favicon.ico";

        // Attempt to snapshot the best visible image directly inside the page context
        // (bypasses hotlink Referer blocks because the page already loaded it).
        const trySnapshotFromDom = async (targetUrl) => {
          if (!targetUrl) return "";
          const matchImg = Array.from(document.querySelectorAll("img")).find(
            (el) => (el.currentSrc || el.src) === targetUrl && el.complete && el.naturalWidth > 0
          );
          if (matchImg) {
            try {
              const maxW = 480;
              const scale = matchImg.naturalWidth > maxW ? maxW / matchImg.naturalWidth : 1;
              const canvas = document.createElement("canvas");
              canvas.width = Math.max(1, Math.round(matchImg.naturalWidth * scale));
              canvas.height = Math.max(1, Math.round(matchImg.naturalHeight * scale));
              const ctx = canvas.getContext("2d");
              ctx.drawImage(matchImg, 0, 0, canvas.width, canvas.height);
              return canvas.toDataURL("image/jpeg", 0.85);
            } catch {
              // Tainted canvas (cross-origin without CORS) — fall through to same-page fetch.
            }
          }
          try {
            const res = await fetch(targetUrl, { credentials: "omit", referrerPolicy: "no-referrer" });
            if (!res.ok) return "";
            const blob = await res.blob();
            if (!blob.type.startsWith("image/") || blob.size === 0 || blob.size > 4 * 1024 * 1024) return "";
            return await new Promise((resolve) => {
              const fr = new FileReader();
              fr.onload = () => resolve(typeof fr.result === "string" ? fr.result : "");
              fr.onerror = () => resolve("");
              fr.readAsDataURL(blob);
            });
          } catch {
            return "";
          }
        };

        const bestUrl = candidates[0]?.url || "";
        return trySnapshotFromDom(bestUrl).then((thumbnailDataUrl) => ({
          url: location.href,
          title: (ogTitle || document.title || location.href).trim(),
          favicon: resolveUrl(iconHref),
          thumbnailUrl: bestUrl,
          thumbnailDataUrl,
          candidateImages: candidates.slice(0, 12).map((c) => c.url)
        }));
      }
    });

    return result || fallback;
  } catch {
    return fallback;
  }
}

export async function fetchImageBlob(url, pageUrl = "") {
  if (!url || !/^https?:/i.test(url)) return null;
  try {
    const res = await fetch(url, { referrerPolicy: "no-referrer" });
    if (res.ok) {
      const blob = await res.blob();
      if (blob.type.startsWith("image/") && blob.size > 0 && blob.size < 8 * 1024 * 1024) {
        return blob;
      }
    }
  } catch {
    // Fall through to Referer-aware background fetch.
  }

  // Fallback: ask background worker to fetch with the source page's Referer header
  // (bypasses hotlink protection on sites like MangaNato, FanFox, etc.).
  if (pageUrl) {
    try {
      const reply = await chrome.runtime.sendMessage({
        type: "GMC_FETCH_IMAGE",
        imageUrl: url,
        pageUrl
      });
      if (reply && reply.ok && reply.dataUrl) {
        return await dataUrlToBlob(reply.dataUrl);
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function dataUrlToBlob(dataUrl) {
  if (!dataUrl || !dataUrl.startsWith("data:image/")) return null;
  try {
    const res = await fetch(dataUrl);
    return await res.blob();
  } catch {
    return null;
  }
}

/**
 * Resizes large uploaded/fetched image blobs to a compact thumbnail (default max 480px)
 * so IndexedDB and OneDrive sync folders stay small and fast.
 */
export async function resizeImageBlob(blob, maxDim = 480, quality = 0.85) {
  if (!blob || !blob.type || !blob.type.startsWith("image/")) return blob;
  // Skip tiny images (< 35 KB) and animated GIFs to avoid unnecessary re-encoding.
  if (blob.type === "image/gif" || blob.size < 35 * 1024) return blob;
  try {
    const bitmap = await createImageBitmap(blob);
    const { width, height } = bitmap;
    const scale = Math.max(width, height) > maxDim ? maxDim / Math.max(width, height) : 1;
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    bitmap.close();

    const outBlob = await new Promise((resolve) =>
      canvas.toBlob((b) => resolve(b), "image/webp", quality)
    );
    return outBlob && outBlob.size < blob.size ? outBlob : blob;
  } catch {
    return blob;
  }
}
