import { Inject, Injectable, type OnModuleInit, Scope } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import type * as NestJSMicroservices from '@nestjs/microservices';
import { isObservable, type Observable } from 'rxjs';
import { ignoreErrors } from '../../utils/ignoreErrors.js';
import { loadPackage, type PropType, isError } from '../../utils/index.js';
import { HealthIndicatorService } from '../service/health-indicator.service.js';

// Since @nestjs/microservices is lazily loaded we are not able to use
// its types. It would end up in the d.ts file if we would use the types.
// In case the user does not use this HealthIndicator and therefore has not
// @nestjs/microservices installed, TS would complain.
// To workaround this, we try to be as type-secure as possible, without
// duplicating the interfaces.
// That is why the user has to pass the options as Type Param.
interface MicroserviceOptionsLike {
  transport?: number;
  options?: object & { queue?: string };
}

/**
 * The options for the `MicroserviceHealthIndicator`
 */
export type MicroserviceHealthIndicatorOptions<
  T extends MicroserviceOptionsLike = MicroserviceOptionsLike,
> = {
  // The transport option is in the `MicroserviceOptionsLike` (e.g. RedisOptions)
  // optional. We need to use this information, therefore it is required
  transport: Required<PropType<MicroserviceOptionsLike, 'transport'>>;
  // FIXME: Delete the `timeout` option in v13, use `.withTimeout()` instead (#2823)
  /**
   * The amount of time the check should require in ms
   * @deprecated Chain `.withTimeout(ms)` on the returned attempt instead,
   * e.g. `microservice.pingCheck('tcp', options).withTimeout(1500)`
   */
  timeout?: number;
} & Partial<T>;

/**
 * The part of a Kafka microservice the indicator reads. Satisfied as-is by
 * `ServerKafka` and by what `app.connectMicroservice()` returns.
 *
 * @publicApi
 */
export interface KafkaServerLike {
  status: Observable<string>;
}

/**
 * The options for `MicroserviceHealthIndicator.kafkaConsumerCheck()`
 *
 * @publicApi
 */
export interface KafkaConsumerCheckOptions {
  /**
   * The running Kafka microservice to check. Default: every Kafka
   * microservice of the application, which needs `@nestjs/core` 11.1.4 or
   * newer.
   */
  server?: KafkaServerLike;
}

/**
 * The statuses of a consumer that works. A rebalance is part of normal
 * operation, and Nest reports no status when it is over.
 */
const HEALTHY_CONSUMER_STATUSES = ['connected', 'rebalancing'];

/**
 * The values that a replaying observable has at the moment. It does not stay
 * subscribed.
 */
function replayedValues<T>(source: Observable<T>): T[] {
  const values: T[] = [];
  source.subscribe((value) => values.push(value)).unsubscribe();
  return values;
}

/**
 * The MicroserviceHealthIndicator is a health indicators
 * which is used for health checks related to microservices
 *
 * @publicApi
 * @module TerminusModule
 */
