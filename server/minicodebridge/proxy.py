"""Apply forwarded headers only at an explicitly trusted network boundary."""

import ipaddress

from werkzeug.middleware.proxy_fix import ProxyFix


class TrustedProxyFix:
    def __init__(self, app, trusted_proxies):
        if isinstance(trusted_proxies, str):
            trusted_proxies = trusted_proxies.replace(",", " ").split()
        self.networks = tuple(ipaddress.ip_network(value, strict=False) for value in trusted_proxies)
        if not self.networks:
            raise ValueError("Proxy mode requires at least one trusted proxy address or network.")
        self.app = app
        self.forwarded = ProxyFix(app, x_for=1, x_proto=1, x_host=1)

    def __call__(self, environ, start_response):
        try:
            peer = ipaddress.ip_address(environ.get("REMOTE_ADDR", ""))
            trusted = any(peer in network for network in self.networks)
        except ValueError:
            trusted = False
        if trusted:
            return self.forwarded(environ, start_response)
        # Downstream middleware must not accidentally revive untrusted values.
        for key in list(environ):
            if key == "HTTP_FORWARDED" or key.startswith("HTTP_X_FORWARDED_"):
                del environ[key]
        return self.app(environ, start_response)
