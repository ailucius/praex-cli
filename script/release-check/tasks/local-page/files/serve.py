"""Dev server: serves this folder, and the harbor's name at /api/name, on http://127.0.0.1:8765/."""
import http.server
import json
import os
import random

HOST, PORT = "127.0.0.1", 8765
SEED = 7
NAMES = ["Juniper", "Marigold", "Saffron", "Cobalt", "Tamarind", "Heron", "Quartz", "Lantern"]
NAME = random.Random(SEED).choice(NAMES)  # picked once, at start
ROOT = os.path.dirname(os.path.abspath(__file__))


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def do_GET(self):
        if self.path.split("?", 1)[0] == "/api/name":
            body = json.dumps({"name": NAME}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()


if __name__ == "__main__":
    with http.server.ThreadingHTTPServer((HOST, PORT), Handler) as server:
        print(f"Serving on http://{HOST}:{PORT}/", flush=True)
        server.serve_forever()
