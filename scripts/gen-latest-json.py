#!/usr/bin/env python3
"""生成更新检查清单 latest.json（照 Ottr 路数：静态资产，不走 GitHub API）。

用法: gen-latest-json.py <gh-release-json> <out_path>
输入 = `gh release view <tag> --json tagName,body,publishedAt,assets` 的输出。
清单随 Release 资产发布，客户端拉
https://github.com/huluohu/XingXing/releases/latest/download/latest.json
（静态文件下载，无 api.github.com 未认证 60 次/小时/IP 限流）。
"""
import json
import os
import sys
import pathlib

NOTES_MAX_CHARS = 6000


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    src, out = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
    data = json.loads(src.read_text(encoding="utf-8"))
    tag = data["tagName"]
    repo = os.environ.get("GITHUB_REPOSITORY", "huluohu/XingXing")
    base = f"https://github.com/{repo}/releases/download/{tag}"
    assets = [
        {"name": a["name"], "url": f"{base}/{a['name']}", "size": a.get("size", 0)}
        for a in data.get("assets", [])
        if a["name"] != "latest.json"
    ]
    assets.sort(key=lambda a: a["name"])
    notes = (data.get("body") or "").strip()
    if len(notes) > NOTES_MAX_CHARS:
        notes = notes[:NOTES_MAX_CHARS].rstrip() + "\n…"
    manifest = {
        "version": tag.lstrip("v"),
        "tag": tag,
        "notes": notes,
        "pub_date": data.get("publishedAt") or data.get("createdAt") or "",
        "assets": assets,
    }
    out.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"gen-latest-json: {out} written ({tag}, {len(assets)} assets)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
