import { assertUrlAllowed } from "./url-security.js";
import type { Tool } from "@modelcontextprotocol/server";

export interface SearXNGWebResult {
  title: string;
  content: string;
  url: string;
  score?: number;
  engine?: string;
  engines?: string[];
  category?: string;
  publishedDate?: string;
  thumbnail?: string;
  thumbnail_src?: string;
  img_src?: string;
  resolution?: string;
}

export interface SearXNGWebInfobox {
  infobox: string;
  content?: string;
  urls?: Array<{ title: string; url: string }>;
}

export interface SearXNGWeb {
  query: string;
  number_of_results: number;
  results: SearXNGWebResult[];
  sourceFormat?: "json" | "html";
  suggestions?: string[];
  corrections?: string[];
  answers?: string[];
  infoboxes?: SearXNGWebInfobox[];
  unresponsive_engines?: Array<[string, string]>;
}

export type ResultDetail = "compact" | "full";

const VALID_TIME_RANGES = ["day", "week", "month", "year"] as const;
const VALID_SAFESEARCH_VALUES = [0, 1, 2, "0", "1", "2"] as const;
const VALID_RESPONSE_FORMATS = ["text", "json"] as const;
const VALID_RESULT_DETAILS = ["compact", "full"] as const;

export function isSearXNGWebSearchArgs(args: unknown): args is {
  query: string;
  pageno?: number;
  pages?: number;
  time_range?: string;
  language?: string;
  safesearch?: number | string;
  min_score?: number;
  num_results?: number;
  categories?: string;
  engines?: string;
  response_format?: "text" | "json";
  result_detail?: ResultDetail;
  include_domains?: string;
  exclude_domains?: string;
} {
  if (
    typeof args !== "object" ||
    args === null ||
    !("query" in args) ||
    typeof (args as { query: string }).query !== "string"
  ) {
    return false;
  }

  const searchArgs = args as {
    pageno?: unknown;
    pages?: unknown;
    time_range?: unknown;
    language?: unknown;
    safesearch?: unknown;
    min_score?: unknown;
    num_results?: unknown;
    categories?: unknown;
    engines?: unknown;
    response_format?: unknown;
    result_detail?: unknown;
    include_domains?: unknown;
    exclude_domains?: unknown;
  };

  if (
    searchArgs.pageno !== undefined &&
    (typeof searchArgs.pageno !== "number" || !Number.isInteger(searchArgs.pageno) || searchArgs.pageno < 1)
  ) {
    return false;
  }
  if (
    searchArgs.result_detail !== undefined &&
    (typeof searchArgs.result_detail !== "string" || !VALID_RESULT_DETAILS.includes(searchArgs.result_detail as any))
  ) {
    return false;
  }
  if (searchArgs.pages !== undefined &&
    (typeof searchArgs.pages !== "number" || !Number.isInteger(searchArgs.pages) || searchArgs.pages < 1 || searchArgs.pages > 5)) return false;
  if (typeof searchArgs.pages === "number" && searchArgs.pages > 1 &&
    (!Number.isSafeInteger(searchArgs.pageno ?? 1) || Number(searchArgs.pageno ?? 1) > Number.MAX_SAFE_INTEGER - (searchArgs.pages - 1))) return false;
  if (
    searchArgs.time_range !== undefined &&
    (typeof searchArgs.time_range !== "string" || !VALID_TIME_RANGES.includes(searchArgs.time_range as any))
  ) {
    return false;
  }
  if (searchArgs.language !== undefined && typeof searchArgs.language !== "string") {
    return false;
  }
  if (
    searchArgs.safesearch !== undefined &&
    ((typeof searchArgs.safesearch !== "number" && typeof searchArgs.safesearch !== "string") ||
      !VALID_SAFESEARCH_VALUES.includes(searchArgs.safesearch as any))
  ) {
    return false;
  }
  if (
    searchArgs.min_score !== undefined &&
    (typeof searchArgs.min_score !== "number" ||
      Number.isNaN(searchArgs.min_score) ||
      searchArgs.min_score < 0 ||
      searchArgs.min_score > 1)
  ) {
    return false;
  }
  if (
    searchArgs.num_results !== undefined &&
    (typeof searchArgs.num_results !== "number" ||
      Number.isNaN(searchArgs.num_results) ||
      !Number.isInteger(searchArgs.num_results) ||
      searchArgs.num_results < 1 ||
      searchArgs.num_results > 20)
  ) {
    return false;
  }
  if (searchArgs.categories !== undefined && typeof searchArgs.categories !== "string") {
    return false;
  }
  if (searchArgs.engines !== undefined && typeof searchArgs.engines !== "string") {
    return false;
  }
  if (searchArgs.include_domains !== undefined && typeof searchArgs.include_domains !== "string") {
    return false;
  }
  if (searchArgs.exclude_domains !== undefined && typeof searchArgs.exclude_domains !== "string") {
    return false;
  }
  if (
    searchArgs.response_format !== undefined &&
    (typeof searchArgs.response_format !== "string" || !VALID_RESPONSE_FORMATS.includes(searchArgs.response_format as any))
  ) {
    return false;
  }

  return true;
}

