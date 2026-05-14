"""CLI entry point for the Winin worker.

Usage:
    winin-worker serve [--host 0.0.0.0] [--port 8080] [--workers 1]

The legacy ``ingest``/``execute``/``run`` modes (polling supervisor that
talked to the CAO ledger via HTTP) were removed 2026-05-14 — the TS
LangGraph at src/winin/deposit-graph.ts is now the orchestrator. This
worker only exposes its CitrixClient over HTTP.

Config is read from environment variables (see .env.example for the full
set). The ``WININ_SIDECAR_TOKEN`` env var must be set on both this server
and the TS service; requests without a matching ``Authorization: Bearer
<token>`` header are rejected.
"""
from __future__ import annotations

import argparse
import logging
import sys


def _setup_logging(verbose: bool) -> None:
    level = logging.DEBUG if verbose else logging.INFO
    logging.basicConfig(
        level=level,
        format="%(asctime)s %(levelname)-5s %(name)s: %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="winin-worker",
        description="Winin Citrix sidecar — HTTP API for the TS deposit graph.",
    )
    sub = parser.add_subparsers(dest="mode", required=True)

    serve = sub.add_parser("serve", help="Run the FastAPI sidecar (uvicorn).")
    serve.add_argument("--host",    default="127.0.0.1",
                       help="bind host (default: 127.0.0.1 — VPC private only)")
    serve.add_argument("--port",    type=int, default=8080)
    serve.add_argument("--workers", type=int, default=1,
                       help="uvicorn workers; MUST be 1 (Playwright session is "
                            "single-process; multiple workers would each open "
                            "their own Citrix session, multiplying licenses)")
    serve.add_argument("-v", "--verbose", action="store_true")

    args = parser.parse_args(argv)
    _setup_logging(getattr(args, "verbose", False))

    if args.mode == "serve":
        if args.workers != 1:
            print("error: --workers must be 1 (Playwright sync API + single Citrix "
                  "session); a future async port could lift this.", file=sys.stderr)
            return 2
        # Import here so the parse-args path stays fast and so that uvicorn /
        # FastAPI failures surface within main() rather than at module load.
        import uvicorn
        uvicorn.run(
            "winin_worker.http_server:app",
            host=args.host,
            port=args.port,
            workers=1,
            log_level="info" if not args.verbose else "debug",
        )
        return 0

    raise AssertionError(f"unreachable mode: {args.mode}")


if __name__ == "__main__":
    sys.exit(main())
