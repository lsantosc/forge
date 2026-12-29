#!/usr/bin/env python3
"""Run from an independent public or tailnet-denied probe, not on the target."""
import argparse
import ipaddress
import socket
import sys

parser = argparse.ArgumentParser()
parser.add_argument('address', type=ipaddress.ip_address)
parser.add_argument('--open', nargs='*', type=int, default=[])
parser.add_argument('--closed', nargs='*', type=int, default=[])
args = parser.parse_args()
errors = []
for expected, ports in [(True, args.open), (False, args.closed)]:
    for port in ports:
        try:
            with socket.create_connection((str(args.address), port), timeout=3):
                connected = True
        except OSError:
            connected = False
        if connected != expected:
            errors.append(port)
        print(f'{args.address}:{port} {"open" if connected else "closed"} expected={"open" if expected else "closed"}')
sys.exit(bool(errors))
