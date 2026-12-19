# Reflection Gap Plan

Design agreed in a grilling session (2026-12-04) to close reflection contexts Reflector++ does
not yet cover: gaps that lead directly to a vulnerability, and gadgets useful in a chain.

Every step ships as its own PR with a vuln-reflector endpoint per new behaviour and a full
old-vs-new suite diff (`validation/tools/fullsuite.sh`).

## Cross-cutting rules

- **Probe model (Q1).** Character-survival probes plus small, harmless _meaning_ probes gated by
  context (scheme strings, template arithmetic, CRLF sentinels, charset escapes). No exploit
  payload engine.
- **Gadget channel (Q5).** Findings carry `gadget: true` and a `gadgetType`, orthogonal to
  severity. A "Log gadget findings" toggle (default **on**) reports them even when low findings
  are hidden. REFLECTOR_DATA gains `gadget` / `gadgetType`. Gadget types come only from the
  catalogue in this document.
- **Extended probes toggle (Q23).** One setting, default **on**, gates every meaning probe
  (Q2, Q4, Q7, Q12, Q14, Q17, Q18, Q19). Off = character-only probing. Scoring-only and gadget-only
  changes are always on. All probes go through `probeLimiter`.

## Direct-impact gaps

### URL attributes: scheme control (Q2, Q3)

- Gate: the reflection starts a URL-type attribute value (leading whitespace ignored).
- One request per variant, variant at position 0, stop at first success:
  `javascript:`, `JaVaScRiPt:`, `java\tscript:`, `java&#x09;script:`, `&#x6a;avascript:`,
  `javascript&colon;`, `\x01javascript:`, `java\nscript:`.
- Detection normalises like a browser: entity-decode, strip tab/LF/CR and leading C0/space,
  case-insensitive scheme match.
- Severity: auto-executing (`iframe/frame src`, `embed src`, `object data`) and one-click
  (`a href`, `form action`, `formaction`, SVG `a href`, `animate`/`set` values) → **critical**;
  provably unreachable links (e.g. `<a>` with no content) → **high**; media attributes
  (`img src`, `srcset`, `poster`, `background`, `cite`, `video/audio src`, `link href`) → **low**.

### URL attributes: host control (Q4)

- Reuse `detectRedirectPosition()` on body URL attributes; probe `//<marker>.invalid` at
  position 0. The probe runs only with Extended probes on; a run of `/` or `\` after an
  http(s) scheme or at the start counts as `//`, as in a browser.
- Host in the middle of a URL, with no request: the baseline has the value in the authority
  of a URL attribute (after `//` at the start or after `http(s)://`, not in the userinfo) and
  the first character probe's leading marker came back in the authority of the same kind of
  sink. The whole host (up to `/ ? #`, a port or the end) scores as host control, part of it
  as subdomain control. Works with Extended probes off. The report suggests a decimal IP host
  (`//2130706433/`), which needs no `.`.
- Full-URL/host position:
  | Sink                                                | Severity                                                                |
  | --------------------------------------------------- | ----------------------------------------------------------------------- |
  | `script src`, `link rel=modulepreload`              | critical                                                                |
  | `base href`                                         | critical if a relative `script src` follows, else high                  |
  | `link rel=stylesheet/import`                        | high                                                                    |
  | `form action`, `formaction`                         | high if the form has a password or token-like hidden input, else medium |
  | `iframe src`, `embed src`, `object data`            | medium                                                                  |
  | `a href`, `area href`                               | medium; meta refresh high                                               |
  | `img src`, `srcset`, `poster`, `ping`, `background` | low + gadget `external-resource-host`                                   |
- Subdomain/path position: one tier lower, except a path in `script src` stays **high**
  (CSPT/JSONP gadget).

### Client-side template injection (Q6)

- Probe `{`, `}`, `{{`, `}}` in HTML-text and attribute contexts.
- Visible scope root ancestor (`ng-app`, `x-data`; no `ng-non-bindable`/`v-pre` in between) and
  delimiters survive → **critical**.
