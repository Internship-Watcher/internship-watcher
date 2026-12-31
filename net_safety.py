"""Guard for fetching URLs that come from public feeds."""
import ipaddress
import socket
from urllib.parse import urlsplit


def is_public_url(url):
    """http(s) only, and every address the host resolves to must be globally
    routable (no loopback, private, link-local, or carrier-grade NAT ranges).
    DNS can change between this check and the request, so this narrows the
    exposure rather than eliminating it."""
    parts = urlsplit(url or "")
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        return False
    try:
        addresses = {str(info[4][0]).split("%")[0] for info in socket.getaddrinfo(parts.hostname, None)}
    except (OSError, UnicodeError):
        return False
    return bool(addresses) and all(ipaddress.ip_address(a).is_global for a in addresses)
