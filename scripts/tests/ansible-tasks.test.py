"""Offline check of the Ansible code. Connects to no server and runs no playbook.

Every task is validated against the argument rules of the installed module version.

Run in WSL from the repository root:
  ~/.venvs/restaurant-ansible/bin/python scripts/tests/ansible-tasks.test.py
"""
import glob
import importlib
import os
import sys

root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "ansible")
os.chdir(sys.argv[1] if len(sys.argv) > 1 else root)
sys.path.insert(0, os.path.join(sys.prefix, "collections"))

from ansible.module_utils import basic
from ansible.module_utils.common.arg_spec import ArgumentSpecValidator
from ansible.parsing.dataloader import DataLoader

# Handled by the controller, without a module of their own.
CONTROLLER = {"assert", "debug", "fail", "set_fact", "add_host", "meta", "template", "pause", "wait_for_connection",
              "import_tasks", "include_tasks", "import_role", "include_role", "import_playbook"}
RULES = ("mutually_exclusive", "required_together", "required_one_of", "required_if", "required_by")
EXAMPLE = {"int": 1, "float": 1.0, "bool": True, "list": [], "dict": {}, "path": "/x"}


class Captured(Exception):
    pass


def capture(self, argument_spec, **options):
    if options.get("add_file_common_args"):
        argument_spec = {**basic.FILE_COMMON_ARGUMENTS, **argument_spec}
    raise Captured(argument_spec, {key: options.get(key) for key in RULES})


basic.AnsibleModule.__init__ = capture
cache = {}


def rules(name):
    """Starts the module only up to the point where it declares its arguments."""
    if name not in cache:
        namespace, collection, module = name.split(".")
        path = "ansible.modules" if name.startswith("ansible.builtin.") else \
            f"ansible_collections.{namespace}.{collection}.plugins.modules"
        try:
            importlib.import_module(f"{path}.{module}").main()
        except Captured as found:
            cache[name] = found.args
        else:
            raise RuntimeError(f"{name} declared no arguments")
    return cache[name]


def example(value, spec):
    """Replaces a template by a value of the declared type."""
    if not (isinstance(value, str) and ("{{" in value or "{%" in value)):
        return value
    return spec["choices"][0] if spec.get("choices") else EXAMPLE.get(spec.get("type"), "x")


def tasks(items):
    for task in items or []:
        yield task
        for part in ("block", "rescue", "always"):
            yield from tasks(task.get(part))


loader = DataLoader()
checked, problems = 0, []
for path in sorted(glob.glob("playbooks/**/*.yml", recursive=True) + glob.glob("roles/*/*/*.yml")):
    content = loader.load_from_file(path)
    if not isinstance(content, list):
        continue
    plays = [play.get(part) for play in content for part in ("pre_tasks", "tasks", "post_tasks", "handlers")] \
        if any("hosts" in item for item in content) else [content]
    for task in (task for items in plays for task in tasks(items)):
        for name in (key for key in task if key.count(".") == 2):
            if name.startswith("ansible.builtin.") and name.split(".")[2] in CONTROLLER:
                continue
            arguments = task[name] or {}
            if isinstance(arguments, str):  # free-form command
                continue
            spec, options = rules(name)
            arguments = {k: example(v, spec.get(k, {})) for k, v in {**arguments, **task.get("args", {})}.items()}
            checked += 1
            for message in ArgumentSpecValidator(spec, **options).validate(arguments).error_messages:
                problems.append(f"{path}: {task.get('name')}: {message}")
# The folder of the certificate authority comes only from VAULT_CA_DIR, without a default.
from ansible.plugins.loader import init_plugin_loader  # noqa: E402
from ansible.template import Templar  # noqa: E402

init_plugin_loader([])

for folder in ("", "/home/x/new-ca"):
    os.environ["VAULT_CA_DIR"] = folder
    fresh = DataLoader()  # the other one has cached this file without trust
    values = fresh.load_from_file("playbooks/vars/vault-ca.yml", trusted_as_template=True)
    for key, name in (("vault_ca_key_path", "ca.key"), ("vault_ca_cert_path", "ca.crt")):
        if Templar(loader=loader, variables=values).template(values[key]) != f"{folder}/{name}":
            problems.append(f"{key} does not follow VAULT_CA_DIR")
for problem in problems:
    print("FAIL:", problem)
if problems or checked < 50:
    sys.exit(f"ANSIBLE-TASKS-TEST-FAIL: {checked} tasks checked, {len(problems)} problems")
print(f"ok - {checked} tasks match the rules of {len(cache)} installed modules")
print("ANSIBLE-TASKS-TEST-PASS")
