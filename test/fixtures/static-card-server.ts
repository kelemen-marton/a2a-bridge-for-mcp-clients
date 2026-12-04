/**
 * A static file host on loopback: serves agent cards (JSON) and other bodies
 * at fixed paths, 404 for everything else, and records every request.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface StaticBody {
  status?: number;
  contentType?: string;
  body: string;
}

export interface StaticCardServer {
  /** The server's origin, e.g. `http://127.0.0.1:1234`. */
  origin: string;
  /** Requests in order: method, path and authorization header. */
  requests: Array<{ method: string; path: string; authorization: string | undefined }>;
  /** Serves `value` at `path`: an object as JSON, or a body as given. */
  set(path: string, value: object | StaticBody): void;
  close(): Promise<void>;
}

export async function startStaticCardServer(): Promise<StaticCardServer> {
  const routes = new Map<string, StaticBody>();
  const requests: StaticCardServer['requests'] = [];
  const http: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    requests.push({ method: req.method ?? '', path, authorization: req.headers.authorization });
    const route = req.method === 'GET' ? routes.get(path) : undefined;
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(route.status ?? 200, { 'content-type': route.contentType ?? 'application/json' }).end(route.body);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    requests,
    set: (path, value) => {
      routes.set(path, 'body' in value && typeof value.body === 'string' ? (value as StaticBody) : { body: JSON.stringify(value) });
    },
    close: async () => {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
