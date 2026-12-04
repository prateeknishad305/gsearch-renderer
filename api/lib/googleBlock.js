'use strict';

// What Google answered instead of a result page.
//
// Google does not answer a blocked request with an error: it answers with a
// page. Every kind of page needs a different way out, and treating them all
// as "blocked" makes the renderer waste its budget on the wrong recovery:
//
//   js-gate - the page asks for JavaScript. A browser passes it, so the way
//             out is to render, not to look for another exit.
//   consent - the consent wall. The CONSENT cookie passes it.
//   captcha - a challenge. The exit has to cool down, another one is needed.
//   abuse   - the "unusual traffic" page. The exit is suspect for a while.
//   empty   - a result page without results: the query matched nothing.
//
// A challenge cannot be solved from here, and this module does not pretend
// otherwise. What it does is make sure a challenge costs one exit and one
// short cooldown instead of the whole request budget.

const KIND = {
  JS_GATE: 'js-gate',
  CONSENT: 'consent',
  CAPTCHA: 'captcha',
  ABUSE: 'abuse',
  EMPTY: 'empty',
};

// The kinds that a different exit can get past.
const ROTATE = new Set([KIND.CAPTCHA, KIND.ABUSE]);

// The markers of Google's JavaScript shell. The shell asks for JavaScript and
// serves the results through it, so a browser is the way past it.
const JS_GATE =
  /enablejs|httpservice\/retry|if you are not redirected|table,div,span,p\{display:none\}|window\.google\.c\s*=\s*window\.google\.c/i;

function classifyGoogleBlock(html, finalUrl) {
  const raw = String(html || '');
  const low = raw.toLowerCase();
  const url = String(finalUrl || '');

  if (/\/sorry\//i.test(url)) return { kind: KIND.ABUSE, reason: 'abuse page' };
  if (/\/recaptcha\//i.test(url)) return { kind: KIND.CAPTCHA, reason: 'challenge page' };
  if (/\/consent\?/i.test(url)) return { kind: KIND.CONSENT, reason: 'consent wall' };

  // A challenge: the recaptcha script, the challenge container, or the
  // "type the characters" prompt of the old image challenge.
  if (
    /g-recaptcha|recaptcha\/api\.js|id="captcha"|class="g-recaptcha"/i.test(raw) ||
    /to continue, please type the characters/i.test(low)
  ) {
    return { kind: KIND.CAPTCHA, reason: 'challenge' };
  }

  if (/unusual traffic|our systems have detected|automated queries/i.test(low)) {
    return { kind: KIND.ABUSE, reason: 'unusual traffic' };
  }

  // The JavaScript gate: Google serves the shell and expects the client to
  // run it. A browser does, so this is the cheapest kind to get past.
  if (
    JS_GATE.test(raw) ||
    /<title>\s*enable javascript to use search\s*<\/title>/i.test(raw) ||
    /enable javascript to use google/i.test(low)
  ) {
    return { kind: KIND.JS_GATE, reason: 'javascript gate' };
  }

  // The consent wall is a different page from the result page. Real result
  // pages carry <h3>/<cite> markers, so those win over a stray mention.
  if (!/<h3/i.test(raw) && /consent\.google\.com|before you continue to google/i.test(raw)) {
    return { kind: KIND.CONSENT, reason: 'consent wall' };
  }

  return null;
}

// True when another exit is the way out.
function shouldRotate(block) {
  return !!(block && ROTATE.has(block.kind));
}

// True when a browser renders past the block.
function needsBrowser(block) {
  return !!(block && (block.kind === KIND.JS_GATE || block.kind === KIND.CONSENT));
}

// A sentence the caller can act on.
function describe(block) {
  if (!block) return '';
  switch (block.kind) {
    case KIND.JS_GATE:
      return 'Google answered with its JavaScript gate instead of a result page';
    case KIND.CONSENT:
      return 'Google answered with its consent wall instead of a result page';
    case KIND.CAPTCHA:
      return 'Google answered with a captcha instead of a result page';
    case KIND.ABUSE:
      return 'Google answered with its "unusual traffic" page instead of a result page';
    case KIND.EMPTY:
      return 'Google answered with a result page without results';
    default:
      return `Google blocked the request (${block.reason || 'unknown'})`;
  }
}

module.exports = {
  KIND,
  classifyGoogleBlock,
  shouldRotate,
  needsBrowser,
  describe,
};
