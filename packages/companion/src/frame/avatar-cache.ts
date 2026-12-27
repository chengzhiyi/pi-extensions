import type { AvatarPackManifest } from "../contract/types.ts";

export interface CachedAvatarEntry {
  path: string;
  hash: string;
  manifest?: AvatarPackManifest;
  buffer: ArrayBuffer;
}

export interface AvatarCacheStore {
  read(): Promise<CachedAvatarEntry | null>;
  write(entry: CachedAvatarEntry): Promise<void>;
  clear(): Promise<void>;
}

const DB_NAME = "pi-companion-avatar-cache";
const STORE_NAME = "avatars";
const ACTIVE_KEY = "active";

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export function createIndexedDbAvatarCache(): AvatarCacheStore {
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  const getDb = () => {
    if (!dbPromise) dbPromise = openCacheDb();
    return dbPromise;
  };

  return {
    async read(): Promise<CachedAvatarEntry | null> {
      const db = await getDb();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readonly");
          const req = tx.objectStore(STORE_NAME).get(ACTIVE_KEY);
          req.onsuccess = () => {
            const val = req.result as Partial<CachedAvatarEntry> | undefined;
            if (
              val &&
              typeof val.path === "string" &&
              typeof val.hash === "string" &&
              val.buffer instanceof ArrayBuffer &&
              val.buffer.byteLength > 0
            ) {
              resolve({
                path: val.path,
                hash: val.hash,
                ...(val.manifest ? { manifest: val.manifest } : {}),
                buffer: val.buffer,
              });
              return;
            }
            resolve(null);
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    },
    async write(entry: CachedAvatarEntry): Promise<void> {
      const db = await getDb();
      if (!db) return;
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).put(
            {
              path: entry.path,
              hash: entry.hash,
              ...(entry.manifest ? { manifest: entry.manifest } : {}),
              buffer: entry.buffer,
            },
            ACTIVE_KEY,
          );
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    },
    async clear(): Promise<void> {
      const db = await getDb();
      if (!db) return;
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).delete(ACTIVE_KEY);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    },
  };
}
