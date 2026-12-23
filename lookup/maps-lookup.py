#!/usr/bin/env python3
"""On-demand place lookup for self-hosted maps (loopback-only behind Caddy).

GET /lookup/?name=<place>&address=<address> -> JSON:
  {
    "phone": "", "website": "",
    "reviews": {"rating": "3.8", "count": 1373, "source": "Tripadvisor"} | null,
    "summary": "", "wiki": {"title", "url", "lang"} | null,
    "contact_ok": true|false
  }

Phone/website/reviews come from a one-off web search (Brave HTML, no API key);
the summary and wiki link come from Wikipedia. Results are cached in memory so
each place is only looked up once per service lifetime. No browser-side
requests: the PWA calls /lookup/ on the same origin and Caddy proxies here.
"""
import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from html import unescape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Loopback by default; the local Compose stack sets MAPS_LOOKUP_HOST=0.0.0.0.
HOST = os.environ.get("MAPS_LOOKUP_HOST", "127.0.0.1")
PORT = int(os.environ.get("MAPS_LOOKUP_PORT", "8083"))
UA_BROWSER = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124 Safari/537.36"
)
UA_SIMPLE = "maps/1.0 (self-hosted maps)"
CACHE_TTL = 7 * 86400
CACHE_TTL_PARTIAL = 600
CACHE_MAX = 500
CACHE = {}  # (folded name, folded address) -> (stored_at, payload)
CACHE_LOCK = threading.Lock()
BRAVE_LOCK = threading.Lock()
BRAVE_LAST = 0.0
BRAVE_MIN_GAP = 2.0

# Domains that are never the place's official website: search engines, social,
# directories, aggregators and review sites.
BLOCK_HOSTS = {
    "brave.com", "hackerone.com", "google.com", "google.gr", "googleusercontent.com",
    "bing.com", "duckduckgo.com", "ecosia.org", "mojeek.com", "yandex.com",
    "facebook.com", "instagram.com", "youtube.com", "tiktok.com", "twitter.com",
    "x.com", "linkedin.com", "reddit.com", "wikipedia.org", "wikidata.org",
    "tripadvisor.com", "tripadvisor.com.gr", "tripadvisor.co.uk", "booking.com",
    "foursquare.com", "yelp.com", "vrisko.gr", "cybo.com", "xo.gr", "efood.gr",
    "e-food.gr", "skroutz.gr", "apple.com", "waze.com", "revieweuro.com",
    "reviewit.gr", "thefork.gr", "museumsatlas.com", "elculture.gr",
    "imgs.search.brave.com", "search.brave.com",
}

PHONE_RE = re.compile(
    r"(?<![\d+])(?:\+?30[\s().-]*)?"
    r"(?:2\d{2}[\s().-]*\d{3,4}[\s().-]*\d{3,4}|69\d[\s().-]*\d{3}[\s().-]*\d{4})"
    r"(?!\d)"
)
TEL_RE = re.compile(r'href="tel:([^"]+)"', re.I)
CITE_RE = re.compile(r'<cite[^>]*class="[^"]*snippet-url[^"]*"[^>]*>([\s\S]*?)</cite>', re.I)
ANCHOR_RE = re.compile(r'<a[^>]+href="(https?://[^"]+)"', re.I)
TAG_RE = re.compile(r"<[^>]+>")
SVG_RE = re.compile(r"<svg[\s\S]*?</svg>", re.I)
COMMENT_RE = re.compile(r"<!--[\s\S]*?-->")
WEBSITE_MENTION_RE = re.compile(
    r"(?:Website|Site|Ιστοσελίδα)\s*[:：]\s*(?:https?://)?"
    r"((?:www\.)?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:/[^\s<>\"']*)?)",
    re.I,
)
REVIEW_TITLE_RE = re.compile(
    r'class="[^"]*\btitle\b[^"]*"[^>]*>([\s\S]{1,140}?)</div>', re.I
)
REVIEW_LINE_RE = re.compile(
    r'>\s*([0-5](?:[.,]\d+)?)\s+([^\W\d_][\w .&+]{1,28}?)\s+(\d[\d.,]*)'
)


def fold(s):
    s = unicodedata.normalize("NFD", str(s or ""))
    s = "".join(c for c in s if unicodedata.category(c) != "Mn").lower()
    return re.sub(r"[^\w]+", " ", s.replace("ς", "σ")).strip()


