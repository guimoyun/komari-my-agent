#!/usr/bin/env python3
"""Copy the versioned UFI Tools helper into the release asset directory."""
import hashlib
import json
import shutil
from pathlib import Path

root = Path(__file__).resolve().parents[1]
source_root = root / "ufi-tools"
manifest = json.loads((source_root / "manifest.json").read_text(encoding="utf-8"))
version = manifest["version"]
entry = manifest["entry"]
if entry != f"komari-agent-helper-v{version}.html":
    raise SystemExit(f"UFI entry name must contain manifest version: {entry} vs {version}")
source = source_root / entry
if not source.is_file():
    raise SystemExit(f"UFI entry not found: {source}")
out = root / "dist" / source.name
out.parent.mkdir(parents=True, exist_ok=True)
shutil.copy2(source, out)
digest = hashlib.sha256(out.read_bytes()).hexdigest()
(root / "dist" / "UFI-TOOLS-SHA256SUMS.txt").write_text(f"{digest}  {out.name}\n", encoding="utf-8")
print(f"{digest}  {out.name}")
