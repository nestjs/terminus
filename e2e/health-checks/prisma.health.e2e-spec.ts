import { type INestApplication } from '@nestjs/common';
import request from 'supertest';
import {
  bootstrapTestingModule,
  type DynamicHealthEndpointFn,
} from '../helper/index.js';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaClient as MySQLPrismaClient } from '../prisma/generated/mysql/client.js';

vi.setConfig({ testTimeout: 300_000 });

const createMySQLPrismaClient = () =>
  new MySQLPrismaClient({
    adapter: new PrismaMariaDb('mysql://root:root@0.0.0.0/test'),
  });

describe('PrismaHealthIndicator', () => {
  let app: INestApplication;
  let setHealthEndpoint: DynamicHealthEndpointFn;

  describe('mysql', () => {
    beforeEach(
      () =>
        (setHealthEndpoint = bootstrapTestingModule()
          .withPrisma()
          .andMySql().setHealthEndpoint),
    );

    describe('#pingCheck', () => {
      it('should check if the prisma is available', async () => {
        app = await setHealthEndpoint(({ healthCheck, prisma }) =>
          healthCheck.check([
            async () => prisma.pingCheck('prisma', createMySQLPrismaClient()),
          ]),
        ).start();

        return request(app.getHttpServer())
          .get('/health')
          .expect(({ body }) =>
            expect(body).toEqual({
              status: 'ok',
              info: {
                prisma: { status: 'up', responseTime: expect.any(Number) },
              },
              error: {},
              details: {
                prisma: { status: 'up', responseTime: expect.any(Number) },
              },
            }),
          );
      });

      it('should throw an error if runs into timeout error', async () => {
        app = await setHealthEndpoint(({ healthCheck, prisma }) =>
          healthCheck.check([
            async () =>
              prisma.pingCheck('prisma', createMySQLPrismaClient(), {
                timeout: 1,
              }),
          ]),
        ).start();

        return request(app.getHttpServer())
          .get('/health')
          .expect(503)
          .expect(({ body }) =>
            expect(body).toEqual({
              status: 'error',
              error: {
                prisma: {
                  status: 'down',
                  message: 'timeout of 1ms exceeded',
                  responseTime: expect.any(Number),
                },
              },
              info: {},
              details: {
                prisma: {
                  status: 'down',
                  message: 'timeout of 1ms exceeded',
                  responseTime: expect.any(Number),
                },
              },
            }),
          );
      });
    });
  });

  afterEach(async () => await app.close());
});
