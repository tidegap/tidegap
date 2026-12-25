/**
 * The provider and Tidegap keys a package manager never needs: the keys the
 * CLI reads (`env.ts`, `claude-code.ts`) and the usual key and secret names.
 * A deny list, not an allow list: an `.npmrc` may read any variable (a
 * registry token as `${NPM_TOKEN}`), and npm reads its settings, the proxy
 * and the CA file from the environment. Install scripts of third-party
 * packages run with this environment, so these keys stay out. The page's
 * update worker starts with the same list (`ui/update-route.ts`).
 */
export const NOT_FOR_TOOLS =
  /^(TIDEGAP_|ANTHROPIC_|OPENAI_|GEMINI_|CLAUDE_CODE_|TELEGRAM_|WATTTIME_|ENTSOE_|ELECTRICITY_MAPS_|EIA_)|_API_KEY$|_SECRET(_ACCESS)?(_KEY)?$|_PASSWORD$/;
