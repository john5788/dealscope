#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Install Dealscope as a systemd service on Linux (design §4.3). Run it as root.
#
#   sh install.sh [options]
#
# From an extracted Linux release it installs that release. On its own (e.g. downloaded from the
# repository) it downloads the latest release for this machine and checks it against the
# release's SHA256SUMS first.
#
# What it does:
#   - creates the `dealscope` system user, and /opt/dealscope (its home folder) owned by it
#   - copies the executable and the reference files there, writes config.toml and an empty .env
#   - installs dealscope.service in /etc/systemd/system and enables it
#   - on a fresh install in a terminal, asks how Dealscope should be reachable (only this
#     machine, or one of its network addresses) unless the options below said, and asks for the
#     owner's password (`dealscope set-password`)
#   - with --public-url, --proxy or --listen, edits those lines of config.toml's [server] section
#   - starts (or restarts) Dealscope and checks /health
#
# Running it again is safe: it keeps the installed executable, config.toml, .env and data/, and
# refreshes the service file and any settings given. Upgrades go through `dealscope upgrade`.
set -eu

REPO=${DEALSCOPE_REPO:-john5788/dealscope}
PREFIX=/opt/dealscope
ACCOUNT=dealscope
UNIT=/etc/systemd/system/dealscope.service
REFERENCE_FILES="README.md LICENSE THIRD-PARTY-NOTICES.txt config.example.toml .env.example"

usage() {
	cat <<EOF
Install Dealscope as a systemd service in $PREFIX. Run it as root.

  sh install.sh [options]

Options:
  --public-url URL   The address people use, e.g. https://deals.example.com (config.toml's
                     public_url). Behind a reverse proxy, OAuth and invite links need it.
  --proxy IP[,IP]    Reverse proxies whose X-Forwarded-* headers are believed
                     (trusted_proxies), e.g. 127.0.0.1 for Caddy or Apache on this machine.
  --listen ADDR      Listen address (host), also added to trusted_hosts. Keep 127.0.0.1 with
                     a proxy on this machine; use this machine's LAN address to open it on
                     your network, or its tunnel address for a proxy on another machine.
  --version X.Y.Z    Download this release instead of the latest.
  --archive FILE     Install from this release archive instead of downloading one.
  --no-start         Install and enable the service, but don't start it.
  -h, --help         Show this help.
EOF
}

say() { printf '%s\n' "$*"; }
die() {
	printf 'install.sh: %s\n' "$*" >&2
	exit 1
}

public_url=
proxies=
listen=
trust=
version=
archive=
start=1
while [ $# -gt 0 ]; do
	case $1 in
	--public-url | --proxy | --listen | --version | --archive)
		[ $# -ge 2 ] || die "$1 needs a value"
		case $1 in
		--public-url) public_url=$2 ;;
		--proxy) proxies=$2 ;;
		--listen) listen=$2 ;;
		--version) version=${2#v} ;;
		--archive) archive=$2 ;;
		esac
		shift 2
		;;
	--no-start)
		start=0
		shift
		;;
	-h | --help)
		usage
		exit 0
		;;
	*) die "unknown option $1 (see --help)" ;;
	esac
done

# The values go into config.toml through sed: allow only what addresses are made of.
case $public_url in
"" | http://* | https://*) ;;
*) die "--public-url must start with https:// (or http://)" ;;
esac
case $public_url in *[!A-Za-z0-9.:/_-]*) die "--public-url has characters an address can't have" ;; esac
case $proxies in *[!0-9A-Fa-f.:/,\ ]*) die "--proxy takes IP addresses separated by commas" ;; esac
case $listen in *[!0-9A-Za-z.:-]*) die "--listen takes one address, e.g. 127.0.0.1 or 192.168.1.20" ;; esac

[ "$(id -u)" -eq 0 ] || die "run it as root: sudo sh install.sh, or su - first"
[ -d /run/systemd/system ] || die "this machine doesn't run systemd"
[ -z "$archive" ] || [ -f "$archive" ] || die "no such archive: $archive"

have() { command -v "$1" >/dev/null 2>&1; }
# Whether a person is at a terminal to answer questions (also under `curl … | sh`).
interactive() { (exec </dev/tty) 2>/dev/null; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM

platform() {
	case $(uname -m) in
	x86_64 | amd64)
		if [ -e /lib/ld-musl-x86_64.so.1 ]; then echo linux-x64-musl; else echo linux-x64; fi
		;;
	aarch64 | arm64) echo linux-arm64 ;;
	*) die "there's no Dealscope build for $(uname -m), only for x86_64 and arm64" ;;
	esac
}

