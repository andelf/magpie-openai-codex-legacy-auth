import { readFileSync } from "node:fs"
import { accountId, createOAuth } from "./oauth.js"
import { codexFetch } from "./responses.js"

const ID = "openai-codex-legacy"
const BASE = "https://chatgpt.com/backend-api/codex"
const ICON = `data:image/svg+xml;base64,${readFileSync(new URL("./icon.svg", import.meta.url)).toString("base64")}`

// CLIENT_VERSION is the Codex CLI the model list is asked as. The backend
// hides models newer than the client it is told: 0.161.1 was given only the
// 8 older slugs, while 0.170.0 and up also list gpt-6.2-*. Keep it near the
// Codex CLI on this machine (0.173.0) and check it when the list goes stale.
const CLIENT_VERSION = "0.173.0"

// FALLBACK_MODELS is the backend's current visible list (client_version
// 0.190.0): slug, display name, context window, its default effort and the
// efforts it takes. defaultEffort is recorded for reference: Magpie picks
// the effort an agent starts at itself. The list is used until a signed-in
// account's list arrives, so the provider isn't empty. visibility "hide"
// models (gpt-reserve, codex-auto-review) are left out, as models() filters
// them.
const FALLBACK_MODELS = [
  { slug: "gpt-6.2-sol", name: "GPT-6.2-Sol", context: 500000, defaultEffort: "medium", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6.2-astra", name: "GPT-6.2-Astra", context: 272000, defaultEffort: "low", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6.1-terra", name: "GPT-6.1 Terra", context: 500000, defaultEffort: "low", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6.1-sol", name: "GPT-6.1-Sol", context: 500000, defaultEffort: "medium", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6-astra", name: "GPT-6-Astra", context: 272000, defaultEffort: "low", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6-sol", name: "GPT-6-Sol", context: 272000, defaultEffort: "medium", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6-luna", name: "GPT-6-Luna", context: 272000, defaultEffort: "medium", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", context: 272000, defaultEffort: "medium", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-5.6-terra", name: "GPT-5.6-Terra", context: 272000, defaultEffort: "medium", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-5.6-luna", name: "GPT-5.6-Luna", context: 272000, defaultEffort: "medium", efforts: ["low", "medium", "high", "xhigh", "max"] },
]

// variantsOf is the reasoning levels as OpenCode variants: one per effort.
const variantsOf = (efforts) => Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]))

// fallbackModels is FALLBACK_MODELS as OpenCode's provider config models
// record, the shape host.js's info() reads. Output is left out: the backend
// returns max_output_tokens null, and 0 tells Magpie to take models.dev's.
function fallbackModels() {
  return Object.fromEntries(FALLBACK_MODELS.map((m) => [m.slug, {
    id: m.slug,
    name: m.name,
    limit: { context: m.context },
    reasoning: true,
    attachment: true,
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    variants: variantsOf(m.efforts),
  }]))
}

export const OpenAICodexLegacyPlugin = async ({ client, magpie }) => {
  const oauth = createOAuth()
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const given = cfg.provider[ID]?.models
      cfg.provider[ID] = {
        ...cfg.provider[ID],
        name: "OpenAI Codex (legacy OAuth)",
        npm: "@ai-sdk/openai",
        api: BASE,
        // the static list until the account's own arrives; models() then
        // replaces it with what the backend lists
        models: given && Object.keys(given).length ? given : fallbackModels(),
      }
    },
    provider: {
      id: ID,
      async models(provider, { auth }) {
        if (auth?.type !== "oauth") return provider.models
        const response = await fetch(`${BASE}/models?client_version=${CLIENT_VERSION}`, {
          headers: {
            authorization: `Bearer ${auth.access}`,
            "chatgpt-account-id": accountId(auth.access),
            originator: "codex_cli_rs",
          },
          signal: AbortSignal.timeout(30_000),
        })
        if (!response.ok) throw new Error(`Codex model list failed (HTTP ${response.status})`)
        const data = await response.json()
        if (!Array.isArray(data.models)) throw new Error("Invalid Codex model list")
        return Object.fromEntries(data.models.filter((m) => typeof m.slug === "string" && m.slug && m.visibility !== "hide").map((m) => [m.slug, {
          id: m.slug,
          providerID: ID,
          name: m.display_name || m.slug,
          api: { id: m.slug, url: BASE, npm: "@ai-sdk/openai" },
          // max_output_tokens is null now: leave output out rather than
          // publish 0 as a limit, so Magpie takes models.dev's figure
          limit: { context: m.context_window ?? 0, ...(m.max_output_tokens > 0 ? { output: m.max_output_tokens } : {}) },
          capabilities: {
            temperature: false, reasoning: true, attachment: true, toolcall: true,
            input: { text: true, image: true }, output: { text: true },
          },
          variants: variantsOf((m.supported_reasoning_levels ?? []).filter((r) => typeof r.effort === "string").map((r) => r.effort)),
        }]))
      },
    },
    auth: {
      provider: ID,
      icon: ICON,
      methods: [
        { type: "oauth", label: "Browser login (paste callback URL)", authorize: () => oauth.browser() },
        { type: "oauth", label: "Device code login (headless)", authorize: () => oauth.device() },
      ],
      // Magpie serializes this per account and persists the rotated tokens.
      refresh: (auth) => oauth.refresh(auth),
      loader: async (getAuth) => {
        // OpenCode does not call Magpie's refresh hook. Its fallback is also
        // serialized per loader/account, never shared between different users.
        let renewing
        async function credentials() {
          let auth = await getAuth()
          if (auth?.type !== "oauth") throw new Error("Sign in to OpenAI Codex (legacy) first")
          if (auth.expires <= Date.now()) {
            // Do not compete with the host's refresh still running after its
            // bounded wait, or reuse a refresh token after a failed renewal.
            if (magpie) throw new Error("Codex token is expired and renewal has not completed; retry or sign in again")
            renewing ??= (async () => {
              const updated = { ...auth, ...await oauth.refresh(auth) }
              await client.auth.set({ path: { id: ID }, body: updated })
              return updated
            })().finally(() => { renewing = undefined })
            auth = await renewing
          }
          return auth
        }
        return { apiKey: "oauth", fetch: codexFetch(credentials) }
      },
    },
  }
}
