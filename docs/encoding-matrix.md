# Encoding Matrix

Evidence behind the encoded-payload design (E1–E15 in
[reflection-gap-plan.md](reflection-gap-plan.md)). Two layers decide whether an encoded payload
acts: what the **server** decodes before writing the response, and what the **browser** decodes
where the text lands. The char that acts is `browser(server(sent))`.

## Browser layer

`scripts/encfuzz.py` puts a payload into each context with its breaker chars written in one of
25 encodings (everything else raw), loads the page and records whether the payload ran. Rerun:

```bash
python3 -m playwright install chromium firefox
python3 scripts/encfuzz.py --engines chromium,firefox --out /tmp/encfuzz > matrix.md
```

Encoding names: `url` `%27`, `url_x2` `%2527`, `url_x3` `%252527`, `url_overlong` `%C0%A7`,
`url_iis_u` `%u0027`, `ent_named` `&apos;`, `ent_named_nosemi` `&quot`, `ent_dec` `&#39;`,
`ent_dec_pad` `&#0000039;`, `ent_dec_nosemi` `&#39`, `ent_hex` `&#x27;`, `ent_hex_upper`
`&#X27;`, `ent_hex_pad` `&#x0000027;`, `ent_hex_nosemi` `&#x27`, `ent_double` `&amp;apos;`,
`ent_of_url` `&#37;27`, `url_of_ent` `%26%2339%3B`, `js_hex` `\x27`, `js_u4` `\u0027`, `js_ucb`
`\u{27}`, `js_oct` `\47`, `js_oct3` `\047`, `css` `\27 `, `ent_dec_octal_lookalike` `&#047;`
(HTML has no octal entity: this is decimal 47). "All entity forms" means every entity form the
char has (`'` has no `;`-less named form).

"Runs" means the payload executed; "Decoded, inert" means the browser decoded the breaker but
nothing ran. Encodings in neither column stayed as written.

Engines: chromium 145.0.7632.6, firefox 146.0.1