export function isSearXNGSearchSuggestionsArgs(args: unknown): args is {
  query: string;
  language?: string;
} {
  if (
    typeof args !== "object" ||
    args === null ||
    !("query" in args) ||
    typeof (args as { query: string }).query !== "string"
  ) {
    return false;
  }

  const suggestionArgs = args as { language?: unknown };
  if (suggestionArgs.language !== undefined && typeof suggestionArgs.language !== "string") {
    return false;
  }

  return true;
}

export function isSearXNGInstanceInfoArgs(args: unknown): args is {
  includeEngines?: boolean;
  includeDisabled?: boolean;
  category?: string;
  refresh?: boolean;
} {
  if (typeof args !== "object" || args === null) {
    return false;
  }

  const infoArgs = args as {
    includeEngines?: unknown;
    includeDisabled?: unknown;
    category?: unknown;
    refresh?: unknown;
  };
  if (infoArgs.includeEngines !== undefined && typeof infoArgs.includeEngines !== "boolean") {
    return false;
  }
  if (infoArgs.includeDisabled !== undefined && typeof infoArgs.includeDisabled !== "boolean") {
    return false;
  }
  if (infoArgs.category !== undefined && typeof infoArgs.category !== "string") {
    return false;
  }
  if (infoArgs.refresh !== undefined && typeof infoArgs.refresh !== "boolean") {
    return false;
  }

  return true;
}

const stringList = { type: "array", items: { type: "string" } };
const suggestionsOutput: Tool["outputSchema"] = {
  type: "object", required: ["query", "suggestions"],
  properties: { query: { type: "string" }, suggestions: stringList },
};

const instanceInfoOutput: Tool["outputSchema"] = {
  type: "object", required: ["available"],
  properties: {
    available: { type: "boolean" },
    message: { type: "string" },
    instancesReachable: stringList,
    instancesUnreachable: { type: "array", items: { type: "object" } },
    categories: { type: "object", properties: { available: stringList, common: stringList } },
    engines: { type: "object" }, defaults: { type: "object" },
  },
  oneOf: [
    { properties: { available: { const: true } }, required: ["instancesReachable", "categories", "defaults"] },
    { properties: { available: { const: false } }, required: ["message"] },
  ],
};

const searchOutput: Tool["outputSchema"] = {
  type: "object",
  oneOf: [
    { type: "object", properties: { format: { const: "text" }, text: { type: "string" } },
      required: ["format", "text"], additionalProperties: false },
    { type: "object", properties: { format: { const: "json" }, data: {
      type: "object", properties: { results: { type: "array" } }, required: ["results"],
    } }, required: ["format", "data"], additionalProperties: false },
  ],
};

