import type {
  ModelPoolConfig,
  PoolEventLogItem,
  QuotaRecord,
  StoredProjectRecord,
} from '../types/modelPool.ts';

const DB_NAME = 'autocut-studio-db';
const DB_VERSION = 2;

const STORE_PROJECTS = 'projects';
const STORE_MODEL_POOL = 'modelPool';
const STORE_QUOTA = 'quotaStates';
const STORE_EVENTS = 'eventLogs';

// Memory fallback when IndexedDB is unavailable (e.g., unit tests or restricted storage)
const memoryProjects = new Map<string, StoredProjectRecord>();
let memoryPool: ModelPoolConfig | null = null;
const memoryQuota = new Map<string, QuotaRecord>();
let memoryEvents: PoolEventLogItem[] = [];

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
          db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_MODEL_POOL)) {
          db.createObjectStore(STORE_MODEL_POOL);
        }
        if (!db.objectStoreNames.contains(STORE_QUOTA)) {
          db.createObjectStore(STORE_QUOTA, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_EVENTS)) {
          db.createObjectStore(STORE_EVENTS);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveModelPoolConfig(config: ModelPoolConfig): Promise<void> {
  memoryPool = config;
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_MODEL_POOL, 'readwrite');
    tx.objectStore(STORE_MODEL_POOL).put(config, 'default');
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function loadModelPoolConfig(): Promise<ModelPoolConfig | null> {
  const db = await openDb();
  if (!db) return memoryPool;
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_MODEL_POOL, 'readonly');
    const req = tx.objectStore(STORE_MODEL_POOL).get('default');
    req.onsuccess = () => resolve((req.result as ModelPoolConfig | undefined) ?? memoryPool);
    req.onerror = () => resolve(memoryPool);
  });
}

export async function saveQuotaMap(map: Record<string, QuotaRecord>): Promise<void> {
  memoryQuota.clear();
  for (const [k, v] of Object.entries(map)) {
    memoryQuota.set(k, v);
  }
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_QUOTA, 'readwrite');
    const store = tx.objectStore(STORE_QUOTA);
    store.clear();
    for (const rec of Object.values(map)) {
      store.put(rec);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function loadQuotaMap(): Promise<Record<string, QuotaRecord>> {
  const db = await openDb();
  if (!db) {
    return Object.fromEntries(memoryQuota.entries());
  }
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_QUOTA, 'readonly');
    const req = tx.objectStore(STORE_QUOTA).getAll();
    req.onsuccess = () => {
      const items = (req.result as QuotaRecord[] | undefined) ?? [];
      const map: Record<string, QuotaRecord> = {};
      for (const item of items) {
        map[item.key] = item;
      }
      resolve(map);
    };
    req.onerror = () => resolve({});
  });
}

export async function savePoolEvents(events: PoolEventLogItem[]): Promise<void> {
  const capped = events.slice(0, 150);
  memoryEvents = capped;
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_EVENTS, 'readwrite');
    tx.objectStore(STORE_EVENTS).put(capped, 'logs');
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function loadPoolEvents(): Promise<PoolEventLogItem[]> {
  const db = await openDb();
  if (!db) return memoryEvents;
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_EVENTS, 'readonly');
    const req = tx.objectStore(STORE_EVENTS).get('logs');
    req.onsuccess = () => resolve((req.result as PoolEventLogItem[] | undefined) ?? memoryEvents);
    req.onerror = () => resolve(memoryEvents);
  });
}

export async function saveProjectRecord(project: StoredProjectRecord): Promise<void> {
  memoryProjects.set(project.id, project);
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_PROJECTS, 'readwrite');
    tx.objectStore(STORE_PROJECTS).put(project);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function loadAllProjects(): Promise<StoredProjectRecord[]> {
  const db = await openDb();
  if (!db) return Array.from(memoryProjects.values());
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_PROJECTS, 'readonly');
    const req = tx.objectStore(STORE_PROJECTS).getAll();
    req.onsuccess = () => {
      const rows = (req.result as StoredProjectRecord[] | undefined) ?? [];
      rows.sort((a, b) => b.updatedAt - a.updatedAt);
      resolve(rows);
    };
    req.onerror = () => resolve([]);
  });
}

export async function deleteProjectRecord(projectId: string): Promise<void> {
  memoryProjects.delete(projectId);
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_PROJECTS, 'readwrite');
    tx.objectStore(STORE_PROJECTS).delete(projectId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}
