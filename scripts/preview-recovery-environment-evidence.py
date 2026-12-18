"""Bounded GET-only evidence for the existing recovery environment, not authorization."""
import json
import os
import ssl
import sys
import unittest
import urllib.request
import urllib.error
from unittest.mock import patch

BASE = "https://api.github.com/repos/buzztimothy/QB-Practice-Lab/environments/bbb-preview-recovery"
POLICIES = BASE + "/deployment-branch-policies?per_page=100&page=1"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

class EvidenceUnavailable(Exception):
    """Carry only a fixed endpoint label and bounded failure category."""
    def __init__(self, stage, category):
        self.stage = stage
        self.category = category
        super().__init__("read-only evidence unavailable")

def reader(token):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect(),
        urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    def get(url):
        if url not in {BASE, POLICIES}:
            raise ValueError("unexpected endpoint")
        req = urllib.request.Request(url, method="GET", headers={
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2026-03-10",
            "Authorization": "Bearer " + token,
            "User-Agent": "practice-lab-recovery-evidence",
        })
        stage = "environment" if url == BASE else "branch_policies"
        try:
            with opener.open(req, timeout=15) as response:
                data = response.read(1_000_001)
                if response.status != 200:
                    raise EvidenceUnavailable(stage, "unexpected_status")
                if len(data) > 1_000_000:
                    raise EvidenceUnavailable(stage, "response_too_large")
                return json.loads(data)
        except urllib.error.HTTPError as error:
            # Never print the exception, URL, headers, response body or token.
            code = error.code
            category = "http_" + str(code) if type(code) is int and 300 <= code <= 599 else "unexpected_status"
            raise EvidenceUnavailable(stage, category) from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise EvidenceUnavailable(stage, "transport") from None
        except (json.JSONDecodeError, UnicodeError):
            raise EvidenceUnavailable(stage, "invalid_json") from None
    return get

def observe(get):
    env = get(BASE)
    if not isinstance(env, dict) or env.get("name") != "bbb-preview-recovery":
        raise ValueError("invalid environment")
    rules = env.get("protection_rules")
    if not isinstance(rules, list) or not all(isinstance(r, dict) for r in rules):
        raise ValueError("invalid rules")
    review = [r for r in rules if r.get("type") == "required_reviewers"]
    owner = False
    self_review = None
    if len(review) == 1:
        reviewers = review[0].get("reviewers")
        owner = (isinstance(reviewers, list) and len(reviewers) == 1
                 and isinstance(reviewers[0], dict) and reviewers[0].get("type") == "User"
                 and isinstance(reviewers[0].get("reviewer"), dict)
                 and reviewers[0]["reviewer"].get("login") == "buzztimothy")
        self_review = review[0].get("prevent_self_review")
    branch = env.get("deployment_branch_policy")
    main_only = False
    if (isinstance(branch, dict) and branch.get("custom_branch_policies") is True
            and branch.get("protected_branches") is False):
        policy = get(POLICIES)
        if not isinstance(policy, dict):
            raise ValueError("invalid policies")
        items = policy.get("branch_policies")
        main_only = (policy.get("total_count") == 1 and isinstance(items, list)
                     and len(items) == 1 and isinstance(items[0], dict)
                     and items[0].get("name") == "main" and items[0].get("type") == "branch")
    # The public REST schema may omit administrator bypass. Never infer it.
    bypass = env.get("can_admins_bypass")
    return {
        "sole_owner_reviewer": "VERIFIED" if owner else "NOT_VERIFIED",
        "main_branch_only": "VERIFIED" if main_only else "NOT_VERIFIED",
        "owner_self_review_allowed": "VERIFIED" if self_review is False else "NOT_VERIFIED",
        "administrator_bypass_disabled": ("VERIFIED" if bypass is False else
            "NOT_VERIFIED" if bypass is True else "UNVERIFIED"),
    }

