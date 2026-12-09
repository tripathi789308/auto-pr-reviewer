/* Browser database (IndexedDB) for everything the app keeps:
 *   tasks      – every MR you've been asked to review (metadata, done flag, Jira links)
 *   reviews    – every AI review result, one per MR head commit (history kept for stats)
 *   summaries  – short "ticket wants / MR does" summaries
 *   cache      – diffs, GitLab comments and ticket details, with a timestamp
 *   meta       – small key/value settings (last sync, etc.)
 */
const DB = (() => {
  const NAME = 'auto-pr-reviewer';
  const VERSION = 1;
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('tasks')) db.createObjectStore('tasks', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('reviews')) {
          const s = db.createObjectStore('reviews', { keyPath: 'id' }); // `${key}@${sha}`
          s.createIndex('key', 'key');
          s.createIndex('finishedAt', 'finishedAt');
        }
        if (!db.objectStoreNames.contains('summaries')) db.createObjectStore('summaries', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }

  const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

  async function tx(stores, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      let out;
      Promise.resolve(fn(t)).then((v) => (out = v), reject);
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  return {
    get: (store, key) => tx([store], 'readonly', (t) => wrap(t.objectStore(store).get(key))),
    all: (store) => tx([store], 'readonly', (t) => wrap(t.objectStore(store).getAll())),
    put: (store, value) => tx([store], 'readwrite', (t) => wrap(t.objectStore(store).put(value))),
    putMany: (store, values) => tx([store], 'readwrite', (t) => Promise.all(values.map((v) => wrap(t.objectStore(store).put(v))))),
    del: (store, key) => tx([store], 'readwrite', (t) => wrap(t.objectStore(store).delete(key))),
    reviewsFor: (key) => tx(['reviews'], 'readonly', (t) => wrap(t.objectStore('reviews').index('key').getAll(key))),

    async cached(id, maxAgeMs, fetcher) {
      const hit = await this.get('cache', id).catch(() => null);
      if (hit && Date.now() - hit.at < maxAgeMs) return hit.value;
      try {
        const value = await fetcher();
        await this.put('cache', { id, at: Date.now(), value }).catch(() => {});
        return value;
      } catch (e) {
        if (hit) return hit.value; // offline / GitLab down → stale copy is better than nothing
        throw e;
      }
    },

    async pruneCache(maxAgeMs) {
      const rows = await this.all('cache');
      const old = rows.filter((r) => Date.now() - r.at > maxAgeMs).map((r) => r.id);
      if (old.length) await tx(['cache'], 'readwrite', (t) => Promise.all(old.map((id) => wrap(t.objectStore('cache').delete(id)))));
    },

    async exportAll() {
      const out = {};
      for (const s of ['tasks', 'reviews', 'summaries', 'meta']) out[s] = await this.all(s);
      return out;
    },
  };
})();
