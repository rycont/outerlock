import argparse, datetime, hashlib, json, pathlib, re
cli = argparse.ArgumentParser()
cli.add_argument('artifacts', type=pathlib.Path)
cli.add_argument('baseline', type=pathlib.Path)
cli.add_argument('sha')
cli.add_argument('--retire-legacy-desktop', action='store_true',
                 help='omit the last tar listing after the live desktop migration is verified')
args = cli.parse_args()
root, baseline, sha = args.artifacts, args.baseline, args.sha
if not re.fullmatch('[0-9a-f]{40}', sha): raise SystemExit('bad source SHA')
old = json.loads(baseline.read_text())
m = re.match(r"^package: name='dev\.rycont\.outerlock' versionCode='([1-9][0-9]*)' versionName='([A-Za-z0-9._+-]{1,80})'", (root/'android-meta.txt').read_text())
if not m: raise SystemExit('unexpected Android metadata')
code, label = int(m[1]), m[2]
if label != f'v{code}': raise SystemExit('Android label must match the common client version')
previous = old.get('android', {}).get('versionCode')
if type(previous) is not int or code <= max(0, previous): raise SystemExit('android: version must exceed currently published version')
source = root/'android.apk'
if not source.stat().st_size: raise SystemExit('empty APK')
hasher = hashlib.sha256()
with source.open('rb') as stream:
    for chunk in iter(lambda: stream.read(1024*1024), b''):
        hasher.update(chunk)
result = {key: old[key] for key in ('zen',) if key in old}
# Never publish a new desktop tar. Preserve the old listing until migration is verified.
if 'desktop' in old and not args.retire_legacy_desktop:
    result['desktop'] = old['desktop']
result['android'] = {'versionCode':code,'versionName':label,'size':source.stat().st_size,'sha256':hasher.hexdigest(),
                     'url':f'/releases/android/outerlock-{code}-{sha[:12]}.apk'}
result['publishedAt'] = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds').replace('+00:00','Z')
print(json.dumps(result,separators=(',',':')))
