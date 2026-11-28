#!/usr/bin/env python3
"""Save an API balance read from a billing page, for the session-usage mod to show.

    save_api_balance.py --provider claude|openai --amount '$180.08' [--currency USD] [--expires YYYY-MM-DD] [--file PATH]

Writes ~/.local/state/momo-mods/api-balances.json: one entry per provider with the balance, the
currency, the time of this reading in milliseconds and, when --expires is given, the date the
credit expires. The other provider's entry is kept.
Exit 2 when the amount is not a plain money figure, or --expires is not a real YYYY-MM-DD date:
nothing is written.
"""
import argparse
import datetime
import json
import math
import os
import re
import sys
import tempfile
import time

try:
    import fcntl
except ImportError:  # Windows: no lock; one scheduled task writes there
    fcntl = None

DEFAULT = os.path.join(os.path.expanduser("~"), ".local", "state", "momo-mods", "api-balances.json")
AMOUNT = re.compile(r"^(-)?(?:US)?\$?\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?$")


def parse_amount(text):
    m = AMOUNT.match(text.strip().replace("−", "-"))
    if not m:
        return None
    value = float(m.group(2).replace(",", "") + (m.group(3) or ""))
    if not math.isfinite(value) or value >= 1e12:  # no balance is this large: the text is not one
        return None
    return -value if m.group(1) else value


def parse_expires(text):
    # A real calendar date in YYYY-MM-DD (the exact format the mod reads); 2026-13-01 and 2026-02-30 are refused.
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        return None
    try:
        datetime.date.fromisoformat(text)
    except ValueError:
        return None
    return text


def save(path, folder, provider, entry):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            data = {}
    except (OSError, ValueError):
        data = {}
    data[provider] = entry
    fd, tmp = tempfile.mkstemp(dir=folder, prefix=".api-balances-")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, allow_nan=False)
    os.replace(tmp, path)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--provider", required=True, choices=["claude", "openai"])
    ap.add_argument("--amount", required=True)
    ap.add_argument("--currency", default="USD")
    ap.add_argument("--expires", default=None, help="date the credit expires, YYYY-MM-DD")
    ap.add_argument("--file", default=DEFAULT)
    args = ap.parse_args(argv)
    balance = parse_amount(args.amount)
    if balance is None or not re.fullmatch(r"[A-Z]{3}", args.currency):
        print(f"refused: not a money figure: {args.amount!r} {args.currency!r}", file=sys.stderr)
        return 2
    expires = None
    if args.expires is not None:
        expires = parse_expires(args.expires)
        if expires is None:
            print(f"refused: not a date (YYYY-MM-DD): {args.expires!r}", file=sys.stderr)
            return 2
    entry = {"balance": balance, "currency": args.currency, "at": int(time.time() * 1000)}
    if expires is not None:
        entry["expires"] = expires
    folder = os.path.dirname(os.path.abspath(args.file))
    os.makedirs(folder, exist_ok=True)
    # One writer at a time for the whole read, change and replace, so two readings saved together both stay.
    with open(args.file + ".lock", "w") as lock:
        if fcntl:
            fcntl.flock(lock, fcntl.LOCK_EX)
        save(args.file, folder, args.provider, entry)
    print(f"saved {args.provider} {balance:.2f} {args.currency}{f' exp {expires}' if expires else ''} -> {args.file}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
