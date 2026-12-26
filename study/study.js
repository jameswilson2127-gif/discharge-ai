// Remembers where the visitor came from (?src=insta_uti), in the same slot app.js reads at signup.
// First link wins, kept 30 days. Keep in step with SRC_KEY in app.js.
try {
  const q = new URLSearchParams(location.search);
  const src = (q.get("src") || q.get("utm_source") || "").toLowerCase().replace(/[^a-z0-9_.-]/g, "").slice(0, 40);
  let cur = null;
  try { cur = JSON.parse(localStorage.getItem("dai_src")); } catch { /* unreadable: treat as empty */ }
  if (src && (!cur || Date.now() - cur.t > 30 * 86400e3)) localStorage.setItem("dai_src", JSON.stringify({ s: src, t: Date.now() }));
} catch { /* storage blocked: the page still works */ }
