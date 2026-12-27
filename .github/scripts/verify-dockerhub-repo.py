import json
import os
import sys
from urllib.parse import quote
from urllib.request import Request, urlopen

try:
    username = os.environ["HUB_USER"]
    pat = os.environ["HUB_TOKEN"]
    repository = os.environ["HUB_REPOSITORY"]

    expected_private = {
        "restaurant-frontend": False,
        "restaurant-backend": True,
    }[repository]

    auth_request = Request(
        "https://hub.docker.com/v2/auth/token",
        data=json.dumps({
            "identifier": username,
            "secret": pat,
        }).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )

    with urlopen(auth_request, timeout=20) as response:
        token = json.load(response)["access_token"]

    url = (
        "https://hub.docker.com/v2/namespaces/"
        + quote(username, safe="")
        + "/repositories/"
        + quote(repository, safe="")
    )

    request = Request(
        url,
        headers={"Authorization": f"Bearer {token}"},
    )

    with urlopen(request, timeout=20) as response:
        details = json.load(response)

    if details.get("is_private") is not expected_private:
        sys.exit("Docker Hub repository visibility mismatch.")

    print("DOCKERHUB-VISIBILITY-VERIFY-PASS")

except Exception:
    sys.exit("Docker Hub repository verification failed.")