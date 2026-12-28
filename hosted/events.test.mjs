import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { accountEvents } from './events.mjs';

function response() {
  const res = new EventEmitter();
  res.frames = [];
  res.writeHead = status => { res.status = status; return res; };
  res.write = data => res.frames.push(data);
  res.end = () => { res.ended = true; };
  return res;
}

test('stream coalesces rapid progress, flushes completion and prunes idle sessions', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const session = { id: 'tab', did: 'did:plc:a' };
  const other = { ...session, id: 'other' };
  const active = new Set([session, other]);
  let value = 0, reads = 0;
  const events = accountEvents({ browserActive: browser => active.has(browser) }, account => {
    reads++;
    return { account, value };
  });
  const a = response(), b = response();
  events.subscribe(session, a);
  events.subscribe(other, b);
  assert.equal(reads, 2);
  for (let i = 0; i < 100; i++) {
    value++;
    events.progress(session.did);
  }
  t.mock.timers.tick(249);
  assert.equal(reads, 2);
  t.mock.timers.tick(1);
  assert.equal(reads, 3);
  assert.match(a.frames[1], /"value":100,"refresh":false/);
  assert.deepEqual(a.frames, b.frames);
  value++;
  events.progress(session.did);
  events.publish(session.did);
  assert.match(a.frames[2], /"value":101,"refresh":true/);
  active.delete(session);
  t.mock.timers.tick(14750);
  assert.equal(a.frames.length, 3);
  assert.equal(a.ended, true);
  assert.equal(b.frames[3], ': keepalive\n\n');
  events.progress(session.did);
  b.emit('close');
  t.mock.timers.tick(15000);
  assert.equal(reads, 4);
  assert.equal(b.frames.length, 4);
});

test('slow subscribers cannot stall sibling tabs or prevent shutdown', () => {
  const events = accountEvents({ browserActive: () => true }, account => ({ account }));
  const session = { id: 'session', did: 'did:plc:b' };
  const slow = response(), sibling = response(), late = response();
  events.subscribe(session, slow);
  events.subscribe(session, sibling);
  slow.writableNeedDrain = true;
  events.publish(session.did);
  assert.equal(slow.ended, true);
  assert.equal(slow.frames.length, 1);
  assert.equal(sibling.frames.length, 2);
  events.close();
  assert.equal(sibling.ended, true);
  events.subscribe(session, late);
  assert.equal(late.status, 503);
  assert.equal(late.ended, true);
});
