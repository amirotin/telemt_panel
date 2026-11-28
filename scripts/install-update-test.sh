#!/bin/sh
# Isolated transaction tests: no host services, users, firewall or network.
# shellcheck disable=SC2034,SC2317,SC2329
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT INT TERM
REAL_INSTALL=$(command -v install)
REAL_CP=$(command -v cp)
export REAL_INSTALL REAL_CP
for scenario in success custom entware-custom entware-auto archived-settings fail rollback-fail rollback-low-space copy-fail old-candidate fifo-config missing-service service-mismatch dry no-start; do
  dir="$TMP/$scenario"
  mkdir -p "$dir/bin" "$dir/tools"
  printf 'original binary\n' >"$dir/bin/telemt-panel"
  chmod 0751 "$dir/bin/telemt-panel"
  printf 'private-config-value\n' >"$dir/config.toml"
  if [ "$scenario" = fifo-config ]; then rm "$dir/config.toml"; mkfifo "$dir/config.toml"; fi
  printf 'ExecStart=%s --config %s\n' "$dir/bin/telemt-panel" "$dir/config.toml" >"$dir/service"
  case "$scenario" in
    missing-service) rm "$dir/service" ;;
    service-mismatch) printf 'ExecStart=%s --config %s\n' "$dir/bin/telemt-panel" "$dir/other.toml" >"$dir/service" ;;
  esac
  printf '{"panel_binary_path":"%s","panel_service":"testpanel","telemt_service":"telemt","service_manager":"systemd","store_driver":"memory","listen":"127.0.0.1:8080","tls_mode":"http"}\n' "$dir/bin/telemt-panel" >"$dir/report.json"
  if [ "$scenario" = custom ] || [ "$scenario" = entware-custom ]; then
    printf '{"panel_binary_path":"%s","panel_service":"custom-panel","telemt_service":"custom-telemt","service_manager":"custom","store_driver":"memory","listen":"127.0.0.1:8080","tls_mode":"http"}\n' "$dir/bin/telemt-panel" >"$dir/report.json"
  elif [ "$scenario" = entware-auto ]; then
    printf '{"panel_binary_path":"%s","panel_service":"S99telemt-panel","telemt_service":"S99telemt","service_manager":"auto","store_driver":"memory","listen":"127.0.0.1:8080","tls_mode":"http"}\n' "$dir/bin/telemt-panel" >"$dir/report.json"
  fi
  if [ "$scenario" = archived-settings ]; then
    printf '{"panel_binary_path":"%s","panel_service":"testpanel","store_driver":"memory","listen":"127.0.0.1:8080","tls_mode":"http","warnings":["user_defaults_not_applied","release_limits_not_applied"]}\n' "$dir/bin/telemt-panel" >"$dir/report.json"
  fi
  cat >"$dir/candidate" <<'EOF'
#!/bin/sh
if [ "$TEST_SCENARIO" = old-candidate ]; then
  if [ -f config.toml ]; then printf 'unexpected startup\n' >"$TEST_DIR/unintended-start"; fi
  exit 1
fi
case "$1 $2" in
  "version ") printf 'telemt-panel 1.0.0 (full: memory)\n' ;;
  "config inspect") cat "$TEST_DIR/report.json" ;;
  "tls fingerprint") printf '%064d\n' 0 ;;
  "tls check")
    case "$*" in
      *--expect-fingerprint*) [ "$TEST_SCENARIO" != rollback-fail ] ;;
      *) [ "$TEST_SCENARIO" != fail ] && [ "$TEST_SCENARIO" != rollback-fail ] && [ "$TEST_SCENARIO" != rollback-low-space ] ;;
    esac ;;
  "service restart") printf '%s\n' "$*" >>"$TEST_DIR/service-calls" ;;
  *) exit 1 ;;
esac
EOF
cat >"$dir/tools/systemctl" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$TEST_DIR/service-calls"
[ "$TEST_SCENARIO" != custom ] || [ "$1" != is-active ]
EOF
  cat >"$dir/tools/install" <<'EOF'
#!/bin/sh
[ "$TEST_SCENARIO" != copy-fail ] || exit 1
exec "$REAL_INSTALL" "$@"
EOF
  cat >"$dir/tools/cp" <<'EOF'
#!/bin/sh
case "$TEST_SCENARIO:$*" in
  rollback-low-space:*".telemt-panel-restore."*|rollback-low-space:*"/restore") exit 1 ;;
