"""Loopback development entry point. Production uses a TLS reverse proxy."""

import os

from . import create_app


def main():
    app = create_app()
    app.run(host="127.0.0.1", port=int(os.environ.get("MCB_PORT", "5000")), debug=False, threaded=True)


if __name__ == "__main__":
    main()
