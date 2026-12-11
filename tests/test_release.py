import importlib.util
import io
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
import urllib.error
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("release", Path(__file__).parents[1] / "deploy/release.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseGateTests(unittest.TestCase):
    def test_only_exact_prepare_and_verify_sha_commands_are_accepted(self):
        sha = "a" * 40
        self.assertEqual(release.parse_command("prepare " + sha), ("prepare", sha))
        self.assertEqual(release.parse_command("verify " + sha), ("verify", sha))
        for value in ["bash", "prepare main", "prepare " + sha + "; id", "verify " + sha + " extra"]:
            with self.assertRaises(ValueError):
                release.parse_command(value)

    def test_archive_rejects_traversal_links_and_credentials(self):
        for name, kind in [("../escape", tarfile.REGTYPE), ("/absolute", tarfile.REGTYPE),
                           (".env", tarfile.REGTYPE), ("uploads/client", tarfile.REGTYPE),
                           ("src/link", tarfile.SYMTYPE)]:
            with self.assertRaises(ValueError):
                release.validate_member(name, kind)
        release.validate_member("src/App.tsx", tarfile.REGTYPE)
        release.validate_member("migrations/023_order_payments.sql", tarfile.REGTYPE)
        release.validate_member(".github/workflows/production.yml", tarfile.REGTYPE)
        release.validate_member(".env.example", tarfile.REGTYPE)

    def test_only_known_migrations_are_considered_pending(self):
        self.assertEqual(release.pending_migrations(["001.sql", "002.sql"], ["001.sql"]), ["002.sql"])
        with self.assertRaises(ValueError):
            release.pending_migrations(["001.sql"], ["001.sql", "002.sql"])

    def test_environment_files_reject_newline_injection(self):
        self.assertEqual(release.env_text({"DB_USER": "migrator", "DB_PASSWORD": "safe-value"}), "DB_USER=migrator\nDB_PASSWORD=safe-value\n")
        with self.assertRaises(ValueError):
            release.env_text({"DB_PASSWORD": "value\nINJECT=1"})

    def test_extract_only_regular_source_files(self):
        content = io.BytesIO()
        with tarfile.open(fileobj=content, mode="w") as archive:
            member = tarfile.TarInfo("package.json")
            member.size = 2
            archive.addfile(member, io.BytesIO(b"{}"))
        content.seek(0)
        with tarfile.open(fileobj=content) as archive:
            self.assertEqual(release.checked_members(archive)[0].name, "package.json")

    def test_verification_waits_for_swarm_zero_and_two_container_transitions(self):
        sha = "b" * 40
        states = iter(["", "old\nnew", "new", "new"])
        def fake_container(service):
            if service == "dokploy":
                return "dokploy"
            raise RuntimeError("Swarm is replacing the application container")
        def fake_run(args, data=None, retry_codes=()):
            if args[:2] == ["docker", "ps"]:
                return next(states)
            if "rev-parse" in args:
                return sha
            if args[:2] == ["docker", "inspect"]:
                return '[{"Image":"image-id","State":{"Health":{"Status":"healthy"}}}]'
            if args[:3] == ["docker", "image", "inspect"]:
                return "image-id"
            raise AssertionError(args)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / sha).mkdir()
            (root / sha / "prepared.json").write_text('{"sha":"' + sha + '"}')
            with patch.object(release, "ROOT", root), patch.object(release, "container", side_effect=fake_container), \
                 patch.object(release, "run", side_effect=fake_run), patch.object(release, "pgsql", return_value="done"), \
                 patch.object(release.time, "sleep") as sleep, \
                 patch.object(release.urllib.request, "urlopen", side_effect=[
                     urllib.error.HTTPError("https://example.test/health", 503, "Route not ready", {}, None),
                     io.StringIO('{"ok":true,"database":"connected"}')]):
                release.verify(sha)
                self.assertEqual(sleep.call_count, 3)
                self.assertTrue((root / sha / "verified.json").exists())

    def test_release_storage_prune_keeps_newest_and_strips_older_backups(self):
        shas = [chr(ord("a") + index) * 40 for index in range(4)]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            now = 1_700_000_000
            ages = {0: 0, 1: 3600, 2: 3 * 3600, 3: 3 * 86400}
            for index, sha in enumerate(shas):
                folder = root / sha
                folder.mkdir()
                (folder / "prepared.json").write_text('{"sha": "x"}')
                (folder / "database.sql.gz").write_text("dump")
                (folder / "files.tar.gz").write_text("files")
                (folder / "source").mkdir()
                (folder / "source" / "package.json").write_text("{}")
                mtime = now - ages[index]
                os.utime(folder, (mtime, mtime))
            with patch.object(release, "ROOT", root), patch.object(release.time, "time", return_value=now):
                release.prune_release_storage(shas[0])

            self.assertFalse((root / shas[3]).exists())
            for sha in shas[:2]:
                self.assertTrue((root / sha / "database.sql.gz").exists())
                self.assertTrue((root / sha / "source" / "package.json").exists())
            self.assertTrue((root / shas[2] / "prepared.json").exists())
            self.assertFalse((root / shas[2] / "database.sql.gz").exists())
            self.assertFalse((root / shas[2] / "source").exists())

    def test_swap_image_prune_drops_old_tags_but_never_the_current_sha(self):
        listing = "\n".join(
            f"radar-candidate:{sha} 2026-12-11 10:00:00 -0500 EST"
            for sha in [chr(ord("a") + index) * 40 for index in range(6)]
        )
        removed = []

        def fake_run(args, data=None, retry_codes=()):
            if args[:2] == ["docker", "images"]:
                return listing
            removed.append(args)
            return ""

        current = "f" * 40
        with patch.object(release, "run", side_effect=fake_run):
            release.prune_swap_images(current)

        self.assertNotIn(["docker", "rmi", f"radar-candidate:{current}"], removed)
        self.assertEqual(removed, [["docker", "rmi", f"radar-candidate:{'e' * 40}"]])

    def test_missing_checkout_is_explicitly_retried_but_other_failures_are_fatal(self):
        from subprocess import CompletedProcess
        with patch.object(release.subprocess, "run", return_value=CompletedProcess(["git"], 128, b"", b"not a repository")):
            self.assertEqual(release.run(["docker", "exec", "git"], retry_codes=(128,)), "")
            with self.assertRaises(RuntimeError):
                release.run(["docker", "exec", "git"])
        with patch.object(release.subprocess, "run", return_value=CompletedProcess(["git"], 1, b"", b"other failure")):
            with self.assertRaises(RuntimeError):
                release.run(["docker", "exec", "git"], retry_codes=(128,))


if __name__ == "__main__":
    unittest.main()
