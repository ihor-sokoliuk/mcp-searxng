import { McpServer } from "@modelcontextprotocol/server";
import { logMessage } from "./logging.js";
import { writeDiagnostic } from "./diagnostic-output.js";
import { parseBoundedInteger } from "./env-int.js";
import { applySearchRequestConfig, fetchSearxng } from "./proxy.js";
import {
  cancelAuxiliaryResponseBody,
  readSearxngResponseBody,
  resolveSearxngResponseMaxBytes,
} from "./searxng-response.js";
import { getSearxngInstances, redactSearxngInstanceUrl, stripSearxngInstanceUrlUserinfo } from "./searxng-instances.js";

type SearXNGConfig = Record<string, any>;
type ConfigResult =
  | { available: true; config: SearXNGConfig; sourceUrl: string }
  | { available: false; message: string; status?: number; sourceUrl: string };
type ConfigFailure = { sourceUrl: string; message: string; status?: number };
type ReachableConfig = { config: SearXNGConfig; sourceUrl: string };
type AggregateConfigResult =
  | { available: true; configs: ReachableConfig[]; failures: ConfigFailure[] }
  | { available: false; message: string; failures: ConfigFailure[] };
type CachedConfigFailure = { until: number; message: string; status?: number };
export type EngineTimeRangeSupport = {
  supported: string[];
  unsupported: string[];
  unknown: string[];
};

const CONFIG_FAILURE_CACHE_TTL_MS = 60_000;
const cachedConfigs = new Map<string, SearXNGConfig>();
const cachedConfigFailures = new Map<string, CachedConfigFailure>();

function redactFailures(failures: ConfigFailure[]): ConfigFailure[] {
  return failures.map(({ sourceUrl, message, status }) => ({
    sourceUrl: redactSearxngInstanceUrl(sourceUrl),
    message,
    ...(status !== undefined ? { status } : {}),
  }));
}

function unavailable(message: string, failures: ConfigFailure[] = []): string {
  return JSON.stringify({
    available: false,
    message,
    ...(failures.length > 0 ? { instancesUnreachable: redactFailures(failures) } : {}),
  }, null, 2);
}

function categoryNamesFromEngines(config: SearXNGConfig): string[] {
  const names = new Set<string>();

  if (Array.isArray(config.engines)) {
    for (const engine of config.engines) {
      for (const category of engineCategories(engine)) {
        if (typeof category === "string" && category.trim() !== "") {
          names.add(category);
        }
      }
    }
  }

  return [...names];
}

function categoryNamesFromList(values: unknown[]): string[] {
  const names = new Set<string>();

  for (const category of values) {
    if (typeof category === "string" && category.trim() !== "") {
      names.add(category);
    }
  }

  return [...names];
}

function configuredCategoryNames(config: SearXNGConfig): string[] {
  if (Array.isArray(config.categories)) {
    return categoryNamesFromList(config.categories);
  }
  if (config.categories && typeof config.categories === "object") {
    return categoryNamesFromList(Object.keys(config.categories));
  }
  return [];
}

function namesFromCategories(config: SearXNGConfig): string[] {
  const names = new Set<string>(configuredCategoryNames(config));

  for (const category of categoryNamesFromEngines(config)) {
    names.add(category);
  }

  return [...names].sort();
}

function engineCategories(engine: any): string[] {
  if (Array.isArray(engine.categories)) {
    return engine.categories;
  }
  if (typeof engine.category === "string") {
    return [engine.category];
  }
  return [];
}

function engineSets(config: SearXNGConfig, category?: string) {
  const enabled = new Set<string>();
  const disabled = new Set<string>();

  if (Array.isArray(config.engines)) {
    for (const engine of config.engines) {
      if (!engine || typeof engine.name !== "string") {
        continue;
      }
      const categories = engineCategories(engine);
      if (category && !categories.includes(category)) {
        continue;
      }

      if (engine.enabled === false || engine.disabled) {
        disabled.add(engine.name);
      } else {
        enabled.add(engine.name);
      }
    }
  }

  return { enabled, disabled };
}