def normalize_phone(raw):
    s = unescape(str(raw or ""))
    digits = re.sub(r"\D", "", s)
    if digits.startswith("0030"):
        digits = digits[4:]
    elif digits.startswith("30") and len(digits) > 10:
        digits = digits[2:]
    if len(digits) != 10 or not (digits.startswith("2") or digits.startswith("69")):
        return ""
    return "+30" + digits


def short_address(addr):
    parts = [p.strip() for p in str(addr or "").split(",") if p.strip()]
    return ", ".join(parts[:3])


def http_once(url, ua, timeout=12):
    req = urllib.request.Request(url, headers={
        "User-Agent": ua,
        "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "el-GR,el;q=0.9,en;q=0.8",
    })
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read(3_000_000).decode("utf-8", "replace")


def http_get(url, ua, timeout=12, retries=0, retry_delay=2.0):
    last = None
    for attempt in range(retries + 1):
        try:
            return http_once(url, ua, timeout)
        except urllib.error.HTTPError as err:
            last = err
            if err.code not in (429, 500, 502, 503, 504) or attempt >= retries:
                raise
            time.sleep(retry_delay * (attempt + 1))
        except Exception as err:  # noqa: BLE001 - network errors are retried once
            last = err
            if attempt >= retries:
                raise
            time.sleep(retry_delay * (attempt + 1))
    raise last


def brave_get(url):
    """Fetch Brave SERP via curl (urllib's TLS fingerprint gets 429s)."""
    global BRAVE_LAST
    curl = shutil.which("curl") or "curl"
    with BRAVE_LOCK:
        wait = BRAVE_MIN_GAP - (time.time() - BRAVE_LAST)
        if wait > 0:
            time.sleep(wait)
        try:
            last_err = None
            for attempt in range(3):
                try:
                    res = subprocess.run(
                        [
                            curl, "-fsSL", "--max-time", "15", "-A", UA_BROWSER,
                            "-H", "Accept-Language: el-GR,el;q=0.9,en;q=0.8",
                            "--", url,
                        ],
                        capture_output=True,
                        timeout=20,
                    )
                except subprocess.TimeoutExpired as err:
                    res = None
                    last_err = err
                if res is not None and res.returncode == 0:
                    return res.stdout.decode("utf-8", "replace")
                if res is not None:
                    last_err = RuntimeError(f"curl exited {res.returncode}")
                if attempt < 2:
                    time.sleep(1.5 * (attempt + 1))
            raise last_err or RuntimeError("brave fetch failed")
        finally:
            BRAVE_LAST = time.time()


def host_of(url):
    try:
        return (urllib.parse.urlparse(url).hostname or "").lower().removeprefix("www.")
    except Exception:
        return ""


def host_blocked(host):
    if not host or "." not in host:
        return True
    for b in BLOCK_HOSTS:
        if host == b or host.endswith("." + b):
            return True
    return any(tok in host for tok in (
        "tripadvisor", "brave.com", "google.", "bing.com", "duckduckgo",
        "review", "vrisko", "xo.gr", "cybo", "facebook", "instagram",
    ))


def clean_website(url):
    url = unescape(str(url or "").strip()).strip(".,;:)]}>'\"")
    if not url:
        return ""
    if url.startswith("//"):
        url = "https:" + url
    elif not re.match(r"^[a-z][a-z0-9+.-]*://", url, re.I):
        url = "https://" + url
    try:
        parsed = urllib.parse.urlparse(url)
    except Exception:
        return ""
    if parsed.scheme not in ("http", "https"):
        return ""
    host = host_of(url)
    if host_blocked(host):
        return ""
    # Prefer https for bare domains.
    if parsed.scheme == "http":
        url = "https://" + url[len("http://"):]
    return url


def pick_phone(html):
    found = []
    for m in TEL_RE.finditer(html):
        p = normalize_phone(unescape(m.group(1)))
        if p:
            found.append(p)
    if not found:
        text = unescape(TAG_RE.sub(" ", SVG_RE.sub(" ", html)))
        for m in PHONE_RE.finditer(text):
            p = normalize_phone(m.group(0))
            if p:
                found.append(p)
    if not found:
        return ""
    counts = Counter(found)
    best_count = max(counts.values())
    for p in found:  # preserve first-seen order on ties
        if counts[p] == best_count:
            return p
    return found[0]


