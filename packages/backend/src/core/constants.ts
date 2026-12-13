// Centralized constant collections used across the reflector++ workflow
// Keeping both array and Set forms where membership tests occur frequently.

export const KEY_WORDS = [
  '\",\"',
  '<script',
  '<div',
  '""',
  '[]'
];

const COMMON_ANALYTICS_HOSTS = [
  'google-analytics.com',
  'optimizely.com',
  'intercom.io',
  'hotjar.com',
  'segment.com',
  'facebook.com',
  'sentry.io',
  'doubleclick.net',
  'adservice.google.com',
  'heapanalytics.com',
  'ping.chartbeat.net',
  'scripts.kissmetrics.com',
  'optimizely.com',
  '2.rto.microsoft.com',
  '0stats.com',
  'ucs.query.yahoo.com',
  'udc.yahoo.com',
  'shavar.services.mozilla.com',
  'download.mozilla.org',
  'services.addons.mozilla.org',
  'classify-client.services.mozilla.com',
  'location.services.mozilla.com',
  'download-stats.mozilla.org',
  'firefox.settings.services.mozilla.com',
  'firefox-settings-attachments.cdn.mozilla.net',
  'detectportal.firefox.com',
  'versioncheck.addons.mozilla.org',
  'aus5.mozilla.org',
  'incoming.telemetry.mozilla.org',
  'fhr.cdn.mozilla.net',
  'analytics.tiktok.com',
  'mssdk-va.tiktok.com'
];
export const COMMON_ANALYTICS_HOSTS_SET = new Set(COMMON_ANALYTICS_HOSTS);

const COMMON_ANALYTICS_ENDPOINTS = ['/socket.io/'];
export const COMMON_ANALYTICS_ENDPOINTS_SET = new Set(COMMON_ANALYTICS_ENDPOINTS);

// A param reflecting without confirming for this many distinct values (in one set of
// contexts) is not probed again for new values there: rotating tokens, nonces.
export const UNCONFIRMED_VALUE_CAP = 3;
// Most recent values remembered per param for value-level dedupe.
export const TESTED_VALUE_WINDOW = 50;
// What a JS call without parens needs: an arrow function (= > { }), a sequence (,), a string
// conversion (+) that runs it as toString, and a comment (/ *) where a space is blocked.
export const PAREN_FREE_CHARS = ["=", ">", "{", "}", ",", "+", "/", "*"];
