import importlib.machinery
import importlib.util
import shutil
import unittest
from pathlib import Path

REPORT = Path(__file__).resolve().parents[1] / 'files' / 'forge-host-report'
loader = importlib.machinery.SourceFileLoader('host_report', str(REPORT))
spec = importlib.util.spec_from_loader(loader.name, loader)
report = importlib.util.module_from_spec(spec)
loader.exec_module(report)


class CapacityTest(unittest.TestCase):
    def test_exact_and_above_budget(self):
        for cpu, ram, disk in [(8, 32, 400), (9, 33, 500)]:
            result = report.capacity_report(cpu, ram * report.GB, disk * report.GB, 22 * report.GB)
            self.assertEqual(result['warnings'], {})
            self.assertEqual(result['observed_gb_decimal'], {'ram': ram, 'disk': disk})
            self.assertEqual(result['filesystem_free_bytes'], 22 * report.GB)

    def test_one_below_each_limit(self):
        result = report.capacity_report(7, 32 * report.GB - 1, 400 * report.GB - 1, 0)
        self.assertEqual(result['warnings'], {'vcpu': 1, 'ram_bytes': 1, 'disk_bytes': 1})
        self.assertEqual(result['expected'], {'vcpu': 8, 'ram_bytes': 32_000_000_000, 'disk_bytes': 400_000_000_000})


class HealthTest(unittest.TestCase):
    def snapshot(self, used, memory, services=None, reboot=False):
        return report.health_report(shutil._ntuple_diskusage(10000, used, 10000-used), 10000,
                                    memory, services or {'ssh': True, 'tailscale': True, 'docker': True}, reboot)

    def test_disk_and_memory_boundaries(self):
        self.assertEqual(self.snapshot(8499, 1000)['alerts'], [])
        self.assertEqual(self.snapshot(8500, 1000)['alerts'], ['disk'])
        self.assertEqual(self.snapshot(8499, 999)['alerts'], ['memory'])
        self.assertEqual(self.snapshot(8500, 999)['alerts'], ['disk', 'memory'])

    def test_services_and_reboot_required(self):
        result = self.snapshot(0, 10000, {'ssh': False, 'tailscale': False, 'docker': True}, True)
        self.assertEqual(result['alerts'], ['ssh', 'tailscale'])
        self.assertTrue(result['reboot_required'])
        self.assertEqual(result['services']['docker'], True)


if __name__ == '__main__':
    unittest.main()
