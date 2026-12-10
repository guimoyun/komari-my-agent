#!/usr/bin/env python3
"""Build the suite ZIP reproducibly from the checked-in plugin sources."""
import hashlib
import json
from pathlib import Path
import zipfile

root = Path(__file__).resolve().parents[1] / "plugin" / "suite"
version = json.loads((root / "komari-plugin.json").read_text())["version"]
output = root / f"komari-monitor-suite-v{version}.zip"
with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
    for name in ("komari-plugin.json", "script.js", "pages/admin.html"):
        info = zipfile.ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o100644 << 16
        archive.writestr(info, (root / name).read_bytes())
checksum = hashlib.sha256(output.read_bytes()).hexdigest()
(root / "SHA256SUMS.txt").write_text(f"{checksum}  {output.name}\n")
print(f"{checksum}  {output.name}")
