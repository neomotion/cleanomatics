"""Starts the API: python -m app (add --reload while developing)."""

import logging
import sys

import uvicorn
from dotenv import load_dotenv

from app import config
from app.main import create_app


def application():
    load_dotenv()
    logging.basicConfig(format="%(message)s")
    logging.getLogger("app").setLevel(logging.INFO)  # only this app's own log lines
    return create_app()


if __name__ == "__main__":
    load_dotenv()
    print(f"API on http://localhost:{config.port()} (docs: /api/docs, assistant: {config.llm_provider()})", flush=True)
    uvicorn.run(
        "app.__main__:application",
        factory=True,
        host="localhost",
        port=config.port(),
        reload="--reload" in sys.argv,
        reload_dirs=["app"] if "--reload" in sys.argv else None,
        log_level="warning",
    )
