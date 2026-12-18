// Types a .vue import for tools that read .ts files without Vue's compiler (typed lint);
// vue-tsc resolves the real component and ignores this.
declare module "*.vue" {
  import type { DefineComponent } from "vue";

  const component: DefineComponent;
  export default component;
}
