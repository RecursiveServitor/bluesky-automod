// Streams carry replaceable snapshots. A slow or disconnected tab can always
// reconnect for the current state without retaining a queue of prior events.
export function accountEvents(store, snapshot) {
  const groups = new Map();
  let closed = false;

  function remove(client) {
    const { group, browser, response } = client;
    if (!group.clients.delete(client)) return;
    if (!group.clients.size) {
      clearTimeout(group.pending);
      clearInterval(group.heartbeat);
      groups.delete(browser.did);
    }
    response.end();
  }

  function send(client, frame) {
    const { browser, response } = client;
    try {
      if (response.destroyed || !store.browserActive(browser)) return remove(client);
      if (response.writableNeedDrain) return remove(client);
      response.write(frame);
    } catch {
      remove(client);
    }
  }

  function broadcast(group, frame) {
    for (const client of group.clients) send(client, frame);
  }

  function frame(did, refresh) {
    return 'data: ' + JSON.stringify({ ...snapshot(did), refresh }) + '\n\n';
  }

  function publish(did, refresh = true) {
    const group = groups.get(did);
    if (!group) return;
    clearTimeout(group.pending);
    group.pending = undefined;
    try {
      broadcast(group, frame(did, refresh));
    } catch {
      // A failed status read must never interrupt a block operation.
      for (const client of group.clients) remove(client);
    }
  }

  return {
    subscribe(browser, response) {
      if (closed) return response.writeHead(503).end();
      const { did } = browser;
      const initial = frame(did, true);
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      let group = groups.get(did);
      if (!group) {
        group = { clients: new Set() };
        group.heartbeat = setInterval(() => broadcast(group, ': keepalive\n\n'), 15000).unref();
        groups.set(did, group);
      }
      const client = { browser, response, group };
      group.clients.add(client);
      response.once('close', () => remove(client));
      response.once('error', () => remove(client));
      send(client, 'retry: 1000\n' + initial);
    },
    progress(did) {
      const group = groups.get(did);
      if (group && !group.pending) group.pending = setTimeout(() => publish(did, false), 250).unref();
    },
    publish,
    revoke(browser) {
      for (const client of groups.get(browser?.did)?.clients ?? []) {
        if (client.browser.id === browser.id) remove(client);
      }
    },
    close() {
      closed = true;
      for (const group of groups.values()) for (const client of group.clients) remove(client);
    },
  };
}
