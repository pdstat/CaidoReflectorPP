import { Classic } from "@caido/primevue";
import PrimeVue from "primevue/config";
import { createApp } from "vue";

import { initPluginContext, pluginSettings } from "#types";
import "#styles/index.css";
import type { FrontendSDK } from "#types";
import SettingsPage from "#views/SettingsPage.vue";

// This is the entry point for the frontend plugin
export function init(sdk: FrontendSDK): void {
  initPluginContext(sdk);
  pluginSettings()
    .sendAllToBackend()
    .catch((error: unknown) => {
      console.error(
        `[Reflector++] Could not send the stored settings to the backend: ${String(error)}`,
      );
    });
  const app = createApp(SettingsPage);

  // Load the PrimeVue component library
  app.use(PrimeVue, {
    unstyled: true,
    pt: Classic,
  });

  // Create the root element for the app
  const root = document.createElement("div");
  Object.assign(root.style, {
    height: "100%",
    width: "100%",
  });

  // Set the ID of the root element
  // Replace this with the value of the prefixWrap plugin in caido.config.ts
  // This is necessary to prevent styling conflicts between plugins
  root.id = `plugin--reflector`;

  // Mount the app to the root element
  app.mount(root);

  // Add the page to the navigation
  // Make sure to use a unique name for the page
  sdk.navigation.addPage("/reflector-config", {
    body: root,
  });

  // Add a sidebar item
  sdk.sidebar.registerItem("Reflector++", "/reflector-config", {
    icon: "fas fa-biohazard",
  });
}
