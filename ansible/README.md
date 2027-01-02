# Ansible Configuration

## Activate Controller Environment

Run from the repository's ansible directory in WSL:

```bash
source ~/.venvs/restaurant-ansible/bin/activate
export ANSIBLE_COLLECTIONS_PATH="$HOME/.venvs/restaurant-ansible/collections"
export ANSIBLE_CONFIG="$PWD/ansible.cfg"
```

## Install Dependencies

```bash
python -m pip install -r requirements.txt
ansible-galaxy collection install -r requirements.yml
```

## Vault Server

`scripts/restonex.ps1 -Action Up` runs `playbooks/vault.yml` and supplies `VAULT_CA_DIR`, `VAULT_CA_PASSPHRASE`
and `VAULT_CA_BOOTSTRAP`. Every rebuild creates its own certificate authority in
`~/.restonex-vault-pki/<number>`; existing ones are never changed. Up initializes and configures Vault afterwards.

`vault-access.yml` and `vault-developer-access.yml` need `VAULT_ADDR`, `VAULT_TOKEN` and `VAULT_CA_DIR`.

## Verify Connectivity

```bash
ansible vault -m ansible.builtin.ping
```

AWS authentication and Session Manager Plugin are required.

Never commit AWS credentials, Vault tokens, recovery keys,
private certificates or sensitive debug logs.