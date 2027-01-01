import { Injectable } from '@nestjs/common';
import { type ErrorLogger } from './error-logger.interface.js';
import { type HealthIndicatorResult } from '../../health-indicator/index.js';
import { HealthIndicatorStatus } from '../../health-indicator/service/health-indicator-result.interface.js';

const GREEN = '\x1b[0m\x1b[32m';
const RED = '\x1b[0m\x1b[31m';
const YELLOW = '\x1b[0m\x1b[33m';
const STOP_COLOR = '\x1b[0m';

/**
 * A `Date` or a `URL` has no enumerable properties, so it would be printed
 * empty. Use its JSON value, which is also what the HTTP response contains.
 */
function toLoggable(value: any): unknown {
  return typeof value?.toJSON === 'function' ? value.toJSON() : value;
}

@Injectable()
export class PrettyErrorLogger implements ErrorLogger {
  private printIndent(level: number) {
    if (level === 0) {
      return '';
    }
    return `${' '.repeat(level * 2)}- `;
  }

  private printIndicatorSummary(result: any, level = 0) {
    const messages: string[] = [];
    for (const [key, rawValue] of Object.entries(result)) {
      const value = toLoggable(rawValue);
      if (typeof value === 'object' && value !== null) {
        messages.push(
          `${this.printIndent(level)}${key}:\n${this.printIndicatorSummary(
            value,
            level + 1,
          )}`,
        );
      } else {
        const val = (value as any)?.toString
          ? (value as any).toString()
          : value;
        messages.push(`${this.printIndent(level)}${key}: ${val}`);
      }
    }
    return messages.join('\n');
  }

  private printSummary(result: HealthIndicatorResult) {
    let message = '';

    for (const [key, value] of Object.entries(result)) {
      const summary = this.printIndicatorSummary(value);

      switch (value.status) {
        case HealthIndicatorStatus.UP:
          message += `${GREEN}✅ ${key}\n${summary}${STOP_COLOR}\n`;
          break;
        case HealthIndicatorStatus.DEGRADED:
          message += `${YELLOW}⚠️ ${key}\n${summary}${STOP_COLOR}\n`;
          break;
        case HealthIndicatorStatus.DOWN:
          message += `${RED}❌ ${key}\n${summary}${STOP_COLOR}\n`;
          break;
        default:
          // A compile error here means a status is not handled above
          value.status satisfies never;
      }
    }
    return message;
  }

  getErrorMessage(message: string, causes: HealthIndicatorResult) {
    return `${message}\n\n${this.printSummary(causes)}`;
  }
}
