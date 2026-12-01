/**
 * Welcome to Cloudflare Workers! This is your first worker.
 *
 * - Run `npm run dev` in your terminal to start a development server
 * - Open a browser tab at http://localhost:8787/ to see your worker in action
 * - Run `npm run deploy` to publish your worker
 *
 * Bind resources to your worker in `wrangler.jsonc`. After adding bindings, a type definition for the
 * `Env` object can be regenerated with `npm run cf-typegen`.
 *
 * Learn more at https://developers.cloudflare.com/workers/
 */

export interface Env {
  GEMINI_API_KEY: string;
  APP_CLIENT_TOKEN: string;
  SERPAPI_KEY: string;
  GEMINI_MODEL?: string;
}

interface SearchRequestBody {
  product: string;
  location: string;
  maxBudget?: number | null;
}

interface FilteredProduct {
  id: string;
  title: string;
  price: string;
  retailer: string;
  availability: string;
  matchReason: string;
  sourceURL: string;
}

interface ProductSearchResponse {
  summary: string;
  results: FilteredProduct[];
  groundingSources: string[];
  searchSuggestionsHTML: string | null;
}

interface ExternalSearchSnippet {
  title: string;
  url: string;
  content: string;
}

interface SerpApiOrganicResult {
  title?: string;
  link?: string;
  snippet?: string;
}

const DEFAULT_GEMINI_MODEL = "gemini-3.6-flash";
const CACHE_TTL_SECONDS = 60 * 60 * 6;
const MAX_SNIPPET_LENGTH = 500;
const MAX_RESULTS_COUNT = 5;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed. Use POST." }, 405);
    }

    const token = request.headers.get("X-App-Token")?.trim();
    if (!env.APP_CLIENT_TOKEN || token !== env.APP_CLIENT_TOKEN) {
      return jsonResponse({ error: "Unauthorized." }, 401);
    }

    if (!env.GEMINI_API_KEY) {
      return jsonResponse({ error: "Missing GEMINI_API_KEY secret." }, 500);
    }

    if (!env.SERPAPI_KEY) {
      return jsonResponse({ error: "Missing SERPAPI_KEY secret." }, 500);
    }

    let body: SearchRequestBody;
    try {
      body = (await request.json()) as SearchRequestBody;
    } catch {
      return jsonResponse({ error: "Invalid JSON body." }, 400);
    }

    const product = body.product?.trim();
    const location = body.location?.trim();
    const maxBudget =
      typeof body.maxBudget === "number" && Number.isFinite(body.maxBudget)
        ? body.maxBudget
        : null;

    if (!product || !location) {
      return jsonResponse(
        { error: "Both 'product' and 'location' are required." },
        400
      );
    }

    const cacheUrl = new URL(request.url);
    cacheUrl.pathname = "/v1/cache/product-search";
    cacheUrl.search = new URLSearchParams({
      q: product.toLowerCase(),
      loc: location.toLowerCase(),
      budget: maxBudget !== null ? String(maxBudget) : "none",
    }).toString();

    const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
    const cache = caches.default;
    const cached = await cache.match(cacheKey);

    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set("X-Cache", "HIT");
      return new Response(cached.body, { status: cached.status, headers });
    }

    try {
      const model = env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
      const snippets = await fetchWebSearchSnippets(
        { product, location, maxBudget },
        env.SERPAPI_KEY
      );
      const result = await searchAndFilterWithGemini(
        env.GEMINI_API_KEY,
        model,
        product,
        location,
        maxBudget,
        snippets
      );

      const res = jsonResponse(result, 200, {
        "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}`,
        "X-Cache": "MISS",
      });

      ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      return jsonResponse({ error: `Search failed: ${message}` }, 502);
    }
  },
};

