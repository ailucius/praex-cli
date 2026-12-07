#!/usr/bin/env python3
"""The sandbox's network step (eval.py), run inside pasta's network namespace just before bwrap: keep every address
a run must not reach out of reach, in two layers, then exec the rest of the command line.

usage: sandbox_net.py IP NFT PREFIX... -- COMMAND...

IP and NFT are the iproute2 and nftables binaries. eval.py passes as PREFIXes the host's own addresses and the
private, shared and link-local ranges.

1. Firewall (nftables, table inet praex_sandbox, output hook): every packet the namespace sends, of any protocol and
   whatever its socket's options, is rejected when its destination is a PREFIX, a subnet the namespace is connected to
   (the host's LAN, which pasta copied, the gateway included), a multicast or broadcast address, or a loopback address
   (127.0.0.0/8, ::1) on any interface but lo. A TCP connect gets a reset, which is let through to the socket over lo,
   so it fails at once (ECONNREFUSED) instead of waiting out its timeout; other packets fail with EPERM. Allowed: the
   namespace's own loopback (127.0.0.0/8 and ::1, over lo only; the namespace's copy of the host's LAN address is
   refused like the host's), TCP resets over lo, and IPv6 neighbour discovery to link-local and link-scope multicast
   addresses (the gateway's next hop).
   This is the layer that holds: a socket bound to the interface (SO_BINDTODEVICE or IP_UNICAST_IF, no capability
   needed) skips the routing table, never the firewall; it would send even a loopback address out of the interface,
   to pasta.
2. Routes: each PREFIX and both halves of each connected route become blackhole routes, more specific than the
   default route and the connected route, so an ordinary socket gets no route to them, except the namespace's own
   copy of the host's LAN address, which the local table routes over lo (the firewall refuses it).

The default route stays, so the public internet is reachable through pasta; the gateway is only its next hop (ARP
or neighbour discovery), which neither layer touches. IPv6 routes are skipped when the namespace has IPv6 switched
off. If a rule or route cannot be added, this prints one line and exits 2, and the command does not run.
"""
import ipaddress, json, os, subprocess, sys

TABLE = "praex_sandbox"
EVERYONE = ["224.0.0.0/4", "255.255.255.255/32", "ff00::/8"]  # multicast and broadcast
# Loopback: accepted over lo only (the ruleset's first two rules: the run's own), so rejected on any other interface.
# A socket bound to the interface sends even these out of it, to pasta, toward the host's own localhost.
LOOPBACK = ["127.0.0.0/8", "::1/128"]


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
    """False when the namespace has no IPv6 (no such setting, or switched off); exits 2 when it cannot be read."""
    path = "/proc/sys/net/ipv6/conf/all/disable_ipv6"
    if not os.path.exists(path):
        return False
    try:
        with open(path) as f:
            return f.read().strip() == "0"
    except OSError as e:
        fail(f"could not tell whether the sandbox network has IPv6: {e.strerror}")


def connected(binary):
    """The subnets of the connected routes (proto kernel) in the namespace's main table."""
    out = []
    for family in ("-4", "-6") if ipv6_on() else ("-4",):
        code, text = ip(binary, family, "-j", "route", "show", "proto", "kernel")
        if code:
            fail(f"could not read the sandbox network's routes: {text}")
        out += [ipaddress.ip_network(route["dst"], strict=False) for route in json.loads(text or "[]")]
    return out


def ruleset(prefixes):
    """The nftables table: reject what the namespace sends to `prefixes` (collapsed per family, so no two overlap)."""
    nets = [ipaddress.ip_network(p, strict=False) for p in prefixes]
    lines = [f"table inet {TABLE} {{", "  chain out {", "    type filter hook output priority 0; policy accept;",
             '    oifname "lo" ip daddr 127.0.0.0/8 accept', '    oifname "lo" ip6 daddr ::1 accept',
             # the reset the reject below sends back goes to the namespace's own address over lo; without this the same
             # reject drops it and a blocked connect waits out its timeout. lo only delivers inside the namespace.
             '    oifname "lo" tcp flags rst accept',
             "    ip6 daddr { fe80::/10, ff02::/16 } icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-solicit } accept"]
    for family, version in (("ip", 4), ("ip6", 6)):
        found = list(ipaddress.collapse_addresses(n for n in nets if n.version == version))
        if found:
            elements = ", ".join(map(str, found))
            lines += [f"    {family} daddr {{ {elements} }} meta l4proto tcp reject with tcp reset",
                      f"    {family} daddr {{ {elements} }} reject"]
    return "\n".join([*lines, "  }", "}", ""])


def main(argv):
    if len(argv) < 3 or "--" not in argv[2:]:
        fail("usage: sandbox_net.py IP NFT PREFIX... -- COMMAND...")
    binary, nft, rest = argv[0], argv[1], argv[2:]
    cut = rest.index("--")
    blocks, command = rest[:cut], rest[cut + 1:]
    if not command:
        fail("sandbox_net.py: no command after --")
    v6 = ipv6_on()
    for prefix in blocks:
        try:
            ipaddress.ip_network(prefix, strict=False)
        except ValueError:
            fail(f"could not block {prefix} in the sandbox network: not an address or prefix")
    subnets = connected(binary)
    try:
        p = subprocess.run([nft, "-f", "-"], input=ruleset([*blocks, *map(str, subnets), *EVERYONE, *LOOPBACK]), capture_output=True, text=True)
    except OSError as e:
        fail(f"could not load the sandbox firewall: {e.strerror}")
    if p.returncode:
        said = (p.stderr or p.stdout).strip().splitlines() or ["no message"]
        fail("could not load the sandbox firewall: " + next((x.strip() for x in said if "Error" in x), said[-1].strip()))
    halves = [str(h) for net in subnets if net.prefixlen < net.max_prefixlen for h in net.subnets(prefixlen_diff=1)]
    for prefix in [*halves, *blocks]:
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
