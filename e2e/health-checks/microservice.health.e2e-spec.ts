import { type INestApplication, type INestMicroservice } from '@nestjs/common';
import {
  type KafkaOptions,
  type MicroserviceOptions,
  type RmqOptions,
  ServerKafka,
  type TcpClientOptions,
  Transport,
} from '@nestjs/microservices';
import { Kafka, logLevel } from 'kafkajs';
import request from 'supertest';
import { type Mock } from 'vitest';
import {
  bootstrapMicroservice,
  bootstrapTestingModule,
  type DynamicHealthEndpointFn,
} from '../helper/index.js';

describe('MicroserviceHealthIndicator', () => {
  let app: INestApplication;
  let microservice: INestMicroservice;
  let setHealthEndpoint: DynamicHealthEndpointFn;

  beforeEach(
    () => (setHealthEndpoint = bootstrapTestingModule().setHealthEndpoint),
  );

  beforeEach(async () => {
    microservice = await bootstrapMicroservice();
  });

  describe('TCP', () => {
    it('should connect', async () => {
      app = await setHealthEndpoint(({ healthCheck, microservice }) =>
        healthCheck.check([
          async () =>
            microservice.pingCheck('tcp', {
              transport: Transport.TCP,
              options: {
                host: '0.0.0.0',
                port: 8889,
              },
            }),
        ]),
      ).start();

      const details = {
        tcp: { status: 'up', responseTime: expect.any(Number) },
      };
      return request(app.getHttpServer())
        .get('/health')
        .expect(200)
        .expect(({ body }) =>
          expect(body).toEqual({
            status: 'ok',
            info: details,
            error: {},
            details,
          }),
        );
    });

    it('should throw an error if is not reachable', async () => {
      app = await setHealthEndpoint(({ healthCheck, microservice }) =>
        healthCheck.check([
          async () =>
            microservice.pingCheck<TcpClientOptions>('tcp', {
              transport: Transport.TCP,
              options: {
                host: '0.0.0.0',
                port: 8889,
              },
            }),
        ]),
      ).start();

      await microservice.close();

      const details = {
        tcp: {
          status: 'down',
          message: 'connect ECONNREFUSED 0.0.0.0:8889',
          code: 'ECONNREFUSED',
          responseTime: expect.any(Number),
        },
      };
      return request(app.getHttpServer())
        .get('/health')
        .expect(503)
        .expect(({ body }) =>
          expect(body).toEqual({
            status: 'error',
            info: {},
            error: details,
            details,
          }),
        );
    });
  });

  describe('RMQ', () => {
    it('should connect', async () => {
      app = await setHealthEndpoint(({ healthCheck, microservice }) =>
        healthCheck.check([
          async () =>
            microservice.pingCheck<RmqOptions>('rmq', {
              transport: Transport.RMQ,
              options: {
                urls: ['amqp://localhost:5672'],
              },
            }),
        ]),
      ).start();

      const details = {
        rmq: { status: 'up', responseTime: expect.any(Number) },
      };
      return request(app.getHttpServer())
        .get('/health')
        .expect(200)
        .expect(({ body }) =>
          expect(body).toEqual({
            status: 'ok',
            info: details,
            error: {},
            details,
          }),
        );
    });

    it('should throw an error if is not reachable', async () => {
      app = await setHealthEndpoint(({ healthCheck, microservice }) =>
        healthCheck.check([
          async () =>
            microservice.pingCheck<RmqOptions>('rmq', {
              transport: Transport.RMQ,
              options: {
                urls: ['amqp://0.0.0.0:8889'],
              },
            }),
        ]),
      ).start();

      await microservice.close();

      const details = {
        rmq: {
          status: 'down',
          message: 'rmq is not available',
          responseTime: expect.any(Number),
        },
      };
      return request(app.getHttpServer())
        .get('/health')
        .expect(503)
        .expect(({ body }) =>
          expect(body).toEqual({
            status: 'error',
            info: {},
            error: details,
            details,
          }),
        );
    });
  });

  describe('Kafka', () => {
    it('should connect', async () => {
      app = await setHealthEndpoint(({ healthCheck, microservice }) =>
        healthCheck.check([
          async () =>
            microservice.pingCheck<KafkaOptions>('kafka', {
              transport: Transport.KAFKA,
              options: {
                client: {
                  brokers: ['localhost:9092'],
                },
              },
            }),
        ]),
      ).start();

      const details = {
        kafka: { status: 'up', responseTime: expect.any(Number) },
      };
      return request(app.getHttpServer())
        .get('/health')
        .expect(200)
        .expect(({ body }) =>
          expect(body).toEqual({
            status: 'ok',
            info: details,
            error: {},
            details,
          }),
        );
    });
  });

  describe('Kafka consumer', () => {
    const client = { brokers: ['localhost:9092'], logLevel: logLevel.NOTHING };
    const kafka = new Kafka(client);
    let topic: string;

    /** Resolves once the check has the status, or fails after 20s */
    const waitForStatus = (key: string, status: string) =>
      vi.waitFor(
        async () => {
          const { body } = await request(app.getHttpServer()).get('/health');
          expect(body.details[key].status).toBe(status);
          return body.details;
        },
        { timeout: 20_000, interval: 50 },
      );

    const waitForCalls = (handler: Mock, times: number) =>
      vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(times), {
        timeout: 20_000,
      });

    /**
     * Runs a consumer that crashes on the first message its handler rejects.
     * On a new broker it can also crash before that, while the broker still
     * creates the group coordinator.
     */
    async function startConsumer(
      handler: () => Promise<void>,
      restartOnFailure: () => boolean,
    ) {
      const server = new ServerKafka({
        client,
        consumer: {
          groupId: topic,
          maxWaitTimeInMs: 100,
          retry: {
            retries: 0,
            initialRetryTime: 1000,
            restartOnFailure: async () => restartOnFailure(),
          },
        },
        subscribe: { fromBeginning: true },
      });
      server.addHandler(topic, handler, true);
      app.connectMicroservice<MicroserviceOptions>({ strategy: server });
      await app.startAllMicroservices();
    }

    async function sendMessage() {
      const producer = kafka.producer();
      await producer.connect();
      await producer.send({ topic, messages: [{ value: 'hello' }] });
      await producer.disconnect();
    }

    beforeEach(async () => {
      topic = `terminus-${Date.now()}`;
      const admin = kafka.admin();
      await admin.connect();
      await admin.createTopics({ topics: [{ topic }], waitForLeaders: true });
      await admin.disconnect();

      app = await setHealthEndpoint(({ healthCheck, microservice }) =>
        healthCheck.check([
          async () =>
            microservice.pingCheck<KafkaOptions>('ping', {
              transport: Transport.KAFKA,
              options: { client },
            }),
          async () => microservice.kafkaConsumerCheck('consumer'),
        ]),
      ).start();
    });

    it('should be down when the consumer has crashed, while the ping is up', async () => {
      const handler = vi
        .fn<() => Promise<void>>()
        .mockRejectedValue(new Error('handler failed'));
      await startConsumer(handler, () => handler.mock.calls.length === 0);
      await waitForStatus('consumer', 'up');

      await sendMessage();
      await waitForCalls(handler, 1);

      expect(await waitForStatus('consumer', 'down')).toEqual({
        ping: { status: 'up', responseTime: expect.any(Number) },
        consumer: {
          status: 'down',
          message: expect.stringMatching(
            /^Kafka consumer is (stopped|disconnected|crashed)$/,
          ),
          responseTime: expect.any(Number),
        },
      });
    });

    it('should be up again after kafkajs has restarted the consumer', async () => {
      const handler = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error('handler failed'))
        .mockResolvedValue(undefined);
      await startConsumer(handler, () => true);
      await waitForStatus('consumer', 'up');

      await sendMessage();
      await waitForCalls(handler, 1);

      await waitForStatus('consumer', 'down');
      await waitForStatus('consumer', 'up');
      // The restarted consumer gets the message again
      await waitForCalls(handler, 2);
    });
  });

  afterEach(async () => await app.close());
  afterEach(async () => await microservice.close());
});