esac
exec "$REAL_CP" "$@"
EOF
  chmod 0755 "$dir/candidate" "$dir/tools/systemctl" "$dir/tools/install" "$dir/tools/cp"
  export TEST_DIR="$dir" TEST_SCENARIO="$scenario"
  if (
    # shellcheck disable=SC2034
    TP_SOURCED=1
    # shellcheck disable=SC1091
    . "$HERE/../install.sh"
    cd "$TEST_DIR"
    # shellcheck disable=SC2034
    L=en; COLOR=0; C_DIM=""; C_RESET=""; C_GREEN=""; C_YELLOW=""; C_RED=""
    # shellcheck disable=SC2034
    INIT=systemd; BUILD_VARIANT=full; ASSUME_YES=1; SUDO=""
    case "$TEST_SCENARIO" in entware-*) INIT=entware ;; esac
    CONFIG_FILE="$TEST_DIR/config.toml"; BINARY_FILE="$TEST_DIR/candidate"
    PATH="$TEST_DIR/tools:$PATH"
    case "$TEST_SCENARIO" in dry) DRY_RUN=1 ;; no-start) NO_START=1 ;; esac
    apply_layout_from_answers() { BIN_DIR="$TEST_DIR/bin"; SERVICE_FILE="$TEST_DIR/service"; }
    # The custom argv and destination come from the administrator's config.
    if [ "$TEST_SCENARIO" = custom ] || [ "$TEST_SCENARIO" = entware-custom ]; then
      reinstall_trusted_file() { [ "$1" = "$CONFIG_FILE" ] && [ -f "$1" ]; }
    fi
    configure_firewall() { exit 91; }
    create_user() { exit 92; }
    install_service() { exit 93; }
    install_sudoers() { exit 94; }
    do_update_existing
  ) >"$dir/output" 2>&1; then result=0; else result=$?; fi
  case "$scenario" in
    fail|rollback-fail|rollback-low-space|copy-fail|old-candidate|fifo-config|entware-auto|missing-service|service-mismatch)
      [ "$result" != 0 ] || { cat "$dir/output"; exit 1; }
      [ "$(cat "$dir/bin/telemt-panel")" = "original binary" ]
      [ "$(stat -c %a "$dir/bin/telemt-panel")" = 751 ]
      case "$scenario" in
        fail|copy-fail|rollback-low-space)
          grep -q 'Previous panel response restored' "$dir/output"
          cmp "$dir/bin/telemt-panel" "$dir"/bin/.telemt-panel-backup.*/binary ;;
        rollback-fail) grep -q 'Automatic recovery failed' "$dir/output" ;;
        old-candidate|fifo-config) [ ! -e "$dir/unintended-start" ] && [ ! -e "$dir/service-calls" ] ;;
        missing-service|service-mismatch)
          [ ! -e "$dir/service-calls" ]
          if [ "$scenario" = missing-service ]; then
            grep -Fq "find the panel service file at $dir/service" "$dir/output"
          else
            grep -Fq "$dir/service starts $dir/bin/telemt-panel with config $dir/config.toml" "$dir/output"
          fi || { cat "$dir/output"; exit 1; } ;;
        entware-auto)
          [ ! -e "$dir/service-calls" ]
          grep -q 'service_manager = "custom"' "$dir/output" ;;
      esac ;;
    dry)
      [ "$result" = 0 ] || { cat "$dir/output"; exit 1; }
      [ "$(cat "$dir/bin/telemt-panel")" = "original binary" ]
      [ ! -e "$dir/service-calls" ]
      [ "$(find "$dir/bin" -name '.telemt-panel-backup.*' | wc -l)" = 0 ] ;;
    *)
      [ "$result" = 0 ] || { cat "$dir/output"; exit 1; }
      cmp "$dir/candidate" "$dir/bin/telemt-panel"
      [ "$(stat -c %a "$dir/bin/telemt-panel")" = 755 ]
      if [ "$scenario" = no-start ]; then [ ! -e "$dir/service-calls" ]; fi ;;
  esac
  if [ "$scenario" = custom ] || [ "$scenario" = entware-custom ]; then
    grep -q "^service restart --target panel --config .*existing.toml$" "$dir/service-calls"
    if grep -q '^stop ' "$dir/service-calls"; then exit 1; fi
  fi
  if [ "$scenario" = fifo-config ]; then
    [ -p "$dir/config.toml" ]
  else
    [ "$(cat "$dir/config.toml")" = private-config-value ]
  fi
  if grep -q private-config-value "$dir/output"; then exit 1; fi
  if [ "$scenario" = archived-settings ]; then
    grep -q 'Old values are archived in panel state' "$dir/output"
  fi
  [ "$(find "$dir/bin" -name '.telemt-panel-new.*' -o -name '.telemt-panel-restore.*' | wc -l)" = 0 ]
  printf 'PASS installer transaction %s\n' "$scenario"
