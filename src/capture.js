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

        return {
          url: location.href,
          title: (ogTitle || document.title || location.href).trim(),
          favicon: resolveUrl(iconHref),
          thumbnailUrl: candidates[0]?.url || "",
          candidateImages: candidates.slice(0, 12).map((c) => c.url)
        };
      }
    });

    return result || fallback;
  } catch {
    return fallback;
  }
}

export async function fetchImageBlob(url) {
  if (!url || !/^https?:/i.test(url)) return null;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.type.startsWith("image/") || blob.size === 0 || blob.size > 8 * 1024 * 1024) {
      return null;
    }
    return blob;
  } catch {
    return null;
  }
}
