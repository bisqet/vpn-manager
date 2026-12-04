#!/usr/bin/env bash
# Simulates backbone v6/v4 failover without production hosts.
set -euo pipefail

ENTRY_NS=relay-entry
EXIT_NS=relay-exit
PORT=24680
ENTRY_V4=10.200.1.1
EXIT_V4=10.200.1.2
ENTRY_V6=fd00:1::1
EXIT_V6=fd00:1::2

cleanup() {
  ip netns del "$ENTRY_NS" 2>/dev/null || true
  ip netns del "$EXIT_NS" 2>/dev/null || true
}
trap cleanup EXIT

ip netns add "$ENTRY_NS"
ip netns add "$EXIT_NS"
ip link add veth-e type veth peer name veth-x
ip link set veth-e netns "$ENTRY_NS"
ip link set veth-x netns "$EXIT_NS"
ip -n "$ENTRY_NS" addr add "$ENTRY_V4/24" dev veth-e
ip -n "$EXIT_NS" addr add "$EXIT_V4/24" dev veth-x
ip -n "$ENTRY_NS" link set veth-e up
ip -n "$EXIT_NS" link set veth-x up
ip -n "$ENTRY_NS" addr add "$ENTRY_V6/64" dev veth-e
ip -n "$EXIT_NS" addr add "$EXIT_V6/64" dev veth-x

ip netns exec "$ENTRY_NS" bash -c "while true; do nc -l -p $PORT -s $ENTRY_V4 >/dev/null; done" &
NC_PID=$!

probe() {
  local host=$1
  local ok=0
  for _ in 1 2 3; do
    if timeout 1 bash -c "echo >/dev/tcp/$host/$PORT" 2>/dev/null; then ok=$((ok + 1)); fi
  done
  [ "$ok" -ge 2 ]
}

active=v6
echo "initial: v6 healthy=$(probe $ENTRY_V6) v4 healthy=$(probe $ENTRY_V4)"

echo "Blackhole entry v4 TCP (ICMP/v6 still up)..."
ip netns exec "$ENTRY_NS" iptables -A INPUT -p tcp --dport "$PORT" -d "$ENTRY_V4" -j DROP

bad=0
for round in $(seq 1 5); do
  cur=$active
  other=v4; [ "$cur" = v4 ] && other=v6
  host=$ENTRY_V6; [ "$cur" = v4 ] && host=$ENTRY_V4
  if probe "$host"; then
    bad=0
  else
    bad=$((bad + 1))
    echo "round $round: $cur failed ($bad/2)"
    if [ "$bad" -ge 2 ]; then
      oh=$ENTRY_V4; [ "$other" = v6 ] && oh=$ENTRY_V6
      if probe "$oh"; then
        active=$other
        echo ">>> switched to $active"
        bad=0
      fi
    fi
  fi
  sleep 1
done

echo "Restore entry v4..."
ip netns exec "$ENTRY_NS" iptables -D INPUT -p tcp --dport "$PORT" -d "$ENTRY_V4" -j DROP

good6=0
for round in $(seq 1 12); do
  if [ "$active" = v4 ]; then
    if probe "$ENTRY_V6"; then good6=$((good6 + 1)); else good6=0; fi
    if [ "$good6" -ge 10 ]; then
      active=v6
      echo ">>> fail-back to v6 after $good6 good probes"
      good6=0
    fi
  fi
  sleep 1
done

kill "$NC_PID" 2>/dev/null || true
echo "done active=$active"