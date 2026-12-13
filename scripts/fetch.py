"""channels.json에 적힌 유튜브 채널의 새 영상을 RSS로 가져와 feed.json을 만든다.

표준 라이브러리만 사용한다. GitHub Actions에서 정해진 시간마다 실행된다.
"""
import json
import re
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HEADERS = {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36",
    "Accept-Language": "ko,en;q=0.8",
    "Cookie": "CONSENT=YES+1; SOCS=CAI",
}
NS = {
    "a": "http://www.w3.org/2005/Atom",
    "yt": "http://www.youtube.com/xml/schemas/2015",
    "media": "http://search.yahoo.com/mrss/",
}
ID_RE = re.compile(r"UC[\w-]{22}")


def get(url, timeout=20):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")


def resolve_channel_id(ch):
    if ch.get("channel_id"):
        return ch["channel_id"]
    url = ch.get("url", "").strip()
    m = re.search(r"/channel/(UC[\w-]{22})", url)
    if m:
        return m.group(1)
    if url.startswith("@"):
        url = "https://www.youtube.com/" + url
    html = get(url)
    for pat in (
        r'<link rel="canonical" href="https://www\.youtube\.com/channel/(UC[\w-]{22})"',
        r'"externalId":"(UC[\w-]{22})"',
        r'"browseId":"(UC[\w-]{22})"',
        r'"channelId":"(UC[\w-]{22})"',
    ):
        m = re.search(pat, html)
        if m:
            return m.group(1)
    raise ValueError("채널 ID를 찾지 못했어요. channels.json에 channel_id를 직접 적어주세요.")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def is_short(video_id):
    """쇼츠 주소가 리다이렉트 없이 열리면 쇼츠로 본다. 판단이 안 되면 False."""
    req = urllib.request.Request(
        f"https://www.youtube.com/shorts/{video_id}", headers=HEADERS, method="HEAD"
    )
    try:
        with _opener.open(req, timeout=10) as r:
            return r.status == 200
    except urllib.error.HTTPError:
        return False
    except Exception:
        return False


def parse_feed(xml_text):
    root = ET.fromstring(xml_text)
    out = []
    for e in root.findall("a:entry", NS):
        vid = e.findtext("yt:videoId", default="", namespaces=NS)
        if not vid:
            continue
        thumb = e.find("media:group/media:thumbnail", NS)
        desc = e.findtext("media:group/media:description", default="", namespaces=NS)
        out.append(
            {
                "id": vid,
                "title": e.findtext("a:title", default="", namespaces=NS),
                "published": e.findtext("a:published", default="", namespaces=NS),
                "thumb": thumb.get("url") if thumb is not None else f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                "desc": desc[:280],
            }
        )
    return out


def main():
    cfg = json.loads((ROOT / "channels.json").read_text(encoding="utf-8"))
    st = cfg.get("settings", {})
    hide_shorts = st.get("hide_shorts", True)
    per = int(st.get("max_per_channel", 8))
    cutoff = datetime.now(timezone.utc) - timedelta(days=int(st.get("max_age_days", 30)))

    items, errors = [], []
    for ch in cfg.get("channels", []):
        name = ch.get("name") or ch.get("url")
        try:
            cid = resolve_channel_id(ch)
            entries = parse_feed(get(f"https://www.youtube.com/feeds/videos.xml?channel_id={cid}"))
        except Exception as ex:  # noqa: BLE001
            errors.append({"channel": name, "error": str(ex)[:200]})
            print(f"[실패] {name}: {ex}", file=sys.stderr)
            continue
        kept = 0
        for v in entries:
            if kept >= per:
                break
            try:
                when = datetime.fromisoformat(v["published"].replace("Z", "+00:00"))
            except ValueError:
                when = datetime.now(timezone.utc)
            if when < cutoff:
                continue
            short = is_short(v["id"]) if hide_shorts else False
            if short:
                continue
            v.update(channel=name, category=ch.get("category", "기타"), short=short)
            items.append(v)
            kept += 1
        print(f"[완료] {name}: {kept}개")

    items.sort(key=lambda v: v["published"], reverse=True)
    feed = {
        "updated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "items": items,
        "errors": errors,
    }
    (ROOT / "feed.json").write_text(json.dumps(feed, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
