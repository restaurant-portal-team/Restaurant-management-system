# Ansible Tooling Status

## SSM Connection Cleanup Exception

Status: Resolved in retesting

Previous environment:
- Ansible Core 2.16.3
- community.aws 9.0.0

Resolution:
- Isolated Python virtual environment
- Ansible Core 2.20.12
- amazon.aws 12.1.0
- amazon.aws.aws_ssm connection plugin

Verification:
- Ansible ping successful
- Root privilege escalation successful
- No cleanup exceptions during retesting
- No remaining active SSM sessions
- No broken Python dependencies

## Cryptography DSA Deprecation Warning

Status: Open — Non-blocking

Ansible's internal SSH module imports a deprecated DSA
implementation. The project uses AWS SSM for connectivity.

No dependency downgrade or warning suppression applied.

Action: Review during future supported Ansible upgrades.