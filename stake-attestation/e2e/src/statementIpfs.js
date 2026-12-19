// A dispute's statement on the round's IPFS (node P54). The local IPFS of verdikta-arbiter's harness at the pin answers
// every pin with a CIDv0 of the bytes, whatever the upload asks. The site takes a dispute's statement only under its raw
// CIDv1, the one CID a maker's tool and page can check against the statement's bytes (server/src/dispute/statement.js),
// and the arbiters fetch it by that CID from the dispute line. So the round puts this in front of the harness's IPFS:
//
//   - a pin of a dispute statement (the site names its file dispute-statement-claim-<id>.txt) is passed on as it is,
//     so the harness keeps it and counts it; and only when the harness's answer is a 200 naming a CID under which it
//     holds those very bytes, that answer's CID becomes the statement's raw CIDv1 (any other answer is the harness's);
//   - a GET of such a CID is answered with the statement's bytes, as a gateway answers a raw block (a client fetches a
//     raw CID's bytes plainly and checks their sha256);
//   - every other request, and every other answer, is the harness's, byte for byte.
//
// The object it gives is the harness's, with this URL, and `get` reading the statements too.
import crypto from 'node:crypto';
import http from 'node:http';

const STATEMENT_FILE = /filename="dispute-statement-claim-[0-9]+\.txt"/;
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 base32, lowercase, no padding. */
function base32(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** The CID of bytes as one raw block: CIDv1, codec raw, sha2-256, base32 (server/src/pinning/cid.js rawCid). */
export function rawCid(bytes) {
  const digest = crypto.createHash('sha256').update(bytes).digest();
  return `b${base32(Buffer.concat([Buffer.from([0x01, 0x55, 0x12, 0x20]), digest]))}`;
}

/** A multipart body's part whose headers name a dispute statement's file: its bytes, or null. */
function statementPart(body, contentType) {
  const m = /boundary="?([^";]+)"?/i.exec(contentType || '');
  if (!m) return null;
  const delimiter = Buffer.from(`--${m[1]}`);
  for (let at = body.indexOf(delimiter); at >= 0; at = body.indexOf(delimiter, at + delimiter.length)) {
    const headersEnd = body.indexOf('\r\n\r\n', at);
    if (headersEnd < 0) return null;
    if (!STATEMENT_FILE.test(body.subarray(at, headersEnd).toString('latin1'))) continue;
    const start = headersEnd + 4;
    const end = body.indexOf(Buffer.from(`\r\n--${m[1]}`), start);
    return end < 0 ? null : Buffer.from(body.subarray(start, end));
  }
  return null;
}

/** The harness's answer to a pin, when it is one: a JSON object naming a CID. */
function harnessPin(bytes) {
  try {
    const answer = JSON.parse(bytes.toString('utf8'));
    return answer && typeof answer === 'object' && typeof answer.IpfsHash === 'string' && answer.IpfsHash !== '' ? answer : null;
  } catch {
    return null;
  }
}

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});

/**
 * @param {{ url: string, get(cid: string): Buffer|undefined, close(): Promise<void> }} ipfs - the harness's local IPFS
 * @returns {Promise<object>} the same, at this proxy's URL; `statements` holds what it pinned by raw CID
 */
export async function withStatements(ipfs) {
  const statements = new Map();
  const server = http.createServer((req, res) => {
    const handle = async () => {
      const body = await readBody(req);
      const url = new URL(req.url, 'http://local');
      const asked = /^\/ipfs\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && asked && statements.has(asked[1])) {
        const bytes = statements.get(asked[1]);
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length });
        return res.end(bytes);
      }
      const headers = {};
      for (const name of ['authorization', 'content-type', 'accept']) if (req.headers[name]) headers[name] = req.headers[name];
      const answer = await fetch(`${ipfs.url}${req.url}`, { method: req.method, headers, ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body }) });
      const bytes = Buffer.from(await answer.arrayBuffer());
      const statement = req.method === 'POST' && url.pathname === '/pinning/pinFileToIPFS' && answer.status === 200 ? statementPart(body, req.headers['content-type']) : null;
      // rewritten only when the harness pinned it: its answer names a CID under which it holds these very bytes
      const pinned = statement ? harnessPin(bytes) : null;
      if (pinned && Buffer.from(ipfs.get(pinned.IpfsHash) ?? []).equals(statement)) {
        const cid = rawCid(statement);
        statements.set(cid, statement);
        const json = Buffer.from(JSON.stringify({ ...pinned, IpfsHash: cid }));
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': json.length });
        return res.end(json);
      }
      res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/octet-stream', 'content-length': bytes.length });
      return res.end(bytes);
    };
    handle().catch((err) => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `the statement proxy: ${err.message}` }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    ...ipfs,
    url: `http://127.0.0.1:${server.address().port}`,
    get: (cid) => statements.get(cid) ?? ipfs.get(cid),
    statements,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => { server.close(() => resolve()); });
      await ipfs.close();
    },
  };
}
