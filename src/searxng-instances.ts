const FAILURE_COOLDOWN_THRESHOLD = 3;
const FAILURE_COOLDOWN_MS = 60_000;

type InstanceHealth = {
  consecutiveFailures: number;
  cooledUntil: number;
};

export function parseSearxngUrls(raw: string | undefined = process.env.SEARXNG_URL): string[] {
  if (raw === undefined) {
    return [];
  }

  return raw
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

export function getSearxngInstances(): string[] {
  return parseSearxngUrls();
}

export function getPrimarySearxngInstance(): string | undefined {
  return getSearxngInstances()[0];
}

export function validateSearxngInstanceUrl(
  value: string,
  entryIndex?: number,
): string | null {
  const entry = entryIndex === undefined ? "" : ` entry ${entryIndex}`;
  try {
    const url = new URL(value);
    if (!["http:", "https:", "unix:"].includes(url.protocol)) {
      return `SEARXNG_URL${entry} uses an unsupported protocol; expected HTTP, HTTPS, or unix`;
    }
  } catch {
    return `SEARXNG_URL${entry} has invalid format`;
  }

  return null;
}

export function redactSearxngInstanceUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (!["http:", "https:", "unix:"].includes(url.protocol)) return "[invalid SearXNG URL]";
    // An unescaped separator before @ can move credentials into a URL path.
    if (url.pathname.includes("@")) return "[invalid SearXNG URL]";
    if (!url.username && !url.password && !url.search && !url.hash) {
      return raw;
    }

    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "[invalid SearXNG URL]";
  }
}

export function stripSearxngInstanceUrlUserinfo(url: URL): URL {
  const stripped = new URL(url.toString());
  stripped.username = "";
  stripped.password = "";
  return stripped;
}

// `URL` stores userinfo percent-encoded, so decode before base64. A literal `%`
// the operator forgot to encode (e.g. `100%` instead of `100%25`) parses fine as
// a URL but makes decodeURIComponent throw URIError — fall back to the raw value
// instead of crashing request setup rather than guess at re-encoding.
function decodeUserinfoComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function getSearxngBasicAuthHeader(url: URL): string | undefined {
  // URL auth requires a username (username-only token or username+password).
  // Password-only userinfo (`https://:pass@host`) is treated as absent so a
  // mistyped URL falls back to global AUTH_* / no header instead of sending a
  // stray secret; the password is still stripped from the outgoing URL.
  if (url.username !== "") {
    const username = decodeUserinfoComponent(url.username);
    const password = decodeUserinfoComponent(url.password);
    return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  }

  const username = process.env.AUTH_USERNAME;
  const password = process.env.AUTH_PASSWORD;

  if (username && password) {
    const base64Auth = Buffer.from(`${username}:${password}`).toString('base64');
    return `Basic ${base64Auth}`;
  }

  return undefined;
}

function invalidKeyConfig(): never {
  throw new Error("Invalid upstream API key configuration. Check origin, key, header name and Basic Auth.");
}

function upstreamKeyOrigin(origin: string | undefined): string {
  if (!origin || !URL.canParse(origin)) invalidKeyConfig();
  const url = new URL(origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) invalidKeyConfig();
  if (![url.origin, url.origin + "/"].includes(origin)) invalidKeyConfig();
  return url.origin;
}

function validateKeyScope(origin: string): void {
  if (process.env.AUTH_USERNAME) invalidKeyConfig();
  if (process.env.AUTH_PASSWORD) invalidKeyConfig();
  const matching = getSearxngInstances().map(base => {
    if (!URL.canParse(base)) invalidKeyConfig();
    return new URL(base);
  }).filter(instance => instance.origin === origin);
  if (!matching.length || matching.some(instance => Boolean(instance.username) || Boolean(instance.password))) {
    invalidKeyConfig();
  }
}

function validateKeyHeader(name: string): void {
  if (name.length > 64 || /[^a-zA-Z0-9-]/u.test(name)) invalidKeyConfig();
  const parts = name.toLowerCase().split("-");
  if (parts.length < 3 || parts.includes("") || parts[0] !== "x") invalidKeyConfig();
  if (parts[1] === "forwarded" || !["key", "token"].includes(parts[parts.length - 1])) invalidKeyConfig();
}

/** One explicit HTTP origin. Never infer key scope from replica order. */
export function getUpstreamKey() {
  const { SEARXNG_API_KEY: value, SEARXNG_API_KEY_ORIGIN: raw, SEARXNG_HEADER_NAME } = process.env;
  if (value === undefined && raw === undefined && SEARXNG_HEADER_NAME === undefined) return;
  if (!value || value.length > 4096 || /[^!-~]/u.test(value)) invalidKeyConfig();
  const origin = upstreamKeyOrigin(raw);
  const name = SEARXNG_HEADER_NAME ?? "X-API-Key";
  validateKeyHeader(name);
  validateKeyScope(origin);
  return { origin, name, value };
}

export function isSearxngFanoutEnabled(): boolean {
  return process.env.SEARXNG_FANOUT === "true";
}

function createInstanceHealth() {
  const healthByInstance = new Map<string, InstanceHealth>();

  function getActiveHealth(instanceUrl: string, now: number): InstanceHealth | undefined {
    const state = healthByInstance.get(instanceUrl);
    if (!state) {
      return undefined;
    }

    if (state.cooledUntil > 0 && state.cooledUntil <= now) {
      healthByInstance.delete(instanceUrl);
      return undefined;
    }

    return state;
  }

  function recordFailure(instanceUrl: string, now = Date.now()): void {
    const current = getActiveHealth(instanceUrl, now) ?? { consecutiveFailures: 0, cooledUntil: 0 };
    const consecutiveFailures = current.consecutiveFailures + 1;
    healthByInstance.set(instanceUrl, {
      consecutiveFailures,
      cooledUntil: consecutiveFailures >= FAILURE_COOLDOWN_THRESHOLD ? now + FAILURE_COOLDOWN_MS : current.cooledUntil,
    });
  }

  function recordSuccess(instanceUrl: string): void {
    healthByInstance.delete(instanceUrl);
  }

  function isCooledDown(instanceUrl: string, now = Date.now()): boolean {
    const state = getActiveHealth(instanceUrl, now);
    if (!state) {
      return false;
    }

    return state.cooledUntil > now;
  }

  function healthyInstances(instances: string[], now = Date.now()): string[] {
    return instances.filter((instanceUrl) => !isCooledDown(instanceUrl, now));
  }

  return { recordFailure, recordSuccess, isCooledDown, healthyInstances, clear: () => healthByInstance.clear() };
}

const searchHealth = createInstanceHealth();
export const suggestionHealth = createInstanceHealth();
export const {
  recordFailure: recordSearxngInstanceFailure,
  recordSuccess: recordSearxngInstanceSuccess,
  isCooledDown: isSearxngInstanceCooledDown,
  healthyInstances: getHealthySearxngInstances,
} = searchHealth;

export function clearSearxngInstanceStateForTests(): void {
  searchHealth.clear();
  suggestionHealth.clear();
}
