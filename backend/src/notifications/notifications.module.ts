import { Module } from '@nestjs/common';
import { OutboxRelayService } from './outbox-relay.service.js';
import { SqsPublisher } from './sqs-publisher.js';

/** F17-B business low-stock emails. Separate from any security monitoring or alerting. */
@Module({ providers: [OutboxRelayService, SqsPublisher] })
export class NotificationsModule {}
