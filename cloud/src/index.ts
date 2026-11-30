import { once } from 'node:events';
import { readConfig } from './config.ts';
import { createCloudServer } from './server.ts';

const config = readConfig();
const { server, tlsServer } = await createCloudServer(config);
try {
  await once(server.listen(config.port), 'listening');
  if (tlsServer) await once(tlsServer.listen(config.tlsPort!), 'listening');
  const home = server.address();
  const privateAddress = tlsServer?.address();
  if (home && typeof home !== 'string') console.log('Cloud escucha en el puerto ' + home.port + '.');
  if (privateAddress && typeof privateAddress !== 'string') {
    console.log('El canal privado de Cloud escucha en el puerto ' + privateAddress.port + '.');
  }
} catch (error) {
  if (server.listening) {
    server.close();
    server.closeAllConnections();
  }
  if (tlsServer?.listening) tlsServer.close();
  console.error('Cloud no ha podido abrir sus puertos.', error instanceof Error && 'code' in error ? error.code : '');
  process.exitCode = 1;
}
