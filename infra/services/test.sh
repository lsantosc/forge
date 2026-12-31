set -eu
cd "$(dirname "$0")"
export FORGE_HOST=192.0.2.1
kamal config -c deploy.yml --version fixture >/dev/null
python3 - <<'PY'
import copy, json, tempfile
from pathlib import Path
from services import validate, preflight
config = json.loads(Path('images.json').read_text())
validate(config)
for name in config:
    bad = copy.copy(config)
    bad[name] = config[name].split('@')[0]
    try: validate(bad)
    except ValueError: continue
    raise AssertionError(name)
bad = dict(config, tools=config['tools'].replace('1.29.1','1.28.0'))
try: validate(bad)
except ValueError: pass
else: raise AssertionError('release')
print('ok C1 passed')
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    for name in ['postgresql','redis','secrets']:
        (root/name).mkdir()
    for path in [None,root/'redis/unknown',root/'postgresql/PG_VERSION']:
        if path: path.write_text('16')
        try: preflight(root)
        except (OSError,ValueError): pass
        else: raise AssertionError('unsafe')
        if path:
            assert path.read_text()=='16'
            path.unlink()
print('ok C2 passed')
PY
# A failed remote schema check must prevent any accessory boot.
mock=$(mktemp -d)
trap 'rm -rf "$mock"' EXIT
printf '#!/bin/sh\nexit 1\n' > "$mock/ssh"
printf '#!/bin/sh\n[ "$1" != accessory ] || touch "$MARKER"\n' > "$mock/kamal"
chmod +x "$mock/ssh" "$mock/kamal"
if PATH="$mock:$PATH" MARKER="$mock/booted" FORGE_ADMIN=forgeops bash boot.sh temporal; then exit 1; fi
test ! -e "$mock/booted"
