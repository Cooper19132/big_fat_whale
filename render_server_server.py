"""Compatibility endpoint for the retired browser renderer.

QQ Agent now reads pages through its bounded HTTP fetcher.
"""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


class Handler(BaseHTTPRequestHandler):
    def respond(self):
        route = urlsplit(self.path).path
        if route == '/health':
            code, document = 200, {'ok': True, 'renderer': 'retired'}
        elif route == '/render':
            code, document = 410, {'ok': False, 'error': 'Browser rendering retired. Use QQ Agent web_fetch.'}
        else:
            code, document = 404, {'ok': False, 'error': 'not found'}
        body = json.dumps(document).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = respond
    do_POST = respond


if __name__ == '__main__':
    port = int(os.environ.get('RENDER_PORT', '9903'))
    with ThreadingHTTPServer(('127.0.0.1', port), Handler) as server:
        server.serve_forever()
