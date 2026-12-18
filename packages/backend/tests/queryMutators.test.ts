import { mutateParamValue } from "#utils/query";
import type { ParamSource, RequestParameter } from "#core/types";
import { fakeSpec as caidoSpec } from "#fakes/caido";

interface SpecInit {
  query?: string;
  body?: string;
  cookie?: string;
}

// A spec of `init` whose setters only record their calls.
function fakeSpec(init: SpecInit) {
  const spec = caidoSpec({
    headers: init.cookie ? { Cookie: init.cookie } : {},
    ...(init.body === undefined ? {} : { body: init.body }),
  });
  spec.setQuery(init.query ?? "");
  return {
    ...spec,
    setQuery: vi.fn<(text: string) => void>(),
    setBody: vi.fn<(text: string) => void>(),
    setHeader: vi.fn<(name: string, value: string) => void>(),
  };
}

function param(source: ParamSource, extra: Partial<RequestParameter> = {}): RequestParameter {
  return { key: "data", value: "1", source, method: "GET", code: 200, ...extra };
}

function mutate(
  spec: Parameters<typeof mutateParamValue>[0],
  target: RequestParameter,
  value = "NEW",
) {
  const log = vi.fn<(msg: string) => void>();
  mutateParamValue(spec, target, value, { console: { log } });
  return log;
}

function json(value: unknown): string {
  return encodeURIComponent(JSON.stringify(value));
}

