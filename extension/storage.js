// Runs in extension pages and the background worker only. Never packaged into inline.js.
export async function deviceStorage(local) {
  if (typeof local.setAccessLevel === 'function') {
    await local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    return local;
  }
  // An extension page's IndexedDB belongs to the extension origin. A script running
  // on bsky.app has the website's IndexedDB instead. Keep the legacy copy only
  // until the migration transaction commits.
  const access = async (mode, work) => new Promise((resolve, reject) => {
    const request = indexedDB.open('automod', 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => request.result.createObjectStore('private');
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction('private', mode);
        const result = work(tx.objectStore('private'));
        tx.oncomplete = () => resolve(result.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
  const { device } = await local.get('device');
  if (device) {
    await access('readwrite', store => {
      const read = store.get('device');
      read.onsuccess = () => { if (read.result === undefined) store.put(device, 'device'); };
      return read;
    });
    await local.remove('device');
  }
  return {
    get: async () => ({ device: await access('readonly', store => store.get('device')) }),
    set: ({ device }) => access('readwrite', store => store.put(device, 'device')),
    remove: () => access('readwrite', store => store.put(null, 'device')),
  };
}
