import pathlib, sys
worker = sys.argv[1]
values = {'main':['11111111-1111-4111-8111-111111111111','22222222222222222222222222222222'],
          'nextdns':['11111111-1111-4111-8111-111111111111','22222222222222222222222222222222'],
          'mail':['approved@example.invalid','commands@example.invalid','replies@example.invalid','22222222222222222222222222222222']}[worker]
text = pathlib.Path('cloudflare.config.template.ts').read_text()
assert text.count('<SET_AT_DEPLOY>') == len(values)
for v in values: text = text.replace('<SET_AT_DEPLOY>',v,1)
sys.stdout.write(text)