describe("mutateParamValue per source", () => {
  describe("Cookie", () => {
    test("replaces every cookie of the name, trimming names and dropping empty parts", () => {
      const spec = fakeSpec({ cookie: "a=1;  data =2 ;; bdata; data=3" });
      mutate(spec, param("Cookie"));
      expect(spec.setHeader).toHaveBeenCalledWith("Cookie", "a=1; data=NEW; bdata; data=NEW");
    });

    test.each([
      ["no Cookie header", undefined],
      ["no cookie of the name", "a=1; datax; xdata=2"],
    ])("leaves the header alone with %s", (_why, cookie) => {
      const spec = fakeSpec(cookie === undefined ? {} : { cookie });
      const log = mutate(spec, param("Cookie"));
      expect(spec.setHeader).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    });

    test("a spec without header methods is left alone without an error", () => {
      expect(mutate({}, param("Cookie"))).not.toHaveBeenCalled();
      const log = mutate({ getHeader: () => ["data=1"] }, param("Cookie"));
      expect(log).not.toHaveBeenCalled();
    });
  });

  describe("URL", () => {
    test("a spec without getQuery is left alone without an error", () => {
      const setQuery = vi.fn();
      expect(mutate({ setQuery }, param("URL"))).not.toHaveBeenCalled();
      expect(setQuery).not.toHaveBeenCalled();
    });

    test("a failing setter is logged", () => {
      const spec = {
        getQuery: () => "data=1",
        setQuery: () => {
          throw new Error("boom");
        },
      };
      expect(mutate(spec, param("URL"))).toHaveBeenCalledWith(
        "[Reflector++] mutateParamValue error: Error: boom",
      );
    });
  });

  describe("UrlJson", () => {
    function urlJson(extra: Partial<RequestParameter> = {}): RequestParameter {
      return param("UrlJson", { parentKey: "data", jsonPath: ["a"], ...extra });
    }

    test("sets the leaf in the first pair of the name that parses, keeping a + as a space", () => {
      const plus = json({ a: "1", b: "x+y" }).replace("%2B", "+");
      const query = `flag&other=${json({ a: "1" })}&data=%7Bbad&data=${plus}`;
      const spec = fakeSpec({ query });
      mutate(spec, urlJson());
      expect(spec.setQuery).toHaveBeenCalledWith(
        `flag&other=${json({ a: "1" })}&data=%7Bbad&data=${json({ a: "NEW", b: "x y" })}`,
      );
    });

    test("only the first parsing pair changes", () => {
      const spec = fakeSpec({ query: `data=${json({ a: "1" })}&data=${json({ a: "2" })}` });
      mutate(spec, urlJson());
      expect(spec.setQuery).toHaveBeenCalledWith(
        `data=${json({ a: "NEW" })}&data=${json({ a: "2" })}`,
      );
    });

    test.each([
      ["no parentKey", param("UrlJson", { jsonPath: ["a"] })],
      ["no jsonPath", param("UrlJson", { parentKey: "data" })],
      ["an empty jsonPath", urlJson({ jsonPath: [] })],
    ])("does nothing with %s", (_why, target) => {
      const spec = fakeSpec({ query: `%E0=${json({ a: "1" })}&data=${json({ a: "1" })}` });
      const log = mutate(spec, target);
      expect(spec.setQuery).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    });

    test("leaves a malformed value alone", () => {
      const spec = fakeSpec({ query: "data=%E0%A4%A" });
      mutate(spec, urlJson());
      expect(spec.setQuery).not.toHaveBeenCalled();
    });
  });

  describe("BodyJson", () => {
    function bodyJson(extra: Partial<RequestParameter> = {}): RequestParameter {
      return param("BodyJson", { parentKey: "data", jsonPath: ["a"], ...extra });
    }

    test("sets the leaf in the form pair", () => {
      const spec = fakeSpec({ body: `x=1&data=${json({ a: "1" })}` });
      mutate(spec, bodyJson());
      expect(spec.setBody).toHaveBeenCalledWith(`x=1&data=${json({ a: "NEW" })}`);
    });

    test.each([
      ["no body", {}, bodyJson()],
      ["no pair of the name", { body: "x=1" }, bodyJson()],
      ["no parentKey", { body: `%E0=${json({ a: "1" })}` }, param("BodyJson", { jsonPath: ["a"] })],
      [
        "no jsonPath",
        { body: `data=${json({ a: "1" })}` },
        param("BodyJson", { parentKey: "data" }),
      ],
      ["an empty jsonPath", { body: `data=${json({ a: "1" })}` }, bodyJson({ jsonPath: [] })],
    ])("does nothing with %s", (_why, init: SpecInit, target) => {
      const spec = fakeSpec(init);
      const log = mutate(spec, target);
      expect(spec.setBody).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    });
  });

  describe("BodyJsonRaw", () => {
    test.each([
      ["no body", {}, param("BodyJsonRaw", { jsonPath: ["a"] })],
      ["no jsonPath", { body: '{"a":"1"}' }, param("BodyJsonRaw")],
      ["an empty jsonPath", { body: '{"a":"1"}' }, param("BodyJsonRaw", { jsonPath: [] })],
      ["malformed JSON", { body: "{bad" }, param("BodyJsonRaw", { jsonPath: ["a"] })],
    ])("does nothing with %s", (_why, init: SpecInit, target) => {
      const spec = fakeSpec(init);
      const log = mutate(spec, target);
      expect(spec.setBody).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    });
  });

  describe("Body", () => {
    test("probes every pair of the name", () => {
      const spec = fakeSpec({ body: "data=1&x=2&data=3" });
      mutate(spec, param("Body"));
      expect(spec.setBody).toHaveBeenCalledWith("data=NEW&x=2&data=NEW");
    });

    test.each([
      ["no body", {}],
      ["an empty body", { body: "" }],
      ["no pair of the name", { body: "x=1" }],
    ])("does nothing with %s", (_why, init: SpecInit) => {
      const spec = fakeSpec(init);
      const log = mutate(spec, param("Body"));
      expect(spec.setBody).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    });
  });

  describe("Header", () => {
    test("strips only a leading header: prefix", () => {
      const spec = fakeSpec({});
      mutate(spec, param("Header", { key: "x-header:y" }));
      expect(spec.setHeader).toHaveBeenCalledWith("x-header:y", "NEW");
    });

    test("a spec without setHeader is left alone without an error", () => {
      expect(mutate({}, param("Header", { key: "header:X-Test" }))).not.toHaveBeenCalled();
    });
  });

  test("a source with no mutator is left alone without an error", () => {
    const spec = fakeSpec({ query: "data=1" });
    const log = mutate(spec, param("Unknown" as ParamSource));
    expect(spec.setQuery).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});
