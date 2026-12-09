#!/usr/bin/env python3
"""Check that every plugin under plugins/ is published and documented.

For each plugins/<name>/.claude-plugin/plugin.json:
- plugin.json's "name" must equal the directory name,
- .claude-plugin/marketplace.json must list it with source "./plugins/<name>",
- README.md and README.ja.md must link to "./plugins/<name>/".
Every marketplace entry and README link must also point at a plugin that exists.

This is the plugin counterpart of check_readme_consistency.py: a plugin that is
added without a marketplace entry cannot be installed, and one without a README
row is invisible.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
PLUGINS_DIR = REPO_ROOT / "plugins"
MARKETPLACE = REPO_ROOT / ".claude-plugin" / "marketplace.json"
README_FILES = [REPO_ROOT / "README.md", REPO_ROOT / "README.ja.md"]

LINK_RE = re.compile(r"\]\(\./plugins/([a-zA-Z0-9._-]+)/\)")


def main() -> int:
    errors: list[str] = []

    plugins: set[str] = set()
    for manifest in sorted(PLUGINS_DIR.glob("*/.claude-plugin/plugin.json")):
        directory = manifest.parent.parent.name
        plugins.add(directory)
        name = json.loads(manifest.read_text(encoding="utf-8")).get("name")
        if name != directory:
            errors.append(f"{manifest}: name is {name!r}, expected {directory!r}")

    if not MARKETPLACE.is_file():
        if plugins:
            errors.append(f"{MARKETPLACE}: missing, but plugins/ holds {', '.join(sorted(plugins))}")
        listed: dict[str, str] = {}
    else:
        entries = json.loads(MARKETPLACE.read_text(encoding="utf-8")).get("plugins", [])
        listed = {e.get("name"): e.get("source") for e in entries}

    for name in sorted(plugins):
        if name not in listed:
            errors.append(f"{MARKETPLACE.name}: plugin {name!r} is not listed")
        elif listed[name] != f"./plugins/{name}":
            errors.append(f"{MARKETPLACE.name}: {name!r} has source {listed[name]!r}, expected './plugins/{name}'")
    for name in sorted(set(listed) - plugins):
        errors.append(f"{MARKETPLACE.name}: lists {name!r}, which has no plugins/{name}/.claude-plugin/plugin.json")

    for readme in README_FILES:
        linked = set(LINK_RE.findall(readme.read_text(encoding="utf-8")))
        for name in sorted(plugins - linked):
            errors.append(f"{readme.name}: no link to ./plugins/{name}/")
        for name in sorted(linked - plugins):
            errors.append(f"{readme.name}: links to ./plugins/{name}/, which is not a plugin")

    for e in errors:
        print(e, file=sys.stderr)
    if errors:
        return 1
    print(f"OK   {len(plugins)} plugin(s) are listed in the marketplace and both READMEs")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
