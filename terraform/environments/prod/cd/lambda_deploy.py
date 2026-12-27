import base64
import json
import re
import ssl
import time
import urllib.request
from datetime import datetime, timezone, timedelta

import boto3
from botocore.auth import SigV4QueryAuth
from botocore.awsrequest import AWSRequest
from botocore.config import Config

REGION = "us-east-2"
ACCOUNT = "139172076745"
CLUSTER = "restaurant-prod-eks"
NAMESPACE = "restaurant-prod"
REGISTRY = f"{ACCOUNT}.dkr.ecr.{REGION}.amazonaws.com"

MIGRATION_TREE = "58c8a241c3eaa42e283bcea1c5a34b73b6840edf"

LEASE_PATH = (
    f"/apis/coordination.k8s.io/v1/namespaces/"
    f"{NAMESPACE}/leases/restaurant-cd-lock"
)

ORDER_ANNOTATION = "restonex.io/cd-attempt-order"

TAG_PATTERN = re.compile(
    r"app-[a-f0-9]{40}-[1-9][0-9]*-([1-9][0-9]*)"
)

DIGEST_PATTERN = re.compile(r"sha256:[a-f0-9]{64}")

session = boto3.Session(region_name=REGION)

config = Config(
    connect_timeout=5,
    read_timeout=10,
    retries={"max_attempts": 2, "mode": "standard"},
)

eks = session.client("eks", config=config)
ecr = session.client("ecr", config=config)


def timestamp():
    return datetime.now(timezone.utc).isoformat()


def make_token():
    credentials = session.get_credentials().get_frozen_credentials()

    request = AWSRequest(
        method="GET",
        url=(
            f"https://sts.{REGION}.amazonaws.com/"
            "?Action=GetCallerIdentity&Version=2011-06-15"
        ),
        headers={"x-k8s-aws-id": CLUSTER},
    )

    SigV4QueryAuth(
        credentials, "sts", REGION, expires=60
    ).add_auth(request)

    encoded = base64.urlsafe_b64encode(
        request.url.encode()
    ).decode().rstrip("=")

    return f"k8s-aws-v1.{encoded}"


class Kubernetes:
    def __init__(self):
        cluster = eks.describe_cluster(name=CLUSTER)["cluster"]

        if cluster["status"] != "ACTIVE":
            raise RuntimeError("EKS cluster is not active")

        self.endpoint = cluster["endpoint"]

        self.tls = ssl.create_default_context(
            cadata=base64.b64decode(
                cluster["certificateAuthority"]["data"]
            ).decode("ascii")
        )

    def request(self, method, path, body=None):
        request = urllib.request.Request(
            self.endpoint + path,
            data=json.dumps(body).encode() if body is not None else None,
            headers={
                "Authorization": f"Bearer {make_token()}",
                "Accept": "application/json",
                "Content-Type": "application/json-patch+json",
            },
            method=method,
        )

        with urllib.request.urlopen(
            request, context=self.tls, timeout=10
        ) as response:
            return json.load(response)

    def get(self, path):
        return self.request("GET", path)

    def patch(self, path, document, operations, dry_run=False):
        patch = [
            {
                "op": "test",
                "path": "/metadata/resourceVersion",
                "value": document["metadata"]["resourceVersion"],
            },
            *operations,
        ]

        if dry_run:
            path += "?dryRun=All"

        return self.request("PATCH", path, patch)


def deployment_path(component):
    return (
        f"/apis/apps/v1/namespaces/{NAMESPACE}"
        f"/deployments/restaurant-{component}"
    )


def deployment_image(document, component):
    containers = document["spec"]["template"]["spec"]["containers"]

    index = next(
        i for i, container in enumerate(containers)
        if container["name"] == component
    )

    return index, containers[index]["image"]


def verified_image(component, image_id):
    repository = f"restaurant-prod-{component}"

    descriptions = ecr.describe_images(
        registryId=ACCOUNT,
        repositoryName=repository,
        imageIds=[image_id],
    )["imageDetails"]

    if len(descriptions) != 1:
        raise RuntimeError("Unexpected ECR image result")

    digest = descriptions[0]["imageDigest"]

    if not DIGEST_PATTERN.fullmatch(digest):
        raise RuntimeError("Invalid ECR digest")

    return f"{REGISTRY}/{repository}@{digest}"


def verify_current_image(component, image):
    prefix = f"{REGISTRY}/restaurant-prod-{component}@"

    if not image.startswith(prefix):
        raise RuntimeError("Unexpected current image repository")

    digest = image[len(prefix):]

    if not DIGEST_PATTERN.fullmatch(digest):
        raise RuntimeError("Invalid current image digest")

    if verified_image(component, {"imageDigest": digest}) != image:
        raise RuntimeError("Current image verification failed")


def ready(document):
    spec = document["spec"]
    status = document.get("status", {})
    desired = spec.get("replicas", 1)

    return (
        desired > 0
        and not spec.get("paused", False)
        and status.get("observedGeneration", 0)
        >= document["metadata"]["generation"]
        and status.get("updatedReplicas", 0) == desired
        and status.get("readyReplicas", 0) == desired
        and status.get("availableReplicas", 0) == desired
        and status.get("replicas", 0) == desired
    )


def set_image(kube, component, expected, replacement, dry_run=False):
    path = deployment_path(component)
    document = kube.get(path)
    index, current = deployment_image(document, component)

    if current != expected:
        raise RuntimeError(f"Concurrent image change: {component}")

    kube.patch(
        path,
        document,
        [
            {
                "op": "replace",
                "path": f"/spec/template/spec/containers/{index}/image",
                "value": replacement,
            }
        ],
        dry_run=dry_run,
    )


