import { gadgetFor, selectReportable } from "#analysis/gadgets";
import type { AnalyzedReflectedParameter, SeverityTier } from "#core/types";

function param(
  context: string,
  severity: SeverityTier,
  isConfirmed = true,
): AnalyzedReflectedParameter {
  return {
    name: "q",
    matches: [[0, 1]],
    context,
    severity,
    confirmed: isConfirmed,
  };
}

describe("gadgetFor", () => {
  test.each(["Tag Name", "Attribute Name", "Attribute Name (partial)"])(
    "a low %s reflection is a name-control gadget",
    (ctx) => {
      expect(gadgetFor(param(ctx, "low"))).toBe("name-control");
    },
  );

  test("a name reflection that breaks out is not a gadget", () => {
    expect(gadgetFor(param("Tag Name", "high"))).toBeUndefined();
  });

  test("a sealed script data block is an inert-script-block gadget", () => {
    expect(gadgetFor(param("Script Data Block", "low"))).toBe("inert-script-block");
  });

  test("a script data block with a </script> breakout is not a gadget", () => {
    expect(gadgetFor(param("Script Data Block", "critical"))).toBeUndefined();
  });

  test("an unconfirmed reflection is never a gadget", () => {
    expect(gadgetFor(param("Tag Name", "info", false))).toBeUndefined();
  });

  test("contexts outside the catalogue are not gadgets", () => {
    expect(gadgetFor(param("HTML", "low"))).toBeUndefined();
  });
});

describe("selectReportable", () => {
  const lowPlain = param("HTML", "low");
  const lowGadget = param("Tag Name", "low");
  const high = param("Script", "high");

  test("hides low findings but keeps low gadgets by default settings", () => {
    const out = selectReportable([lowPlain, lowGadget, high], { logLow: false, logGadgets: true });
    expect(out.map((param) => param.context)).toEqual(["Tag Name", "Script"]);
    expect(out[0]?.gadget).toBe("name-control");
  });

  test("hides low gadgets too when gadget logging is off", () => {
    const out = selectReportable([lowPlain, lowGadget, high], { logLow: false, logGadgets: false });
    expect(out.map((param) => param.context)).toEqual(["Script"]);
  });

  test("logging low findings keeps everything, still flagging the gadget", () => {
    const out = selectReportable([lowPlain, lowGadget], { logLow: true, logGadgets: false });
    expect(out).toHaveLength(2);
    expect(out[1]?.gadget).toBe("name-control");
  });

  test("does not mutate the input reflections", () => {
    selectReportable([lowGadget], { logLow: false, logGadgets: true });
    expect(lowGadget.gadget).toBeUndefined();
  });
});
