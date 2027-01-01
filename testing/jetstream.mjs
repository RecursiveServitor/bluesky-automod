// Optional, read-only experiment. Filter in memory. Never send watched
// post URIs to Jetstream, store actors, or dispatch moderation actions.
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';

const [seconds = '30', ...posts] = process.argv.slice(2);
if (!Number.isSafeInteger(Number(seconds)) || Number(seconds) < 1 ||
    posts.some(uri => !/^at:\/\/did:[^/]+\/app\.bsky\.feed\.post\/[^/]+$/.test(uri))) {
  throw new Error('Usage: node testing/jetstream.mjs [seconds] [AT_POST_URI ...]');
}
const watched = new Set(posts);
const endpoint = new URL('wss://jetstream.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents');
endpoint.searchParams.set('kinds', 'commit');
endpoint.searchParams.set('collections', 'app.bsky.feed.like');
const socket = new WebSocket(endpoint, 'xrpc.v1.json');
let messages = 0, bytes = 0, matches = 0, deletes = 0;
const changed = new Set();
const closed = new AbortController();
socket.onclose = socket.onerror = () => closed.abort(new Error('Jetstream disconnected before the sample finished.'));
socket.onmessage = ({ data }) => {
  messages++;
  bytes += Buffer.byteLength(data);
  const event = JSON.parse(data).payload;
  if (event?.collection !== 'app.bsky.feed.like') return;
  if (event.operation === 'delete') deletes++;
  const post = event.record?.subject?.uri;
  if (watched.has(post)) {
    matches++;
    changed.add(post);
  }
};
try {
  await once(socket, 'open', { signal: AbortSignal.any([closed.signal, AbortSignal.timeout(15000)]) });
  const start = performance.now();
  await wait(Number(seconds) * 1000, undefined, { signal: closed.signal });
  const durationMs = Math.round(performance.now() - start);
  console.log(JSON.stringify({ durationMs, messages, bytes, deletes, watchedPosts: watched.size,
    matches, changedPosts: changed.size, projectedJsonGBPerDay: +(bytes * 86400 / durationMs / 1e6).toFixed(2) }));
} finally {
  socket.close();
}
