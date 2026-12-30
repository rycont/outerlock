import pathlib, sys
values = [
    '11111111-1111-4111-8111-111111111111',
    '22222222222222222222222222222222',
    'approved@example.invalid',
    'commands@example.invalid',
]
text = pathlib.Path('cloudflare.config.template.ts').read_text()
if text.count('<SET_AT_DEPLOY>') != len(values):
    sys.exit('template placeholders do not match the fixture values')
for value in values:
    text = text.replace('<SET_AT_DEPLOY>', value, 1)
sys.stdout.write(text)