| Context                      | Runs (raw and encoded)                                                                                                     | Decoded, inert                                                                                       | Engines differ |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------- |
| `html_text`                  | raw                                                                                                                        | -                                                                                                    | -              |
| `attr_dq`                    | raw                                                                                                                        | ent_named, ent_dec, ent_dec_pad, ent_dec_nosemi, ent_hex, ent_hex_upper, ent_hex_pad, ent_hex_nosemi | -              |
| `attr_sq`                    | raw                                                                                                                        | all entity forms                                                                                     | -              |
| `attr_unq`                   | raw                                                                                                                        | all entity forms                                                                                     | -              |
| `attr_dq_tagclose`           | raw                                                                                                                        | all entity forms                                                                                     | -              |
| `handler_sq_str`             | raw, all entity forms                                                                                                      | all JS escapes                                                                                       | -              |
| `handler_dq_str`             | raw, all entity forms                                                                                                      | all JS escapes                                                                                       | -              |
| `handler_code`               | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `handler_line_comment`       | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `jsurl_sq_str`               | raw, url, all entity forms, ent_of_url                                                                                     | -                                                                                                    | -              |
| `jsurl_line_comment`         | url, ent_of_url                                                                                                            | -                                                                                                    | -              |
| `href_scheme`                | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `iframe_src_scheme`          | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `form_action_scheme`         | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `button_formaction_scheme`   | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `object_data_scheme`         | -                                                                                                                          | -                                                                                                    | -              |
| `embed_src_scheme`           | -                                                                                                                          | -                                                                                                    | -              |
| `meta_refresh_scheme`        | -                                                                                                                          | -                                                                                                    | -              |
| `svg_a_href_scheme`          | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `svg_xlink_href_scheme`      | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `svg_animate_values_scheme`  | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `svg_set_to_scheme`          | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `srcdoc_html`                | raw, ent_named, ent_dec, ent_dec_pad, ent_dec_nosemi, ent_hex, ent_hex_upper, ent_hex_pad, ent_hex_nosemi                  | -                                                                                                    | -              |
| `srcdoc_nested_attr_sq`      | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `srcdoc_nested_script_str`   | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `data_url_iframe`            | raw, url, ent_named, ent_dec, ent_dec_pad, ent_dec_nosemi, ent_hex, ent_hex_upper, ent_hex_pad, ent_hex_nosemi, ent_of_url | -                                                                                                    | -              |
| `data_url_object`            | raw, url, ent_named, ent_dec, ent_dec_pad, ent_dec_nosemi, ent_hex, ent_hex_upper, ent_hex_pad, ent_hex_nosemi, ent_of_url | -                                                                                                    | -              |
| `data_url_script_src`        | raw, url, all entity forms, ent_of_url                                                                                     | all JS escapes                                                                                       | -              |
| `script_sq_str`              | raw                                                                                                                        | all JS escapes                                                                                       | -              |
| `script_dq_str`              | raw                                                                                                                        | all JS escapes                                                                                       | -              |
| `script_tpl_interp`          | raw                                                                                                                        | js_hex, js_u4, js_ucb                                                                                | -              |
| `script_tpl_close`           | raw                                                                                                                        | js_hex, js_u4, js_ucb                                                                                | -              |
| `script_close`               | raw                                                                                                                        | -                                                                                                    | -              |
| `script_line_comment`        | raw                                                                                                                        | -                                                                                                    | -              |
| `script_str_innerhtml`       | raw, all JS escapes                                                                                                        | -                                                                                                    | -              |
| `script_str_href_sink`       | raw, all JS escapes                                                                                                        | -                                                                                                    | -              |
| `script_str_eval`            | raw, all JS escapes                                                                                                        | -                                                                                                    | -              |
| `json_block_parse_innerhtml` | raw, js_u4                                                                                                                 | -                                                                                                    | -              |
| `json_block_close`           | raw                                                                                                                        | -                                                                                                    | -              |
| `svg_script_sq_str`          | raw, all entity forms                                                                                                      | all JS escapes                                                                                       | -              |
| `svg_script_close`           | raw                                                                                                                        | -                                                                                                    | -              |
| `svg_text`                   | raw                                                                                                                        | all entity forms                                                                                     | -              |
| `math_text`                  | raw                                                                                                                        | all entity forms                                                                                     | -              |
| `svg_style`                  | raw                                                                                                                        | all entity forms                                                                                     | -              |
| `style_close`                | raw                                                                                                                        | -                                                                                                    | -              |
| `style_attr_css_str`         | -                                                                                                                          | raw, all entity forms                                                                                | -              |
| `textarea_close`             | raw                                                                                                                        | all entity forms                                                                                     | -              |
| `title_close`                | raw                                                                                                                        | all entity forms                                                                                     | -              |
| `noscript_close`             | raw                                                                                                                        | -                                                                                                    | -              |
| `xmp_close`                  | raw                                                                                                                        | -                                                                                                    | -              |
| `comment_close`              | raw                                                                                                                        | -                                                                                                    | -              |
| `dom_textcontent_innerhtml`  | raw, all entity forms                                                                                                      | -                                                                                                    | -              |
| `dom_dataset_innerhtml`      | raw, ent_named, ent_dec, ent_dec_pad, ent_dec_nosemi, ent_hex, ent_hex_upper, ent_hex_pad, ent_hex_nosemi                  | -                                                                                                    | -              |
| `dom_input_value_innerhtml`  | raw, ent_named, ent_dec, ent_dec_pad, ent_dec_nosemi, ent_hex, ent_hex_upper, ent_hex_pad, ent_hex_nosemi                  | -                                                                                                    | -              |

Reading the table:

- **Entities** are decoded in attribute values, text, RCDATA (`textarea`, `title`) and SVG/MathML
  content, never in `<script>`, `<style>`, `<xmp>`, `<noscript>`, comments or JSON blocks. Where
  the attribute value is itself code or a URL (event handlers, `javascript:` URLs, scheme
  positions, `srcdoc`, `data:` URLs) the decoded char acts. In a plain attribute value a decoded
  quote cannot end the value.
