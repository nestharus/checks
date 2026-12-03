// The boundary between the engine and whatever serves the Claude CLI's
// requests. runner.mjs only ever sees this contract, never a concrete
// provider, so adding one never touches the review pipeline.
//
// A provider is a frozen object:
//
//   id            -- "anthropic" | "weave-router" | "inherit"
//   costLabel     -- how the cost it reports is described to a reader
//                    ("router cost", "client-reported cost")
//   dropEnv       -- names removed from the inherited environment before the
//                    CLI child starts, for secrets only the coordinator needs
//   envFor({ model, cluster, slug, suffix })
//                 -- env overlaid on the child after dropEnv is applied
//   resolveCost({ sessionId, resultEvent, model, cluster })
//                 -- Promise<{ cost, error }> or { cost, error }; a null cost
//                    means unknown, never zero, and `error` says why

import { anthropicProvider } from "./providers/anthropic.mjs";
import { inheritProvider } from "./providers/inherit.mjs";

export {
  childEnvironment,
  PROMPT_INITIATOR_ENV,
  AUTOMATION_PROMPT_INITIATOR,
} from "./providers/secrets.mjs";
import { ROUTER_KEY_ENV, ROUTER_URL_ENV, weaveRouterProvider } from "./providers/weave-router.mjs";

export const PROVIDER = Object.freeze({
  ANTHROPIC: "anthropic",
  WEAVE_ROUTER: "weave-router",
  INHERIT: "inherit",
});

// Tells hooks in the caller's Claude Code setup that this session is an
// automated check, not a person at a prompt.
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Parses `KEY=VALUE` lines (the action's `provider-env` input) into an env
// object. Blank lines and `#` comments are skipped; the value is everything
// after the first `=`, untrimmed. A key repeated on several lines is joined
// with newlines, which is how ANTHROPIC_CUSTOM_HEADERS takes more than one
// header. Anything else is an error rather than a silently dropped setting.
export function parseProviderEnv(text) {
  const env = {};
  for (const rawLine of (text ?? "").split(/\r?\n/)) {
    if (rawLine.trim() === "" || rawLine.trimStart().startsWith("#")) continue;
    const separator = rawLine.indexOf("=");
    const key = separator === -1 ? "" : rawLine.slice(0, separator).trim();
    if (!ENV_NAME.test(key)) {
      throw new Error("provider-env line is not KEY=VALUE");
    }
    const value = rawLine.slice(separator + 1);
    env[key] = Object.hasOwn(env, key) ? `${env[key]}\n${value}` : value;
  }
  return env;
}

// Builds the named provider from an environment: `env` is where credentials
// live (process.env in the worker, the local CLI's own env), and `providerEnv`
// is the parsed `provider-env` overlay. Only the selected provider's secrets
// are read, so an Anthropic consumer never needs a Weave key.
//
// WEAVE_ROUTER_URL overrides the Router host for a self-hosted or staging
// Router; unset means production.
export function createProvider(name, { env = {}, providerEnv = {} } = {}) {
  switch (name) {
    case PROVIDER.ANTHROPIC:
      return anthropicProvider({
        env: providerEnv,
        apiKey: env.WEAVE_CHECKS_ANTHROPIC_API_KEY,
        oauthToken: env.WEAVE_CHECKS_CLAUDE_CODE_OAUTH_TOKEN,
      });
    case PROVIDER.WEAVE_ROUTER:
      return weaveRouterProvider({
        routerKey: env[ROUTER_KEY_ENV],
        ...(env[ROUTER_URL_ENV] ? { routerUrl: env[ROUTER_URL_ENV] } : {}),
      });
    case PROVIDER.INHERIT:
      return inheritProvider();
    default:
      throw new Error(
        `unknown provider "${name}" (expected one of: ${Object.values(PROVIDER).join(", ")})`,
      );
  }
}
