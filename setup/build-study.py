#!/usr/bin/env python3
"""Builds /study/ from study/notes.json and updates sitemap.xml.   Run: python3 setup/build-study.py

Each note: slug, title, topic, date (YYYY-MM-DD), checked (YYYY-MM-DD), summary, source, file,
and updates [{"heading", "items": [[short label, text], ..]}] = the key points shown on the page, above the PDF link.
"file" is the PDF's name in the Supabase bucket "study-free". Never commit the PDFs: this repo is public.
"""
import json, re, sys
from datetime import date
from html import escape as esc
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parent.parent
OUT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT   # optional folder, for test builds
SITE = "https://dischargeai.in"
BUCKET = "https://nlsrmiesrtnzwuutyzxo.supabase.co/storage/v1/object/public/study-free/"
FIELDS = ("slug", "title", "topic", "date", "checked", "summary", "updates", "source", "file")

notes = json.loads((OUT / "study/notes.json").read_text("utf-8"))
seen = set()
for n in notes:
    missing = [f for f in FIELDS if not n.get(f)]
    if missing: sys.exit(f"{n.get('slug')}: missing {missing}")
    if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", n["slug"]) or n["slug"] in seen or n["slug"] == "index":
        sys.exit(f"bad or repeated slug: {n['slug']}")
    if not re.fullmatch(r"[A-Za-z0-9._-]+\.pdf", n["file"]): sys.exit(f"bad file name: {n['file']}")
    date.fromisoformat(n["date"]); date.fromisoformat(n["checked"])
    seen.add(n["slug"])
notes.sort(key=lambda n: n["date"], reverse=True)

def nice(d):
    d = date.fromisoformat(d); return f"{d.day} {d:%b %Y}"

def page(title, desc, path, body, ld):
    t, d, u = esc(title), esc(desc), SITE + path
    ld = json.dumps(ld, ensure_ascii=False).replace("<", "\\u003c")
    return f'''<!DOCTYPE html>
<html lang="en">
<head>
<script>/* Send old addresses (github.io, pages.dev, www) to the main domain. */
(function(){{var h=location.hostname;if(/\\.github\\.io$|\\.pages\\.dev$|^www\\./.test(h)){{location.replace("https://dischargeai.in"+location.pathname.replace(/^\\/discharge-ai(?=\\/|$)/,"")+location.search+location.hash);}}}})();</script>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>{t} | DischargeAI</title>
  <meta name="description" content="{d}" />
  <link rel="canonical" href="{u}" />
  <meta property="og:type" content="article" />
  <meta property="og:title" content="{t}" />
  <meta property="og:description" content="{d}" />
  <meta property="og:url" content="{u}" />
  <meta property="og:site_name" content="DischargeAI" />
  <meta name="theme-color" content="#ffffff" />
  <link rel="stylesheet" href="../styles.css?v=53" />
  <link rel="stylesheet" href="../guides/guides.css?v=1" />
  <link rel="stylesheet" href="study.css?v=1" />
  <script src="study.js?v=1"></script>
  <script type="application/ld+json">{ld}</script>
</head>
<body>
  <header class="topbar">
    <a class="brand" href="../"><span class="logo">Dx</span><span>Discharge AI</span></a>
    <div class="account"><a class="btn small-top" href="../?src=study">Open the app</a></div>
  </header>
  <main class="guide">
{body}
  </main>
  <footer class="guide-footer">
    <a href="./">All study notes</a><a href="../guides/">Guides</a><a href="../">DischargeAI</a><a href="../privacy.html">Privacy</a><a href="../terms.html">Terms</a>
    <p>Educational notes for doctors and medical students, not treatment advice. Guidelines change: check the source and follow your unit's protocols.</p>
  </footer>
</body>
</html>
'''