export const WEB_SEARCH_TOOL: Tool = {
  outputSchema: searchOutput,
  name: "searxng_web_search",
  description:
    "Searches the web using SearXNG and returns a list of results, each with a title, URL, and content snippet. " +
    "For image search, use `categories=images` with `result_detail=full` to receive available image/thumbnail URLs and resolution. " +
    "CRITICAL: The required parameter name is exactly `query` (not `prompt`, `q`, or any other name). " +
    "Calls an external SearXNG instance; availability depends on the `SEARXNG_URL` configuration. " +
    "Use `pageno` to paginate results; combine `time_range` and `language` to narrow scope. " +
    "When `engines` and `time_range` are both provided, every selected engine must explicitly advertise time-range support via SearXNG /config; otherwise the request is rejected before search. " +
    "To read the full text of a result URL, follow up with `web_url_read`.",
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
  },
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          "The search query string. This is the required parameter name — use exactly `query`, not `prompt` or `q`.",
      },
      pageno: {
        type: "integer",
        description: "Search page number (starts at 1)",
        minimum: 1,
        default: 1,
      },
      pages: {
        type: "integer",
        description: "Fetch 1 to 5 consecutive pages concurrently starting at pageno; merge and deduplicate before applying the result limit. Failed pages are reported in failedPages in JSON output.",
        minimum: 1,
        maximum: 5,
        default: 1,
      },
      time_range: {
        type: "string",
        description: "Time range of search (day, week, month, year). With explicit engines, all selected engines must confirm time_range_support=true via /config.",
        enum: ["day", "week", "month", "year"],
      },
      language: {
        type: "string",
        description:
          "Language code for search results (e.g., 'en', 'fr', 'de'). Default is instance-dependent.",
        default: "all",
      },
      safesearch: {
        type: "string",
        description:
          "Safe search filter level (0: None, 1: Moderate, 2: Strict)",
        enum: ["0", "1", "2"],
      },
      min_score: {
        type: "number",
        description:
          "Minimum relevance score threshold from 0.0 to 1.0. Results below this score are filtered out.",
        minimum: 0,
        maximum: 1,
      },
      num_results: {
        type: "number",
        description:
          "Maximum number of results to return (1-20). Operator cap SEARXNG_MAX_RESULTS applies as a ceiling.",
        minimum: 1,
        maximum: 20,
      },
      categories: {
        type: "string",
        description:
          "Comma-separated SearXNG categories. Live /config capabilities are aggregated across reachable instances; prefer searxng_instance_info categories.common for consistent multi-instance results. Values in categories.available are best-effort and may only be honored by some instances. Known values are normalized case-insensitively; unknown values are forwarded trimmed so SearXNG can ignore or honor them. If /config is unavailable, values are forwarded as-is with a warning. If omitted, each instance uses its server-side default.",
      },
      engines: {
        type: "string",
        description:
          "Comma-separated SearXNG engine names to query (e.g. 'google,bing,ddg'). Live /config capabilities are aggregated across reachable instances; prefer searxng_instance_info engines.common.enabled for consistent multi-instance results. Values in engines.available.enabled are best-effort and may only be honored by some instances. Known values are normalized case-insensitively; unknown values are forwarded trimmed so SearXNG can ignore or honor them. If /config is unavailable, values are forwarded as-is with a warning. If omitted, each instance uses its server-side default.",
      },
      include_domains: {
        type: "string",
        description:
          "Comma-separated hostnames (e.g. 'github.com,docs.python.org'). Keep only results whose URL host is one of these domains or a subdomain of one. Applied to returned results before min_score and num_results; it is not sent to SearXNG, so add a site: operator to the query or raise pages when few results match.",
      },
      exclude_domains: {
        type: "string",
        description:
          "Comma-separated hostnames (e.g. 'pinterest.com,example.org'). Drop results whose URL host is one of these domains or a subdomain of one. Applied after include_domains, so an exclusion wins over a broader inclusion.",
      },
      response_format: {
        type: "string",
        description: "Response format: formatted text for agents or raw JSON for programmatic clients. If omitted, SEARXNG_DEFAULT_RESPONSE_FORMAT applies; if unset or invalid, text is used. An explicit response_format always takes precedence.",
        enum: ["text", "json"],
      },
      result_detail: {
        type: "string",
        description: "Result detail: full preserves SearXNG metadata and search signals; compact returns only title, URL, and content-snippet fields for each result (JSON keys: title, url, content). If omitted, full is used.",
        enum: ["compact", "full"],
      },
    },
    required: ["query"],
  },
};

