import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CREDS_ROW_KEY = '__creds__';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS creds (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signal_keys (
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (type, id)
);
CREATE INDEX IF NOT EXISTS signal_keys_type_idx ON signal_keys(type);
`;

export function createSqliteAuthState({ dbPath, baileys }) {
  if (!dbPath) {
    throw new Error('dbPath is required for createSqliteAuthState');
  }
  const { initAuthCreds, BufferJSON, proto } = baileys || {};
  if (typeof initAuthCreds !== 'function' || !BufferJSON) {
    throw new Error('baileys module with initAuthCreds and BufferJSON is required');
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);

  const stmts = {
    credsSelect: db.prepare('SELECT value FROM creds WHERE key = ?'),
    credsUpsert: db.prepare(
      'INSERT INTO creds (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ),
    credsClear: db.prepare('DELETE FROM creds'),
    keySelect: db.prepare('SELECT value FROM signal_keys WHERE type = ? AND id = ?'),
    keyUpsert: db.prepare(
      'INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value'
    ),
    keyDelete: db.prepare('DELETE FROM signal_keys WHERE type = ? AND id = ?'),
    keyList: db.prepare('SELECT id, value FROM signal_keys WHERE type = ?'),
    keyListIds: db.prepare('SELECT id FROM signal_keys WHERE type = ?'),
    keysClear: db.prepare('DELETE FROM signal_keys')
  };

  function loadCreds() {
    const row = stmts.credsSelect.get(CREDS_ROW_KEY);
    if (!row) return initAuthCreds();
    return JSON.parse(row.value, BufferJSON.reviver);
  }

  function hydrateKey(type, rawJson) {
    let value = JSON.parse(rawJson, BufferJSON.reviver);
    if (type === 'app-state-sync-key' && value && proto?.Message?.AppStateSyncKeyData?.fromObject) {
      value = proto.Message.AppStateSyncKeyData.fromObject(value);
    }
    return value;
  }

  const state = {
    creds: loadCreds(),
    keys: {
      async get(type, ids) {
        const out = {};
        for (const id of ids) {
          const row = stmts.keySelect.get(type, id);
          if (!row) continue;
          out[id] = hydrateKey(type, row.value);
        }
        return out;
      },
      async set(data) {
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const category in data) {
            const bucket = data[category];
            if (!bucket) continue;
            for (const id in bucket) {
              const value = bucket[id];
              if (value == null) {
                stmts.keyDelete.run(category, id);
              } else {
                stmts.keyUpsert.run(category, id, JSON.stringify(value, BufferJSON.replacer));
              }
            }
          }
          db.exec('COMMIT');
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // Ignore rollback errors after failed transaction
          }
          throw err;
        }
      },
      async clear() {
        stmts.keysClear.run();
      },
      async *list(type) {
        for (const row of stmts.keyList.all(type)) {
          yield [row.id, hydrateKey(type, row.value)];
        }
      },
      async *listIds(type) {
        for (const row of stmts.keyListIds.all(type)) {
          yield row.id;
        }
      }
    }
  };

  async function saveCreds() {
    stmts.credsUpsert.run(CREDS_ROW_KEY, JSON.stringify(state.creds, BufferJSON.replacer));
  }

  async function clear() {
    db.exec('BEGIN IMMEDIATE');
    try {
      stmts.credsClear.run();
      stmts.keysClear.run();
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors
      }
      throw err;
    }
    state.creds = initAuthCreds();
  }

  function close() {
    try {
      db.close();
    } catch {
      // Already closed
    }
  }

  return { state, saveCreds, clear, close };
}
