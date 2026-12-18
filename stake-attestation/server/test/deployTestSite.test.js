// The test site, https://test.verifiers.verdikta.org (README "Running the site", "The test site"): the kit's second
// instance, on the same host as verifiers.verdikta.org. Its files are the first site's with the first site's names
// changed, so everything the deploy tests hold of the first site's files (shared/test/repo/deploy.test.js, the live
// nginx test, deployEnv.test.js) holds of these: these tests hold the two sets to each other, and hold the test site's
// names apart from the first site's, so both load side by side in one nginx and one systemd. They also run
// deploy/test-site.sh's selftest (its guards, the HTTP block it installs first, the agents' documents it rewrites) and
// take the test site's environment through loadConfig.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseEnvFile, parseHeaderInclude, parseNginx } from '@verdikta/stake-attestation-shared/deploy-kit';

import { loadConfig } from '../src/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEPLOY = path.resolve(here, '..', '..', 'deploy');
const read = (rel) => fs.readFileSync(path.join(DEPLOY, rel), 'utf8');

const V1 = 'verifiers.verdikta.org';
const SITE = 'test.verifiers.verdikta.org';
const V1_PORT = '5009';
const PORT = '5010';

// The first site's names, and what each becomes in the test site's files.
const rename = (s) => s
  .replace(/(^|[^.a-z])verifiers\.verdikta\.org/g, `$1${SITE}`)
  .replace(/\bverifiers_(api|work|build|server|tls|post_key|build_key)\b/g, 'testverifiers_$1')
  .replace(`127.0.0.1:${V1_PORT}`, `127.0.0.1:${PORT}`);
const renameTree = (nodes) => nodes.map((n) => ({
  name: rename(n.name),
  args: n.args.map(rename),
  ...(n.block ? { block: renameTree(n.block) } : {}),
}));
const isDefaultServer = (n) => n.name === 'server' && n.block.some((d) => d.name === 'listen' && d.args.includes('default_server'));
const all = (nodes, name, out = []) => {
  for (const n of nodes) {
    if (n.name === name) out.push(n);
    if (n.block) all(n.block, name, out);
  }
  return out;
};

const v1Site = () => parseNginx(read(`nginx/${V1}.conf`));
const testSite = () => parseNginx(read(`nginx/${SITE}.conf`));

test('the test site\'s nginx config is the first site\'s with its names changed, less the two default servers', () => {
  assert.deepEqual(testSite(), renameTree(v1Site()).filter((n) => !isDefaultServer(n)));
  assert.equal(v1Site().filter(isDefaultServer).length, 2, 'the first site\'s file keeps the catch-all on 80 and 443');
});

test('the test site has no default server, and every name nginx keeps across sites is apart from the first site\'s', () => {
  assert.deepEqual(testSite().filter(isDefaultServer), []);
  const shared = (tree) => [
    ...tree.filter((n) => n.name === 'limit_req_zone').map((n) => n.args.find((a) => a.startsWith('zone=')).slice(5).split(':')[0]),
    ...tree.filter((n) => n.name === 'map').map((n) => n.args[1]),
    ...tree.filter((n) => n.name === 'upstream').map((n) => n.args[0]),
    ...all(tree, 'ssl_session_cache').map((d) => d.args[0].split(':')[1]),
    ...all(tree, 'server_name').flatMap((d) => d.args).filter((a) => a !== '_'),
  ];
  const a = shared(v1Site());
  const b = shared(testSite());
  assert.equal(a.length, b.length);
  assert.deepEqual(b.filter((x) => a.includes(x)), [], 'no zone, map variable, upstream, TLS cache or server name in both');
  assert.deepEqual([...new Set(all(testSite(), 'server_name').flatMap((d) => d.args))], [SITE]);
  const upstream = testSite().find((n) => n.name === 'upstream');
  assert.deepEqual(upstream.block.find((d) => d.name === 'server').args, [`127.0.0.1:${PORT}`]);
});