function allEngineNames(config: SearXNGConfig): Set<string> {
  const names = new Set<string>();

  if (Array.isArray(config.engines)) {
    for (const engine of config.engines) {
      if (engine && typeof engine.name === "string") {
        names.add(engine.name);
      }
    }
  }

  return names;
}

function sorted(values: Set<string>): string[] {
  return [...values].sort();
}

function union(sets: Set<string>[]): Set<string> {
  const result = new Set<string>();
  for (const set of sets) {
    for (const value of set) {
      result.add(value);
    }
  }
  return result;
}

function intersection(sets: Set<string>[]): Set<string> {
  if (sets.length === 0) {
    return new Set();
  }

  const result = new Set(sets[0]);
  for (const set of sets.slice(1)) {
    for (const value of [...result]) {
      if (!set.has(value)) {
        result.delete(value);
      }
    }
  }
  return result;
}

function categoriesForConfig(config: SearXNGConfig, category?: string): Set<string> {
  const names = category
    ? namesFromCategories(config).filter((name) => name === category)
    : namesFromCategories(config);
  return new Set(names);
}

function aggregateCategories(configs: ReachableConfig[], category?: string) {
  const sets = configs.map(({ config }) => categoriesForConfig(config, category));
  return {
    common: sorted(intersection(sets)),
    available: sorted(union(sets)),
  };
}

function aggregateEngines(configs: ReachableConfig[], includeDisabled: boolean, category?: string) {
  const perInstance = configs.map(({ config }) => engineSets(config, category));
  const payload: Record<string, Record<string, string[]>> = {
    common: {
      enabled: sorted(intersection(perInstance.map(({ enabled }) => enabled))),
    },
    available: {
      enabled: sorted(union(perInstance.map(({ enabled }) => enabled))),
    },
  };

  if (includeDisabled) {
    payload.common.disabled = sorted(intersection(perInstance.map(({ disabled }) => disabled)));
    payload.available.disabled = sorted(union(perInstance.map(({ disabled }) => disabled)));
  }

  return payload;
}

function formatInstanceInfo(
  configs: ReachableConfig[],
  failures: ConfigFailure[],
  includeEngines: boolean,
  includeDisabled: boolean,
  category?: string,
): string {
  const primary = configs[0].config;

  const payload: Record<string, unknown> = {
    available: true,
    instancesReachable: configs.map(({ sourceUrl }) => redactSearxngInstanceUrl(sourceUrl)),
    ...(failures.length > 0 ? { instancesUnreachable: redactFailures(failures) } : {}),
    categories: aggregateCategories(configs, category),
    defaults: {
      safesearch: primary.search?.safe_search ?? primary.default_safe_search,
      locale: primary.default_locale,
      language: primary.default_language,
      theme: primary.default_theme,
    },
    defaultsNote: "Defaults, locales, and plugins are reported from the primary reachable instance and may vary across configured instances.",
    locales: primary.locales,
    plugins: primary.plugins ?? [],
  };

  if (includeEngines) {
    payload.engines = aggregateEngines(configs, includeDisabled, category);
  }

  return JSON.stringify(payload, null, 2);
}

export function clearInstanceInfoCacheForTests(): void {
  cachedConfigs.clear();
  cachedConfigFailures.clear();
}

function getCachedFailure(base: string, now = Date.now()): ConfigResult | null {
  const cached = cachedConfigFailures.get(base);
  if (!cached) {
    return null;
  }

  if (cached.until <= now) {
    cachedConfigFailures.delete(base);
    return null;
  }

  return {
    available: false,
    sourceUrl: base,
    message: cached.message,
    ...(cached.status !== undefined ? { status: cached.status } : {}),
  };
}

function cacheFailure(base: string, message: string, status?: number): void {
  cachedConfigFailures.set(base, {
    until: Date.now() + CONFIG_FAILURE_CACHE_TTL_MS,
    message,
    ...(status !== undefined ? { status } : {}),
  });
}

function safeInstanceLogTarget(base: string): string {
  try {
    const url = new URL(base);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return "[invalid SearXNG URL]";
  }
}

