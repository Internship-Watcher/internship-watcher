import unittest
from unittest.mock import patch

import net_safety


def resolves_to(mapping):
    def getaddrinfo(host, port):
        if host not in mapping:
            raise OSError("no such host")
        return [(2, 1, 6, "", (ip, 0)) for ip in mapping[host]]
    return getaddrinfo


class PublicUrlTests(unittest.TestCase):
    DNS = {"jobs.example": ["93.184.216.34"], "internal.example": ["10.0.0.5"],
           "mixed.example": ["93.184.216.34", "127.0.0.1"], "meta.example": ["169.254.169.254"],
           "cgnat.example": ["100.64.0.1"], "v6.example": ["::1"]}

    def check(self, url):
        with patch.object(net_safety.socket, "getaddrinfo", resolves_to(self.DNS)):
            return net_safety.is_public_url(url)

    def test_allows_only_public_http_urls(self):
        self.assertTrue(self.check("https://jobs.example/p/1"))
        for url in ("ftp://jobs.example/", "file:///etc/passwd", "javascript:alert(1)", "https:///x",
                    "http://127.0.0.1/", "http://localhost/", "http://internal.example/",
                    "http://mixed.example/", "http://meta.example/latest", "http://cgnat.example/",
                    "http://v6.example/", "http://unknown.example/"):
            with self.subTest(url=url):
                self.assertFalse(self.check(url), url)


if __name__ == "__main__":
    unittest.main()
