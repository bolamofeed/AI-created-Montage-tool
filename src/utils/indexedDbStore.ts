import type { LevelEnvelope, LevelEnvelopeSource } from '../types/edl.ts';
import type {
  ModelPoolConfig,
  PoolEventLogItem,
  QuotaRecord,
  StoredProjectRecord,
} from '../types/modelPool.ts';

const DB_NAME = 'autocut-studio-db';
const DB_VERSION = 3;

const STORE_PROJECTS = 'projects';
const STORE_MODEL_POOL = 'modelPool';
const STORE_QUOTA = 'quotaStates';
const STORE_EVENTS = 'eventLogs';
const STORE_ENVELOPES = 'levelEnvelopes';

const ENVELOPE_BLOCK_SEC = 300; // 5-minute blocks

interface StoredEnvelopeMeta {
  key: string;
  projectId: string;
  hopSec: number;
  startTime: number;
  totalSamples: number;
  blockSamples: number;
  blockCount: number;
  source: LevelEnvelopeSource;
  duration?: number;
  detectedSilences?: Array<{ start: number; end: number }>;
  updatedAt: number;
}

interface StoredEnvelopeBlock {
  key: string;
  projectId: string;
  blockIndex: number;
  samples: Float32Array;
}

// Memory fallback when IndexedDB is unavailable (e.g., unit tests or restricted storage)
const memoryProjects = new Map<string, StoredProjectRecord>();
const memoryEnvelopes = new Map<string, LevelEnvelope>();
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
        if (!db.objectStoreNames.contains(STORE_ENVELOPES)) {
          db.createObjectStore(STORE_ENVELOPES, { keyPath: 'key' });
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

export async function saveProjectEnvelope(
  projectId: string,
  envelope: LevelEnvelope
): Promise<void> {
  memoryEnvelopes.set(projectId, envelope);
  const db = await openDb();
  if (!db) return;

  const blockSamples = Math.max(100, Math.round(ENVELOPE_BLOCK_SEC / Math.max(0.001, envelope.hopSec)));
  const totalSamples = envelope.levelsDb.length;
  const blockCount = Math.max(1, Math.ceil(totalSamples / blockSamples));

  const meta: StoredEnvelopeMeta = {
    key: `${projectId}::meta`,
    projectId,
    hopSec: envelope.hopSec,
    startTime: envelope.startTime,
    totalSamples,
    blockSamples,
    blockCount,
    source: envelope.source,
    duration: envelope.duration,
    detectedSilences: envelope.detectedSilences,
    updatedAt: Date.now(),
  };

  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_ENVELOPES, 'readwrite');
    const store = tx.objectStore(STORE_ENVELOPES);
    store.put(meta);
    for (let b = 0; b < blockCount; b += 1) {
      const start = b * blockSamples;
      const end = Math.min(totalSamples, start + blockSamples);
      const block: StoredEnvelopeBlock = {
        key: `${projectId}::block::${b}`,
        projectId,
        blockIndex: b,
        samples: envelope.levelsDb.slice(start, end),
      };
      store.put(block);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function loadProjectEnvelope(projectId: string): Promise<LevelEnvelope | null> {
  const mem = memoryEnvelopes.get(projectId);
  const db = await openDb();
  if (!db) return mem ?? null;

  return new Promise((resolve) => {
    const tx = db.transaction(STORE_ENVELOPES, 'readonly');
    const store = tx.objectStore(STORE_ENVELOPES);
    const metaReq = store.get(`${projectId}::meta`);
    metaReq.onerror = () => resolve(mem ?? null);
    metaReq.onsuccess = () => {
      const meta = metaReq.result as StoredEnvelopeMeta | undefined;
      if (!meta) {
        resolve(mem ?? null);
        return;
      }
      const levelsDb = new Float32Array(meta.totalSamples);
      if (meta.blockCount === 0 || meta.totalSamples === 0) {
        resolve({
          hopSec: meta.hopSec,
          startTime: meta.startTime,
          levelsDb,
          source: meta.source,
          duration: meta.duration,
          detectedSilences: meta.detectedSilences,
        });
        return;
      }

      let remaining = meta.blockCount;
      for (let b = 0; b < meta.blockCount; b += 1) {
        const blockReq = store.get(`${projectId}::block::${b}`);
        blockReq.onsuccess = () => {
          const blk = blockReq.result as StoredEnvelopeBlock | undefined;
          if (blk?.samples) {
            const offset = b * meta.blockSamples;
            const view =
              blk.samples instanceof Float32Array
                ? blk.samples
                : new Float32Array(blk.samples);
            levelsDb.set(view.subarray(0, Math.max(0, meta.totalSamples - offset)), offset);
          }
          remaining -= 1;
          if (remaining === 0) {
            resolve({
              hopSec: meta.hopSec,
              startTime: meta.startTime,
              levelsDb,
              source: meta.source,
              duration: meta.duration,
              detectedSilences: meta.detectedSilences,
            });
          }
        };
        blockReq.onerror = () => {
          remaining -= 1;
          if (remaining === 0) {
            resolve(mem ?? null);
          }
        };
      }
    };
  });
}

export async function deleteProjectEnvelope(projectId: string): Promise<void> {
  memoryEnvelopes.delete(projectId);
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_ENVELOPES, 'readwrite');
    const store = tx.objectStore(STORE_ENVELOPES);
    const metaReq = store.get(`${projectId}::meta`);
    metaReq.onsuccess = () => {
      const meta = metaReq.result as StoredEnvelopeMeta | undefined;
      store.delete(`${projectId}::meta`);
      const count = meta?.blockCount ?? 30;
      for (let b = 0; b < count; b += 1) {
        store.delete(`${projectId}::block::${b}`);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}