def parse_domain_from_cite(text):
    s = unescape(TAG_RE.sub("", text))
    s = re.sub(r"^https?://\s*", "", s.strip(), flags=re.I)
    s = s.replace("\u200b", "").strip()
    m = re.match(r"([a-z0-9-]+(?:\.[a-z0-9-]+)+)", s, re.I)
    return m.group(1).lower() if m else ""


def extract_website(html, name):
    candidates = []  # (domain, url)

    def add(raw):
        url = clean_website(raw)
        if not url:
            return
        host = host_of(url)
        if not any(h == host for h, _ in candidates):
            candidates.append((host, url))

    text = unescape(SVG_RE.sub(" ", COMMENT_RE.sub(" ", html)))
    text = TAG_RE.sub(" ", text)
    text = re.sub(r"\s+", " ", text)
    for m in WEBSITE_MENTION_RE.finditer(text):
        add(m.group(1))
    for m in CITE_RE.finditer(html):
        dom = parse_domain_from_cite(m.group(1))
        if dom:
            add("https://" + dom + "/")
    for m in ANCHOR_RE.finditer(html):
        add(m.group(1))
    if not candidates:
        return ""
    tokens = [t for t in fold(name).split() if len(t) >= 3 and not t.isdigit()]

    def score(item):
        host, _ = item
        base = host.replace(".", "").replace("-", "")
        hits = sum(1 for t in tokens if t in base)
        return hits

    # Declared "Website: ..." mentions come first; then name-matching domains.
    declared = []
    for m in WEBSITE_MENTION_RE.finditer(text):
        url = clean_website(m.group(1))
        if url:
            declared.append((host_of(url), url))
    if declared:
        return declared[0][1]
    if tokens:
        matching = [c for c in candidates if score(c) > 0]
        if matching:
            matching.sort(key=score, reverse=True)
            return matching[0][1]
    return candidates[0][1]


def extract_reviews(html, name):
    blocks = []
    pos = 0
    while True:
        idx = html.find('class="rating flex-hcenter', pos)
        if idx < 0:
            break
        pos = idx + 20
        chunk = html[idx:idx + 1600]
        text = unescape(SVG_RE.sub(" ", COMMENT_RE.sub(" ", chunk)))
        text = re.sub(r"<[^>]+>", " ", text)
        text = re.sub(r"\s+", " ", text).strip()
        lm = REVIEW_LINE_RE.search(text)
        rating, source, count = "", "", None
        if lm:
            rating = lm.group(1).replace(",", ".")
            source = lm.group(2).strip()
            try:
                count = int(re.sub(r"[^\d]", "", lm.group(3)) or "0")
            except ValueError:
                count = None
        if not rating:
            m = re.match(r'[^>]*>\s*([0-5](?:[.,]\d+)?)\b', text)
            rating = m.group(1).replace(",", ".") if m else ""
        pre = html[max(0, idx - 900):idx]
        titles = REVIEW_TITLE_RE.findall(pre)
        title = ""
        if titles:
            title = re.sub(r"\s+", " ", unescape(TAG_RE.sub(" ", titles[-1]))).strip()
        if rating:
            blocks.append({
                "title": title,
                "rating": rating,
                "count": count,
                "source": source,
            })
    if not blocks:
        return None
    tokens = [t for t in fold(name).split() if len(t) >= 3]

    def name_hits(b):
        t = fold(b.get("title", ""))
        return sum(1 for tok in tokens if tok in t)

    if tokens:
        best = max(blocks, key=name_hits)
        if name_hits(best) > 0:
            return {"rating": best["rating"], "count": best["count"], "source": best["source"]}
    b = blocks[0]
    return {"rating": b["rating"], "count": b["count"], "source": b["source"]}


def parse_search_html(html, name):
    return {
        "phone": pick_phone(html),
        "website": extract_website(html, name),
        "reviews": extract_reviews(html, name),
    }


def web_contact(name, address):
    query = " ".join(x for x in (name, short_address(address), "τηλέφωνο") if x)
    url = "https://search.brave.com/search?q=" + urllib.parse.quote(query)
    try:
        html = brave_get(url)
    except Exception:
        return None
    return parse_search_html(html, name)


