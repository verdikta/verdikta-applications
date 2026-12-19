// Node P54: the round's IPFS takes a dispute's statement under its raw CIDv1 (src/statementIpfs.js), and leaves every
// other pin and fetch to the harness's local IPFS, whose CIDs are v0. A stand-in for the harness here: it answers each
// pin with a CID of its own form and serves what it pinned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

import { rawCid, withStatements } from '../src/statementIpfs.js';

async function harness({ answer = null } = {}) {
  const store = new Map();
  const pins = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const got = /^\/ipfs\/([^/?]+)/.exec(req.url);
      if (req.method === 'GET' && got) {
        const bytes = store.get(got[1]);
        res.writeHead(bytes ? 200 : 404, { 'content-type': 'application/octet-stream' });
        return res.end(bytes ?? '');
      }
      if (req.method === 'POST' && req.url === '/pinning/pinFileToIPFS') {
        if (req.headers.authorization !== 'Bearer k') {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end('{"error":"key"}');
        }
        // as the real one: the file part's bytes, under a CID of its own form
        const file = Buffer.from(await (await new Request('http://local', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body }).formData()).get('file').arrayBuffer());
        const cid = `Qm${crypto.createHash('sha256').update(file).digest('hex').slice(0, 44)}`;
        store.set(cid, file);
        pins.push(cid);
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(answer ?? { IpfsHash: cid, PinSize: file.length }));
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end('{}');
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return { url: `http://127.0.0.1:${server.address().port}`, get: (cid) => store.get(cid), pins, close: () => new Promise((r) => { server.close(r); }) };
}

const pin = (url, name, bytes, key = 'k') => {
  const form = new FormData();
  form.append('file', new Blob([bytes]), name);
  form.append('pinataOptions', JSON.stringify({ cidVersion: 1 }));
  form.append('pinataMetadata', JSON.stringify({ name }));
  return fetch(`${url}/pinning/pinFileToIPFS`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form });
};

test('a dispute statement is pinned through the harness and answered, and served, under its raw CIDv1', async () => {
  const ipfs = await withStatements(await harness());
  try {
    const statement = Buffer.from('The late claim repeats a finding paid twice.\n');
    const answer = await pin(ipfs.url, 'dispute-statement-claim-12.txt', statement);
    assert.equal(answer.status, 200);
    const { IpfsHash } = await answer.json();
    assert.equal(IpfsHash, rawCid(statement));
    assert.match(IpfsHash, /^bafkrei[a-z2-7]{52}$/);
    assert.equal(ipfs.pins.length, 1, 'the harness kept and counted it');
    assert.ok(ipfs.get(ipfs.pins[0]).equals(statement), 'the harness holds the statement\'s own bytes');
    const served = await fetch(`${ipfs.url}/ipfs/${IpfsHash}`);
    assert.equal(served.status, 200);
    assert.ok(Buffer.from(await served.arrayBuffer()).equals(statement));
    assert.ok(ipfs.get(IpfsHash).equals(statement));
  } finally {
    await ipfs.close();
  }
});

test('every other pin and fetch is the harness\'s, byte for byte, its refusals too', async () => {
  const ipfs = await withStatements(await harness());
  try {
    const archive = Buffer.from('PK an archive');
    const answer = await pin(ipfs.url, 'listing.zip', archive);
    const { IpfsHash } = await answer.json();
    assert.match(IpfsHash, /^Qm/);
    assert.equal(ipfs.statements.size, 0);
    const served = await fetch(`${ipfs.url}/ipfs/${IpfsHash}`);
    assert.equal(served.status, 200);
    assert.equal((await fetch(`${ipfs.url}/ipfs/${rawCid(Buffer.from('nothing'))}`)).status, 404);
    assert.equal((await pin(ipfs.url, 'dispute-statement-claim-3.txt', Buffer.from('x'), 'wrong')).status, 401, 'a statement the harness refuses is refused');
    assert.equal(ipfs.statements.size, 0);
  } finally {
    await ipfs.close();
  }
});

test('rawCid is the server\'s: the CID a maker\'s tool and page check a statement against', async () => {
  const { rawCid: serverRawCid } = await import('../../server/src/pinning/cid.js');
  for (const text of ['a', 'The statement.\n', 'x'.repeat(4096)]) assert.equal(rawCid(Buffer.from(text)), serverRawCid(Buffer.from(text)));
});

test('a 200 from the harness that names no CID, or one it does not hold, is passed on as it is, and nothing is kept', async () => {
  for (const answer of [{ error: 'no CID here' }, { IpfsHash: 'QmNotWhatWasPinned' }]) {
    const ipfs = await withStatements(await harness({ answer }));
    try {
      const sent = await pin(ipfs.url, 'dispute-statement-claim-4.txt', Buffer.from('a statement'));
      assert.equal(sent.status, 200);
      assert.deepEqual(await sent.json(), answer, 'the harness\'s answer, not one made up');
      assert.equal(ipfs.statements.size, 0);
      assert.equal((await fetch(`${ipfs.url}/ipfs/${rawCid(Buffer.from('a statement'))}`)).status, 404);
    } finally {
      await ipfs.close();
    }
  }
});
