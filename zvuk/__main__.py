"""Start Zvuk: python -m zvuk"""
import logging

import uvicorn

from . import config
from .app import create_app


def main() -> None:
    settings = config.from_env()
    logging.basicConfig(level=getattr(logging, settings.log_level.upper(), logging.INFO),
                        format="%(asctime)s %(levelname)-7s %(name)s: %(message)s")
    app = create_app(settings)
    uvicorn.run(
        app,
        host=settings.host,
        port=settings.port,
        proxy_headers=True,
        forwarded_allow_ips=settings.trusted_proxies,
        # Access logs would contain Subsonic login parameters (passwords/tokens are sent in the URL).
        access_log=False,
        log_level=settings.log_level,
        timeout_graceful_shutdown=5,
    )


if __name__ == "__main__":
    main()
