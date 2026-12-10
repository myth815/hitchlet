test "$(id -u)" = 0 || { printf '%s\n' "Run the command as an administrator (sudo)." >&2; exit 1; }
system=$(uname -s)
case "$system" in Linux) state=/var/lib/hitchlet; platform=linux ;; Darwin) state=/var/db/hitchlet; platform=macos ;; *) exit 2 ;; esac
if [ ! -d "$state" ] && [ -z "$cleanup_grants" ]; then
  printf '%s\n' "No local ownership record. Use a targeted cleanup script for the retired device."
  exit 0
fi

manifest="$state/ownership.json"
grants="$state/authorizations"
umask 077
install -d -m 0700 -o root "$state" "$grants"
work=$(mktemp -d "$state/join.XXXXXXXX")
lock="$state/account.lock"
printf '%s\n' "$$" > "$work/pid"
if ! ln "$work/pid" "$lock" 2>/dev/null; then
  owner=$(cat "$lock" 2>/dev/null || :)
  if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then
    rm -f "$lock"
  fi
  if ! ln "$work/pid" "$lock" 2>/dev/null; then
    rm -f "$work/pid"; rmdir "$work"
    printf '%s\n' "Another Hitchlet account operation is running." >&2
    exit 1
  fi
fi
trap 'rm -f "$work/public" "$work/record" "$work/pid" "$lock"; rmdir "$work"' EXIT

