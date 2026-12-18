<script setup lang="ts">
import Button from "primevue/button";
import Card from "primevue/card";
import InputNumber from "primevue/inputnumber";
import Textarea from "primevue/textarea";
import ToggleSwitch from "primevue/toggleswitch";
import {
  BOOLEAN_SETTING_KEYS,
  SETTINGS,
  type BooleanSettingKey,
  type SettingKey,
  type Settings,
} from "shared/settings";
import { reactive, ref } from "vue";

import { pluginSettings } from "#types";

const settings = pluginSettings();

const toggles = reactive(
  Object.fromEntries(BOOLEAN_SETTING_KEYS.map((key) => [key, settings.get(key)])) as Record<
    BooleanSettingKey,
    boolean
  >,
);
const probeConcurrency = ref(settings.get("probeConcurrency"));
const probeRatePerSecond = ref(settings.get("probeRatePerSecond"));
const noSniffContentTypes = ref(asLines(settings.get("noSniffContentTypes")));
const pathBlocklist = ref(asLines(settings.get("pathBlocklist")));
const saveError = ref("");

const CONTENT_TYPE_CHARACTER = /^[!#$%&'*+\-.^_`|~0-9A-Za-z/;=," ]+$/;

function asLines(entries: readonly string[]): string {
  return entries.join("\n");
}

function fromLines(text: string): string[] {
  return text.split("\n");
}

/** Saves a setting, showing the backend's message if it rejects the value. */
async function save<Key extends SettingKey>(
  key: Key,
  value: Settings[Key],
): Promise<Settings[Key] | undefined> {
  try {
    const saved = await settings.set(key, value);
    saveError.value = "";
    return saved;
  } catch (error) {
    saveError.value = String(error);
    return undefined;
  }
}

async function saveToggle(key: BooleanSettingKey, isOn: boolean): Promise<void> {
  toggles[key] = isOn;
  await save(key, isOn);
}

async function saveLimit(
  key: "probeConcurrency" | "probeRatePerSecond",
  value: number | null,
): Promise<void> {
  if (value !== null) {
    await save(key, value);
  }
}

async function saveContentTypes(types: readonly string[]): Promise<void> {
  const saved = await save("noSniffContentTypes", types);
  if (saved !== undefined) {
    noSniffContentTypes.value = asLines(saved);
  }
}

async function savePathBlocklist(patterns: readonly string[]): Promise<void> {
  const saved = await save("pathBlocklist", patterns);
  if (saved !== undefined) {
    pathBlocklist.value = asLines(saved);
  }
}

function blockInvalidContentType(event: InputEvent): void {
  const typed = event.data;
  if (typed !== null && !CONTENT_TYPE_CHARACTER.test(typed)) {
    event.preventDefault();
  }
}
</script>

<template>
  <Card class="p-6 bg-surface-0 dark:bg-surface-900 shadow rounded-xl">
    <template #title> <i class="fas fa-cog"></i> Settings </template>

    <template #content>
      <div class="space-y-6">
        <p v-if="saveError" class="text-sm text-red-500">{{ saveError }}</p>
        <div class="flex space-x-6 items-stretch">
          <!--Content type settings-->
          <div class="w-1/2 flex flex-col gap-3">
            <label class="text-lg block">
              {{ SETTINGS.noSniffContentTypes.label }}<br />
              <span class="text-sm text-muted">
                {{ SETTINGS.noSniffContentTypes.description }}
              </span>
            </label>

            <Textarea
              v-model="noSniffContentTypes"
              auto-resize
              rows="15"
              class="w-full"
              spellcheck="false"
              @beforeinput="blockInvalidContentType"
            />

            <div class="button-row" role="group">
              <Button
                label="Save Content Types"
                icon="fas fa-save"
                class="p-button-primary"
                @click="saveContentTypes(fromLines(noSniffContentTypes))"
              />
              <Button
                label="Reset Content Types"
                icon="fas fa-rotate-left"
                severity="secondary"
                @click="saveContentTypes(SETTINGS.noSniffContentTypes.default)"
              />
            </div>
          </div>
          <!--Toggle switches and path blocklist-->
          <div class="w-1/2 flex flex-col gap-3">
            <div class="flex flex-col gap-3">
              <div v-for="key in BOOLEAN_SETTING_KEYS" :key="key" class="flex items-center gap-2">
                <ToggleSwitch
                  :model-value="toggles[key]"
                  :input-id="key"
                  @update:model-value="(isOn: boolean) => saveToggle(key, isOn)"
                />
                <label
                  :for="key"
                  class="text-sm cursor-pointer select-none"
                  :class="{ 'font-semibold': key === 'enabled' }"
                  >{{ SETTINGS[key].label }}</label
                >
              </div>
            </div>

            <div class="flex flex-col gap-3">
              <label class="text-lg block">
                Probe Limits<br />
                <span class="text-sm text-muted">
                  Shared by every scan hitting the same registrable domain (e.g. api.example.com and
                  www.example.com).
                </span>
              </label>
              <div class="flex items-center gap-2">
                <InputNumber
                  v-model="probeConcurrency"
                  :min="SETTINGS.probeConcurrency.min"
                  :max="SETTINGS.probeConcurrency.max"
                  show-buttons
                  input-id="probeConcurrency"
                  @update:model-value="
                    (value: number | null) => saveLimit('probeConcurrency', value)
                  "
                />
                <label for="probeConcurrency" class="text-sm">{{
                  SETTINGS.probeConcurrency.label
                }}</label>
              </div>
              <div class="flex items-center gap-2">
                <InputNumber
                  v-model="probeRatePerSecond"
                  :min="SETTINGS.probeRatePerSecond.min"
                  :max="SETTINGS.probeRatePerSecond.max"
                  :min-fraction-digits="0"
                  :max-fraction-digits="2"
                  show-buttons
                  input-id="probeRatePerSecond"
                  @update:model-value="
                    (value: number | null) => saveLimit('probeRatePerSecond', value)
                  "
                />
                <label for="probeRatePerSecond" class="text-sm">{{
                  SETTINGS.probeRatePerSecond.label
                }}</label>
              </div>
            </div>

            <div class="flex flex-col gap-3 flex-1">
              <label class="text-lg block">
                {{ SETTINGS.pathBlocklist.label }}<br />
                <span class="text-sm text-muted">
                  {{ SETTINGS.pathBlocklist.description }}
                </span>
              </label>

              <Textarea
                v-model="pathBlocklist"
                auto-resize
                rows="8"
                class="w-full"
                spellcheck="false"
                placeholder="/metrics/\d+$&#10;/health&#10;/stats/"
              />

              <div class="button-row" role="group">
                <Button
                  label="Save Blocklist"
                  icon="fas fa-save"
                  class="p-button-primary"
                  @click="savePathBlocklist(fromLines(pathBlocklist))"
                />
                <Button
                  label="Clear Blocklist"
                  icon="fas fa-trash-can"
                  severity="secondary"
                  @click="savePathBlocklist([])"
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>
  </Card>
</template>

<style scoped>
.button-row {
  display: inline-flex;
  gap: 1rem;
  margin-top: auto;
}
</style>