- Reflection into a directive attribute (`ng-*`, `x-*`, `@*`, `:*`, `v-*`, `hx-on*`,
  `hx-vals` with `js:`, `data-bind`) → scored as event-handler (JS execution).
- Delimiters survive in HTML text, no visible scope → gadget `template-delimiter`.

### Server-side template injection (Q7)

- One polyglot per reflected (endpoint, param), randomised factors per syntax:
  `{{a*b}}`, `${c*d}`, `<%= e*f %>`, `#{g*h}`, `[[${i*j}]]`, `@(k*l)`.
- Product in response → **critical**, engine family reported.
- Status change vs baseline or template-error text → split into per-syntax probes (≤6).
- Error with no product → gadget `template-error`.

### Non-JS script blocks (Q8)

| Script type                                                                                                                                                                                                  | Survives       | Severity                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- | -------------------------------------------------- |
| any unhandled type                                                                                                                                                                                           | `<` + `/`      | critical                                           |
| templating types (`text/template`, `text/x-template`, `text/html`, `text/ng-template`, `text/x-handlebars(-template)`, `text/x-mustache`, `text/x-tmpl`, `text/x-jquery-tmpl`, `text/x-underscore-template`) | `<` + `>`      | high                                               |
| same                                                                                                                                                                                                         | `{{ }}` / `<%` | CSTI logic (Q6); `{{{` / Vue x-template → critical |
| `speculationrules`                                                                                                                                                                                           | `"`/`\`        | gadget `speculation-rules`                         |
| other                                                                                                                                                                                                        | —              | gadget `inert-script-block`                        |

### Tag/attribute name position (Q9)

- New contexts `tagName`, `attributeName`. Probes: space, `/`, tab, LF, `=`, `>`, `<`, `"`, `'`.
- separator + `=` → **high**; `>` + `<` → **high**; letters only → gadget `name-control`.

### Rawtext elements (A9)

- Add `NOEMBED`, `NOFRAMES` to `_RAWTEXT_ELEMENTS`. `PLAINTEXT` is sealed → **low**.

### Content-Type header (Q10)

- Position detection `mime` vs `param`; confirm by sending `text/html` at position 0.
  | Control                       | Body reflection in same response | Severity                    |
  | ----------------------------- | -------------------------------- | --------------------------- |
  | MIME → `text/html`            | yes, `<` survives                | critical                    |
  | MIME → `text/html`            | no                               | high                        |
  | charset (`ISO-2022-JP` probe) | yes                              | high                        |
  | charset                       | no                               | gadget `charset-control`    |
  | `;`/params only               | —                                | gadget `content-type-param` |

### Other response headers (Q11)

| Header                                                         | Severity                                                     |
| -------------------------------------------------------------- | ------------------------------------------------------------ |
| `Content-Disposition` type (`inline`)                          | high if body reflects `<`, else gadget `content-disposition` |
| `Content-Disposition` `filename`                               | medium if body reflects, else gadget `rfd`                   |
| `Link`                                                         | medium if `<`/`>`/`,` survive, else gadget `link-header`     |
| `Reporting-Endpoints`, `Report-To`, `NEL`                      | medium                                                       |
| `Service-Worker-Allowed`                                       | gadget `sw-scope`                                            |
| `X-Frame-Options`, COOP, CORP, COEP, `Permissions-Policy`      | gadget `isolation-weaken`                                    |
| `Clear-Site-Data`                                              | gadget `clear-site-data`                                     |
| `Cache-Control`, `Vary`, `Surrogate-Control`, `No-Vary-Search` | gadget `cache-control`                                       |
| `Content-Security-Policy-Report-Only`                          | medium if `;`/`,` survive, else gadget `csp-report-only`     |
| `Connection-Allowlist`, `Connection-Allowlist-Report-Only`     | gadget `connection-allowlist`                                |
| `Content-Encoding`                                             | gadget `content-encoding`                                    |
| `Referrer-Policy`                                              | gadget `referrer-policy`                                     |
| `X-Content-Type-Options`                                       | gadget `nosniff-control`                                     |
| `Speculation-Rules`                                            | gadget `speculation-rules`                                   |
| `SourceMap`, `X-SourceMap`                                     | gadget `sourcemap`                                           |
| `Timing-Allow-Origin`                                          | gadget `timing-allow-origin`                                 |
| `Access-Control-Allow-Headers/Methods/Expose-Headers`          | low; gadget `cors-allow-list` if ACAO also reflects          |
| other                                                          | low (unchanged)                                              |