function parseInstanceConfig(text: string): SearXNGConfig {
  const config = JSON.parse(text) as SearXNGConfig;
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Expected a SearXNG configuration object");
  }
  return config;
}

async function requestInstanceConfig(mcpServer: McpServer | undefined, base: string, maxResponseBytes: number, timeoutMs: number, signal?: AbortSignal): Promise<ConfigResult> {
  try {
    const parsedBase = new URL(base.endsWith("/") ? base : `${base}/`);
    const url = new URL("config", parsedBase);
    const requestUrl = stripSearxngInstanceUrlUserinfo(url);
    const deadline = AbortSignal.timeout(timeoutMs);
    const timeoutSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const requestOptions: RequestInit = { signal: timeoutSignal };
    applySearchRequestConfig(requestOptions, url.toString());

    const response = await fetchSearxng(requestUrl.toString(), requestOptions);
    if (!response.ok) {
      await cancelAuxiliaryResponseBody(response);
      const message = `SearXNG /config is unavailable: HTTP ${response.status}`;
      return {
        available: false,
        message,
        status: response.status,
        sourceUrl: base,
      };
    }

    const { text } = await readSearxngResponseBody(response, maxResponseBytes, { signal: timeoutSignal });
    const config = parseInstanceConfig(text);
    return { available: true, config, sourceUrl: base };
  } catch {
    if (mcpServer) {
      logMessage(mcpServer, "warning", `SearXNG /config fetch failed for ${safeInstanceLogTarget(base)}: request or response processing failed.`);
    }
    const message = "SearXNG /config is unavailable; instance capability discovery could not complete.";
    return {
      available: false,
      message,
      sourceUrl: base,
    };
  }
}

