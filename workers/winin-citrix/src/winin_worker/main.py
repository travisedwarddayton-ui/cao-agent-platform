"""CLI entry point for the Winin worker.

Usage:
    winin-worker ingest
    winin-worker execute
    winin-worker run              # supervisor (default in systemd)

Config is read from environment variables (see .env.example for the full set).
"""
from __future__ import annotations

import argparse
import logging
import sys
from pathlib import Path

from .config       import Config, ConfigError
from .orchestrator import run_ingest_once, run_execute_once, run_supervisor


def _setup_logging(verbose: bool) -> None:
    level = logging.DEBUG if verbose else logging.INFO
    logging.basicConfig(
        level=level,
        format="%(asctime)s %(levelname)-5s %(name)s: %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="winin-worker",
                                     description="Winin deposit reconciliation worker")
    parser.add_argument("mode", choices=["ingest", "execute", "run"],
                        help="ingest=one pass of email→proposal, "
                             "execute=one pass of approved→IWCS, "
                             "run=alternate both forever (supervisor)")
    parser.add_argument("--screenshots-dir", type=Path, default=None,
                        help="write verification + execution screenshots here")
    parser.add_argument("--max-cycles", type=int, default=None,
                        help="(supervisor only) stop after this many cycles; default: forever")
    parser.add_argument("-v", "--verbose", action="store_true", help="DEBUG-level logs")
    args = parser.parse_args(argv)

    _setup_logging(args.verbose)

    try:
        cfg = Config.from_env()
    except ConfigError as err:
        print(f"config error: {err}", file=sys.stderr)
        return 2

    try:
        if args.mode == "ingest":
            stats = run_ingest_once(cfg, screenshots_dir=args.screenshots_dir)
            print(f"ingest: seen={stats.emails_seen} sent={stats.proposals_sent} "
                  f"parse_errors={stats.parse_errors} citrix_errors={stats.citrix_errors} "
                  f"api_errors={stats.api_errors}")
            return 0 if stats.parse_errors + stats.citrix_errors + stats.api_errors == 0 else 1

        if args.mode == "execute":
            stats = run_execute_once(cfg, screenshots_dir=args.screenshots_dir)
            print(f"execute: seen={stats.approved_seen} success={stats.executed_success} "
                  f"failed={stats.executed_failed} citrix_errors={stats.citrix_errors} "
                  f"api_errors={stats.api_errors}")
            return 0 if stats.citrix_errors + stats.api_errors == 0 else 1

        if args.mode == "run":
            run_supervisor(cfg, screenshots_dir=args.screenshots_dir,
                           max_cycles=args.max_cycles)
            return 0
    except KeyboardInterrupt:
        return 130

    raise AssertionError(f"unreachable mode: {args.mode}")


if __name__ == "__main__":
    sys.exit(main())
