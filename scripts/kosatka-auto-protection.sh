#!/bin/sh
# The existing Moscow -> Riga WireGuard and the new Riga -> exit WireGuard
# cover the private legs. Guards apply only to Auto's inter-server TCP ports.
set -eu

role=${1:-}
operation=${2:-}
case "$role:$operation" in
  moscow:start|moscow:stop|riga:start|riga:stop) ;;
  *) exit 2 ;;
esac

change() {
    table=$1 chain=$2
    shift 2
    if [ "$operation" = start ]; then
        /usr/sbin/iptables -w 5 -t "$table" -C "$chain" "$@" 2>/dev/null ||
            /usr/sbin/iptables -w 5 -t "$table" -I "$chain" "$@"
    elif /usr/sbin/iptables -w 5 -t "$table" -C "$chain" "$@" 2>/dev/null; then
        /usr/sbin/iptables -w 5 -t "$table" -D "$chain" "$@"
    fi
}

guard_public() {
    change filter OUTPUT -p tcp -d "$1" --dport "$2" -m conntrack --ctstate NEW \
        -m comment --comment kosatka-auto-protection -j REJECT --reject-with tcp-reset
}

if [ "$role" = moscow ]; then
    # Public Frankfurt is not an allowed backup until it has an encrypted path.
    guard_public 132.243.160.174 24000
    guard_public 62.133.63.41 24001
    guard_public 62.133.61.239 24002
    for port in 24611 24612; do
        # OUTPUT still sees the route chosen before DNAT. Check the actual
        # outgoing interface in POSTROUTING after the next-hop lookup.
        change mangle POSTROUTING ! -o mgmt -p tcp -d 10.77.0.13 --dport "$port" \
            -m comment --comment kosatka-auto-protection -j DROP
    done
    exit 0
fi

# A private target must never be reached via the default public interface.
change filter OUTPUT ! -o kosatka-edge -p tcp -d 10.76.242.2 --dport 24001 \
    -m comment --comment kosatka-auto-protection -j REJECT --reject-with tcp-reset
change filter OUTPUT ! -o kosatka-edge -p tcp -d 10.76.242.3 --dport 24002 \
    -m comment --comment kosatka-auto-protection -j REJECT --reject-with tcp-reset