class Fixtures(unittest.TestCase):
    def fixture(self, *, bypass=None, reviewer="buzztimothy", policy_type="branch", count=1):
        env = {"name": "bbb-preview-recovery", "protection_rules": [
            {"type": "required_reviewers", "prevent_self_review": False, "reviewers": [
                {"type": "User", "reviewer": {"login": reviewer}}]}],
            "deployment_branch_policy": {"custom_branch_policies": True, "protected_branches": False}}
        if bypass is not None:
            env["can_admins_bypass"] = bypass
        policies = {"total_count": count, "branch_policies": [{"name": "main", "type": policy_type}]}
        return lambda url: {BASE: env, POLICIES: policies}[url]

    def test_matching_and_missing_bypass(self):
        result = observe(self.fixture())
        self.assertEqual(result["sole_owner_reviewer"], "VERIFIED")
        self.assertEqual(result["main_branch_only"], "VERIFIED")
        self.assertEqual(result["owner_self_review_allowed"], "VERIFIED")
        self.assertEqual(result["administrator_bypass_disabled"], "UNVERIFIED")

    def test_explicit_bypass(self):
        self.assertEqual(observe(self.fixture(bypass=False))["administrator_bypass_disabled"], "VERIFIED")
        self.assertEqual(observe(self.fixture(bypass=True))["administrator_bypass_disabled"], "NOT_VERIFIED")

    def test_mismatches(self):
        self.assertEqual(observe(self.fixture(reviewer="other"))["sole_owner_reviewer"], "NOT_VERIFIED")
        for options in ({"policy_type": "tag"}, {"count": 2}):
            self.assertEqual(observe(self.fixture(**options))["main_branch_only"], "NOT_VERIFIED")

    def test_bounded_http_diagnostics(self):
        for url, stage, status in [(BASE, "environment", 403), (POLICIES, "branch_policies", 404)]:
            error = urllib.error.HTTPError(url, status, "fake-sensitive-content", {}, None)
            with patch.object(urllib.request.OpenerDirector, "open", side_effect=error):
                with self.assertRaises(EvidenceUnavailable) as caught:
                    reader("fake-sensitive-token")(url)
                self.assertEqual((caught.exception.stage, caught.exception.category), (stage, "http_" + str(status)))
                self.assertNotIn("fake-sensitive", str(caught.exception))

    def test_bounded_transport_diagnostics(self):
        with patch.object(urllib.request.OpenerDirector, "open", side_effect=urllib.error.URLError("fake-sensitive-content")):
            with self.assertRaises(EvidenceUnavailable) as caught:
                reader("fake-sensitive-token")(BASE)
            self.assertEqual((caught.exception.stage, caught.exception.category), ("environment", "transport"))
            self.assertNotIn("fake-sensitive", str(caught.exception))

    def test_invalid_environment(self):
        with self.assertRaises(ValueError):
            observe(lambda url: {"name": "unexpected"})

def main():
    if sys.argv[1:] == ["--self-test"]:
        unittest.main(argv=[sys.argv[0]])
        return
    if (sys.argv[1:] or os.environ.get("GITHUB_REPOSITORY") != "buzztimothy/QB-Practice-Lab"
            or os.environ.get("GITHUB_REF") != "refs/heads/main"
            or os.environ.get("GITHUB_EVENT_NAME") != "push"):
        raise ValueError("unreviewed source")
    token = os.environ.get("GH_TOKEN")
    if not token:
        raise ValueError("missing token")
    result = observe(reader(token))
    for name, status in result.items():
        print(name + "=" + status)
    print("external_operator_freeze_and_recovery_authorization=UNVERIFIED")
    if any(status != "VERIFIED" for status in result.values()):
        print("RECOVERY_ENVIRONMENT_EVIDENCE_PARTIAL")
    else:
        print("RECOVERY_ENVIRONMENT_FIELDS_OBSERVED")

if __name__ == "__main__":
    try:
        main()
    except EvidenceUnavailable as error:
        print("RECOVERY_ENVIRONMENT_EVIDENCE_UNAVAILABLE")
        print("endpoint=" + error.stage + " category=" + error.category)
        sys.exit(1)
    except Exception:
        print("RECOVERY_ENVIRONMENT_EVIDENCE_UNAVAILABLE")
        print("category=source_or_response_validation")
        sys.exit(1)
