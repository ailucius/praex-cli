#!/usr/bin/env python3
"""The sandbox's network step (eval.py), run inside pasta's network namespace just before bwrap: blackhole every
address a run must not reach, then exec the rest of the command line.

usage: sandbox_net.py IP PREFIX... -- COMMAND...

IP is the iproute2 binary. Each PREFIX (eval.py passes the host's own addresses and the private, shared and
link-local ranges) becomes a blackhole route, and so do both halves of each connected route pasta copied from the
host (the host's LAN). A blackhole route is more specific than the default route, and the halves are more specific
than the connected route, so the public internet stays reachable through pasta while the host, its bridges (the
containers and VMs behind them) and every LAN address, the gateway included, have no route. The default route needs
the gateway only as its next hop, which a blackhole route for its address does not change. IPv6 prefixes are skipped
when the namespace has IPv6 switched off. If any route cannot be added, this prints one line and exits 2, and the
command does not run.
"""
import ipaddress, json, os, subprocess, sys


def fail(line):
    print(line, file=sys.stderr, flush=True)
    sys.exit(2)


def ip(binary, *args):
    """(exit code, stdout, or ip's last stderr line when it failed)"""
    p = subprocess.run([binary, *args], capture_output=True, text=True, stdin=subprocess.DEVNULL)
    if p.returncode:
        return p.returncode, ((p.stderr or p.stdout).strip().splitlines() or ["no message"])[-1]
    return 0, p.stdout


def ipv6_on():
    try:
        with open("/proc/sys/net/ipv6/conf/all/disable_ipv6") as f:
            return f.read().strip() == "0"
    except OSError:
        return False


def connected_halves(binary):
    """Both halves of each connected route (proto kernel) in the namespace's main table."""
    out = []
    for family in ("-4", "-6") if ipv6_on() else ("-4",):
        code, text = ip(binary, family, "-j", "route", "show", "proto", "kernel")
        if code:
            fail(f"could not read the sandbox network's routes: {text}")
        for route in json.loads(text or "[]"):
            net = ipaddress.ip_network(route["dst"], strict=False)
            if net.prefixlen < net.max_prefixlen:
                out += [str(half) for half in net.subnets(prefixlen_diff=1)]
    return out


def main(argv):
    if len(argv) < 2 or "--" not in argv[1:]:
        fail("usage: sandbox_net.py IP PREFIX... -- COMMAND...")
    binary, rest = argv[0], argv[1:]
    cut = rest.index("--")
    blocks, command = rest[:cut], rest[cut + 1:]
    if not command:
        fail("sandbox_net.py: no command after --")
    v6 = ipv6_on()
    for prefix in [*connected_halves(binary), *blocks]:
        if ":" in prefix and not v6:
            continue
        code, text = ip(binary, "route", "replace", "blackhole", prefix)
        if code:
            fail(f"could not block {prefix} in the sandbox network: {text}")
    try:
        os.execv(command[0], command)
    except OSError as e:
        fail(f"could not start {command[0]}: {e.strerror}")


if __name__ == "__main__":
    main(sys.argv[1:])
