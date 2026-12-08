/**
 * Devizes Radar - ADSB.lol proxy
 * Deploy as a Cloudflare Worker. This is a deliberately narrow proxy:
 * it only exposes the Devizes-area aircraft endpoint and does not accept
 * arbitrary upstream URLs.
 */
const ALLOWED_ORIGIN = "https://hatman-jar.github.io";
const CACHE_SECONDS = 180; // 3 minutes: stays within ADSB.lol's 500/day keyless allowance.
const DEFAULT_LAT = 51.354;
const DEFAULT_LON = -1.994;
const DEFAULT_DIST_NM = 50;

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin === ALLOWED_ORIGIN ? ALLOWED_ORIGIN : "null",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(data, status, origin, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(origin),
      ...extraHeaders
    }
  });
}

export default {
  async fetch(request) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      if (origin && origin !== ALLOWED_ORIGIN) {
        return json({ error: "Origin not allowed" }, 403, origin);
      }
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (origin && origin !== ALLOWED_ORIGIN) {
      return json({ error: "Origin not allowed" }, 403, origin);
    }

    if (request.method !== "GET") {
      return json({ error: "Use GET" }, 405, origin, { "Allow": "GET, OPTIONS" });
    }

    if (url.pathname !== "/aircraft") {
      return json({
        service: "Devizes Radar aircraft-data proxy",
        status: "ok",
        endpoint: "/aircraft",
        refreshSeconds: CACHE_SECONDS
      }, 200, origin, { "Cache-Control": "no-store" });
    }

    const lat = Number(url.searchParams.get("lat") || DEFAULT_LAT);
    const lon = Number(url.searchParams.get("lon") || DEFAULT_LON);
    const dist = Number(url.searchParams.get("dist") || DEFAULT_DIST_NM);

    if (!Number.isFinite(lat) || lat < -90 || lat > 90 ||
        !Number.isFinite(lon) || lon < -180 || lon > 180 ||
        !Number.isFinite(dist) || dist < 5 || dist > 100) {
      return json({ error: "Invalid coordinates or distance" }, 400, origin);
    }

    const upstreamUrl = `https://api.adsb.lol/v2/lat/${lat}/lon/${lon}/dist/${dist}`;
    const cacheKey = new Request(
      `${url.origin}/_devizes_cache/aircraft?lat=${lat}&lon=${lon}&dist=${dist}`,
      { method: "GET" }
    );

    try {
      const cache = caches.default;
      const cached = await cache.match(cacheKey);
      if (cached) {
        const headers = new Headers(cached.headers);
        Object.entries(corsHeaders(origin)).forEach(([k, v]) => headers.set(k, v));
        headers.set("X-Devizes-Cache", "HIT");
        return new Response(cached.body, { status: cached.status, headers });
      }

      const upstream = await fetch(upstreamUrl, {
        headers: {
          "Accept": "application/json",
          "User-Agent": "Devizes-Radar/1.0 (personal local airspace display)"
        }
      });

      if (!upstream.ok) {
        const detail = await upstream.text();
        return json({
          error: "Aircraft data provider returned an error",
          providerStatus: upstream.status,
          retryAfter: upstream.headers.get("Retry-After") || null,
          detail: detail.slice(0, 300)
        }, upstream.status === 429 ? 429 : 502, origin, {
          "Cache-Control": "no-store",
          ...(upstream.headers.get("Retry-After") ? { "Retry-After": upstream.headers.get("Retry-After") } : {})
        });
      }

      const body = await upstream.text();
      // Check that the provider returned JSON before caching it.
      JSON.parse(body);
      const response = new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          ...corsHeaders(origin),
          "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
          "X-Devizes-Cache": "MISS"
        }
      });
      await cache.put(cacheKey, response.clone());
      return response;
    } catch (error) {
      return json({
        error: "Could not retrieve aircraft data",
        message: String(error && error.message ? error.message : error)
      }, 502, origin, { "Cache-Control": "no-store" });
    }
  }
};
