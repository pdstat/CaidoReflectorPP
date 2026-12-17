import { mutateParamValue } from "#utils/query";
import type { RequestParameter } from "#core/types";

const sdk = () => ({ console: { log: vi.fn() } });

describe("query utilities", () => {
  describe("mutateParamValue", () => {
    test("updates URL query parameter", () => {
      const spec = {
        _query: "a=1&b=2",
        getQuery() {
          return this._query;
        },
        setQuery(q: string) {
          this._query = q;
        },
        getBody: (): undefined => undefined,
        setBody: (_: string) => {},
        getHeader: (_: string): undefined => undefined,
      } as any;
      const param: RequestParameter = {
        key: "b",
        value: "2",
        source: "URL",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(spec._query).toBe("a=1&b=zzz");
    });

    test.each([
      ["an encoded &, = and space", "keep=a%26b%3Dc%20d%23e&b=2", "keep=a%26b%3Dc%20d%23e&b=zzz"],
      ["a malformed % elsewhere", "keep=100%&b=2", "keep=100%&b=zzz"],
      ["a second = in another value", "tok=abc==&b=2", "tok=abc==&b=zzz"],
      ["an integer key before it", "b=2&10=x", "b=zzz&10=x"],
      ["a pair with no =", "flag&b=2", "flag&b=zzz"],
    ])("a URL probe keeps the rest of the query byte for byte: %s", (_why, query, expected) => {
      const spec = {
        _query: query,
        getQuery() {
          return this._query;
        },
        setQuery(q: string) {
          this._query = q;
        },
      } as any;
      const param: RequestParameter = {
        key: "b",
        value: "2",
        source: "URL",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(spec._query).toBe(expected);
    });

    test.each([
      ["a query value, encoded once", "URL", "a@b.com x", "a%40b.com%20xzzz"],
      ["a form value, encoded once", "Body", "a@b.com", "a%40b.com" + "zzz"],
    ])("a prefix goes in front of the probe: %s", (_why, source, prefix, expected) => {
      const spec = {
        _query: "q=a%40b.com",
        _body: "q=a%40b.com",
        getQuery() {
          return this._query;
        },
        setQuery(q: string) {
          this._query = q;
        },
        getBody() {
          return { toText: () => this._body };
        },
        setBody(b: string) {
          this._body = b;
        },
      } as any;
      const param = {
        key: "q",
        value: "a%40b.com",
        source,
        method: "GET",
        code: 200,
        valuePrefix: prefix,
      } as RequestParameter;
      mutateParamValue(spec, param, "zzz", sdk());
      expect(source === "URL" ? spec._query : spec._body).toBe(`q=${expected}`);
    });

    test("a prefix goes in front of a JSON leaf as text", () => {
      const spec = {
        _body: '{"email":"a@b.com"}',
        getBody() {
          return { toText: () => this._body };
        },
        setBody(b: string) {
          this._body = b;
        },
      } as any;
      const param = {
        key: "email",
        value: "a@b.com",
        source: "BodyJsonRaw",
        jsonPath: ["email"],
        method: "POST",
        code: 200,
        valuePrefix: "a@b.com",
      } as RequestParameter;
      mutateParamValue(spec, param, '"zzz', sdk());
      expect(JSON.parse(spec._body).email).toBe('a@b.com"zzz');
    });

    test("a URL probe matches an encoded key as sent", () => {
      const spec = {
        _query: "redirect%5Burl%5D=%2Fhome&x=1",
        getQuery() {
          return this._query;
        },
        setQuery(q: string) {
          this._query = q;
        },
      } as any;
      const param: RequestParameter = {
        key: "redirect%5Burl%5D",
        value: "%2Fhome",
        source: "URL",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(spec._query).toBe("redirect%5Burl%5D=zzz&x=1");
    });

    test("a URL probe sets every pair of a repeated name", () => {
      const spec = {
        _query: "id=1&x=%26&id=2",
        getQuery() {
          return this._query;
        },
        setQuery(q: string) {
          this._query = q;
        },
      } as any;
      const param: RequestParameter = {
        key: "id",
        value: "2",
        source: "URL",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(spec._query).toBe("id=zzz&x=%26&id=zzz");
    });

    test("a form probe keeps the other pairs byte for byte", () => {
      const spec = {
        _body: "csrf=a%2Bb%3D%3D&msg=hi&next=%2Fx%3Fa%3D1%26b%3D2",
        getQuery: () => "",
        getBody() {
          return { toText: () => this._body };
        },
        setBody(b: string) {
          this._body = b;
        },
      } as any;
      const param: RequestParameter = {
        key: "msg",
        value: "hi",
        source: "Body",
        method: "POST",
        code: 200,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(spec._body).toBe("csrf=a%2Bb%3D%3D&msg=zzz&next=%2Fx%3Fa%3D1%26b%3D2");
    });

    test("does nothing if URL parameter absent", () => {
      const spec = {
        _query: "a=1&b=2",
        getQuery() {
          return this._query;
        },
        setQuery(q: string) {
          this._query = q;
        },
        getBody: (): undefined => undefined,
        setBody: (_: string) => {},
        getHeader: (_: string): undefined => undefined,
      } as any;
      const param: RequestParameter = {
        key: "c",
        value: undefined,
        source: "URL",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "zzz", sdk());
      expect(spec._query).toBe("a=1&b=2");
    });

    test("JSON body unchanged if path missing", () => {
      const original = { user: { name: "alice" } };
      const spec = {
        _body: JSON.stringify(original),
        getBody() {
          return { toText: () => this._body };
        },
        setBody(v: string) {
          this._body = v;
        },
        getHeader(name: string) {
          return name === "Content-Type" ? ["application/json"] : undefined;
        },
        getQuery: () => "",
        setQuery: (_: string) => {},
      } as any;
      const param: RequestParameter = {
        key: "user.missing",
        value: undefined,
        source: "Body",
        method: "POST",
        code: 200,
      };
      mutateParamValue(spec, param, "X", sdk());
      expect(JSON.parse(spec._body)).toEqual(original);
    });

    test("updates form-urlencoded body when non-JSON", () => {
      const spec = {
        _body: "a=1&b=2",
        getBody() {
          return { toText: () => this._body };
        },
        setBody(v: string) {
          this._body = v;
        },
        getHeader: (_: string): undefined => undefined,
        getQuery: () => "",
        setQuery: (_: string) => {},
      } as any;
      const param: RequestParameter = {
        key: "b",
        value: "2",
        source: "Body",
        method: "POST",
        code: 200,
      };
      mutateParamValue(spec, param, "999", sdk());
      expect(spec._body).toBe("a=1&b=999");
    });

    test("updates BodyJson value within JSON in form body", () => {
      const json = JSON.stringify({ items: [{ id: "orig", name: "test" }] });
      const body = `other=keep&data=${encodeURIComponent(json)}`;
      const spec = {
        _body: body,
        getBody() {
          return { toText: () => this._body };
        },
        setBody(v: string) {
          this._body = v;
        },
        getHeader: (_: string): undefined => undefined,
        getQuery: () => "",
        setQuery: (_: string) => {},
      } as any;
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
      const pairs = spec._body.split("&");
      expect(pairs[0]).toBe("other=keep");
      const dataVal = decodeURIComponent(pairs[1].split("=")[1]);
      const parsed = JSON.parse(dataVal);
      expect(parsed.items[0].id).toBe("INJECTED");
      expect(parsed.items[0].name).toBe("test");
    });

    test("BodyJson mutation preserves other form params exactly", () => {
      const json = JSON.stringify({ val: "original" });
      const body = `token=abc%3D%3D&data=${encodeURIComponent(json)}&extra=x%26y`;
      const spec = {
        _body: body,
        getBody() {
          return { toText: () => this._body };
        },
        setBody(v: string) {
          this._body = v;
        },
        getHeader: (_: string): undefined => undefined,
        getQuery: () => "",
        setQuery: (_: string) => {},
      } as any;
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
      const parts = spec._body.split("&");
      expect(parts[0]).toBe("token=abc%3D%3D");
      expect(parts[2]).toBe("extra=x%26y");
    });

    test("updates BodyJsonRaw value within a raw JSON request body", () => {
      const spec = {
        _body: JSON.stringify({ outer: { tag: "orig" }, keep: "untouched" }),
        getBody() {
          return { toText: () => this._body };
        },
        setBody(v: string) {
          this._body = v;
        },
        getHeader: (_: string): undefined => undefined,
        getQuery: () => "",
        setQuery: (_: string) => {},
      } as any;
      const param: RequestParameter = {
        key: "body.outer.tag",
        value: "orig",
        source: "BodyJsonRaw",
        method: "POST",
        code: 200,
        jsonPath: ["outer", "tag"],
      };
      mutateParamValue(spec, param, "INJECTED", sdk());
      const parsed = JSON.parse(spec._body);
      expect(parsed.outer.tag).toBe("INJECTED");
      expect(parsed.keep).toBe("untouched");
    });

    test("updates BodyJsonRaw value at an array index path", () => {
      const spec = {
        _body: JSON.stringify({ items: ["a", "origvalue"] }),
        getBody() {
          return { toText: () => this._body };
        },
        setBody(v: string) {
          this._body = v;
        },
        getHeader: (_: string): undefined => undefined,
        getQuery: () => "",
        setQuery: (_: string) => {},
      } as any;
      const param: RequestParameter = {
        key: "body.items[1]",
        value: "origvalue",
        source: "BodyJsonRaw",
        method: "POST",
        code: 200,
        jsonPath: ["items", "1"],
      };
      mutateParamValue(spec, param, "XSS", sdk());
      expect(JSON.parse(spec._body).items).toEqual(["a", "XSS"]);
    });

    test("BodyJsonRaw leaves body unchanged on a missing path", () => {
      const original = JSON.stringify({ a: { b: "v" } });
      const spec = {
        _body: original,
        getBody() {
          return { toText: () => this._body };
        },
        setBody(v: string) {
          this._body = v;
        },
        getHeader: (_: string): undefined => undefined,
        getQuery: () => "",
        setQuery: (_: string) => {},
      } as any;
      const param: RequestParameter = {
        key: "body.a.missing.deep",
        value: "v",
        source: "BodyJsonRaw",
        method: "POST",
        code: 200,
        jsonPath: ["a", "missing", "deep"],
      };
      mutateParamValue(spec, param, "NEW", sdk());
      expect(spec._body).toBe(original);
    });

    test("updates UrlJson value within JSON in query string", () => {
      const json = JSON.stringify({ user: { name: "orig" } });
      const query = `other=keep&config=${encodeURIComponent(json)}`;
      const spec = {
        _query: query,
        getQuery() {
          return this._query;
        },
        setQuery(q: string) {
          this._query = q;
        },
        getBody: (): undefined => undefined,
        setBody: (_: string) => {},
        getHeader: (_: string): undefined => undefined,
      } as any;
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
      const pairs = spec._query.split("&");
      expect(pairs[0]).toBe("other=keep");
      const configVal = decodeURIComponent(pairs[1].split("=")[1]);
      const parsed = JSON.parse(configVal);
      expect(parsed.user.name).toBe("INJECTED");
    });

    test("BodyJson mutation handles + as space in form-encoded JSON", () => {
      const json = '{"asin":"hello world","tag":"keep"}';
      const encoded = encodeURIComponent(json).replace(/%20/g, "+");
      const body = `data=${encoded}`;
      const spec = {
        _body: body,
        getBody() {
          return { toText: () => this._body };
        },
        setBody(v: string) {
          this._body = v;
        },
        getHeader: (_: string): undefined => undefined,
        getQuery: () => "",
        setQuery: (_: string) => {},
      } as any;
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
      const dataVal = decodeURIComponent(spec._body.split("=")[1]);
      const parsed = JSON.parse(dataVal);
      expect(parsed.asin).toBe("INJECTED");
      expect(parsed.tag).toBe("keep");
    });

    test("updates Cookie value when present", () => {
      const spec = {
        _cookie: "sid=abc123; theme=light",
        getHeader: (name: string) => (name === "Cookie" ? [spec._cookie] : undefined),
        setHeader: (name: string, v: string) => {
          if (name === "Cookie") {
            spec._cookie = v;
          }
        },
        getQuery: () => "",
        setQuery: (_: string) => {},
        getBody: (): undefined => undefined,
        setBody: (_: string) => {},
      } as any;
      const param: RequestParameter = {
        key: "sid",
        value: "abc123",
        source: "Cookie",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "NEWSESSION", sdk());
      expect(spec._cookie).toBe("sid=NEWSESSION; theme=light");
    });

    test("updates request header value", () => {
      const spec = {
        _headers: { "User-Agent": "OriginalUA" } as Record<string, string>,
        setHeader(name: string, v: string) {
          this._headers[name] = v;
        },
        getHeader: (_: string): undefined => undefined,
        getQuery: () => "",
        setQuery: (_: string) => {},
        getBody: (): undefined => undefined,
        setBody: (_: string) => {},
      } as any;
      const param: RequestParameter = {
        key: "header:User-Agent",
        value: "OriginalUA",
        source: "Header",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "ProbeValue123", sdk());
      expect(spec._headers["User-Agent"]).toBe("ProbeValue123");
    });

    test("updates URL path segment by index", () => {
      const spec = {
        _path: "/gym.php/originalvalue/detail",
        getPath() {
          return this._path;
        },
        setPath(p: string) {
          this._path = p;
        },
        getHeader: (_: string): undefined => undefined,
        getQuery: () => "",
        setQuery: (_: string) => {},
        getBody: (): undefined => undefined,
        setBody: (_: string) => {},
      } as any;
      const param: RequestParameter = {
        key: "path:1:originalvalue",
        value: "originalvalue",
        source: "Path",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "INJECTED", sdk());
      expect(spec._path).toBe("/gym.php/INJECTED/detail");
    });

    test("path mutation encodes special characters", () => {
      const spec = {
        _path: "/page/target",
        getPath() {
          return this._path;
        },
        setPath(p: string) {
          this._path = p;
        },
        getHeader: (_: string): undefined => undefined,
        getQuery: () => "",
        setQuery: (_: string) => {},
        getBody: (): undefined => undefined,
        setBody: (_: string) => {},
      } as any;
      const param: RequestParameter = {
        key: "path:1:target",
        value: "target",
        source: "Path",
        method: "GET",
        code: 200,
      };
      mutateParamValue(spec, param, "a/b c", sdk());
      expect(spec._path).toBe("/page/a%2Fb%20c");
    });
  });
});
