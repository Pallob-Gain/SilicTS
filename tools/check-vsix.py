"""Check a SilicTS Marketplace package against its release inputs. MIT."""
import json
from pathlib import Path
import sys
import xml.etree.ElementTree as ET
import zipfile


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'tools/vscode-extension'


def check(path):
    expected = json.loads((SOURCE / 'package.json').read_text(encoding='utf-8'))
    with zipfile.ZipFile(path) as archive:
        manifest = json.loads(archive.read('extension/package.json'))
        for key in ('name', 'publisher', 'version', 'main', 'keywords', 'icon', 'license'):
            if manifest[key] != expected[key]:
                raise ValueError(f'Unexpected extension field {key}')
        if manifest['publisher'] != 'silicts' or manifest['name'] != 'silicts-typescript':
            raise ValueError('Unexpected Marketplace ID')
        if manifest.get('dependencies') or 'typescriptServerPlugins' in manifest['contributes']:
            raise ValueError('Development-only dependencies in the Marketplace extension')

        vsix = ET.fromstring(archive.read('extension.vsixmanifest'))
        icon = 'extension/icon.png'
        if (manifest['icon'] != 'icon.png' or vsix.findtext('{*}Metadata/{*}Icon') != icon
                or not any(asset.get('Type') == 'Microsoft.VisualStudio.Services.Icons.Default'
                           and asset.get('Path') == icon for asset in vsix.iterfind('{*}Assets/{*}Asset'))):
            raise ValueError('Missing or incorrect Marketplace logo')
        if archive.read(icon) != (SOURCE / 'icon.png').read_bytes():
            raise ValueError('Refresh the development logo with npm run build:editor -- --update-icon')

        files = {'LICENSE.txt': ROOT / 'LICENSE'}
        for name in ('extension.cjs', 'build-settings.cjs', 'host.cjs', 'development.cjs',
                     'preview.cjs', 'management.cjs', 'toolchain.cjs', 'release-feed.cjs',
                     'insights.cjs', 'live.cjs', 'catalog.cjs', 'packages.cjs', 'first-app.md'):
            files[name] = SOURCE / name
        files['catalog.json'] = ROOT / 'registry/catalog.json'
        typescript = ROOT / 'node_modules/typescript'
        files['typescript.cjs'] = typescript / 'lib/typescript.js'
        for name in ('LICENSE.txt', 'ThirdPartyNoticeText.txt'):
            files['typescript-' + name] = typescript / name
        reference = json.loads(archive.read('extension/sdk-reference.json'))
        if not all(reference.get(key) for key in ('version', 'boards', 'modules', 'numeric', 'examples')):
            raise ValueError('Missing SDK reference information')
        metadata = {icon, 'extension/sdk-reference.json', '[Content_Types].xml', 'extension.vsixmanifest', 'extension/package.json',
                    'extension/readme.md', 'extension/changelog.md'}
        allowed = metadata | {'extension/' + name for name in files}
        if len(archive.namelist()) != len(allowed) or set(archive.namelist()) != allowed:
            raise ValueError('Unexpected, missing or duplicate VSIX entries')
        for name, source in files.items():
            if archive.read('extension/' + name) != source.read_bytes():
                raise ValueError(f'VSIX differs from source at {name}')
        print(f"Verified {manifest['publisher']}.{manifest['name']} {manifest['version']}")


if __name__ == '__main__':
    check(Path(sys.argv[1]))
