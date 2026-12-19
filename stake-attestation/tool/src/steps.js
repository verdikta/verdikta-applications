// The points of the two long flows, in order. Each is a place a process can die; test/crash.test.js kills a
// real process at every one and resumes it. Reported through `onStep` with the name alone.
export const COMMIT_STEPS = Object.freeze([
  'prepare:archive',
  'prepare:keys',
  'prepare:ciphertext',
  'prepare:saved',
  'commit:signed',
  'commit:sent',
  'commit:mined',
  'commit:saved',
  'disclose:pinned',
  'disclose:read-back',
  'disclose:cid-saved',
  'disclose:signed',
  'disclose:sent',
  'disclose:mined',
  'disclose:saved',
]);

export const REVEAL_STEPS = Object.freeze([
  'reveal:verified',
  'reveal:pinned',
  'reveal:read-back',
  'reveal:cid-saved',
  'reveal:signed',
  'reveal:sent',
  'reveal:mined',
  'reveal:saved',
]);

/** The maker's long flow (node P50; src/maker/request.js): what is saved is saved before each step. */
export const MAKER_STEPS = Object.freeze({
  request: Object.freeze(['request:signed', 'request:sent', 'request:ready', 'request:scan-saved']),
  // node P57 (src/maker/open.js): a payment is saved before it is sent, and settled only in a final block
  open: Object.freeze(['open:list-signed', 'open:list-sent', 'open:fund-signed', 'open:fund-sent', 'open:resent']),
  // node P51 (src/maker/upkeep.js): the two payments on the same rule, and the calls that move none of the maker's funds
  renew: Object.freeze(['renew:signed', 'renew:sent', 'renew:resent']),
  'top-up': Object.freeze(['top-up:signed', 'top-up:sent', 'top-up:resent']),
  hold: Object.freeze(['hold:signed', 'hold:sent']),
  'roll-forward': Object.freeze(['roll-forward:signed', 'roll-forward:sent']),
  close: Object.freeze(['close:signed', 'close:sent']),
  withdraw: Object.freeze(['withdraw:signed', 'withdraw:sent']),
  // node P52 (src/maker/claims.js): two calls that move no funds, and a payment whose statement is pinned first
  flag: Object.freeze(['flag:signed', 'flag:sent']),
  release: Object.freeze(['release:signed', 'release:sent']),
  dispute: Object.freeze(['dispute:pinned', 'dispute:signed', 'dispute:sent', 'dispute:resent']),
});