need_curl() {
	have curl && return 0
	have apt-get || die "curl is needed to download Dealscope: install it and run this again"
	say "Installing curl …"
	apt-get update -qq
	DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates >/dev/null
}

fetch() { curl -fsSL --proto '=https' --tlsv1.2 -o "$2" "$1"; }

# Where the release to install is: next to this script, in --archive, or downloaded.
here=$(cd "$(dirname "$0")" && pwd)
plat=$(platform)
if [ -z "$archive" ] && [ -x "$here/dealscope" ] && [ -f "$here/config.example.toml" ]; then
	src=$here
else
	if [ -z "$archive" ]; then
		need_curl
		tag=$version
		if [ -z "$tag" ]; then
			tag=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" |
				sed -n 's/^ *"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)
			[ -n "$tag" ] || die "couldn't find the latest release of $REPO"
		fi
		name="dealscope-${tag#v}-$plat.tar.gz"
		say "Downloading $name …"
		fetch "https://github.com/$REPO/releases/download/$tag/$name" "$tmp/$name" ||
			die "couldn't download $name from release $tag"
		fetch "https://github.com/$REPO/releases/download/$tag/SHA256SUMS" "$tmp/SHA256SUMS" ||
			die "couldn't download release $tag's SHA256SUMS"
		(cd "$tmp" && grep -F "  $name" SHA256SUMS | sha256sum -c --quiet - >/dev/null 2>&1) ||
			die "$name doesn't match its checksum; nothing was installed"
		say "Checksum OK."
		archive=$tmp/$name
	fi
	mkdir "$tmp/release"
	tar -xzf "$archive" -C "$tmp/release" || die "can't read $archive"
	src=$(find "$tmp/release" -mindepth 1 -maxdepth 1 -type d | head -n 1)
	if [ -z "$src" ] || [ ! -x "$src/dealscope" ]; then
		die "$archive isn't a Dealscope release archive"
	fi
fi

if [ -f "$src/dealscope.service" ]; then
	unit_src=$src/dealscope.service
elif [ -f "$here/dealscope.service" ]; then
	unit_src=$here/dealscope.service
else
	die "this release has no dealscope.service; use a newer one"
fi

# A build for the wrong machine, or an x86_64 VM whose CPU type hides AVX2, fails here rather
# than in a restart loop.
if ! out=$("$src/dealscope" --version 2>&1); then
	hint=
	case $plat in
	linux-x64*)
		grep -qw avx2 /proc/cpuinfo ||
			hint=" This CPU, as the machine shows it, lacks AVX2, which the x86_64 build needs. On a VM, set the CPU type to host (or x86-64-v3) and try again."
		;;
	esac
	die "the Dealscope executable doesn't run here: $out$hint"
fi
release_version=$(printf '%s' "$out" | awk '{print $2}')

# Whether version $1 is newer than $2 (x.y.z, or a beta of one, x.y.z-beta.n, which comes before
# x.y.z).
newer() {
	awk -v a="$1" -v b="$2" 'BEGIN {
		split(a, x, "-beta."); split(b, y, "-beta.")
		split(x[1], xc, "."); split(y[1], yc, ".")
		for (i = 1; i <= 3; i++) if (xc[i] + 0 != yc[i] + 0) exit !(xc[i] + 0 > yc[i] + 0)
		if (x[2] == "" && y[2] == "") exit 1
		if (x[2] == "") exit 0
		if (y[2] == "") exit 1
		exit !(x[2] + 0 > y[2] + 0)
	}'
}

if ! id "$ACCOUNT" >/dev/null 2>&1; then
	useradd --system --home-dir "$PREFIX" --no-create-home --shell /usr/sbin/nologin "$ACCOUNT"
	say "Created the $ACCOUNT system user."
fi

fresh=1
[ -e "$PREFIX/data/dealscope.db" ] && fresh=0

