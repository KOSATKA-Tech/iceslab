#!/bin/sh
set -eu
rule() { /usr/sbin/iptables -w 5 -t nat "$1" OUTPUT -p tcp -d "$ip" --dport "$port" -m comment --comment kosatka-auto-sealed-route -j DNAT --to-destination "10.77.0.13:$private"; }
source_rule() { /usr/sbin/iptables -w 5 -t nat "$1" POSTROUTING -o mgmt -p tcp -d 10.77.0.13 --dport "$private" -m conntrack --ctorigdst "$ip" --ctorigdstport "$port" -m comment --comment kosatka-auto-sealed-route -j SNAT --to-source 10.77.0.1; }
for entry in 62.133.63.41:01 62.133.61.239:02; do
 ip=${entry%:*}
 n=${entry##*:}
 port=240$n
 private=$((24610+n))
 case "$1" in
 start) source_rule -C 2>/dev/null || source_rule -I; rule -C 2>/dev/null || rule -I ;;
 stop) if rule -C 2>/dev/null; then rule -D; fi; if source_rule -C 2>/dev/null; then source_rule -D; fi ;;
 *) exit 2 ;;
 esac
done