def cta(src):
    return f'''    <div class="cta"><b>Writing discharge summaries?</b><p>First 5 patients free. Snap the case-file photos, mask the IDs, and get a full summary in your department's format to check.</p>
<a class="btn big" href="../?src={src}">Try Discharge AI free →</a></div>'''

def updates(n):
    return "\n".join(f'    <h2>{esc(u["heading"])}</h2>\n    <ul class="points">' + "".join(f"<li><b>{esc(a)}:</b> {esc(b)}</li>" for a, b in u["items"]) + "</ul>" for u in n["updates"])

def card(n):
    return (f'<a class="gcard" href="{n["slug"]}"><span class="kind">{esc(n["topic"])} · {nice(n["date"])}</span>'
            f'<b>{esc(n["title"])}</b><span>{esc(n["summary"])}</span></a>')

pub = {"@type": "Organization", "name": "DischargeAI", "url": SITE}
for old in (OUT / "study").glob("*.html"): old.unlink()

desc = "Free PDF notes on recent guideline changes in medicine, for residents and medical students."
listing = f'<div class="cards">{"".join(map(card, notes))}</div>' if notes else '<p class="empty">The first notes are on their way. Please check back soon.</p>'
(OUT / "study/index.html").write_text(page("Free Medicine Study Notes (PDF)", desc, "/study/", f'''    <p class="crumbs"><a href="../">DischargeAI</a> › Study</p>
    <h1>Study notes</h1>
    <p class="lede">{desc} No sign-in needed.</p>
    {listing}
{cta("study")}''', {"@context": "https://schema.org", "@type": "CollectionPage", "headline": "Study notes", "description": desc, "mainEntityOfPage": SITE + "/study/", "publisher": pub}), "utf-8")

for n in notes:
    url = BUCKET + quote(n["file"])
    more = [m for m in notes if m is not n][:4]
    related = f'\n<section class="related"><h2>More study notes</h2><div class="cards">{"".join(map(card, more))}</div></section>' if more else ""
    (OUT / f'study/{n["slug"]}.html').write_text(page(n["title"], n["summary"], f'/study/{n["slug"]}', f'''    <p class="crumbs"><a href="../">DischargeAI</a> › <a href="./">Study</a> › {esc(n["topic"])}</p>
    <h1>{esc(n["title"])}</h1>
    <p class="meta-line">{esc(n["topic"])} · {nice(n["date"])} · Last checked {nice(n["checked"])}</p>
    <p class="lede">{esc(n["summary"])}</p>
    <p class="jump"><a href="#pdf">Just want the PDF? Jump to it ↓</a></p>
{updates(n)}
    <h2 id="pdf">Get the full notes</h2>
    <div class="dl"><a class="btn primary big" href="{url}?download={quote(n["file"])}">⬇ Download PDF</a><a class="btn big" href="{url}">Open PDF</a></div>
    <p class="source-line"><b>Sources:</b> {esc(n["source"])}</p>
{cta("study_" + n["slug"].replace("-", "_"))}{related}''', {"@context": "https://schema.org", "@type": "Article", "headline": n["title"], "description": n["summary"], "datePublished": n["date"], "dateModified": n["checked"], "mainEntityOfPage": f'{SITE}/study/{n["slug"]}', "publisher": pub}), "utf-8")

sm = OUT / "sitemap.xml"
s = re.sub(r"  <url><loc>[^<]*/study/.*?</url>\n", "", sm.read_text("utf-8"))
rows = f'  <url><loc>{SITE}/study/</loc>{"<lastmod>" + max(n["checked"] for n in notes) + "</lastmod>" if notes else ""}<priority>0.8</priority></url>\n'
rows += "".join(f'  <url><loc>{SITE}/study/{n["slug"]}</loc><lastmod>{n["checked"]}</lastmod><priority>0.7</priority></url>\n' for n in notes)
sm.write_text(s.replace("</urlset>", rows + "</urlset>"), "utf-8")
print(f"Built {len(notes)} note page(s) + index + sitemap")
