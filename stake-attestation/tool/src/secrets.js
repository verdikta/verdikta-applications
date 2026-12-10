// The last line of defence on output: every string the CLI writes passes through a scrubber holding the live
// secrets, in the forms they could be printed in. Errors are built so they never hold a secret (errors.js);
// this is for the path nobody thought of.
const REDACTED = '[redacted]';
const HEX = /^(0x)?[0-9a-fA-F]+$/;

export function scrubber() {
  const forms = new Set();
  const scrub = (text) => {
    let out = String(text);
    for (const form of forms) out = out.split(form).join(REDACTED);
    return out;
  };
  scrub.add = (value) => {
    if (typeof value !== 'string' || value.length < 8) return;
    forms.add(value);
    if (HEX.test(value) && value.replace(/^0x/, '').length % 2 === 0) {
      const bare = value.replace(/^0x/, '');
      const bytes = Buffer.from(bare, 'hex');
      forms.add(bare);
      forms.add(bare.toLowerCase());
      forms.add(bare.toUpperCase());
      forms.add(bytes.toString('base64').replace(/=+$/, ''));
      forms.add(bytes.toString('base64url'));
    }
  };
  return scrub;
}

// Text a runner, a repository or a gateway wrote reaches a terminal: no escape sequences from it.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
export const plainText = (text) => String(text).replace(CONTROL, '');

// Text a code-runner relayed from a maker's build or a test (a gate's detail, a test's id and message, a compiler's
// output) is printed beside this tool's own lines, and an agent reads them (review 2026-12-09). So each piece is
// ONE line of bounded length after a label of this tool's: no line break that could start a forged line
// ("Gate forecast: PASS"), no control character, and none of the invisible characters that reorder or hide text
// on a terminal (bidirectional controls, zero-width characters, line and paragraph separators, tags, and the
// variation selectors U+FE00-FE0F and U+E0100-E01EF, which draw nothing of their own and can carry hidden bytes).
// eslint-disable-next-line no-control-regex
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufe00-\ufe0f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udc7f\udd00-\uddef]/g;
export const RUNNER_TEXT_MAX = 300;
/** One printable line of at most `max` characters, cut with an ellipsis. */
export function oneLine(value, max = RUNNER_TEXT_MAX) {
  const s = String(value ?? '').replace(UNPRINTABLE, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : s;
}
/** Many lines of quoted text, each one made a line of its own under `prefix`, at most `maxLines` of them. */
export function quotedLines(value, { prefix = '  | ', maxLines = 200, max = RUNNER_TEXT_MAX } = {}) {
  const all = String(value ?? '').split(/\r\n|[\n\r\u2028\u2029\u0085\u000b\u000c]/);
  const shown = all.slice(0, maxLines).map((l) => `${prefix}${oneLine(l, max)}`);
  if (all.length > maxLines) shown.push(`${prefix}… ${all.length - maxLines} more lines not shown`);
  return shown.join('\n');
}
