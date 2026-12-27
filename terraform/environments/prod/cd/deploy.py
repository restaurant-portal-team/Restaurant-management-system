import base64
import json
import re
import ssl
import subprocess
import urllib.request

REGION = "us-east-2"
CLUSTER = "restaurant-prod-eks"
NAMESPACE = "restaurant-prod"
REGISTRY = "139172076745.dkr.ecr.us-east-2.amazonaws.com"


def aws(*args):
    result = subprocess.run(
        [
            "aws", *args,
            "--region", REGION,
            "--output", "json",
            "--no-cli-pager",
        ],
        capture_output=True,
        text=True,
        check=True,
        timeout=60,
    )
    return json.loads(result.stdout)


cluster = aws(
    "eks", "describe-cluster",
    "--name", CLUSTER,
)["cluster"]

assert cluster["status"] == "ACTIVE"

context = ssl.create_default_context(
    cadata=base64.b64decode(
        cluster["certificateAuthority"]["data"]
    ).decode("ascii")
)

token = aws(
    "eks", "get-token",
    "--cluster-name", CLUSTER,
)["status"]["token"]


def kube(method, name, body=None, dry_run=False):
    path = (
        f"/apis/apps/v1/namespaces/"
        f"{NAMESPACE}/deployments/{name}"
    )

    if dry_run:
        path += "?dryRun=All"

    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        "Content-Type": "application/json-patch+json",
    }

    request = urllib.request.Request(
        cluster["endpoint"] + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers=headers,
        method=method,
    )

    with urllib.request.urlopen(
        request,
        context=context,
        timeout=30,
    ) as response:
        return json.load(response)


print("PASS: EKS cluster identity and TLS")

for component in ("frontend", "backend"):
    name = f"restaurant-{component}"
    repository = f"restaurant-prod-{component}"

    deployment = kube("GET", name)

    containers = deployment["spec"]["template"]["spec"]["containers"]

    index = next(
        i for i, container in enumerate(containers)
        if container["name"] == component
    )

    image = containers[index]["image"]
    prefix = f"{REGISTRY}/{repository}@"

    if not image.startswith(prefix):
        raise RuntimeError(f"Unexpected image repository: {name}")

    digest = image[len(prefix):]

    if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
        raise RuntimeError(f"Invalid image digest: {name}")

    aws(
        "ecr", "describe-images",
        "--repository-name", repository,
        "--image-ids", f"imageDigest={digest}",
    )

    print(f"PASS: {name} image verified in ECR")

    patch = [
        {
            "op": "test",
            "path": "/metadata/resourceVersion",
            "value": deployment["metadata"]["resourceVersion"],
        },
        {
            "op": "replace",
            "path": f"/spec/template/spec/containers/{index}/image",
            "value": image,
        },
    ]

    kube("PATCH", name, patch, dry_run=True)

    print(f"PASS: {name} deployment permissions")

print("CD-PREFLIGHT-PASS")