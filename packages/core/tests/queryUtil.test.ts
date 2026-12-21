import { standardHooks } from "#core/hooks";
import { mutateParamValue } from "#utils/query";
import type { ParamSource, RequestParameter } from "#core/types";
import type { ProbeSpec } from "#core/http";
import { fakeSpec, type FakeHeaders } from "#fakes/caido";

function sdk() {
  return { hooks: standardHooks(vi.fn()) };
}

interface SpecState {
  query?: string;
  body?: string;
  path?: string;
  headers?: FakeHeaders;
}

function specWith(state: SpecState): ProbeSpec {
  const spec = fakeSpec({
    url: `https://example.com${state.path ?? "/"}`,
    headers: state.headers ?? {},
  });
  spec.setQuery(state.query ?? "");
  if (state.body !== undefined) {
    spec.setBody(state.body);
  }
  return spec;
}

function bodyOf(spec: ProbeSpec): string {
  return spec.getBody()?.toText() ?? "";
}

function parse(text: string): unknown {
  return JSON.parse(text);
}

describe("query utilities", () => {
  describe("mutateParamValue", () => {
    test("updates URL query parameter", () => {
      const spec = specWith({ query: "a=1&b=2" });
      const param: RequestParameter = {
        key: "b",
        value: "2",
        source: "URL",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(spec.getQuery()).toBe("a=1&b=zzz");
    });

    test.each([
      ["an encoded &, = and space", "keep=a%26b%3Dc%20d%23e&b=2", "keep=a%26b%3Dc%20d%23e&b=zzz"],
      ["a malformed % elsewhere", "keep=100%&b=2", "keep=100%&b=zzz"],
      ["a second = in another value", "tok=abc==&b=2", "tok=abc==&b=zzz"],
      ["an integer key before it", "b=2&10=x", "b=zzz&10=x"],
      ["a pair with no =", "flag&b=2", "flag&b=zzz"],
    ])("a URL probe keeps the rest of the query byte for byte: %s", (_why, query, expected) => {
      const spec = specWith({ query: query });
      const param: RequestParameter = {
        key: "b",
        value: "2",
        source: "URL",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(spec.getQuery()).toBe(expected);
    });

    test.each<[string, ParamSource, string, string]>([
      ["a query value, encoded once", "URL", "a@b.com x", "a%40b.com%20xzzz"],
      ["a form value, encoded once", "Body", "a@b.com", "a%40b.com" + "zzz"],
    ])("a prefix goes in front of the probe: %s", (_why, source, prefix, expected) => {
      const spec = specWith({ query: "q=a%40b.com", body: "q=a%40b.com" });
      const param: RequestParameter = {
        key: "q",
        value: "a%40b.com",
        source,
        method: "GET",
        code: 200,
        valuePrefix: prefix,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(source === "URL" ? spec.getQuery() : bodyOf(spec)).toBe(`q=${expected}`);
    });

    test("a prefix goes in front of a JSON leaf as text", () => {
      const spec = specWith({ body: '{"email":"a@b.com"}' });
      const param: RequestParameter = {
        key: "email",
        value: "a@b.com",
        source: "BodyJsonRaw",
        jsonPath: ["email"],
        method: "POST",
        code: 200,
        valuePrefix: "a@b.com",
      };
      mutateParamValue(spec, param, '"zzz', sdk());
      expect(parse(bodyOf(spec))).toMatchObject({ email: 'a@b.com"zzz' });
    });

    test("a URL probe matches an encoded key as sent", () => {
      const spec = specWith({ query: "redirect%5Burl%5D=%2Fhome&x=1" });
      const param: RequestParameter = {
        key: "redirect%5Burl%5D",
        value: "%2Fhome",
        source: "URL",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(spec.getQuery()).toBe("redirect%5Burl%5D=zzz&x=1");
    });

    test("a URL probe sets every pair of a repeated name", () => {
      const spec = specWith({ query: "id=1&x=%26&id=2" });
      const param: RequestParameter = {
        key: "id",
        value: "2",
        source: "URL",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(spec.getQuery()).toBe("id=zzz&x=%26&id=zzz");
    });

    test("a form probe keeps the other pairs byte for byte", () => {
      const spec = specWith({ body: "csrf=a%2Bb%3D%3D&msg=hi&next=%2Fx%3Fa%3D1%26b%3D2" });
      const param: RequestParameter = {
        key: "msg",
        value: "hi",
        source: "Body",
        method: "POST",
        code: 200,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(bodyOf(spec)).toBe("csrf=a%2Bb%3D%3D&msg=zzz&next=%2Fx%3Fa%3D1%26b%3D2");
    });

    test("does nothing if URL parameter absent", () => {
      const spec = specWith({ query: "a=1&b=2" });
      const param: RequestParameter = {
        key: "c",
        value: undefined,
        source: "URL",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(spec.getQuery()).toBe("a=1&b=2");
    });

    test("JSON body unchanged if path missing", () => {
      const original = { user: { name: "alice" } };
      const spec = specWith({
        body: JSON.stringify(original),
        headers: { "Content-Type": "application/json" },
      });
      const param: RequestParameter = {
        key: "user.missing",
        value: undefined,
        source: "Body",
        method: "POST",
        code: 200,
      };
      mutateParamValue(spec, param, "X", sdk());
      expect(parse(bodyOf(spec))).toEqual(original);
    });

    test("updates form-urlencoded body when non-JSON", () => {
      const spec = specWith({ body: "a=1&b=2" });
      const param: RequestParameter = {
        key: "b",
        value: "2",
        source: "Body",
        method: "POST",
        code: 200,
      };
      mutateParamValue(spec, param, "999", sdk());
      expect(bodyOf(spec)).toBe("a=1&b=999");
    });

    test("updates BodyJson value within JSON in form body", () => {
      const json = JSON.stringify({ items: [{ id: "orig", name: "test" }] });
      const body = `other=keep&data=${encodeURIComponent(json)}`;
      const spec = specWith({ body: body });
      const param: RequestParameter = {
        key: "data.items[0].id",
        value: "orig",
        source: "BodyJson",
        method: "POST",
        code: 200,
        parentKey: "data",
        jsonPath: ["items", "0", "id"],
      };
      mutateParamValue(spec, param, "INJECTED", sdk());
      const pairs = bodyOf(spec).split("&");
      expect(pairs[0]).toBe("other=keep");
      const dataVal = decodeURIComponent(pairs[1]?.split("=")[1] ?? "");
      expect(parse(dataVal)).toMatchObject({ items: [{ id: "INJECTED", name: "test" }] });
    });

    test("BodyJson mutation preserves other form params exactly", () => {
      const json = JSON.stringify({ val: "original" });
      const body = `token=abc%3D%3D&data=${encodeURIComponent(json)}&extra=x%26y`;
      const spec = specWith({ body: body });
      const param: RequestParameter = {
        key: "data.val",
        value: "original",
        source: "BodyJson",
        method: "POST",
        code: 200,
        parentKey: "data",
        jsonPath: ["val"],
      };
      mutateParamValue(spec, param, "NEW", sdk());
      const parts = bodyOf(spec).split("&");
      expect(parts[0]).toBe("token=abc%3D%3D");
      expect(parts[2]).toBe("extra=x%26y");
    });

    test("updates BodyJsonRaw value within a raw JSON request body", () => {
      const spec = specWith({
        body: JSON.stringify({ outer: { tag: "orig" }, keep: "untouched" }),
      });
      const param: RequestParameter = {
        key: "body.outer.tag",
        value: "orig",
        source: "BodyJsonRaw",
        method: "POST",
        code: 200,
        jsonPath: ["outer", "tag"],
      };
      mutateParamValue(spec, param, "INJECTED", sdk());
      expect(parse(bodyOf(spec))).toMatchObject({ outer: { tag: "INJECTED" }, keep: "untouched" });
    });

    test("updates BodyJsonRaw value at an array index path", () => {
      const spec = specWith({ body: JSON.stringify({ items: ["a", "origvalue"] }) });
      const param: RequestParameter = {
        key: "body.items[1]",
        value: "origvalue",
        source: "BodyJsonRaw",
        method: "POST",
        code: 200,
        jsonPath: ["items", "1"],
      };
      mutateParamValue(spec, param, "XSS", sdk());
      expect(parse(bodyOf(spec))).toEqual({ items: ["a", "XSS"] });
    });

    test("BodyJsonRaw leaves body unchanged on a missing path", () => {
      const original = JSON.stringify({ a: { b: "v" } });
      const spec = specWith({ body: original });
      const param: RequestParameter = {
        key: "body.a.missing.deep",
        value: "v",
        source: "BodyJsonRaw",
        method: "POST",
        code: 200,
        jsonPath: ["a", "missing", "deep"],
      };
      mutateParamValue(spec, param, "NEW", sdk());
      expect(bodyOf(spec)).toBe(original);
    });

    test("updates UrlJson value within JSON in query string", () => {
      const json = JSON.stringify({ user: { name: "orig" } });
      const query = `other=keep&config=${encodeURIComponent(json)}`;
      const spec = specWith({ query: query });
      const param: RequestParameter = {
        key: "config.user.name",
        value: "orig",
        source: "UrlJson",
        method: "GET",
        code: 200,
        parentKey: "config",
        jsonPath: ["user", "name"],
      };
      mutateParamValue(spec, param, "INJECTED", sdk());
      const pairs = spec.getQuery().split("&");
      expect(pairs[0]).toBe("other=keep");
      const configVal = decodeURIComponent(pairs[1]?.split("=")[1] ?? "");
      expect(parse(configVal)).toMatchObject({ user: { name: "INJECTED" } });
    });

    test("BodyJson mutation handles + as space in form-encoded JSON", () => {
      const json = '{"asin":"hello world","tag":"keep"}';
      const encoded = encodeURIComponent(json).replace(/%20/g, "+");
      const body = `data=${encoded}`;
      const spec = specWith({ body: body });
      const param: RequestParameter = {
        key: "data.asin",
        value: "hello world",
        source: "BodyJson",
        method: "POST",
        code: 200,
        parentKey: "data",
        jsonPath: ["asin"],
      };
      mutateParamValue(spec, param, "INJECTED", sdk());
      const dataVal = decodeURIComponent(bodyOf(spec).split("=")[1] ?? "");
      expect(parse(dataVal)).toMatchObject({ asin: "INJECTED", tag: "keep" });
    });

    test("updates Cookie value when present", () => {
      const spec = specWith({ headers: { Cookie: "sid=abc123; theme=light" } });
      const param: RequestParameter = {
        key: "sid",
        value: "abc123",
        source: "Cookie",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "NEWSESSION", sdk());
      expect(spec.getHeader("Cookie")?.[0]).toBe("sid=NEWSESSION; theme=light");
    });

    test("updates request header value", () => {
      const spec = specWith({ headers: { "User-Agent": "OriginalUA" } });
      const param: RequestParameter = {
        key: "header:User-Agent",
        value: "OriginalUA",
        source: "Header",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "ProbeValue123", sdk());
      expect(spec.getHeader("User-Agent")?.[0]).toBe("ProbeValue123");
    });

    test("updates URL path segment by index", () => {
      const spec = specWith({ path: "/gym.php/originalvalue/detail" });
      const param: RequestParameter = {
        key: "path:1:originalvalue",
        value: "originalvalue",
        source: "Path",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "INJECTED", sdk());
      expect(spec.getPath()).toBe("/gym.php/INJECTED/detail");
    });

    test("path mutation encodes special characters", () => {
      const spec = specWith({ path: "/page/target" });
      const param: RequestParameter = {
        key: "path:1:target",
        value: "target",
        source: "Path",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "a/b c", sdk());
      expect(spec.getPath()).toBe("/page/a%2Fb%20c");
    });
  });
});
