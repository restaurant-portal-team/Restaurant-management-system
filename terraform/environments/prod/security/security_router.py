import base64
import gzip
import json
import os
import re
from datetime import datetime, timezone

import boto3

sqs = boto3.client("sqs")

EVENT_TYPES = {
    401: "HTTP_UNAUTHORIZED",
    403: "HTTP_ACCESS_DENIED",
    429: "HTTP_RATE_LIMITED",
}

METHODS = {
    "GET", "HEAD", "POST", "PUT",
    "PATCH", "DELETE", "OPTIONS"
}


def handler(event, context):
    payload = json.loads(
        gzip.decompress(
            base64.b64decode(event["awslogs"]["data"])
        )
    )

    if payload.get("messageType") != "DATA_MESSAGE":
        return {"processed": 0}

    if payload.get("logGroup") != os.environ["SOURCE_LOG_GROUP"]:
        raise ValueError("Unexpected source log group")

    records = []

    for entry in payload.get("logEvents", []):
        try:
            data = json.loads(entry["message"])
            status = int(data["status"])
        except (ValueError, TypeError, KeyError):
            continue

        if status not in EVENT_TYPES:
            continue

        request_id = str(data.get("requestId", ""))
        if not re.fullmatch(
            r"[A-Za-z0-9_+=/-]{1,128}", request_id
        ):
            request_id = None

        method = data.get("method")
        if method not in METHODS:
            method = "UNKNOWN"

        record = {
            "event_id": entry["id"],
            "timestamp": datetime.fromtimestamp(
                entry["timestamp"] / 1000,
                tz=timezone.utc
            ).isoformat(),
            "environment": "prod",
            "service": "api-gateway",
            "event": EVENT_TYPES[status],
            "severity": "WARNING",
            "status_code": status,
            "method": method,
            "request_id": request_id,
        }

        records.append(record)

    for offset in range(0, len(records), 10):
        batch = records[offset:offset + 10]

        result = sqs.send_message_batch(
            QueueUrl=os.environ["QUEUE_URL"],
            Entries=[
                {
                    "Id": str(index),
                    "MessageBody": json.dumps(record)
                }
                for index, record in enumerate(batch)
            ]
        )

        if result.get("Failed"):
            raise RuntimeError("Security event delivery failed")

        for record in batch:
            print(json.dumps(record))

    return {"processed": len(records)}