import { deserialize, serialize } from 'node:v8';

// Keep one stable public block inventory per account in this worker.
// Serialized copies bound retained bytes and isolate concurrent readers.
export function inventoryCache(maxBytes = 32 * 1024 * 1024, maxAccounts = 16) {
  const entries = new Map();
  let bytes = 0;
  function drop(did) {
    const entry = entries.get(did);
    if (!entry) return;
    bytes -= entry.data.length;
    entries.delete(did);
  }
  return {
    drop,
    get(did, origin, commit) {
      const entry = entries.get(did);
      if (!entry || entry.commit !== commit || entry.origin !== origin) return;
      entries.delete(did);
      entries.set(did, entry);
      return deserialize(entry.data);
    },
    put(did, origin, snapshot) {
      drop(did);
      // Avoid serializing very large inventories just to discard them.
      if (snapshot.records.size > 100_000 || maxAccounts < 1) return;
      const data = serialize(snapshot);
      if (data.length > maxBytes) return;
      while (entries.size >= maxAccounts || bytes + data.length > maxBytes) {
        drop(entries.keys().next().value);
      }
      entries.set(did, { origin, commit: snapshot.commit, data });
      bytes += data.length;
    },
  };
}
