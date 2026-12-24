import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../config/env.validation.js';
import type { StockEmailMessage } from './stock-email-message.js';

/** Hard limit for one publication including the SDK's own retry; far below the outbox lease (60 s). */
export const PUBLISH_TIMEOUT_MS = 10_000;

/** Only `send` is used, so tests can pass a stub instead of an AWS client. */
export type SqsSender = Pick<SQSClient, 'send'>;

/**
 * F17-B: puts one business low-stock event on the SQS queue. Credentials come from the AWS SDK default provider chain
 * (never from configuration). The client is created on first use, so nothing AWS-related runs while email is disabled.
 */
@Injectable()
export class SqsPublisher implements OnModuleDestroy {
  private client: SQSClient | undefined;

  constructor(private readonly config: ConfigService<AppConfig, true>) {}

  async publish(message: StockEmailMessage): Promise<void> {
    await this.sender().send(
      new SendMessageCommand({
        QueueUrl: this.config.get('STOCK_EMAIL_QUEUE_URL', { infer: true }),
        MessageBody: JSON.stringify(message),
      }),
      { abortSignal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS) },
    );
  }

  onModuleDestroy(): void {
    this.client?.destroy();
  }

  protected sender(): SqsSender {
    this.client ??= new SQSClient({ region: this.config.get('AWS_REGION', { infer: true }), maxAttempts: 2 });
    return this.client;
  }
}