# How people reach it, asked on a fresh install in a terminal unless the options already said.
# Only this machine is the default: it's what a reverse proxy here needs, and the safe choice.
ask_listen() {
	addrs=$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | head -n 5)
	say ""
	say "How should Dealscope be reachable?"
	say "  1) Only on this machine (127.0.0.1): for a reverse proxy here, or an SSH tunnel"
	n=1
	for a in $addrs; do
		n=$((n + 1))
		say "  $n) On your network at $a (plain http), and on this machine"
	done
	other=$((n + 1))
	say "  $other) Another address"
	while :; do
		printf 'Choice [1]: '
		read -r choice </dev/tty || choice=1
		case ${choice:-1} in
		1)
			listen=
			return 0
			;;
		"$other")
			printf 'Address to listen on: '
			read -r listen </dev/tty || listen=
			case $listen in
			"" | *[!0-9A-Za-z.:-]*) say "That isn't an address." ;;
			*) return 0 ;;
			esac
			;;
		*[!0-9]*) say "Type one of the numbers." ;;
		*)
			if [ "$choice" -ge 2 ] && [ "$choice" -le "$n" ]; then
				# All addresses, so 127.0.0.1 keeps answering too (a proxy added here later, curl);
				# the host check answers only under trusted names: this address and localhost.
				listen=0.0.0.0
				trust=$(printf '%s\n' "$addrs" | sed -n "$((choice - 1))p")
				return 0
			fi
			say "Type one of the numbers."
			;;
		esac
	done
}
mkdir -p "$PREFIX"
# Installed means the executable is there. It's kept: upgrades go through `dealscope upgrade`,
# which checks the download and never downgrades.
if [ -x "$PREFIX/dealscope" ]; then
	installed=$("$PREFIX/dealscope" --version 2>&1) || installed="dealscope ? (it doesn't run)"
	installed_version=$(printf '%s' "$installed" | awk '{print $2}')
	say "Dealscope is already installed in $PREFIX ($installed); keeping it."
	if newer "$release_version" "$installed_version"; then
		say ""
		say "Warning: dealscope $release_version is available, and this keeps $installed_version. To upgrade:"
		say "  runuser -u $ACCOUNT -- $PREFIX/dealscope upgrade && systemctl restart dealscope"
		say ""
	fi
else
	say "Installing $out"
	install -m 755 "$src/dealscope" "$PREFIX/dealscope"
	for f in $REFERENCE_FILES; do
		if [ -f "$src/$f" ]; then install -m 644 "$src/$f" "$PREFIX/$f"; fi
	done
fi
cfg=$PREFIX/config.toml
if [ ! -f "$cfg" ]; then install -m 644 "$src/config.example.toml" "$cfg"; fi
if [ ! -f "$PREFIX/.env" ]; then install -m 600 "$src/.env.example" "$PREFIX/.env"; fi

# Edit one [server] line of config.toml, commented out or not.
set_server() {
	if grep -q "^$1 = " "$cfg"; then
		sed -i "s|^$1 = .*|$1 = $2|" "$cfg"
	elif grep -q "^# $1 = " "$cfg"; then
		sed -i "s|^# $1 = .*|$1 = $2|" "$cfg"
	else
		die "config.toml has no $1 line; set it by hand in its [server] section"
	fi
	say "config.toml: $1 = $2"
}
# A listen address other than loopback is how people will reach Dealscope directly, so its Host
# header must be trusted too. 0.0.0.0 answers under any of the machine's addresses: those are
# for the owner to list.
add_trusted_host() {
	if grep '^trusted_hosts = ' "$cfg" | grep -qF "\"$1\""; then return 0; fi
	if grep -q '^trusted_hosts = \[ *\]' "$cfg"; then
		sed -i "s|^trusted_hosts = .*|trusted_hosts = [\"$1\"]|" "$cfg"
	elif grep -q '^trusted_hosts = \[.*\]' "$cfg"; then
		sed -i "s|^trusted_hosts = \[\(.*\)\]|trusted_hosts = [\1, \"$1\"]|" "$cfg"
	else
		die "config.toml has no trusted_hosts line; add $1 to it by hand in its [server] section"
	fi
	say "config.toml: trusted_hosts += \"$1\""
}
if [ "$fresh" = 1 ] && [ -z "$listen$proxies$public_url" ] && interactive; then ask_listen; fi
if [ -n "$listen" ]; then
	set_server host "\"$listen\""
	case $listen in
	127.* | localhost | ::1) ;;
	0.0.0.0 | ::)
		if [ -n "$trust" ]; then
			add_trusted_host "$trust"
		else
			say "Note: with $listen, add the names and addresses people use to trusted_hosts in config.toml."
		fi
		;;
	*:*) add_trusted_host "[$listen]" ;;
	*) add_trusted_host "$listen" ;;
	esac
