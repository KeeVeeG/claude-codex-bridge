#!/usr/bin/env bash
# Run on a disposable macOS runner with passwordless sudo and Codex on PATH.
set -euo pipefail
[[ "$(uname -s)" == Darwin ]]
umask 077
ssh_dir=$(mktemp -d "$HOME/bridge-ssh.XXXXXX")
profile=$(mktemp -d /tmp/bridge-codex.XXXXXX)
cleanup() {
  if [[ -s "$ssh_dir/pid" ]]; then sudo -n kill "$(cat "$ssh_dir/pid")" || true; fi
  rm -rf -- "$profile" "$ssh_dir"
}
trap cleanup EXIT

ssh-keygen -q -t ed25519 -N '' -f "$ssh_dir/host"
ssh-keygen -q -t ed25519 -N '' -f "$ssh_dir/client"
port=$(node -e "const s = require('node:net').createServer(); s.listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close() })")
cat > "$ssh_dir/server.conf" <<EOF
Port $port
ListenAddress 127.0.0.1
HostKey "$ssh_dir/host"
PidFile "$ssh_dir/pid"
AllowUsers $(id -un)
AuthorizedKeysFile "$ssh_dir/client.pub"
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
DisableForwarding yes
SetEnv "CODEX_HOME=$profile" "PATH=$(dirname "$(command -v codex)"):$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin:/sbin"
EOF
sudo -n /usr/sbin/sshd -f "$ssh_dir/server.conf" -E "$ssh_dir/server.log"
# Both aliases reach the same server. Only the first trusts its host key.
for key in host client; do
  printf '[127.0.0.1]:%s %s\n' "$port" "$(cat "$ssh_dir/$key.pub")" > "$ssh_dir/known-$key"
done
cat > "$ssh_dir/client.conf" <<EOF
Host bridge-mac
  UserKnownHostsFile "$ssh_dir/known-host"
Host bridge-wrong-key
  UserKnownHostsFile "$ssh_dir/known-client"
Host *
  HostName 127.0.0.1
  Port $port
  User $(id -un)
  IdentitiesOnly yes
  IdentityFile "$ssh_dir/client"
  GlobalKnownHostsFile /dev/null
  BatchMode yes
  StrictHostKeyChecking yes
EOF
if ! remote_version=$(/usr/bin/ssh -F "$ssh_dir/client.conf" bridge-mac 'exec "$SHELL" -lc "codex --version"'); then
  sudo -n cat "$ssh_dir/server.log" >&2
  exit 1
fi
echo "Loopback SSH reached $remote_version"
[[ "$remote_version" == "$(codex --version)" ]]
BRIDGE_TEST_SSH_CONFIG="$ssh_dir/client.conf" CODEX_HOME="$profile" node --test test/integration/macos-ssh.mjs
