module.exports = async function handler(request, response) {
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return response.status(405).json({ error: "Method not allowed" });
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const upstream = await fetch("https://timeapi.io/api/Time/current/zone?timeZone=UTC", {
      signal: controller.signal,
      headers: { accept: "application/json" },
      cache: "no-store"
    });
    if (!upstream.ok) throw new Error(`Time source returned ${upstream.status}`);
    const data = await upstream.json();
    const utc = data?.dateTime;
    if (!utc || !Number.isFinite(Date.parse(utc))) throw new Error("Time source returned invalid time");
    response.setHeader("Cache-Control", "no-store, max-age=0");
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    return response.status(200).json({ utc: new Date(utc).toISOString(), source: "timeapi.io" });
  } catch {
    return response.status(503).json({ error: "Authoritative time source is temporarily unavailable" });
  } finally {
    clearTimeout(timeout);
  }
};