new_marker() { if [ -r /proc/sys/kernel/random/uuid ]; then cat /proc/sys/kernel/random/uuid; else uuidgen | tr ABCDEF abcdef; fi; }
field() { sed -n 's/^  "'"$1"'": "\([^"]*\)".*/\1/p' "$manifest"; }
valid_user() { printf '%s\n' "$1" | grep -Eq '^hitchlet(-[0-9]{1,10})?$'; }
valid_marker() { printf '%s\n' "$1" | grep -Eq '^[a-fA-F0-9-]{36}$'; }
valid_key() { printf '%s\n' "$1" | grep -Eq '^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$'; }
stored_identity() {
  if [ -s "$state/identity" ]; then cat "$state/identity"
  elif [ -f "$manifest" ]; then field installation
  fi
}
principal() {
  if [ "$system" = Linux ]; then awk -F: -v u="$1" '$1==u {print $3}' /etc/passwd
  else dscl . -read "/Users/$1" GeneratedUID 2>/dev/null | awk '{print $2}'; fi
}
marker_matches() {
  if [ "$system" = Linux ]; then awk -F: -v u="$1" -v m="Hitchlet-managed-$2" '$1==u && $5==m {ok=1} END {exit !ok}' /etc/passwd
  else dscl . -read "/Users/$1" RealName 2>/dev/null | grep -Fq "Hitchlet-managed-$2"; fi
}
owned() {
  valid_user "$1" && valid_marker "$3" && [ -n "$2" ] && [ "$(principal "$1")" = "$2" ] &&
    { [ "$system" = Darwin ] || marker_matches "$1" "$3"; }
}
account_home() {
  if [ "$system" = Linux ]; then awk -F: -v u="$1" '$1==u {print $6}' /etc/passwd
  else dscl . -read "/Users/$1" NFSHomeDirectory 2>/dev/null | cut -d' ' -f2-; fi
}
save_account() {
  printf '{\n  "installation": "%s",\n  "username": "%s",\n  "principal": "%s",\n  "marker": "%s",\n  "createdBy": "hitchlet"\n}\n' \
    "$identity" "$username" "$1" "$marker" > "$work/record"
  mv -f "$work/record" "$manifest"
}
retired_grants() {
  [ -n "$identity" ] || return 0
  if [ "$system" = Linux ]; then post_linux retired-grants "$identity" 5
  else /usr/bin/curl -fsS --max-time 5 -H 'Content-Type: text/plain' --data-binary "$identity" "$enrollment_url/retired-grants"; fi
}
change_authorized_keys() {
  key_home=$(account_home "$1")
  case "$key_home" in /*) ;; *) return 1 ;; esac
  key_dir="$key_home/.ssh"
  [ -d "$key_home" ] && [ ! -L "$key_home" ] && [ ! -L "$key_dir" ] || return 1
  if [ ! -d "$key_dir" ]; then
    [ -n "$3" ] || return 0
    install -d -m 0700 -o "$1" "$key_dir"
  fi
  authorized="$key_dir/authorized_keys"
  [ ! -L "$authorized" ] || return 1
  existing=/dev/null
  [ ! -f "$authorized" ] || existing="$authorized"
  temp=$(mktemp "$key_dir/.hitchlet-keys.XXXXXXXX")
  # Match the actual key fields. Options and comments are retained for other keys.
  awk -v remove="$2" -v add="$3" 'BEGIN {split(remove,k," ");split(add,a," ")}
    {for (i=1;i<NF;i++) if ((k[1]!="" && $i==k[1] && $(i+1)==k[2]) || (a[1]!="" && $i==a[1] && $(i+1)==a[2])) next; print}' "$existing" > "$temp"
  if [ -n "$3" ]; then printf 'restrict,pty,from="%s" %s\n' "$source" "$3" >> "$temp"; fi
  if [ -z "$3" ] && cmp -s "$existing" "$temp"; then rm -f "$temp"; return 0; fi
  chmod 600 "$temp"
  chown "$1" "$temp"
  mv -f "$temp" "$authorized"
}
prune_archived_grants() {
  pruned_grant=0
  while IFS='|' read -r old_user old_platform old_principal old_marker old_key; do
    valid_key "$old_key" || continue
    [ -n "$old_user" ] || old_user=hitchlet
    valid_user "$old_user" || continue
    [ -z "$old_platform" ] || [ "$old_platform" = "$platform" ] || continue
    if [ -n "$(principal "$old_user")" ]; then
      if change_authorized_keys "$old_user" "$old_key" ""; then
        printf '%s\n' "Removed or already absent: retired SSH authorization for $old_user."
      else printf '%s\n' "Ownership unconfirmed: SSH authorization for $old_user." >&2; continue; fi
    fi
    if [ -f "$grant" ] && grep -Fxq "$old_key" "$grant"; then rm -f "$grant"; pruned_grant=1; fi
    if valid_marker "$old_marker" && ! owned "$old_user" "$old_principal" "$old_marker"; then
      old_sudo="/etc/sudoers.d/hitchlet-$old_marker"
      if [ -f "$old_sudo" ] && [ ! -L "$old_sudo" ] &&
        [ "$(cat "$old_sudo")" = "$old_user ALL=(ALL) NOPASSWD: ALL" ]; then
        rm -f "$old_sudo"
      fi
    fi
  done <<HITCHLET_RETIRED_KEYS
$history
HITCHLET_RETIRED_KEYS
}
restore_archived_account() {
  while IFS='|' read -r old_user old_platform old_principal old_marker old_key; do
    if [ "$old_platform" = "$platform" ] && owned "$old_user" "$old_principal" "$old_marker"; then
      username=$old_user
      marker=$old_marker
      save_account "$old_principal"
      return 0
    fi
  done <<HITCHLET_OWNERSHIP_HISTORY
$history
HITCHLET_OWNERSHIP_HISTORY
  return 1
}
find_marked_account() {
  if [ "$system" = Linux ]; then
    awk -F: '$1 ~ /^hitchlet(-[0-9]+)?$/ && $5 ~ /^Hitchlet-managed-/ {found=1} END {exit !found}' /etc/passwd
  else dscl . -list /Users RealName 2>/dev/null | grep -Eq '^hitchlet(-[0-9]+)?[[:space:]]+Hitchlet-managed-'; fi
}
choose_account() {
  username=
  marker=
  recorded_user=
  if [ -f "$manifest" ]; then
    recorded_user=$(field username)
    recorded_principal=$(field principal)
    recorded_marker=$(field marker)
    recorded_identity=$(field installation)
    if owned "$recorded_user" "$recorded_principal" "$recorded_marker"; then
      if [ "$recorded_identity" != "$identity" ]; then
        printf '%s\n' "The recorded managed account belongs to a different local installation identity." >&2
        exit 3
      fi
      username=$recorded_user
      marker=$recorded_marker
      return
    fi
    if [ "$recorded_identity" = "$identity" ] && valid_user "$recorded_user" && valid_marker "$recorded_marker" && [ -z "$recorded_principal" ]; then
      if [ -z "$(principal "$recorded_user")" ] || marker_matches "$recorded_user" "$recorded_marker"; then
        username=$recorded_user
        marker=$recorded_marker
        return
      fi
    fi
  fi
  if restore_archived_account; then return; fi
  if { [ -e "$state/managed-user" ] && [ -n "$(principal hitchlet)" ]; } ||
    { [ -z "$recorded_user" ] && find_marked_account; }; then
    printf '%s\n' "An existing Hitchlet account has no verifiable ownership record. Use the cleanup command to inspect it." >&2
    exit 3
  fi
  username=hitchlet
  next=2
  while id "$username" >/dev/null 2>&1; do username="hitchlet-$next"; next=$((next+1)); done
  marker=$(new_marker)
  save_account ""
}
clean_local_account() {
  if [ ! -f "$manifest" ] && ! restore_archived_account; then
    printf '%s\n' "Account ownership unconfirmed; preserved local accounts."
    return
  fi
  username=$(field username)
  marker=$(field marker)
  expected=$(field principal)
  if ! owned "$username" "$expected" "$marker"; then
    printf '%s\n' "Account ownership unconfirmed; preserved the current account."
    return
  fi
  if [ -n "$(find "$grants" -type f -name '*.pub' -print)" ]; then
    printf '%s\n' "Kept account because an SSH binding remains."
    return
  fi
  account_dir=$(account_home "$username")
  if grep -qv '^[[:space:]]*\(#.*\)\?$' "$account_dir/.ssh/authorized_keys" 2>/dev/null; then
    printf '%s\n' "Kept account because other SSH authorizations remain."
    return
  fi
  if [ "$system" = Linux ]; then
    # This unit and its password belong to the verified managed account.
    desktop_unit="hitchlet-vnc-$marker"
    desktop_state="$state/remote-desktop/$marker"
    if [ -d "$desktop_state" ]; then
      if [ -f "/etc/systemd/system/$desktop_unit.service" ]; then
        systemctl disable --now "$desktop_unit" || return 1
        rm -f "/etc/systemd/system/$desktop_unit.service"
        systemctl daemon-reload
      fi
      rm -f "/usr/local/lib/hitchlet/$desktop_unit" "$desktop_state/passwd" "$desktop_state/passwd.new"
      rmdir "$desktop_state"
    fi
  fi
  sudo_rule="/etc/sudoers.d/hitchlet-$marker"
  if [ -f "$sudo_rule" ]; then
    if [ ! -L "$sudo_rule" ] && [ "$(cat "$sudo_rule")" = "$username ALL=(ALL) NOPASSWD: ALL" ]; then
      rm -f "$sudo_rule"
    else
      printf '%s\n' "Kept account because its privilege configuration has been changed."
      return
    fi
  fi
  if [ "$system" = Linux ]; then
    # Clear the managed account's lingering login session only after verifying
    # its identity and confirming there are no other SSH grants.
    if [ "$automatic_cleanup" = 1 ] && command -v loginctl >/dev/null 2>&1; then
      loginctl terminate-user "$expected" >/dev/null 2>&1 || :
      systemctl stop "user@$expected.service" >/dev/null 2>&1 || :
    fi
    if ! userdel "$username"; then
      printf '%s\n' "SSH authorization removed; the managed account remains for a later cleanup."
      return
    fi
  else dscl . -delete "/Users/$username"; fi
  rm -f "$manifest"
  printf '%s\n' "Removed managed account $username."
}

identity=$(stored_identity)
if [ -n "$cleanup_identity" ] && [ -n "$identity" ] && [ "$cleanup_identity" != "$identity" ]; then
  printf '%s\n' "This cleanup targets another installation. Preserved local accounts."
  exit 0
fi
if [ -z "$identity" ]; then identity=$cleanup_identity; fi
grant="$grants/$controller_id.pub"
enrollment_url="$origin/v1/host-enrollments"
post_linux() { wget -4 -qO - -T "$3" -t 1 --header='Content-Type: text/plain' --post-data="$2" "$enrollment_url/$1"; }
history="$cleanup_grants"
if [ -z "$history" ] && [ -n "$identity" ]; then history=$(retired_grants || :); fi
if [ -z "$history" ]; then printf '%s\n' "No retired SSH authorizations confirmed. Existing access was preserved."; exit 0; fi
prune_archived_grants
if [ "$pruned_grant" = 1 ] && [ "$system" = Linux ] && command -v ufw >/dev/null 2>&1; then
  rule=$(LC_ALL=C ufw status numbered | awk -v label="hitchlet:$controller_id" 'index($0,"# " label)>0 {if(match($0,/^[[:space:]]*\[[[:space:]]*[0-9]+\]/)){n=substr($0,RSTART,RLENGTH);gsub(/[^0-9]/,"",n);print n;exit}}')
  [ -z "$rule" ] || ufw --force delete "$rule"
fi
if [ ! -f "$manifest" ] || { [ "$(field username)" = "$expected_user" ] &&
  [ "$(field principal)" = "$expected_principal" ] && [ "$(field marker)" = "$expected_marker" ]; }; then
  clean_local_account
fi
while IFS='|' read -r old_user old_platform old_principal old_marker old_key; do
  if [ -f "$grant" ] && grep -Fxq "$old_key" "$grant"; then exit 4; fi
  if [ -n "$(principal "$old_user")" ]; then
    home=$(account_home "$old_user")
    case "$home" in /*) ;; *) exit 4 ;; esac
    [ ! -L "$home" ] && [ ! -L "$home/.ssh" ] && [ ! -L "$home/.ssh/authorized_keys" ] || exit 4
    if [ -f "$home/.ssh/authorized_keys" ] && grep -Fq "$old_key" "$home/.ssh/authorized_keys"; then exit 4; fi
  fi
done <<HITCHLET_VERIFY_KEYS
$history
HITCHLET_VERIFY_KEYS
if [ -n "$(principal "$expected_user")" ]; then printf '%s\n' HITCHLET_SSH_PRESERVED
else printf '%s\n' HITCHLET_SSH_COMPLETED; fi
