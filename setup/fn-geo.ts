// geo — tells the app which country the visitor is in (from Cloudflare's IP lookup, which Supabase
// passes on). No sign-in needed and nothing is stored. Used to show "not available in your country
// yet" and to localise prices. Deploy: supabase functions deploy geo --no-verify-jwt
const SITE_ORIGINS = ["https://dischargeai.in", "https://www.dischargeai.in"];

Deno.serve((req: Request) => {
  const origin = req.headers.get("origin");
  const headers = {
    "Access-Control-Allow-Origin": origin && SITE_ORIGINS.includes(origin) ? origin : SITE_ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Vary": "Origin",
    "Cache-Control": "no-store",
    "content-type": "application/json",
  };
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  const c = (req.headers.get("cf-ipcountry") ?? "").toUpperCase();
  const country = /^[A-Z]{2}$/.test(c) && c !== "XX" && c !== "T1" ? c : "";
  console.log("geo", country || "unknown");
  return new Response(JSON.stringify({ country }), { headers });
});
