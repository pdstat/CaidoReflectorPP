// tailwindcss-primeui ships no types; it exports one Tailwind plugin.
declare module "tailwindcss-primeui" {
  import type plugin from "tailwindcss/plugin";

  const primeui: ReturnType<typeof plugin>;
  export default primeui;
}