async function fetchWebSearchSnippets(
  query: SearchRequestBody,
  apiKey: string
): Promise<ExternalSearchSnippet[]> {
  if (!apiKey) {
    throw new Error("Missing SERPAPI_KEY secret");
  }

  const budgetPart = query.maxBudget != null ? ` under ${query.maxBudget}` : "";
  const searchQuery = `${query.product}${budgetPart} price availability buy in ${query.location}`;

  const url = new URL("https://serpapi.com/search");
  url.searchParams.set("engine", "google");
  url.searchParams.set("q", searchQuery);
  url.searchParams.set("location", query.location);
  url.searchParams.set("num", "6");
  url.searchParams.set("api_key", apiKey);

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`SerpApi error (${response.status}): ${errorText}`);
  }

  const data = (await response.json()) as {
    organic_results?: SerpApiOrganicResult[];
  };

  return (data.organic_results ?? [])
    .slice(0, MAX_RESULTS_COUNT)
    .map((hit) => ({
      title: hit.title?.trim() || "Untitled Source",
      url: (hit.link ?? "").trim(),
      content: (hit.snippet ?? "").trim().slice(0, MAX_SNIPPET_LENGTH),
    }))
    .filter((item) => item.url.startsWith("https://") || item.url.startsWith("http://"));
}

async function searchAndFilterWithGemini(
  apiKey: string,
  model: string,
  product: string,
  location: string,
  maxBudget: number | null,
  snippets: ExternalSearchSnippet[]
): Promise<ProductSearchResponse> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent`;
  const budgetNote = maxBudget !== null ? ` Maximum budget: ${maxBudget}.` : "";

  const payload = {
    systemInstruction: {
      parts: [
        {
          text:
            "You are a product search and filtering assistant. Use ONLY the provided live search snippets to evaluate current listings or local availability for the requested product and location, filter out irrelevant accessories or out-of-stock noise, and return strictly valid JSON matching the schema.",
        },
      ],
    },
    contents: [
      {
        role: "user",
        parts: [
          {
            text: [
              `Find "${product}" in or shipping to "${location}".${budgetNote} Filter out unrelated accessories unless asked and out-of-stock listings.`,
              "",
              "Live Search Snippets:",
              JSON.stringify(snippets, null, 2),
            ].join("\n"),
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          summary: { type: "STRING" },
          results: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                id: { type: "STRING" },
                title: { type: "STRING" },
                price: { type: "STRING" },
                retailer: { type: "STRING" },
                availability: { type: "STRING" },
                matchReason: { type: "STRING" },
                sourceURL: { type: "STRING" },
              },
              required: [
                "id",
                "title",
                "price",
                "retailer",
                "availability",
                "matchReason",
                "sourceURL",
              ],
            },
          },
        },
        required: ["summary", "results"],
      },
    },
  };

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const details = await response.text();
    throw new Error(`Gemini error ${response.status}: ${details}`);
  }

  const data = (await response.json()) as any;
  const candidate = data?.candidates?.[0];
  const rawText: string | undefined = candidate?.content?.parts?.[0]?.text;

  if (!rawText) {
    throw new Error("Empty response from Gemini.");
  }

  const parsed = JSON.parse(rawText) as {
    summary?: string;
    results?: Array<Partial<FilteredProduct>>;
  };

  const groundingSources = Array.from(
    new Set(snippets.map((s) => s.url).filter((u) => u.length > 0))
  );
  const allowedUrls = new Set(groundingSources);

  const results: FilteredProduct[] = (parsed.results ?? [])
    .filter((item) => Boolean(item?.title))
    .map((item, index) => {
      const rawUrl = typeof item.sourceURL === "string" ? item.sourceURL.trim() : "";
      const isHttp = rawUrl.startsWith("https://") || rawUrl.startsWith("http://");
      const fallbackUrl =
        groundingSources[index] ?? groundingSources[0] ?? "https://www.google.com";

      const sourceURL =
        allowedUrls.size > 0
          ? allowedUrls.has(rawUrl)
            ? rawUrl
            : fallbackUrl
          : isHttp
          ? rawUrl
          : fallbackUrl;

      return {
        id:
          typeof item.id === "string" && item.id.length > 0
            ? item.id
            : crypto.randomUUID(),
        title: String(item.title),
        price:
          typeof item.price === "string" && item.price ? item.price : "Check listing",
        retailer:
          typeof item.retailer === "string" && item.retailer
            ? item.retailer
            : "Online / Local",
        availability:
          typeof item.availability === "string" && item.availability
            ? item.availability
            : "Verify availability",
        matchReason:
          typeof item.matchReason === "string" && item.matchReason
            ? item.matchReason
            : "Matches product and location.",
        sourceURL,
      };
    });

  return {
    summary:
      typeof parsed.summary === "string" && parsed.summary.length > 0
        ? parsed.summary
        : `Results for ${product} near ${location}.`,
    results,
    groundingSources,
    searchSuggestionsHTML: null,
  };
}

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}