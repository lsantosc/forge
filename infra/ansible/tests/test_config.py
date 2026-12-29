import configparser
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def unit(name):
    parser = configparser.ConfigParser(interpolation=None, strict=False)
    parser.read(ROOT / 'files' / name)
    return parser


class ConfigurationTest(unittest.TestCase):
    def test_docker_defaults(self):
        config = json.loads((ROOT / 'files' / 'daemon.json').read_text())
        self.assertEqual(config['log-driver'], 'json-file')
        self.assertEqual(config['log-opts'], {'max-size': '10m', 'max-file': '3'})
        self.assertTrue(config['iptables'])
        self.assertTrue(config['ip6tables'])
        self.assertNotIn('hosts', config)

    def test_firewall_boot_dependency(self):
        dependencies = unit('firewall-required.conf')['Unit']
        self.assertEqual(dependencies['Requires'], 'forge-firewall.service')
        self.assertEqual(dependencies['After'], 'forge-firewall.service')
        before = unit('forge-firewall.service')['Unit']['Before'].split()
        for service in ['ssh.socket', 'ssh.service', 'tailscaled.service', 'docker.socket', 'docker.service']:
            self.assertIn(service, before)

    def test_timer_is_five_minutes(self):
        timer = unit('forge-host-health.timer')['Timer']
        self.assertEqual(timer['OnBootSec'], '5min')
        self.assertEqual(timer['OnUnitActiveSec'], '5min')
        self.assertEqual(timer['Unit'], 'forge-host-health.service')


if __name__ == '__main__':
    unittest.main()