@Injectable({ scope: Scope.TRANSIENT })
export class MicroserviceHealthIndicator implements OnModuleInit {
  // Not a constructor parameter, which would break the subclasses that call `super()`
  @Inject(ModulesContainer)
  private readonly modulesContainer!: ModulesContainer;

  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
  ) {}

  /**
   * Loads the optional peers, so that the bootstrap fails when they are
   * missing
   */
  async onModuleInit(): Promise<void> {
    await this.loadMicroservices();
  }

  /**
   * Loads `@nestjs/microservices`, which is only an optional peer
   */
  private async loadMicroservices(): Promise<typeof NestJSMicroservices> {
    return await loadPackage(
      ['@nestjs/microservices'],
      () => import('@nestjs/microservices'),
      this.constructor.name,
    );
  }

  private async pingMicroservice<
    MicroserviceClientOptions extends MicroserviceOptionsLike,
  >(
    options: MicroserviceHealthIndicatorOptions<MicroserviceClientOptions>,
    signal: AbortSignal,
  ): Promise<void> {
    const { ClientProxyFactory } = await this.loadMicroservices();
    signal.throwIfAborted();

    const client = ClientProxyFactory.create(options);
    // The signal fires once the attempt settles or times out, even while `connect()` still hangs
    signal.addEventListener('abort', () => ignoreErrors(() => client.close()));
    await client.connect();
  }

  /**
   * Checks if the given microservice is up
   * @param key The key which will be used for the result object
   * @param options The options of the microservice
   *
   * @example
   * microservice.pingCheck<TcpClientOptions>('tcp', {
   *   transport: Transport.TCP,
   *   options: { host: 'localhost', port: 3001 },
   * })
   */
  pingCheck<
    MicroserviceClientOptions extends MicroserviceOptionsLike,
    Key extends string = string,
  >(
    key: Key,
    options: MicroserviceHealthIndicatorOptions<MicroserviceClientOptions>,
  ) {
    return this.healthIndicatorService
      .check(key)
      .attempt(async ({ signal }) => {
        const { Transport } = await this.loadMicroservices();

        // A probe only connects, so it must be cheap and leave nothing behind:
        // https://github.com/nestjs/terminus/issues/1690
        // https://github.com/nestjs/terminus/issues/2680
        const probeDefaults: Record<number, object> = {
          [Transport.KAFKA]: { producerOnlyMode: true },
          [Transport.RMQ]: { noAssert: options.options?.queue == null },
        };
        const clientOptions: MicroserviceHealthIndicatorOptions<MicroserviceClientOptions> =
          {
            ...options,
            options: {
              ...probeDefaults[options.transport as number],
              ...options.options,
            },
          };

        try {
          await this.pingMicroservice(clientOptions, signal);
        } catch (err) {
          throw isError(err) || err instanceof AggregateError
            ? err
            : new Error(`${key} is not available`);
        }
      })
      .withFailureData((error): { code?: string | number } => ({
        code: (error as { code?: string | number }).code,
      }))
      .withTimeout(options.timeout ?? 1000);
  }

  /**
   * The Kafka microservices that run in this application
   */
  private async findKafkaServers(): Promise<KafkaServerLike[]> {
    const { Transport } = await this.loadMicroservices();

    if (!this.modulesContainer.getRpcTargetRegistry) {
      throw new Error(
        'Pass the Kafka microservice as the "server" option, or update @nestjs/core to 11.1.4 or newer',
      );
    }

    return replayedValues(
      this.modulesContainer.getRpcTargetRegistry<
        KafkaServerLike & { transportId?: unknown }
      >(),
    ).filter(
      // Not destructured, as the "status" getter of a gRPC server throws
      (server) =>
        server.transportId === Transport.KAFKA && isObservable(server.status),
    );
  }

  /**
   * Checks if the consumer of the Kafka microservice that runs in this
   * application works. `pingCheck` can not tell: it connects a new producer.
   *
   * It is `down` when the consumer has not started, was stopped, is
   * disconnected or has crashed. After a crash that kafkajs recovers from, it
   * is `up` again once the consumer has reconnected.
   *
   * @param key The key which will be used for the result object
   * @param options The options of the check
   *
   * @example
   * microservice.kafkaConsumerCheck('kafka-consumer')
   */
  kafkaConsumerCheck<Key extends string = string>(
    key: Key,
    options: KafkaConsumerCheckOptions = {},
  ) {
    return this.healthIndicatorService.check(key).attempt(async () => {
      const servers = options.server
        ? [options.server]
        : await this.findKafkaServers();

      if (servers.length === 0) {
        throw new Error('No Kafka microservice found in the application');
      }

      for (const { status } of servers) {
        const current = replayedValues(status).at(-1) ?? 'not started';
        if (!HEALTHY_CONSUMER_STATUSES.includes(current)) {
          throw new Error(`Kafka consumer is ${current}`);
        }
      }
    });
  }
}
