// Lightweight registry for in-memory GET /api/packages response caches so admin CRUD
// and pricing updates invalidate every active service instance without circular imports.
const activeCaches = new Set();

export function registerPackagesCache(cacheMap) {
  activeCaches.add(cacheMap);
  return cacheMap;
}

export function invalidatePackagesCache() {
  for (const cacheMap of activeCaches) {
    cacheMap.clear();
  }
}
