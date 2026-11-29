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

/** The maker's two long flows (node P50; src/maker/request.js and open.js): what is saved is saved before each. */
export const MAKER_STEPS = Object.freeze({
  request: Object.freeze(['request:signed', 'request:sent', 'request:ready', 'request:scan-saved']),
  open: Object.freeze(['open:list-signed', 'open:list-sent', 'open:listed', 'open:fund-signed', 'open:fund-sent', 'open:opened']),
});
