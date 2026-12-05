<script setup lang="ts">
import Card from "primevue/card"
import Textarea from "primevue/textarea"
import Button from "primevue/button"
import ToggleSwitch from 'primevue/toggleswitch';
import InputNumber from "primevue/inputnumber"
import { ref, onMounted, watch } from "vue"
import { Reflector } from "@/types"
import { DEFAULT_PROBE_CONCURRENCY, DEFAULT_PROBE_RATE_PER_SECOND } from "@/settings"

const enabled = ref(true)
const probeOutOfScope = ref(false)
const checkResponseHeaderReflections = ref(true)
const checkJsResponseReflections = ref(true)
const logUnconfirmedFindings = ref(false)
const logLowFindings = ref(false)
const logGadgetFindings = ref(true)
const extendedProbes = ref(true)
const noSniffContentTypes = ref<string>("")
const pathBlocklist = ref<string>("")
const probeConcurrency = ref<number>(DEFAULT_PROBE_CONCURRENCY)
const probeRatePerSecond = ref<number>(DEFAULT_PROBE_RATE_PER_SECOND)
const limitsError = ref("")
const loaded = ref(false)
const settings = Reflector.settings

const allowedRegex = /^[!#$%&'*+\-\.^_`|~0-9A-Za-z/;=," ]+$/

const validateBeforeInput = (event: InputEvent) => {
    const char = event.data
    // If the input data (character) exists and doesn't match the regex, block it
    if (char && !allowedRegex.test(char)) {
        event.preventDefault() // Prevent invalid input from being applied
    }
}

const saveContentTypes = async () => {
    if (loaded.value) {
        const typesSet = new Set<string>(
            noSniffContentTypes.value.split("\n")
                .map(s => s.trim())
                .filter(s => s.length > 0)
        )
        await settings.setNoSniffContentTypes(typesSet)
    }
}

const resetContentTypes = async () => {
    const defaultContentTypes = settings.getDefaultNoSniffContentTypes()
    noSniffContentTypes.value = Array.from(defaultContentTypes).sort().join("\n")
    if (loaded.value) {
        await settings.setNoSniffContentTypes(defaultContentTypes)
    }
}

const savePathBlocklist = async () => {
    if (loaded.value) {
        const patterns = pathBlocklist.value.split("\n")
            .map(s => s.trim())
            .filter(s => s.length > 0)
        await settings.setPathBlocklist(patterns)
    }
}

const clearPathBlocklist = async () => {
    pathBlocklist.value = ""
    if (loaded.value) {
        await settings.setPathBlocklist([])
    }
}

onMounted(async () => {
    enabled.value = settings.getEnabled() === true
    probeOutOfScope.value = settings.getProbeOutOfScope() === true
    checkResponseHeaderReflections.value = settings.getCheckResponseHeaderReflections() === true
    checkJsResponseReflections.value = settings.getCheckJsResponseReflections() === true
    logUnconfirmedFindings.value = settings.getLogUnconfirmedFindings() === true
    logLowFindings.value = settings.getLogLowFindings() === true
    logGadgetFindings.value = settings.getLogGadgetFindings() === true
    extendedProbes.value = settings.getExtendedProbes() === true
    noSniffContentTypes.value = Array.from(settings.getNoSniffContentTypes()).sort().join("\n")
    pathBlocklist.value = settings.getPathBlocklist().join("\n")
    probeConcurrency.value = settings.getProbeConcurrency()
    probeRatePerSecond.value = settings.getProbeRatePerSecond()
    await saveLimits(() => settings.setProbeConcurrency(probeConcurrency.value))
    await saveLimits(() => settings.setProbeRatePerSecond(probeRatePerSecond.value))
    settings.setEnabled(enabled.value)
    settings.setCheckResponseHeaderReflections(checkResponseHeaderReflections.value)
    settings.setCheckJsResponseReflections(checkJsResponseReflections.value)
    settings.setLogUnconfirmedFindings(logUnconfirmedFindings.value)
    settings.setLogLowFindings(logLowFindings.value)
    settings.setLogGadgetFindings(logGadgetFindings.value)
    settings.setExtendedProbes(extendedProbes.value)
    settings.setProbeOutOfScope(probeOutOfScope.value)
    settings.setNoSniffContentTypes(settings.getNoSniffContentTypes())
    settings.setPathBlocklist(settings.getPathBlocklist())
    loaded.value = true
})

watch(enabled, async (v) => {
    if (loaded.value) {
        await settings.setEnabled(v)
    }
})

watch(probeOutOfScope, async (v) => {
    if (loaded.value) {
        await settings.setProbeOutOfScope(v)
    }
})

watch(checkResponseHeaderReflections, async (v) => {
    if (loaded.value) {
        await settings.setCheckResponseHeaderReflections(v)
    }
})

watch(checkJsResponseReflections, async (v) => {
    if (loaded.value) {
        await settings.setCheckJsResponseReflections(v)
    }
})

// The backend rejects out-of-range values; show its message instead of failing silently.
async function saveLimits(save: () => Promise<void>) {
    try {
        await save()
        limitsError.value = ""
    } catch (e) {
        limitsError.value = `${e}`
    }
}

watch(probeConcurrency, async (v) => {
    if (loaded.value && v !== null) {
        await saveLimits(() => settings.setProbeConcurrency(v))
    }
})

watch(probeRatePerSecond, async (v) => {
    if (loaded.value && v !== null) {
        await saveLimits(() => settings.setProbeRatePerSecond(v))
    }
})

watch(logUnconfirmedFindings, async (v) => {
    if (loaded.value) {
        await settings.setLogUnconfirmedFindings(v)
    }
})

watch(logLowFindings, async (v) => {
    if (loaded.value) {
        await settings.setLogLowFindings(v)
    }
})

watch(logGadgetFindings, async (v) => {
    if (loaded.value) {
        await settings.setLogGadgetFindings(v)
    }
})

watch(extendedProbes, async (v) => {
    if (loaded.value) {
        await settings.setExtendedProbes(v)
    }
})

</script>

<template>
    <Card class="p-6 bg-surface-0 dark:bg-surface-900 shadow rounded-xl">
        <template #title>
            <i class="fas fa-cog"></i> Settings
        </template>

        <template #content>
            <div class="space-y-6">
                <div class="flex space-x-6 items-stretch">
                    <!--Content type settings-->
                    <div class="w-1/2 flex flex-col gap-3">
                        <label class="text-lg block">
                            Content Types<br />
                            <span class="text-sm text-muted">
                                Content-Type mime response headers that will be checked for reflected values *
                            </span>
                        </label>

                        <Textarea v-model="noSniffContentTypes" autoResize rows="15" class="w-full"
                            spellcheck="false" @beforeinput="validateBeforeInput" />

                        <div class="button-row" role="group">
                            <Button label="Save Content Types" icon="fas fa-save" class="p-button-primary"
                                @click="saveContentTypes" />
                            <Button label="Reset Content Types" icon="fas fa-rotate-left" severity="secondary"
                                @click="resetContentTypes" />
                        </div>
                    </div>
                    <!--Toggle switches and path blocklist-->
                    <div class="w-1/2 flex flex-col gap-3">
                        <div class="flex flex-col gap-3">
                            <div class="flex items-center gap-2">
                                <ToggleSwitch v-model="enabled" :disabled="!loaded" />
                                <label class="text-sm cursor-pointer select-none font-semibold">Enable scanning</label>
                            </div>
                            <div class="flex items-center gap-2">
                                <ToggleSwitch v-model="probeOutOfScope" :disabled="!loaded" />
                                <label class="text-sm cursor-pointer select-none">Probe out of scope requests</label>
                            </div>
                            <div class="flex items-center gap-2">
                                <ToggleSwitch v-model="checkResponseHeaderReflections" :disabled="!loaded" />
                                <label class="text-sm cursor-pointer select-none">Check for reflections in response headers</label>
                            </div>
                            <div class="flex items-center gap-2">
                                <ToggleSwitch v-model="checkJsResponseReflections" :disabled="!loaded" />
                                <label class="text-sm cursor-pointer select-none">Check for reflections in JavaScript responses (JSONP)</label>
                            </div>
                            <div class="flex items-center gap-2">
                                <ToggleSwitch v-model="logUnconfirmedFindings" :disabled="!loaded" />
                                <label class="text-sm cursor-pointer select-none">Log unconfirmed (encoded) findings</label>
                            </div>
                            <div class="flex items-center gap-2">
                                <ToggleSwitch v-model="logLowFindings" :disabled="!loaded" />
                                <label class="text-sm cursor-pointer select-none">Log low severity findings</label>
                            </div>
                            <div class="flex items-center gap-2">
                                <ToggleSwitch v-model="logGadgetFindings" :disabled="!loaded" />
                                <label class="text-sm cursor-pointer select-none">Log gadget findings (chain primitives, even when low)</label>
                            </div>
                            <div class="flex items-center gap-2">
                                <ToggleSwitch v-model="extendedProbes" :disabled="!loaded" />
                                <label class="text-sm cursor-pointer select-none">Extended probes (meaning probes, e.g. javascript: scheme variants; off = character probes only)</label>
                            </div>
                        </div>

                        <div class="flex flex-col gap-3">
                            <label class="text-lg block">
                                Probe Limits<br />
                                <span class="text-sm text-muted">
                                    Shared by every scan hitting the same registrable domain
                                    (e.g. api.example.com and www.example.com).
                                </span>
                            </label>
                            <div class="flex items-center gap-2">
                                <InputNumber v-model="probeConcurrency" :min="1" :max="50" showButtons
                                    :disabled="!loaded" inputId="probeConcurrency" />
                                <label for="probeConcurrency" class="text-sm">Probes in flight per domain</label>
                            </div>
                            <div class="flex items-center gap-2">
                                <InputNumber v-model="probeRatePerSecond" :min="0" :max="1000"
                                    :minFractionDigits="0" :maxFractionDigits="2" showButtons
                                    :disabled="!loaded" inputId="probeRatePerSecond" />
                                <label for="probeRatePerSecond" class="text-sm">Requests per second per domain (0 = no cap)</label>
                            </div>
                            <p v-if="limitsError" class="text-sm text-red-500">{{ limitsError }}</p>
                        </div>

                        <div class="flex flex-col gap-3 flex-1">
                            <label class="text-lg block">
                                Path Blocklist<br />
                                <span class="text-sm text-muted">
                                    Regex patterns matched against URL paths. One per line.
                                </span>
                            </label>

                            <Textarea v-model="pathBlocklist" autoResize rows="8" class="w-full"
                                spellcheck="false" placeholder="/metrics/\d+$&#10;/health&#10;/stats/" />

                            <div class="button-row" role="group">
                                <Button label="Save Blocklist" icon="fas fa-save" class="p-button-primary"
                                    @click="savePathBlocklist" />
                                <Button label="Clear Blocklist" icon="fas fa-trash-can" severity="secondary"
                                    @click="clearPathBlocklist" />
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