def wiki_search(name):
    """Return {title, url, lang, summary} for the best matching Wikipedia page."""
    folded = fold(name)
    tokens = [t for t in folded.split() if len(t) >= 3]
    if not tokens:
        return None
    greek = any("\u0370" <= ch <= "\u03ff" or "\u1f00" <= ch <= "\u1fff" for ch in name)
    langs = ["el", "en"] if greek else ["en", "el"]
    best = None
    for lang in langs:
        try:
            api = (
                f"https://{lang}.wikipedia.org/w/api.php?action=query&list=search"
                f"&srsearch={urllib.parse.quote(name)}&srlimit=4&format=json"
            )
            data = json.loads(http_get(api, UA_SIMPLE, timeout=10, retries=1))
            hits = data.get("query", {}).get("search", [])
        except Exception:
            continue
        for hit in hits:
            title = str(hit.get("title", "")).strip()
            if not title:
                continue
            title_tokens = set(fold(title).split())
            overlap = len(title_tokens & set(tokens))
            if not overlap:
                continue
            count = max(1, min(len(tokens), len(title_tokens)))
            ratio = overlap / count
            if ratio < 0.5:
                continue
            if best is None or ratio > best[0]:
                best = (ratio, lang, title)
        if best and best[0] >= 0.99:
            break
    if not best:
        return None
    _, lang, title = best
    try:
        api = (
            f"https://{lang}.wikipedia.org/api/rest_v1/page/summary/"
            + urllib.parse.quote(title.replace(" ", "_"), safe="")
        )
        data = json.loads(http_get(api, UA_SIMPLE, timeout=10, retries=1))
    except Exception:
        return None
    if data.get("type") == "disambiguation":
        return None
    page_title = str(data.get("title") or title).strip()
    extract = str(data.get("extract") or "").strip()
    try:
        url = data["content_urls"]["desktop"]["page"]
    except Exception:
        url = f"https://{lang}.wikipedia.org/wiki/" + urllib.parse.quote(title.replace(" ", "_"))
    if not re.match(r"^https://[a-z-]+\.wikipedia\.org/", url or ""):
        return None
    if len(extract) > 360:
        cut = extract[:360]
        dot = cut.rfind(". ")
        extract = (cut[:dot + 1] if dot > 120 else cut.rstrip() + "…")
    return {"title": page_title, "url": url, "lang": lang, "summary": extract}


def cached_lookup(name, address):
    ck = (fold(name), fold(address))
    now = time.time()
    with CACHE_LOCK:
        hit = CACHE.get(ck)
        if hit and now - hit[0] < (CACHE_TTL if hit[2] else CACHE_TTL_PARTIAL):
            return hit[1]
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        f_contact = pool.submit(web_contact, name, address)
        f_wiki = pool.submit(wiki_search, name)
        try:
            contact = f_contact.result(timeout=45)
        except Exception:
            contact = None
        try:
            wiki = f_wiki.result(timeout=20)
        except Exception:
            wiki = None
    contact = contact or {}
    data = {
        "phone": contact.get("phone") or "",
        "website": contact.get("website") or "",
        "reviews": contact.get("reviews") or None,
        "summary": (wiki or {}).get("summary") or "",
        "wiki": (
            {"title": wiki["title"], "url": wiki["url"], "lang": wiki["lang"]}
            if wiki else None
        ),
        "contact_ok": contact is not None,
    }
    full = bool(data["contact_ok"] or data["wiki"])
    with CACHE_LOCK:
        if len(CACHE) >= CACHE_MAX:
            oldest = min(CACHE, key=lambda k: CACHE[k][0])
            CACHE.pop(oldest, None)
        CACHE[ck] = (now, data, full)
    return data


class Handler(BaseHTTPRequestHandler):
    server_version = "maps-lookup"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

    def send_json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except BrokenPipeError:
            pass

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        name = (qs.get("name", [""])[0] or "").strip()[:200]
        address = (qs.get("address", [""])[0] or "").strip()[:300]
        if not name:
            self.send_json(400, {"error": "name required"})
            return
        if parsed.path not in ("/", "/lookup", "/lookup/"):
            self.send_json(404, {"error": "not found"})
            return
        data = cached_lookup(name, address)
        self.send_json(200, data)


if __name__ == "__main__":
    ThreadingHTTPServer.daemon_threads = True
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
