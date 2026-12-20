// The host globals the engine uses beyond ECMAScript (docs/adr/0023). Caido's QuickJS,
// browsers and Node all provide them; tsconfig.engine.json loads no Node or DOM types.

declare class URL {
  constructor(url: string, base?: string);
  readonly hostname: string;
}

declare function setTimeout(handler: () => void, timeout?: number): unknown;
