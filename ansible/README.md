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

## Verify Connectivity

```bash
ansible vault -m ansible.builtin.ping
```

AWS authentication and Session Manager Plugin are required.

Never commit AWS credentials, Vault tokens, recovery keys,
private certificates or sensitive debug logs.