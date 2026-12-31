import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

/**
 * A local stand-in for the npm registry, for tests that run a package manager in a Worker's
 * sandbox without network (#399). It serves packages with no dependencies of their own, each at
 * version 1.0.0, published long ago (so a minimum release age never holds one back), and counts
 * the tarball downloads: a second install that reuses the first one's store asks for none.
 */
export interface MockNpmRegistry {
  /** `http://127.0.0.1:<port>/`, for `registry=` in an `.npmrc`. */
  url: string;
  /** Tarball downloads so far, by package name. */
  tarballs: Map<string, number>;
  /** Metadata requests so far, by package name. */
  metadata: Map<string, number>;
  close(): Promise<void>;
}

/** One ustar entry (a regular file, mode 0644). */
function tarEntry(name: string, body: Buffer): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  h.write(`${'14000000000'}\0`, 136);
  h.write('        ', 148);
  h.write('0', 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([h, body, pad]);
}

/** The `.tgz` of a package `name@1.0.0` with a `package.json` and an `index.js`. */
function tarball(name: string): Buffer {
  const manifest = Buffer.from(JSON.stringify({ name, version: '1.0.0', main: 'index.js' }));
  const index = Buffer.from(`module.exports = ${JSON.stringify(name)};\n`);
  return gzipSync(
    Buffer.concat([
      tarEntry('package/package.json', manifest),
      tarEntry('package/index.js', index),
      Buffer.alloc(1024),
    ]),
  );
}

/** Serves `names`, each at version 1.0.0, on 127.0.0.1. */
export async function startMockNpmRegistry(names: readonly string[]): Promise<MockNpmRegistry> {
  const tgz = new Map(names.map((n) => [n, tarball(n)]));
  const tarballs = new Map<string, number>();
  const metadata = new Map<string, number>();
  let base = '';
  const server: Server = createServer((req, res) => {
    let path: string;
    try {
      path = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":"bad url"}');
      return;
    }
    // `/<name>/-/<file>.tgz`, a scoped `<name>` (`@scope/name`) included.
    const file = /^\/((?:@[^/]+\/)?[^/]+)\/-\/([^/]+)-1\.0\.0\.tgz$/.exec(path);
    if (file?.[1] && tgz.has(file[1])) {
      const name = file[1];
      tarballs.set(name, (tarballs.get(name) ?? 0) + 1);
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(tgz.get(name));
      return;
    }
    const name = path.slice(1);
    const body = tgz.get(name);
    if (req.method === 'GET' && body) {
      metadata.set(name, (metadata.get(name) ?? 0) + 1);
      const published = '2020-01-01T00:00:00.000Z';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          name,
          'dist-tags': { latest: '1.0.0' },
          time: { created: published, modified: published, '1.0.0': published },
          versions: {
            '1.0.0': {
              name,
              version: '1.0.0',
              main: 'index.js',
              dist: {
                tarball: `${base}${name}/-/${name.split('/').pop()}-1.0.0.tgz`,
                shasum: createHash('sha1').update(body).digest('hex'),
                integrity: `sha512-${createHash('sha512').update(body).digest('base64')}`,
              },
            },
          },
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  return {
    url: base,
    tarballs,
    metadata,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
