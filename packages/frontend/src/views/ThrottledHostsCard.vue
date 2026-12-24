<script setup lang="ts">
import Card from "primevue/card";
import Button from "primevue/button";
import DataTable from "primevue/datatable";
import Column from "primevue/column";
import { ref, onMounted, onUnmounted } from "vue";
import { pluginSdk, type FrontendSDK } from "#types";

type Backend = FrontendSDK["backend"];
type ThrottledHost = Awaited<ReturnType<Backend["getThrottledHosts"]>>[number];
type ScanDrops = Awaited<ReturnType<Backend["getScanDrops"]>>;

const REFRESH_MS = 5000;
const MILLIS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;

const hosts = ref<ThrottledHost[]>([]);
const drops = ref<ScanDrops>({ pending: 0, retried: 0, missed: 0, missedRequests: [] });
const error = ref("");
let timer: ReturnType<typeof setInterval> | undefined;

async function refresh() {
  try {
    hosts.value = await pluginSdk().backend.getThrottledHosts();
    drops.value = await pluginSdk().backend.getScanDrops();
    error.value = "";
  } catch (caught) {
    error.value = `Could not load throttled hosts: ${String(caught)}`;
  }
}

async function reset(host: string) {
  try {
    await pluginSdk().backend.resetThrottledHost(host);
  } catch (caught) {
    error.value = `Could not reset ${host}: ${String(caught)}`;
  }
  await refresh();
}

function remaining(millis: number) {
  const seconds = Math.ceil(millis / MILLIS_PER_SECOND);
  return seconds >= SECONDS_PER_MINUTE
    ? `${String(Math.floor(seconds / SECONDS_PER_MINUTE))}m ${String(seconds % SECONDS_PER_MINUTE)}s`
    : `${String(seconds)}s`;
}

onMounted(async () => {
  const firstRefresh = refresh();
  timer = setInterval(() => {
    void refresh();
  }, REFRESH_MS);
  await firstRefresh;
});

onUnmounted(() => {
  if (timer !== undefined) {
    clearInterval(timer);
  }
});
</script>

<template>
  <Card class="p-6 bg-surface-0 dark:bg-surface-900 shadow rounded-xl">
    <template #title> <i class="fas fa-gauge-high"></i> Throttled hosts </template>
    <template #subtitle>
      Domains that answered 429 (or 503 with Retry-After) are paused; repeated blocks open a circuit
      breaker and stop probing them for 15 minutes. A scan interrupted by a block, or left waiting
      too long behind other scans of its domain, is dropped and runs once more when the domain is
      idle; dropped again, it is missed: what it had confirmed is reported, marked incomplete.
    </template>

    <template #content>
      <p v-if="error" class="text-sm text-red-500">{{ error }}</p>
      <p v-if="hosts.length === 0" class="text-sm text-muted">No domains are throttled.</p>
      <DataTable v-else :value="hosts" data-key="host" size="small">
        <Column field="host" header="Domain" />
        <Column header="State">
          <template #body="{ data }">
            {{ data.state === "circuit-open" ? "Circuit open" : "Cooling down" }}
          </template>
        </Column>
        <Column header="Time left">
          <template #body="{ data }">{{ remaining(data.remainingMs) }}</template>
        </Column>
        <Column field="recentBlocks" header="Blocks (2 min)" />
        <Column field="queued" header="Queued" />
        <Column header="">
          <template #body="{ data }">
            <Button
              label="Reset"
              icon="fas fa-rotate-left"
              severity="secondary"
              size="small"
              @click="reset(data.host)"
            />
          </template>
        </Column>
      </DataTable>
      <p class="text-sm mt-4">
        Dropped scans: {{ drops.pending }} waiting to retry · {{ drops.retried }} retried ·
        {{ drops.missed }} missed
      </p>
      <div v-if="drops.missedRequests.length" class="mt-2">
        <p class="text-sm text-muted">
          Missed (newest first), not fully scanned; revisit to scan them:
        </p>
        <ul class="text-sm font-mono">
          <li v-for="(r, i) in drops.missedRequests" :key="i">{{ r }}</li>
        </ul>
      </div>
    </template>
  </Card>
</template>