test('the headers are the first site\'s, value for value, in a file of the test site\'s own', () => {
  assert.deepEqual(parseHeaderInclude(read(`nginx/${SITE}-headers.conf`)), parseHeaderInclude(read(`nginx/${V1}-headers.conf`)));
  assert.deepEqual(all(testSite(), 'include').map((d) => d.args), [[`/etc/nginx/snippets/${SITE}-headers.conf`]]);
});

// systemd's Key=value lines, in order.
const unitLines = (rel) => read(rel).split('\n').map((l) => l.trim()).filter((l) => /^[A-Za-z]+=/.test(l));
const unitMap = (rel) => new Map(unitLines(rel).map((l) => [l.split('=')[0], l.slice(l.indexOf('=') + 1)]));

test('the test site\'s unit is the first site\'s with its own user, environment file, checkout and state', () => {
  const v1 = unitLines('systemd/verdikta-verifiers.service');
  const t = unitLines('systemd/verdikta-verifiers-test.service');
  const swap = (l) => l
    .replace(/^User=verifiers$/, 'User=verifiers-test')
    .replace(/^Group=verifiers$/, 'Group=verifiers-test')
    .replace('/etc/verdikta-verifiers/', '/etc/verdikta-verifiers-test/')
    .replace('/opt/verdikta-verifiers/', '/opt/verdikta-verifiers-test/')
    .replace(/^StateDirectory=verdikta-verifiers verdikta-verifiers\/work$/, 'StateDirectory=verdikta-verifiers-test verdikta-verifiers-test/work');
  const notDescription = (l) => !l.startsWith('Description=');
  assert.deepEqual(t.filter(notDescription), v1.map(swap).filter(notDescription));
  const [u1, u2] = [unitMap('systemd/verdikta-verifiers.service'), unitMap('systemd/verdikta-verifiers-test.service')];
  for (const k of ['User', 'EnvironmentFile', 'WorkingDirectory', 'StateDirectory']) assert.notEqual(u1.get(k), u2.get(k), k);
  assert.match(u2.get('Description'), /test\.verifiers\.verdikta\.org/);
});

// The test site's environment: the template with deploy/test-site.env's lines in place of the template's.
const template = parseEnvFile(read('server.env.example'));
const overlay = parseEnvFile(read('test-site.env'));
const templateLines = read('server.env.example').split('\n');

test('test-site.env names only the template\'s variables, and changes only what the second instance needs', () => {
  for (const name of overlay.keys()) {
    assert.ok(templateLines.some((l) => l.startsWith(`${name}=`) || new RegExp(`^# ?${name}=`).test(l)), `${name} is a setting or a commented default of the template`);
  }
  assert.deepEqual([...overlay.keys()].sort(), ['PORT', 'SA_BUILDER_CONFIG', 'SA_BUILDER_WORK_DIR', 'SA_BUILD_WORKFLOW_FILE', 'SA_BUILD_WORKFLOW_REPO', 'SA_BUILD_WORKFLOW_SITE', 'SA_DATA_DIR'].sort());
  for (const [name, value] of overlay) {
    assert.doesNotMatch(name, /KEY|TOKEN|JWT|SECRET|PASSWORD|RPC_URL/, `${name}: secrets are filled on the host`);
    assert.notEqual(value, template.get(name), `${name}: differs from the first site's`);
  }
  assert.equal(template.get('PORT'), V1_PORT);
  assert.equal(overlay.get('PORT'), PORT);
  // its own runs: a workflow file and a prefix of its own (the first site's prefix is the template's)
  assert.notEqual(overlay.get('SA_BUILD_WORKFLOW_SITE'), template.get('SA_BUILD_WORKFLOW_SITE'));
  assert.notEqual(overlay.get('SA_BUILD_WORKFLOW_FILE'), 'stake-attestation-site-build.yml');
});

