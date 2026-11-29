#!/usr/bin/env python3
"""
TLA+ Model Checker Runner (TLC v1.7.4 pinned by SHA256).

Verifies:
1. Immutable tla2tools-v1.7.4.jar SHA256 matches pinned hash.
2. Every *_Fixed.cfg model exits 0 with ZERO dead actions under -coverage 1.
3. Every *_Buggy*.cfg model exits 12 and violates its exact expected non-TypeOK safety invariant.
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

EXPECTED_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"

REPO_ROOT = Path(__file__).resolve().parent.parent
TLA_DIR = REPO_ROOT / "formal" / "tla"

# Model matrix: (spec_file, cfg_file, expected_rc, expected_violated_invariant_or_None)
MODELS: list[tuple[str, str, int, str | None]] = [
    ("PipelineSessionLifecycle.tla", "PipelineSessionLifecycle_Fixed.cfg", 0, None),
    (
        "PipelineSessionLifecycle.tla",
        "PipelineSessionLifecycle_BuggyStaleGen.cfg",
        12,
        "NoStaleGenerationOverwrite",
    ),
    (
        "PipelineSessionLifecycle.tla",
        "PipelineSessionLifecycle_BuggyDualActive.cfg",
        12,
        "NoDualActiveWorkers",
    ),
    (
        "PipelineSessionLifecycle.tla",
        "PipelineSessionLifecycle_BuggyCancelResurrect.cfg",
        12,
        "CancelledNeverResurrects",
    ),
    (
        "PipelineSessionLifecycle.tla",
        "PipelineSessionLifecycle_BuggyRetryDeadlock.cfg",
        12,
        "ActiveWorkerMatchesPhase",
    ),
    ("OutputPlanAndWriteAtomicity.tla", "OutputPlanAndWriteAtomicity_Fixed.cfg", 0, None),
    (
        "OutputPlanAndWriteAtomicity.tla",
        "OutputPlanAndWriteAtomicity_BuggySecondaryCollision.cfg",
        12,
        "UniqueEmittedFilenames",
    ),
    (
        "OutputPlanAndWriteAtomicity.tla",
        "OutputPlanAndWriteAtomicity_BuggyCountFailed.cfg",
        12,
        "ManifestMatchesEmittedAndFailures",
    ),
    (
        "OutputPlanAndWriteAtomicity.tla",
        "OutputPlanAndWriteAtomicity_BuggyExceedTierCap.cfg",
        12,
        "OutputsWithinTierCap",
    ),
    (
        "OutputPlanAndWriteAtomicity.tla",
        "OutputPlanAndWriteAtomicity_BuggyPartialWriteOnCancel.cfg",
        12,
        "CancelledEmitsNoFinalOutputs",
    ),
]


def resolve_tla_jar() -> Path:
    candidates: list[Path] = []
    env_jar = os.environ.get("TLA2TOOLS_JAR")
    if env_jar:
        candidates.append(Path(env_jar))
    candidates.append(Path.home() / ".local" / "share" / "tla" / "tla2tools-v1.7.4.jar")
    candidates.append(Path("/usr/local/share/tla/tla2tools-v1.7.4.jar"))

    for cand in candidates:
        if cand.is_file():
            return cand

    searched = ", ".join(str(c) for c in candidates)
    raise FileNotFoundError(f"Unable to locate tla2tools-v1.7.4.jar. Searched: {searched}")


def verify_sha256(jar_path: Path) -> None:
    digest = hashlib.sha256(jar_path.read_bytes()).hexdigest()
    if digest != EXPECTED_SHA256:
        raise RuntimeError(
            f"SHA256 mismatch for {jar_path}:\n  expected: {EXPECTED_SHA256}\n  actual:   {digest}"
        )


def parse_states(output: str) -> tuple[int, int]:
    m = re.search(r"(\d+)\s+states generated,\s+(\d+)\s+distinct states found", output)
    if not m:
        return (0, 0)
    return (int(m.group(1)), int(m.group(2)))


def parse_action_coverage(output: str) -> list[tuple[str, int]]:
    """Extract top-level action names and hit counts from TLC -coverage 1 output."""
    actions: list[tuple[str, int]] = []
    in_coverage = False
    for line in output.splitlines():
        if "The coverage statistics at" in line:
            in_coverage = True
            continue
        if in_coverage:
            if line.startswith("End of statistics."):
                break
            m = re.match(
                r"^<([A-Za-z0-9_]+)\s+line\s+\d+,\s+col\s+\d+.*?>:\s+(\d+)(?::(\d+))?",
                line.strip(),
            )
            if m:
                action_name = m.group(1)
                distinct_or_total = int(m.group(3) if m.group(3) is not None else m.group(2))
                actions.append((action_name, distinct_or_total))
    return actions


def run_model(
    jar_path: Path,
    spec_name: str,
    cfg_name: str,
    expected_rc: int,
    expected_invariant: str | None,
) -> tuple[bool, str]:
    spec_path = TLA_DIR / spec_name
    cfg_path = TLA_DIR / cfg_name

    meta_dir = Path(tempfile.mkdtemp(prefix="tlc-meta-"))
    try:
        cmd = [
            "java",
            "-XX:+UseParallelGC",
            "-cp",
            str(jar_path),
            "tlc2.TLC",
            "-deadlock",
            "-workers",
            "auto",
            "-coverage",
            "1",
            "-metadir",
            str(meta_dir),
            "-config",
            str(cfg_path),
            str(spec_path),
        ]
        t0 = time.monotonic()
        proc = subprocess.run(
            cmd,
            cwd=str(TLA_DIR),
            capture_output=True,
            text=True,
            check=False,
        )
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        combined = proc.stdout + "\n" + proc.stderr
        states_gen, distinct_states = parse_states(combined)

        if proc.returncode != expected_rc:
            return (
                False,
                f"FAIL {cfg_name}: expected rc={expected_rc}, got rc={proc.returncode} ({elapsed_ms}ms)\n{combined[-1200:]}",
            )

        if expected_rc == 0:
            actions = parse_action_coverage(combined)
            if not actions:
                return (
                    False,
                    f"FAIL {cfg_name}: could not parse any action coverage entries from TLC output\n{combined[-1200:]}",
                )
            dead = [name for name, count in actions if count == 0]
            if dead:
                return (
                    False,
                    f"FAIL {cfg_name}: dead actions detected (0 hits): {', '.join(dead)}",
                )
            return (
                True,
                f"PASS {cfg_name}: rc=0, {distinct_states} distinct / {states_gen} generated states, "
                f"{len(actions)}/{len(actions)} live actions (0 dead), {elapsed_ms}ms",
            )

        # Buggy model assertion: exact non-TypeOK invariant violated
        assert expected_invariant is not None
        violated_match = re.search(r"Error:\s+Invariant\s+([A-Za-z0-9_]+)\s+is violated\.", combined)
        if not violated_match:
            return (
                False,
                f"FAIL {cfg_name}: expected invariant {expected_invariant} violation, none found\n{combined[-1200:]}",
            )
        actual_inv = violated_match.group(1)
        if actual_inv != expected_invariant:
            return (
                False,
                f"FAIL {cfg_name}: expected violated invariant {expected_invariant}, got {actual_inv}",
            )
        return (
            True,
            f"PASS {cfg_name}: rc=12, caught expected invariant {actual_inv} "
            f"({distinct_states} distinct states explored, {elapsed_ms}ms)",
        )
    finally:
        shutil.rmtree(meta_dir, ignore_errors=True)


def main() -> int:
    jar_path = resolve_tla_jar()
    verify_sha256(jar_path)
    print(f"Using verified TLC v1.7.4 JAR: {jar_path} (SHA256 OK)")

    all_ok = True
    for spec_name, cfg_name, expected_rc, expected_inv in MODELS:
        ok, summary = run_model(jar_path, spec_name, cfg_name, expected_rc, expected_inv)
        print(summary)
        if not ok:
            all_ok = False

    if not all_ok:
        print("TLA+ verification FAILED.", file=sys.stderr)
        return 1

    print(f"TLA+ verification PASSED ({len(MODELS)}/{len(MODELS)} models verified).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