function isImageUrl(value: unknown): value is string {
  if (typeof value !== "string" || /\s/u.test(value)) return false;
  if (!/^https?:\/\//i.test(value) || value.includes("\\")) return false;
  try {
    const url = new URL(value);
    assertUrlAllowed(url);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

export function parseReverseImageArgs(input: unknown) {
  if (!input || typeof input !== "object" || !("image_url" in input) || !isImageUrl(input.image_url)) return;
  if ("query" in input || "result_detail" in input) return;
  const args: unknown = { ...input, query: input.image_url };
  return isSearXNGWebSearchArgs(args) ? { ...args, image_url: input.image_url } : undefined;
}

const imageUrlProperty = { type: "string", description: "Absolute HTTP(S) URL of the image to look up." };
const reverseFilters = { ...WEB_SEARCH_TOOL.inputSchema.properties };
delete reverseFilters.query;
delete reverseFilters.result_detail;

export const REVERSE_IMAGE_TOOL: Tool = {
  name: "reverse_image_search",
  description: "Find pages matching an existing image URL. SearXNG sends the URL to TinEye by default. Override engines to select another enabled engine. Use a public image URL without private or signed query parameters.",
  annotations: WEB_SEARCH_TOOL.annotations,
  inputSchema: {
    type: "object", required: ["image_url"], properties: { image_url: imageUrlProperty, ...reverseFilters },
  },
};

export const LITE_REVERSE_IMAGE_TOOL: Tool = {
  ...REVERSE_IMAGE_TOOL,
  inputSchema: { type: "object", required: ["image_url"], properties: { image_url: imageUrlProperty } },
};

export const SUGGESTIONS_TOOL: Tool = {
  outputSchema: suggestionsOutput,
  name: "searxng_search_suggestions",
  description:
    "Returns autocomplete suggestions from the configured SearXNG instance. " +
    "Use this to refine vague or partial queries before searching.",
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
  },
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Partial or complete query to autocomplete.",
      },
      language: {
        type: "string",
        description: "Language code for suggestions (e.g., 'en', 'fr', 'de') or 'all'. Default: all.",
        default: "all",
      },
    },
    required: ["query"],
  },
};

export const INSTANCE_INFO_TOOL: Tool = {
  outputSchema: instanceInfoOutput,
  name: "searxng_instance_info",
  description:
    "Discovers capabilities from all reachable configured SearXNG instances via /config, including categories.common/available, engines.common/available, defaults, locales, and plugins.",
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
  },
  inputSchema: {
    type: "object",
    properties: {
      includeEngines: {
        type: "boolean",
        description: "Include enabled engine names in the response.",
        default: false,
      },
      includeDisabled: {
        type: "boolean",
        description: "Include disabled engine names when includeEngines is true.",
        default: false,
      },
      category: {
        type: "string",
        description: "Filter categories and engines to a single category name.",
      },
      refresh: {
        type: "boolean",
        description: "Bypass the process cache and fetch fresh /config data.",
        default: false,
      },
    },
    required: [],
  },
};

