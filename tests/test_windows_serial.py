"""uVM COM-provider tests. Project license not yet selected.

All device creation and Windows registry calls are mocked. These tests never
install a driver, open a real COM port, or modify the host configuration.
"""

from contextlib import ExitStack
import importlib.util
import io
from pathlib import Path
import subprocess
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("uvm_windows_serial_tests", ROOT / "platforms" / "desktop" / "windows_serial.py")
windows = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(windows)
CLI_SPEC = importlib.util.spec_from_file_location("uvm_serial_ports_cli_tests", ROOT / "tools" / "serial_ports.py")
cli = importlib.util.module_from_spec(CLI_SPEC)
CLI_SPEC.loader.exec_module(cli)

PAIR_LIST = "CNCA0 PortName=COM11\nCNCB0 PortName=COM12\n"
PAIR = {"simulator": "COM11", "monitor": "COM12", "provider": "com0com"}


class DiscoveryTests(unittest.TestCase):
    def test_parse_direct_and_ports_class_names(self):
        text = """CNCA2 PortName=COM#,RealPortName=COM25,EmuBR=yes
CNCB2 PortName=COM#,RealPortName=COM26
CNCA0 PortName=COM11
CNCB0 PortName=com12
"""
        self.assertEqual(windows.parse_com0com_pairs(text), [PAIR, {"simulator": "COM25", "monitor": "COM26", "provider": "com0com"}])

    def test_never_infer_pairs_from_adjacent_real_ports(self):
        self.assertEqual(windows.parse_com0com_pairs("USB COM11\nBluetooth COM12\nCNCA0 PortName=COM11\nCNCB1 PortName=COM12"), [])

    def test_incomplete_invalid_or_ambiguous_pairs_are_omitted(self):
        cases = [
            "CNCA0 PortName=COM11",
            "CNCA0 PortName=COM11\nCNCB0 PortName=COM11",
            "CNCA0 PortName=COM#\nCNCB0 PortName=COM12",
            "CNCA0 PortName=COM0\nCNCB0 PortName=COM12",
            PAIR_LIST + "CNCA0 PortName=COM13",
            "CNCA0 PortName=COM11,PortName=COM13\nCNCB0 PortName=COM12",
            PAIR_LIST + "CNCA1 PortName=COM11\nCNCB1 PortName=COM14",
        ]
        for text in cases:
            with self.subTest(text=text):
                self.assertEqual(windows.parse_com0com_pairs(text), [])

    def test_requires_both_endpoints_to_be_active(self):
        with mock.patch.object(windows, "HOST_OS", "nt"), mock.patch.object(windows, "find_com0com_setupc", return_value="installed/setupc.exe"), mock.patch.object(windows, "_run_setupc", return_value=PAIR_LIST), mock.patch.object(windows, "list_windows_ports") as ports:
            ports.return_value = [{"port": "COM11"}, {"port": "COM36"}]
            self.assertEqual(windows.list_windows_pairs(), [])
            ports.return_value.append({"port": "COM12"})
            self.assertEqual(windows.list_windows_pairs(), [PAIR])

    def test_provider_failure_does_not_break_gui_discovery(self):
        with mock.patch.object(windows, "HOST_OS", "nt"), mock.patch.object(windows, "find_com0com_setupc", side_effect=windows.SerialSetupError("access denied")):
            self.assertEqual(windows.list_windows_pairs(), [])

    def test_other_platforms_do_not_probe_windows(self):
        with mock.patch.object(windows, "HOST_OS", "posix"), mock.patch.object(windows, "_registry_values") as registry, mock.patch.object(windows, "_run_setupc") as run:
            self.assertEqual(windows.list_windows_pairs(), [])
            self.assertIsNone(windows.find_com0com_setupc())
            registry.assert_not_called()
            run.assert_not_called()

    def test_reservations_include_disconnected_devices(self):
        with mock.patch.object(windows, "HOST_OS", "nt"), mock.patch.object(windows, "_registry_values", return_value={"ComDB": bytes([1, 4])}):
            self.assertEqual(windows.reserved_windows_ports(), {"COM1", "COM11"})

    def test_unreadable_reservations_fail_closed(self):
        with mock.patch.object(windows, "HOST_OS", "nt"), mock.patch.object(windows, "_registry_values", return_value={}):
            with self.assertRaises(windows.SerialSetupError):
                windows.reserved_windows_ports()

    def test_reports_wrong_serial_package(self):
        with mock.patch.object(windows.importlib, "import_module", return_value=object()):
            status = windows._pyserial_status()
            self.assertFalse(status["available"])
            self.assertIn("not pyserial", status["detail"])

    def test_discovery_never_searches_current_directory_or_path(self):
        with mock.patch.object(windows, "HOST_OS", "nt"), mock.patch.dict(windows.os.environ, {"PATH": "C:\\untrusted"}, clear=True), mock.patch.object(windows, "_registered_com0com_locations", return_value=[]), mock.patch.object(windows.Path, "is_file") as exists:
            self.assertIsNone(windows.find_com0com_setupc())
            exists.assert_not_called()

    def test_tool_timeout_is_a_structured_setup_error(self):
        with mock.patch.object(windows.subprocess, "run", side_effect=subprocess.TimeoutExpired("setupc", 5)):
            with self.assertRaises(windows.SerialSetupError):
                windows._run_setupc("setupc.exe", ["list"])

    def test_plan_is_read_only(self):
        with mock.patch.object(windows, "windows_serial_diagnostics", return_value={"pairs": []}), mock.patch.object(windows, "create_com0com_pair") as create:
            plan = windows.pair_setup_plan()
            self.assertIn("COM11:COM12", " ".join(plan["steps"]))
            self.assertIn("Administrator", " ".join(plan["steps"]))
            create.assert_not_called()


class ExplicitCreationTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(mock.patch.object(windows, "HOST_OS", "nt"))
        self.setupc = self.stack.enter_context(mock.patch.object(windows, "find_com0com_setupc", return_value="installed/setupc.exe"))
        self.registry = self.stack.enter_context(mock.patch.object(windows, "_registry_values", return_value={"Type": 1}))
        self.admin = self.stack.enter_context(mock.patch.object(windows, "_is_admin", return_value=True))
        self.reserved = self.stack.enter_context(mock.patch.object(windows, "reserved_windows_ports", return_value=set()))
        self.ports = self.stack.enter_context(mock.patch.object(windows, "list_windows_ports", side_effect=[[], [{"port": "COM11"}, {"port": "COM12"}]]))
        self.run = self.stack.enter_context(mock.patch.object(windows, "_run_setupc", side_effect=["", "installed", PAIR_LIST]))

    def test_explicit_create_verifies_pair_and_active_names(self):
        self.assertEqual(windows.create_com0com_pair("com11", "COM12"), PAIR)
        self.assertEqual(self.run.call_args_list, [
            mock.call("installed/setupc.exe", ["list"]),
            mock.call("installed/setupc.exe", ["install", "PortName=COM11", "PortName=COM12"], timeout=30),
            mock.call("installed/setupc.exe", ["list"]),
        ])

    def test_missing_admin_does_not_create_or_elevate(self):
        self.admin.return_value = False
        with self.assertRaisesRegex(windows.SerialSetupError, "Administrator"):
            windows.create_com0com_pair("COM11", "COM12")
        self.run.assert_not_called()

    def test_missing_driver_does_not_run_installer(self):
        self.registry.return_value = {}
        with self.assertRaisesRegex(windows.SerialSetupError, "no driver will be installed"):
            windows.create_com0com_pair("COM11", "COM12")
        self.run.assert_not_called()

    def test_active_or_reserved_names_prevent_creation(self):
        self.reserved.return_value = {"COM11"}
        with self.assertRaisesRegex(windows.SerialSetupError, "reserved"):
            windows.create_com0com_pair("COM11", "COM12")
        self.assertEqual(self.run.call_args_list, [mock.call("installed/setupc.exe", ["list"])])

    def test_inactive_orphan_name_prevents_creation(self):
        self.run.side_effect = ["CNCA4 PortName=COM11\nCNCB4 PortName=-"]
        with self.assertRaisesRegex(windows.SerialSetupError, "configured"):
            windows.create_com0com_pair("COM11", "COM12")
        self.assertEqual(self.run.call_count, 1)

    def test_rejects_equal_or_shell_like_names_before_any_tool(self):
        for simulator, monitor in [("COM11", "COM11"), ("COM11;evil", "COM12"), ("COM0", "COM12"), ("COM10000", "COM12")]:
            with self.subTest(simulator=simulator, monitor=monitor), self.assertRaises(windows.SerialSetupError):
                windows.create_com0com_pair(simulator, monitor)
        self.run.assert_not_called()

    def test_failed_verification_never_rolls_back_unowned_devices(self):
        self.ports.side_effect = [[], [{"port": "COM11"}]]
        with self.assertRaisesRegex(windows.SerialSetupError, "Devices may have been created"):
            windows.create_com0com_pair("COM11", "COM12")
        self.assertEqual(self.run.call_count, 3)
        self.assertNotIn("remove", str(self.run.call_args_list))

    def test_install_failure_warns_about_possible_partial_creation(self):
        self.run.side_effect = ["", windows.SerialSetupError("driver blocked")]
        with self.assertRaisesRegex(windows.SerialSetupError, "No automatic rollback"):
            windows.create_com0com_pair("COM11", "COM12")
        self.assertEqual(self.run.call_count, 2)


class CliTests(unittest.TestCase):
    def test_no_arguments_only_diagnoses(self):
        with mock.patch.object(cli, "windows_serial_diagnostics", return_value={"ports": []}) as diagnose, mock.patch.object(cli, "create_com0com_pair") as create, mock.patch("sys.stdout", new_callable=io.StringIO):
            self.assertEqual(cli.main([]), 0)
            diagnose.assert_called_once()
            create.assert_not_called()

    def test_explicit_create_needs_both_names(self):
        with mock.patch.object(cli, "create_com0com_pair") as create, mock.patch("sys.stderr", new_callable=io.StringIO):
            with self.assertRaises(SystemExit):
                cli.main(["create-pair", "--simulator", "COM11"])
            create.assert_not_called()


if __name__ == "__main__":
    unittest.main()