- A named entity **without `;`** (`&quot`, `&lt`) is not decoded inside an attribute when a
  letter, digit or `=` follows it (HTML's legacy rule), which is why `ent_named_nosemi` is
  missing from several attribute rows. A probe using that form needs a non-alphanumeric char
  after it.
- **Single `%xx`** is decoded only in `javascript:` and `data:` URLs. `%0A` is the only way to end
  a `//` comment in a `javascript:` URL: a raw or entity-decoded newline is stripped from URLs.
  The scheme itself must be literal: `javascript%3A` never runs.
- **JS escapes** (`\x`, `\u`, `\u{}`, octal) never end a string or close `</script>`; they act once
  the string reaches `innerHTML`, `eval` or a URL sink. Octal is a SyntaxError in template
  literals; `JSON.parse` accepts only `\uXXXX`.
- **CSS escapes, `%u`, overlong UTF-8 and double encodings** are never decoded by a browser.
- `object`/`embed` `javascript:` and meta refresh `javascript:` are blocked in both engines.
- `style_attr_css_str`: CSS cannot run script; "decoded" there means the CSS string was broken
  (the injected `color` applied). That is CSS injection, scored `cssInQuote`.
- `dom_*` rows need page script that reads decoded text back into `innerHTML`; they are out of
  scope for reflection scoring.
- WebKit was not run (missing host libraries in this environment).

## Server layer

A simulated server (Reflector++'s real `run()` with a mocked SDK, commit `70d3238`) reflected
the value into HTML text, a double-quoted attribute and a single-quoted script string.

**A. The original value arrives encoded and the server decodes it.** Found only when the plain
search or its first two URL decodes match:

| Sent                                                                     | Found |
| ------------------------------------------------------------------------ | ----- |
| `%3C`, `%253C`                                                           | yes   |
| `%25253C`                                                                | no    |
| `+` for a space (`a+b` reflected as `a b`)                               | no    |
| every entity form, every JS escape form, CSS `\3c `, `%u003C`, fullwidth | no    |

**B. A plain value, the server strips raw breakers and then decodes.** The Q14 alternates
(one batch with fullwidth, `%C0%BC`, `%u003C`, `%253C`, `&#60;`, `\x3c`, `\u003c`, `&lt;`)
found the bypass, with the first form recorded:

| Server's extra decode | Lenient URL parsing (PHP, Python) | Strict URL parsing (Express qs, Java) |
| --------------------- | --------------------------------- | ------------------------------------- |
| URL once more         | yes (`double-url`)                | no                                    |
| URL twice more        | yes                               | yes                                   |
| HTML entities         | yes (`html-entity`)               | no                                    |
| JS escapes            | yes (`js-hex`)                    | no                                    |
| NFKC                  | yes (`fullwidth-nfkc`)            | no                                    |
| overlong UTF-8        | yes                               | no                                    |
| `%u`                  | yes                               | yes                                   |
| CSS escapes           | no (no CSS form)                  | no                                    |

Under strict parsing one malformed escape (`%C0%BC`, `%u003C`) leaves the whole value
undecoded, so every other form in the same batch was lost. A server or WAF that decodes only
hex, padded or `;`-less entities, octal, `\u{}` or CSS escapes was missed: no such forms were
sent.

**Event handler delimited by `&quot;`.** For `onclick="show(&quot;VALUE&quot;)"` with the value
HTML-escaped, the finding was critical for `'` (which cannot end that string) and did not list
`"` (which does).

## Harness

vuln-reflector covers both layers: `/decode[-strict]/<filter>/<decoder>/<context>` for server
decoding (see its index page) and one named endpoint per browser-decoded context
(`/jsurl-entity`, `/jsurl-pct`, `/jsurl-urlencode`, `/jsurl-comment`, `/svg-animate-scheme`,
`/svg-set-scheme`, `/svg-xlink-scheme`, `/svg-animate-entity-scheme`, `/data-url-pct`,
`/data-url-entity`, `/data-url-urlencode`, `/srcdoc-nested-quote`,
`/style-attr-entity`, `/handler-quot-delim`, `/handler-comment`).
