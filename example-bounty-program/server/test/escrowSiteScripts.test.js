/**
 * scripts/_escrowSite.js: the site scripts work on one escrow, through the API of the site that
 * serves it. `--escrow` names it; confirmEscrowSite refuses a mismatch before anything is sent.
 */
const { takeEscrowOption, confirmEscrowSite } = require('../scripts/_escrowSite');

const OWN = '0x' + '11'.repeat(20);
const A = '0x' + 'aa'.repeat(20);
const B = '0x' + 'bb'.repeat(20);

const answer = (status, body) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const directory = (extra = {}) => ({ success: true, escrow: { address: OWN, retired: false, current: true }, others: [], createAt: null, ...extra });

describe('takeEscrowOption', () => {
  test('takes --escrow <address> and --escrow=<address> out of argv', () => {
    const argv = ['node', 'x.js', '--count', '2', '--escrow', A, '--dry-run'];
    expect(takeEscrowOption(argv, {})).toBe(A);
    expect(argv).toEqual(['node', 'x.js', '--count', '2', '--dry-run']);
    const argv2 = ['node', 'x.js', `--escrow=${B}`];
    expect(takeEscrowOption(argv2, {})).toBe(B);
    expect(argv2).toEqual(['node', 'x.js']);
  });

  test('falls back to BOUNTY_ESCROW, and the option wins over it', () => {
    expect(takeEscrowOption(['node', 'x.js'], { BOUNTY_ESCROW: A })).toBe(A);
    expect(takeEscrowOption(['node', 'x.js', '--escrow', B], { BOUNTY_ESCROW: A })).toBe(B);
    expect(takeEscrowOption(['node', 'x.js'], {})).toBeNull();
  });

  test('refuses a value that is not an address, a missing one included', () => {
    expect(() => takeEscrowOption(['node', 'x.js', '--escrow', '5'], {})).toThrow(/must be an address/);
    expect(() => takeEscrowOption(['node', 'x.js', '--escrow'], {})).toThrow(/must be an address/);
    expect(() => takeEscrowOption(['node', 'x.js'], { BOUNTY_ESCROW: 'abc' })).toThrow(/must be an address/);
  });
});

describe('confirmEscrowSite', () => {
  const config = { apiUrl: 'http://localhost:5006/', contractAddress: OWN };
  const quiet = () => {};

  test('passes when the site serves the script\'s escrow, whatever the letter case', async () => {
    let asked;
    const fetchImpl = async (url) => { asked = url; return answer(200, directory())(); };
    const d = await confirmEscrowSite({ ...config, contractAddress: OWN.toUpperCase().replace('0X', '0x') }, { fetchImpl, log: quiet });
    expect(asked).toBe('http://localhost:5006/api/escrows');
    expect(d.escrow.address).toBe(OWN);
  });

  test('refuses another escrow and names the site that serves it when the directory knows', async () => {
    const fetchImpl = answer(200, directory({ others: [{ address: A, siteUrl: 'https://old.example', label: '', current: false }] }));
    await expect(confirmEscrowSite({ ...config, contractAddress: A }, { fetchImpl, log: quiet }))
      .rejects.toThrow(/serves escrow 0x1111.*would send to 0xaaaa.*served at https:\/\/old\.example/s);
  });

  test('refuses an escrow the site does not know, with the two ways out', async () => {
    await expect(confirmEscrowSite({ ...config, contractAddress: B }, { fetchImpl: answer(200, directory()), log: quiet }))
      .rejects.toThrow(/nothing was sent.*--escrow 0x1111/s);
  });

  test('a retired escrow stops a script that creates, and no other', async () => {
    const retired = directory({ escrow: { address: OWN, retired: true, current: false }, createAt: { address: A, siteUrl: 'https://new.example' } });
    await expect(confirmEscrowSite(config, { creating: true, fetchImpl: answer(200, retired), log: quiet }))
      .rejects.toThrow(/retired.*0xaaaa.*https:\/\/new\.example/s);
    await expect(confirmEscrowSite(config, { fetchImpl: answer(200, retired), log: quiet })).resolves.toBeTruthy();
  });

  test('an older server without the route is noted and not refused', async () => {
    const notes = [];
    expect(await confirmEscrowSite(config, { fetchImpl: answer(404, {}), log: (m) => notes.push(m) })).toBeNull();
    expect(notes.join(' ')).toMatch(/older server/);
  });

  test('refuses when the site cannot be asked or does not name its escrow', async () => {
    await expect(confirmEscrowSite(config, { fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, log: quiet })).rejects.toThrow(/Could not ask.*ECONNREFUSED/);
    await expect(confirmEscrowSite(config, { fetchImpl: answer(500, {}), log: quiet })).rejects.toThrow(/answered 500/);
    await expect(confirmEscrowSite(config, { fetchImpl: answer(200, {}), log: quiet })).rejects.toThrow(/names no escrow/);
    await expect(confirmEscrowSite({ apiUrl: 'http://x', contractAddress: '' }, { fetchImpl: answer(200, directory()), log: quiet })).rejects.toThrow(/No BountyEscrow address/);
  });
});
