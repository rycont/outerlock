#!/usr/bin/env python3
"""Generate AppStream and launcher metadata from the one client version."""
import argparse
import datetime
import gzip
from pathlib import Path
import re
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'outerlock-slint/src/version.rs'
APP_ID = 'dev.rycont.Outerlock'


def client_version():
    matches = re.findall(r'^pub const CLIENT_RELEASE_VERSION: u32 = ([1-9][0-9]*);$',
                         SOURCE.read_text(), re.MULTILINE)
    if len(matches) != 1:
        raise SystemExit('expected exactly one client version declaration')
    return matches[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='action', required=True)
    gen = sub.add_parser('generate')
    gen.add_argument('output', type=Path)
    gen.add_argument('source_epoch', type=int)
    chk = sub.add_parser('check')
    chk.add_argument('metainfo', type=Path)
    chk.add_argument('version_file', type=Path)
    chk.add_argument('--appstream-catalog', type=Path)
    args = parser.parse_args()
    version = client_version()
    if args.action == 'generate':
        date = datetime.datetime.fromtimestamp(args.source_epoch, datetime.timezone.utc).date().isoformat()
        doc = ET.parse(ROOT / f'flatpak/{APP_ID}.metainfo.xml')
        component = doc.getroot()
        if component.find('releases') is not None:
            raise SystemExit('release metadata must be generated from the common version')
        ET.SubElement(ET.SubElement(component, 'releases'), 'release', version=version, date=date)
        ET.indent(doc, '  ')
        args.output.mkdir(parents=True, exist_ok=True)
        doc.write(args.output / f'{APP_ID}.metainfo.xml', encoding='UTF-8', xml_declaration=True)
        (args.output / 'release-version.txt').write_text(f'v{version}\n')
    else:
        releases = ET.parse(args.metainfo).findall('./releases/release')
        if len(releases) != 1 or releases[0].get('version') != version:
            raise SystemExit('packaged AppStream version differs from the client version')
        if args.appstream_catalog:
            with gzip.open(args.appstream_catalog) as stream:
                catalog = ET.parse(stream).getroot()
            matches = [item for item in catalog.findall('component') if item.findtext('id') == APP_ID]
            if len(matches) != 1 or [r.get('version') for r in matches[0].findall('releases/release')] != [version]:
                raise SystemExit('composed AppStream catalog version differs from the client version')
        if args.version_file.read_text() != f'v{version}\n':
            raise SystemExit('packaged launcher version differs from the client version')
        print(f'v{version}')


if __name__ == '__main__':
    main()
