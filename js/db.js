/**
 * 纯本地 IndexedDB 数据库封装
 * 所有支出、退款及设置均保存在用户设备本地，零网络同步。
 */

const DB_NAME = 'RainaLedgerDB';
const DB_VERSION = 1;
const STORE_RECORDS = 'records';
const STORE_SETTINGS = 'settings';
const LS_FALLBACK_KEY = 'raina_ledger_records_backup_v1';

let dbInstance = null;

function saveFallback(records) {
  try {
    localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(records));
  } catch {
    // 忽略容量限制
  }
}

function loadFallback() {
  try {
    const raw = localStorage.getItem(LS_FALLBACK_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function openDB() {
  if (dbInstance) {
    return Promise.resolve(dbInstance);
  }
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_RECORDS)) {
        const store = db.createObjectStore(STORE_RECORDS, { keyPath: 'id' });
        store.createIndex('timestamp', 'timestamp', { unique: false });
        store.createIndex('date', 'date', { unique: false });
        store.createIndex('type', 'type', { unique: false });
        store.createIndex('tradeNo', 'tradeNo', { unique: false });
        store.createIndex('dedupKey', 'dedupKey', { unique: true });
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
      }
    };
    req.onsuccess = (event) => {
      dbInstance = event.target.result;
      resolve(dbInstance);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function getAllRecords() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_RECORDS, 'readonly');
    const store = tx.objectStore(STORE_RECORDS);
    const req = store.getAll();
    req.onsuccess = () => {
      let list = req.result || [];
      if (list.length === 0) {
        const fb = loadFallback();
        if (fb.length > 0) {
          list = fb;
        }
      } else {
        saveFallback(list);
      }
      list.sort((a, b) => b.timestamp - a.timestamp);
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function putRecord(record) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_RECORDS, 'readwrite');
    const store = tx.objectStore(STORE_RECORDS);
    const req = store.put(record);
    req.onsuccess = () => {
      const fb = loadFallback().filter((r) => r.id !== record.id);
      fb.push(record);
      saveFallback(fb);
      resolve(record);
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * 批量插入记录，自动根据 dedupKey 去重
 * @param {Array} records
 * @returns {Promise<{ inserted: number, skipped: number }>}
 */
export async function bulkInsertWithDedup(records) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_RECORDS, 'readwrite');
    const store = tx.objectStore(STORE_RECORDS);
    const dedupIndex = store.index('dedupKey');

    let inserted = 0;
    let skipped = 0;
    const batchSeen = new Set();

    for (const rec of records) {
      if (batchSeen.has(rec.dedupKey)) {
        skipped += 1;
        continue;
      }
      batchSeen.add(rec.dedupKey);

      const checkReq = dedupIndex.get(rec.dedupKey);
      checkReq.onsuccess = () => {
        if (checkReq.result) {
          skipped += 1;
        } else {
          store.add(rec);
          inserted += 1;
        }
      };
    }

    tx.oncomplete = () => {
      const fb = loadFallback();
      const seen = new Set(fb.map((r) => r.dedupKey));
      for (const rec of records) {
        if (!seen.has(rec.dedupKey)) {
          fb.push(rec);
          seen.add(rec.dedupKey);
        }
      }
      saveFallback(fb);
      resolve({ inserted, skipped });
    };
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteRecord(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_RECORDS, 'readwrite');
    const store = tx.objectStore(STORE_RECORDS);
    const req = store.delete(id);
    req.onsuccess = () => {
      saveFallback(loadFallback().filter((r) => r.id !== id));
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
}

export async function clearAllRecords() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_RECORDS, 'readwrite');
    const store = tx.objectStore(STORE_RECORDS);
    const req = store.clear();
    req.onsuccess = () => {
      saveFallback([]);
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
}

export async function getSetting(key, defaultValue = null) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SETTINGS, 'readonly');
    const store = tx.objectStore(STORE_SETTINGS);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result ? req.result.value : defaultValue);
    req.onerror = () => reject(req.error);
  });
}

export async function setSetting(key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SETTINGS, 'readwrite');
    const store = tx.objectStore(STORE_SETTINGS);
    const req = store.put({ key, value });
    req.onsuccess = () => resolve(value);
    req.onerror = () => reject(req.error);
  });
}
