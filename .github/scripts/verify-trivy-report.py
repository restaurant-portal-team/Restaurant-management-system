import json
import sys
from datetime import datetime, timezone

EXPIRY = datetime.fromisoformat("2027-01-03T00:00:00+05:00")

report_path, component = sys.argv[1:3]

expected_os = {
    "frontend": "alpine",
    "backend": "debian",
    "migration": "debian",
}[component]

with open(report_path, encoding="utf-8") as file:
    report = json.load(file)

os_info = report["Metadata"]["OS"]
results = report["Results"]

if os_info["Family"] != expected_os:
    sys.exit("Unexpected image operating system.")

if not isinstance(results, list) or not any(
    result.get("Class") == "os-pkgs"
    and result.get("Type") == expected_os
    and result.get("Packages")
    for result in results
):
    sys.exit("Missing verified OS package inventory.")

now = datetime.now(timezone.utc)

accepted = 0
blocked = 0

for result in results:
    findings = result.get("Vulnerabilities") or []

    if not isinstance(findings, list):
        sys.exit("Invalid vulnerability report.")

    for finding in findings:
        allowed = (
            component in ("backend", "migration")
            and now < EXPIRY
            and os_info["Name"].split(".")[0] == "13"
            and result.get("Class") == "os-pkgs"
            and result.get("Type") == "debian"
            and finding.get("VulnerabilityID") == "CVE-2026-146838"
            and finding.get("PkgName") == "libc6"
            and finding.get("InstalledVersion") == "2.41-12+deb13u6"
            and finding.get("Severity") == "HIGH"
            and finding.get("Status") == "affected"
            and not finding.get("FixedVersion")
        )

        status = "TEMPORARILY ACCEPTED" if allowed else "BLOCKED"

        print(
            f"{status}: "
            f"{finding.get('VulnerabilityID')} | "
            f"{finding.get('PkgName')} | "
            f"{finding.get('InstalledVersion')} | "
            f"{finding.get('Severity')} | "
            f"Fix: {finding.get('FixedVersion') or 'unavailable'}"
        )

        if allowed:
            accepted += 1
        else:
            blocked += 1

if blocked:
    sys.exit(f"Security gate failed: {blocked} blocked findings.")

if accepted:
    print(f"CONDITIONAL-PASS: {accepted} accepted residual findings.")
    print(f"Exception expires: {EXPIRY.isoformat()}")
else:
    print("VULNERABILITY-SCAN-PASS")