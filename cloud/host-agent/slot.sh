#!/bin/bash
# Add a fresh point-to-point namespace. No default route or forwarding.
set -euo pipefail
[[ $1 =~ ^[1-9][0-9]{0,2}$ && $1 -le 254 ]]
ns=vein-cloud-$1
ip netns add "$ns"
ip link add "vc$1" type veth peer name eth0 netns "$ns"
ip address add "10.77.$1.1/30" dev "vc$1"
ip -n "$ns" address add "10.77.$1.2/30" dev eth0
ip netns exec "$ns" nft -f - <<RULES
table inet vein {
 chain output {
  type filter hook output priority 0; policy drop;
  ct state established,related accept
  ip daddr 10.77.$1.1 tcp dport { 9090, 9092 } accept
 }
}
RULES
ip link set "vc$1" up
ip -n "$ns" link set eth0 up
