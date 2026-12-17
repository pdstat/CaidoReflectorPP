# Reflector++

A [Caido](https://caido.io) plugin that detects HTTP parameter reflections in responses. It identifies where user-supplied input appears in HTML, JavaScript, CSS, JSON, and HTTP headers, probes which breakout characters pass through unfiltered, and scores findings by injection context and severity.

## Features

- **Active probing** -- sends context-aware probe characters to confirm which ones reflect unescaped
- **25 injection contexts** -- distinguishes script tags, quoted strings, template literals, event handlers, attributes, CSS, JSON, SVG, MathML, import maps, and more
- **Header reflection detection** -- scans response headers for reflected parameter values, including CRLF injection
- **Encoded signal detection** -- identifies URL-encoded (`%XX`), HTML entity (`&lt;`), and JSON Unicode (`\uXXXX`) reflections
- **Request header and path segment reflection** -- detects when `User-Agent`, `Referer`, custom headers, or URL path segments are reflected
- **Severity scoring** -- classifies findings as Critical, High, Medium, Low, or Info based on context and confirmed breakout characters
- **Deduplication** -- prevents duplicate findings for the same parameter/context/endpoint combination
- **Settings UI** -- configure content-type filtering, scope behavior, and encoded finding reporting from the Caido sidebar

## Installation

### From Source

Requires [Node.js](https://nodejs.org/) 22+ and [pnpm](https://pnpm.io/).

```bash
git clone https://github.com/pdstat/CaidoReflectorPP.git
cd CaidoReflectorPP
pnpm install
pnpm build
```

The build produces a plugin zip in `dist/`. Install it in Caido via **Settings > Plugins > Install Package**.

### Development

```bash
pnpm watch    # rebuild on file changes
pnpm typecheck # type-check all packages
pnpm lint     # lint with auto-fix
```

## How It Works

Reflector++ hooks into Caido's `onInterceptResponse` event. For every proxied response:

1. **Parameter enumeration** -- extracts parameters from the URL query string, request body, cookies, selected request headers (`User-Agent`, `Referer`, custom headers), and URL path segments.

2. **Header reflection check** -- scans response headers for literal matches of parameter values. If found, sends a confirmation probe with header-specific characters, then (Extended probes) tries CRLF variants that add a header of their own.

3. **Content-type gating** -- skips responses whose `Content-Type` doesn't match the configured allowlist (e.g., images and fonts are ignored). Analytics endpoints are also excluded.

4. **Body reflection check** -- parses the response body with an HTML parser to locate each parameter value in the DOM. Determines the injection context (script tag, attribute, CSS block, etc.) and generates context-specific probe characters.

5. **Probe execution** -- sends probe requests with batches of test characters wrapped in random markers. Analyzes the probe response to confirm which characters reflected in a valid injection context.

6. **Encoded signal merging** -- detects when values appear only in encoded form and records them as encoded-only signals.

7. **Scoring and reporting** -- classifies severity based on the confirmed context and breakout characters, then creates a Caido finding with structured data, snippets, and a suggested test payload.

## Detected Contexts

| Context                        | Description                                                                                                        | Example Breakout                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| Script                         | Unquoted JS in `<script>`                                                                                          | `</script><svg onload=...>`                                                     |
| Script String                  | Quoted JS string                                                                                                   | `"-alert(1)-"`                                                                  |
| JS Template Literal            | Backtick template string                                                                                           | `${alert(1)}`                                                                   |
| Event Handler                  | `on*` attribute                                                                                                    | `'-alert(1)-'`                                                                  |
| JavaScript URI                 | `javascript:` href/src                                                                                             | `javascript:alert(1)`                                                           |
| Data URI                       | `data:` src/href                                                                                                   | `data:text/html,<script>...`                                                    |
| HTML                           | Text content                                                                                                       | `<img onerror=...>`                                                             |
| HTML Comment                   | `<!-- ... -->`                                                                                                     | `--><svg onload=...>`                                                           |
| HTML Base Injection            | Early DOM before scripts                                                                                           | `<base href=//evil>`                                                            |
| Tag Attribute (quoted)         | `attr="value"`                                                                                                     | `" onmouseover=...`                                                             |
| Tag Attribute (unquoted)       | `attr=value`                                                                                                       | ` onmouseover=...`                                                              |
| Tag Attribute (encoded)        | Entity-escaped attribute                                                                                           | Informational                                                                   |
| RAWTEXT Element                | `<textarea>`, `<title>`, etc.                                                                                      | `</title><svg onload=...>`                                                      |
| SVG Context                    | Inside `<svg>`                                                                                                     | `<svg><script>...`                                                              |
| MathML Context                 | Inside `<math>`                                                                                                    | `<math><mtext><script>...`                                                      |
| Style                          | Unquoted CSS in `<style>`                                                                                          | `</style><svg onload=...>`                                                      |
| Style String                   | Quoted CSS string                                                                                                  | `');background:url(//evil)`                                                     |
| DOM Clobbering                 | `id`/`name` attributes                                                                                             | Prototype pollution via named access                                            |
| Client-Side Template Injection | `{{ }}` inside AngularJS/petite-vue scope, framework directives, underscore/Vue templates, Bootstrap `data-html`   | `{{constructor.constructor('alert(1)')()}}`                                     |
| Server-Side Template Injection | Template arithmetic (`{{ }}`, `${ }`, `<%= %>`, `#{ }`, `[[${ }]]`, `@( )`) evaluated by the server                | `{{7*'7'}}`                                                                     |
| Import Map                     | `<script type=importmap>`                                                                                          | Module URL redirection                                                          |
| Import Map String              | Import map quoted value                                                                                            | Module specifier hijack                                                         |
| JSON String                    | JSON string value                                                                                                  | Key/value injection                                                             |
| JSON Structure                 | Unquoted JSON position                                                                                             | Structure manipulation                                                          |
| Response Header                | Value in response header                                                                                           | Header injection                                                                |
| Content-Disposition Control    | Value sets the disposition type or the saved filename                                                              | `inline` + body `<` high; filename + body echo medium (reflected file download) |
| Content-Type Control           | Value sets the response MIME type, charset or Content-Type parameters (confirmed with `text/html` / `ISO-2022-JP`) | MIME + body `<` critical, MIME high; charset high with a body echo              |
| Response Splitting             | CRLF in response header (structural: an injected header comes back)                                                | Full response control; headers only is high                                     |

## Severity Model

| Tier         | When                                                                                                                                                                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Critical** | Response splitting into the body; JS URI; template literal with `${}` or backtick breakout; script with quote breakout or `<` escape; event handler with any chars                                                         |
| **High**     | CRLF header injection without body control; script contexts; event handlers (base); quoted attribute with quote breakout; import maps; data URI with chars; base injection with `<`; `Location`/`Set-Cookie`/`CSP` headers |
| **Medium**   | RAWTEXT with closing tag + `<`; SVG/MathML with `<`; HTML with `<`; CSS; unquoted attributes; JSON structure; DOM clobbering; general response headers                                                                     |
| **Low**      | Confirmed reflection without context-specific breakout                                                                                                                                                                     |
| **Info**     | Unconfirmed (literal reflection only, no dangerous chars); encoded-only signals                                                                                                                                            |

## Settings

Access settings from the Caido sidebar under the Reflector++ plugin page.

| Setting                            | Default  | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Probe out-of-scope requests        | Off      | Include requests outside Caido's configured scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Check response header reflections  | On       | Scan response headers for reflected parameter values                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Log unconfirmed (encoded) findings | Off      | Report URL-encoded, HTML-entity, and Unicode-escaped reflections as Info findings                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Extended probes                    | On       | Send meaning probes beyond single characters: a value that starts a URL attribute able to run `javascript:` (href, iframe src, form action, ...) is tried with scheme variants (`JaVaScRiPt:`, `java\tscript:`, entity and C0-prefixed forms), one request each, and reported as a JavaScript URI finding when one survives; a script string is traced to the DOM, code or navigation sink it feeds (`innerHTML`, `eval`, `location`, ...); each reflected parameter gets one template-arithmetic polyglot to detect server-side template injection; a confirmed response-header reflection is tried with CRLF variants (`%0D%0A`, `%0A`, Unicode low-byte, double-encoded, `\r\n`); a breakout char that fails literally and would raise severity is tried again in other forms (fullwidth, overlong UTF-8, `%u003C`, `%253C`, `&#60;`/`&lt;`, `\x3c`/`\u003c`) for URL and form values, and a form that comes back as the char is recorded as `via`; once per endpoint the request is re-sent with an extra random `name=value` pair to find pages that echo parameter names (`(param name)`) or the raw query (`(raw query)`) |
| Content-Type allowlist             | 16 types | MIME types that trigger body reflection scanning (editable, resettable to defaults)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Default content types: `text/html`, `application/xhtml+xml`, `application/xml`, `text/xml`, `application/rss+xml`, `application/atom+xml`, `image/svg+xml`, `text/xsl`, `application/vnd.wap.xhtml+xml`, `multipart/x-mixed-replace`, `application/rdf+xml`, `application/mathml+xml`, `application/json`, `text/vtt`, `text/cache-manifest`, and three additional browser-parsed types. XML types are read as XML (text, tag, attribute, CDATA, comment, processing instruction, `xml-stylesheet` host), not HTML. `text/event-stream` responses are always scanned for a raw line break in a field.

## Finding Format

Each finding includes:

- **Title** -- parameter name, context, and severity
- **Request metadata** -- method, URL, status code, content type, CSP and X-Content-Type-Options presence
- **Per-parameter details** -- source (URL/Body/Cookie/Header/Path/ParamName/RawUrl/UrlB64/BodyB64), reflected value, confirmation status, reflection count
- **Confirmed characters** -- which probe characters reflected unescaped in the injection context
- **Assessment** -- vulnerability description with a suggested test payload
- **Snippets** -- up to 3 response body excerpts showing the reflection in surrounding context
- **Structured data** -- machine-readable JSON in an HTML comment (`<!-- REFLECTOR_DATA [...] -->`) for automation
- **Gadgets** -- confirmed reflections that are not exploitable alone but useful in a chain (e.g. letters-only tag/attribute name control, the host of an image or other passive resource, a script string that reaches a DOM sink without a breakout, template delimiters with no framework in scope, a library data attribute such as `data-bind` with no library visible, a template engine error with no evaluated expression, Content-Type charset/parameter or Content-Disposition control with nothing in the body, a value in an isolation, cache, Link or Service-Worker-Allowed header, a request header a victim's browser does not send, a request header or cookie reflected on a cacheable response that does not `Vary` on it, an HTML page that declares no charset, a value in a meta referrer policy, CSP or charset, a JWT claim reflected after the token was changed without re-signing, a raw line break in a server-sent event field, a JSONP callback name filtered to identifier chars, or a value in an attribute such as `target`, `rel`, `nonce`, `integrity`, `sandbox`, a form or invoker attribute or `accesskey`) carry `gadget: true` and a `gadgetType`. They are reported even when low-severity findings are hidden, controlled by the "Log gadget findings" setting (on by default)

Findings are deduplicated by `METHOD:ENDPOINT|param@context`.

## Architecture

```
packages/
  backend/           Caido backend plugin (TypeScript)
    src/
      index.ts                 Event handler registration
      reflector++.ts           Main orchestration
      analysis/
        bodyReflection/        HTML parsing, probe generation, context detection
        headerReflection.ts    Response header scanning
        mergeEncodedSignals.ts Encoded-only signal detection
        scoring.ts             Severity classification
        reporting.ts           Finding report generation
        contextMap.ts          Context normalization to canonical names
        encodedSignalsStore.ts Encoded signal accumulation
      payload/
        responseBodyPayloadGenerator.ts    DOM-aware probe generation
        responseHeaderPayloadGenerator.ts  Header-specific probes
        jsonResponseBodyPayloadGenerator.ts JSON body probes
      stores/
        configStore.ts         Runtime settings singleton
        paramStore.ts          Parameter deduplication tracking
        errorStore.ts          Error tracking for retry avoidance
      utils/                   HTTP helpers, parameter enumeration, text matching
      core/                    Types and constants
  frontend/          Caido frontend plugin (Vue 3 + PrimeVue + Tailwind)
    src/
      views/Settings.vue       Settings page
      settings.ts              Settings persistence via Caido Storage SDK
```

## License

See repository for license information.
