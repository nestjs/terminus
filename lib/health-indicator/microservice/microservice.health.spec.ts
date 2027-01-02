import { expectTypeOf } from 'vitest';
import net from 'node:net';
import { Transport } from '@nestjs/microservices';
import { Test } from '@nestjs/testing';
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
