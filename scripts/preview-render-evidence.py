"""Read-only Preview observations; never grants operator or release authorization."""
import json
import os
import re
import ssl
import sys
import urllib.request
import urllib.error
import urllib.parse
import unittest

API = "https://api.render.com/v1"
HOST = "preview.clientpracticelabs.com"
NAME = "bbb-practice-lab-preview"
READY = "https://" + HOST + "/health/ready"
TERMINAL = {"live", "deactivated", "build_failed", "update_failed", "canceled", "pre_deploy_failed"}
ACTIVE = {"created", "queued", "build_in_progress", "update_in_progress", "pre_deploy_in_progress"}

class Blocked(Exception):
    pass

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def reader(key):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect(),
        urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    def get(url):
        # The key is sent only to the fixed Render API origin, never to readiness.
        headers = {"Accept": "application/json"}
        if url.startswith(API + "/"):
            headers["Authorization"] = "Bearer " + key
        elif url != READY:
            raise Blocked("UNEXPECTED_ORIGIN")
        try:
            with opener.open(urllib.request.Request(url, headers=headers, method="GET"), timeout=15) as response:
                data = response.read(2_000_001)
                if response.status != 200 or len(data) > 2_000_000:
                    raise Blocked("RESPONSE_INVALID")
                return json.loads(data)
        except urllib.error.HTTPError as exc:
            code = exc.code
            raise Blocked("HTTP_" + str(code) if code in {401,403,404,429,500,503} else "HTTP_FAILED") from None
        except (OSError, ValueError):
            raise Blocked("TRANSPORT_OR_JSON_FAILED") from None
    return get

def pages(get, path, field, params=None):
    results, seen = [], set()
    query = {"limit": "100", **(params or {})}
    for _ in range(10):
        batch = get(API + path + "?" + urllib.parse.urlencode(query))
        if not isinstance(batch, list) or len(batch) > 100:
            raise Blocked("PAGE_INVALID")
        if not batch:
            return results
        for item in batch:
            if not isinstance(item, dict) or not isinstance(item.get(field), dict):
                raise Blocked("PAGE_INVALID")
            results.append(item[field])
        cursor = batch[-1].get("cursor")
        if not isinstance(cursor, str) or not cursor or cursor in seen:
            raise Blocked("CURSOR_INVALID")
        seen.add(cursor)
        query["cursor"] = cursor
    raise Blocked("PAGE_LIMIT")

def live_snapshot(get, service_path):
    deploys = pages(get, service_path + "/deploys", "deploy")
    if not deploys or any(d.get("status") not in TERMINAL | ACTIVE for d in deploys):
        raise Blocked("DEPLOY_STATUS_UNKNOWN")
    if any(d["status"] in ACTIVE for d in deploys):
        raise Blocked("DEPLOY_ACTIVE")
    live = [d for d in deploys if d["status"] == "live"]
    if len(live) != 1:
        raise Blocked("LIVE_DEPLOY_AMBIGUOUS")
    deploy = live[0]
    commit = deploy.get("commit")
    sha = commit.get("id") if isinstance(commit, dict) else None
    ident = deploy.get("id")
    if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise Blocked("LIVE_SHA_INVALID")
    if not isinstance(ident, str) or not re.fullmatch(r"dep-[a-z0-9]+", ident):
        raise Blocked("DEPLOY_ID_INVALID")
    return ident, sha

def observe(get):
    matches = pages(get, "/services", "service", {"name": NAME})
    if len(matches) != 1 or matches[0].get("name") != NAME:
        raise Blocked("SERVICE_AMBIGUOUS")
    svc = matches[0]
    ident = svc.get("id")
    if (not isinstance(ident, str) or not re.fullmatch(r"srv-[a-z0-9]+", ident)
            or svc.get("type") != "web_service" or svc.get("branch") != "main"
            or svc.get("autoDeploy") != "no" or svc.get("suspended") != "not_suspended"):
        raise Blocked("SERVICE_CONFIGURATION_UNVERIFIED")
    path = "/services/" + ident
    domains = pages(get, path + "/custom-domains", "customDomain", {"name": HOST})
    if len(domains) != 1 or domains[0].get("name") != HOST or domains[0].get("verificationStatus") != "verified":
        raise Blocked("DOMAIN_UNVERIFIED")
    first = live_snapshot(get, path)
    # Check event endpoint access but do not treat event counts as proof of operator inactivity.
    events = get(API + path + "/events?limit=1")
    if not isinstance(events, list):
        raise Blocked("EVENTS_UNVERIFIED")
    if get(READY) != {"status": "ready"}:
        raise Blocked("READINESS_UNVERIFIED")
    if first != live_snapshot(get, path):
        raise Blocked("LIVE_DEPLOY_CHANGED")
    return first

