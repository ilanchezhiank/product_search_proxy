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

// export default {
// 	async fetch(request, env, ctx): Promise<Response> {
// 		return new Response("Hello World!");
// 	},
// } satisfies ExportedHandler<Env>;

export interface Env {
  GEMINI_API_KEY: string;
  APP_CLIENT_TOKEN: string;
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

const GEMINI_MODEL = "gemini-3.6-flash";
// const GEMINI_MODEL = "gemini-flash-latest";
const CACHE_TTL_SECONDS = 60 * 60 * 6;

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
      const result = await searchAndFilterWithGemini(
        env.GEMINI_API_KEY,
        product,
        location,
        maxBudget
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

async function searchAndFilterWithGemini(
  apiKey: string,
  product: string,
  location: string,
  maxBudget: number | null
): Promise<ProductSearchResponse> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const budgetNote = maxBudget !== null ? ` Maximum budget: ${maxBudget}.` : "";

  const payload = {
    systemInstruction: {
      parts: [
        {
          text:
            "You are a product search and filtering assistant. Use Google Search to find current listings or local availability for the requested product and location, filter out irrelevant accessories or out-of-stock noise, and return strictly valid JSON matching the schema.",
        },
      ],
    },
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `Find "${product}" in or shipping to "${location}".${budgetNote} Filter out unrelated accessories unless asked and out-of-stock listings.`,
          },
        ],
      },
    ],
    // tools: [{ google_search: {} }],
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

  const groundingMetadata = candidate?.groundingMetadata;
  const chunks: any[] = Array.isArray(groundingMetadata?.groundingChunks)
    ? groundingMetadata.groundingChunks
    : [];

  const groundingSources = chunks
    .map((c) => c?.web?.uri)
    .filter((uri): uri is string => typeof uri === "string" && uri.length > 0);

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

  const searchSuggestionsHTML =
    typeof groundingMetadata?.searchEntryPoint?.renderedContent === "string"
      ? groundingMetadata.searchEntryPoint.renderedContent
      : null;

  return {
    summary:
      typeof parsed.summary === "string" && parsed.summary.length > 0
        ? parsed.summary
        : `Results for ${product} near ${location}.`,
    results,
    groundingSources,
    searchSuggestionsHTML,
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
