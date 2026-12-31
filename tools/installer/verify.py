"""Check a SilicTS Windows candidate against GitHub's Sigstore attestation.
Project license not selected. Run from a trusted checkout, outside the download.
"""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import zipfile

from subjects import subjects


REPO = 'Pallob-Gain/SilicTS'
WORKFLOW = f'{REPO}/.github/workflows/windows-release.yml'
BRANCHES = ('main', 'dev')


def verify(folder, commit, bundle=None, *, branch='main'):
    if branch not in BRANCHES:
        raise ValueError('Choose main for release candidates or dev for development builds')
    if not re.fullmatch('[0-9a-f]{40}', commit):
        raise ValueError('Supply the complete commit from the trusted Actions run')
    # Let gh validate the signature, build identity and source before using
    # any filename or hash from the download. Never execute a candidate.
    command = [
        'gh', 'attestation', 'verify', str(folder / 'release.json'),
        '--repo', REPO, '--signer-workflow', WORKFLOW, '--deny-self-hosted-runners',
        '--source-ref', f'refs/heads/{branch}', '--source-digest', commit, '--format', 'json',
    ]
    if bundle:
        command.extend(['--bundle', str(bundle)])
    verified = json.loads(subprocess.check_output(command))
    if not verified:
        raise ValueError('No matching GitHub attestation')

    # Recompute from the archive. Do not accept a downloaded SHA256SUMS file
    # or combine individually valid subjects from different build attempts.
    expected = subjects(folder)
    for entry in verified:
        files = entry['verificationResult']['statement']['subject']
        actual = sorted(item['digest']['sha256'] + '  ' + item['name'] for item in files)
        if actual == sorted(expected.splitlines()):
            return expected
    raise ValueError('The installer, metadata and package must match one signed build')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path, help='directory with release.json, installer and ZIP')
    parser.add_argument('--commit', required=True, help='trusted 40-character source SHA')
    parser.add_argument('--branch', choices=BRANCHES, default='main',
                        help='expected source branch (default: main, use dev only for development builds)')
    parser.add_argument('--bundle', type=Path, help='verify a detached bundle instead of querying GitHub')
    args = parser.parse_args()
    try:
        result = verify(args.folder.resolve(), args.commit, args.bundle, branch=args.branch)
    except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile, subprocess.CalledProcessError) as error:
        sys.exit(f'Candidate verification failed: {error}')
    print(f'Verified SilicTS {args.branch} commit {args.commit}')
    print(result, end='')


if __name__ == '__main__':
    main()
