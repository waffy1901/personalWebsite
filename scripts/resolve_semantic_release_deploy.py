#!/usr/bin/env python3
"""Resolve the immutable identity of the currently published semantic target."""
import argparse
import io
import json
import os
from pathlib import Path
import subprocess
import sys

sys.dont_write_bytecode = True
from check_netlify_published_deploy import (  # noqa: E402
    classify_site, strict_json, validate_inputs,
)


def resolve_published_deploy(expected_commit, expected_site, token):
    validate_inputs(expected_commit, expected_site)
    try:
        response = subprocess.run(
            [
                "curl", "-fsS", "--connect-timeout", "5", "--max-time", "15",
                "-H", f"Authorization: Bearer {token}",
                f"https://api.netlify.com/api/v1/sites/{expected_site}",
            ],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20,
        )
    except (OSError, subprocess.SubprocessError):
        raise ValueError("site API request failed") from None
    try:
        site = strict_json(io.StringIO(response.stdout.decode("utf-8")))
    except (json.JSONDecodeError, UnicodeDecodeError, RecursionError):
        raise ValueError("site response is not valid JSON") from None

    if not isinstance(site, dict):
        raise ValueError("site response must be an object")
    published = site.get("published_deploy")
    if not isinstance(published, dict):
        raise ValueError("published_deploy must be an object")
    result = classify_site(site, expected_commit, expected_site, published.get("id"))
    if result["decision"] != "published":
        raise ValueError("published_deploy.commit_ref does not match target_commit")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--github-output", type=Path)
    args = parser.parse_args()
    token = os.environ.get("NETLIFY_AUTH_TOKEN")
    site_id = os.environ.get("NETLIFY_SITE_ID")
    if not token or not site_id:
        print("NETLIFY_AUTH_TOKEN and NETLIFY_SITE_ID secrets are required.", file=sys.stderr)
        return 2
    try:
        result = resolve_published_deploy(os.environ.get("TARGET_COMMIT"), site_id, token)
    except ValueError as error:
        print(f"Invalid Netlify published deploy: {error}", file=sys.stderr)
        return 2
    if args.github_output:
        with args.github_output.open("a", encoding="utf-8") as output:
            print(f"id={result['deploy_id']}", file=output)
            print(f"url={result['deploy_url']}", file=output)
    else:
        print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
