"""Read one archived source by original path; never execute it."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import tarfile

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('path', help='Original path from source-index.json')
    args = parser.parse_args()
    root = Path(__file__).resolve().parent
    index = json.loads((root / 'source-index.json').read_text())
    matches = [entry for entry in index['entries'] if entry['path'] == args.path]
    if len(matches) != 1:
        parser.error('Expected one exact indexed source path')
    digest = matches[0]['sha256']
    with tarfile.open(root / 'source-archive.tar.gz') as archive:
        data = archive.extractfile('objects/' + digest).read()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError('Archive content mismatch')
    sys.stdout.buffer.write(data)

if __name__ == '__main__':
    main()
