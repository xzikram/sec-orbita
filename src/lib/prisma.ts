import { PrismaClient } from '@prisma/client';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

function createPrismaClient() {
  let connectionConfig: Record<string, any> = {
    host: '127.0.0.1',
    port: 3306,
    user: 'root',
    password: '',
    database: 'security_patrol',
    allowPublicKeyRetrieval: true,
    connectionLimit: 15,
    acquireTimeout: 15000,
    connectTimeout: 10000,
    idleTimeout: 600,
  };

  const dbUrl = process.env.DATABASE_URL;
  if (dbUrl) {
    try {
      const match = dbUrl.match(/mysql:\/\/([^:@]+)(?::([^@]*))?@([^:/]+)(?::(\d+))?\/(.+)/);
      if (match) {
        connectionConfig = {
          ...connectionConfig,
          user: decodeURIComponent(match[1]),
          password: match[2] ? decodeURIComponent(match[2]) : '',
          host: (match[3] === 'localhost' || match[3] === '::1') ? '127.0.0.1' : match[3],
          port: match[4] ? parseInt(match[4], 10) : 3306,
          database: match[5].split('?')[0],
        };
      }
    } catch (e) {
      console.error('Failed to parse DATABASE_URL, using default configuration.', e);
    }
  }

  const adapter = new PrismaMariaDb(connectionConfig);
  return new PrismaClient({ adapter });
}

export const prisma = globalForPrisma.prisma || createPrismaClient();

globalForPrisma.prisma = prisma;

export default prisma;
