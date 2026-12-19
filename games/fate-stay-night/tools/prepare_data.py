#!/usr/bin/env python3
"""Prepare raw ONScripter game data for the browser build in games/fate-stay-night/.

The web build serves the original game files from GitHub Pages, where every file
must stay below 100 MB and the whole site must stay below 1 GB.  This tool:

  * copies small files (script, font, ...) into DATA_DIR,
  * converts CP949 (EUC-KR) ONScripter scripts to UTF-8 so that the engine can
    run with ``--enc:utf8`` (OnscripterYuri has no built-in CP949 codec) and
    disables ``clickstr`` lines (their 2-byte comparison misfires on UTF-8),
  * splits large archives (arc.nsa, ...) into <CHUNK_MB> MB parts that the web
    shell fetches and reassembles in the virtual filesystem,
  * writes onsyuri_index.json describing every file (path, url(s), size).

Usage:
  python3 tools/prepare_data.py --src /path/to/raw_data --out data --index onsyuri_index.json

Nothing in the source directory is modified.
"""
import argparse
import json
import os
import sys

SCRIPT_NAMES = {"0.txt", "00.txt", "0.utf", "00.utf", "nscript.txt"}
SKIP_NAMES = {".ds_store", "thumbs.db", "desktop.ini"}


def detect_and_convert_script(data: bytes):
    """Return (utf8_bytes, encoding_detected, converted)."""
    if data.startswith(b"\xef\xbb\xbf"):
        data = data[3:]
    try:
        data.decode("utf-8")
        return data, "utf-8", False
    except UnicodeDecodeError:
        pass
    try:
        text = data.decode("cp949")
        return text.encode("utf-8"), "cp949", True
    except UnicodeDecodeError:
        pass
    try:
        text = data.decode("shift_jis")
        return text.encode("utf-8"), "shift_jis", True
    except UnicodeDecodeError:
        return data, "binary", False


def neutralize_clickstr(text: str):
    """Disable ``clickstr`` lines in a UTF-8 script.

    ONScripter compares the click characters two bytes at a time (they were
    Shift-JIS double-byte characters in the original scripts).  With UTF-8
    text every Korean/full-width character is three bytes long, so the 2-byte
    comparison produces false matches - e.g. U+3000, U+FF0C, U+FF0D, U+FF0E
    start with the same two bytes as the "！"/"？" entries of the usual Korean
    conversion's ``clickstr "」. ！？", 2`` line.  The engine then treats those
    characters as click points and stops before drawing a single line.
    ONScripter still handles the ``@`` / ``\\`` line endings itself, so the
    text flow keeps working with clickstr disabled.
    """
    lines = text.split("\n")
    disabled = 0
    for i, line in enumerate(lines):
        stripped = line.lstrip()
        if stripped.lower().startswith("clickstr ") or stripped.lower() == "clickstr":
            lines[i] = ";" + line
            disabled += 1
    return "\n".join(lines), disabled


def chunked_name(rel: str, idx: int) -> str:
    return rel + ".part%03d" % idx


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", required=True, help="directory with the raw ONScripter game data")
    ap.add_argument("--out", default="data", help="output data directory (default: data)")
    ap.add_argument("--index", default="onsyuri_index.json", help="output index json")
    ap.add_argument("--chunk-mb", type=float, default=90.0, help="max size of one output chunk in MB (default 90)")
    ap.add_argument("--title", default="Fate/stay night 한글판", help="title written into the index")
    ap.add_argument("--gamedir", default="/onsyuri/fate-stay-night", help="virtual game directory")
    ap.add_argument("--savedir", default="/onsyuri_save/fate-stay-night", help="virtual save directory")
    ap.add_argument("--args", default="", help="extra engine arguments, space separated (e.g. --enc:utf8)")
    ap.add_argument("--url-base", default="data/", help="url prefix stored in the index (default: data/)")
    args = ap.parse_args()

    src = os.path.abspath(args.src)
    out = os.path.abspath(args.out)
    if not os.path.isdir(src):
        print("source directory not found:", src, file=sys.stderr)
        return 1
    os.makedirs(out, exist_ok=True)
    chunk_limit = int(args.chunk_mb * 1024 * 1024)
    if chunk_limit > 99 * 1024 * 1024:
        print("warning: --chunk-mb is above GitHub's 100 MB per-file limit", file=sys.stderr)

    extra_args = [a for a in args.args.split(" ") if a]
    engine_args = []
    files = []
    converted_scripts = []

    for root, dirs, names in os.walk(src):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        names = sorted(n for n in names if not n.startswith(".") and n.lower() not in SKIP_NAMES)
        for name in names:
            path = os.path.join(root, name)
            rel = os.path.relpath(path, src).replace(os.sep, "/")
            if rel.startswith("../") or os.path.isabs(rel):
                continue
            if rel == os.path.relpath(out, src) or rel.startswith(os.path.relpath(out, src) + "/"):
                continue
            size = os.path.getsize(path)
            is_script = name.lower() in SCRIPT_NAMES
            print("  %-40s %10.1f MB" % (rel, size / 1048576.0), end="")

            if is_script:
                with open(path, "rb") as fp:
                    raw = fp.read()
                data, enc, converted = detect_and_convert_script(raw)
                if enc != "binary":
                    if "--enc:utf8" not in engine_args and "--enc:utf8" not in extra_args:
                        engine_args.append("--enc:utf8")
                    text, n_clickstr = neutralize_clickstr(data.decode("utf-8"))
                    if n_clickstr:
                        data = text.encode("utf-8")
                        print("  [%d clickstr disabled]" % n_clickstr, end="")
                if converted:
                    converted_scripts.append((rel, enc))
                    print("  [%s -> utf-8]" % enc, end="")
                else:
                    print("  [%s]" % enc, end="")
            else:
                with open(path, "rb") as fp:
                    data = fp.read()

            if len(data) > chunk_limit:
                parts = []
                for idx, start in enumerate(range(0, len(data), chunk_limit)):
                    part_rel = chunked_name(rel, idx)
                    dst = os.path.join(out, part_rel)
                    os.makedirs(os.path.dirname(dst), exist_ok=True)
                    with open(dst, "wb") as fp:
                        fp.write(data[start:start + chunk_limit])
                    parts.append(args.url_base + part_rel)
                files.append({"path": rel, "urls": parts, "size": len(data)})
                print("  -> %d parts" % len(parts))
            else:
                dst = os.path.join(out, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                with open(dst, "wb") as fp:
                    fp.write(data)
                files.append({"path": rel, "url": args.url_base + rel, "size": len(data)})
                print("  -> %d bytes" % len(data))

    engine_args.extend(a for a in extra_args if a not in engine_args)
    index = {
        "title": args.title,
        "gamedir": args.gamedir,
        "savedir": args.savedir,
        "args": engine_args,
        "files": files,
    }
    with open(args.index, "w", encoding="utf-8") as fp:
        json.dump(index, fp, ensure_ascii=False, indent=2)
        fp.write("\n")

    total = sum(f["size"] for f in files)
    print("\nwrote %s (%d files, %.1f MB)" % (args.index, len(files), total / 1048576.0))
    if converted_scripts:
        print("converted scripts:", ", ".join("%s (%s)" % x for x in converted_scripts))
    print("engine args:", engine_args)
    biggest = max((os.path.getsize(os.path.join(dp, n)) for dp, _, ns in os.walk(out) for n in ns), default=0)
    print("largest output file: %.1f MB" % (biggest / 1048576.0))
    if biggest >= 100 * 1024 * 1024:
        print("ERROR: an output file is >= 100 MB (GitHub limit)", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