class Fixtures(unittest.TestCase):
    def fake(self, *, status="live", health=None, domain="verified", auto="no", duplicate=False, drift=False):
        calls = 0
        def get(url):
            nonlocal calls
            if url == READY:
                return {"status":"ready"} if health is None else health
            parsed = urllib.parse.urlparse(url)
            path = parsed.path
            if "cursor" in urllib.parse.parse_qs(parsed.query):
                return []
            if path == "/v1/services":
                svc = {"id":"srv-test","name":NAME,"type":"web_service","branch":"main","autoDeploy":auto,"suspended":"not_suspended"}
                return [{"service":svc,"cursor":"1"}] * (2 if duplicate else 1)
            if path.endswith("/custom-domains"):
                return [{"customDomain":{"name":HOST,"verificationStatus":domain},"cursor":"1"}]
            if path.endswith("/events"):
                return []
            if path.endswith("/deploys"):
                calls += 1
                return [{"deploy":{"id":"dep-test","status":status,"commit":{"id":("b" if drift and calls > 1 else "a")*40}},"cursor":"1"}]
            raise AssertionError("unexpected URL")
        return get
    def test_healthy(self):
        self.assertEqual(observe(self.fake()), ("dep-test","a"*40))
    def test_blocks(self):
        for options, reason in [
            ({"status":"queued"},"DEPLOY_ACTIVE"),
            ({"status":"future"},"DEPLOY_STATUS_UNKNOWN"),
            ({"status":"deactivated"},"LIVE_DEPLOY_AMBIGUOUS"),
            ({"health":{"status":"not ready"}},"READINESS_UNVERIFIED"),
            ({"domain":"unverified"},"DOMAIN_UNVERIFIED"),
            ({"auto":"yes"},"SERVICE_CONFIGURATION_UNVERIFIED"),
            ({"duplicate":True},"SERVICE_AMBIGUOUS"),
            ({"drift":True},"LIVE_DEPLOY_CHANGED")]:
            with self.subTest(reason=reason), self.assertRaisesRegex(Blocked, reason):
                observe(self.fake(**options))
    def test_cursor_loop(self):
        with self.assertRaisesRegex(Blocked, "CURSOR_INVALID"):
            pages(lambda url: [{"service":{},"cursor":"same"}], "/services", "service")

def main():
    if sys.argv[1:] == ["--self-test"]:
        unittest.main(argv=[sys.argv[0]])
        return
    if sys.argv[1:] or os.environ.get("GITHUB_REF") != "refs/heads/main" or os.environ.get("GITHUB_EVENT_NAME") not in {"push", "workflow_dispatch"}:
        raise Blocked("SOURCE_UNVERIFIED")
    key = os.environ.get("RENDER_READONLY_API_KEY")
    if not key:
        raise Blocked("KEY_MISSING")
    ident, sha = observe(reader(key))
    print("RENDER_PREVIEW_OBSERVATION_PASS")
    print("live_deploy=" + ident + " live_sha=" + sha)
    print("readiness=true no_active_render_deploy_observed=true events_endpoint_read=true")
    print("external_operators_and_release_authorization=UNVERIFIED")

if __name__ == "__main__":
    try:
        main()
    except Blocked as exc:
        print("RENDER_PREVIEW_BLOCKED:" + str(exc))
        sys.exit(1)
    except Exception:
        print("RENDER_PREVIEW_BLOCKED:UNEXPECTED")
        sys.exit(1)