fi
if [ -n "$proxies" ]; then
	list=$(printf '%s' "$proxies" | tr -d ' ' | sed 's/,,*/,/g; s/^,//; s/,$//; s/,/", "/g')
	set_server trusted_proxies "[\"$list\"]"
fi
if [ -n "$public_url" ]; then set_server public_url "\"${public_url%/}\""; fi

chown -R "$ACCOUNT:$ACCOUNT" "$PREFIX"

install -m 644 "$unit_src" "$UNIT"
systemctl daemon-reload
systemctl enable dealscope >/dev/null 2>&1
say "Installed $UNIT and enabled it."

# The password comes before the first start: Dealscope refuses to start reachable from other
# machines without one. Asked only in a terminal; run as the dealscope user, so the database it
# creates belongs to it.
password_set=0
if [ "$fresh" = 0 ]; then
	password_set=1
elif interactive; then
	say ""
	say "Choose the owner's username and password: the account you'll sign in with."
	if runuser -u "$ACCOUNT" -- "$PREFIX/dealscope" set-password --home "$PREFIX" </dev/tty; then
		password_set=1
	else
		say "The password wasn't set."
	fi
fi

port=$(sed -n 's/^port = \([0-9][0-9]*\).*/\1/p' "$cfg" | head -n 1)
host=$(sed -n 's/^host = "\([^"]*\)".*/\1/p' "$cfg" | head -n 1)
local_only=0
case $host in
127.0.0.1 | localhost | ::1)
	if grep -q '^trusted_proxies = \[\]' "$cfg" && ! grep -q '^public_url = ' "$cfg"; then
		local_only=1
	fi
	;;
esac

set_password_cmd="runuser -u $ACCOUNT -- $PREFIX/dealscope set-password --home $PREFIX"
if [ "$start" = 1 ] && [ "$password_set" = 0 ] && [ "$local_only" = 0 ]; then
	start=0
	say ""
	say "Not starting Dealscope: it's set up to be reachable from other machines, and the owner"
	say "has no password yet. Set one, then start it:"
	say "  $set_password_cmd"
	say "  systemctl start dealscope"
fi

if [ "$start" = 1 ]; then
	systemctl restart dealscope
	case $host in
	"" | 0.0.0.0 | :: | "[::]") addr=127.0.0.1 ;;
	*:*) addr="[$host]" ;;
	*) addr=$host ;;
	esac
	url="http://$addr:${port:-8780}/health"
	tries=0
	while :; do
		if have curl; then
			curl -fsS -H 'Host: localhost' "$url" >/dev/null 2>&1 && break
		elif [ "$tries" -ge 6 ]; then
			systemctl is-active --quiet dealscope && break
		fi
		tries=$((tries + 1))
		if [ "$tries" -ge 30 ] || systemctl is-failed --quiet dealscope; then
			journalctl -u dealscope -n 30 --no-pager >&2 || true
			die "Dealscope didn't start; its log above says why"
		fi
		sleep 1
	done
	say ""
	case $host in
	0.0.0.0 | ::) where="all of this machine's addresses, port ${port:-8780}" ;;
	*) where="${host:-127.0.0.1}:${port:-8780}" ;;
	esac
	say "Dealscope is running, listening on $where."
fi

say ""
say "Files:    $PREFIX (config.toml, .env, data/, logs/)"
say "Log:      journalctl -u dealscope -f"
say "Upgrade:  runuser -u $ACCOUNT -- $PREFIX/dealscope upgrade && systemctl restart dealscope"
say "Password: $set_password_cmd"
say "eBay:     put your keys in $PREFIX/.env, then systemctl restart dealscope"
if [ "$local_only" = 1 ]; then
	lan=$(hostname -I 2>/dev/null | awk '{print $1}')
	[ -n "$lan" ] || lan="<this machine's address>"
	say ""
	say "It listens on ${host:-127.0.0.1} only, so other machines can't reach it yet:"
	say "  - On your own network, over plain http: sh install.sh --listen $lan"
	say "    then open http://$lan:${port:-8780}"
	say "  - From anywhere, and for AI assistants that connect from their maker's servers: put"
	say "    HTTPS in front of it (Caddyfile.example or apache.conf.example in the repository's"
	say "    deploy/ folder), then run this again with --proxy and --public-url."
	say "The README's \"Running it on a server\" section has the details."
fi