export const LITE_WEB_SEARCH_TOOL: Tool = {
  outputSchema: searchOutput,
  name: "searxng_web_search",
  description: "Web search. Returns titles, URLs, snippets. Image search: categories=images with result_detail=full returns available image/thumbnail URLs and resolution.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", description: "Search query." } },
    required: ["query"],
  },
};

export const LITE_SUGGESTIONS_TOOL: Tool = {
  outputSchema: suggestionsOutput,
  name: "searxng_search_suggestions",
  description: "Autocomplete search query suggestions.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", description: "Query prefix." } },
    required: ["query"],
  },
};

export const LITE_INSTANCE_INFO_TOOL: Tool = {
  outputSchema: instanceInfoOutput,
  name: "searxng_instance_info",
  description: "Discover SearXNG instance capabilities.",
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
  },
};

export const LITE_READ_URL_TOOL: Tool = {
  name: "web_url_read",
  description:
    "Fetch URL. Converts HTML to markdown; returns explicit JSON, plain text, YAML, TOML, and XML as readable markdown; supports bounded PDF text extraction; other binary/media/archive downloads are rejected. When browser solvers are configured, mcp-searxng attempts FlareSolverr first and then Byparr only after a busy or transient-unavailable acquisition; after a final busy or unavailable provider it uses one uncached direct read.",
  inputSchema: {
    type: "object",
    properties: { url: { type: "string", description: "URL to fetch." } },
    required: ["url"],
  },
};

export const READ_URL_TOOL: Tool = {
  name: "web_url_read",
  description:
    "Fetches a URL and returns readable content as markdown. " +
    "Content-type aware: HTML is converted to markdown; JSON is pretty-printed; plain text, YAML, TOML, and XML are returned as fenced readable text. " +
    "PDF text extraction is supported with bounded input, output, page count, time, concurrency, and memory; OCR is not supported. " +
    "Binary, media, archive, and octet-stream downloads other than PDFs are intentionally rejected instead of being returned as raw bytes. " +
    "When the operator configures browser solvers, mcp-searxng attempts FlareSolverr first and then Byparr only after a busy or transient-unavailable acquisition; cache hits bypass acquisition and a final busy or unavailable provider uses one uncached direct-fetch fallback. " +
    "Three modes: " +
    "(1) Full content — omit filtering params; use `startChar`/`maxLength` to paginate large pages. " +
    "(2) Section extraction — set `section` to return content under a specific heading. " +
    "(3) Headings only — set `readHeadings: true` to list all headings (mutually exclusive with other filtering params). " +
    "Set `mainContent: true` with any mode to leave out menus, sidebars and footers. " +
    "Omit response_format for Markdown. Set response_format to json for MCP text containing { url, mode, markdown, total_length, returned_length, truncated, hint? }. " +
    "Lengths count the selected text before and after character pagination. When truncated, follow hint to set the next startChar. " +
    "Returns an error string if the URL is unreachable or content cannot be extracted. " +
    "Use after `searxng_web_search` to read the full content of individual result URLs.",
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
  },
  inputSchema: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "URL",
      },
      startChar: {
        type: "number",
        description: "Starting character position for content extraction (default: 0)",
        minimum: 0,
      },
      maxLength: {
        type: "number",
        description: "Maximum number of characters to return",
        minimum: 1,
      },
      section: {
        type: "string",
        description: "Extract content under a specific heading (searches for heading text)",
      },
      paragraphRange: {
        type: "string",
        description: "Return specific paragraph ranges (e.g., '1-5', '3', '10-')",
      },
      readHeadings: {
        type: "boolean",
        description: "Return only a list of headings instead of full content",
      },
      mainContent: {
        type: "boolean",
        description: "HTML pages: leave out menus, sidebars and footers and return the main text. Returns the whole page when no main text is found (default: false)",
      },
      response_format: {
        type: "string",
        enum: ["markdown", "json"],
        description: "Return Markdown (default) or JSON with selection and pagination details.",
      },
    },
    required: ["url"],
  },
};
