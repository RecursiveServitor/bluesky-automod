import assert from 'node:assert/strict';

export function applyBatch(records, body, head) {
  const collection = 'app.bsky.graph.block';
  const method = 'com.atproto.repo.applyWrites';
  assert.deepEqual(Object.keys(body).sort(), ['repo', 'swapCommit', 'validate', 'writes']);
  assert.equal(body.validate, true);
  assert.ok(body.writes.length > 0 && body.writes.length <= 200);
  const updated = new Map(records);
  const results = body.writes.map((write, index) => {
    assert.equal(write.collection, collection);
    const uri = 'at://' + body.repo + '/' + collection + '/' + write.rkey;
    if (write.$type === method + '#create') {
      assert.deepEqual(Object.keys(write).sort(), ['$type', 'collection', 'rkey', 'value']);
      assert.deepEqual(Object.keys(write.value).sort(), ['$type', 'createdAt', 'subject']);
      assert.equal(write.value.$type, collection);
      assert.ok(!updated.has(uri));
      const cid = 'record-' + head + '-' + index;
      updated.set(uri, { uri, cid, value: write.value });
      return { $type: method + '#createResult', uri, cid };
    }
    assert.equal(write.$type, method + '#delete');
    assert.deepEqual(Object.keys(write).sort(), ['$type', 'collection', 'rkey']);
    assert.ok(updated.delete(uri));
    return { $type: method + '#deleteResult' };
  });
  return { records: updated, response: { commit: { cid: head }, results } };
}