done

# Validate archive members without extracting paths or following links.
printf 'unchanged\n' >"$TMP/outside"
for scenario in valid symlink extra; do
  dir="$TMP/archive-$scenario"
  mkdir -p "$dir/payload"
  if [ "$scenario" = symlink ]; then
    ln -s "$TMP/outside" "$dir/payload/telemt-panel"
  else
    printf 'candidate bytes\n' >"$dir/payload/telemt-panel"
  fi
  if [ "$scenario" = extra ]; then
    printf 'extra\n' >"$dir/payload/extra"
    tar -czf "$dir/archive.tar.gz" -C "$dir/payload" telemt-panel extra
  else
    tar -czf "$dir/archive.tar.gz" -C "$dir/payload" telemt-panel
  fi
  sha256sum "$dir/archive.tar.gz" >"$dir/archive.sha256"
  if (
    TP_SOURCED=1
    # shellcheck disable=SC1091
    . "$HERE/../install.sh"
    L=en; COLOR=0; setup_colors
    BUILD_VARIANT=full; ARCH=x86_64; LIBC=gnu
    resolve_tag() { INSTALLED_TAG=v1.0.0; }
    download() {
      case "$1" in
        *.sha256) cp "$dir/archive.sha256" "$2" ;;
        *) cp "$dir/archive.tar.gz" "$2" ;;
      esac
    }
    fetch_release
    [ "$(cat "$STAGED_BIN")" = "candidate bytes" ] &&
      [ ! -e "${STAGED_BIN%/*}/$(release_asset_name)" ]
  ) >"$dir/output" 2>&1; then result=0; else result=$?; fi
  if [ "$scenario" = valid ]; then
    [ "$result" = 0 ] || { cat "$dir/output"; exit 1; }
  else
    [ "$result" != 0 ] || exit 1
  fi
  [ "$(cat "$TMP/outside")" = unchanged ]
  printf 'PASS archive %s\n' "$scenario"
done

# A failed browser URL can still yield the same published assets through the API.
for scenario in valid wrong-checksum; do
  if (
    TP_SOURCED=1
    # shellcheck disable=SC1091
    . "$HERE/../install.sh"
    INIT=procd; BUILD_VARIANT=lite; ARCH=x86_64; LIBC=musl; REQ_VERSION=v1.0.0-rc.4
    http_get() {
      [ "$1" = "https://api.github.com/repos/$REPO/releases/tags/$REQ_VERSION" ] || return 1
      printf '{}\n' >"$HTTP_BODY"; printf 200
    }
    jsonfilter() {
      case "$4" in
        *'linux-musl.tar.gz"].id') printf 101 ;;
        *'linux-musl.tar.gz.sha256"].id') printf 102 ;;
        *) return 1 ;;
      esac
    }
    download() {
      case "$1" in
        "https://github.com/"*) return 1 ;;
        "https://api.github.com/repos/$REPO/releases/assets/101")
          [ "$3 $4" = '--header Accept: application/octet-stream' ] || return 1
          cp "$TMP/archive-valid/archive.tar.gz" "$2" ;;
        "https://api.github.com/repos/$REPO/releases/assets/102")
          if [ "$scenario" = valid ]; then cp "$TMP/archive-valid/archive.sha256" "$2"; else printf 'bad\n' >"$2"; fi ;;
        *) return 1 ;;
      esac
    }
    fetch_release
    cmp "$STAGED_BIN" "$TMP/archive-valid/payload/telemt-panel"
  ) >"$TMP/api-fetch.log" 2>&1; then result=0; else result=$?; fi
  if [ "$scenario" = valid ]; then
    [ "$result" = 0 ] || { cat "$TMP/api-fetch.log"; exit 1; }
  else
    [ "$result" != 0 ] || exit 1
  fi
  printf 'PASS GitHub API download %s\n' "$scenario"
done
