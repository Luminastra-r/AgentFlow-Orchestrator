import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Ports blocked by the WHATWG fetch / undici bad-port list. On this Windows
 * host the dynamic port range starts at 1024, so listen(0) can land on one of
 * these and make a local fetch fail before the request reaches the server. */
export const FETCH_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

export function isFetchBlockedPort(port: number): boolean {
  return FETCH_BLOCKED_PORTS.has(port);
}

/** Listens on a loopback port that a fetch client can actually use.
 * With port=0, a blocked ephemeral port is closed and another is requested. */
export async function listenOnSafePort(server: Server, host = '127.0.0.1', preferredPort = 0): Promise<AddressInfo> {
  if (preferredPort !== 0) {
    if (isFetchBlockedPort(preferredPort)) throw new Error(`SAFE_PORT_BLOCKED:${preferredPort}`);
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(preferredPort, host, () => { server.off('error', onError); resolve(); });
    });
    const address = server.address();
    if (typeof address === 'object' && address !== null) return address;
    throw new Error('SAFE_PORT_UNAVAILABLE');
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(0, host, () => { server.off('error', onError); resolve(); });
    });
    const address = server.address();
    if (typeof address === 'object' && address !== null && address.port > 0 && !isFetchBlockedPort(address.port)) return address;
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  throw new Error('SAFE_PORT_UNAVAILABLE');
}