test('the environment\'s paths are the test site\'s unit\'s', () => {
  const u = unitMap('systemd/verdikta-verifiers-test.service');
  const [state, ...more] = u.get('StateDirectory').split(/\s+/);
  assert.ok(overlay.get('SA_DATA_DIR').startsWith(`/var/lib/${state}/`));
  assert.ok(more.map((d) => `/var/lib/${d}`).includes(overlay.get('SA_BUILDER_WORK_DIR')));
  assert.equal(overlay.get('SA_BUILDER_CONFIG'), `${path.posix.dirname(u.get('EnvironmentFile'))}/builder.json`);
});

const FILLED = {
  SA_RPC_URL: 'https://rpc.invalid/',
  SA_KEEPER_PRIVATE_KEY: 'filled-in-on-the-host',
  SA_BUILD_WORKFLOW_TOKEN: 'filled-in-on-the-host',
  SA_CONTRACT_ADDRESS: '0x000000000000000000000000000000000000dEaD',
  SA_FROM_BLOCK: '123',
  SA_PINATA_JWT: 'filled-in-on-the-host',
  DOCKER_HOST: 'unix:///run/user/999/docker.sock',
};

test('loadConfig takes the test site\'s environment once the host fills it: its port, state, builder config and runs', () => {
  const env = Object.fromEntries([...template, ...overlay].map(([k, v]) => [k, v === '' && FILLED[k] !== undefined ? FILLED[k] : v]));
  const c = loadConfig(env);
  assert.equal(c.production, true);
  assert.equal(c.chainId, 84532);
  assert.equal(c.port, Number(PORT));
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.chain.dataDir, overlay.get('SA_DATA_DIR'));
  assert.equal(c.builder.config, overlay.get('SA_BUILDER_CONFIG'));
  assert.equal(c.builds.backend, 'workflow');
  assert.equal(c.builds.workflow.repo, overlay.get('SA_BUILD_WORKFLOW_REPO'));
  assert.equal(c.builds.workflow.file, overlay.get('SA_BUILD_WORKFLOW_FILE'));
  assert.equal(c.builds.workflow.site, overlay.get('SA_BUILD_WORKFLOW_SITE'));
  assert.equal(c.keeper.enabled, true);
});

// deploy/test-site.sh's own constants, which must be the kit's.
const script = read('test-site.sh');
const constant = (name) => {
  const m = new RegExp(`^${name}=(.*)$`, 'm').exec(script);
  assert.ok(m, `test-site.sh: ${name}`);
  return m[1];
};

test('test-site.sh installs what the kit names: its site, user, unit, port, checkout, environment and state', () => {
  const u = unitMap('systemd/verdikta-verifiers-test.service');
  assert.equal(constant('SITE'), SITE);
  assert.equal(constant('USER_NAME'), u.get('User'));
  assert.equal(constant('UNIT'), 'verdikta-verifiers-test');
  assert.equal(constant('PORT'), PORT);
  assert.equal(`${constant('CHECKOUT')}/stake-attestation/server`, u.get('WorkingDirectory'));
  assert.equal(constant('ENV_FILE').replace('$CONF_DIR', constant('CONF_DIR')), u.get('EnvironmentFile'));
  assert.equal(constant('STATE'), `/var/lib/${u.get('StateDirectory').split(/\s+/)[0]}`);
  assert.equal(constant('V1_SITE'), V1);
  assert.equal(constant('V1_UNIT'), 'verdikta-verifiers');
  assert.equal(constant('V1_USER'), unitMap('systemd/verdikta-verifiers.service').get('User'));
});

test('test-site.sh\'s selftest passes: its guards refuse the first site\'s paths, and its HTTP block and agents\' documents are right', () => {
  const r = spawnSync('bash', [path.join(DEPLOY, 'test-site.sh'), 'selftest'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /selftest ok/);
  const syntax = spawnSync('bash', ['-n', path.join(DEPLOY, 'test-site.sh')], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});
