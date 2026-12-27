// OS-assigned ports on Windows can include e.g. 2049, which Node fetch
// rejects even for a server listening on loopback. Bind directly and keep the
// socket for the entire test.
import { randomInt } from 'node:crypto';
import { once } from 'node:events';

export default async function listenForFetch(server) {
  for (let attempt = 1; ; attempt++) {
    try {
      server.listen(randomInt(20000, 65536), '127.0.0.1');
      await once(server, 'listening');
      return server.address().port;
    } catch (error) {
      if (attempt >= 12 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    }
  }
}