async function fetchConfigFromInstance(
  mcpServer: McpServer | undefined,
  base: string,
  maxResponseBytes: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ConfigResult> {
  const cached = cachedConfigs.get(base);
  if (cached) {
    return { available: true, config: cached, sourceUrl: base };
  }

  const cachedFailure = getCachedFailure(base);
  if (cachedFailure) {
    return cachedFailure;
  }

  const result = await requestInstanceConfig(mcpServer, base, maxResponseBytes, timeoutMs, signal);
  if (signal?.aborted) return result;
  if (result.available) {
    cachedConfigs.set(base, result.config);
    cachedConfigFailures.delete(base);
  } else if (mcpServer) {
    // A short startup deadline must not suppress normal on-demand discovery.
    cacheFailure(base, result.message, result.status);
  }

  return result;
}

async function fetchConfigs(mcpServer: McpServer | undefined, refresh = false, timeoutMs = 5000, signal?: AbortSignal): Promise<AggregateConfigResult> {
  const maxResponseBytes = resolveSearxngResponseMaxBytes(mcpServer);
  const instances = getSearxngInstances();
  if (instances.length === 0) {
    return {
      available: false,
      message: "SEARXNG_URL is not configured; cannot fetch SearXNG /config.",
      failures: [],
    };
  }

  if (refresh) {
    cachedConfigs.clear();
    cachedConfigFailures.clear();
  }

  const results = await Promise.all(
    instances.map((instance) => fetchConfigFromInstance(mcpServer, instance, maxResponseBytes, timeoutMs, signal)),
  );
  const configs = results
    .filter((result): result is { available: true; config: SearXNGConfig; sourceUrl: string } => result.available)
    .map(({ config, sourceUrl }) => ({ config, sourceUrl }));
  const failures = results
    .filter((result): result is { available: false; message: string; status?: number; sourceUrl: string } => !result.available)
    .map(({ sourceUrl, message, status }) => ({
      sourceUrl,
      message,
      ...(status !== undefined ? { status } : {}),
    }));

  if (configs.length === 0) {
    return {
      available: false,
      message: "SearXNG /config is unavailable; no configured instances answered capability discovery.",
      failures,
    };
  }

  return { available: true, configs, failures };
}

function resolveStartupTimeout(): number {
  const timeout = parseBoundedInteger(process.env.SEARXNG_HEALTHCHECK_TIMEOUT_MS, 5000, 1, 2147483647);
  if (timeout.invalid) {
    writeDiagnostic("warn", "Ignoring invalid SEARXNG_HEALTHCHECK_TIMEOUT_MS. Using default 5000.");
  }
  return timeout.value;
}

export async function checkStartupCapabilities(signal?: AbortSignal): Promise<void> {
  if (process.env.SEARXNG_STARTUP_HEALTHCHECK !== "true") return;
  try {
    const result = await fetchConfigs(undefined, false, resolveStartupTimeout(), signal);
    if (signal?.aborted) return;
    if (result.available && result.failures.length === 0) {
      writeDiagnostic("error", "SearXNG startup check (info): capabilities loaded and cached.");
    }
    if (!result.available || result.failures.length > 0) {
      writeDiagnostic("warn", "SearXNG startup check: /config unavailable for one or more instances. Check SEARXNG_URL, host reachability, TLS certificates, and valid JSON configuration. For HTTP 403, enable format=json in SearXNG settings.yml and check /config access. Tools remain available.");
    }
  } catch {
    writeDiagnostic("warn", "SearXNG startup check could not complete. Check SEARXNG_URL and capability configuration. Tools remain available.");
  }
}

async function getAggregatedCapability(
  mcpServer: McpServer,
  refresh: boolean,
  extractor: (config: SearXNGConfig) => Set<string>,
): Promise<Set<string> | null> {
  const result = await fetchConfigs(mcpServer, refresh);
  if (!result.available) {
    return null;
  }

  return union(result.configs.map(({ config }) => extractor(config)));
}

export async function getKnownEngines(mcpServer: McpServer, refresh = false): Promise<Set<string> | null> {
  return getAggregatedCapability(mcpServer, refresh, allEngineNames);
}

export async function getInstancesForEngines(mcpServer: McpServer, engines: string[]): Promise<string[] | undefined> {
  const result = await fetchConfigs(mcpServer);
  if (!result.available) return undefined;
  const requested = new Set(engines.map(name => name.toLowerCase()));
  const eligible = new Set(result.failures.map(failure => failure.sourceUrl));
  for (const { config, sourceUrl } of result.configs) {
    if (Array.from(engineSets(config).enabled).some(name => requested.has(name.toLowerCase()))) eligible.add(sourceUrl);
  }
  return getSearxngInstances().filter(instance => eligible.has(instance));
}

export async function getKnownCategories(mcpServer: McpServer, refresh = false): Promise<Set<string> | null> {
  return getAggregatedCapability(mcpServer, refresh, (config) => new Set(namesFromCategories(config)));
}

export async function getEngineTimeRangeSupport(
  mcpServer: McpServer,
  requestedEngines: string[],
): Promise<EngineTimeRangeSupport | null> {
  const result = await fetchConfigs(mcpServer);
  if (!result.available) {
    return null;
  }

  if (result.failures.length > 0) {
    return {
      supported: [],
      unsupported: [],
      unknown: [...requestedEngines],
    };
  }

  const supported: string[] = [];
  const unsupported: string[] = [];
  const unknown: string[] = [];

  for (const name of requestedEngines) {
    const values = result.configs.map(({ config }) => {
      const engine = Array.isArray(config.engines)
        ? config.engines.find((entry: any) => entry?.name === name)
        : undefined;
      return typeof engine?.time_range_support === "boolean"
        ? engine.time_range_support
        : undefined;
    });

    if (values.every((value) => value === true)) {
      supported.push(name);
    } else if (values.some((value) => value === false)) {
      unsupported.push(name);
    } else {
      unknown.push(name);
    }
  }

  return { supported, unsupported, unknown };
}

export async function fetchInstanceInfo(
  mcpServer: McpServer,
  includeEngines = false,
  includeDisabled = false,
  category?: string,
  refresh = false,
): Promise<string> {
  const result = await fetchConfigs(mcpServer, refresh);
  if (!result.available) {
    return unavailable(result.message, result.failures);
  }

  return formatInstanceInfo(result.configs, result.failures, includeEngines, includeDisabled, category);
}