def wait_ready(kube, component, image, context):
    deadline = time.monotonic() + 180

    while time.monotonic() < deadline:
        if context.get_remaining_time_in_millis() < 30000:
            raise RuntimeError("Insufficient Lambda execution time")

        document = kube.get(deployment_path(component))
        _, current = deployment_image(document, component)

        if current == image and ready(document):
            print(f"PASS: {component} rollout healthy")
            return

        time.sleep(5)

    raise RuntimeError(f"Rollout timeout: {component}")


def acquire_lock(kube, holder, order):
    lease = kube.get(LEASE_PATH)
    spec = lease.get("spec", {})

    if spec.get("holderIdentity"):
        renewed = datetime.fromisoformat(
            spec["renewTime"].replace("Z", "+00:00")
        )

        expiry = renewed + timedelta(
            seconds=spec.get("leaseDurationSeconds", 960)
        )

        if datetime.now(timezone.utc) < expiry:
            raise RuntimeError("Another deployment holds the lock")

    annotations = dict(
        lease["metadata"].get("annotations") or {}
    )

    previous = annotations.get(ORDER_ANNOTATION)

    if previous:
        previous_order = tuple(map(int, previous.split(":")))

        if order <= previous_order:
            raise RuntimeError("Stale or duplicate deployment refused")

    annotations[ORDER_ANNOTATION] = f"{order[0]}:{order[1]}"

    kube.patch(
        LEASE_PATH,
        lease,
        [
            {
                "op": "add",
                "path": "/metadata/annotations",
                "value": annotations,
            },
            {
                "op": "add",
                "path": "/spec/holderIdentity",
                "value": holder,
            },
            {
                "op": "add",
                "path": "/spec/renewTime",
                "value": timestamp(),
            },
            {
                "op": "add",
                "path": "/spec/leaseDurationSeconds",
                "value": 960,
            },
        ],
    )


def release_lock(kube, holder):
    lease = kube.get(LEASE_PATH)

    if lease.get("spec", {}).get("holderIdentity") != holder:
        raise RuntimeError("Deployment lock ownership changed")

    kube.patch(
        LEASE_PATH,
        lease,
        [
            {
                "op": "add",
                "path": "/spec/holderIdentity",
                "value": "",
            }
        ],
    )


def preflight(kube):
    for component in ("backend", "frontend"):
        document = kube.get(deployment_path(component))
        _, current = deployment_image(document, component)

        verify_current_image(component, current)

        if not ready(document):
            raise RuntimeError(f"Deployment not ready: {component}")

        set_image(
            kube, component, current, current, dry_run=True
        )

        print(f"PASS: {component} identity and dry-run permissions")

    lease = kube.get(LEASE_PATH)

    kube.patch(
        LEASE_PATH,
        lease,
        [
            {
                "op": "add",
                "path": "/spec/holderIdentity",
                "value": "preflight",
            }
        ],
        dry_run=True,
    )

    return {"status": "CD-PREFLIGHT-PASS"}


def handler(event, context):
    if not isinstance(event, dict):
        raise RuntimeError("Invalid request")

    if event == {"mode": "preflight"}:
        return preflight(Kubernetes())

    if set(event) != {
        "mode", "release_tag", "migration_tree", "run_number"
    } or event["mode"] != "deploy":
        raise RuntimeError("Invalid deployment request")

    tag = event["release_tag"]
    match = TAG_PATTERN.fullmatch(tag)

    if not match:
        raise RuntimeError("Invalid release tag")

    if event["migration_tree"] != MIGRATION_TREE:
        raise RuntimeError("Database migration baseline changed")

    number = event["run_number"]

    if type(number) is not int or number < 1:
        raise RuntimeError("Invalid workflow run number")

    order = (number, int(match.group(1)))
    holder = context.aws_request_id

    kube = Kubernetes()

    acquire_lock(kube, holder, order)

    attempted = []

    try:
        targets = {
            component: verified_image(component, {"imageTag": tag})
            for component in ("backend", "frontend")
        }

        # Verify that the migration image was published.
        # Never execute migrations automatically.
        verified_image(
            "backend",
            {"imageTag": "migration-" + tag[4:]},
        )

        previous = {}

        for component in ("backend", "frontend"):
            document = kube.get(deployment_path(component))

            if not ready(document):
                raise RuntimeError("Existing deployment is unhealthy")

            _, current = deployment_image(document, component)

            verify_current_image(component, current)
            previous[component] = current

            set_image(
                kube, component, current,
                targets[component], dry_run=True,
            )

        for component in ("backend", "frontend"):
            if context.get_remaining_time_in_millis() < 420000:
                raise RuntimeError("Insufficient time for safe rollout")

            if previous[component] != targets[component]:
                attempted.append(component)

                set_image(
                    kube, component,
                    previous[component], targets[component],
                )

            wait_ready(
                kube, component, targets[component], context
            )

        return {
            "status": "CD-DEPLOY-PASS",
            "release": tag,
            "images": targets,
        }

    except Exception:
        print("Deployment failed; starting rollback")

        for component in reversed(attempted):
            try:
                document = kube.get(deployment_path(component))
                _, current = deployment_image(document, component)

                if current != previous[component]:
                    set_image(
                        kube,
                        component,
                        targets[component],
                        previous[component],
                    )

                wait_ready(
                    kube, component, previous[component], context
                )

                print(f"PASS: rollback {component}")

            except Exception:
                print(f"FAIL: manual rollback required for {component}")

        raise

    finally:
        release_lock(kube, holder)