# Restonex Security Incident Automation

## Architecture

API Gateway → CloudWatch Logs → Security Router Lambda
→ Amazon SQS → n8n → SMTP Email

## Detection Rules

- HTTP 401: Three distinct events within five minutes.
- HTTP 403 and 429: One fresh event.
- Five-minute notification cooldown per event type.
- Event ID based deduplication.
- SQS acknowledgement after successful processing.

## Setup

1. Start n8n using Docker Compose.
2. Import the workflow JSON.
3. Configure restricted AWS IAM credentials.
4. Configure SMTP credentials and email recipients.
5. Create and select the security_event_history data table.
6. Publish the workflow.

## Data Table Schema

| Column | Type |
|---|---|
| event_id | String |
| event_type | String |
| occured_at | Date |
| status_code | Number |
| notification_sent | Boolean |
| processed_at | Date |

## Operational Notes

- Polling interval: 30 seconds.
- Production concurrency limit: 1.
- Workflow timeout: 90 seconds.
- Temporary AWS credentials expire after four hours. `scripts/restonex.ps1 -Action Up` renews them.
- Up does not publish the workflow. Check in n8n that it is published, otherwise no alert is processed.
- Docker must remain running for automated monitoring.
- Unpublish the workflow when monitoring is not required.

## Security

- Credentials and incident records are excluded from Git.
- Exported recipient addresses are placeholders.
- Alerts indicate HTTP security events, not confirmed attacks.
- SMTP delivery is not guaranteed to be exactly once.
- Monitoring currently covers API Gateway security events.