import { expectTypeOf } from 'vitest';
import net from 'node:net';
import { type INestApplication } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import {
  type MicroserviceOptions,
  ServerKafka,
  Transport,
} from '@nestjs/microservices';
import { Test } from '@nestjs/testing';
import { Subject } from 'rxjs';
import { MicroserviceHealthIndicator } from './microservice.health.js';
import { loadPackage } from '../../utils/checkPackage.util.js';
import { HealthIndicatorService } from '../service/health-indicator.service.js';

vi.mock('../../utils/checkPackage.util.js', () => ({
  loadPackage: vi.fn(),
}));

const clientMock = {
  connect: vi.fn(),
  close: vi.fn(),
};

const nestJSMicroservicesMock = {
  Transport,
  ClientProxyFactory: { create: vi.fn((_: any): any => clientMock) },
};

describe('MicroserviceHealthIndicator', () => {
  it('types the code on a failed result', () => {
    type Entry = Awaited<
      ReturnType<MicroserviceHealthIndicator['pingCheck']>
    >[string];
    expectTypeOf<Extract<Entry, { message: string }>['code']>().toEqualTypeOf<
      string | number | undefined
    >();
  });

  let microservice: MicroserviceHealthIndicator;
  const options = { transport: Transport.TCP, options: {} } as const;

  beforeEach(async () => {
    vi.mocked(loadPackage).mockResolvedValue(nestJSMicroservicesMock);
    clientMock.connect.mockReset();
    clientMock.close.mockReset();
    nestJSMicroservicesMock.ClientProxyFactory.create.mockClear();

    const moduleRef = await Test.createTestingModule({
      providers: [MicroserviceHealthIndicator, HealthIndicatorService],
    }).compile();
    microservice = await moduleRef.resolve(MicroserviceHealthIndicator);
  });

  it('closes the client after a successful connect', async () => {
    clientMock.connect.mockResolvedValue(undefined);

    const result = await microservice.pingCheck('tcp', options);

    expect(result).toEqual({
      tcp: { status: 'up', responseTime: expect.any(Number) },
    });
    expect(clientMock.close).toHaveBeenCalledTimes(1);
  });

  it('closes the client when connect fails', async () => {
    clientMock.connect.mockRejectedValue(new Error('ECONNREFUSED'));

    const result = await microservice.pingCheck('tcp', options);

    expect(result).toEqual({
      tcp: {
        status: 'down',
        message: 'ECONNREFUSED',
        responseTime: expect.any(Number),
      },
    });
    expect(clientMock.close).toHaveBeenCalledTimes(1);
  });

  it('reports the reason when no address of the host is reachable', async () => {
    // Node.js rejects with an AggregateError without a message
    const error = new AggregateError([
      new Error('connect ECONNREFUSED 127.0.0.1:8889'),
      new Error('connect ECONNREFUSED ::1:8889'),
    ]);
    clientMock.connect.mockRejectedValue(
      Object.assign(error, { code: 'ECONNREFUSED' }),
    );

    const result = await microservice.pingCheck('tcp', options);

    expect(result).toEqual({
      tcp: {
        status: 'down',
        message:
          'connect ECONNREFUSED 127.0.0.1:8889; connect ECONNREFUSED ::1:8889',
        code: 'ECONNREFUSED',
        responseTime: expect.any(Number),
      },
    });
  });

  it('closes the client when connect does not settle before the timeout', async () => {
    // e.g. a TCP connect to a host that drops the SYN hangs for minutes
    clientMock.connect.mockReturnValue(new Promise(() => {}));

    const result = await microservice.pingCheck('tcp', {
      ...options,
      timeout: 20,
    });

    expect(result).toEqual({
      tcp: {
        status: 'down',
        message: 'timeout of 20ms exceeded',
        responseTime: expect.any(Number),
      },
    });
    expect(clientMock.close).toHaveBeenCalledTimes(1);
  });

  it('adds the error code to a failed result (a real TCP client on a closed port)', async () => {
    vi.mocked(loadPackage).mockResolvedValue(
      await import('@nestjs/microservices'),
    );
    // A port that was just free and is closed again
    const server = net.createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as net.AddressInfo;
    await new Promise((resolve) => server.close(resolve));

    const result = await microservice.pingCheck('tcp', {
      transport: Transport.TCP,
      options: { host: '127.0.0.1', port },
    });

    expect(result).toEqual({
      tcp: {
        status: 'down',
        message: `connect ECONNREFUSED 127.0.0.1:${port}`,
        code: 'ECONNREFUSED',
        responseTime: expect.any(Number),
      },
    });
  });

  it('falls back to "<key> is not available" when connect rejects with a non-Error', async () => {
    clientMock.connect.mockRejectedValue({
      err: 'connectFailed',
      url: 'amqp://x',
    });

    const result = await microservice.pingCheck('rmq', options);

    expect(result).toEqual({
      rmq: {
        status: 'down',
        message: 'rmq is not available',
        responseTime: expect.any(Number),
      },
    });
  });

  describe('probe defaults', () => {
    const createdOptions = () =>
      nestJSMicroservicesMock.ClientProxyFactory.create.mock.calls[0][0]
        .options;

    it('connects to Kafka in producerOnlyMode', async () => {
      await microservice.pingCheck('kafka', {
        transport: Transport.KAFKA,
        options: { client: { brokers: ['localhost:9092'] } },
      });

      expect(createdOptions()).toEqual({
        producerOnlyMode: true,
        client: { brokers: ['localhost:9092'] },
      });
    });

    it('does not assert a queue for RMQ when none is configured', async () => {
      await microservice.pingCheck('rmq', {
        transport: Transport.RMQ,
        options: { urls: ['amqp://localhost:5672'] },
      });

      expect(createdOptions()).toEqual({
        noAssert: true,
        urls: ['amqp://localhost:5672'],
      });
    });

    it('does not assert a queue for RMQ when queue is undefined', async () => {
      await microservice.pingCheck('rmq', {
        transport: Transport.RMQ,
        options: { urls: ['amqp://localhost:5672'], queue: undefined },
      });

      expect(createdOptions()).toEqual({
        noAssert: true,
        urls: ['amqp://localhost:5672'],
        queue: undefined,
      });
    });

    it('asserts the queue for RMQ when one is configured', async () => {
      await microservice.pingCheck('rmq', {
        transport: Transport.RMQ,
        options: { urls: ['amqp://localhost:5672'], queue: 'health' },
      });

      expect(createdOptions()).toEqual({
        noAssert: false,
        urls: ['amqp://localhost:5672'],
        queue: 'health',
      });
    });

    it('lets the caller override a default', async () => {
      await microservice.pingCheck('rmq', {
        transport: Transport.RMQ,
        options: { urls: ['amqp://localhost:5672'], noAssert: false },
      });

      expect(createdOptions()).toEqual({
        urls: ['amqp://localhost:5672'],
        noAssert: false,
      });
    });

    it('does not mutate the given options', async () => {
      const given = {
        transport: Transport.RMQ,
        options: { urls: ['amqp://localhost:5672'] },
      };
      await microservice.pingCheck('rmq', given);

      expect(given.options).toEqual({ urls: ['amqp://localhost:5672'] });
    });
  });
});