### Request-header sources (step 8)

A finding whose value comes from a request header is scored by what an attacker can make a
victim's browser send:

- `Referer`: chars a browser percent-encodes in both the path and the query of a URL (`"`,
  `<`, `>`, space, `#`, controls) are dropped and the finding re-scored, never upwards. `'`
  stays: the path leaves it raw (Referrer-Policy: unsafe-url sends the full URL). No `javascript:` scheme
  ladder: a Referer starts with the attacker's http(s) origin. Host control stays.
- `Origin`: scored as it stands (a reflected Origin is CORS).
- any other request header: a finding above low is capped at low, gadget `header-source`.
  Server-side template injection is exempt.

### CRLF (Q12)

- Detection: a new response header `X-Rfl-<rand>` exists (structural, not char matching).
- Ladder after a confirmed header reflection, stop at first hit: `%0D%0A`, `%0A`,
  `%E5%98%8A%E5%98%8D`, `%C4%8A`, `%250D%250A`, literal `\r\n`.
- Follow-up body probe `<v><v><b>marker</b>`: body injection → **critical**; header-only →
  **high** (replaces today's flat critical).
- Header-only, on a response that is not a followed redirect: a probe
  `<v><b>marker</b><v>Content-Type: text/html;rfl=marker`. When the body echoes the markup raw
  and the injected type is the last Content-Type, after a non-HTML one, Chrome renders the body
  as HTML: `Response Splitting (CRLF, Content-Type override)`, **critical**. An injected type
  before the server's is not enough: Chrome took the server's `application/json` over
  `text/html;x="` (checked in headless Chromium, 2026-12-19).

### Missing charset (Q13)

- Gate: no charset in header, `<meta>` or BOM.
- Add `ESC $ B` and `ESC ( J` markers to the normal batch.
- ESC survives + JS-string/quoted-attribute context → **high**; other context → **medium**;
  ESC stripped → gadget `no-charset`.
- Labels: `Charset Sniffing (ISO-2022-JP, quoted)` high, `Charset Sniffing (ISO-2022-JP)` medium
  (one per param, beside its own finding), `No Charset Declared` gadget (once per page). Header
  sources take no escapes: a header value cannot carry ESC.

### Transformation bypasses (Q14)

- Second pass only for breakout chars that failed literally and would raise severity.
- Alternates: fullwidth (NFKC/best-fit), `%C0%BC` overlong, `%u003C`, `%253C`, `&lt;`/`&#60;`,
  `\u003c`/`\x3c`.
- Hit counts the char as allowed; REFLECTOR_DATA records `via` (e.g. `{"<": "fullwidth-nfkc"}`).
- Forms are written for one URL decode, so only URL, form-body and parameter-name values take
  them. Via names: `fullwidth-nfkc`, `overlong-utf8`, `percent-u`, `double-url`, `html-entity`,
  `html-entity-named`, `js-hex`, `js-unicode`.

### Wrapped values (Q15)

- New sources `UrlB64` / `BodyB64`: strict base64/base64url, ≥8 chars, printable UTF-8 or JSON
  (JSON leaves enumerated like `UrlJson`). Probes re-encode.
- JWT: decode payload, keep header/signature; reflection of a modified token → gadget
  `unverified-jwt`.
- Keys: `d[b64]` (whole text), `d[b64].a.b` (JSON leaf), `t[jwt].sub` (claim). An alphanumeric
  value whose length is a multiple of 4 fits both alphabets and is read as standard base64.
- `unverified-jwt` is set whenever a changed claim reflects: low when no char survives, the
  context's own severity when one breaks out.

### XML and SSE (Q16)

- Add `application/xml`, `text/xml`, `application/rss+xml`, `application/atom+xml` to default
  content types.
- XML classifier: text, attribute, CDATA, comment, PI. `<` `>` `=` + quote (or `]]>` + `<` in
  CDATA) → **high**; `xml-stylesheet href` host control → **high**.
- `text/event-stream`: LF survives → gadget `sse-injection`.
- XML types (`application/xml`, `text/xml`, RSS, Atom, RDF) get their own generator; SVG and XHTML
  stay with the HTML one. Labels `XML Text`, `XML Tag`, `XML Attribute (")`/`(')`, `XML CDATA`,
  `XML Comment`, `XML Processing Instruction`, `XML Stylesheet Host Control` (the host, or the
  whole href with a raw `/`). The closers are the enclosing quote, `]` `>`, `-` `>` and `?` `>`.
  Less than the full set is not confirmed, as in HTML text. Only raw chars count.
- An event stream is scanned whatever the content-type list says; CR or LF is the breakout,
  label `Event Stream`, always low.

## Gadgets

### Sink-fed JS strings (Q17)

- Direct (literal is the sink argument) and one-hop (`var X = "VAL"` / `obj.p = "VAL"` used in a
  sink), using the existing lexer. No new dependency.
- HTML/code sinks (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write(ln)`, `eval`,
  `Function`, string `setTimeout/setInterval`, jQuery `.html/.append/$()`) and runtime `<`
  possible (literal or `\x3c`/`\u003c`) → **critical**.
- URL sinks (`location`, `.href`, `.assign`, `.replace`, `window.open`, `.src/.href/.action`)
  with value at string start → Q2 ladder; `javascript:` → **critical**; host control →
  **medium**.
- Otherwise gadget `sink-fed-string`.

### Parameter names and raw URL (Q18)

- Once per endpoint, add `<randName>=<randValue>` (query; body for form POSTs).
- Name reflects → source `ParamName`, normal pipeline.
- Raw query reflects → source `RawUrl`; chars probed browser-encoded; only decoded reflections
  or browser-raw chars (`` ! $ ( ) * , ; : @ { } | \ ^ / ? ` ``) count. `'` is not browser-raw: it is
  in the WHATWG special-query percent-encode set, and Caido's proxy encodes it too.
- Both are reported on the original request; the report shows the added pair and the discovery
  response, since that is where the reflection was found.
- `Path` sources need no change: `mutateParamValue` already sends probe chars
  `encodeURIComponent`-encoded, as a browser would, so a raw `"` in the response means the
  server decoded it.

### Cache poisoning (Q19)

- Passive: confirmed `Header`/`Cookie` reflection on a cacheable response → gadget
  `cache-poison-candidate`.
- Active: once per endpoint, one request with `X-Forwarded-Host`, `X-Forwarded-Scheme`,
  `X-Forwarded-Proto`, `X-Host`, `X-Forwarded-Server`, `X-Original-URL`, `X-Rewrite-URL`,
  `Forwarded`, each with its own marker, always with a random cache-buster param. Hits become
  normal `Header` sources. Never verify keying.
- Cacheable: an `Age` or cache-status header (`X-Cache`, `CF-Cache-Status`, `Cache-Status`, …)
  reporting a hit or miss; else `Cache-Control` `s-maxage`/`max-age` above 0 or `public`, and
  not `no-store`/`private`; else a future `Expires`. `Vary: *` never; a source named in `Vary`
  is keyed and stays as it was. GET only.
- `X-Original-URL` and `X-Rewrite-URL` change the route, so they go in a second request, apart
  from the host headers. `Forwarded` is sent as `host=<marker>` and the route headers as
  `/<marker>`, and every probe keeps that prefix and gets a fresh cache-buster value.
- A capped request-header finding keeps the severity it had (`uncapped`) for the report.

### JSONP callbacks (Q20)

- Callback position + only identifier chars and `.` survive → gadget `jsonp-callback`, **low**.
- Session store of observed CSP `script-src` hosts by origin; a match on a different origin →
  `csp-bypass-for: [origins]`, **medium**. Correlation runs both ways in the store.
- Callback position: in a JS or JSON response, the value follows the body start, `;`, `}`, a
  comment, `&&` or `||` and precedes `(`. When no probe char survives, one request with
  `a.b` decides: called as `a.b` (chars `.`) or `ab` → `JSONP Callback`; anything else → none.
- Host sources only: `script-src`, else `default-src`; keywords, `*` and bare schemes are
  skipped, and `'strict-dynamic'` (browsers ignore hosts) gives none. Host wildcards, ports,
  path prefixes and the `http:`→`https:` upgrade follow CSP matching. An origin's sources are
  the union over every page seen, since pages can send different policies.
- A CSP seen after the callback raises a new finding on the stored JSONP request, labelled
  `JSONP Callback (CSP bypass)`; REFLECTOR_DATA carries `cspBypassFor`.

### Attribute gadgets (Q21)

| Attribute                                                   | Outcome                                                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `data-bind`                                                 | Q6 directive rule (critical with visible knockout, else gadget)                 |
| Bootstrap `data-(bs-)content/title/template/target`         | high if `<` survives and `data-(bs-)html=true`, else gadget `library-data-attr` |
| other `data-*`                                              | no flag                                                                         |
| `target`, `formtarget`                                      | gadget `target-control`                                                         |
| `rel`                                                       | gadget `rel-control`                                                            |
| `nonce`                                                     | gadget `nonce-reflect`                                                          |
| `integrity`, `crossorigin`                                  | gadget `sri-control`                                                            |
| `sandbox`, `allow`                                          | gadget `iframe-policy`                                                          |
| `type` on button/input, `form`, `formmethod`, `formenctype` | gadget `form-control`                                                           |
| `popovertarget`, `commandfor`, `command`                    | gadget `invoker-control`                                                        |
| `accesskey`                                                 | gadget `accesskey-control`                                                      |

Label `Attribute Control (<attr>)`, low. `rel` counts on `a`/`area`/`link`/`form`, `nonce` on
`script`/`style`/`link`, `sandbox`/`allow` on `iframe`, `type` and the invoker attributes on
`button`/`input`; the rest on any element. As with a meta tag, the param's own finding wins
when it is more severe (a quote that breaks out); the attribute finding carries no chars.

### Meta tags (Q22)

| Meta                                          | Outcome                                                                    |
| --------------------------------------------- | -------------------------------------------------------------------------- |
| `charset` / `http-equiv=Content-Type` charset | Q10 rule: high with another body reflection, else gadget `charset-control` |
| `name=referrer`                               | gadget `referrer-policy`                                                   |
| `http-equiv=Content-Security-Policy`          | gadget `meta-csp`; medium if `report-uri` injectable                       |
| `set-cookie`, `viewport`, `og:*`, …           | no change                                                                  |

Labels `Meta Charset Control` (`(body reflection)` when the body reflects other text),
`Meta Referrer Policy`, `Meta CSP` and `Meta CSP (report-uri)`. A meta finding replaces the
param's own unless that is more severe (a quote breaking out of the tag). For a CSP value `;`
is added to the probe; a raw `;` lets the value add its own report-uri.

### Raw query through a cache (Q25)

A browser percent-encodes `"` `'` `<` `>` in a query, so a page that echoes its raw query
undecoded is safe from a link: the probes come back encoded. A client that is not a browser
sends them raw, and a cache can then serve that copy to a browser. For a raw query finding the
probes leave at info or low, on a cacheable GET:

| What the cache does                                            | Outcome                                    |
| -------------------------------------------------------------- | ------------------------------------------ |
| Serves a request the copy stored for another query             | `unkeyed`, medium                          |
| Serves a plain-letter query the copy stored for an encoded one | `decoded-key`, medium                      |
| Keys the query as sent, and serves a repeat from storage       | `raw-key`, gadget `cache-poison-candidate` |

No probe sends raw chars: Caido percent-encodes `"` `'` `<` `>` in every request it sends, and
on a cache that ignores the query a raw probe would become the page every visitor is served.
An `x%22x` marker shows the echo is undecoded; the report asks for a manual check that raw chars
come back raw. `unkeyed` is proven when discovery is served a copy echoing the request's own
query and not the added pair, when the first cache probe is served discovery's copy, or when a
second query is served the first's copy. On a keyed cache, a query with `%41` is sent, then the
same query with `A`: served the `%41` copy, the cache decodes the query. Otherwise a repeat of the
`%41` query served from storage (`Age`, `X-Cache` and the like) shows a cache keying the query
as sent. REFLECTOR_DATA carries `rawQueryCache`.

## Delivery order (Q24)

- [x] 1. False-negative fixes: Q8 `</script>` row, A9 rawtext, Q9 name contexts
- [x] 2. Gadget channel (Q5)
- [x] 3. Extended probes toggle (Q23), with the first meaning probe
- [x] 4. URL attributes (Q2, Q3, Q4)
- [x] 5. Sink-fed JS strings (Q17)
- [x] 6. CSTI (Q6, Q8 templating rows, Q21 Knockout/Bootstrap)
- [x] 7. SSTI (Q7)
- [x] 8. Headers (Q12, Q10, Q11)
- [x] 9. Input sources (Q18 ParamName/RawUrl, Q15)
- [x] 10. Encoding (Q14, Q13, Q22)
- [x] 11. Cache (Q19)
- [x] 12. XML/SSE (Q16)
- [x] 13. JSONP/CSP correlation (Q20)
- [x] 14. Remaining gadget-only rows (Q21, Q11)

## Encoded payloads (E1–E15)

Agreed in a second grilling session (2026-12-11). Two questions: does a reflection the
_server_ decodes from an encoded value get found, and does an encoded reflection the _browser_
decodes where it lands get scored? Evidence (headless Chromium and Firefox, a simulated
decoding server) is in [encoding-matrix.md](encoding-matrix.md).

- **Live rule (E1).** The char that acts is `browser(server(sent))`. A form is live in a context
  when the breaker that context needs survives both layers as a working char: it breaks out, or
  it reaches something that runs it. A decoded but inert form (`&quot;` inside a plain
  attribute value) is not live.
- **Catalogue (E2).** Per breaker char: `%253C`, `%25253C`; `%u003C`, `%C0%BC`; fullwidth
  (NFKC); named entity with and without `;` (`&lt`, only `< > " &` have one) plus `&apos;`
  `&colon;` `&lpar;` `&rpar;` `&grave;` `&dollar;`; decimal, zero-padded decimal and no-`;`
  decimal; hex, `&#X`, padded hex and no-`;` hex; `\x3c`, `\u003c`, `\u{3c}`, `\74`, `\074`;
  CSS `\3c `; `+` for a space. `&#37;27` only inside a `javascript:` URL. Not covered: Python
  `\U`/`\N{}`, UTF-7, other stacked mixes.
- **Layout (E3).** Three requests per param: every parser-safe form (one marker each, all chars
  together), `%u` forms alone, overlong forms alone. A strict parser (Express qs, Java
  `URLDecoder`) leaves a whole value undecoded on one malformed escape, which hid every other
  form in the old single batch.
- **Blocked (E4).** A request is blocked when none of its markers comes back but a plain marker
  does (the existing refused test, `isolateBlocked`). A blocked request is split in half and
  re-sent until groups of three or fewer go one form at a time. Status codes alone are not used.
- **Sweep (E5).** Every breaker char the context needs that did not arrive live, whether or not
  it raises severity, goes through every form; every live form is recorded (no first-hit stop).
  Chars that arrived raw are skipped.
- **Decoded baseline (E6).** When the literal and the two URL-decoded searches miss, the value
  is searched again as the server would decode it: `+` as a space (also tried after a partial
  match), a third URL decode, HTML entities, JS escapes, NFKC, CSS escapes, `%uXXXX`. Only forms that
  differ from the raw value are tried, with the literal-match guards. A match only admits the
  param to probing; the decoder that matched is reported.
- **Browser-decoded contexts (E7).** Exploit when the encoded form arrives as-is in: an event
  handler JS string or `//` comment (all entity forms); the body of a `javascript:` URL (single
  `%xx`, `&#37;xx`, entity forms; only `%0A` ends a `//` comment, a decoded newline is
  stripped); a scheme position (`href`, iframe `src`, `action`, `formaction`, SVG `href`,
  `xlink:href`, `<animate values>`, `<set to>`: entity forms incl. `&colon;` and
  `java&Tab;script:`); `srcdoc` text, nested attribute or nested script string (entity forms);
  SVG/MathML `<script>` (entity forms); `data:` URLs in iframe `src`, `object data`, `script
src` (`%xx`, `&#37;xx`, entity forms). A `style` attribute CSS string broken by an entity
  quote is CSS injection (`cssInQuote`, medium), not script. JS escapes into a sink stay with
  Q17. Page JS that re-reads decoded text into `innerHTML` is out of scope here.
- **Report (E8).** `variants` replaces `via` in REFLECTOR_DATA:
  `{"<": [{"form": "&#x3c;", "via": "html-entity-hex", "layer": "server"}, …]}`. `layer` is
  `server` (the response holds the raw char) or `browser` (the response holds the form and the
  context decodes it). `chars` keeps every live char. The description gains an "Encodings that
  got through" table and one line counting refused forms. The test payload uses the first live
  form in catalogue order, a `browser`-layer form first in a browser-decoded context. The scheme
  ladder lists every variant that runs under `javascript:` (none when the plain scheme runs).
- **Severity (E9).** A char live through any form scores as if it arrived raw. The `style` and
  `srcdoc` attribute breakout (`scoring.ts`) also accepts a browser-layer entity quote.
- **Sources (E10).** The sweep and the decoded baseline cover URL, Body, ParamName, the JSON
  sources, **Cookie** and **Path** (every form fully percent-encoded on the wire). Header, B64
  and RawUrl stay out.
- **Toggle (E11).** Decoded baseline, browser-layer recognition and scoring are always on; the
  sweep stays behind Extended probes.
- **Harness (E12).** vuln-reflector `/decode[-strict]/<filter>/<decoder>/<context>` (filters
  `none`, `strip`, `waf`, `waf-canonical`; decoders `url`, `url2`, `entity`, `entity-hex`,
  `entity-named`, `js`, `js-octal`, `css`, `nfkc`, `percent-u`, `overlong`) and one named
  endpoint per browser-decoded context. Encoded original values are sent by `fullsuite.sh`.
- **Evidence (E13).** `scripts/encfuzz.py` and `docs/encoding-matrix.md`.
- **Engines (E15).** A context is live when it runs in any major engine; a finding names the
  engines where an engine-specific form works.

Bug found on the way: an event handler whose JS string is delimited by `&quot;` is scored
critical for `'`, which cannot end that string, and does not list `"`, which does.

### Delivery order (E14)

- [x] 0. Evidence and harness (E12, E13); before-baseline of the new endpoints
- [x] 1. `+` as a space and the decoded baseline (E6)
- [x] 2. `&quot;`-delimited handler string
- [x] 3. `javascript:` URL body: entity and `%xx` breakouts; `//` comment newline there and in
      event handlers (E7)
- [x] 4. SVG `animate`/`set`/`xlink:href` schemes and `data:` URLs (E7)
- [x] 5. `srcdoc` nested quote and `style` attribute entity quote (E7, E9)
- [x] 6. Catalogue, layout, bisection, full sweep and `variants` (E2–E5, E8, E9)
- [x] 7. Cookie and Path sources (E10)

Steps 3 and 4 change context decisions mirrored by param-repeater; each PR notes that its
parity corpus needs a rerun.