describe('MicroserviceHealthIndicator.kafkaConsumerCheck', () => {
  const events = {
    CONNECT: 'consumer.connect',
    DISCONNECT: 'consumer.disconnect',
    REBALANCING: 'consumer.rebalancing',
    STOP: 'consumer.stop',
    CRASH: 'consumer.crash',
  };

  /** A real `ServerKafka` on a Kafka client that needs no broker */
  function createServer() {
    const listeners = new Map<string, () => void>();
    const emit = (...names: (keyof typeof events)[]) =>
      names.forEach((name) => listeners.get(events[name])?.());

    const server = new ServerKafka({});
    vi.spyOn(server, 'createClient').mockResolvedValue({
      consumer: () => ({
        events,
        on: (event: string, listener: () => void) =>
          listeners.set(event, listener),
        connect: async () => emit('CONNECT'),
        run: async () => {},
        disconnect: async () => emit('STOP', 'DISCONNECT'),
      }),
      producer: () => ({
        events: {},
        on: () => {},
        connect: async () => {},
        disconnect: async () => {},
      }),
    });
    return { server, emit };
  }

  const up = { status: 'up', responseTime: expect.any(Number) };
  const down = (message: string) => ({
    status: 'down',
    message,
    responseTime: expect.any(Number),
  });

  let app: INestApplication;
  let microservice: MicroserviceHealthIndicator;

  beforeEach(async () => {
    vi.mocked(loadPackage).mockResolvedValue(
      await import('@nestjs/microservices'),
    );
    const moduleRef = await Test.createTestingModule({
      providers: [MicroserviceHealthIndicator, HealthIndicatorService],
    }).compile();
    app = moduleRef.createNestApplication();
    microservice = await app.resolve(MicroserviceHealthIndicator);
  });

  afterEach(() => app.close());

  it('is up while the consumer is connected', async () => {
    app.connectMicroservice<MicroserviceOptions>({
      strategy: createServer().server,
    });
    await app.startAllMicroservices();

    expect(await microservice.kafkaConsumerCheck('kafka')).toEqual({
      kafka: up,
    });
  });

  it('is down before the consumer has started', async () => {
    app.connectMicroservice<MicroserviceOptions>({
      strategy: createServer().server,
    });

    expect(await microservice.kafkaConsumerCheck('kafka')).toEqual({
      kafka: down('Kafka consumer is not started'),
    });
  });

  it('is down after a crash and up again once kafkajs has restarted the consumer', async () => {
    const { server, emit } = createServer();
    app.connectMicroservice<MicroserviceOptions>({ strategy: server });
    await app.startAllMicroservices();

    emit('STOP', 'DISCONNECT', 'CRASH');
    expect(await microservice.kafkaConsumerCheck('kafka')).toEqual({
      kafka: down('Kafka consumer is crashed'),
    });

    emit('CONNECT');
    expect(await microservice.kafkaConsumerCheck('kafka')).toEqual({
      kafka: up,
    });
  });

  it('stays up during and after a rebalance', async () => {
    const { server, emit } = createServer();
    app.connectMicroservice<MicroserviceOptions>({ strategy: server });
    await app.startAllMicroservices();

    emit('REBALANCING');

    expect(await microservice.kafkaConsumerCheck('kafka')).toEqual({
      kafka: up,
    });
  });

  it('is down when the consumer was stopped or closed', async () => {
    const { server, emit } = createServer();
    app.connectMicroservice<MicroserviceOptions>({ strategy: server });
    await app.startAllMicroservices();

    emit('STOP');
    expect(await microservice.kafkaConsumerCheck('kafka')).toEqual({
      kafka: down('Kafka consumer is stopped'),
    });

    await server.close();
    expect(await microservice.kafkaConsumerCheck('kafka')).toEqual({
      kafka: down('Kafka consumer is disconnected'),
    });
  });

  it('checks every Kafka microservice, or only the given one', async () => {
    const healthy = createServer();
    const crashed = createServer();
    app.connectMicroservice<MicroserviceOptions>({ strategy: healthy.server });
    const crashedMicroservice = app.connectMicroservice<MicroserviceOptions>({
      strategy: crashed.server,
    });
    await app.startAllMicroservices();
    crashed.emit('CRASH');

    expect(await microservice.kafkaConsumerCheck('all')).toEqual({
      all: down('Kafka consumer is crashed'),
    });
    expect(
      await microservice.kafkaConsumerCheck('one', { server: healthy.server }),
    ).toEqual({ one: up });
    expect(
      await microservice.kafkaConsumerCheck('other', {
        server: crashedMicroservice,
      }),
    ).toEqual({ other: down('Kafka consumer is crashed') });
  });

  it('is down when the application has no Kafka microservice', async () => {
    app.connectMicroservice<MicroserviceOptions>({
      transport: Transport.TCP,
      options: { port: 0 },
    });

    expect(await microservice.kafkaConsumerCheck('kafka')).toEqual({
      kafka: down('No Kafka microservice found in the application'),
    });
  });

  it('ignores a gRPC microservice, whose status can not be read', async () => {
    app.connectMicroservice<MicroserviceOptions>({
      transport: Transport.GRPC,
      options: { package: 'test', protoPath: 'test.proto' },
    });
    const { server } = createServer();
    app.connectMicroservice<MicroserviceOptions>({ strategy: server });
    await server.listen(() => {});

    expect(await microservice.kafkaConsumerCheck('kafka')).toEqual({
      kafka: up,
    });
  });

  it('asks for the server when @nestjs/core has no registry of the microservices', async () => {
    Object.assign(app.get(ModulesContainer), {
      getRpcTargetRegistry: undefined,
    });

    expect(await microservice.kafkaConsumerCheck('kafka')).toEqual({
      kafka: down(
        'Pass the Kafka microservice as the "server" option, or update @nestjs/core to 11.1.4 or newer',
      ),
    });
  });

  it('does not stay subscribed to the status', async () => {
    const status = new Subject<string>();

    await microservice.kafkaConsumerCheck('kafka', { server: { status } });

    expect(status.observed).toBe(false);
  });
});
